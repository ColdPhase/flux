"""Pointer reachability of the live controls on phone and tablet (#63).

A thread opened in a live session is a modal sheet on a phone and, from 641 to 1000 px, the one panel's non-modal card laid over the work's right
edge under the header and the strip, with no scrim and nothing made inert (#1365, docs/design/final/README.md §4): the tablet tests below hold the
card to that, with the same reachability of mute, Leave and More that the phone's sheet gives.

Covers the three product findings from the emulated platform rows: on a phone the screen stage's
"Back to work" was painted over by the open thread sheet; on an iPad the session sheet's camera
control was painted over by the thread; and a WebKit camera click showed "Camera on" while the
instrumented getUserMedia hook was not called. Each control is checked with elementFromPoint at its
centre and then with a real pointer action (click or tap), so a covered control fails here.

Runs only with FLUX_UI_LIVE=1 against the pinned SFU, through
``FLUX_LIVE_UI_PATTERN=test_live_reachability.py scripts/check_live_ui.sh``. Browsers use fake media
devices; this proves layering, pointer hit-testing and the captured-track state in Chromium and
WebKit emulation, not touch hardware, real networks or physical cameras.
"""

from __future__ import annotations

import json
import re
import unittest
from collections.abc import Callable

from playwright.sync_api import Page, expect, sync_playwright

from call_preview import confirm_preview
from test_app_shell import DESKTOP, ORIGIN, SHOTS, UPSTREAM, shot, start_forwarder, view_tab
from inbox_items import open_item
from test_live_sessions import INSTRUMENT, LIVE, PEOPLE, LiveBase

# elementFromPoint at the element's centre: the element itself (or one of its children) must be on top.
HIT_TEST = """(el) => {
  const b = el.getBoundingClientRect();
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  const top = document.elementFromPoint(x, y);
  const label = (node) => node ? `${node.tagName.toLowerCase()}.${(node.getAttribute('class') || '').split(' ').filter(Boolean).slice(0, 2).join('.')}` : null;
  return { ok: !!top && (el === top || el.contains(top)), top: label(top), centre: [Math.round(x), Math.round(y)],
    box: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)], stackOrder: [
      getComputedStyle(el.closest('.lv-stage') ?? el).zIndex, getComputedStyle(document.querySelector('.ui-overlay') ?? document.body).zIndex] };
}"""

VIDEO_DECODED = "() => { const v = document.querySelector('video.lv-stage__video'); return !!v && v.videoWidth > 0; }"

# Counts calls that reach the MediaDevices prototype, below any instance-level hook. It is installed
# before INSTRUMENT, so an instance hook calling the original also increments this counter.
PROTO_PROBE = """(() => {
  const proto = window.MediaDevices && MediaDevices.prototype;
  if (!proto || typeof proto.getUserMedia !== 'function') return;
  window.__protoGum = 0;
  const native = proto.getUserMedia;
  proto.getUserMedia = function (...args) { window.__protoGum += 1; return native.apply(this, args); };
})();"""

CAMERA_STATE = """() => {
  const live = window.__live;
  const md = navigator.mediaDevices;
  return {
    instanceGum: live ? live.gum : null,
    protoGum: window.__protoGum ?? null,
    instanceOwnProperty: md ? Object.prototype.hasOwnProperty.call(md, 'getUserMedia') : null,
    sameAsPrototype: md && window.MediaDevices ? md.getUserMedia === MediaDevices.prototype.getUserMedia : null,
    tracks: live ? live.tracks.map((t) => ({ kind: t.kind, readyState: t.readyState })) : [],
    localVideo: [...document.querySelectorAll('video[aria-label="Your camera"]')].map((v) => ({ width: v.videoWidth, height: v.videoHeight })),
  };
}"""


@unittest.skipUnless(LIVE, "needs FLUX_UI_LIVE=1, run through scripts/check_live_ui.sh with the pinned SFU")
class ReachabilityRows(LiveBase):
    """Each test starts its own session: a desktop host and one guest on a phone or tablet row."""

    engines: dict = {}
    observed: dict = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.engines = {
            "chromium": cls.pw.chromium.launch(args=[
                "--use-fake-device-for-media-stream",
                "--use-fake-ui-for-media-stream",
                "--auto-select-desktop-capture-source=Entire screen",
                "--enable-usermedia-screen-capturing",
            ]),
            "webkit": cls.pw.webkit.launch(),
        }
        cls.browser = cls.engines["chromium"]
        expect.set_options(timeout=15000)

    @classmethod
    def tearDownClass(cls) -> None:
        if SHOTS and cls.observed:
            SHOTS.mkdir(parents=True, exist_ok=True)
            (SHOTS / "live-reachability.json").write_text(json.dumps(cls.observed, indent=2) + "\n")
        for browser in cls.engines.values():
            browser.close()
        cls.pw.stop()

    def use(self, engine: str) -> None:
        self.browser = self.engines[engine]

    def context(self, who: str | None, *, viewport: dict | None = None, phone: bool = False, reduced: bool = False,
                dark: bool = False, device: str | None = None):
        # Every context blocks service workers (#271): a held request is only seen by page.route when no worker answers it.
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "service_workers": "block"}
        if device:
            descriptor = {k: v for k, v in self.pw.devices[device].items() if k != "default_browser_type"}
            options.update(descriptor)
        elif phone:
            options.update(viewport={"width": 390, "height": 844}, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=viewport or DESKTOP, device_scale_factor=1)
        if reduced:
            options["reduced_motion"] = "reduce"
        if who and who in self.states:
            options["storage_state"] = self.states[who]
        context = self.browser.new_context(**options)
        context.grant_permissions(["microphone", "camera"], origin=ORIGIN)
        # Probe first, so an instance-level hook from INSTRUMENT is counted under __protoGum too.
        context.add_init_script(PROTO_PROBE)
        context.add_init_script(INSTRUMENT)
        self.addCleanup(context.close)
        return context

    def conversation_url(self) -> str:
        return f"/projects/{self.ids['project']}/conversations/{self.ids['conversation']}"

    def start_host(self) -> Page:
        """A desktop Chromium participant who starts the session on the conversation (as in the other live tests)."""
        self.use("chromium")
        self.seed()
        host = self.page("nia")
        self.open_conversation(host, self.conversation_url())
        host_bar = self.bar(host)
        together = host.locator("header.top, header.phead").get_by_role("button", name="Call", exact=True)
        join = host.locator("header.top, header.phead").get_by_role("button", name="Join", exact=True)
        expect(together.or_(join).or_(host_bar)).to_be_visible()
        if together.is_visible():
            together.click()
            confirm_preview(host)
        elif join.is_visible() and not host_bar.is_visible():
            join.click()
            confirm_preview(host)
        expect(host_bar).to_be_visible()
        self.addCleanup(self.leave_quietly, host)
        return host

    def guest_join(self, engine: str, *, phone: bool = False, device: str | None = None, before: Callable[[Page], None] | None = None) -> Page:
        """`before` runs on the new page before it opens anything: a request held from the start of the visit."""
        self.use(engine)
        page = self.page("kai", phone=phone, device=device)
        if before:
            before(page)
        self.open_conversation(page, self.conversation_url())
        page.locator("header.top, header.phead").get_by_role("button", name="Join").click()
        confirm_preview(page)
        expect(self.bar(page).get_by_role("status").first).to_contain_text("Live")
        self.addCleanup(self.leave_quietly, page)
        return page

    def leave_quietly(self, page: Page) -> None:
        bar = self.bar(page)
        try:
            if bar.count():
                bar.get_by_role("button", name="Leave", exact=True).click(timeout=5000)
                expect(bar).to_have_count(0, timeout=10000)
                # The strip is gone at once; "You left" comes when the media connection and the session have really been left. Closing the
                # page before that drops the connection instead, and the next test's room still holds this one's screen for some seconds.
                expect(page.get_by_text(re.compile("^You left"))).to_be_visible(timeout=10000)
        except Exception:  # cleanup only; the failure that matters is already recorded by the test
            pass

    def share_host_screen(self, host: Page) -> None:
        host_bar = self.bar(host)
        host_bar.get_by_role("button", name="Share a window, tab or screen").click()
        expect(host_bar.get_by_role("button", name=re.compile("Stop sharing")).first).to_be_visible(timeout=30000)

    def test_01_phone_back_to_work_is_pointer_reachable(self) -> None:
        # Phone (Chromium, 390 px, touch): the stage
        # opened from the strip must be above it. Back to work is the way back, so it must take a click.
        host = self.start_host()
        self.share_host_screen(host)
        guest = self.guest_join("chromium", phone=True)
        bar = self.bar(guest)
        # The thread is closed here; test_07 opens the stage from the strip while a thread is open. A phone is offered the shared screen in a sheet.
        self.see_shared_screen(guest)
        stage = guest.get_by_role("region", name="Call view")
        guest.wait_for_function(VIDEO_DECODED, timeout=60000)
        back = stage.get_by_role("button", name="Back to work")
        hit = back.evaluate(HIT_TEST)
        self.observed["phone-390-chromium-stage"] = {"hitTest": hit}
        shot(guest, "live-reachability-phone-stage")
        self.assertTrue(hit["ok"], f"Back to work is covered by {hit['top']} at {hit['centre']}")
        back.click(timeout=5000)
        expect(stage).to_be_hidden()
        expect(bar.get_by_role("status").first).to_contain_text("Live")

    def test_02_ipad_session_camera_is_reachable_and_is_a_real_track(self) -> None:
        # iPad (WebKit emulation, touch): the session sheet is a popover in the strip, which must sit
        # above the thread sheet. The camera control takes a real tap, and the state it shows must match
        # a captured, decoded track as the host sees it.
        host = self.start_host()
        guest = self.guest_join("webkit", device="iPad (gen 7)")
        bar = self.bar(guest)
        bar.get_by_role("button", name="Call details and more").click()
        sheet = guest.get_by_role("dialog", name="Call details", exact=True)
        expect(sheet).to_be_visible()
        camera = sheet.get_by_role("button", name=re.compile("^Camera off"))
        hit = camera.evaluate(HIT_TEST)
        before = guest.evaluate(CAMERA_STATE)
        self.observed["ipad-webkit-session"] = {"hitTest": hit, "before": before}
        self.assertTrue(hit["ok"], f"the camera control is covered by {hit['top']} at {hit['centre']}")
        camera.tap(timeout=5000)
        expect(sheet.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible(timeout=30000)
        after = guest.evaluate(CAMERA_STATE)
        self.observed["ipad-webkit-session"]["afterTap"] = after
        # A capture request reached getUserMedia (below any instance-level hook), so "on" is backed by a call.
        self.assertGreaterEqual(after["protoGum"] or 0, 1, "the tap reached the browser's getUserMedia")
        # The state is "on" only after a track is published. The host decoding the camera's frames is the
        # product proof that the claim is backed by a live track, independent of any test hook.
        host_bar = self.bar(host)
        # The call view (C-87, #1707) has a tile for the guest: the header's In call opens it, and the strip has no button for it.
        expect(host_bar.get_by_role("button", name="Cameras", exact=True)).to_have_count(0)
        host.locator("header.top").get_by_role("button", name="In call").click()
        host_stage = host.get_by_role("region", name="Call view")
        expect(host_stage).to_be_visible()
        host.wait_for_function("() => [...document.querySelectorAll('video.lv-tile__video')].some((v) => v.videoWidth > 0)", timeout=60000)
        seen = host.evaluate("() => [...document.querySelectorAll('video.lv-tile__video')].map((v) => ({ width: v.videoWidth, height: v.videoHeight }))")
        self.observed["ipad-webkit-session"]["hostSeesCamera"] = seen
        shot(guest, "live-reachability-ipad-session")

    def test_03_ipad_stage_back_to_work_is_pointer_reachable(self) -> None:
        # iPad (WebKit emulation): the stage over the thread sheet at tablet width, closed by a real tap.
        host = self.start_host()
        self.share_host_screen(host)
        guest = self.guest_join("webkit", device="iPad (gen 7)")
        self.see_shared_screen(guest)
        stage = guest.get_by_role("region", name="Call view")
        guest.wait_for_function(VIDEO_DECODED, timeout=60000)
        back = stage.get_by_role("button", name="Back to work")
        hit = back.evaluate(HIT_TEST)
        self.observed["ipad-webkit-stage"] = {"hitTest": hit}
        self.assertTrue(hit["ok"], f"Back to work is covered by {hit['top']} at {hit['centre']}")
        back.tap(timeout=5000)
        expect(stage).to_be_hidden()

    def test_04_phone_session_sheet_paints_above_the_strip(self) -> None:
        # The strip now has the overlay layer (--z-overlay), like the portalled sheet that opens from it.
        # Equal layers are ordered by the DOM (the portal comes last), so the sheet must still cover the strip.
        self.start_host()
        guest = self.guest_join("chromium", phone=True)
        bar = self.bar(guest)
        bar.get_by_role("button", name="Call details and more").click()
        sheet = guest.get_by_role("dialog", name="Call details", exact=True)
        expect(sheet).to_be_visible()
        leave = bar.get_by_role("button", name="Leave", exact=True)
        covered_by = leave.evaluate("""(el) => {
          const b = el.getBoundingClientRect();
          const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
          return { insideOverlay: !!top?.closest('.ui-overlay'), top: top ? top.tagName.toLowerCase() : null };
        }""")
        self.observed["phone-390-chromium-sheet-over-strip"] = covered_by
        self.assertTrue(covered_by["insideOverlay"], f"the strip's Leave is painted over by {covered_by['top']}, not the sheet")
        # Closed the way the phone sheet is closed elsewhere (its header control, tapped; see test_03 in test_live_sessions).
        sheet.get_by_role("button", name="Back to work").tap()
        expect(sheet).to_be_hidden()

    # ---- the strip above a thread sheet (phone and tablet) ----

    def is_tablet(self, page: Page) -> bool:
        """From 641 px the thread is the one panel's card (#1365); a phone's is a sheet."""
        return page.viewport_size["width"] > 640

    def open_thread(self, page: Page):
        """Opens the seeded conversation's thread from its root's replies button, as a person does mid-session. Returns the sheet's surface on a
        phone and the panel's card on a tablet."""
        page.get_by_role("button", name=re.compile(r"^\d+ repl")).first.click()
        if self.is_tablet(page):
            surface = page.locator("#details.ui-panel--float")
        else:
            surface = page.locator(".ui-overlay[data-state='open'] .ui-overlay__surface")
        expect(surface).to_be_visible()
        expect(page.locator(".ui-panel__close").first).to_be_visible()
        page.wait_for_timeout(600)  # the sheet has finished sliding in
        expect(page.locator(".route-progress")).to_have_count(0)
        return surface

    def strip_box(self, page: Page) -> list[int]:
        box = self.bar(page).bounding_box()
        assert box
        return [round(box["x"]), round(box["y"]), round(box["width"]), round(box["height"])]

    def assert_app_interactive(self, page: Page) -> None:
        left = page.evaluate("() => ({ root: document.getElementById('root').inert, inert: document.querySelectorAll('#root [inert]').length, modal: document.getElementById('root').hasAttribute('data-modal') })")
        self.assertEqual(left, {"root": False, "inert": 0, "modal": False}, "closing the sheet leaves nothing inert")

    def check_strip_beside_thread(self, page: Page, label: str) -> None:
        """A tablet's thread is the panel's card under the strip: it covers neither the strip nor the header, makes nothing inert and has no scrim, so
        mute, More and Leave take pointer input and the keyboard as they do without it (#1365)."""
        bar = self.bar(page)
        expect(page.locator(".route-progress")).to_have_count(0)
        shot(page, f"live-reachability-{label}-session")
        before = self.strip_box(page)
        card = self.open_thread(page)
        shot(page, f"live-reachability-{label}-thread")
        self.assertEqual(self.strip_box(page), before, "the strip keeps its place when the thread opens")
        # Under the strip, and not modal: no scrim, no overlay, nothing inert.
        self.assertGreaterEqual(round(card.bounding_box()["y"]) + 1, before[1] + before[3], "the card lies under the strip")
        expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        expect(page.locator(".ui-scrim")).to_have_count(0)
        self.assert_app_interactive(page)
        self.assertFalse(page.evaluate("() => document.getElementById('content').closest('[inert]') !== null"), "the work beside the card stays usable")
        hits = {}
        for name, button in (("mic", bar.get_by_role("button", name=re.compile("^Microphone"))),
                             ("more", bar.get_by_role("button", name="Call details and more")),
                             ("leave", bar.get_by_role("button", name="Leave", exact=True))):
            hits[name] = button.evaluate(HIT_TEST)
            self.assertTrue(hits[name]["ok"], f"{label}: {name} is covered by {hits[name]['top']} at {hits[name]['centre']}")
        self.observed[f"{label}-thread-beside-strip"] = {"strip": before, "hits": hits}
        # Mute works with the thread open, by a real tap.
        mic = bar.get_by_role("button", name=re.compile("^Microphone"))
        mic.tap(timeout=5000)
        expect(bar.get_by_role("button", name=re.compile("^Microphone on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        bar.get_by_role("button", name=re.compile("^Microphone on")).tap(timeout=5000)
        expect(bar.get_by_role("button", name=re.compile("^Microphone off"))).to_have_attribute("aria-pressed", "false", timeout=30000)
        # Keyboard: the strip is in the page's own tab order, so Tab from the card reaches Leave and Shift+Tab from the strip goes back to the page.
        page.locator(".ui-panel__close").first.focus()
        reached = set()
        for _ in range(60):
            page.keyboard.press("Tab")
            reached.add(page.evaluate("() => { const a = document.activeElement; return a?.closest('.lv-bar') ? (a.getAttribute('aria-label') || a.textContent?.trim() || '') : ''; }"))
        self.assertIn("Leave", reached, f"{label}: Tab reaches Leave with the thread open")
        # Esc closes the card from inside it, and the strip is where it was.
        page.locator(".ui-panel__close").first.focus()
        page.keyboard.press("Escape")
        expect(card).to_have_count(0)
        expect(page.locator(".route-progress")).to_have_count(0)
        self.assertEqual(self.strip_box(page), before)
        self.assert_app_interactive(page)
        # The card's own close control closes it too.
        self.open_thread(page)
        page.locator(".ui-panel__close").first.tap()
        expect(card).to_have_count(0)
        self.assert_app_interactive(page)
        # Leave works with the card open; the card stays and the app stays usable.
        self.open_thread(page)
        bar.get_by_role("button", name="Leave", exact=True).tap(timeout=5000)
        expect(bar).to_have_count(0, timeout=10000)
        expect(card).to_be_visible()
        self.assert_app_interactive(page)
        page.locator(".ui-panel__close").first.tap()
        expect(card).to_have_count(0)
        self.assert_app_interactive(page)

    def check_strip_over_thread(self, page: Page, label: str) -> None:
        if self.is_tablet(page):
            return self.check_strip_beside_thread(page, label)
        bar = self.bar(page)
        expect(page.locator(".route-progress")).to_have_count(0)
        shot(page, f"live-reachability-{label}-session")
        before = self.strip_box(page)
        surface = self.open_thread(page)
        shot(page, f"live-reachability-{label}-thread")
        # The strip does not move, and nothing paints over it: mute and Leave are the topmost elements.
        self.assertEqual(self.strip_box(page), before, "the strip keeps its place when the thread opens")
        scrim = page.locator(".ui-overlay[data-state='open'] .ui-scrim").bounding_box()
        assert scrim
        self.assertGreaterEqual(round(scrim["y"]) + 1, before[1] + before[3], "the scrim starts below the strip")
        # The header above the strip is inert while the sheet is open, so the scrim dims it: it is the topmost thing there.
        above = page.evaluate("([x, y]) => document.elementFromPoint(x, y)?.className ?? null", [before[0] + before[2] / 2, before[1] / 2])
        self.assertIn("ui-scrim", above or "", f"{label}: the inert header is under the scrim, not a live-looking control")
        if before[0] > 8:  # a rail beside the strip is inert too, so it is dimmed as well
            beside = page.evaluate("([x, y]) => document.elementFromPoint(x, y)?.className ?? null", [before[0] / 2, before[1] + before[3] / 2])
            self.assertIn("ui-scrim", beside or "", f"{label}: the inert rail beside the strip is under the scrim")
        hits = {}
        for name, button in (("mic", bar.get_by_role("button", name=re.compile("^Microphone"))),
                             ("more", bar.get_by_role("button", name="Call details and more")),
                             ("leave", bar.get_by_role("button", name="Leave", exact=True))):
            hits[name] = button.evaluate(HIT_TEST)
            self.assertTrue(hits[name]["ok"], f"{label}: {name} is covered by {hits[name]['top']} at {hits[name]['centre']}")
        self.observed[f"{label}-thread-over-strip"] = {"strip": before, "hits": hits}
        # Mute works with the thread open, by a real tap.
        mic = bar.get_by_role("button", name=re.compile("^Microphone"))
        mic.tap(timeout=5000)
        expect(bar.get_by_role("button", name=re.compile("^Microphone on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        bar.get_by_role("button", name=re.compile("^Microphone on")).tap(timeout=5000)
        expect(bar.get_by_role("button", name=re.compile("^Microphone off"))).to_have_attribute("aria-pressed", "false", timeout=30000)
        # Everything else stays modal: the thread's surface holds focus and the work behind it takes no pointer.
        self.assertTrue(page.evaluate("() => document.getElementById('content').closest('[inert]') !== null"), "the work behind the sheet is inert")
        # Keyboard: Tab leaves the sheet into the strip, reaches Leave, and comes back into the sheet.
        page.locator(".ui-panel__close").first.focus()
        seen_strip = seen_leave = False
        came_back = False
        for _ in range(60):
            page.keyboard.press("Tab")
            where = page.evaluate("() => { const a = document.activeElement; return { strip: !!a?.closest('.lv-bar'), label: a?.getAttribute('aria-label') || a?.textContent?.trim() || '', sheet: !!a?.closest('.ui-overlay__surface') }; }")
            if where["strip"]:
                seen_strip = True
                seen_leave = seen_leave or where["label"] == "Leave"
            elif seen_leave and where["sheet"]:
                came_back = True
                break
        self.assertTrue(seen_strip and seen_leave, f"{label}: Tab reaches the strip's controls and Leave from the sheet")
        self.assertTrue(came_back, f"{label}: Tab from the strip returns into the sheet")
        # Shift+Tab from the sheet's top goes to the strip's last control.
        page.evaluate("() => { const s = document.querySelector('.ui-overlay[data-state=\"open\"] .ui-overlay__surface'); s.focus(); }")
        page.keyboard.press("Shift+Tab")
        self.assertTrue(page.evaluate("() => !!document.activeElement?.closest('.lv-bar')"), f"{label}: Shift+Tab from the sheet reaches the strip")
        # Esc closes the sheet from inside it, and the strip is where it was.
        page.locator(".ui-panel__close").first.focus()
        page.keyboard.press("Escape")
        expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        expect(surface).to_have_count(0)
        # Closing the thread is a navigation; the "Opening ..." row it may show above the strip is not the strip moving.
        expect(page.locator(".route-progress")).to_have_count(0)
        self.assertEqual(self.strip_box(page), before)
        self.assert_app_interactive(page)
        # The scrim closes it too: a tap on the dimmed work just below the strip.
        self.open_thread(page)
        page.mouse.click(before[0] + 8, before[1] + before[3] + 4)
        expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        self.assert_app_interactive(page)
        # Leave works with the sheet open; closing the sheet afterwards leaves the app usable.
        self.open_thread(page)
        bar.get_by_role("button", name="Leave", exact=True).tap(timeout=5000)
        expect(bar).to_have_count(0, timeout=10000)
        page.keyboard.press("Escape")
        expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        self.assert_app_interactive(page)

    def test_05_phone_thread_sheet_keeps_mute_and_leave_reachable(self) -> None:
        # Phone (Chromium, 390 x 844, touch): a thread opened in a live session is a modal sheet, and the strip
        # (live-ux: "never covers"; references: leave and mute stay reachable) stays above it and its scrim.
        self.start_host()
        guest = self.guest_join("chromium", phone=True)
        self.check_strip_over_thread(guest, "phone-390-chromium")

    def test_06_tablet_thread_panel_keeps_mute_and_leave_reachable(self) -> None:
        # iPad (WebKit emulation): a thread is the panel's non-modal card under the strip and the header (#1365); the strip stays whole.
        self.start_host()
        guest = self.guest_join("webkit", device="iPad (gen 7)")
        self.check_strip_over_thread(guest, "ipad-webkit")

    def test_07_phone_stage_opened_from_the_strip_over_a_thread(self) -> None:
        # The strip's View is usable while a thread is open. The stage lives in the pane under the sheet's scrim,
        # so the thread closes as the stage opens; Back to work is then on top and takes a tap.
        host = self.start_host()
        self.share_host_screen(host)
        guest = self.guest_join("chromium", phone=True)
        bar = self.bar(guest)
        # The sheet that offers the shared screen is put off, so the strip's View is what opens the stage with a thread open.
        self.put_off_shared_screen(guest)
        self.open_thread(guest)
        bar.get_by_role("button", name="View").tap(timeout=5000)
        stage = guest.get_by_role("region", name="Call view")
        expect(stage).to_be_visible()
        expect(guest.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        guest.wait_for_function(VIDEO_DECODED, timeout=60000)
        back = stage.get_by_role("button", name="Back to work")
        hit = back.evaluate(HIT_TEST)
        self.observed["phone-390-chromium-stage-over-thread"] = {"hitTest": hit}
        self.assertTrue(hit["ok"], f"Back to work is covered by {hit['top']} at {hit['centre']}")
        back.tap(timeout=5000)
        expect(stage).to_be_hidden()
        self.assert_app_interactive(guest)

    def test_08_pending_navigation_does_not_move_the_strip(self) -> None:
        # A navigation waiting for its code shows "Opening ..." over the work, not above the strip: the header,
        # the strip and the work keep their places (Spokoj: a control never changes place).
        self.start_host()
        held: list = []
        # A space's other views are fetched by the first press (joining is one) or when the browser is idle (#1178): the code of Tasks is
        # held from the start of the visit, or it would already be here and the move to Tasks would have nothing to wait for.
        guest = self.guest_join("chromium", phone=True, before=lambda page: page.route(re.compile(r"/assets/ProjectTasks-[^/]+\.js(?:\?.*)?$"), lambda route: held.append(route)))
        self.addCleanup(lambda: [route.abort("aborted") for route in held])
        expect(guest.locator(".route-progress")).to_have_count(0)
        boxes = """() => Object.fromEntries(['header', '.lv-bar', '.app__body'].map((s) => { const b = document.querySelector(s).getBoundingClientRect(); return [s, [b.x, b.y, b.width, b.height].map(Math.round)]; }))"""
        before = guest.evaluate(boxes)
        view_tab(guest, "Tasks", tap=True)
        pending = guest.locator(".route-progress")
        expect(pending).to_be_visible()
        self.assertEqual(guest.evaluate(boxes), before, "header, strip and work stay put while a navigation is pending")
        self.observed["phone-390-chromium-pending"] = before
        shot(guest, "live-reachability-phone-pending")
        # The strip stays usable under it, and Cancel is a 44 px target.
        hit = self.bar(guest).get_by_role("button", name="Leave", exact=True).evaluate(HIT_TEST)
        self.assertTrue(hit["ok"], f"Leave is covered by {hit['top']}")
        cancel = pending.get_by_role("button", name="Cancel", exact=True).bounding_box()
        assert cancel
        self.assertGreaterEqual(cancel["height"], 43.5)
        pending.get_by_role("button", name="Cancel", exact=True).tap()
        expect(pending).to_have_count(0)
        self.assertEqual(guest.evaluate(boxes), before)

    def test_09_stage_placeholder_covers_the_pane_while_its_code_is_held(self) -> None:
        # While the stage's chunk downloads, its placeholder is the same surface as the stage: absolute over the
        # pane (not a row in the flow that pushes the work), with its own way back.
        host = self.start_host()
        self.share_host_screen(host)
        guest = self.guest_join("chromium", phone=True)
        held: list = []
        guest.route(re.compile(r"/assets/CallView-[^/]+\.js(?:\?.*)?$"), lambda route: held.append(route))
        self.addCleanup(lambda: [route.abort("aborted") for route in held])
        bar = self.bar(guest)
        self.put_off_shared_screen(guest)
        # The strip's row (its controls) stays; the line about the screen goes once the call view shows it (C-87), which shortens the strip.
        before = bar.locator(".lv-row").bounding_box()
        bar.get_by_role("button", name="View").tap(timeout=5000)
        placeholder = guest.locator(".deferred-surface--stage")
        expect(placeholder).to_be_visible()
        geometry = placeholder.evaluate("""(el) => {
          const pane = document.getElementById('content').getBoundingClientRect();
          const b = el.getBoundingClientRect();
          return { position: getComputedStyle(el).position, box: [b.x, b.y, b.width, b.height].map(Math.round), pane: [pane.x, pane.y, pane.width, pane.height].map(Math.round) };
        }""")
        self.observed["phone-390-chromium-stage-placeholder"] = geometry
        self.assertEqual(geometry["position"], "absolute", "the placeholder is over the pane, not in the flow")
        self.assertEqual(geometry["box"], geometry["pane"], "the placeholder covers the pane box")
        self.assertEqual(bar.locator(".lv-row").bounding_box(), before, "the strip's row does not move while the call view's code is held")
        placeholder.get_by_role("button", name="Close call view").tap(timeout=5000)
        expect(placeholder).to_have_count(0)

    # ---- modality details of the strip over a thread sheet (#644) ----

    def check_more_over_thread(self, page: Page, label: str) -> None:
        """More, opened from the strip while a thread is open, is on top, takes the focus and is closed by Esc alone."""
        bar = self.bar(page)
        self.open_thread(page)
        bar.get_by_role("button", name="Call details and more").tap(timeout=5000)
        dialog = page.get_by_role("dialog", name="Call details", exact=True)
        expect(dialog).to_be_visible()
        page.wait_for_timeout(600)
        first = dialog.get_by_role("button").first
        hit = first.evaluate(HIT_TEST)
        centre = dialog.evaluate("(el) => { const b = el.getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return !!top && el.contains(top); }")
        self.observed[f"{label}-more-over-thread"] = {"firstControl": hit, "centreInside": centre}
        shot(page, f"live-reachability-{label}-more-over-thread")
        self.assertTrue(hit["ok"], f"{label}: the first control of More is covered by {hit['top']} at {hit['centre']}")
        self.assertTrue(centre, f"{label}: More is not painted under the thread")
        self.assertTrue(dialog.evaluate("(el) => el.contains(document.activeElement)"), f"{label}: focus is inside the visible dialog")
        if self.is_tablet(page):
            # Beside the panel's card, More is the strip's own popover under its button, laid over the card (#1365): the only one, and it is the dialog.
            self.assertEqual(page.locator(".lv-pop").count(), 1, f"{label}: More is one popover")
            self.assertTrue(dialog.evaluate("(el) => el.matches('.lv-pop')"), f"{label}: the dialog is the strip's popover")
        else:
            self.assertEqual(page.locator(".lv-pop").count(), 0, f"{label}: no hidden popover is left in the page")
        page.keyboard.press("Escape")
        expect(dialog).to_be_hidden()
        expect(page.locator(".lv-pop")).to_have_count(0)
        expect(bar.get_by_role("button", name="Call details and more")).to_be_focused()
        if self.is_tablet(page):
            # The thread is the panel's card, not a sheet (#1365): More closes alone, the card stays, and Esc in the card closes it.
            expect(page.locator("#details.ui-panel--float")).to_be_visible()
            expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
            page.locator(".ui-panel__close").first.focus()
            page.keyboard.press("Escape")
            expect(page.locator("#details")).to_have_count(0)
        else:
            expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(1)  # the thread stays
            page.keyboard.press("Escape")
            expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        self.assert_app_interactive(page)

    def check_invitation_card_stays_inert(self, host: Page, engine: str, label: str, **context) -> None:
        """An invitation card on screen is ordinary content: a thread sheet opened over it makes it inert on a phone; a tablet's card does not (#1365)."""
        self.use(engine)
        sessions = self.api(host, "GET", f"/api/v1/projects/{self.ids['project']}/live-sessions", status=200)["items"]
        self.api(host, "POST", f"/api/v1/live-sessions/{sessions[0]['id']}/invitations", {"recipientId": PEOPLE["kai"]["id"]}, status=201)
        page = self.page("kai", **context)
        page.goto("/inbox")
        item = page.locator(".nyc", has_text="invited you to a call")
        expect(item).to_have_count(1)
        open_item(item).get_by_role("button", name="Open").click()
        card = page.get_by_role("region", name="Invitation to a call")
        expect(card).to_be_visible()
        if page.locator(".ui-panel__close").first.is_visible():
            page.locator(".ui-panel__close").first.click()
            expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        later = card.get_by_role("button", name="Later")
        expect(later).to_be_visible()
        self.assertTrue(later.evaluate(HIT_TEST)["ok"], "the card takes pointer input before a sheet opens")
        self.open_thread(page)
        shot(page, f"live-reachability-{label}-invitation-under-thread")
        hit = later.evaluate(HIT_TEST)
        self.observed[f"{label}-invitation-under-thread"] = hit
        if self.is_tablet(page):
            # The thread is the panel's card under the strip, which the invitation is part of: the card stays usable and nothing is inert (#1365).
            self.assertTrue(hit["ok"], f"{label}: Later is covered by {hit['top']} beside the thread's card")
            self.assertFalse(later.evaluate("(el) => !!el.closest('[inert]')"), f"{label}: the invitation card is not made inert by the card")
            self.assert_app_interactive(page)
            page.locator(".ui-panel__close").first.focus()
            page.keyboard.press("Escape")
            expect(page.locator("#details")).to_have_count(0)
        else:
            self.assertFalse(hit["ok"], f"{label}: Later is still topmost under the thread sheet")
            self.assertTrue(later.evaluate("(el) => !!el.closest('[inert]')"), f"{label}: the invitation card is inert while the sheet is open")
            page.keyboard.press("Escape")
            expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        self.assertTrue(later.evaluate(HIT_TEST)["ok"], "the card is usable again once the sheet closes")

    def test_10_phone_more_over_a_thread(self) -> None:
        self.start_host()
        self.check_more_over_thread(self.guest_join("chromium", phone=True), "phone-390-chromium")

    def test_11_tablet_more_over_a_thread_chromium(self) -> None:
        self.start_host()
        self.check_more_over_thread(self.guest_join("chromium", device="iPad (gen 7)"), "ipad-chromium")

    def test_12_tablet_more_over_a_thread_webkit(self) -> None:
        self.start_host()
        self.check_more_over_thread(self.guest_join("webkit", device="iPad (gen 7)"), "ipad-webkit")

    def test_13_tablet_popover_closes_when_a_thread_opens(self) -> None:
        # A popover that is open under the strip closes when the thread opens (the press on the replies button is outside it, #1365), and the
        # thread's card opens beside a page with no hidden, focusable dialog.
        self.start_host()
        page = self.guest_join("webkit", device="iPad (gen 7)")
        bar = self.bar(page)
        bar.get_by_role("button", name="Call details and more").tap(timeout=5000)
        popover = page.locator(".lv-pop")
        expect(popover).to_be_visible()
        self.open_thread(page)
        expect(popover).to_have_count(0)
        self.assertFalse(page.evaluate("() => !!document.activeElement?.closest('.lv-pop')"))

    def test_14_phone_invitation_card_is_inert_under_a_thread(self) -> None:
        host = self.start_host()
        self.check_invitation_card_stays_inert(host, "chromium", "phone-390-chromium", phone=True)

    def test_15_tablet_invitation_card_stays_usable_beside_a_thread(self) -> None:
        host = self.start_host()
        self.check_invitation_card_stays_inert(host, "webkit", "ipad-webkit", device="iPad (gen 7)")

    def test_16_leave_under_a_thread_frees_the_whole_screen_and_the_focus(self) -> None:
        # Leave removes the strip and the focused button: the sheet then starts at the top and holds the focus,
        # so Esc closes it, and Esc with nothing focused never closes a sheet by itself.
        self.start_host()
        page = self.guest_join("chromium", phone=True)
        bar = self.bar(page)
        self.open_thread(page)
        bar.get_by_role("button", name="Leave", exact=True).tap(timeout=5000)
        expect(bar).to_have_count(0, timeout=10000)
        top = page.evaluate("() => document.querySelector('.ui-overlay[data-state=\"open\"]').getBoundingClientRect().top")
        self.assertEqual(round(top), 0, "the frame no longer keeps room for a strip that is gone")
        self.assertTrue(page.evaluate("() => !!document.activeElement?.closest('.ui-overlay__surface')"), "focus moved into the sheet")
        page.keyboard.press("Escape")
        expect(page.locator(".ui-overlay[data-state='open']")).to_have_count(0)
        self.assert_app_interactive(page)


    def test_17_iphone_call_view_grid_pin_screen_landscape_and_the_system_player(self) -> None:
        # The phone's call view (C-87, #1707) on WebKit with an iPhone's size and touch. iPhone Safari has no full screen for an element: the shared
        # screen's own video goes to the system player (webkitEnterFullscreen), so the emulation is made to have exactly that, and the call is recorded.
        host = self.start_host()
        self.share_host_screen(host)
        iphone_safari = """(() => {
          Element.prototype.requestFullscreen = undefined; Element.prototype.webkitRequestFullscreen = undefined;
          Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => false });
          HTMLVideoElement.prototype.webkitEnterFullscreen = function () { window.__systemPlayer = (window.__systemPlayer || 0) + 1; };
        })();"""
        guest = self.guest_join("webkit", device="iPhone 13", before=lambda page: page.add_init_script(iphone_safari))
        self.put_off_shared_screen(guest)
        header = guest.locator("header.top, header.phead")
        view = guest.get_by_role("region", name="Call view")
        # On a phone the header's slot is the quiet "In call" pill (C-87, the founder's calls mockup); a tap opens the call view.
        pill = header.get_by_role("button", name="In call", exact=True)
        expect(pill).to_be_visible()
        hit = pill.evaluate(HIT_TEST)
        self.assertTrue(hit["ok"], f"In call is covered by {hit['top']} at {hit['centre']}")
        self.assertGreaterEqual(pill.bounding_box()["height"], 39.5, "a touch target")
        shot(guest, "live-callview-iphone-webkit-in-call-pill")
        pill.tap()
        expect(view).to_be_visible()
        expect(pill).to_have_attribute("aria-pressed", "true")
        # The call view opened by hand shows everyone alike (Grid): two tiles, in two columns on a phone's width, and its controls take a tap.
        tiles = view.locator(".lv-grid > .lv-tile")
        expect(tiles).to_have_count(2)
        for control in (view.get_by_role("radio", name="Grid"), view.get_by_role("radio", name="Speaker"), view.get_by_role("button", name="Back to work")):
            hit = control.evaluate(HIT_TEST)
            self.assertTrue(hit["ok"], f"covered by {hit['top']} at {hit['centre']}")
            self.assertGreaterEqual(control.bounding_box()["height"], 31.5)
        shot(guest, "live-callview-iphone-webkit-grid")
        # No hover: a tap on a tile shows its Pin for a few seconds; Pin makes that person big for this phone alone.
        host_tile = view.get_by_role("group", name=re.compile("^Nia"))
        host_tile.tap(position={"x": 20, "y": 20})
        pin = host_tile.get_by_role("button", name="Pin Nia, only for you")
        expect(pin).to_be_visible()
        pin.tap()
        expect(view.get_by_role("radio", name="Speaker")).to_have_attribute("aria-checked", "true")
        expect(view.locator(".lv-big").get_by_role("group", name="Nia Okafor")).to_be_visible()
        expect(host.get_by_role("button", name=re.compile("^Unpin"))).to_have_count(0)
        view.locator(".lv-big").get_by_role("button", name="Unpin Nia").tap()
        # Unpinned, the shared screen is big, with no zoom buttons (a phone pinches); its full screen is the system player.
        screen = view.locator(".lv-big .lv-screen")
        expect(screen).to_be_visible()
        guest.wait_for_function(VIDEO_DECODED, timeout=60000)
        expect(view.get_by_role("group", name="Zoom")).to_be_hidden()
        shot(guest, "live-callview-iphone-webkit-screen")
        view.get_by_role("button", name="Full screen").tap()
        guest.wait_for_function("() => window.__systemPlayer === 1", timeout=5000)
        # Sideways: no header, the strip's row holds Back to work, and the screen has the whole height.
        guest.set_viewport_size({"width": 844, "height": 390})
        expect(view).to_be_visible()
        expect(header).to_be_hidden()
        back = self.bar(guest).get_by_role("button", name="Back to work")
        expect(view.get_by_role("button", name="Back to work")).to_have_count(0)
        hit = back.evaluate(HIT_TEST)
        self.assertTrue(hit["ok"], f"Back to work is covered by {hit['top']} at {hit['centre']}")
        strip = self.bar(guest).bounding_box()
        self.assertLessEqual(back.bounding_box()["y"], strip["y"] + strip["height"] + 1, "Back to work is in the strip's row")
        self.assertGreater(screen.bounding_box()["height"], 280, "the screen has the height the strip leaves")
        overflow = guest.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
        self.assertLessEqual(overflow, 0, "no horizontal overflow sideways")
        shot(guest, "live-callview-iphone-webkit-landscape")
        guest.set_viewport_size({"width": 390, "height": 664})
        view.get_by_role("button", name="Back to work").tap()
        expect(view).to_be_hidden()
        self.assert_app_interactive(guest)


    def test_18_phone_screen_pinch_zooms_double_tap_fits_and_full_screen_keeps_the_strip(self) -> None:
        # The phone's way to the screen's zoom (C-87, #1707): two fingers zoom, a double tap fits again, there are no zoom buttons; full screen on a
        # phone that has it keeps the strip's microphone, camera and Leave. Fingers are pointer events of the touch kind, as the browser sends them.
        host = self.start_host()
        self.share_host_screen(host)
        guest = self.guest_join("chromium", phone=True)
        self.put_off_shared_screen(guest)
        header = guest.locator("header.top, header.phead")
        view = guest.get_by_role("region", name="Call view")
        header.get_by_role("button", name="In call", exact=True).tap()
        expect(view).to_be_visible()
        view.get_by_role("radio", name="Speaker").tap()
        screen = view.locator(".lv-big .lv-screen")
        expect(screen).to_be_visible()
        guest.wait_for_function(VIDEO_DECODED, timeout=60000)
        pane = view.locator(".lv-stage__view")
        # No zoom buttons are drawn where there is no hover (the group is display: none); the screen's state is its class.
        shown = view.locator(".lv-screen")
        expect(shown).to_have_class(re.compile(r"\bis-fit\b"))
        expect(view.get_by_role("group", name="Zoom")).to_have_count(0)
        fingers = """(el, spread) => {
          const box = el.getBoundingClientRect();
          const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
          const fire = (type, id, x, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', pointerId: id, isPrimary: id === 1, clientX: x, clientY: y }));
          fire('pointerdown', 1, cx - 40, cy); fire('pointerdown', 2, cx + 40, cy);
          for (let step = 1; step <= 8; step++) { fire('pointermove', 1, cx - 40 - step * spread, cy); fire('pointermove', 2, cx + 40 + step * spread, cy); }
          fire('pointerup', 2, cx + 40 + 8 * spread, cy); fire('pointerup', 1, cx - 40 - 8 * spread, cy);
        }"""
        pane.evaluate(fingers, 10)
        expect(shown).to_have_class(re.compile(r"\bis-zoomed\b"))
        shot(guest, "live-callview-phone-chromium-pinched")
        taps = """(el) => {
          const box = el.getBoundingClientRect();
          const x = box.x + box.width / 2, y = box.y + box.height / 2;
          const fire = (type) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', pointerId: 1, isPrimary: true, clientX: x, clientY: y }));
          fire('pointerdown'); fire('pointerup'); fire('pointerdown'); fire('pointerup');
        }"""
        pane.evaluate(taps)
        expect(shown).to_have_class(re.compile(r"\bis-fit\b"))
        # Full screen holds the strip and the call view; the microphone, camera and Leave stay where they are, and it ends with the share.
        bar = self.bar(guest)
        before = bar.locator(".lv-row").bounding_box()
        view.get_by_role("button", name="Full screen").tap()
        guest.wait_for_function("() => !!document.fullscreenElement")
        expect(bar.get_by_role("button", name="Leave", exact=True)).to_be_visible()
        self.assertEqual(bar.locator(".lv-row").bounding_box()["height"], before["height"])
        shot(guest, "live-callview-phone-chromium-full-screen")
        view.get_by_role("button", name="Exit full screen").tap()
        guest.wait_for_function("() => !document.fullscreenElement")
        view.get_by_role("button", name="Back to work").tap()
        expect(view).to_be_hidden()


if __name__ == "__main__":
    unittest.main()
