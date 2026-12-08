"""Browser tests for reading a conversation (v0.2.3, batch CONV; the founder's reports from daily use).

#1654: scrolling up loads earlier messages by itself, with no tap on "Load earlier", in a space's stream (235 roots), in a thread (70 replies) and in a
direct message (130 messages): one older page at a time, never the same page twice, and the message under the reader's eye stays where it was (within 2 px,
measured). The row stays a button a keyboard presses. #1652: a message reached by a link has no frame (the address's `:target` styling is gone) and a tap leaves no
ring on the phone, while the keyboard still gets one. #1672: the cards of the author column (a link card, a file, a task, a decision) end on one right edge at
1280, 1440 and 1920 px, and the hover pill stands beside them. #1643: a tab that shows a conversation reports it (and says when it goes away, or when nobody has used
the window for 5 minutes), a few times a minute however busy the conversation, so the server sends no push for what is on the screen.

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose application. Two people share the spaces. Synthetic content only.
"""

from __future__ import annotations

import json
import re
import time
import unittest
import uuid

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright
from playwright.sync_api import Error as PlaywrightError

from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, shot, start_forwarder

PASSWORD = "reading back is calm and quiet"
STAMP = int(time.time() * 1000)
PEOPLE = {"ada": ("Ada Kowalska", f"ada.rd+{STAMP}@example.test"), "jonas": ("Jonas Berg", f"jonas.rd+{STAMP}@example.test")}
ROOTS = 235
REPLIES = 70
DM_MESSAGES = 130
PAGE = 50
READING = re.compile(r"/api/v1/reading$")

# The first message of the feed that is (partly) in view, as [id, how far below the feed's top it starts].
FIRST_IN_VIEW = """([feed, ids]) => {
  const el = document.querySelector(feed);
  const top = el.getBoundingClientRect().top;
  for (const item of el.querySelectorAll('li[id]')) {
    if (!item.id.startsWith(ids)) continue;
    const box = item.getBoundingClientRect();
    if (box.bottom > top + 1) return [item.id, box.top - top];
  }
  return null;
}"""
OFFSET_OF = """([feed, id]) => {
  const el = document.querySelector(feed);
  const item = document.getElementById(id);
  return item && el.contains(item) ? item.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
}"""


class ConversationReading(unittest.TestCase):
    """Tests share two accounts, a space with a long conversation, a space of cards and a direct message."""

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
        expect.set_options(timeout=15000)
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

        ws = post("ada", "/api/v1/workspaces", {"name": "Lamp makers"})
        post("ada", f"/api/v1/workspaces/{ws['id']}/members", {"email": PEOPLE["jonas"][1], "role": "member"})
        say = lambda who, pid, body: post(who, f"/api/v1/projects/{pid}/conversations", {"body": body, "clientMessageId": str(uuid.uuid4())})  # noqa: E731

        # A long conversation: more roots than three windows, then three roots for the highlight, then one root with a long thread by Ada.
        long = post("ada", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Long talk", "visibility": "workspace"})["id"]
        for index in range(1, ROOTS - 4 + 1):
            say("ada" if index % 2 else "jonas", long, f"Note {index:03}: a short idea about the lamp shade, the base or the sensor.")
        first, continued, other = say("ada", long, "Highlight one: the shade fits."), say("ada", long, "Highlight two, the same author right after."), say("jonas", long, "Highlight three: the base is heavier.")
        threaded = say("ada", long, "A root with a long thread: the reading corner stays quiet at this light level.")
        for index in range(1, REPLIES + 1):
            post("ada", f"/api/v1/conversations/{threaded['id']}/messages", {"body": f"Reply {index:03}: the corner is quiet at 5 lux.", "clientMessageId": str(uuid.uuid4())})

        # A space of cards: a link card, a file, a task and a decision, so the cards of the author column can be compared.
        cards = post("ada", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Card shelf", "visibility": "workspace"})["id"]
        say("ada", cards, "A plain note before the cards.")
        say("jonas", cards, "Sailings change in November: http://public.test/ferry")
        upload = contexts["jonas"].request.post(f"/api/v1/projects/{cards}/files?uploadId={uuid.uuid4()}&name=readings.csv", data=b"lux,gestures\n5,38\n200,97\n",
                                                headers={"origin": ORIGIN, "content-type": "application/octet-stream"})
        assert upload.status == 201, upload.text()
        post("jonas", f"/api/v1/projects/{cards}/conversations", {"body": "", "attachmentIds": [upload.json()["id"]], "clientMessageId": str(uuid.uuid4())})
        post("ada", f"/api/v1/projects/{cards}/work", {"title": "Check the lux table before the Friday review of the lamp prototype", "clientCommandId": str(uuid.uuid4())})
        post("ada", f"/api/v1/projects/{cards}/decisions", {"title": "Use the ToF board as the second sensor for the lamp", "rationale": "It works in the dark"})
        say("jonas", cards, "The last note after the cards.")

        # A direct message Ada wrote alone, so it opens at its end with the newest 50 and "Show earlier messages" above them.
        dm = post("ada", f"/api/v1/workspaces/{ws['id']}/dms", {"participantIds": [cls.ids["jonas"]]})["id"]
        for index in range(1, DM_MESSAGES + 1):
            post("ada", f"/api/v1/dms/{dm}/messages", {"body": f"Private {index:03}: a line to read back.", "clientMessageId": str(uuid.uuid4())})
        for context in contexts.values():
            context.close()
        cls.ids.update(workspace=ws["id"], long=long, cards=cards, dm=dm, threaded=threaded["id"], threaded_message=threaded["messages"][0]["id"],
                       first=first["id"], first_message=first["messages"][0]["id"], continued=continued["id"], continued_message=continued["messages"][0]["id"],
                       other=other["id"], other_message=other["messages"][0]["id"])

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def page(self, who: str = "ada", *, phone: bool = False, dark: bool = False, viewport: dict | None = None) -> Page:
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "storage_state": self.states[who]}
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

    # ---------------------------------------------------------------- #1654: earlier messages load by themselves

    @staticmethod
    def flick_up(page: Page, feed: str) -> None:
        """The reader's own scroll to the top (a wheel, which the feeds treat as the reader's: a programmatic scrollTop is not).

        Playwright's mobile WebKit has no wheel: there the feed hears the reader's input the same way (a wheel event on it) and is scrolled to its top."""
        box = page.locator(feed).bounding_box()
        assert box
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + min(box["height"] / 2, 300))
        try:
            page.mouse.wheel(0, -100000)
        except PlaywrightError as error:
            if "not supported" not in str(error):
                raise
            page.locator(feed).evaluate("el => { el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100000, bubbles: true })); el.scrollTop = 0; }")

    @staticmethod
    def settle(page: Page, feed: str) -> None:
        """Until the feed holds still for a few frames: WebKit animates a wheel's scroll, so the view is read where the reader's flicks brought it."""
        page.wait_for_function("""(feed) => new Promise((done) => {
          const el = document.querySelector(feed);
          let top = el.scrollTop, still = 0;
          const tick = () => { if (el.scrollTop === top) still += 1; else { still = 0; top = el.scrollTop; } if (still >= 6) done(true); else requestAnimationFrame(tick); };
          requestAnimationFrame(tick);
        })""", arg=feed)

    def read_back(self, page: Page, *, feed: str, items: str, ids: str, request: re.Pattern, pages: list[int], label: str) -> None:
        """Scrolls to the top again and again, with no tap: each time one older page is asked for, once, and the message that was at the top keeps its place.

        The page's answer is held for a moment so that what the reader saw is measured before it joined, and so that a flick on the held request can be counted."""
        started: list[str] = []
        held: list = []

        def ask(route) -> None:
            started.append(route.request.url)
            held.append(route)

        page.route(request, ask)
        count = lambda: page.locator(items).count()  # noqa: E731
        for expected in pages:
            before = count()
            self.flick_up(page, feed)
            for _ in range(60):
                if held:
                    break
                page.wait_for_timeout(50)
            self.assertEqual(len(held), 1, f"{label}: one older page is asked for by itself, with no tap (had {before})")
            # A fast flick while that page is on its way asks for nothing more.
            for _ in range(5):
                self.flick_up(page, feed)
                page.wait_for_timeout(60)
            self.assertEqual(len(started), len(set(started)), f"{label}: the same page is never asked for twice: {started}")
            self.assertEqual(len(held), 1, f"{label}: one page in flight at a time")
            # What the reader sees once their flicks are over is what the page must not move.
            self.settle(page, feed)
            anchor = page.evaluate(FIRST_IN_VIEW, [feed, ids])
            self.assertIsNotNone(anchor, f"{label}: a message is in view")
            held.pop().continue_()
            expect(page.locator(items)).to_have_count(expected)
            page.wait_for_timeout(350)
            now = page.evaluate(OFFSET_OF, [feed, anchor[0]])
            self.assertIsNotNone(now, f"{label}: the message the reader was at is still there")
            self.assertAlmostEqual(now, anchor[1], delta=2, msg=f"{label}: the message under the reader's eye keeps its place after the page of {expected} arrives")
        page.wait_for_timeout(700)
        self.assertEqual(len(started), len(pages), f"{label}: one request per page, {started}")
        self.assertEqual(len(held), 0)
        page.unroute(request)

    def test_01_scrolling_up_through_a_space_of_235_messages_asks_for_each_page_once_with_no_tap(self) -> None:
        roots = re.compile(r"/api/v1/projects/[^/]+/conversation-roots\?.*before=")
        for label, phone in (("computer", False), ("phone", True)):
            with self.subTest(label):
                page = self.page(phone=phone)
                page.goto(f"/projects/{self.ids['long']}")
                expect(page.locator(".project-convo__feed .project-convo__message")).to_have_count(PAGE)
                expect(page.get_by_role("button", name="Load earlier messages")).to_have_count(1)
                page.wait_for_timeout(800)
                self.assertEqual(page.locator(".project-convo__feed .project-convo__message").count(), PAGE, "opening at the newest messages loads nothing older")
                self.read_back(page, feed=".project-convo__feed", items=".project-convo__feed .project-convo__message", ids="message-", request=roots,
                               pages=[2 * PAGE, 3 * PAGE, 4 * PAGE, ROOTS], label=label)
                # Nothing older: the row is gone, and the first message is the first one written.
                expect(page.get_by_role("button", name="Load earlier messages")).to_have_count(0)
                page.locator(".project-convo__feed").evaluate("el => { el.scrollTop = 0; }")
                expect(page.locator(".project-convo__feed .project-convo__message .message-body").first).to_contain_text("Note 001")

    def test_02_the_same_in_a_thread_of_70_replies_and_the_row_still_takes_the_keyboard(self) -> None:
        replies = re.compile(r"/api/v1/conversations/[^/]+\?.*before")
        for label, phone in (("computer", False), ("phone", True)):
            with self.subTest(label):
                page = self.page(phone=phone)
                page.goto(f"/projects/{self.ids['long']}/conversations/{self.ids['threaded']}")
                thread = page.get_by_role("complementary", name="Replies").or_(page.get_by_role("dialog", name="Replies"))
                expect(thread.locator(".thread__list .project-convo__message")).to_have_count(PAGE)
                page.wait_for_timeout(800)
                self.assertEqual(thread.locator(".thread__list .project-convo__message").count(), PAGE, "opening at the newest replies loads nothing older")
                self.read_back(page, feed=".thread__feed", items=".thread__list .project-convo__message", ids="message-", request=replies, pages=[REPLIES], label=f"thread on the {label}")
                expect(thread.get_by_role("button", name="Load earlier replies")).to_have_count(0)

    def test_03_the_row_is_a_button_that_loads_on_enter(self) -> None:
        page = self.page()
        page.goto(f"/projects/{self.ids['long']}")
        expect(page.locator(".project-convo__feed .project-convo__message")).to_have_count(PAGE)
        page.wait_for_timeout(500)
        row = page.get_by_role("button", name="Load earlier messages")
        row.focus()
        expect(row).to_be_focused()
        page.keyboard.press("Enter")
        expect(page.locator(".project-convo__feed .project-convo__message")).to_have_count(2 * PAGE)

    def test_04_a_direct_message_reads_back_by_itself_too(self) -> None:
        older = re.compile(rf"/api/v1/dms/{self.ids['dm']}\?.*beforeSequence=")
        page = self.page()
        page.goto(f"/dm/{self.ids['dm']}")
        items = ".dm__feed li.dm-msg"
        expect(page.locator(items)).to_have_count(PAGE)
        page.wait_for_timeout(800)
        self.assertEqual(page.locator(items).count(), PAGE)
        self.read_back(page, feed=".dm__feed", items=items, ids="message-", request=older, pages=[2 * PAGE, DM_MESSAGES], label="direct message")
        expect(page.get_by_role("button", name="Show earlier messages")).to_have_count(0)

    def test_05_a_link_to_an_old_message_still_lands_on_it(self) -> None:
        # The first note is older than the three windows: the link reads back to it and the stream shows it, with no run of further pages.
        page = self.page()
        reads: list[str] = []
        page.on("request", lambda request: reads.append(request.url) if "conversation-roots" in request.url and "before=" in request.url else None)
        page.goto(f"/projects/{self.ids['long']}/conversations/{self.ids['first']}#message-{self.ids['first_message']}")
        target = page.locator(f"#message-{self.ids['first_message']}")
        expect(target).to_be_visible()
        expect(target).to_be_in_viewport()
        page.wait_for_timeout(1500)
        expect(target).to_be_in_viewport()
        self.assertLessEqual(len(reads), 5, f"a link lands without reading the whole conversation back: {reads}")

    # ---------------------------------------------------------------- #1652: no frame that stays

    FRAME = """(id) => {
      const row = document.getElementById(id);
      const bubble = row.querySelector(':scope > .message-bubble');
      const own = getComputedStyle(row), inner = getComputedStyle(bubble);
      return { cls: row.className, background: own.backgroundColor, shadow: own.boxShadow, radius: own.borderRadius, bubbleShadow: inner.boxShadow,
               outline: [own.outlineStyle, own.outlineColor, inner.outlineStyle, inner.outlineColor], input: document.documentElement.dataset.input || '' };
    }"""

    @staticmethod
    def invisible(colour: str) -> bool:
        return colour in ("transparent", "rgba(0, 0, 0, 0)")

    def test_06_a_message_reached_by_a_link_has_no_frame_on_the_phone_light_and_dark(self) -> None:
        # The link keeps its address after the thread it opened is closed (`#message-…` stays): the address's `:target` frame stayed with it.
        for dark in (False, True):
            for name, cid, mid in (("first in its group", self.ids["other"], self.ids["other_message"]), ("continued", self.ids["continued"], self.ids["continued_message"])):
                with self.subTest(dark=dark, message=name):
                    page = self.page(phone=True, dark=dark)
                    page.goto(f"/projects/{self.ids['long']}/conversations/{cid}#message-{mid}")
                    row = page.locator(f"#message-{mid}")
                    expect(row).to_be_in_viewport()
                    for moment in ("while it arrives", "after the thread is closed and the highlight has faded"):
                        frame = page.evaluate(self.FRAME, f"message-{mid}")
                        self.assertTrue(self.invisible(frame["background"]), f"{moment}: the row has no fill, so no frame around its empty face lane: {frame}")
                        self.assertEqual(frame["shadow"], "none", f"{moment}: the row has no shadow frame: {frame}")
                        thread = page.get_by_role("dialog", name="Replies")
                        if thread.count():
                            thread.get_by_role("button", name="Close replies").tap()
                            expect(thread).to_have_count(0)
                        page.wait_for_timeout(1600)
                    shot(page, f"conversation-reading-highlight-{'dark' if dark else 'light'}-{name.split()[0]}")

    def test_07_a_tap_and_a_closed_thread_leave_no_ring_on_the_phone_and_a_key_brings_it_back(self) -> None:
        page = self.page(phone=True)
        page.goto(f"/projects/{self.ids['long']}")
        message = page.locator(f"#message-{self.ids['threaded_message']}")
        expect(message).to_be_visible()
        page.wait_for_timeout(800)
        message.locator(".message-bubble").tap()
        page.wait_for_timeout(300)
        focused = page.evaluate("() => { const el = document.activeElement; const s = getComputedStyle(el); const b = el.querySelector?.(':scope > .message-bubble'); return [document.documentElement.dataset.input, s.outlineColor, s.outlineStyle, b ? getComputedStyle(b).outlineColor : null, b ? getComputedStyle(b).outlineStyle : null]; }")
        self.assertEqual(focused[0], "pointer", focused)
        self.assertTrue(self.invisible(focused[1]) or focused[2] == "none", f"a tap leaves no ring on what has the focus: {focused}")
        self.assertTrue(focused[3] is None or self.invisible(focused[3]) or focused[4] == "none", f"nor on its bubble: {focused}")
        # Closing a thread hands the focus back to its message: no ring after a tap either.
        message.get_by_role("button", name=re.compile(rf"^{REPLIES} replies")).tap()
        thread = page.get_by_role("dialog", name="Replies")
        expect(thread).to_be_visible()
        thread.get_by_role("button", name="Close replies").tap()
        expect(thread).to_have_count(0)
        page.wait_for_timeout(400)
        after = page.evaluate("() => [...document.querySelectorAll('.project-convo__message')].map((el) => { const b = el.querySelector(':scope > .message-bubble'); return [getComputedStyle(el).outlineColor, getComputedStyle(el).outlineStyle, b ? getComputedStyle(b).outlineColor : null, b ? getComputedStyle(b).outlineStyle : null]; })")
        self.assertTrue(all(self.invisible(row[0]) or row[1] == "none" for row in after), f"no row is framed after the thread closed: {after[:3]}")
        self.assertTrue(all(row[2] is None or self.invisible(row[2]) or row[3] == "none" for row in after), f"no bubble is ringed after the thread closed: {after[:3]}")
        # A key: the ring is drawn where the focus is.
        page.keyboard.press("ArrowUp")
        message.focus()
        ring = page.evaluate("() => { const el = document.activeElement; const b = el.querySelector(':scope > .message-bubble'); const s = getComputedStyle(b || el); return [document.documentElement.dataset.input, s.outlineColor, s.outlineStyle]; }")
        self.assertEqual(ring[0], "keys")
        self.assertFalse(self.invisible(ring[1]) or ring[2] == "none", f"a keyboard still gets the focus ring: {ring}")

    # ---------------------------------------------------------------- #1672: one right edge

    EDGES = """() => {
      const out = {};
      const pick = (name, el, inner) => { if (!el) return; const box = (inner ? el.querySelector(inner) : el).getBoundingClientRect(); out[name] = [Math.round(box.left * 10) / 10, Math.round(box.right * 10) / 10]; };
      const feed = document.querySelector('.project-convo__feed');
      pick('link', [...feed.querySelectorAll('.project-convo__message')].find((el) => el.querySelector('.link-preview, .link-previews .link-preview')), '.message-bubble');
      pick('file', [...feed.querySelectorAll('.project-convo__message')].find((el) => el.querySelector('.message-files')), '.message-bubble');
      pick('task', feed.querySelector('.convo-notice'), '.convo-notice__task');
      pick('decision', feed.querySelector('.convo-object'), '.convo-notice__task');
      pick('text', [...feed.querySelectorAll('.project-convo__message')].find((el) => !el.classList.contains('is-mine') && /last note/.test(el.textContent)), '.message-bubble');
      return out;
    }"""

    def test_08_every_card_of_the_author_column_ends_on_one_right_edge_and_the_pill_stands_beside_it(self) -> None:
        for width in (1280, 1440, 1920):
            with self.subTest(width=width):
                page = self.page(viewport={"width": width, "height": 1000})
                page.goto(f"/projects/{self.ids['cards']}")
                feed = page.locator(".project-convo__feed")
                expect(page.locator(".convo-object")).to_have_count(1)
                expect(page.locator(".convo-notice")).to_have_count(1)
                expect(page.locator(".link-preview").first).to_be_visible()
                expect(page.locator(".message-files")).to_have_count(1)
                page.wait_for_timeout(600)
                feed.evaluate("el => { el.scrollTop = el.scrollHeight; }")
                page.wait_for_timeout(300)
                edges = page.evaluate(self.EDGES)
                for kind in ("link", "file", "task", "decision"):
                    self.assertIn(kind, edges, f"the {kind} card is in the stream: {edges}")
                rights = {kind: edges[kind][1] for kind in ("link", "file", "task", "decision")}
                self.assertLessEqual(max(rights.values()) - min(rights.values()), 1, f"every card ends on one right edge: {edges}")
                self.assertEqual(len({edges[kind][0] for kind in ("link", "file", "task", "decision")}), 1, f"and starts on one left edge: {edges}")
                # A short text message stays as narrow as its words.
                self.assertLess(edges["text"][1], rights["file"] - 150, f"a short message is not stretched: {edges}")
                # The pill beside each message card does not cover the card.
                for what, selector in (("link", ".project-convo__message:has(.link-preview)"), ("file", ".project-convo__message:has(.message-files)")):
                    message = page.locator(selector).first
                    message.scroll_into_view_if_needed()
                    message.hover()
                    pill = message.locator(".msg-acts")
                    expect(pill).to_be_visible()
                    pill_box, bubble_box = pill.bounding_box(), message.locator(".message-bubble").bounding_box()
                    assert pill_box and bubble_box
                    self.assertGreaterEqual(pill_box["x"] + 0.5, bubble_box["x"] + bubble_box["width"], f"{what}: the pill stands beside the card and covers none of it")
                    self.assertLessEqual(pill_box["x"] + pill_box["width"], page.viewport_size["width"], f"{what}: the pill is inside the window")
                if width == 1440:
                    shot(page, "conversation-reading-cards-1440")

    def test_09_the_phone_keeps_its_cards_as_they_were(self) -> None:
        page = self.page(phone=True)
        page.goto(f"/projects/{self.ids['cards']}")
        expect(page.locator(".convo-object")).to_have_count(1)
        page.wait_for_timeout(600)
        page.locator(".project-convo__feed").evaluate("el => { el.scrollTop = el.scrollHeight; }")
        page.wait_for_timeout(300)
        edges = page.evaluate(self.EDGES)
        # The phone's cards fill the column less the lane of the dots: the task card and a message with a card, as before.
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"])
        self.assertLessEqual(edges["file"][1], PHONE["width"] - 16, edges)
        shot(page, "conversation-reading-cards-phone")

    # ---------------------------------------------------------------- #1643: the tab says what it reads

    @staticmethod
    def reports(page: Page) -> list[dict]:
        found: list[dict] = []
        page.on("request", lambda request: found.append(json.loads(request.post_data or "{}")) if request.method == "PUT" and READING.search(request.url) else None)
        return found

    def test_10_a_tab_reports_the_space_it_reads_and_says_when_it_goes_away(self) -> None:
        page = self.page(phone=True)
        found = self.reports(page)
        page.goto(f"/projects/{self.ids['long']}")
        expect(page.locator(".project-convo__feed .project-convo__message").last).to_be_visible()
        for _ in range(60):
            if any(item.get("place") for item in found):
                break
            page.wait_for_timeout(100)
        here = [item for item in found if item.get("place")]
        self.assertTrue(here, f"the open space is reported: {found}")
        self.assertEqual(here[0]["place"], {"type": "project", "id": self.ids["long"]})
        self.assertRegex(here[0]["client"], r"^[A-Za-z0-9_-]{8,64}$")
        # The stream opened at its end: one report says so (what the server needs to move the return point), once the opening has settled.
        for _ in range(60):
            if any(item.get("atEnd") for item in found):
                break
            page.wait_for_timeout(100)
        self.assertTrue(any(item.get("atEnd") for item in found), f"a space shown to its end says so: {found}")
        client = here[0]["client"]
        # The window goes to the background: the tab says it is not reading, at once; and again when it comes back.
        found.clear()
        page.evaluate("""() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); }""")
        for _ in range(40):
            if found:
                break
            page.wait_for_timeout(50)
        self.assertEqual([(item["client"], item["place"]) for item in found], [(client, None)], "going to the background says so, at once")
        found.clear()
        page.evaluate("""() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); }""")
        for _ in range(80):
            if found:
                break
            page.wait_for_timeout(50)
        self.assertEqual([(item["client"], item["place"]) for item in found][:1], [(client, {"type": "project", "id": self.ids["long"]})], "coming back reports the place again")
        # Leaving the space for Home says it too.
        found.clear()
        page.evaluate("() => { history.pushState({}, '', '/'); window.dispatchEvent(new PopStateEvent('popstate')); }")
        for _ in range(80):
            if any(item["place"] is None for item in found):
                break
            page.wait_for_timeout(50)
        self.assertTrue(any(item["place"] is None and item["client"] == client for item in found), f"leaving the space says so: {found}")
        # An idle tab asks for nothing more than its beat: nothing in the next two seconds.
        found.clear()
        page.wait_for_timeout(2000)
        self.assertEqual(found, [], "Home is no place that is read")

    def test_11_a_direct_message_is_reported_as_one(self) -> None:
        page = self.page(phone=True)
        found = self.reports(page)
        page.goto(f"/dm/{self.ids['dm']}")
        expect(page.locator(".dm__feed li.dm-msg").last).to_be_visible()
        for _ in range(60):
            if any(item.get("place") for item in found):
                break
            page.wait_for_timeout(100)
        self.assertEqual([item["place"] for item in found if item.get("place")][:1], [{"type": "dm", "id": self.ids["dm"]}])
        self.assertFalse(any(item.get("atEnd") for item in found), "a direct message has its own read marker; the report carries no end for it")

    def test_12_a_busy_conversation_costs_a_few_reports_a_minute_and_a_window_nobody_uses_stops_reading(self) -> None:
        # The page's clock is moved on, not waited for. Messages arriving one a second at the end the reader shows: the reports that say so are
        # at most one per 10 s, not one each. A window nobody has used for 5 minutes says it reads nothing: a computer left showing
        # a space does not keep the phone quiet. A move of the pointer brings the place back.
        api = self.browser.new_context(service_workers="block", base_url=ORIGIN, storage_state=self.states["jonas"])
        self.addCleanup(api.close)
        owner = self.browser.new_context(service_workers="block", base_url=ORIGIN, storage_state=self.states["ada"])
        self.addCleanup(owner.close)
        made = owner.request.post(f"/api/v1/workspaces/{self.ids['workspace']}/projects", data={"name": f"Busy bench {uuid.uuid4().hex[:6]}", "visibility": "workspace"}, headers={"origin": ORIGIN})
        assert made.status == 201, made.text()
        space = made.json()["id"]

        def say(body: str) -> None:
            response = api.request.post(f"/api/v1/projects/{space}/conversations", data={"body": body, "clientMessageId": str(uuid.uuid4())}, headers={"origin": ORIGIN})
            assert response.status in (200, 201), response.text()

        say("Bench note 0: the first one.")
        page = self.page()
        page.clock.install()
        found = self.reports(page)
        page.goto(f"/projects/{space}")
        expect(page.locator(".project-convo__feed .project-convo__message")).to_have_count(1)
        for _ in range(40):
            if any(item.get("atEnd") for item in found):
                break
            page.clock.run_for(250)
        self.assertTrue(any(item.get("atEnd") for item in found), f"the space shown to its end is reported: {found}")
        found.clear()
        for index in range(1, 9):
            say(f"Bench note {index}: one more right after.")
            expect(page.locator(".project-convo__feed .project-convo__message")).to_have_count(index + 1)
            page.clock.run_for(1000)
        page.clock.run_for(3000)
        # A request a moved clock started is heard once the page has had a moment of real time.
        page.wait_for_timeout(1000)
        places = [item for item in found if item.get("place")]
        self.assertGreaterEqual(len(places), 1, f"the end the reader keeps is reported again within the 11 s: {found}")
        self.assertLessEqual(len(places), 2, f"eight messages in eight seconds at the end cost a report at most every 10 s, not one each: {found}")

        # Nobody touches the window: after 5 minutes it reads nothing, and says so once.
        found.clear()
        for _ in range(17):
            page.clock.run_for(20_000)
            page.wait_for_timeout(100)
        page.wait_for_timeout(1000)
        self.assertIn(None, [item.get("place", "missing") for item in found], f"a window nobody used for 5 minutes stops reading: {found}")
        self.assertGreaterEqual(len([item for item in found if item.get("place")]), 10, f"until then it kept saying so every 20 s: {found}")
        self.assertIsNone(found[-1]["place"], f"and stays quiet: {found}")
        quiet = len(found)
        page.clock.run_for(60_000)
        page.wait_for_timeout(1000)
        self.assertEqual(len(found), quiet, f"a window nobody uses sends nothing more: {found}")
        # The person is back: the place is reported again.
        page.mouse.move(300, 300)
        page.mouse.move(320, 320)
        page.clock.run_for(1500)
        page.wait_for_timeout(1000)
        self.assertEqual(found[-1].get("place"), {"type": "project", "id": space}, f"the pointer brings the place back: {found}")



if __name__ == "__main__":
    unittest.main()
