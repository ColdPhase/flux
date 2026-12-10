"""Browser journeys for the preview before a call (#1706, C-86) and the Camera choice with its background (#1708).

Runs only with ``FLUX_UI_LIVE=1`` against the pinned self-hosted SFU, through
``scripts/ci_test.sh <ref> live chromium test_live_preview`` or ``FLUX_LIVE_UI_PATTERN=test_live_preview.py scripts/check_live_ui.sh``.
Real Chromium clients use Chromium's fake microphone and camera, which beep and draw a moving pattern; a headless browser has no GPU,
so a background is made with whatever the software renderer gives (the cost is measured in ``call_background_cost.py``, not here).

What is checked:

* every way into a call opens the preview first, and nothing is sent until its Join: no media socket, no session, no capture without a tap;
* Enter joins, focus starts on Join, Escape, Cancel and the header's button again close it, and the camera's light goes off (the tracks end);
* Join publishes the very tracks the preview showed: no second ``getUserMedia``;
* the start state is as last time, only where the browser already allows it;
* a background is made on the device: the files come from Flux, never from a third-party host, and only once a background is chosen;
* a background that stops making frames after the first one takes the failed start's path: the plain camera, the one sentence (C-92, #1751);
* the controls and text lines of the preview stay within the design's counts, on a computer and on a phone.

WebKit and physical devices are not covered here; the independent reviewer runs WebKit on the final head.
"""

from __future__ import annotations

import re
import unittest
from urllib.parse import urlsplit

from playwright.sync_api import Page, expect

from app_select import choose
from call_preview import confirm_preview, join_button, preview
from test_app_shell import ORIGIN, shot
from test_live_sessions import LIVE, LiveBase, PEOPLE, live_tracks

# What is handed to WebRTC, as it is handed: every video track given to a sender (publishing, or a replaced track) is played in a hidden element and its
# first frames are measured (mean colour of 32x18 samples). Chromium's fake camera is a green picture; a picture background of Flux's is blue-grey or sand.
PUBLISH_PROBE = """
(() => {
  window.__published = [];
  const sample = (track, via) => {
    if (!track || track.kind !== 'video') return;
    const entry = { via, id: track.id, frames: [] };
    window.__published.push(entry);
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.setAttribute('style', 'position:fixed;left:0;top:0;width:4px;height:4px;opacity:0;pointer-events:none');
    video.srcObject = new MediaStream([track]);
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 18;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const onFrame = () => {
      ctx.drawImage(video, 0, 0, 32, 18);
      const data = ctx.getImageData(0, 0, 32, 18).data; let r = 0, g = 0, b = 0; const n = data.length / 4;
      for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
      entry.frames.push({ r: r / n, g: g / n, b: b / n });
      if (entry.frames.length < 8) video.requestVideoFrameCallback(onFrame);
    };
    document.addEventListener('DOMContentLoaded', () => document.body.appendChild(video), { once: true });
    if (document.body) document.body.appendChild(video);
    video.requestVideoFrameCallback(onFrame);
    video.play().catch(() => {});
  };
  const PC = window.RTCPeerConnection;
  const add = PC.prototype.addTransceiver;
  PC.prototype.addTransceiver = function (trackOrKind, init) { if (typeof trackOrKind !== 'string') sample(trackOrKind, 'addTransceiver'); return add.call(this, trackOrKind, init); };
  const addTrack = PC.prototype.addTrack;
  PC.prototype.addTrack = function (track, ...streams) { sample(track, 'addTrack'); return addTrack.call(this, track, ...streams); };
  const replace = RTCRtpSender.prototype.replaceTrack;
  RTCRtpSender.prototype.replaceTrack = function (track) { sample(track, 'replaceTrack'); return replace.call(this, track); };
})();
"""

# A test hook from the browser's side, with no code of the app (the way `window.__denyCamera` works): the processed track's sink, which the page
# transfers to the background's worker, forwards frames to the real track until `window.__blurStall` is set; then a write never finishes, as when the
# GPU is lost and the worker is stuck. `window.__blurWritten` counts the frames that reached the processed track.
STALL_PROBE = """
(() => {
  const Real = window.MediaStreamTrackGenerator;
  if (!Real) return;
  window.__blurWritten = 0;
  window.MediaStreamTrackGenerator = function (init) {
    const generator = new Real(init);
    const real = generator.writable.getWriter();
    const sink = new WritableStream({
      write: (frame) => { if (window.__blurStall) return new Promise(() => {}); window.__blurWritten += 1; return real.write(frame); },
      close: () => real.close().catch(() => {}),
      abort: (reason) => real.abort(reason).catch(() => {}),
    });
    Object.defineProperty(generator, 'writable', { value: sink });
    return generator;
  };
})();
"""

CONTROLS = "button, a[href], input, select, textarea, [role='combobox'], [role='radio'], [role='switch'], [tabindex='0']"


@unittest.skipUnless(LIVE, "set FLUX_UI_LIVE=1 (scripts/check_live_ui.sh)")
class CallPreviewJourneys(LiveBase):
    def space(self, name: str, *people: str) -> str:
        """A space of its own, so a call of one journey is never the next one's; its conversation is the call's place."""
        ada = self.page("ada")
        project = self.api(ada, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/projects", {"name": name, "visibility": "restricted"}, status=201)
        for key in people:
            self.api(ada, "POST", f"/api/v1/projects/{project['id']}/grants", {"principal": {"kind": "human", "id": PEOPLE[key]["id"]}, "role": "contributor"}, status=201)
        ada.context.close()
        return project["id"]

    def sessions(self, page: Page, pid: str) -> list[dict]:
        return self.api(page, "GET", f"/api/v1/projects/{pid}/live-sessions", status=200)["items"]

    def header_call(self, page: Page):
        header = page.locator("header.top, header.phead")
        # "Call", or "Join" while the call stays joinable for a while after everyone has left it.
        return header.get_by_role("button", name=re.compile("^(Call|Join)$")).and_(header.locator(".lv-entry__btn:not(.lv-entry__btn--why)"))

    def phone_call(self, page: Page) -> None:
        """On a phone Call is the first row of the space's More (#1239), not a button of the header."""
        page.locator("header.phead").get_by_role("button", name=re.compile("^More")).first.click()
        page.get_by_role("menu", name="More").get_by_role("menuitem", name=re.compile("^(Call|Join)")).click()

    def open_preview(self, page: Page, pid: str):
        page.goto(f"/projects/{pid}")
        expect(page.locator("header.top, header.phead").first).to_be_visible()
        self.header_call(page).click()
        pane = preview(page)
        expect(pane).to_be_visible(timeout=15000)
        return pane

    def live_count(self, page: Page, kind: str, state: str = "live") -> int:
        return sum(1 for track in live_tracks(page) if track["kind"] == kind and track["state"] == state)

    # ---- The preview opens first and sends nothing ----

    def test_01_every_way_in_opens_the_preview_and_nothing_is_sent_before_join(self) -> None:
        self.seed()
        pid = self.space("Preview first", "nia", "jonas")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        # The first time both devices are off and the browser has been asked for nothing; no media socket, no session.
        expect(join_button(nia)).to_have_text("Start call")
        expect(join_button(nia)).to_be_focused()
        expect(pane).to_contain_text("Nothing is sent until you join.")
        expect(pane.get_by_role("button", name=re.compile("^Camera off"))).to_be_visible()
        expect(pane.get_by_role("button", name=re.compile("^Microphone off"))).to_be_visible()
        self.assertEqual(nia.evaluate("({ gum: window.__live.gum, gdm: window.__live.gdm, sockets: window.__live.sockets })"), {"gum": 0, "gdm": 0, "sockets": 0})
        self.assertEqual([item for item in self.sessions(nia, pid) if item["context"]["id"] == pid], [], "no call exists before Join")
        self.assertEqual(self.bar(nia).count(), 0, "the call's strip is not there before Join")
        shot(nia, "live-desktop-1440-preview-first-time")
        # The header's button, pressed again, closes it; Cancel and Escape do too, and nothing was made.
        self.header_call(nia).click()
        expect(pane).to_have_count(0)
        self.header_call(nia).click()
        expect(pane).to_be_visible()
        pane.get_by_role("button", name="Cancel", exact=True).click()
        expect(pane).to_have_count(0)
        self.header_call(nia).click()
        expect(pane).to_be_visible()
        nia.keyboard.press("Escape")
        expect(pane).to_have_count(0)
        self.assertEqual(nia.evaluate("window.__live.sockets"), 0)
        self.assertEqual([item for item in self.sessions(nia, pid) if item["context"]["id"] == pid], [])
        # Focus starts on Join, and Enter joins.
        self.header_call(nia).click()
        expect(join_button(nia)).to_be_focused()
        nia.keyboard.press("Enter")
        expect(preview(nia)).to_have_count(0)
        expect(self.bar(nia).get_by_role("status").first).to_contain_text("Live", timeout=30000)
        self.assertEqual(nia.evaluate("window.__live.gum + window.__live.gdm"), 0, "joining asks the browser for nothing")
        expect(self.bar(nia).get_by_role("button", name=re.compile("^Microphone off"))).to_be_visible()

    def test_02_the_preview_is_the_way_into_a_call_that_is_running_too(self) -> None:
        """Header Join, the Inbox's or strip's invitation Join and a conversation line's Join all open the preview first."""
        self.seed()
        pid = self.space("Join through the preview", "nia", "jonas")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        confirm_preview(nia)
        expect(self.bar(nia).get_by_role("status").first).to_contain_text("Live", timeout=30000)
        jonas = self.page("jonas")
        jonas.goto(f"/projects/{pid}")
        join = jonas.locator("header.top").get_by_role("button", name="Join", exact=True)
        expect(join).to_be_visible(timeout=20000)
        join.click()
        pane = preview(jonas)
        expect(pane).to_be_visible()
        expect(join_button(jonas)).to_have_text("Join")
        expect(pane).to_contain_text("Nia is in the call")
        self.assertEqual(self.bar(jonas).count(), 0, "not in the call yet")
        self.assertEqual(jonas.evaluate("window.__live.sockets"), 0, "no media connection before Join")
        jonas.keyboard.press("Escape")
        expect(pane).to_have_count(0)
        # Still not in: Nia is alone in the call.
        expect(self.bar(nia).locator(".lv-face")).to_have_count(1)
        join.click()
        confirm_preview(jonas)
        expect(self.bar(jonas).locator(".lv-face")).to_have_count(2, timeout=30000)
        for page in (jonas, nia):
            self.bar(page).get_by_role("button", name="Leave", exact=True).click()

    # ---- Devices: released on Cancel, published as they were on Join ----

    def test_03_devices_are_released_on_cancel_and_published_unchanged_on_join(self) -> None:
        self.seed()
        pid = self.space("Preview devices", "nia", "jonas")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        pane.get_by_role("button", name=re.compile("^Microphone off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Microphone on"))).to_be_visible()
        # Your own picture plays in the preview; the meter has its word as its text alternative.
        video = pane.locator("video")
        expect(video).to_have_count(1)
        nia.wait_for_function("() => { const v = document.querySelector('section.lv-prev video'); return !!v && v.videoWidth > 0 && !v.paused; }")
        meter = pane.get_by_role("img", name=re.compile("^Microphone level: (Speaking|Quiet)$"))
        expect(meter).to_be_visible()
        self.assertEqual(nia.evaluate("window.__live.sockets"), 0, "the preview's tracks belong to no room")
        self.assertEqual(self.live_count(nia, "video"), 1)
        self.assertEqual(self.live_count(nia, "audio"), 1)
        shot(nia, "live-desktop-1440-preview-devices-on")
        # Cancel: every capture stops, so the camera's light goes off, and no call was made.
        pane.get_by_role("button", name="Cancel", exact=True).click()
        expect(pane).to_have_count(0)
        nia.wait_for_function("() => window.__live.tracks.every((t) => t.readyState === 'ended')")
        self.assertEqual(self.live_count(nia, "video"), 0)
        self.assertEqual(self.live_count(nia, "audio"), 0)
        self.assertEqual([item for item in self.sessions(nia, pid) if item["context"]["id"] == pid], [])
        # The next preview starts as the devices were last left (on), because the browser already allows them.
        self.header_call(nia).click()
        pane = preview(nia)
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        expect(pane.get_by_role("button", name=re.compile("^Microphone on"))).to_be_visible()
        captured = nia.evaluate("window.__live.gum")
        self.assertEqual(captured, 4)
        # Join publishes those same tracks: no new capture, and the strip shows both on.
        confirm_preview(nia)
        bar = self.bar(nia)
        expect(bar.get_by_role("button", name=re.compile("^Microphone on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        expect(bar.get_by_role("button", name=re.compile("^Camera on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        self.assertEqual(nia.evaluate("window.__live.gum"), captured, "Join captured nothing again")
        # Someone else in the call sees Nia's camera and hears her microphone.
        jonas = self.page("jonas")
        jonas.goto(f"/projects/{pid}")
        jonas.locator("header.top").get_by_role("button", name="Join", exact=True).click()
        expect(preview(jonas).get_by_role("button", name=re.compile("^Camera off"))).to_be_visible()
        confirm_preview(jonas)
        expect(self.bar(jonas).locator(".lv-face")).to_have_count(2, timeout=30000)
        self.bar(jonas).get_by_role("button", name="Call details and more", exact=True).click()
        details = jonas.get_by_role("dialog", name="Call details", exact=True)
        expect(details.locator(".lv-person", has_text="Nia Okafor")).to_contain_text("camera on", timeout=20000)
        jonas.keyboard.press("Escape")
        # Leaving ends what the call published: the camera's light goes off.
        bar.get_by_role("button", name="Leave", exact=True).click()
        expect(bar).to_have_count(0)
        nia.wait_for_function("() => window.__live.tracks.every((t) => t.readyState === 'ended')")
        self.bar(jonas).get_by_role("button", name="Leave", exact=True).click()

    def test_04_the_start_state_is_as_last_time_and_asks_for_nothing_first(self) -> None:
        self.seed()
        pid = self.space("Preview start state", "nia")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        self.assertEqual(nia.evaluate("window.__live.gum"), 0)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        # Microphone stays off: Join with the camera only; the strip says so.
        confirm_preview(nia)
        bar = self.bar(nia)
        expect(bar.get_by_role("button", name=re.compile("^Camera on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        expect(bar.get_by_role("button", name=re.compile("^Microphone off"))).to_be_visible()
        bar.get_by_role("button", name="Leave", exact=True).click()
        expect(bar).to_have_count(0)
        # The next preview is as that one was.
        self.header_call(nia).click()
        pane = preview(nia)
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        expect(pane.get_by_role("button", name=re.compile("^Microphone off"))).to_be_visible()
        pane.get_by_role("button", name=re.compile("^Camera on")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera off"))).to_be_visible()
        pane.get_by_role("button", name="Cancel", exact=True).click()
        # Where the browser has not allowed the devices, the preview starts them off even if they were on, and asks for nothing.
        nia.context.clear_permissions()
        nia.reload()
        self.header_call(nia).click()
        pane = preview(nia)
        expect(pane.get_by_role("button", name=re.compile("^Camera off"))).to_be_visible()
        before = nia.evaluate("window.__live.gum")
        self.assertEqual(before, 0, "no capture when the browser has not allowed the device")
        pane.get_by_role("button", name="Cancel", exact=True).click()

    def test_05_audio_settings_open_from_the_preview_and_escape_goes_one_level(self) -> None:
        self.seed()
        pid = self.space("Preview audio settings", "nia")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name="Audio settings", exact=True).click()
        dialog = nia.get_by_role("dialog", name="Audio settings")
        expect(dialog).to_be_visible()
        expect(dialog.get_by_role("combobox", name="Microphone")).to_be_visible()
        nia.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(pane).to_be_visible()
        # An open select closes first, too.
        choose(pane.get_by_role("combobox", name="Background"), label="Blur")
        expect(pane.get_by_role("combobox", name="Background")).to_contain_text("Blur")
        pane.get_by_role("combobox", name="Background").click()
        nia.keyboard.press("Escape")
        expect(pane).to_be_visible()
        nia.keyboard.press("Escape")
        expect(pane).to_have_count(0)

    def test_06_the_preview_keeps_to_its_controls_and_lines(self) -> None:
        self.seed()
        pid = self.space("Preview counts", "nia", "jonas")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        controls = pane.locator(CONTROLS).evaluate_all("els => els.filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden').length")
        self.assertLessEqual(controls, 8, "at most 8 controls on a computer")
        lines = pane.locator(".lv-prev__place, .lv-prev__who, .lv-prev__line, .lv-prev__problem").evaluate_all("els => els.filter((el) => el.getClientRects().length).length")
        self.assertLessEqual(lines, 4, "at most 4 lines of text on a computer")
        # The whole work area under the header is covered, and the header stays usable.
        expect(self.header_call(nia)).to_have_attribute("aria-expanded", "true")
        pane.get_by_role("button", name="Cancel", exact=True).click()

    def test_07_a_phone_gets_a_sheet_with_big_buttons(self) -> None:
        self.seed()
        pid = self.space("Preview on a phone", "nia")
        nia = self.page("nia", phone=True)
        nia.goto(f"/projects/{pid}")
        expect(nia.locator("header.top, header.phead").first).to_be_visible()
        self.phone_call(nia)
        sheet = preview(nia)
        expect(sheet).to_be_visible(timeout=15000)
        expect(sheet.get_by_role("heading", name="Start a call")).to_be_visible()
        expect(join_button(nia)).to_be_focused()
        controls = sheet.locator(CONTROLS).evaluate_all("els => els.filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden').length")
        self.assertLessEqual(controls, 7, "at most 7 controls on a phone")
        for name in (re.compile("^Microphone"), re.compile("^Camera")):
            box = sheet.get_by_role("button", name=name).first.bounding_box()
            self.assertGreaterEqual(min(box["width"], box["height"]), 44, f"{name.pattern} is at least 44 px")
        sheet.get_by_role("button", name="Camera off · turn on").click()
        expect(sheet.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        nia.wait_for_function("() => window.__live.tracks.some((t) => t.kind === 'video' && t.readyState === 'live')")
        shot(nia, "live-phone-390-preview")
        # × is Cancel: the camera's light goes off.
        sheet.get_by_role("button", name="Cancel", exact=True).click()
        expect(sheet).to_have_count(0)
        nia.wait_for_function("() => window.__live.tracks.every((t) => t.readyState === 'ended')")
        self.phone_call(nia)
        confirm_preview(nia)
        expect(self.bar(nia)).to_be_visible(timeout=20000)
        self.bar(nia).get_by_role("button", name="Call details and more", exact=True).click()
        details = nia.get_by_role("dialog", name="Call details", exact=True)
        details.get_by_role("button", name="Camera settings").click()
        expect(nia.get_by_role("dialog", name="Camera settings")).to_be_visible()
        shot(nia, "live-phone-390-camera-settings")
        nia.keyboard.press("Escape")
        self.bar(nia).get_by_role("button", name="Leave", exact=True).click()

    # ---- A background is made on the device, from files Flux serves ----

    def test_08_a_background_loads_only_when_chosen_and_never_from_a_third_party(self) -> None:
        self.seed()
        pid = self.space("Preview background", "nia", "jonas")
        nia = self.page("nia")
        requests: list[str] = []
        nia.on("request", lambda request: requests.append(request.url))
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        nia.wait_for_function("() => { const v = document.querySelector('section.lv-prev video'); return !!v && v.videoWidth > 0; }")
        heavy = re.compile(r"/assets/(mediapipe-|selfie_segmenter-|background-[A-Za-z0-9_-]+\.js)")
        self.assertEqual([url for url in requests if heavy.search(url)], [], "nothing of the background is loaded before one is chosen")
        choose(pane.get_by_role("combobox", name="Background"), label="Blur")
        expect(pane.get_by_role("combobox", name="Background")).to_contain_text("Blur")
        nia.wait_for_function("() => window.__live.tracks.length > 0")
        # The first processed frame comes before the picture is shown as the background.
        expect(pane.get_by_text("Getting the background ready…")).to_have_count(0, timeout=60000)
        expect(pane.get_by_text("This browser can’t change the background.")).to_have_count(0)
        shot(nia, "live-desktop-1440-preview-blur")
        # C-92 (#1742): the background is made in its own worker, so the page's main thread has no long task while it runs.
        self.assertTrue(any("/assets/background-worker-" in url for url in requests), f"the background runs in its worker: {requests[-12:]}")
        long_tasks = nia.evaluate("""() => new Promise((resolve) => {
          const seen = []; const observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) seen.push(Math.round(e.duration)); });
          observer.observe({ type: 'longtask' }); setTimeout(() => { observer.disconnect(); resolve(seen); }, 5000); })""")
        print(f"preview: main-thread long tasks in 5 s with Blur on: {long_tasks}", flush=True)
        self.assertLessEqual(len(long_tasks), 1, f"a background costs the page no long tasks (one stray task is the host's): {long_tasks}")
        # A picture, then none, then blur again: each choice is applied, none fails silently.
        camera = nia.get_by_role("button", name="Camera settings")
        choose(pane.get_by_role("combobox", name="Background"), label="Slate")
        expect(pane.get_by_text("Getting the background ready…")).to_have_count(0, timeout=60000)
        expect(pane.get_by_text("This browser can’t change the background.")).to_have_count(0)
        choose(pane.get_by_role("combobox", name="Background"), label="None")
        choose(pane.get_by_role("combobox", name="Background"), label="Blur")
        expect(pane.get_by_text("Getting the background ready…")).to_have_count(0, timeout=60000)
        self.assertEqual(camera.count(), 0, "the strip's camera arrow is not in the preview")
        # Every request went to Flux or to its media server: no CDN, no third-party host.
        origin_host = urlsplit(ORIGIN).netloc
        hosts = {urlsplit(url).netloc for url in requests if urlsplit(url).scheme in ("http", "https", "ws", "wss")}
        allowed = {origin_host, urlsplit(ORIGIN).hostname}
        stray = sorted(host for host in hosts if host and host not in allowed)
        self.assertEqual(stray, [], f"the background files come from Flux: {sorted(hosts)}")
        files = [url for url in requests if heavy.search(url)]
        self.assertTrue(any(url.endswith(".wasm") for url in files), f"the WebAssembly was fetched from Flux: {files}")
        self.assertTrue(any(".tflite" in url for url in files), f"the model was fetched from Flux: {files}")
        # The WebAssembly is served as such, compressed, and cached for good.
        wasm = next(url for url in files if url.endswith(".wasm"))
        answer = nia.request.get(wasm, headers={"accept-encoding": "br"})
        self.assertEqual(answer.status, 200)
        self.assertEqual(answer.headers["content-type"], "application/wasm")
        self.assertIn("immutable", answer.headers["cache-control"])
        pane.get_by_role("button", name="Cancel", exact=True).click()

    def test_09_the_content_security_policy_is_not_broken_by_the_background(self) -> None:
        self.seed()
        pid = self.space("Preview CSP", "nia")
        nia = self.page("nia")
        refused: list[str] = []
        nia.on("console", lambda message: refused.append(message.text) if "Content Security Policy" in message.text or "Refused to" in message.text else None)
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        choose(pane.get_by_role("combobox", name="Background"), label="Blur")
        expect(pane.get_by_text("Getting the background ready…")).to_have_count(0, timeout=60000)
        self.assertEqual(refused, [], "the browser refused nothing")
        pane.get_by_role("button", name="Cancel", exact=True).click()

    def test_10_the_camera_choice_is_remembered_on_this_browser_and_changes_in_the_call(self) -> None:
        self.seed()
        pid = self.space("Camera choice", "nia")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        choose(pane.get_by_role("combobox", name="Background"), label="Sand")
        expect(pane.get_by_text("Getting the background ready…")).to_have_count(0, timeout=60000)
        confirm_preview(nia)
        bar = self.bar(nia)
        expect(bar.get_by_role("button", name=re.compile("^Camera on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        # The strip's camera arrow opens the very same choice.
        bar.get_by_role("button", name="Camera settings").click()
        panel = nia.get_by_role("dialog", name="Camera settings")
        expect(panel).to_be_visible()
        expect(panel.get_by_role("radio", name="Sand")).to_have_attribute("aria-checked", "true")
        expect(panel).to_contain_text("Made on this device, before anything is sent.")
        # The choice keeps to its count: at most 19 controls and 4 lines of text.
        controls = panel.locator(CONTROLS).evaluate_all("els => els.filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden').length")
        self.assertLessEqual(controls, 19, "the Camera choice has at most 19 controls")
        lines = panel.locator("p").evaluate_all("els => els.filter((el) => el.getClientRects().length && el.textContent.trim()).length")
        self.assertLessEqual(lines, 4, "the Camera choice has at most 4 lines of text")
        shot(nia, "live-desktop-1440-camera-settings")
        panel.get_by_role("radio", name="Blur").click()
        expect(panel.get_by_role("radio", name="Blur")).to_have_attribute("aria-checked", "true")
        nia.keyboard.press("ArrowRight")
        expect(panel.get_by_role("radio", name="Sand")).to_have_attribute("aria-checked", "true")
        nia.keyboard.press("Escape")
        expect(panel).to_have_count(0)
        stored = nia.evaluate("JSON.parse(localStorage.getItem('flux.live.camera'))")
        self.assertEqual(stored["background"], "sand")
        bar.get_by_role("button", name="Leave", exact=True).click()
        # A new preview, a new tab of this browser: the choice is still Sand.
        nia.reload()
        self.header_call(nia).click()
        expect(preview(nia).get_by_role("combobox", name="Background")).to_contain_text("Sand")
        preview(nia).get_by_role("button", name="Cancel", exact=True).click()

    def published_frames(self, page: Page, count: int = 5) -> list[dict]:
        """The first frames of the newest video track handed to a sender (see PUBLISH_PROBE)."""
        page.wait_for_function(f"() => window.__published.length > 0 && window.__published.at(-1).frames.length >= {count}", timeout=30000)
        return page.evaluate("() => window.__published.at(-1).frames")

    def test_11_the_first_frame_after_join_is_already_the_background(self) -> None:
        """A picture background is on the very first frames the call sends: the library lets the first frame through as the camera made it, and the
        preview has waited for the first processed one. Chromium's fake camera is green; the Slate picture is blue-grey. The control: with None
        the same probe sees green, so the check is not vacuous."""
        self.seed()
        pid = self.space("First frame", "nia")
        nia = self.page("nia")
        nia.context.add_init_script(PUBLISH_PROBE)
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        choose(pane.get_by_role("combobox", name="Background"), label="Slate")
        expect(pane.get_by_text("Getting the background ready…")).to_have_count(0, timeout=60000)
        self.assertEqual(nia.evaluate("window.__published.length"), 0, "nothing was handed to WebRTC in the preview")
        confirm_preview(nia)
        bar = self.bar(nia)
        expect(bar.get_by_role("button", name=re.compile("^Camera on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        frames = self.published_frames(nia)
        for frame in frames:
            self.assertGreaterEqual(frame["b"], frame["g"], f"blue-grey, not the camera's green: {frames}")
            self.assertGreaterEqual(frame["r"], 70, f"blue-grey, not the camera's green: {frames}")
        # The control: None publishes the camera as it is, and the probe sees its green.
        bar.get_by_role("button", name="Camera settings").click()
        panel = nia.get_by_role("dialog", name="Camera settings")
        panel.get_by_role("radio", name="None").click()
        nia.wait_for_function("() => window.__published.some((entry) => entry.via === 'replaceTrack' && entry.frames.length >= 5)", timeout=30000)
        plain = nia.evaluate("() => window.__published.filter((entry) => entry.via === 'replaceTrack').at(-1).frames")
        for frame in plain:
            self.assertGreater(frame["g"], frame["r"] + 60, f"the camera as it is: {plain}")
        nia.keyboard.press("Escape")
        bar.get_by_role("button", name="Leave", exact=True).click()

    def test_12_a_call_joined_with_blur_on_sends_and_says_what_it_costs(self) -> None:
        self.seed()
        pid = self.space("Join with blur", "nia", "jonas")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        choose(pane.get_by_role("combobox", name="Background"), label="Blur")
        expect(pane.get_by_text("Getting the background ready…")).to_have_count(0, timeout=60000)
        confirm_preview(nia)
        bar = self.bar(nia)
        expect(bar.get_by_role("button", name=re.compile("^Camera on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        jonas = self.page("jonas")
        jonas.goto(f"/projects/{pid}")
        jonas.locator("header.top").get_by_role("button", name="Join", exact=True).click()
        confirm_preview(jonas)
        expect(self.bar(jonas).locator(".lv-face")).to_have_count(2, timeout=30000)
        # Nia's call details measure the camera that is sent and the background's own cost.
        bar.get_by_role("button", name="Call details and more", exact=True).click()
        panel = nia.get_by_role("dialog", name="Call details", exact=True)
        panel.get_by_role("button", name="Connection details").click()
        rows = panel.locator(".lv-diag__row")
        expect(rows.filter(has_text="Sending camera")).to_have_count(1, timeout=20000)
        expect(rows.filter(has_text="Background: Blur")).to_have_count(1, timeout=20000)
        expect(rows.filter(has_text=re.compile(r"Background: Blur.*ms a frame"))).to_have_count(1, timeout=20000)
        nia.keyboard.press("Escape")
        for page in (jonas, nia):
            self.bar(page).get_by_role("button", name="Leave", exact=True).click()

    def test_13_a_camera_the_browser_refuses_says_so_and_the_call_still_starts(self) -> None:
        self.seed()
        pid = self.space("Preview refused", "nia")
        nia = self.page("nia")
        nia.context.add_init_script("window.__denyCamera = true;")
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera blocked by the browser"))).to_be_visible()
        expect(pane.locator(".lv-prev__problem")).to_be_visible()
        shot(nia, "live-desktop-1440-preview-camera-blocked")
        pane.get_by_role("button", name=re.compile("^Microphone off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Microphone on"))).to_be_visible()
        confirm_preview(nia)
        bar = self.bar(nia)
        expect(bar.get_by_role("button", name=re.compile("^Microphone on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        expect(bar.get_by_role("button", name=re.compile("^Camera off"))).to_be_visible()
        bar.get_by_role("button", name="Leave", exact=True).click()

    def test_14_the_whole_preview_works_from_the_keyboard(self) -> None:
        self.seed()
        pid = self.space("Preview keyboard", "nia")
        nia = self.page("nia")
        pane = self.open_preview(nia, pid)
        expect(join_button(nia)).to_be_focused()
        seen: list[str] = []
        # From the top of the pane: Tab reaches every control, in reading order, and Join comes before Cancel.
        nia.locator("section.lv-prev").focus()
        for _ in range(9):
            nia.keyboard.press("Tab")
            name = nia.evaluate("() => { const el = document.activeElement; return el ? (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40) : ''; }")
            if nia.evaluate("() => !!document.activeElement && !!document.activeElement.closest('section.lv-prev')"):
                seen.append(name)
        wanted = ("Camera", "Background", "Audio settings", "Cancel", "Start call")
        for word in wanted:
            self.assertTrue(any(word in name for name in seen), f"{word} is reachable by Tab: {seen}")
        self.assertLess(next(i for i, name in enumerate(seen) if "Start call" in name), next(i for i, name in enumerate(seen) if name == "Cancel"), f"Join before Cancel: {seen}")
        # The camera button turns the camera on from the keyboard, and the meter's word is its text alternative.
        nia.locator("section.lv-prev").get_by_role("button", name=re.compile("^Microphone off")).focus()
        nia.keyboard.press("Enter")
        expect(pane.get_by_role("button", name=re.compile("^Microphone on"))).to_be_visible()
        expect(pane.get_by_role("img", name=re.compile("^Microphone level: (Speaking|Quiet)$"))).to_be_visible()
        # A select opens and chooses by the keys; Enter on it chooses and does not join.
        background = pane.get_by_role("combobox", name="Background")
        background.focus()
        nia.keyboard.press("Enter")
        nia.keyboard.press("ArrowDown")
        nia.keyboard.press("Enter")
        expect(preview(nia)).to_be_visible()
        self.assertEqual(self.bar(nia).count(), 0, "Enter on a select chooses; it does not join")
        # Enter on Join joins; Escape on the next preview cancels.
        join_button(nia).focus()
        nia.keyboard.press("Enter")
        expect(self.bar(nia).get_by_role("status").first).to_contain_text("Live", timeout=30000)
        self.bar(nia).get_by_role("button", name="Leave", exact=True).click()

    def test_15_the_phones_call_details_scroll_to_their_last_row_with_the_camera_row_in_them(self) -> None:
        """The Camera row (#1708) is one row more in the phone's ⋯ sheet: on a short phone every row, down to Connection details, is reachable."""
        self.seed()
        pid = self.space("Preview details", "nia")
        nia = self.page("nia", phone=True)
        nia.set_viewport_size({"width": 375, "height": 560})
        nia.goto(f"/projects/{pid}")
        expect(nia.locator("header.top, header.phead").first).to_be_visible()
        self.phone_call(nia)
        sheet = preview(nia)
        expect(sheet).to_be_visible(timeout=15000)
        sheet.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(sheet.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        confirm_preview(nia)
        expect(self.bar(nia)).to_be_visible(timeout=20000)
        self.bar(nia).get_by_role("button", name="Call details and more", exact=True).click()
        details = nia.get_by_role("dialog", name="Call details", exact=True)
        expect(details.get_by_role("button", name="Camera settings", exact=False)).to_be_visible()
        last = details.get_by_role("button", name="Leave call")
        last.scroll_into_view_if_needed()
        box = last.bounding_box()
        self.assertIsNotNone(box)
        self.assertLessEqual(box["y"] + box["height"], 560 + 1, f"Leave call is inside the viewport after scrolling: {box}")
        shot(nia, "live-phone-375-call-details-last-row")
        details.get_by_role("button", name="Connection details").scroll_into_view_if_needed()
        details.get_by_role("button", name="Connection details").click()
        expect(details.locator(".lv-diag__row").first).to_be_visible()
        nia.keyboard.press("Escape")
        self.bar(nia).get_by_role("button", name="Leave", exact=True).click()


    def test_16_a_background_that_stops_making_frames_says_so_and_the_plain_camera_goes_on(self) -> None:
        """C-92: after the first frame the background is watched. When the worker stops making frames (a lost GPU: STALL_PROBE) while the camera
        goes on, the call takes the one path of a failed start: the plain camera is handed to WebRTC again, and the Camera choice says the one sentence."""
        self.seed()
        pid = self.space("Background stalls", "nia")
        nia = self.page("nia")
        nia.context.add_init_script(PUBLISH_PROBE)
        nia.context.add_init_script(STALL_PROBE)
        pane = self.open_preview(nia, pid)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        choose(pane.get_by_role("combobox", name="Background"), label="Blur")
        expect(pane.get_by_text("Getting the background ready…")).to_have_count(0, timeout=60000)
        confirm_preview(nia)
        bar = self.bar(nia)
        expect(bar.get_by_role("button", name=re.compile("^Camera on"))).to_have_attribute("aria-pressed", "true", timeout=30000)
        self.published_frames(nia)
        nia.wait_for_function("() => window.__blurWritten > 20", timeout=30000)
        self.assertEqual(nia.evaluate("window.__published.filter((entry) => entry.via === 'replaceTrack').length"), 0, "the camera as it is was never handed over")
        # The worker stops making frames: the processed picture freezes for others (the hook works), and the camera has not stopped.
        nia.evaluate("window.__blurStall = true")
        nia.wait_for_timeout(1500)
        frozen = nia.evaluate("window.__blurWritten")
        nia.wait_for_timeout(1000)
        self.assertEqual(nia.evaluate("window.__blurWritten"), frozen, "no processed frame reaches the call while the worker is stuck")
        # The watchdog takes the failed start's path: the plain camera is handed to WebRTC again, and it moves.
        nia.wait_for_function("() => window.__published.some((entry) => entry.via === 'replaceTrack' && entry.frames.length >= 5)", timeout=30000)
        plain = nia.evaluate("() => window.__published.filter((entry) => entry.via === 'replaceTrack').at(-1).frames")
        for frame in plain:
            self.assertGreater(frame["g"], frame["r"] + 60, f"the camera as it is, not the background: {plain}")
        self.assertEqual(nia.evaluate("window.__blurWritten"), frozen, "nothing was retried: no processor started again")
        bar.get_by_role("button", name="Camera settings").click()
        panel = nia.get_by_role("dialog", name="Camera settings")
        expect(panel.get_by_text("This browser can’t change the background.")).to_be_visible()
        expect(panel.get_by_role("radio", name="Blur")).to_have_count(0)
        nia.keyboard.press("Escape")
        expect(bar.get_by_role("button", name=re.compile("^Camera on"))).to_have_attribute("aria-pressed", "true")
        bar.get_by_role("button", name="Leave", exact=True).click()


if __name__ == "__main__":
    unittest.main()
