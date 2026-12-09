"""Browser tests for the final Inbox (#342, F-026 S1, S9, S11, P4).

"Needs you" is the one queue: a decision the person can accept, a question to them, their blocked task
and a mention, across spaces, as one list with no filters and no "Needs you" pill (#1367): the list on the
left and the open item on the right at 1440, one column on a phone. Done (E), Not now (S, one button with
no menu: back tomorrow morning) and Accept (A) apply at once and offer Undo (Z); Undo of Accept takes the
acceptance back (round 8, #1424). Ada's view is checked at 1440x900 and 390x844 (touch),
light and dark, against the API. Screenshots (inbox-final-*.png) go to FLUX_UI_SCREENSHOTS when set.
"""

from __future__ import annotations

import re
import time
import unittest
import uuid

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, box, press_shortcut, shot, start_forwarder

PASSWORD = "a calm inbox for the garden"
STAMP = int(time.time() * 1000)
PEOPLE = {
    "ada": ("Ada Kowalska", f"ada.i+{STAMP}@example.test"),
    "jonas": ("Jonas Berg", f"jonas.i+{STAMP}@example.test"),
}
DECISION = "Measure soil moisture first; frost warnings later"
REASON = "Overwatering is the problem now; frost only matters in spring."
# What the two messages to Ada say (setUpClass): the title of their Inbox rows, under "Question · Jonas Berg · Community garden sensors" (#1424).
ASKED = "can you check the shed roof?"
MENTIONED = "thanks, the dashboard is live now."
GATE = "is the gate code still 1234?"  # the question test_12 adds for the phone


def mark(page: Page, name: str) -> None:
    """Records an event on the page, so a test waits for it with `seen` rather than a fixed sleep."""
    page.evaluate("(name) => { window.__marks[name] = (window.__marks[name] || 0) + 1; }", name)


def seen(page: Page, name: str, count: int = 1) -> None:
    """Waits until the page has recorded `name` at least `count` times. Routes keep being answered meanwhile."""
    page.wait_for_function("([name, count]) => (window.__marks[name] || 0) >= count", arg=[name, count])


def settled(page: Page) -> None:
    """Waits until no queue read is waiting for its answer, then until the page has painted what it changed."""
    page.wait_for_function("() => window.__needsYouPending === 0")
    page.evaluate("() => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 0)))")


def open_card(card) -> None:
    """Opens a compact Inbox card (#763 LD-1): a click on its free space, beside the face."""
    if "nyc--compact" not in (card.get_attribute("class") or ""):
        return
    box = card.locator(".nyc__card").bounding_box()
    if card.page.evaluate("matchMedia('(hover: none)').matches"):
        card.page.touchscreen.tap(box["x"] + 10, box["y"] + box["height"] / 2)
    else:
        card.page.mouse.click(box["x"] + 10, box["y"] + box["height"] / 2)
    expect(card).to_have_class(re.compile(r"\bis-selected\b"))


class InboxFinal(unittest.TestCase):
    """Tests run in name order; each one leaves the queue as the next expects it."""

    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    ids: dict[str, str] = {}
    workspace_id = ""
    project_id = ""
    task: dict = {}
    blocked: dict = {}
    decision: dict = {}
    contexts: dict[str, BrowserContext] = {}

    @classmethod
    def post(cls, who: str, path: str, body: dict | None = None) -> dict:
        response = cls.contexts[who].request.post(path, data=body or {}, headers={"origin": ORIGIN})
        assert response.status in (200, 201), f"{path}: {response.status} {response.text()}"
        return response.json()

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        assert cls.browser.browser_type.name == UI_BROWSER
        expect.set_options(timeout=15000)
        for key, (name, email) in PEOPLE.items():
            context = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
            response = context.request.post("/api/auth/sign-up/email", data={"email": email, "password": PASSWORD, "name": name}, headers={"origin": ORIGIN})
            assert response.status == 200, response.text()
            cls.ids[key] = context.request.get("/api/v1/me").json()["user"]["id"]
            cls.contexts[key] = context
        cls.workspace_id = cls.post("ada", "/api/v1/workspaces", {"name": "Riverside Makers"})["id"]
        cls.post("ada", f"/api/v1/workspaces/{cls.workspace_id}/members", {"email": PEOPLE["jonas"][1], "role": "member"})
        cls.project_id = cls.post("ada", f"/api/v1/workspaces/{cls.workspace_id}/projects", {"name": "Community garden sensors", "visibility": "workspace"})["id"]
        cls.task = cls.post("ada", f"/api/v1/projects/{cls.project_id}/work", {"title": "Calibrate the probes", "owners": [{"kind": "human", "id": cls.ids["ada"]}]})
        cls.blocked = cls.post("ada", f"/api/v1/projects/{cls.project_id}/work", {
            "title": "Design a weatherproof enclosure", "owners": [{"kind": "human", "id": cls.ids["ada"]}], "status": "blocked", "blocker": "waiting for the probe dimensions"})
        cls.decision = cls.post("jonas", f"/api/v1/projects/{cls.project_id}/decisions", {"title": DECISION, "rationale": REASON, "affects": [cls.task["id"]]})
        for body in ("@Ada Kowalska can you check the shed roof?", "@Ada Kowalska thanks, the dashboard is live now."):
            cls.post("jonas", f"/api/v1/projects/{cls.project_id}/conversations", {"body": body, "clientMessageId": str(uuid.uuid4())})
        for key, context in cls.contexts.items():
            cls.states[key] = context.storage_state()
        # The worker writes the two notifications shortly after the events.
        for _ in range(80):
            if len(cls.queue(None)["items"]) >= 4:
                break
            time.sleep(0.25)

    @classmethod
    def tearDownClass(cls) -> None:
        for context in cls.contexts.values():
            context.close()
        cls.browser.close()
        cls.pw.stop()

    @classmethod
    def queue(cls, _page: Page | None) -> dict:
        response = cls.contexts["ada"].request.get("/api/v1/needs-you")
        assert response.status == 200, response.text()
        return response.json()

    def page(self, *, phone: bool = False, dark: bool = False) -> Page:
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "storage_state": self.states["ada"]}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=DESKTOP, device_scale_factor=1)
        context = self.browser.new_context(service_workers="block", **options)
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def kinds(self) -> list[str]:
        """The kinds that wait, in a steady order: the Inbox is one list newest first (#1367), so the order is not what these tests are about."""
        return sorted(item["kind"] for item in self.queue(None)["items"])

    def newest_first(self) -> bool:
        times = [item["at"] for item in self.queue(None)["items"]]
        return times == sorted(times, reverse=True)

    def wait_for(self, check, what: str, seconds: float = 20):
        end = time.time() + seconds
        while time.time() < end:
            value = check()
            if value:
                return value
            time.sleep(0.25)
        raise AssertionError(f"timed out waiting for {what}")

    def decision_status(self) -> str:
        return self.contexts["ada"].request.get(f"/api/v1/decisions/{self.decision['id']}").json()["status"]

    def card(self, page: Page, title: str):
        """The item's row of the list (or its card in one column): what is counted, selected and gone."""
        return page.locator(".nyc", has_text=title)

    def item(self, page: Page, title: str):
        """Where the item's buttons are: its open column at 1440 (the row is chosen first), the expanded card on a phone."""
        row = self.card(page, title)
        if page.locator(".nyq--two").count() or page.viewport_size["width"] > 1000:
            expect(page.locator(".nyq--two")).to_be_visible()
            if row.get_attribute("aria-current") != "true":
                row.locator(".nyc__open").click()
                expect(row).to_have_attribute("aria-current", "true")
            pane = page.locator(".nyc--open")
            expect(pane).to_contain_text(title)
            return pane
        open_card(row)
        return row

    def watch_queue_reads(self, page: Page) -> None:
        """Counts the queue reads still waiting for an answer, and starts the page's event marks (see `mark`)."""
        page.evaluate(r"""() => {
          window.__marks = {};
          window.__needsYouPending = 0;
          const native = window.fetch;
          window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (!/\/api\/v1\/needs-you(\?|$)/.test(url)) return native(input, init);
            window.__needsYouPending += 1;
            const done = () => { window.__needsYouPending -= 1; };
            return native(input, init).then((response) => { response.clone().text().finally(done); return response; }, (error) => { done(); throw error; });
          };
        }""")

    def hold_reads_after_snooze(self, page: Page) -> dict:
        """Holds the queue reads that follow a snooze, and the Undo that follows (#519).

        The reads are requested after the server stores the snooze, and the page then Undoes it. Their
        answers are the queue from before Undo, so they arrive late, while the Undo is still on its way:
        `release()` delivers them then. Returns {"read": [(route, answer)], "undo": [route], "release": fn}.
        """
        self.watch_queue_reads(page)
        state = {"armed": False, "hold": False}
        held: dict = {"read": [], "undo": []}

        def on_item(route) -> None:
            if route.request.method == "DELETE" and state["hold"] and not held["undo"]:
                held["undo"].append(route)
                mark(page, "undo")
                return
            if route.request.method != "POST":
                route.continue_()
                return
            # The snooze is stored before the page hears of it; reads from now on are the late ones.
            response = route.fetch()
            if not state["armed"]:
                state["armed"] = state["hold"] = True
            route.fulfill(response=response)

        def on_queue(route) -> None:
            if state["hold"]:
                held["read"].append((route, route.fetch()))
                mark(page, "heldRead")
            else:
                route.continue_()

        def release() -> None:
            state["hold"] = False
            for route, answer in held["read"]:
                route.fulfill(response=answer)

        def let_undo_through() -> None:
            # A check that failed first must not leave the Undo held for the tests after it.
            while held["undo"]:
                held["undo"].pop().continue_()

        self.addCleanup(let_undo_through)
        page.route(re.compile(r"/api/v1/needs-you/[^?]+$"), on_item)
        page.route(re.compile(r"/api/v1/needs-you(\?.*)?$"), on_queue)
        return {**held, "release": release}

    def hold_snooze_in_flight(self, page: Page) -> dict:
        """Holds a snooze's answer and Undo's DELETE, and lets the queue reads be answered by the server (#519).

        The server stores the snooze before its answer is released, so the page hears of the snooze only at
        `release_answer()`, when Undo is already in flight. The DELETE waits until `release_delete()`. Every queue
        read is answered by the server as it is (still snoozed, while the DELETE waits); each answer is appended
        to `served`, and the read is marked on the page once the page has it.
        """
        self.watch_queue_reads(page)
        held: dict = {"answer": None, "delete": None, "served": []}

        def on_item(route) -> None:
            if route.request.method == "POST":
                held["answer"] = (route, route.fetch())
                mark(page, "snooze")
            elif route.request.method == "DELETE":
                held["delete"] = route
                mark(page, "undo")
            else:
                route.continue_()

        def on_queue(route) -> None:
            response = route.fetch()
            held["served"].append(response.json())
            route.fulfill(response=response)
            mark(page, "reads")

        def release_answer() -> None:
            if held["answer"] is not None:
                route, answer = held["answer"]
                held["answer"] = None
                route.fulfill(response=answer)

        def release_delete() -> None:
            if held["delete"] is not None:
                route, held["delete"] = held["delete"], None
                route.continue_()

        # A check that fails first must not leave the snooze or the Undo held for the tests after it.
        self.addCleanup(release_answer)
        self.addCleanup(release_delete)
        page.route(re.compile(r"/api/v1/needs-you/[^?]+$"), on_item)
        page.route(re.compile(r"/api/v1/needs-you(\?.*)?$"), on_queue)
        return {"served": held["served"], "release_answer": release_answer, "release_delete": release_delete}

    def watch_card(self, page: Page, title: str):
        """Watches a card from now on: it may come and go, but once it has appeared it must never leave (#519).

        Returns a reader of the watch, {"appeared": bool, "vanished": bool}.
        """
        page.evaluate("""(title) => {
          const shown = () => [...document.querySelectorAll('.nyc')].some((card) => card.textContent.includes(title));
          const watch = { appeared: shown(), vanished: false };
          new MutationObserver(() => {
            if (shown()) watch.appeared = true;
            else if (watch.appeared) watch.vanished = true;
          }).observe(document.body, { childList: true, subtree: true, characterData: true });
          window.__cardWatch = watch;
        }""", title)
        return lambda: page.evaluate("() => window.__cardWatch")

    # ---------------------------------------------------------------- the queue (AC-1, AC-3)

    def test_01_one_queue_in_two_columns_and_the_decision_card(self) -> None:
        self.assertEqual(self.kinds(), sorted(["decision", "question", "blocked", "mention"]))
        self.assertTrue(self.newest_first(), "one list, newest first, whatever the kind")
        page = self.page()
        page.goto("/inbox")
        expect(page.get_by_role("heading", level=1, name="Inbox")).to_be_visible()
        # #1367: no filters and no summary line; the count is the quiet number after the title.
        expect(page.get_by_role("tablist", name="Show")).to_have_count(0)
        expect(page.get_by_role("tab")).to_have_count(0)
        expect(page.get_by_text("need you · all spaces")).to_have_count(0)
        self.assertEqual(page.locator("header.top .top__n").inner_text().split()[0], "4")
        # The list on the left, the open item on the right (README §7), the open one being the first until another is chosen.
        columns = page.locator(".nyq--two")
        expect(columns).to_have_count(1)
        listing = columns.locator(".nyq__col--list")
        pane = columns.locator(".nyq__col--open")
        self.assertLess(box(page, listing)["x"] + box(page, listing)["width"], box(page, pane)["x"] + 1, "the list is left of the open item")
        cards = page.locator(".nyc")
        expect(cards).to_have_count(4)
        expect(cards.nth(0)).to_have_attribute("aria-current", "true")
        self.assertEqual(page.locator(".nyc .ui-btn").count(), 0, "a row of the list has no button")

        # P4: one card for a decision. Its kind, the reason, what it rests on, then the actions, in the open column.
        decision = self.item(page, DECISION)
        expect(decision).to_contain_text("Jonas Berg")
        expect(decision).to_contain_text(re.compile("Decision · Community garden sensors"))
        expect(page.locator(".nyc__chip")).to_have_count(0)
        expect(page.get_by_text("Needs you", exact=True)).to_have_count(0)
        expect(decision.get_by_text(REASON)).to_be_visible()
        expect(decision.get_by_role("button", name=re.compile("^Accept"))).to_be_visible()
        # Not now is one button with no menu (S11).
        expect(decision.get_by_role("button", name="Not now")).to_be_visible()
        expect(decision.get_by_role("button", name="Not now")).not_to_have_attribute("aria-haspopup", re.compile("."))
        # D-4: the key shows on the button, as A does on Accept.
        expect(decision.get_by_role("button", name="Not now").locator("kbd")).to_have_text("S")
        expect(decision.get_by_role("button", name="Discuss")).to_be_visible()
        self.assertEqual(decision.locator(".ui-btn--primary").count(), 1, "one dark primary in the open item")
        # One person accepts (O-009): the card says who still can, not who "already accepted".
        expect(decision.locator(".nyc__waiting")).to_contain_text("Waiting for you")
        # Jonas proposed it, so he is not among those who can accept it (personas-27).
        expect(decision.locator(".nyc__waiting")).not_to_contain_text("Jonas Berg")
        expect(self.card(page, ASKED)).to_contain_text("Question")
        expect(self.card(page, "Design a weatherproof enclosure")).to_contain_text("your task")
        # One shape for every kind (README §7, #1424): a muted line "Kind · who · space", then the title (what the mention or the question says). No bold
        # name before the kind, no time in the row, and the kind is always first.
        eyebrows = [text.strip() for text in cards.locator(".nyc__eyebrow--row").all_inner_texts()]
        self.assertEqual(len(eyebrows), 4, eyebrows)
        self.assertEqual(sorted(text.split(" · ")[0] for text in eyebrows), ["Blocked", "Decision", "Mention", "Question"], eyebrows)
        self.assertIn("Decision · Jonas Berg · Community garden sensors", eyebrows)
        self.assertIn("Question · Jonas Berg · Community garden sensors", eyebrows)
        self.assertIn("Mention · Jonas Berg · Community garden sensors", eyebrows)
        self.assertIn("Blocked · your task · Community garden sensors", eyebrows)
        # The title of a question or a mention is what it says, not "Jonas Berg asked you in Community garden sensors" under a line that says it already.
        expect(self.card(page, ASKED).locator(".nyc__open")).to_have_text(f"@Ada Kowalska {ASKED}")
        expect(self.card(page, MENTIONED).locator(".nyc__open")).to_have_text(f"@Ada Kowalska {MENTIONED}")
        expect(cards.filter(has_text="asked you")).to_have_count(0)
        expect(cards.filter(has_text="mentioned you")).to_have_count(0)
        # Its name says who and where too, since the title no longer does (a screen reader hears what the muted line shows).
        expect(cards.filter(has_text=ASKED).first).to_have_attribute("aria-label", f"Question from Jonas Berg in Community garden sensors: @Ada Kowalska {ASKED}")
        self.assertEqual(cards.locator(".nyc__eyebrow--row b").count(), 0, "no bold name leads a row")
        for text in eyebrows:
            self.assertNotRegex(text, r"\d+ ?(min|h|d)\b|ago|yesterday", f"no time in a row: {text}")
        expect(self.item(page, "Design a weatherproof enclosure")).to_contain_text("Waiting for the probe dimensions")
        expect(self.card(page, MENTIONED)).to_be_visible()
        # The count in the sidebar is the number of things that need you.
        expect(page.get_by_role("navigation", name="Places").get_by_role("link", name="Inbox, 4 new").locator(".side__count")).to_have_text("4")
        self.item(page, DECISION)
        page.mouse.move(1000, 880)
        shot(page, "inbox-final-desktop-1440")

    def test_01b_the_list_stays_while_another_item_opens(self) -> None:
        page = self.page()
        page.goto("/inbox")
        rows = page.locator(".nyc")
        expect(rows).to_have_count(4)
        before = [round(box(page, rows.nth(i))["y"]) for i in range(4)]
        self.item(page, ASKED)
        expect(page.locator(".nyc--open")).to_contain_text(ASKED)
        self.assertEqual([round(box(page, rows.nth(i))["y"]) for i in range(4)], before, "choosing another item moves nothing in the list")
        self.item(page, DECISION)

    def test_02_an_item_opens_in_the_detail_panel(self) -> None:
        page = self.page()
        page.goto("/inbox")
        # A decision is open as its card in the right column; Discuss goes to where it is talked about.
        expect(self.item(page, DECISION).get_by_role("heading", level=2, name=DECISION)).to_be_visible()
        # A blocked task opens as the task; a question opens its message.
        self.item(page, "Design a weatherproof enclosure").get_by_role("button", name="Open", exact=True).click()
        expect(page.locator("#details")).to_contain_text("Design a weatherproof enclosure")
        page.keyboard.press("Escape")
        self.item(page, ASKED).get_by_role("button", name="Reply").click()
        expect(page).to_have_url(re.compile(rf"/projects/{self.project_id}/conversations/"))

    # ---------------------------------------------------------------- Done, Not now and Undo (AC-2)

    def test_03_done_with_undo_by_keyboard(self) -> None:
        page = self.page()
        page.goto("/inbox")
        cards = page.locator(".nyc")
        expect(cards).to_have_count(4)
        # The queue opens on its first item (#763); J moves from there once the list is in place.
        expect(cards.nth(0)).to_have_attribute("aria-current", "true")
        page.keyboard.press("j")
        expect(cards.nth(1)).to_have_attribute("aria-current", "true")
        page.keyboard.press("k")
        expect(cards.nth(0)).to_have_attribute("aria-current", "true")
        mention = self.card(page, MENTIONED)
        for _ in range(4):
            if mention.get_attribute("aria-current") == "true":
                break
            page.keyboard.press("j")
        expect(mention).to_have_attribute("aria-current", "true")
        expect(self.item(page, MENTIONED).get_by_role("button", name="Done").locator("kbd")).to_have_text("E")
        # Every frame from its first: the toast appears where it stands, under the open item, never off centre first (founder check, Hubert 2026-11-18).
        page.evaluate("""() => { window.__toastX = []; const tick = () => { const t = document.querySelector('.ui-toast');
            if (t) { const r = t.getBoundingClientRect(); window.__toastX.push(Math.round(r.left + r.width / 2)); }
            if (window.__toastX.length < 20) requestAnimationFrame(tick); }; requestAnimationFrame(tick); }""")
        page.keyboard.press("e")
        toast = page.get_by_role("status").filter(has_text="Marked done")
        expect(toast).to_be_visible()
        page.wait_for_function("() => window.__toastX.length >= 20")
        frames = page.evaluate("window.__toastX")
        self.assertLessEqual(max(frames) - min(frames), 1, f"the toast keeps one horizontal place from its first frame: {frames}")
        home = page.locator("[data-toast-home]").bounding_box()
        self.assertAlmostEqual(frames[0], home["x"] + home["width"] / 2, delta=1, msg="it stands under the open item")
        # One line there, as every toast (atlas v0.2.2: "Marked done ×" over "Undo Z" in two lines, × beside the words).
        self.assertLess(page.locator(".ui-toast").first.bounding_box()["height"], 56, "the Inbox's toast keeps one line")
        expect(cards).to_have_count(3)
        self.wait_for(lambda: self.kinds() == sorted(["decision", "question", "blocked"]), "Done to be stored")
        page.keyboard.press("z")
        expect(cards).to_have_count(4)
        # An answered toast offers no Undo while it leaves, so the next toast's Undo is the only one (#393 review).
        expect(page.get_by_role("button", name="Undo")).to_have_count(0)
        self.wait_for(lambda: self.kinds() == sorted(["decision", "question", "blocked", "mention"]), "Undo to restore it for good")
        # The Undo button does the same as Z.
        page.keyboard.press("e")
        page.get_by_role("button", name="Undo").click()
        expect(cards).to_have_count(4)
        self.wait_for(lambda: self.kinds() == sorted(["decision", "question", "blocked", "mention"]), "the restored queue")

    def test_03b_keys_are_the_buttons_shown_and_g_i_lands_in_the_list(self) -> None:
        # #1424 persona round: E on a decision said "Marked done" though the decision shows no Done (Accept · Not now · Discuss), and after
        # G I the focus was on the page's body.
        page = self.page()
        page.goto("/")
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        page.keyboard.press("g")
        page.keyboard.press("i")
        expect(page).to_have_url(re.compile(r"/inbox$"))
        first = page.locator(".nyq__list .nyc").first
        expect(first).to_have_attribute("aria-current", "true")
        expect(first.locator(".nyc__open"), "G I puts focus on the open item's row").to_be_focused()
        # The ring goes round the row, not round the title's words (L931; release audit ffcb07c P3).
        ring = first.evaluate("el => [getComputedStyle(el.querySelector('.nyc__card')).outlineStyle, getComputedStyle(el.querySelector('.nyc__open')).outlineStyle]")
        self.assertEqual(ring, ["solid", "none"], "the focused row carries the ring, its title does not")
        # J moves the focus with the selection.
        page.keyboard.press("j")
        second = page.locator(".nyq__list .nyc").nth(1)
        expect(second).to_have_attribute("aria-current", "true")
        expect(second.locator(".nyc__open")).to_be_focused()
        page.keyboard.press("k")
        expect(first.locator(".nyc__open")).to_be_focused()
        # A decision has no Done: E does nothing to it.
        pane = self.item(page, DECISION)
        expect(pane.get_by_role("button", name=re.compile(r"^Done"))).to_have_count(0)
        page.keyboard.press("e")
        page.wait_for_timeout(700)
        expect(page.get_by_role("status").filter(has_text="Marked done")).to_have_count(0)
        expect(self.card(page, DECISION)).to_have_count(1)
        self.assertIn("decision", self.kinds(), "the decision still waits")
        # Enter on the open item's row (where G I puts focus) opens it, as Enter on the page did.
        self.card(page, DECISION).locator(".nyc__open").focus()
        page.keyboard.press("Enter")
        expect(page.locator("#details")).to_contain_text(DECISION)

    def test_03c_tab_moves_the_ring_and_the_open_item_together(self) -> None:
        """personas-37 P2 (3x, both engines): Tab put the ring on the next row while the right column still showed the first item; A then
        accepted the first for everyone, and Enter opened the ringed row, so Enter and A acted on different items. Whatever moves the focus
        (Tab, Shift+Tab, a script), the row with the ring is the open item, and A and Enter act on it (F-026 §4)."""
        page = self.page()
        page.goto("/inbox")
        rows = page.locator(".nyq__list .nyc")
        expect(rows).to_have_count(4)
        pane = page.locator(".nyq__col--open .nyc__title")

        def ringed(index: int) -> None:
            row = rows.nth(index)
            expect(row.locator(".nyc__open"), f"row {index} has the ring").to_be_focused()
            expect(row, f"row {index} is the open item").to_have_attribute("aria-current", "true")
            expect(page.locator(".nyq__list .nyc[aria-current='true']")).to_have_count(1)
            expect(pane, "the right column shows the ringed row").to_have_text(row.locator(".nyc__open").inner_text())

        expect(rows.first.locator(".nyc__open")).to_be_focused()
        page.keyboard.press("Tab")
        ringed(1)
        page.keyboard.press("Tab")
        ringed(2)
        page.keyboard.press("Shift+Tab")
        ringed(1)
        rows.nth(3).locator(".nyc__open").focus()
        ringed(3)
        # The decision is reached with Tab from the row above it: A accepts the decision with the ring, for everyone, and Z takes it back.
        titles = [row.locator(".nyc__open").inner_text() for row in rows.all()]
        at = next(index for index, title in enumerate(titles) if DECISION in title)
        self.assertGreater(at, 0, "the decision is not the first row (newest first), so Tab has to bring the ring to it")
        rows.nth(at - 1).locator(".nyc__open").focus()
        ringed(at - 1)
        page.keyboard.press("Tab")
        ringed(at)
        page.keyboard.press("a")
        expect(page.get_by_role("status").filter(has_text="Accepted")).to_be_visible()
        self.wait_for(lambda: self.decision_status() == "accepted", "A to accept the decision with the ring", seconds=4)
        self.assertEqual(sorted(self.kinds()), sorted(["question", "mention", "blocked"]), "only the ringed decision left the Inbox")
        page.keyboard.press("z")
        self.wait_for(lambda: self.decision_status() == "proposed", "Z to take the acceptance back")
        expect(self.card(page, DECISION)).to_have_count(1)
        # Enter on a ringed row opens that row's item, the same item A acted on.
        page.wait_for_timeout(500)
        rows.nth(at - 1).locator(".nyc__open").focus()
        page.keyboard.press("Tab")
        ringed(at)
        page.keyboard.press("Enter")
        expect(page.locator("#details")).to_contain_text(DECISION)

    def test_04_not_now_is_one_button_until_tomorrow_morning(self) -> None:
        page = self.page()
        page.goto("/inbox")
        decision = self.card(page, DECISION)
        # One button, no menu (S11): it puts the item off until tomorrow morning. The reads that follow are answered only after Undo.
        held = self.hold_reads_after_snooze(page)
        # By keyboard: the button leaves with its item, and focus goes to the next open item, not to the start of the page.
        self.item(page, DECISION).get_by_role("button", name="Not now").focus()
        page.keyboard.press("Enter")
        expect(page.get_by_role("menu")).to_have_count(0)
        expect(page.get_by_role("status").filter(has_text="Back tomorrow morning")).to_be_visible()
        expect(decision).to_have_count(0)
        page.wait_for_function("() => !!document.querySelector('.nyq__col--open')?.contains(document.activeElement)")
        seen(page, "heldRead")
        self.wait_for(lambda: (self.queue(None)["count"], self.queue(None)["later"]) == (3, 1), "the snooze to be stored")
        # The row after it is the open one now.
        expect(page.locator(".nyc--open")).not_to_contain_text(DECISION)
        # Watches the decision card from now on: it may appear, but once it is back it must never leave.
        watch = self.watch_card(page, DECISION)
        page.keyboard.press("z")
        expect(decision).to_have_count(1)
        seen(page, "undo")
        # The late answers land while the Undo is still on its way, then the Undo is let through.
        held["release"]()
        settled(page)
        self.assertEqual(watch(), {"appeared": True, "vanished": False}, "the restored decision never left the Inbox")
        held["undo"].pop().continue_()
        self.wait_for(lambda: self.queue(None)["later"] == 0, "the snooze to be undone")
        expect(decision).to_have_count(1)

        # The restored first card is current again. Move to its neighbour and back before using S;
        # this proves the keyboard handler sees the restored queue, not its previous item list.
        expect(decision).to_have_attribute("aria-current", "true")
        page.keyboard.press("j")
        expect(decision).not_to_have_attribute("aria-current", "true")
        page.keyboard.press("k")
        expect(decision).to_have_attribute("aria-current", "true")
        # S is Not now for the selected card, at once and with no menu; Undo returns it.
        page.keyboard.press("s")
        expect(page.get_by_role("menu")).to_have_count(0)
        expect(page.get_by_role("status").filter(has_text="Back tomorrow morning")).to_be_visible()
        expect(decision).to_have_count(0)
        self.wait_for(lambda: self.queue(None)["later"] == 1, "the second snooze to be stored")
        # It stays out of the queue after a reload, until the time comes.
        page.reload()
        expect(page.locator(".nyc")).to_have_count(3)
        expect(page.get_by_text("1 for later")).to_be_visible()
        self.contexts["ada"].request.delete(f"/api/v1/needs-you/{requests_quote('decision:' + self.decision['id'])}", headers={"origin": ORIGIN})
        self.wait_for(lambda: self.queue(None)["later"] == 0, "the snooze to be undone")
        page.reload()
        expect(page.locator(".nyc")).to_have_count(4)

    def test_04b_undo_before_the_snooze_is_answered_keeps_the_card(self) -> None:
        """Undo while the snooze's answer is still on its way (#519, the window after Undo).

        The page hears of the snooze only after Undo has restored the card. The read that starts then is answered
        by a server that still holds the snooze, because Undo's DELETE waits. The card, and the keyboard selection
        on it, must stay as they are until Undo has reached the server.
        """
        page = self.page()
        page.goto("/inbox")
        decision = self.card(page, DECISION)
        expect(decision).to_have_count(1)
        gate = self.hold_snooze_in_flight(page)
        self.item(page, DECISION).get_by_role("button", name="Not now").click()
        expect(decision).to_have_count(0)
        seen(page, "snooze")
        page.keyboard.press("z")
        expect(decision).to_have_attribute("aria-current", "true")
        watch = self.watch_card(page, DECISION)
        reads = len(gate["served"])
        gate["release_answer"]()
        seen(page, "reads", reads + 1)
        settled(page)
        self.assertNotIn(f"decision:{self.decision['id']}", [item["key"] for item in gate["served"][-1]["items"]], "the server still holds the snooze while Undo waits")
        self.assertEqual(watch(), {"appeared": True, "vanished": False}, "the restored decision never left the Inbox after the read that started after Undo")
        expect(decision).to_have_attribute("aria-current", "true")
        # Selection while Undo waits: down to the neighbour and back lands on the restored decision.
        page.keyboard.press("j")
        expect(decision).not_to_have_attribute("aria-current", "true")
        page.keyboard.press("k")
        expect(decision).to_have_attribute("aria-current", "true")
        expect(page.locator('.nyc[aria-current="true"]')).to_have_count(1)
        # Undo reaches the server; the read after it finds the decision back, and it stays current.
        reads = len(gate["served"])
        with page.expect_response(lambda response: response.request.method == "DELETE" and "/api/v1/needs-you/" in response.url) as undone:
            gate["release_delete"]()
        self.assertTrue(undone.value.ok, "the server must acknowledge Undo")
        seen(page, "reads", reads + 1)
        settled(page)
        self.assertEqual(watch(), {"appeared": True, "vanished": False}, "the restored decision never left the Inbox after Undo")
        expect(decision).to_have_count(1)
        expect(decision).to_have_attribute("aria-current", "true")
        self.assertEqual(self.queue(None)["later"], 0, "the snooze is undone on the server")

    def test_04c_unrelated_updates_arrive_while_a_write_is_unanswered(self) -> None:
        """A pending Not now protects only its item, even when the write eventually fails (#541)."""
        page = self.page()
        page.goto("/inbox")
        original = self.card(page, DECISION)
        expect(original).to_have_count(1)
        self.watch_queue_reads(page)
        held = {"write": None, "new": None}

        def on_item(route):
            if route.request.method == "POST":
                held["write"] = route
                mark(page, "writeHeld")
            else:
                route.continue_()

        def on_queue(route):
            answer = route.fetch()
            payload = answer.json()
            route.fulfill(response=answer)
            if held["new"] and any(item["key"] == f"decision:{held['new']['id']}" for item in payload["items"]):
                self.assertTrue(answer.ok)
                mark(page, "newRead")

        def release():
            if held["write"]:
                route, held["write"] = held["write"], None
                route.fulfill(status=503, json={"message": "Controlled unavailable write"})

        self.addCleanup(release)
        page.route(re.compile(r"/api/v1/needs-you/[^?]+$"), on_item)
        page.route(re.compile(r"/api/v1/needs-you(\?.*)?$"), on_queue)
        self.item(page, DECISION).get_by_role("button", name="Not now").click()
        seen(page, "writeHeld")
        expect(original).to_have_count(0)
        held["new"] = self.post("jonas", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Protect the greenhouse controller", "rationale": "Keep it dry."})
        key = requests_quote(f"decision:{held['new']['id']}")
        self.addCleanup(lambda: self.post("ada", f"/api/v1/needs-you/{key}", {"action": "done"}))
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")
        seen(page, "newRead")
        settled(page)
        self.assertIsNotNone(held["write"], "the write remains unanswered during the successful read")
        expect(original).to_have_count(0)
        expect(self.card(page, "Protect the greenhouse controller")).to_have_count(1)
        release()
        expect(original).to_have_count(1)
        expect(self.card(page, "Protect the greenhouse controller")).to_have_count(1)
        expect(page.get_by_role("status").filter(has_text="Controlled unavailable write")).to_be_visible()

    def test_04d_an_older_failure_cannot_reverse_a_newer_choice(self) -> None:
        page = self.page()
        page.goto("/inbox")
        original = self.card(page, DECISION)
        expect(original).to_have_count(1)
        self.watch_queue_reads(page)
        held = []

        def on_item(route):
            if route.request.method == "POST":
                held.append(route)
                mark(page, "writeHeld")
            else:
                route.continue_()

        def release():
            while held:
                held.pop().abort()

        self.addCleanup(release)
        page.route(re.compile(r"/api/v1/needs-you/[^?]+$"), on_item)
        self.item(page, DECISION).get_by_role("button", name="Not now").click()
        seen(page, "writeHeld")
        page.keyboard.press("z")
        expect(original).to_have_attribute("aria-current", "true")
        # A decision has Not now (S), never Done (#1424): the newer choice is a second Not now.
        page.keyboard.press("s")
        seen(page, "writeHeld", 2)
        expect(original).to_have_count(0)
        older = held.pop(0)
        with page.expect_response(lambda response: response.status == 503 and response.request.method == "POST"):
            older.fulfill(status=503, json={"message": "Earlier snooze failed"})
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")
        settled(page)
        expect(original).to_have_count(0)
        expect(page.get_by_role("status").filter(has_text="Back tomorrow morning")).to_be_visible()
        with page.expect_response(lambda response: response.ok and response.request.method == "POST" and "/api/v1/needs-you/" in response.url):
            held.pop().continue_()
        self.assertNotIn(f"decision:{self.decision['id']}", [item["key"] for item in self.queue(None)["items"]])
        page.keyboard.press("z")
        expect(original).to_have_count(1)
        self.wait_for(lambda: any(item["key"] == f"decision:{self.decision['id']}" for item in self.queue(None)["items"]), "the latest Not now to be undone")

    # ---------------------------------------------------------------- Accept with Undo (round 8, #1424)

    def test_06_accept_works_at_once_and_undo_takes_it_back(self) -> None:
        """Accept works at once with a 10 s Undo (founder decision, round 8, #1424): accepted for everyone the moment it is pressed, and Undo
        takes the acceptance back for everyone, so the decision is a proposal again in the Inbox."""
        page = self.page()
        page.goto("/inbox")
        decision = self.card(page, DECISION)
        count = page.get_by_role("navigation", name="Places").locator("a[href='/inbox'] .side__count").first
        waiting = len(self.queue(None)["items"])
        expect(count).to_have_text(str(waiting))
        self.item(page, DECISION).get_by_role("button", name=re.compile("^Accept")).click()
        toast = page.get_by_role("status").filter(has_text="Accepted")
        expect(toast).to_be_visible()
        expect(decision).to_have_count(0)
        expect(count).to_have_text(str(waiting - 1), timeout=2000)
        # Accepted at once, while Undo is still offered: nothing waits for the toast to leave.
        self.wait_for(lambda: self.decision_status() == "accepted", "the accept to be sent at once", seconds=4)
        expect(toast).to_be_visible()
        page.keyboard.press("z")
        expect(decision).to_have_count(1)
        expect(count).to_have_text(str(waiting), timeout=3000)
        self.wait_for(lambda: self.decision_status() == "proposed", "Undo to take the acceptance back")
        self.assertIsNone(self.contexts["ada"].request.get(f"/api/v1/decisions/{self.decision['id']}").json()["decidedBy"])

        # A on the decision that came back accepts it again, at once.
        page.keyboard.press("a")
        expect(decision).to_have_count(0)
        self.wait_for(lambda: self.decision_status() == "accepted", "the accept to be sent")
        accepted = self.contexts["ada"].request.get(f"/api/v1/decisions/{self.decision['id']}").json()
        self.assertEqual(accepted["decidedBy"]["id"], self.ids["ada"])
        self.assertNotIn("decision", self.kinds())

    def test_07_leaving_keeps_the_acceptance(self) -> None:
        proposed = self.post("jonas", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Label every bed with a QR code", "rationale": "Volunteers scan, not guess."})
        self.wait_for(lambda: "decision" in self.kinds(), "the new decision")
        page = self.page()
        page.goto("/inbox")
        self.item(page, "Label every bed").get_by_role("button", name=re.compile("^Accept")).click()
        self.wait_for(lambda: self.contexts["ada"].request.get(f"/api/v1/decisions/{proposed['id']}").json()["status"] == "accepted", "the accept sent at once")
        # The Undo toast stays behind with the Inbox (#1424): Z on Home undoes nothing.
        page.get_by_role("navigation", name="Places").get_by_role("link", name="Home").click()
        expect(page.locator(".ui-toast").filter(has_text="Accepted")).to_have_count(0)
        press_shortcut(page, "z")
        page.wait_for_timeout(1000)
        expect(page.locator(".ui-toast")).to_have_count(0)
        self.assertEqual(self.contexts["ada"].request.get(f"/api/v1/decisions/{proposed['id']}").json()["status"], "accepted")

    def test_07a_another_persons_item_shows_during_an_accept_window(self) -> None:
        """While an acceptance's Undo is offered, a new item from someone else shows at once (#519)."""
        proposed = self.post("jonas", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Sow the clover by the gate", "rationale": "It fixes nitrogen."})
        page = self.page()
        page.goto("/inbox")
        card = self.card(page, "Sow the clover")
        expect(card).to_have_count(1)
        self.item(page, "Sow the clover").get_by_role("button", name=re.compile("^Accept")).click()
        toast = page.get_by_role("status").filter(has_text="Accepted")
        expect(toast).to_be_visible()
        self.post("jonas", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Mulch the paths before the frost", "rationale": "Less mud in March."})
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")
        expect(self.card(page, "Mulch the paths")).to_have_count(1)
        expect(card).to_have_count(0)
        self.wait_for(lambda: self.contexts["ada"].request.get(f"/api/v1/decisions/{proposed['id']}").json()["status"] == "accepted", "the accept to be sent")

    def test_07b_accept_success_never_reveals_the_cached_proposal(self) -> None:
        self.accept_success_preserves_hidden_proposal(home=False)

    def test_07c_accept_success_never_reveals_the_home_cached_proposal(self) -> None:
        self.accept_success_preserves_hidden_proposal(home=True)

    def accept_success_preserves_hidden_proposal(self, *, home: bool) -> None:
        """A read made while the accept is on its way still has the proposal; it stays hidden, and success hides it before a fresh read (#541)."""
        proposed = self.post("jonas", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Cover the rain gauge", "rationale": "Keep leaves out."})
        page = self.page()
        page.goto("/inbox")
        card = self.card(page, "Cover the rain gauge")
        expect(card).to_have_count(1)
        self.watch_queue_reads(page)
        accepted = []

        def on_accept(route):
            accepted.append(route)
            mark(page, "acceptHeld")

        page.route(re.compile(r"/api/v1/decisions/[^/]+/accept$"), on_accept)
        self.addCleanup(lambda: [route.abort() for route in accepted])
        self.item(page, "Cover the rain gauge").get_by_role("button", name=re.compile("^Accept")).click()
        seen(page, "acceptHeld")
        if home:
            page.get_by_role("navigation", name="Places").get_by_role("link", name="Home").click()
        held = []
        state = {"hold": False, "landed": False}

        def on_queue(route):
            answer = route.fetch()
            if state["hold"]:
                held.append((route, answer))
                mark(page, "heldRead")
            else:
                # Before the accept lands a read still has the proposal; a read after it (the stream's event, once the held reads go) has not.
                if not state["landed"]:
                    self.assertIn(f"decision:{proposed['id']}", [item["key"] for item in answer.json()["items"]])
                route.fulfill(response=answer)
                mark(page, "cachedRead")

        def release():
            state["hold"] = False
            while held:
                route, answer = held.pop()
                route.fulfill(response=answer)

        self.addCleanup(release)
        page.route(re.compile(r"/api/v1/needs-you(\?.*)?$"), on_queue)
        page.evaluate("() => window.dispatchEvent(new Event('focus'))")
        seen(page, "cachedRead")
        page.wait_for_function("() => window.__needsYouPending === 0")
        expect(card).to_have_count(0)
        page.evaluate("""() => {
          window.__reappeared = false;
          new MutationObserver(() => {
            if ([...document.querySelectorAll('.nyc')].some(card => card.textContent.includes('Cover the rain gauge'))) window.__reappeared = true;
          }).observe(document.body, { childList: true, subtree: true, characterData: true });
        }""")
        state["hold"] = True
        accepted.pop().continue_()
        seen(page, "heldRead")
        self.wait_for(lambda: self.contexts["ada"].request.get(f"/api/v1/decisions/{proposed['id']}").json()["status"] == "accepted", "the accept to land")
        state["landed"] = True
        expect(card).to_have_count(0)
        self.assertFalse(page.evaluate("() => window.__reappeared"), "the cached proposal never reappears after success")
        release()
        page.wait_for_timeout(300)
        expect(card).to_have_count(0)
        self.assertFalse(page.evaluate("() => window.__reappeared"))

    # ---------------------------------------------------------------- blocked tasks and mentions

    def test_08_unblock_with_undo(self) -> None:
        page = self.page()
        page.goto("/inbox")
        card = self.card(page, "Design a weatherproof enclosure")
        self.item(page, "Design a weatherproof enclosure").get_by_role("button", name="Unblock").click()
        # One toast for Unblock in the Inbox and in the task panel (personas-30 P3): "#N moved to Doing".
        expect(page.get_by_role("status").filter(has_text=re.compile(r"^#\d+ moved to Doing"))).to_be_visible()
        expect(card).to_have_count(0)
        work = lambda: self.contexts["ada"].request.get(f"/api/v1/work/{self.blocked['id']}").json()  # noqa: E731
        self.wait_for(lambda: work()["status"] == "in_progress", "the task to be unblocked")
        page.keyboard.press("z")
        expect(self.card(page, "Design a weatherproof enclosure")).to_have_count(1)
        self.wait_for(lambda: work()["status"] == "blocked", "Undo to block it again")
        self.assertEqual(work()["blocker"], "waiting for the probe dimensions")

    def test_08b_done_finishes_a_blocked_task_and_undo_puts_it_back(self) -> None:
        """Done on your blocked task in the Inbox finishes it; Undo puts it back to Blocked with what it waited for (round 8, #1424)."""
        page = self.page()
        page.goto("/inbox")
        card = self.card(page, "Design a weatherproof enclosure")
        work = lambda: self.contexts["ada"].request.get(f"/api/v1/work/{self.blocked['id']}").json()  # noqa: E731
        self.item(page, "Design a weatherproof enclosure").get_by_role("button", name="Done").click()
        # Said as every state change is: "#N moved to Done".
        expect(page.get_by_role("status").filter(has_text=re.compile(r"^#\d+ moved to Done"))).to_be_visible()
        expect(card).to_have_count(0)
        self.wait_for(lambda: work()["status"] == "done", "the task to be finished")
        self.assertNotIn("blocked", self.kinds())
        page.keyboard.press("z")
        expect(self.card(page, "Design a weatherproof enclosure")).to_have_count(1)
        self.wait_for(lambda: work()["status"] == "blocked", "Undo to put it back to Blocked")
        self.assertEqual(work()["blocker"], "waiting for the probe dimensions")
        self.wait_for(lambda: "blocked" in self.kinds(), "the Blocked item to be back")
        # E on it does the same, and the item's new version is used (not refused as stale).
        item = self.card(page, "Design a weatherproof enclosure")
        for _ in range(5):
            if item.get_attribute("aria-current") == "true":
                break
            page.keyboard.press("j")
        expect(item).to_have_attribute("aria-current", "true")
        page.keyboard.press("e")
        expect(item).to_have_count(0)
        self.wait_for(lambda: work()["status"] == "done", "E to finish the task")
        page.keyboard.press("z")
        self.wait_for(lambda: work()["status"] == "blocked", "Undo to put it back again")

    def test_09_done_on_a_question_reads_it_and_nothing_is_lost(self) -> None:
        page = self.page()
        page.goto("/inbox")
        question = self.card(page, ASKED)
        # The open item shows Not now and Done with their keys at all times, not only under the pointer: S and E work (release audit ffcb07c P3).
        pane = self.item(page, ASKED)
        page.mouse.move(2, 2)
        for name, key in (("Not now", "S"), ("Done", "E")):
            button = pane.get_by_role("button", name=re.compile(rf"^{name}"))
            expect(button.locator("kbd")).to_have_text(key)
            self.assertEqual(button.evaluate("el => getComputedStyle(el.closest('.nyc__quiet')).opacity"), "1", f"{name} shows without a hover")
        self.item(page, ASKED).get_by_role("button", name="Done").click()
        expect(question).to_have_count(0)
        def asked():
            inbox = self.contexts["ada"].request.get("/api/v1/inbox?limit=100").json()["items"]
            return [item for item in inbox if "asked you" in item["title"]]
        self.assertEqual(len(asked()), 1, "the notification is still there")
        self.wait_for(lambda: asked()[0]["readAt"], "Done to read the notification")
        page.keyboard.press("z")
        expect(self.card(page, ASKED)).to_have_count(1)

    def test_10_the_inbox_is_the_only_list_of_waiting_decisions(self) -> None:
        proposed = self.post("jonas", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Keep the old rule for the shed", "rationale": "It works."})
        self.wait_for(lambda: "decision" in self.kinds(), "a decision to wait")
        page = self.page()
        page.goto("/inbox")
        expect(page.locator(".nyc", has_text="Keep the old rule")).to_be_visible()
        # A decision's own link still opens the decision, with its history in its details.
        page.goto(f"/projects/{self.project_id}?open=decision:{proposed['id']}")
        expect(page.locator("#details")).to_contain_text("Keep the old rule for the shed")
        # The Tasks tab has no Decisions view or archive, and no pointer here either (#865).
        page.goto(f"/projects/{self.project_id}/tasks")
        expect(page.get_by_role("button", name="Decisions & results")).to_have_count(0)
        expect(page.get_by_role("link", name=re.compile("decisions? needs? you in the Inbox"))).to_have_count(0)

    def test_11_all_clear(self) -> None:
        for item in self.queue(None)["items"]:
            response = self.contexts["ada"].request.post(f"/api/v1/needs-you/{requests_quote(item['key'])}", data={"action": "done"}, headers={"origin": ORIGIN})
            self.assertEqual(response.status, 200, response.text())
        page = self.page()
        page.goto("/inbox")
        expect(page.get_by_role("heading", name="Nothing needs you right now")).to_be_visible()
        expect(page.get_by_text("When someone asks you something, it shows up here.")).to_be_visible()
        expect(page.get_by_text(re.compile(r"^\d+ done today$"))).to_be_visible()
        # #437 / E06: an empty Inbox is Kreska, one sentence and the settings link.
        expect(page.get_by_role("tab")).to_have_count(0)
        expect(page.locator("header.top .top__n")).to_have_count(0)
        expect(page.get_by_role("link", name="Notification settings").last).to_be_visible()
        expect(page.get_by_role("navigation", name="Places").get_by_role("link", name="Inbox", exact=True).locator(".side__count")).to_have_count(0)
        shot(page, "inbox-final-desktop-1440-clear")
        self.assertEqual(self.queue(None)["count"], 0)

    def test_11b_empty_inbox_with_a_snoozed_item_keeps_the_later_count(self) -> None:
        """#437: an empty Inbox still says "N for later", the way back to snoozed items."""
        snoozed = self.post("jonas", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Paint the shed green", "rationale": "It hides in the garden."})
        self.wait_for(lambda: self.queue(None)["count"] == 1, "the new decision")
        page = self.page()
        page.goto("/inbox")
        self.item(page, "Paint the shed green").get_by_role("button", name="Not now").click()
        expect(page.get_by_role("status").filter(has_text="Back tomorrow morning")).to_be_visible()
        self.wait_for(lambda: self.queue(None)["later"] == 1, "the snooze to be stored")
        page.reload()
        expect(page.get_by_role("heading", name="Nothing needs you right now")).to_be_visible()
        expect(page.get_by_text("1 for later")).to_be_visible()
        self.contexts["ada"].request.delete(f"/api/v1/needs-you/{requests_quote('decision:' + snoozed['id'])}", headers={"origin": ORIGIN})
        self.wait_for(lambda: self.queue(None)["later"] == 0, "the snooze to be undone")
        page.reload()
        expect(self.card(page, "Paint the shed green")).to_have_count(1)
        self.contexts["ada"].request.post(f"/api/v1/needs-you/{requests_quote('decision:' + snoozed['id'])}", data={"action": "done"}, headers={"origin": ORIGIN})

    # ---------------------------------------------------------------- phone and dark

    def test_12_phone_inbox_cards_and_swipe_tray(self) -> None:
        proposed = self.post("jonas", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Mulch the north beds", "rationale": "Keeps the soil damp."})
        self.post("jonas", f"/api/v1/projects/{self.project_id}/conversations", {"body": "@Ada Kowalska is the gate code still 1234?", "clientMessageId": str(uuid.uuid4())})
        self.wait_for(lambda: {"decision", "question"} <= set(self.kinds()), "new things that need her")
        page = self.page(phone=True)
        page.goto("/inbox")
        cards = page.locator(".nyc")
        expect(cards).to_have_count(2)
        self.assertLessEqual(page.evaluate("document.scrollingElement.scrollWidth"), PHONE["width"], "no sideways scroll")
        # The Inbox is one list newest first (#1367): the decision is chosen first, and its card carries Accept, Not now and Discuss.
        decision = self.item(page, "Mulch the north beds")
        for name in (re.compile("^Accept"), "Not now"):
            self.assertGreaterEqual(box(page, decision.get_by_role("button", name=name))["height"], 44)
        expect(decision.get_by_role("button", name="Discuss")).to_be_visible()
        # It offers what the computer offers (personas-26 P2 #4): no Done behind a swipe, which would clear a decision still waiting,
        # and Not now once, among its buttons.
        row = self.card(page, "Mulch the north beds")
        expect(row.get_by_role("button", name="Done")).to_have_count(0)
        expect(row.locator("[aria-keyshortcuts='E']")).to_have_count(0)
        expect(row.get_by_role("button", name="Not now")).to_have_count(1)
        # A row says "Kind · who · space" on the phone as on the computer (personas-26: the phone dropped the space).
        expect(self.card(page, GATE).locator(".nyc__eyebrow--row")).to_have_text("Question · Jonas Berg · Community garden sensors")
        # The title opens the item in the detail sheet, so it is a touch target too.
        self.assertGreaterEqual(box(page, decision.locator(".nyc__open"))["height"], 44)
        # #437: the tab labels meet the 12.5px phone meta minimum and the unread dot clears the Inbox icon.
        self.assertGreaterEqual(page.evaluate("Math.min(...[...document.querySelectorAll('.ui-bottomnav__label')].map((e) => parseFloat(getComputedStyle(e).fontSize)))"), 12.5)
        clear = page.evaluate("""() => { const dot = document.querySelector('.ui-bottomnav__dot'); const icon = dot.parentElement.querySelector('svg');
          const d = dot.getBoundingClientRect(), i = icon.getBoundingClientRect(); return d.left >= i.right - 1 || d.bottom <= i.top + 1; }""")
        self.assertTrue(clear, "the unread dot does not cover the icon")
        shot(page, "inbox-final-phone-390")
        # A swipe left reveals Not now and Done; Done applies at once and offers Undo.
        question = self.card(page, GATE)
        question.locator(".nyc__scroll").evaluate("element => element.scrollTo({ left: element.scrollWidth, behavior: 'instant' })")
        tray = question.locator(".nyc__tray")
        self.assertGreaterEqual(box(page, tray.get_by_role("button", name="Done"))["height"], 44)
        shot(page, "inbox-final-phone-390-swipe")
        tray.get_by_role("button", name="Done").tap()
        expect(page.get_by_role("status").filter(has_text="Marked done")).to_be_visible()
        expect(question).to_have_count(0)
        # The card that took its place is the expanded one while it is gone (README §4).
        expect(self.card(page, "Mulch the north beds")).to_have_attribute("aria-current", "true")
        page.get_by_role("button", name="Undo").tap()
        expect(self.card(page, GATE)).to_have_count(1)
        # What came back is the open item, on the phone its expanded card (README §4; sweep 34 C6: the neighbour stayed expanded), and it has
        # the focus (personas-35: focus stayed on the neighbour's title).
        expect(self.card(page, GATE)).to_have_attribute("aria-current", "true")
        expect(self.card(page, "Mulch the north beds")).not_to_have_attribute("aria-current", "true")
        expect(self.card(page, GATE).locator(".nyc__open")).to_be_focused()
        # Not now in the tray is one button with no menu: it puts the item off until tomorrow morning (S11).
        question = self.card(page, GATE)
        question.locator(".nyc__scroll").evaluate("element => element.scrollTo({ left: element.scrollWidth, behavior: 'instant' })")
        self.assertGreaterEqual(box(page, question.locator(".nyc__tray").get_by_role("button", name="Not now"))["height"], 44)
        question.locator(".nyc__tray").get_by_role("button", name="Not now").tap()
        expect(page.get_by_role("menu")).to_have_count(0)
        expect(page.get_by_role("status").filter(has_text="Back tomorrow morning")).to_be_visible()
        expect(question).to_have_count(0)
        page.get_by_role("button", name="Undo").tap()
        expect(self.card(page, GATE)).to_have_count(1)
        expect(self.card(page, GATE).locator(".nyc__open")).to_be_focused()
        # Accept in the decision's sheet, then Undo: focus goes back to Accept, drawn again, never to the page (personas-33/34, F-026 §4).
        self.card(page, "Mulch the north beds").locator(".nyc__open").tap()
        sheet = page.locator("#details")
        expect(sheet.get_by_role("button", name="Accept", exact=True)).to_be_visible()
        sheet.get_by_role("button", name="Accept", exact=True).tap()
        expect(page.get_by_role("status").filter(has_text="Accepted")).to_be_visible()
        page.get_by_role("button", name="Undo").tap()
        expect(sheet.get_by_role("button", name="Accept", exact=True)).to_be_focused()
        page.go_back()
        expect(page).to_have_url(re.compile(r"/inbox$"))
        # Back in the Inbox, the open item has the focus, not the page (personas-33/34/35).
        expect(page.locator(".nyq__list .nyc[aria-current='true'] .nyc__open")).to_be_focused()
        # One column on a phone, and no filters.
        expect(page.locator(".nyq--two")).to_have_count(0)
        expect(page.get_by_role("tablist", name="Show")).to_have_count(0)
        expect(page.locator(".nyc__chip")).to_have_count(0)
        self.assertEqual(proposed["status"], "proposed")

    def test_12b_phone_tray_done_or_not_now_on_the_last_card_focuses_the_card_that_expands(self) -> None:
        """personas-36 P3-N1 (40 sweep cells): a tap on the last card's words expands it and leaves the focus on the page's content; Done or
        Not now in its tray then expanded the card above and left the focus there. The card that expands has it, on its title (F-026 §4)."""
        stamp = uuid.uuid4().hex[:6]
        lines = [f"@Ada Kowalska the hose by the shed leaks {stamp}", f"@Ada Kowalska the rain gauge is full {stamp}"]
        for body in lines:
            self.post("jonas", f"/api/v1/projects/{self.project_id}/conversations", {"body": body, "clientMessageId": str(uuid.uuid4())})
            time.sleep(0.05)
        self.wait_for(lambda: sum(stamp in str(item) for item in self.queue(None)["items"]) >= 2, "both mentions")
        page = self.page(phone=True)
        page.goto("/inbox")
        for action in ("Done", "Not now"):
            with self.subTest(action=action):
                cards = page.locator(".nyq__list .nyc")
                expect(cards.filter(has_text=stamp)).to_have_count(2)
                # The lower of the two, so a card that is not the open one first.
                key = cards.filter(has_text=stamp).last.get_attribute("data-key")
                last = page.locator(f'.nyq__list .nyc[data-key="{key}"]')
                # A tap on its words, not on its title, as a person reading it does.
                last.locator(".nyc__eyebrow:visible").first.tap()
                page.wait_for_timeout(300)
                expect(last).to_have_attribute("aria-current", "true")
                last.locator(".nyc__scroll").evaluate("element => element.scrollTo({ left: element.scrollWidth, behavior: 'instant' })")
                # As the sweep presses it: a click that moves no focus (a tap on a button keeps focus where it was in WebKit).
                last.locator(".nyc__tray").get_by_role("button", name=action, exact=True).evaluate("button => button.click()")
                expect(page.get_by_role("status").filter(has_text=re.compile("Marked done|Back tomorrow morning"))).to_be_visible()
                expect(last).to_have_count(0)
                # The card that expands in its place (the one below it, or above it when it was the last) has the focus on its title.
                expect(page.locator(".nyq__list .nyc[aria-current='true'] .nyc__open")).to_be_focused()
                page.get_by_role("button", name="Undo").tap()
                expect(cards.filter(has_text=stamp)).to_have_count(2)
                page.wait_for_timeout(600)
        for item in self.queue(None)["items"]:
            if stamp in str(item):
                self.contexts["ada"].request.post(f"/api/v1/needs-you/{requests_quote(item['key'])}", data={"action": "done"}, headers={"origin": ORIGIN})

    def test_13_dark_inbox(self) -> None:
        page = self.page(dark=True)
        page.goto("/inbox")
        expect(page.locator(".nyc").first).to_be_visible()
        page.mouse.move(1000, 880)
        shot(page, "inbox-final-desktop-1440-dark")
        phone = self.page(phone=True, dark=True)
        phone.goto("/inbox")
        expect(phone.locator(".nyc").first).to_be_visible()
        shot(phone, "inbox-final-phone-390-dark")

    def test_14_undo_toast_cannot_cross_accounts(self) -> None:
        """A's live Undo must not run under B's cookie after a same-tab sign-out/sign-in."""
        title = f"Session-bound rule {uuid.uuid4().hex[:8]}"
        # #763 FT-8: a proposal does not ask its own author when someone else can accept it. A third member proposes,
        # so the same decision waits in both Ada's and Jonas's queues.
        proposer = self.browser.new_context(base_url=ORIGIN, service_workers="block")
        self.contexts["maja"] = proposer
        response = proposer.request.post("/api/auth/sign-up/email", headers={"origin": ORIGIN}, data={
            "email": f"maja.i+{STAMP}@example.test", "password": PASSWORD, "name": "Maja Nowak"})
        assert response.status == 200, response.text()
        self.post("ada", f"/api/v1/workspaces/{self.workspace_id}/members", {"email": f"maja.i+{STAMP}@example.test", "role": "member"})
        decision = self.post("maja", f"/api/v1/projects/{self.project_id}/decisions", {
            "title": title, "rationale": "Keep each account's queue choice private.", "affects": [self.task["id"]],
        })

        def has_decision(who: str) -> bool:
            response = self.contexts[who].request.get("/api/v1/needs-you")
            assert response.status == 200, response.text()
            return any(item.get("decision") and item["decision"].get("id") == decision["id"] for item in response.json()["items"])

        self.wait_for(lambda: has_decision("ada") and has_decision("jonas"), "the shared decision in both accounts")
        page = self.page()
        page.goto("/inbox")
        card = self.card(page, title)
        self.item(page, title)
        expect(card).to_have_attribute("aria-current", "true")
        # A decision has Not now (S), never Done (#1424).
        page.keyboard.press("s")
        expect(page.get_by_role("status").filter(has_text="Back tomorrow morning")).to_be_visible()
        self.wait_for(lambda: not has_decision("ada"), "Ada's decision choice to be stored")
        self.assertTrue(has_decision("jonas"), "Ada’s decision must remain in Jonas’s queue")

        # Use the same tab and browser context: the toast provider stays mounted across these routes.
        page.goto("/sign-out")
        page.get_by_role("button", name="Sign out", exact=True).click()
        expect(page.get_by_role("heading", name="Sign in")).to_be_visible()
        page.get_by_label("Email").fill(PEOPLE["jonas"][1])
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Sign in", exact=True).click()
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        self.assertEqual(page.request.get("/api/v1/me").json()["user"]["id"], self.ids["jonas"], "the same tab now carries Jonas's session")
        page.get_by_role("link", name=re.compile("^Open Inbox")).click()
        card = self.card(page, title)
        self.item(page, title)
        expect(card).to_have_attribute("aria-current", "true")

        def current_tab_has_decision() -> bool:
            response = page.request.get("/api/v1/needs-you")
            assert response.status == 200, response.text()
            return any(item.get("decision") and item["decision"].get("id") == decision["id"] for item in response.json()["items"])

        # B makes and dismisses their own Done toast. If A's callback survived, Z now picks it
        # and sends its DELETE with B's cookie, incorrectly putting B's decision back in the queue.
        page.keyboard.press("s")
        expect(page.get_by_role("status").filter(has_text="Back tomorrow morning")).to_be_visible()
        self.wait_for(lambda: not current_tab_has_decision(), "Jonas's decision choice to be stored")
        own_toast = page.locator(".ui-toast").filter(has_text="Back tomorrow morning").last
        own_toast.get_by_role("button", name="Dismiss notification").click()
        expect(page.locator(".ui-toast")).to_have_count(0)
        page.keyboard.press("z")
        # Allow a wrongly retained callback enough time to make its request, then verify the same
        # signed-in tab still sees the decision resolved for B.
        for _ in range(6):
            time.sleep(0.25)
            self.assertFalse(current_tab_has_decision(), "A stale Undo callback must not restore the decision for Jonas")


def requests_quote(key: str) -> str:
    import urllib.parse
    return urllib.parse.quote(key, safe="")


if __name__ == "__main__":
    unittest.main()
