"""Browser tests for one project conversation (UI116-1 clarification, 2026-10-02).

A project has one chronological stream of roots, with replies beside each root in a one-level thread.
Runs with the other tests/ui modules through scripts/check_ui.sh against the running Compose
application. Three people share a project: Ada manages it, Jonas writes and Lee only reads. The
stream holds more roots than one window, so links to old conversations read back to them. Every
change is checked against the API. Screenshots (one-conversation-*.png) go to FLUX_UI_SCREENSHOTS.
"""

from __future__ import annotations

import json
import re
import time
import unittest
import uuid

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, shot, start_forwarder
from inbox_items import open_item
from contrast import MEASURE

PASSWORD = "one calm conversation for the lamp"
STAMP = int(time.time() * 1000)
PEOPLE = {
    "ada": ("Ada Kowalska", f"ada.one+{STAMP}@example.test"),
    "jonas": ("Jonas Berg", f"jonas.one+{STAMP}@example.test"),
    "lee": ("Lee Park", f"lee.one+{STAMP}@example.test"),
}
FILLERS = 55
OPENING = "Should the lamp react to gestures in the dark, or only when someone is close?"
FIRST_REPLY = "Above 50 lux the camera catches almost every wave; below that it gets unreliable fast."
SECOND_REPLY = "Then the camera cannot be the only sensor. A ToF board works in the dark."
NUMBERS = "Camera numbers are in: 38% of gestures at 5 lux."
NUMBERS_REPLY = "Thanks. Let's keep the negative result next to the ToF test."
ORDER = "Order two ToF boards today?"
TARGET_ROOT = "The lux table decides the threshold. Which reading do we trust?"
# A touch control's tap area (#436, #443): its size, and whether a tap on the eight points 21 px from the centre
# (the middles of a 44 px square's sides and its corners) lands on the control, so nothing else covers the area.
TOUCH_AREA = """el => {
  const area = getComputedStyle(el, '::after');
  const box = el.getBoundingClientRect();
  const x = box.left + box.width / 2, y = box.top + box.height / 2;
  const lands = (px, py) => { const hit = document.elementFromPoint(px, py); return !!hit && el.contains(hit); };
  const offsets = [[0, -21], [0, 21], [-21, 0], [21, 0], [-21, -21], [21, -21], [-21, 21], [21, 21]];
  return { width: parseFloat(area.width), height: parseFloat(area.height), reach: offsets.map(([dx, dy]) => lands(x + dx, y + dy)) };
}"""
# The other controls in the same thread whose box meets this control's tap area, which is centred on it (#443).
OVERLAPS = """el => {
  const area = getComputedStyle(el, '::after');
  const box = el.getBoundingClientRect();
  const cx = box.left + box.width / 2, cy = box.top + box.height / 2, w = parseFloat(area.width), h = parseFloat(area.height);
  // The thread is a complementary beside the stream on a computer and a dialog (overlay or sheet) on a tablet and a phone;
  // the stream behind a sheet is not part of it, wherever its messages happen to sit.
  const thread = el.closest('[role="complementary"], [role="dialog"]') || document.body;
  const others = [...thread.querySelectorAll('a, button, input, textarea, select, [role="button"], [role="link"]')];
  return others.filter((other) => {
    if (other === el || other.contains(el) || el.contains(other)) return false;
    const r = other.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    return r.left < cx + w / 2 && r.right > cx - w / 2 && r.top < cy + h / 2 && r.bottom > cy - h / 2;
  }).map((other) => (other.textContent || other.getAttribute('aria-label') || other.tagName).trim().slice(0, 60));
}"""


def contrast(a: list[float], b: list[float]) -> float:
    """WCAG contrast of two opaque sRGB colours (0–255 channels)."""
    def luminance(rgb: list[float]) -> float:
        linear = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in (v / 255 for v in rgb)]
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    high, low = sorted((luminance(a), luminance(b)), reverse=True)
    return (high + 0.05) / (low + 0.05)


class OneConversationJourney(unittest.TestCase):
    """Tests run in name order and share three accounts and one project."""

    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    ids: dict[str, str] = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        expect.set_options(timeout=10000)
        contexts: dict[str, BrowserContext] = {}
        for key, (name, email) in PEOPLE.items():
            context = cls.browser.new_context(service_workers="block", base_url=ORIGIN)
            response = context.request.post("/api/auth/sign-up/email", data={"email": email, "password": PASSWORD, "name": name}, headers={"origin": ORIGIN})
            assert response.status == 200, response.text()
            cls.ids[key] = context.request.get("/api/v1/me").json()["user"]["id"]
            cls.states[key] = context.storage_state()
            contexts[key] = context

        def post(who: str, path: str, body: dict) -> dict:
            response = contexts[who].request.post(path, data=body, headers={"origin": ORIGIN})
            assert response.status in (200, 201), f"{path}: {response.status} {response.text()}"
            return response.json()

        ws = post("ada", "/api/v1/workspaces", {"name": "Riverside Makers"})
        for key in ("jonas", "lee"):
            post("ada", f"/api/v1/workspaces/{ws['id']}/members", {"email": PEOPLE[key][1], "role": "member"})
        project = post("ada", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Night lamp", "visibility": "restricted"})
        pid = project["id"]
        post("ada", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": cls.ids["jonas"]}, "role": "contributor"})
        post("ada", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": cls.ids["lee"]}, "role": "contributor"})
        start = lambda who, body: post(who, f"/api/v1/projects/{pid}/conversations", {"body": body, "clientMessageId": str(uuid.uuid4())})  # noqa: E731
        reply = lambda who, cid, body: post(who, f"/api/v1/conversations/{cid}/messages", {"body": body, "clientMessageId": str(uuid.uuid4())})  # noqa: E731
        # More roots than the newest window (50), oldest first, from two people.
        oldest = None
        for index in range(1, FILLERS + 1):
            started = start("ada" if index % 2 else "jonas", f"Earlier note {index:02}: a short idea about the lamp shade, the base or the sensor.")
            oldest = oldest or started
        r1 = start("ada", OPENING)
        first = reply("jonas", r1["id"], FIRST_REPLY)
        second = reply("ada", r1["id"], SECOND_REPLY)
        r2 = start("jonas", NUMBERS)
        reply("ada", r2["id"], NUMBERS_REPLY)
        r3 = start("ada", ORDER)
        for context in contexts.values():
            context.close()
        cls.ids.update(project=pid, workspace=ws["id"], oldest=oldest["id"], oldest_root=oldest["messages"][0]["id"],
                       c1=r1["id"], r1=r1["messages"][0]["id"], first=first["id"], second=second["id"],
                       c2=r2["id"], r2=r2["messages"][0]["id"], c3=r3["id"], r3=r3["messages"][0]["id"])

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def page(self, who: str, *, phone: bool = False, dark: bool = False, viewport: dict | None = None, locale: str = "en-GB") -> Page:
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": locale, "timezone_id": "Europe/Warsaw",
                         "storage_state": self.states[who]}
        if phone:
            options.update(viewport=viewport or PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=viewport or DESKTOP, device_scale_factor=1)
        context = self.browser.new_context(service_workers="block", **options)
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json"},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def project_url(self, suffix: str = "") -> str:
        return f"/projects/{self.ids['project']}{suffix}"

    def stream(self, page: Page):
        return page.get_by_role("region", name="Messages")

    def thread(self, page: Page):
        # The one panel: a complementary beside or over the stream on a computer and a tablet (#1365), a dialog (sheet) on a phone.
        return page.get_by_role("complementary", name="Replies").or_(page.get_by_role("dialog", name="Replies"))

    def root(self, page: Page, key: str):
        return page.locator(f"#message-{self.ids[key]}")

    def no_sideways_scroll(self, page: Page) -> None:
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), page.evaluate("window.innerWidth"), "no horizontal overflow")

    def all_roots(self, page: Page) -> list[dict]:
        roots: list[dict] = []
        cursor = None
        while True:
            window = self.api(page, "GET", f"/api/v1/projects/{self.ids['project']}/conversation-roots?limit=100" + (f"&before={cursor}" if cursor else ""), status=200)
            roots = window["roots"] + roots
            cursor = window["rootPage"]["nextBefore"]
            if not cursor:
                return roots

    def targets(self) -> str:
        """A restricted project for #436 (created once): Ada's root cites a material, and seven replies alternate
        with Jonas's, so the thread is taller than the desktop panel and the phone sheet shows a source chip and an
        author's name. An eighth reply comes from J, a contributor with a one-letter name (#443). It is a project of
        its own, so the stream's roots and counts above stay as they are."""
        if "targets" not in self.ids:
            ada, jonas = self.page("ada"), self.page("jonas")
            pid = self.api(ada, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/projects", {"name": "Thread targets", "visibility": "restricted"}, status=201)["id"]
            self.api(ada, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": self.ids["jonas"]}, "role": "contributor"})
            email = f"j.one+{STAMP}@example.test"
            context = self.browser.new_context(service_workers="block", base_url=ORIGIN)
            try:
                response = context.request.post("/api/auth/sign-up/email", data={"email": email, "password": PASSWORD, "name": "J"}, headers={"origin": ORIGIN})
                assert response.status == 200, response.text()
                self.ids["short"] = context.request.get("/api/v1/me").json()["user"]["id"]
                self.states["short"] = context.storage_state()
            finally:
                context.close()
            self.api(ada, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/members", {"email": email, "role": "member"})
            self.api(ada, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": self.ids["short"]}, "role": "contributor"})
            short = self.page("short")
            material = self.api(ada, "POST", f"/api/v1/projects/{pid}/docs", {"title": "Lux table", "body": "38% of gestures at 5 lux, 97% at 200 lux."}, status=201)
            root = self.api(ada, "POST", f"/api/v1/projects/{pid}/conversations", {"body": TARGET_ROOT, "clientMessageId": str(uuid.uuid4()),
                                                                                  "source": {"materialId": material["id"], "version": material["version"]}}, status=201)
            for index in range(1, 9):
                writer = short if index == 8 else jonas if index % 2 else ada
                self.api(writer, "POST", f"/api/v1/conversations/{root['id']}/messages", {"body": f"Reply {index}: the reading corner stays quiet at this light level.", "clientMessageId": str(uuid.uuid4())}, status=201)
            self.ids.update(targets=pid, targets_conversation=root["id"])
        return self.ids["targets"]

    # ---------------------------------------------------------------- the stream

    def test_01_one_stream_of_roots_from_several_people(self) -> None:
        page = self.page("ada")
        page.goto(self.project_url())
        stream = self.stream(page)
        roots = stream.locator(".project-convo__message")
        expect(roots).to_have_count(50)
        self.assertEqual([text.strip() for text in stream.locator(".project-convo__message > .message-bubble > .message-body").all_inner_texts()[-3:]], [OPENING, NUMBERS, ORDER], "chronological, newest last")
        expect(self.root(page, "r1")).to_have_class(re.compile("is-mine"))
        expect(self.root(page, "r2")).not_to_have_class(re.compile("is-mine"))
        expect(self.root(page, "r2")).to_contain_text("Jonas Berg")
        # Each root says how many replies it has; the reply action opens the same thread.
        expect(self.root(page, "r1").get_by_role("button", name=re.compile(r"^2 replies"))).to_be_visible()
        expect(self.root(page, "r2").get_by_role("button", name=re.compile(r"^1 reply"))).to_be_visible()
        self.root(page, "r3").hover()
        expect(self.root(page, "r3").get_by_role("button", name="Reply in thread", exact=True)).to_be_visible()
        expect(self.root(page, "r3").get_by_role("button", name=re.compile(r"repl(y|ies) ·"))).to_have_count(0)
        expect(stream.locator(".project-convo__day", has_text="Today")).to_have_count(1)
        # No thread is open and no topic is needed: one composer writes the next root.
        expect(self.thread(page)).to_have_count(0)
        expect(page.get_by_label("Write a message", exact=True)).to_be_visible()
        expect(page.get_by_role("link", name="New conversation")).to_have_count(0)
        sidebar = page.get_by_role("complementary", name="Sidebar")
        expect(sidebar.get_by_role("link", name="Night lamp")).to_be_visible()
        expect(sidebar.get_by_role("link", name=re.compile("Should the lamp react"))).to_have_count(0)
        # The stream opens on whole messages with the latest fully visible.
        page.wait_for_timeout(600)
        # A root is cut at the top only when starting whole would need more than the room the feed may add (WHOLE_MESSAGE_ROOM, 48 px,
        # #725); the composer's height decides where the cut falls, so the room is measured rather than assumed (#871 shortened it).
        cut = page.evaluate("""() => {
          const feed = document.querySelector('.project-convo__feed');
          const top = feed.getBoundingClientRect().top;
          const all = [...feed.querySelectorAll('.project-convo__message')];
          const index = all.findIndex((el) => { const r = el.getBoundingClientRect(); return r.top < top - 1 && r.bottom > top + 1; });
          const next = index >= 0 ? all[index + 1] : null;
          return { cut: index >= 0, room: next ? next.getBoundingClientRect().top - top : null };
        }""")
        self.assertTrue(not cut["cut"] or cut["room"] is None or cut["room"] > 48, f"no root is cut off at the top of the opening screen unless whole needs more than 48 px: {cut}")
        last, feed = self.root(page, "r3").bounding_box(), page.locator(".project-convo__feed").bounding_box()
        assert last and feed
        self.assertLessEqual(last["y"] + last["height"], feed["y"] + feed["height"] + 1, "the newest root is fully visible")
        self.no_sideways_scroll(page)
        shot(page, "one-conversation-desktop-1440-light")
        # Earlier roots load by themselves as the reader comes up to the top (#1654, no tap on the row), in place, above the reader's position.
        # The root the reader was looking at is read before the feed reaches its top: it is the one that must not move.
        anchor = page.locator("#" + (roots.first.get_attribute("id") or ""))
        held: list = []
        page.route(re.compile(r".*/conversation-roots\?.*before="), lambda route: held.append(route))
        page.locator(".project-convo__feed").evaluate("el => { el.scrollTop = 0; }")
        for _ in range(60):
            if held:
                break
            page.wait_for_timeout(50)
        self.assertEqual(len(held), 1, "the earlier page is asked for by itself once the reader is at the top")
        before = anchor.bounding_box()
        held.pop().continue_()
        page.unroute(re.compile(r".*/conversation-roots\?.*before="))
        expect(roots).to_have_count(FILLERS + 3)
        expect(stream.get_by_role("button", name="Load earlier messages")).to_have_count(0)
        after = anchor.bounding_box()
        assert before and after
        self.assertAlmostEqual(before["y"], after["y"], delta=4, msg="loading earlier roots keeps the reader's place")
        self.assertTrue(stream.locator(".project-convo__message > .message-bubble > .message-body").first.inner_text().startswith("Earlier note 01"))

    def test_01b_message_times_are_the_interface_languages_clock_even_in_a_12_hour_locale(self) -> None:
        # C-95: English is written as drawn, "14:34" (en-GB's), whatever clock the browser's region reads; never "4:55 PM" or "04:55 PM" (#436, #1748).
        page = self.page("ada", locale="en-US")
        page.goto(self.project_url())
        stream = self.stream(page)
        expect(stream.locator(".project-convo__message").first).to_be_visible()
        times = [text.strip() for text in stream.locator(".message-time time").all_inner_texts()]
        self.assertTrue(times, "each author run ends with a time")
        self.assertEqual([text for text in times if not re.fullmatch(r"(?:[01]?\d|2[0-3]):[0-5]\d", text)], [], "a 24-hour clock, with no AM or PM")

    def test_02_a_thread_opens_beside_the_stream_and_takes_a_reply(self) -> None:
        page = self.page("ada")
        page.goto(self.project_url())
        r1 = self.root(page, "r1")
        expect(r1).to_be_visible()
        r1.evaluate("el => el.scrollIntoView({ block: 'center' })")
        page.wait_for_timeout(300)
        start = r1.bounding_box()
        assert start
        r1.get_by_role("button", name=re.compile(r"^2 replies")).click()
        expect(page).to_have_url(re.compile(rf"/projects/{self.ids['project']}/conversations/{self.ids['c1']}$"))
        thread = self.thread(page)
        expect(thread).to_be_visible()
        # A thread is opened to reply: on a computer its reply field has the focus, so typing is the reply, never a shortcut (C-1).
        expect(page.locator("#thread-composer")).to_be_focused()
        expect(thread.locator(".thread__root")).to_contain_text(OPENING)
        expect(thread.locator(f"#message-{self.ids['first']}")).to_contain_text(FIRST_REPLY)
        expect(thread.locator(f"#message-{self.ids['second']}")).to_contain_text(SECOND_REPLY)
        expect(r1.get_by_role("button", name=re.compile(r"^2 replies"))).to_have_attribute("aria-expanded", "true")
        expect(r1).to_have_class(re.compile("is-open"))
        # Docked beside the stream on a wide screen; the root stays where the reader left it.
        stream_box, thread_box = page.locator(".project-convo__feed").bounding_box(), thread.bounding_box()
        assert stream_box and thread_box
        self.assertGreaterEqual(thread_box["x"], stream_box["x"] + stream_box["width"] - 1, "the thread docks to the right of the stream")
        self.assertGreaterEqual(stream_box["width"], 420, "the stream stays readable")
        page.wait_for_timeout(300)
        docked = r1.bounding_box()
        assert docked
        self.assertAlmostEqual(docked["y"], start["y"], delta=4, msg="opening the thread keeps the stream in place")
        # A reply's actions float over its corner on hover (F-026 S6) and never cover its author or time.
        first = thread.locator(f"#message-{self.ids['first']}")
        first.hover()
        expect(first.get_by_role("button", name="Create work")).to_have_count(0)
        more = first.get_by_role("button", name="More actions")
        more_box, name_box = more.bounding_box(), first.locator(".project-convo__message-meta strong").bounding_box()
        assert more_box and name_box
        self.assertTrue(more_box["x"] >= name_box["x"] + name_box["width"] or more_box["y"] >= name_box["y"] + name_box["height"], "the ⋯ is clear of the author")
        more.click()
        expect(more).to_have_attribute("aria-expanded", "true")
        menu = page.get_by_role("menu", name="Message actions")
        self.assertEqual([text.strip() for text in menu.get_by_role("menuitem").all_inner_texts()], ["Copy link", "Copy text", "Pin"])
        page.keyboard.press("Escape")
        expect(r1, "the opened root stays in view").to_be_in_viewport()
        composer = thread.get_by_label("Reply", exact=True)
        composer.fill("Agreed, ToF first. I will order the boards.")
        thread.get_by_role("button", name="Send reply").click()
        expect(thread.locator(".project-convo__message", has_text="Agreed, ToF first.")).to_be_visible()
        expect(composer).to_have_value("")
        expect(r1.get_by_role("button", name=re.compile(r"^3 replies"))).to_be_visible()
        expect(thread.locator(".ui-panel__meta")).to_have_text(re.compile("3"))
        page.wait_for_timeout(300)
        expect(r1, "a reply in the open thread leaves its root in view in the stream").to_be_in_viewport()
        saved = self.api(page, "GET", f"/api/v1/conversations/{self.ids['c1']}", status=200)
        self.assertEqual([m["body"] for m in saved["messages"]][-1], "Agreed, ToF first. I will order the boards.")
        self.assertEqual(len(saved["messages"]), 4, "a reply joins the same one-level thread")
        shot(page, "one-conversation-desktop-1440-thread-light")
        thread.get_by_role("button", name="Close replies").click()
        expect(self.thread(page)).to_have_count(0)
        expect(page).to_have_url(re.compile(rf"/projects/{self.ids['project']}$"))
        page.wait_for_timeout(300)
        closed = r1.bounding_box()
        assert closed
        self.assertAlmostEqual(closed["y"], start["y"], delta=4, msg="closing returns to the same place in the stream")
        expect(r1.get_by_role("button", name=re.compile(r"^3 replies"))).to_be_focused()
        # Reply on a root without replies opens its thread with the reply box ready; Esc closes it.
        self.root(page, "r3").hover()
        self.root(page, "r3").get_by_role("button", name="Reply in thread", exact=True).click()
        expect(page).to_have_url(re.compile(rf"/conversations/{self.ids['c3']}$"))
        expect(page.locator("#thread-composer")).to_be_focused()
        expect(self.thread(page)).not_to_contain_text("No new topic needed")
        page.keyboard.press("Escape")
        expect(self.thread(page)).to_have_count(0)
        expect(page).to_have_url(re.compile(rf"/projects/{self.ids['project']}$"))

    def test_02b_a_thread_taller_than_its_panel_opens_at_its_root_whole(self) -> None:
        # #436 (#14): opened without an anchor, the thread starts at its root, which is never cut off under the header.
        page = self.page("ada")
        page.goto(f"/projects/{self.targets()}/conversations/{self.ids['targets_conversation']}")
        thread = self.thread(page)
        expect(thread).to_be_visible()
        feed = thread.locator(".thread__feed")
        expect(feed).not_to_have_class(re.compile("is-opening"))
        # One line between the root and its replies, with the first reply's day (#768): "8 replies · Today", or, where the first reply is
        # already new (a thread never opened), the one "New · Today" divider, the head keeping the count (round 14).
        expect(thread.locator(".thread__hint, [data-unread-start]").first).to_have_text(re.compile(r"^(8 replies|New) · "))
        page.wait_for_timeout(500)
        overflow = feed.evaluate("el => el.scrollHeight - el.clientHeight")
        self.assertGreater(overflow, 1, "the fixture thread overflows the desktop panel, so opening it could hide the root")
        panel, root = feed.bounding_box(), thread.locator(".thread__root").bounding_box()
        assert panel and root
        self.assertGreaterEqual(root["y"], panel["y"] - 1, "the root starts inside the panel, below the Replies header")
        self.assertLessEqual(root["y"] + root["height"], panel["y"] + panel["height"] + 1, "the root is whole")
        self.no_sideways_scroll(page)
        shot(page, "one-conversation-desktop-1440-thread-root-whole-light")

    # ---------------------------------------------------------------- links keep working

    def test_03_old_conversation_urls_and_message_anchors_open_the_stream_there(self) -> None:
        page = self.page("ada")
        # The oldest conversation is outside the newest window: the stream reads back to its root.
        page.goto(self.project_url(f"/conversations/{self.ids['oldest']}"))
        oldest = self.root(page, "oldest_root")
        expect(oldest).to_be_in_viewport()
        expect(self.thread(page).locator(".thread__root")).to_contain_text("Earlier note 01")
        expect(self.thread(page)).not_to_contain_text("No new topic needed")
        # A reply's anchor opens its thread on that whole reply, focused; the stream shows its root.
        page.goto(self.project_url(f"/conversations/{self.ids['c1']}#message-{self.ids['first']}"))
        arrived = self.thread(page).locator(".project-convo__message.is-arrived")
        expect(arrived).to_contain_text(FIRST_REPLY)
        expect(arrived).to_be_focused()
        expect(arrived).to_be_in_viewport()
        expect(self.root(page, "r1")).to_be_in_viewport()
        expect(page.locator(".is-arrived")).to_have_count(1)
        # A root's anchor marks the root in the stream, with its thread beside it.
        page.goto(self.project_url(f"/conversations/{self.ids['c2']}#message-{self.ids['r2']}"))
        root = self.stream(page).locator(".project-convo__message.is-arrived")
        expect(root).to_have_attribute("id", f"message-{self.ids['r2']}")
        expect(root).to_be_focused()
        expect(self.thread(page)).to_contain_text(NUMBERS_REPLY)
        # The Conversation tab returns to the open thread after another view.
        tabs = page.get_by_role("navigation", name="Space views")
        tabs.get_by_role("tab", name=re.compile("^Tasks")).click()
        expect(page).to_have_url(re.compile(r"/tasks$"))
        tabs.get_by_role("tab", name=re.compile("^Conversation")).click()
        expect(self.thread(page)).to_contain_text(NUMBERS_REPLY)
        expect(self.root(page, "r2")).to_be_in_viewport()

    def test_04_an_inbox_notification_opens_the_thread_at_the_message(self) -> None:
        jonas = self.page("jonas")
        asked = self.api(jonas, "POST", f"/api/v1/conversations/{self.ids['c2']}/messages",
                         {"body": "@Ada Kowalska could you send the lux table before Friday?", "clientMessageId": str(uuid.uuid4())}, status=201)
        page = self.page("ada")
        url = None
        for _ in range(80):
            items = self.api(page, "GET", "/api/v1/inbox", status=200)["items"]
            url = next((item["url"] for item in items if item.get("url") and item["url"].endswith(f"#message-{asked['id']}")), None)
            if url:
                break
            time.sleep(0.25)
        self.assertEqual(url, self.project_url(f"/conversations/{self.ids['c2']}#message-{asked['id']}"), "the notification links the exact message")
        page.goto("/inbox")
        open_item(page.locator(".nyc", has_text="could you send the lux table before Friday?").first).get_by_role("button", name="Reply").click()
        expect(page).to_have_url(re.compile(re.escape(url) + "$"))
        message = self.thread(page).locator(f"#message-{asked['id']}")
        expect(message).to_have_class(re.compile("is-arrived"))
        expect(message).to_be_in_viewport()
        expect(self.root(page, "r2")).to_be_in_viewport()

    # ---------------------------------------------------------------- writing a root

    def test_05_the_main_composer_starts_a_root_once_and_keeps_its_draft(self) -> None:
        page = self.page("jonas")
        page.goto(self.project_url())
        composer = page.get_by_label("Write a message", exact=True)
        body = "Shall we keep a PIR sensor as the backup for the ToF board?"
        composer.fill(body)
        expect(page.locator(".composer__audience")).to_have_count(0)  # the space's audience is the default (#871)
        # The draft stays with the project across views.
        tabs = page.get_by_role("navigation", name="Space views")
        tabs.get_by_role("tab", name=re.compile("^Tasks")).click()
        expect(page).to_have_url(re.compile(r"/tasks$"))
        tabs.get_by_role("tab", name=re.compile("^Conversation")).click()
        expect(composer).to_have_value(body)

        # The server commits, the response is lost: the retry reuses the same key and adds one root.
        def lose_committed_start(route) -> None:
            if route.request.method != "POST":
                route.continue_()
                return
            response = route.fetch()
            self.assertEqual(response.status, 201)
            route.abort("failed")
        page.route("**/api/v1/projects/*/conversations", lose_committed_start)
        page.get_by_role("button", name="Send message").click()
        # Sending is instant (#264): the root waits at the end of the stream with its command, and the
        # quiet line says why; when Flux answers again it is sent once more, with the same key.
        queued = self.stream(page).locator("[data-client-message-id]").filter(has_text=body)
        expect(queued).to_contain_text("Waiting to send")
        expect(composer).to_have_value("")
        expect(page.get_by_text("Flux isn’t responding", exact=False)).to_be_visible()
        page.unroute("**/api/v1/projects/*/conversations", lose_committed_start)
        expect(queued).to_have_count(0, timeout=20000)
        expect(composer).to_have_value("")
        last = self.stream(page).locator(".project-convo__message").last
        expect(last).to_contain_text(body)
        expect(last).to_have_class(re.compile("is-mine"))
        expect(last).to_be_in_viewport()
        expect(page).to_have_url(re.compile(rf"/projects/{self.ids['project']}$"))
        expect(self.thread(page)).to_have_count(0)
        roots = self.all_roots(page)
        self.assertEqual(sum(root["message"]["body"] == body for root in roots), 1, "one root despite the lost response")
        self.assertEqual(roots[-1]["message"]["body"], body)
        page.reload()
        expect(page.get_by_label("Write a message", exact=True)).to_have_value("")

    def test_05b_an_assistant_prompt_in_the_stream_composer_is_never_posted(self) -> None:
        # UI116-3, #842: `/ai` in the stream asks the person's own agent in the space's main conversation; the words do not become a public root.
        page = self.page("ada")
        page.goto(self.project_url())
        before = len(self.all_roots(page))
        composer = page.get_by_label("Write a message", exact=True)
        composer.fill("/ai summarize the plan")
        expect(page.locator("#project-ask")).to_be_visible()
        expect(page.locator("#project-ask")).not_to_contain_text("Open one and type /ai there")
        # Sent, it goes to the agent (or says why it cannot), never to the space.
        page.get_by_role("button", name="Send to your assistant").click(force=True)
        page.wait_for_timeout(800)
        self.assertEqual(len(self.all_roots(page)), before, "no root is created from an assistant prompt")
        # Another member sees no new root and nothing of the question.
        other = self.page("jonas")
        other.goto(self.project_url())
        self.assertFalse(any(root["message"]["body"].startswith("/ai") for root in self.all_roots(other)))
        expect(other.locator(".assistant-working, .assistant-private")).to_have_count(0)

    def test_05c_a_row_growing_above_the_reader_does_not_move_the_stream(self) -> None:
        # Foundation 10.5: a viewer's "1 reply" row appears on a root above the viewport (0 -> 1 replies)
        # after a focus refresh; the first root in view stays where it was.
        page = self.page("lee")
        page.goto(self.project_url())
        feed = page.locator(".project-convo__feed.is-stream")
        expect(self.root(page, "r3")).to_be_visible()
        roots = {root["message"]["id"]: root for root in self.all_roots(page)}
        loaded = page.eval_on_selector_all(".project-convo__feed.is-stream .project-convo__message", "items => items.map(item => item.id.slice(8))")
        quiet = [mid for mid in loaded if roots.get(mid, {}).get("replyCount") == 0]
        self.assertGreaterEqual(len(quiet), 12, "enough roots without replies in the loaded window")
        target, reader = quiet[2], quiet[8]
        # Mid-stream: the reader's root at the top of the feed, the target root above the viewport.
        page.evaluate("""([feedSel, id]) => { const feed = document.querySelector(feedSel); const item = document.getElementById(id);
            feed.scrollTop += item.getBoundingClientRect().top - feed.getBoundingClientRect().top - 4; }""",
                      [".project-convo__feed.is-stream", f"message-{reader}"])
        page.wait_for_timeout(300)
        first_visible = """(feedSel) => { const feed = document.querySelector(feedSel); const top = feed.getBoundingClientRect().top;
            for (const item of feed.querySelectorAll('.project-convo__message')) { const box = item.getBoundingClientRect();
              if (box.bottom > top + 1) return { id: item.id, top: box.top - top }; } return null; }"""
        before = page.evaluate(first_visible, ".project-convo__feed.is-stream")
        self.assertIn(before["id"], {f"message-{mid}" for mid in quiet[3:9]}, "mid-stream, below the target root")
        self.assertLess(page.evaluate("id => document.getElementById(id).getBoundingClientRect().bottom", f"message-{target}"),
                        feed.bounding_box()["y"], "the target root is above the viewport")
        other = self.page("jonas")
        self.api(other, "POST", f"/api/v1/conversations/{roots[target]['conversationId']}/messages",
                 {"body": "A late answer to an earlier note", "clientMessageId": str(uuid.uuid4())}, status=201)
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")
        expect(page.locator(f"#message-{target} .convo-replies")).to_contain_text("1 reply")
        page.wait_for_timeout(300)
        after = page.evaluate(first_visible, ".project-convo__feed.is-stream")
        self.assertEqual(after["id"], before["id"], "the same root stays first in view")
        self.assertLessEqual(abs(after["top"] - before["top"]), 2, f"drift {after['top'] - before['top']:.1f}px")

    def test_05d_an_empty_workspace_stream_names_its_current_and_future_audience(self) -> None:
        owner = self.page("ada")
        workspace = self.api(owner, "POST", "/api/v1/workspaces", {"name": "Open conversation controls"}, status=201)
        project = self.api(owner, "POST", f"/api/v1/workspaces/{workspace['id']}/projects",
                           {"name": "Workspace conversation", "visibility": "workspace"}, status=201)
        path = f"/api/v1/projects/{project['id']}/conversation-roots"
        owner.goto(f"/projects/{project['id']}")
        stream = self.stream(owner)
        expect(stream.get_by_role("heading", name="Where do we start?")).to_be_visible()
        # A-8: the mascot, the heading and the paragraph share one centre line, as drawn (the mascot and heading sat left of the paragraph).
        centre = lambda locator: (lambda box: box["x"] + box["width"] / 2)(locator.bounding_box())  # noqa: E731
        empty = stream.locator(".ui-empty--mascot")
        expect(empty).to_be_visible()
        for part in (".ui-empty__mascot", ".ui-empty__title", ".ui-empty__body"):
            self.assertAlmostEqual(centre(empty.locator(part)), centre(empty), delta=2, msg=f"{part} is centred")
        expect(stream).not_to_contain_text("Everyone in Workspace conversation sees it.")  # the default audience is not said (#871)
        expect(stream).not_to_contain_text("the only one in this space")
        self.assertEqual(self.api(owner, "GET", path, status=200)["roots"], [])
        people = self.api(owner, "GET", f"/api/v1/projects/{project['id']}/people", status=200)
        self.assertEqual([person["id"] for person in people], [self.ids["ada"]], "the initial empty workspace really has only its owner")

        # A current workspace member can read without an explicit project grant.
        member = self.page("jonas")
        self.api(member, "GET", path, status=404)
        self.api(owner, "POST", f"/api/v1/workspaces/{workspace['id']}/members",
                 {"email": PEOPLE["jonas"][1], "role": "member"}, status=201)
        self.assertEqual(self.api(member, "GET", path, status=200)["roots"], [])
        body = "This conversation is shared with the workspace."
        owner.get_by_label("Write a message", exact=True).fill(body)
        owner.get_by_role("button", name="Send message", exact=True).click()
        expect(owner.get_by_label("Write a message", exact=True)).to_have_value("")
        expect(owner.locator("[data-client-message-id]")).to_have_count(0)
        roots = self.api(owner, "GET", path, status=200)["roots"]
        self.assertEqual(len(roots), 1)
        self.assertEqual(roots[0]["message"]["body"], body)
        member.goto(f"/projects/{project['id']}")
        expect(member.locator(f"#message-{roots[0]['message']['id']}")).to_contain_text(body)

        # Joining later confers the same audience, including the already saved root.
        future = self.page("lee")
        self.api(future, "GET", path, status=404)
        self.api(owner, "POST", f"/api/v1/workspaces/{workspace['id']}/members",
                 {"email": PEOPLE["lee"][1], "role": "member"}, status=201)
        inherited = self.api(future, "GET", path, status=200)["roots"]
        self.assertEqual([(root["conversationId"], root["message"]["body"]) for root in inherited],
                         [(roots[0]["conversationId"], body)], "workspace membership inherits the saved conversation without a project grant")
        future.goto(f"/projects/{project['id']}")
        expect(future.locator(f"#message-{roots[0]['message']['id']}")).to_contain_text(body)

    def test_05e_an_empty_restricted_stream_keeps_the_only_owner_audience(self) -> None:
        owner = self.page("ada")
        workspace = self.api(owner, "POST", "/api/v1/workspaces", {"name": "Restricted conversation controls"}, status=201)
        self.api(owner, "POST", f"/api/v1/workspaces/{workspace['id']}/members",
                 {"email": PEOPLE["jonas"][1], "role": "member"}, status=201)
        project = self.api(owner, "POST", f"/api/v1/workspaces/{workspace['id']}/projects",
                           {"name": "Restricted conversation", "visibility": "restricted"}, status=201)
        path = f"/api/v1/projects/{project['id']}/conversation-roots"
        owner.goto(f"/projects/{project['id']}")
        stream = self.stream(owner)
        expect(stream.get_by_role("heading", name="Where do we start?")).to_be_visible()
        # True while invites are still waiting too: never "For now you are the only one in this space" (personas-27).
        expect(stream).to_contain_text("The people you add to this space will see it too.")
        expect(stream).not_to_contain_text("the only one in this space")
        self.assertEqual(self.api(owner, "GET", path, status=200)["roots"], [])
        member = self.page("jonas")
        self.api(member, "GET", path, status=404)
        body = "A restricted conversation still needs a project grant."
        owner.get_by_label("Write a message", exact=True).fill(body)
        owner.get_by_role("button", name="Send message", exact=True).click()
        expect(owner.get_by_label("Write a message", exact=True)).to_have_value("")
        expect(owner.locator("[data-client-message-id]")).to_have_count(0)
        roots = self.api(owner, "GET", path, status=200)["roots"]
        self.assertEqual(len(roots), 1)
        self.assertEqual(roots[0]["message"]["body"], body)
        self.api(member, "GET", path, status=404)

    def test_05f_a_mention_is_followed_by_one_space_however_many_were_typed(self) -> None:
        """B-9: the composer adds a space after a picked mention and people type one more; the message shows one gap, not a wide one."""
        owner = self.page("ada")
        workspace = self.api(owner, "POST", "/api/v1/workspaces", {"name": "Mention gaps"}, status=201)
        project = self.api(owner, "POST", f"/api/v1/workspaces/{workspace['id']}/projects", {"name": "Mention conversation", "visibility": "workspace"}, status=201)
        sent = self.api(owner, "POST", f"/api/v1/projects/{project['id']}/conversations",
                        {"body": "Hi @Jonas  welcome! Can you  bring @Lee   a coffee?", "clientMessageId": str(uuid.uuid4())}, status=201)
        owner.goto(f"/projects/{project['id']}")
        body = owner.locator(f"#message-{sent['messages'][0]['id']} .message-body")
        expect(body).to_be_visible()
        text = body.evaluate("element => element.textContent")
        self.assertEqual(text, "Hi @Jonas welcome! Can you  bring @Lee a coffee?", "one space after a mention; two typed elsewhere stay as typed")
        self.assertEqual(self.api(owner, "GET", f"/api/v1/projects/{project['id']}/conversation-roots", status=200)["roots"][0]["message"]["body"],
                         "Hi @Jonas  welcome! Can you  bring @Lee   a coffee?", "the stored words are as typed")

    # ---------------------------------------------------------------- phone and tablet

    def test_07_phone_opens_the_thread_as_a_sheet(self) -> None:
        page = self.page("ada", phone=True)
        page.goto(self.project_url())
        r2 = self.root(page, "r2")
        expect(r2).to_be_visible()
        self.no_sideways_scroll(page)
        shot(page, "one-conversation-phone-390-light")
        r2.get_by_role("button", name=re.compile(r"^2 replies")).tap()
        thread = self.thread(page)
        expect(thread).to_be_visible()
        page.wait_for_timeout(400)
        # A thread opens at half height like every sheet, the conversation still in view above it; full is dragged up (guide §4, #868).
        detent = page.locator("[data-detent-sheet]")
        expect(detent).to_have_attribute("data-height", "half")
        half = thread.bounding_box()
        assert half
        self.assertAlmostEqual(half["y"] + half["height"], page.viewport_size["height"], delta=1, msg="the half sheet sits on the bottom edge")
        self.assertGreater(half["y"], page.viewport_size["height"] / 4, "the conversation stays visible above the half sheet")
        thread.get_by_role("button", name="Show full height").evaluate("el => el.click()")
        expect(detent).to_have_attribute("data-height", "full")
        page.wait_for_timeout(400)
        sheet, header, pane = thread.bounding_box(), page.locator("header").bounding_box(), page.locator(".app__pane").bounding_box()
        assert sheet and header and pane
        self.assertEqual((round(sheet["x"]), round(sheet["width"])), (0, PHONE["width"]), "a full-width sheet")
        self.assertAlmostEqual(sheet["y"], 12, delta=1, msg="the full sheet is the one sheet, a grabber's breadth below the top")
        self.assertAlmostEqual(sheet["y"] + sheet["height"], page.viewport_size["height"], delta=1)
        expect(page.locator("[data-detent-sheet]")).to_have_count(1)
        expect(page.locator("header")).to_be_visible()
        close = thread.get_by_role("button", name="Close replies")
        close_box = close.bounding_box()
        assert close_box
        self.assertGreaterEqual(min(close_box["width"], close_box["height"]), 44, "a 44px close")
        self.assertAlmostEqual(close_box["x"] + close_box["width"], sheet["x"] + sheet["width"] - 12, delta=1, msg="Close sits at the same right inset as on every panel")
        composer = page.locator("#thread-composer")
        composer.tap()
        composer.fill("I will bring the lux meter tonight.")
        expect(composer).to_be_in_viewport()
        replies = thread.get_by_role("region", name="Replies to this message")
        expect(replies.locator(".project-convo__message").first).to_be_visible()
        self.no_sideways_scroll(page)
        shot(page, "one-conversation-phone-390-thread-light")
        thread.get_by_role("button", name="Send reply").tap()
        expect(thread.locator(".project-convo__message", has_text="I will bring the lux meter tonight.")).to_be_visible()
        close.tap()
        expect(self.thread(page)).to_have_count(0)
        expect(r2).to_be_in_viewport()
        expect(r2.get_by_role("button", name=re.compile(r"^3 replies"))).to_be_visible()

        dark = self.page("ada", phone=True, dark=True)
        dark.goto(self.project_url(f"/conversations/{self.ids['c1']}"))
        expect(self.thread(dark)).to_be_visible()
        self.no_sideways_scroll(dark)
        shot(dark, "one-conversation-phone-390-thread-dark")

        narrow = self.page("ada", phone=True, viewport={"width": 320, "height": 640})
        narrow.goto(self.project_url())
        expect(self.root(narrow, "r1")).to_be_visible()
        self.no_sideways_scroll(narrow)
        narrow.goto(self.project_url(f"/conversations/{self.ids['c1']}"))
        expect(self.thread(narrow).locator(f"#message-{self.ids['first']}")).to_be_visible()
        self.no_sideways_scroll(narrow)
        shot(narrow, "one-conversation-phone-320-thread-light")

    def test_07b_phone_thread_source_chip_and_author_name_are_44_px_on_touch(self) -> None:
        # #436 (#9, #10): the chip and an author's name keep their size and take a tap in a 44 px area.
        page = self.page("ada", phone=True)
        page.goto(f"/projects/{self.targets()}/conversations/{self.ids['targets_conversation']}")
        thread = self.thread(page)
        expect(thread).to_be_visible()
        self.assertTrue(page.evaluate("matchMedia('(pointer: coarse)').matches"), "the phone runs with a touch pointer")
        # #348 AC-2: a cited Wiki page is a compact card now, where the 24 px source chip stood; its tap area is still 44 px.
        chip, name = thread.locator("a.wiki-card"), thread.locator(".project-convo__person").first
        expect(chip).to_be_visible()
        expect(name).to_be_visible()
        page.wait_for_timeout(400)
        for label, target in (("source chip", chip), ("author name", name)):
            target.evaluate("el => el.scrollIntoView({ block: 'center' })")
            page.wait_for_timeout(150)
            area = target.evaluate(TOUCH_AREA)
            self.assertGreaterEqual(min(area["width"], area["height"]), 44, (label, area))
            self.assertEqual(area["reach"], [True] * 8, (label, "a tap on any point 21 px from the centre lands on it", area))
        chip_box = chip.bounding_box()
        assert chip_box
        self.assertLessEqual(chip_box["height"], 56, "the Wiki card stays compact")
        self.no_sideways_scroll(page)
        shot(page, "one-conversation-phone-390-thread-targets-light")

    def test_07c_a_one_letter_author_name_has_a_44_px_tap_area_too(self) -> None:
        # #443: the tap area of a short name is centred on it and at least 44 px wide, though the name's own box stays
        # narrow. No other control in the thread sits under that area, so the extra width takes no tap from anything.
        page = self.page("ada", phone=True)
        page.goto(f"/projects/{self.targets()}/conversations/{self.ids['targets_conversation']}")
        thread = self.thread(page)
        expect(thread).to_be_visible()
        name = thread.get_by_role("link", name="J", exact=True)
        expect(name).to_be_visible()
        page.wait_for_timeout(400)
        name.evaluate("el => el.scrollIntoView({ block: 'center' })")
        page.wait_for_timeout(150)
        text_box = name.bounding_box()
        assert text_box
        self.assertLess(text_box["width"], 44, ("the visual text box stays narrow", text_box))
        area = name.evaluate(TOUCH_AREA)
        self.assertGreaterEqual(min(area["width"], area["height"]), 44, area)
        self.assertEqual(area["reach"], [True] * 8, ("a tap on any point of the 44 px square lands on the name", area))
        self.assertEqual(name.evaluate(OVERLAPS), [], "the tap area covers no other control in the thread")
        self.no_sideways_scroll(page)
        shot(page, "one-conversation-phone-390-thread-short-name-light")

    def assert_card_in_bubble(self, scope, card) -> None:
        """#348 (review 36b49271): a cited Wiki card is part of its message's one bubble, not a card set beneath it."""
        expect(card).to_be_visible()
        inside = scope.evaluate("""(message, card) => { const bubble = message.querySelector(':scope > .message-bubble');
          if (!bubble || !bubble.contains(card)) return false;
          const a = bubble.getBoundingClientRect(), r = card.getBoundingClientRect();
          return r.left >= a.left - .001 && r.top >= a.top - .001 && r.right <= a.right + .001 && r.bottom <= a.bottom + .001; }""", card.element_handle())
        self.assertTrue(inside, "the Wiki card sits inside its message's single bubble")

    def test_07d_a_cited_wiki_card_sits_inside_its_message_bubble(self) -> None:
        # #348 (review 36b49271): Ada's cited root is her own message, so its bubble is the inverted one. The card stays in
        # that bubble in the stream and in the thread, on desktop and phone, in light and dark, and it still opens the cited version.
        for phone, dark in ((False, False), (True, False), (False, True), (True, True)):
            with self.subTest(phone=phone, dark=dark):
                page = self.page("ada", phone=phone, dark=dark)
                if phone:
                    page.goto(f"/projects/{self.targets()}/conversations/{self.ids['targets_conversation']}")
                    scope = self.thread(page).locator(".thread__root")
                else:
                    page.goto(f"/projects/{self.targets()}")
                    scope = self.stream(page).locator("li.project-convo__message").filter(has=page.locator("a.wiki-card"))
                card = scope.locator("a.wiki-card")
                expect(card).to_be_visible()
                expect(card.locator("strong")).to_have_text("Lux table")
                expect(card).to_have_attribute("href", re.compile(r"^/materials/[^/]+/versions/1$"))
                self.assert_card_in_bubble(scope, card)
                shot(page, f"one-conversation-wiki-card-{'phone' if phone else 'desktop'}-{'dark' if dark else 'light'}-{UI_BROWSER}")
                if not phone and not dark:
                    # Negative control: the same card moved beside the bubble fails the check; the card is then restored.
                    card.evaluate("e => { const slot = document.createElement('span'); slot.id = 'wiki-card-slot'; e.before(slot); e.closest('.message-bubble').after(e); }")
                    try:
                        with self.assertRaises(AssertionError):
                            self.assert_card_in_bubble(scope, card)
                    finally:
                        card.evaluate("e => { document.getElementById('wiki-card-slot').replaceWith(e); }")
                    self.assert_card_in_bubble(scope, card)

    def test_07e_a_phone_thread_sheet_starts_with_its_root_and_keeps_a_sent_reply_above_the_field(self) -> None:
        """#1424: in the phone's thread sheet the root of a thread nobody answered stood far below the sheet's head, with an empty gap above
        it, and a reply the person had just sent was left half under the field (WebKit scrolled the sheet back as the reply was stored)."""
        page = self.page("ada", phone=True)
        started = self.api(page, "POST", f"/api/v1/projects/{self.ids['project']}/conversations",
                           {"body": "Does anyone have a spare crimping tool for the sensor leads?", "clientMessageId": str(uuid.uuid4())}, status=201)
        page.goto(self.project_url(f"/conversations/{started['id']}"))
        thread = self.thread(page)
        expect(thread).to_be_visible()
        feed, root = thread.locator(".thread__feed"), thread.locator(".thread__root")
        expect(root).to_be_visible()
        expect(feed).not_to_have_class(re.compile("is-opening"))
        page.wait_for_timeout(600)
        gap = root.bounding_box()["y"] - feed.bounding_box()["y"]
        self.assertLess(gap, 40, f"the root stands at the top of the sheet's list, not {gap:.0f} px below it")
        composer = page.locator("#thread-composer")
        composer.tap()
        composer.fill("I have one in the van, back at six.")
        thread.get_by_role("button", name="Send reply").tap()
        reply = thread.locator(".project-convo__message", has_text="I have one in the van, back at six.")
        expect(reply).to_be_visible()
        # The reply, pending and then stored, stays whole above the field whatever the engine does with the list meanwhile.
        for _ in range(8):
            page.wait_for_timeout(250)
            inside, box = feed.bounding_box(), reply.bounding_box()
            self.assertGreaterEqual(box["y"], inside["y"] - 1, "the reply is not above the list's top")
            self.assertLessEqual(box["y"] + box["height"], inside["y"] + inside["height"] + 1, "the reply is whole above the field, not under it")
        shot(page, f"one-conversation-phone-390-thread-sent-{UI_BROWSER}")

    def test_08_tablet_and_desktop_renders(self) -> None:
        tablet = self.page("ada", phone=True, viewport={"width": 820, "height": 1180})
        tablet.goto(self.project_url())
        expect(self.root(tablet, "r1")).to_be_visible()
        self.no_sideways_scroll(tablet)
        shot(tablet, "one-conversation-tablet-820-light")
        self.root(tablet, "r1").get_by_role("button", name=re.compile(r"^3 replies")).tap()
        thread = self.thread(tablet)
        expect(thread).to_be_visible()
        tablet.wait_for_timeout(400)
        box = thread.bounding_box()
        assert box
        # The one panel is the computer's card over the conversation's right edge (#1365): 10 px inside the work's frame, under the header.
        frame = tablet.locator(".app__body").bounding_box()
        self.assertAlmostEqual(box["x"] + box["width"], frame["x"] + frame["width"] - 10, delta=2, msg="the thread is the one panel at the right edge, over the conversation")
        header = tablet.locator("header.top").bounding_box()
        self.assertGreaterEqual(box["y"], header["y"] + header["height"] - 1, "the panel leaves the header uncovered")
        self.assertLessEqual(box["width"], 400)
        expect(tablet.locator("aside.ui-panel, [role=dialog].ui-panel")).to_have_count(1)
        self.no_sideways_scroll(tablet)
        shot(tablet, "one-conversation-tablet-820-thread-light")

        dark = self.page("ada", dark=True)
        dark.goto(self.project_url(f"/conversations/{self.ids['c1']}"))
        expect(self.thread(dark)).to_be_visible()
        expect(self.root(dark, "r1")).to_be_in_viewport()
        shot(dark, "one-conversation-desktop-1440-thread-dark")
        dark.goto(self.project_url())
        expect(self.root(dark, "r3")).to_be_visible()
        shot(dark, "one-conversation-desktop-1440-dark")

    def test_09_light_and_dark_contrast_of_the_new_parts(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                page = self.page("ada", dark=theme == "dark")
                page.goto(self.project_url(f"/conversations/{self.ids['c1']}"))
                expect(self.thread(page).locator(f"#message-{self.ids['first']}")).to_be_visible()
                for selector in (f"#message-{self.ids['r1']} .convo-replies__open", f"#message-{self.ids['r1']} .convo-replies__when",
                                 ".ui-panel__kind", ".ui-panel__meta", ".thread__hint", ".thread__root .message-time time", ".thread__root > .message-bubble > .message-body",
                                 f"#message-{self.ids['first']} > .message-bubble > .message-body", f"#message-{self.ids['r3']} .message-time time"):
                    page.wait_for_function("""selector => {
                      const el = document.querySelector(selector); if (!el) return false;
                      for (let n = el; n; n = n.parentElement) if (Number(getComputedStyle(n).opacity) !== 1) return false;
                      return true;
                    }""", arg=selector, timeout=5000)
                    value = page.evaluate(MEASURE, {"selector": selector})
                    self.assertGreaterEqual(value["ratio"], 4.5, value)
                # The reply link (at rest and on hover) and the open root's ring are readable (#338, no accent colour).
                root = f"#message-{self.ids['r1']}"
                expect(page.locator(root)).to_have_class(re.compile("is-open"))
                page.mouse.move(1, 1)
                page.wait_for_timeout(250)
                rest = page.evaluate(MEASURE, {"selector": f"{root} .convo-replies__open"})
                self.assertGreaterEqual(rest["ratio"], 4.5, (theme, "reply link", rest))
                page.locator(f"{root} .convo-replies__open").hover()
                page.wait_for_timeout(250)
                hovered = page.evaluate(MEASURE, {"selector": f"{root} .convo-replies__open"})
                self.assertGreaterEqual(hovered["ratio"], 4.5, (theme, "reply link on hover", hovered))
                page.mouse.move(1, 1)
                page.wait_for_timeout(250)
                selected = page.locator(f"{root} > .message-bubble").evaluate("""e => {
                  const s=getComputedStyle(e), probe=document.createElement('i'); probe.style.background='var(--sub)';
                  document.body.append(probe); const fill=getComputedStyle(probe).backgroundColor; probe.remove();
                  return {outline:s.outlineStyle, background:s.backgroundColor, fill};
                }""")
                self.assertEqual(selected["outline"], "none", "selection has no ring")
                self.assertEqual(selected["background"], selected["fill"], "selection has the Spokój soft fill")



if __name__ == "__main__":
    unittest.main(verbosity=2)
