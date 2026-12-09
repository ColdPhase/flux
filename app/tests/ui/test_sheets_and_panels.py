"""Sheets and panels open once, stay open and close once (#1660, #1651, #1641, #1642).

- #1660: opening task after task on the board gives the panel one address, not one entry each. One × (or Esc) closes it, and the browser's
  Back then leaves Tasks without opening any of them again; the panel's own "‹ back" still steps back; a task opened by its link closes and
  stays in the space; the focus goes back to the card that opened the last one.
- #1651: a thread closed while the conversation under it is still loading (a slow phone) and opened again at once stays open: its replies and
  its composer are there a second later, and again on the next try.
- #1641: tapping a notification in the Inbox on the phone goes where it leads without showing that card's actions (Reply, Not now, Done) on
  the way, in any frame after the tap.
- #1642: the Pinned list opens only when asked: however it was closed, coming back to the Conversation (from Tasks and Wiki, from a task or a
  thread, with Back and Forward, from another space, after a reload) shows it without the list, on the computer and the phone.
- History and focus (the review of #1725, with the system's motion on): Back and Forward over a thread and over a task on the Board, a reload
  between them, a task link closed after a reload, Esc right after opening (also with a Back that arrives late), and the focus's way in and out.

Runs through scripts/check_ui.sh; FLUX_UI_BROWSER selects the engine.
"""

from __future__ import annotations

import re
import unittest
import uuid

from playwright.sync_api import Page, expect, sync_playwright

from phone_audit import UA_DEVICES, call, window
from test_app_shell import ORIGIN, UI_BROWSER, UPSTREAM, start_forwarder

STAMP = uuid.uuid4().hex[:8]
TASKS = ["Calibrate the soil probe in bed 3", "Replace the gateway battery", "Clean the rain gauge funnel", "Label the north beds"]
PARENT, CHILD = "Rebuild the compost bay", "Cut the pallet boards"
QUESTIONS = ["Can you check the gateway battery today?", "Is the rain gauge still reading zero?", "Do we have spare probes?"]
PINNED = "The gateway password lives in the shed binder."
OTHER_SPACE = "Rain gauge calibration"
PASSWORD = "sheets open once and close once"
LADDER = "Are you at the garden this afternoon? I have the ladder."
REPLY = "Thursday works"

# Once `window.__slowBack` is set, the app hears of a step back 1.5 s after the browser took it: a busy phone that has not caught up with
# its Back yet (#1651).
SLOW_BACK = """
(() => {
  const listen = window.addEventListener;
  window.addEventListener = function (type, listener, options) {
    if (type !== 'popstate' || typeof listener !== 'function') return listen.call(this, type, listener, options);
    return listen.call(this, type, (event) => window.__slowBack ? void setTimeout(() => listener(event), 1500) : listener(event), options);
  };
})();
"""

# Every frame after the tap, the Inbox cards that show their actions (#1641).
FRAMES = """
() => {
  window.__frames = [];
  const step = () => {
    window.__frames.push([...document.querySelectorAll('.nyc')].filter((card) => [...card.querySelectorAll('.nyc__actions button')].some((b) => b.getClientRects().length))
      .map((card) => card.dataset.key));
    if (window.__frames.length < 90) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
"""


class SheetsAndPanels(unittest.TestCase):
    pw = None
    browser = None
    world: dict = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        expect.set_options(timeout=10000)
        cls.world = world = {"states": {}, "ids": {}, "emails": {}}
        for who, name in (("ada", "Ada Kowalska"), ("kai", "Kai Tanaka")):
            context = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
            email = f"{who}.sheets+{STAMP}@example.test"
            response = context.request.post("/api/auth/sign-up/email", data={"name": name, "email": email, "password": PASSWORD}, headers={"origin": ORIGIN})
            assert response.status == 200, response.text()
            world["ids"][who] = context.request.get("/api/v1/me").json()["user"]["id"]
            world["emails"][who] = email
            world["states"][who] = context.storage_state()
            context.close()
        ids = world["ids"]
        contexts = []

        def api(who: str):
            context = cls.browser.new_context(base_url=ORIGIN, storage_state=world["states"][who], extra_http_headers={"origin": ORIGIN}, service_workers="block")
            contexts.append(context)
            return context.request

        ada, kai = api("ada"), api("kai")
        workspace = call(ada, "POST", "/api/v1/workspaces", {"name": "Riverside Makers"}, 201)
        call(ada, "POST", f"/api/v1/workspaces/{workspace['id']}/members", {"email": world["emails"]["kai"], "role": "member"}, 201)
        project = call(ada, "POST", f"/api/v1/workspaces/{workspace['id']}/projects", {"name": "Community garden sensors", "visibility": "workspace"}, 201)["id"]
        ids["project"] = project
        ids["other"] = call(ada, "POST", f"/api/v1/workspaces/{workspace['id']}/projects", {"name": OTHER_SPACE, "visibility": "workspace"}, 201)["id"]
        root = call(kai, "POST", f"/api/v1/projects/{project}/conversations", {"body": LADDER, "clientMessageId": str(uuid.uuid4())}, 201)
        for body in ("Yes, and the spare cable.", REPLY):
            call(ada, "POST", f"/api/v1/conversations/{root['id']}/messages", {"body": body, "clientMessageId": str(uuid.uuid4())}, 201)
        for title in TASKS:
            ids[title] = call(ada, "POST", f"/api/v1/projects/{project}/work", {"title": title}, 201)["id"]
        ids[PARENT] = call(ada, "POST", f"/api/v1/projects/{project}/work", {"title": PARENT}, 201)["id"]
        ids[CHILD] = call(ada, "POST", f"/api/v1/projects/{project}/work", {"title": CHILD, "parentId": ids[PARENT]}, 201)["id"]
        for question in QUESTIONS:
            call(kai, "POST", f"/api/v1/projects/{project}/conversations", {"body": f"@Ada Kowalska {question}", "clientMessageId": str(uuid.uuid4())}, 201)
        pinned = call(ada, "POST", f"/api/v1/projects/{project}/conversations", {"body": PINNED, "clientMessageId": str(uuid.uuid4())}, 201)
        call(ada, "PUT", f"/api/v1/projects/{project}/pins/{pinned['messages'][0]['id']}")
        for context in contexts:
            context.close()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def page(self, *, computer: bool = False) -> Page:
        width, height = (1440, 900) if computer else (390, 844)
        context = window(self.pw, self.browser, UI_BROWSER, ORIGIN, self.world["states"]["ada"], width, height, kind="computer" if computer else "phone")
        context.add_init_script(SLOW_BACK)
        self.addCleanup(context.close)
        return context.new_page()

    def moving_page(self, *, computer: bool = False) -> Page:
        """As `page`, with the system's motion on: the sheets and panels start to move, and what waits for the motion does."""
        width, height = (1440, 900) if computer else (390, 844)
        options: dict = {"base_url": ORIGIN, "viewport": {"width": width, "height": height}, "storage_state": self.world["states"]["ada"],
                         "device_scale_factor": 1, "reduced_motion": "no-preference", "color_scheme": "light", "service_workers": "block"}
        if not computer:
            options.update(user_agent=self.pw.devices[UA_DEVICES[(UI_BROWSER, "phone")]]["user_agent"], has_touch=True, is_mobile=True)
        context = self.browser.new_context(**options)
        context.add_init_script(SLOW_BACK)
        self.addCleanup(context.close)
        return context.new_page()

    @property
    def project(self) -> str:
        return self.world["ids"]["project"]

    def into_tasks(self, page: Page) -> None:
        """Spaces, the space, then its Tasks: the Tasks view replaces the Conversation's entry (#1547), so Back from it is Spaces."""
        page.goto("/projects")
        page.get_by_role("link", name=re.compile("Community garden sensors")).first.click()
        expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))
        page.get_by_role("tab", name=re.compile("^Tasks")).first.click()
        expect(page).to_have_url(re.compile(rf"/projects/{self.project}/tasks$"))
        expect(page.locator(".tb-card").first).to_be_visible()

    def card_button(self, page: Page, title: str):
        return page.locator(".tb-card").filter(has_text=title).get_by_role("button", name=title, exact=True)

    def heading(self, page: Page, title: str):
        return page.locator("#details").get_by_role("heading", name=title)

    def no_panel(self, page: Page) -> None:
        expect(page.locator("#details").get_by_role("heading", name=re.compile("|".join(map(re.escape, TASKS))))).to_have_count(0)
        expect(page).not_to_have_url(re.compile("open="))

    # ---------------------------------------------------------------- #1660

    def close_after_four(self, page: Page, *, phone: bool, close) -> None:
        self.into_tasks(page)
        for title in TASKS:
            if phone and page.locator("#details").get_by_role("button", name="Close details").count():
                page.locator("#details").get_by_role("button", name="Close details").click()
                expect(page.locator("#details").get_by_role("button", name="Close details")).to_have_count(0)
            self.card_button(page, title).click()
            expect(self.heading(page, title)).to_be_visible()
            expect(page).to_have_url(re.compile(rf"open=work(:|%3A){self.world['ids'][title]}"))
        close(page)
        self.no_panel(page)
        expect(page).to_have_url(re.compile(rf"/projects/{self.project}/tasks$"))
        # Nothing comes back by itself, a moment later.
        page.wait_for_timeout(800)
        self.no_panel(page)
        if not phone:
            expect(self.card_button(page, TASKS[-1])).to_be_focused()
        page.go_back()
        expect(page).to_have_url(re.compile(r"/projects$"))
        expect(page.locator("#details").get_by_role("heading", name=re.compile("|".join(map(re.escape, TASKS))))).to_have_count(0)

    def test_01_computer_one_close_after_four_tasks_and_back_leaves_tasks(self) -> None:
        page = self.page(computer=True)
        self.close_after_four(page, phone=False, close=lambda p: p.locator("#details").get_by_role("button", name="Close details").click())

    def test_02_computer_esc_closes_too(self) -> None:
        page = self.page(computer=True)
        self.close_after_four(page, phone=False, close=lambda p: p.keyboard.press("Escape"))

    def test_03_phone_one_close_after_four_tasks_and_back_leaves_tasks(self) -> None:
        page = self.page()
        self.close_after_four(page, phone=True, close=lambda p: p.locator("#details").get_by_role("button", name="Close details").click())

    def test_04_the_panels_own_back_still_steps_back(self) -> None:
        page = self.page(computer=True)
        self.into_tasks(page)
        self.card_button(page, TASKS[0]).click()
        expect(self.heading(page, TASKS[0])).to_be_visible()
        self.card_button(page, PARENT).click()
        expect(self.heading(page, PARENT)).to_be_visible()
        page.locator("#details").get_by_role("button", name=re.compile(CHILD)).first.click()
        expect(self.heading(page, CHILD)).to_be_visible()
        back = page.locator("#details .ui-panel__back")
        expect(back).to_be_visible()
        back.click()
        expect(self.heading(page, PARENT)).to_be_visible()
        page.locator("#details").get_by_role("button", name="Close details").click()
        expect(self.heading(page, PARENT)).to_have_count(0)
        self.no_panel(page)
        page.go_back()
        expect(page).to_have_url(re.compile(r"/projects$"))

    def test_05_a_task_opened_by_its_link_closes_and_stays_in_the_space(self) -> None:
        for computer in (True, False):
            page = self.page(computer=computer)
            page.goto(f"/projects/{self.project}/tasks?open=work:{self.world['ids'][TASKS[1]]}")
            expect(self.heading(page, TASKS[1])).to_be_visible()
            page.locator("#details").get_by_role("button", name="Close details").click()
            expect(self.heading(page, TASKS[1])).to_have_count(0)
            expect(page).to_have_url(re.compile(rf"/projects/{self.project}/tasks$"))
            expect(page.locator(".tb-card").first).to_be_visible()

    # ---------------------------------------------------------------- #1651

    def test_06_phone_a_thread_opened_again_before_its_close_lands_stays_open(self) -> None:
        page = self.page()
        page.goto(f"/projects/{self.project}")
        replies = page.locator(".convo-replies__open").first
        expect(replies).to_be_visible()
        sheet = page.locator("#details")
        composer = page.locator("#thread-composer")
        replies.tap()
        expect(composer).to_be_visible()
        page.evaluate("window.__slowBack = true")
        for attempt in range(2):
            sheet.get_by_role("button", name="Close replies").tap()
            expect(composer).to_have_count(0)
            # The close has not arrived when Replies is tapped again.
            replies.tap()
            # Until after the late Back has arrived too.
            page.wait_for_timeout(2500)
            expect(composer, f"try {attempt + 1}").to_be_visible()
            expect(sheet.get_by_text(REPLY)).to_be_visible()

    # ---------------------------------------------------------------- #1641

    def test_07_phone_a_tapped_notification_shows_no_actions_on_the_way(self) -> None:
        page = self.page()
        page.goto("/inbox")
        # The mentions reach the Inbox through the worker: all three, then one shown compact (the open one is expanded).
        for question in QUESTIONS:
            expect(page.locator(".nyq__list .nyc", has_text=question)).to_have_count(1)
        target = page.locator(".nyc--compact").filter(has_text=re.compile("|".join(re.escape(question) for question in QUESTIONS))).first
        expect(target).to_be_visible()
        key = target.get_attribute("data-key")
        self.assertTrue(key)
        page.evaluate(FRAMES)
        target.locator(".nyc__open").tap()
        expect(page).to_have_url(re.compile(rf"/projects/{self.project}"))
        page.wait_for_function("window.__frames.length >= 90")
        frames = page.evaluate("window.__frames")
        flashed = [index for index, shown in enumerate(frames) if key in shown]
        self.assertEqual(flashed, [], f"the tapped card showed its actions in frames {flashed}")

    # ---------------------------------------------------------------- #1642

    def open_pinned(self, page: Page, *, phone: bool) -> None:
        """The Pinned list, opened the two ways it opens: the computer's header button, the phone's ⋯ › Pinned."""
        if phone:
            page.locator("header.phead").get_by_role("button", name="More").click()
            page.get_by_role("menu", name="More").get_by_role("menuitem", name="Pinned").click()
        else:
            page.get_by_role("button", name=re.compile(r"^Pinned messages")).click()
        expect(page.locator("#details").get_by_role("heading", name="Pinned · 1")).to_be_visible()

    def close_pinned(self, page: Page, how: str) -> None:
        if how == "x":
            page.locator("#details").get_by_role("button", name="Close pinned messages").click()
        elif how == "esc":
            page.keyboard.press("Escape")
        elif how == "button":
            page.get_by_role("button", name=re.compile(r"^Pinned messages")).click()
        else:
            page.go_back()
        expect(page.locator("#details").get_by_role("heading", name="Pinned · 1")).to_have_count(0)

    def pinned_closed(self, page: Page, where: str) -> None:
        """The Conversation is on show and nothing opens the list a moment later either."""
        expect(page.locator(".project-convo__message").first, where).to_be_visible()
        page.wait_for_timeout(600)
        expect(page.locator("#details").get_by_role("heading", name="Pinned · 1"), where).to_have_count(0)

    def pinned_used(self, page: Page, *, phone: bool, how: str = "x") -> None:
        """A visit to the Conversation in which the list was opened and closed again."""
        page.goto(f"/projects/{self.project}")
        expect(page.locator(".project-convo__message").first).to_be_visible()
        self.open_pinned(page, phone=phone)
        self.close_pinned(page, how)

    def test_08_pinned_stays_closed_across_the_views(self) -> None:
        for computer, ways in ((True, ("x", "esc", "button")), (False, ("x", "back"))):
            for how in ways:
                with self.subTest(computer=computer, closed_by=how):
                    page = self.page(computer=computer)
                    self.pinned_used(page, phone=not computer, how=how)
                    for view in ("Tasks", "Wiki"):
                        page.get_by_role("tab", name=re.compile(f"^{view}")).first.click()
                        expect(page.get_by_role("tab", name=re.compile(f"^{view}")).first).to_have_attribute("aria-selected", "true")
                        page.get_by_role("tab", name="Conversation").first.click()
                        self.pinned_closed(page, f"after {view}")

    def test_08b_pinned_stays_closed_after_a_task_or_a_thread(self) -> None:
        for computer in (True, False):
            with self.subTest(computer=computer):
                page = self.page(computer=computer)
                self.pinned_used(page, phone=not computer)
                # A task opened from the Board and closed.
                page.get_by_role("tab", name=re.compile("^Tasks")).first.click()
                expect(page.locator(".tb-card").first).to_be_visible()
                self.card_button(page, TASKS[0]).click()
                expect(self.heading(page, TASKS[0])).to_be_visible()
                page.locator("#details").get_by_role("button", name="Close details").click()
                expect(self.heading(page, TASKS[0])).to_have_count(0)
                page.get_by_role("tab", name="Conversation").first.click()
                self.pinned_closed(page, "after a task")
                # A thread, left by its × and by Back.
                for how in ("close", "back"):
                    page.locator(".convo-replies__open").first.click()
                    expect(page.locator("#thread-composer")).to_be_visible()
                    if how == "close":
                        page.locator("#details").get_by_role("button", name=re.compile("^Close (replies|details)")).first.click()
                    else:
                        page.go_back()
                    expect(page.locator("#thread-composer")).to_have_count(0)
                    expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))
                    self.pinned_closed(page, f"after a thread left by {how}")

    def test_08c_pinned_stays_closed_when_the_conversation_is_returned_to(self) -> None:
        for computer in (True, False):
            with self.subTest(computer=computer):
                page = self.page(computer=computer)
                page.goto("/projects")
                page.get_by_role("link", name=re.compile("Community garden sensors")).first.click()
                expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))
                expect(page.locator(".project-convo__message").first).to_be_visible()
                self.open_pinned(page, phone=not computer)
                self.close_pinned(page, "x")
                # Back to the Spaces and Forward again: the Conversation is returned to as it was left, with the list closed.
                page.go_back()
                expect(page).to_have_url(re.compile(r"/projects$"))
                page.go_forward()
                expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))
                self.pinned_closed(page, "after Forward")
                # Another space and back.
                if computer:
                    page.get_by_role("navigation", name="Spaces").get_by_role("link", name=re.compile(OTHER_SPACE)).click()
                    expect(page).to_have_url(re.compile(rf"/projects/{self.world['ids']['other']}"))
                    page.go_back()
                    expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))
                    self.pinned_closed(page, "after another space")
                page.reload()
                self.pinned_closed(page, "after a reload")

    # -------------------------------------------- history and focus of panels and sheets (#1725 review)

    def into_conversation(self, page: Page) -> None:
        """Spaces, then the space's Conversation: the entry before it is Spaces."""
        page.goto("/projects")
        page.get_by_role("link", name=re.compile("Community garden sensors")).first.click()
        expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))
        expect(page.locator(".convo-replies__open").first).to_be_visible()

    def test_09_back_and_forward_over_a_thread(self) -> None:
        for computer in (True, False):
            with self.subTest(computer=computer):
                page = self.moving_page(computer=computer)
                composer = page.locator("#thread-composer")
                self.into_conversation(page)
                page.locator(".convo-replies__open").first.click()
                expect(page).to_have_url(re.compile(r"/conversations/"))
                expect(composer).to_be_visible()
                for _ in range(2):
                    page.go_back()
                    expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))
                    expect(composer).to_have_count(0)
                    page.go_forward()
                    expect(page).to_have_url(re.compile(r"/conversations/"))
                    expect(composer).to_be_visible()
                    expect(page.locator("#details").get_by_text(REPLY)).to_be_visible()
                page.locator("#details").get_by_role("button", name=re.compile("^Close (replies|details)")).first.click()
                expect(composer).to_have_count(0)
                expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))
                page.go_back()
                expect(page).to_have_url(re.compile(r"/projects$"))

    def test_10_back_forward_and_reload_over_a_task_on_the_board(self) -> None:
        for computer in (True, False):
            with self.subTest(computer=computer):
                page = self.moving_page(computer=computer)
                self.into_tasks(page)
                self.card_button(page, TASKS[0]).click()
                expect(self.heading(page, TASKS[0])).to_be_visible()
                if not computer:
                    page.locator("#details").get_by_role("button", name="Close details").click()
                    expect(self.heading(page, TASKS[0])).to_have_count(0)
                    page.go_forward()
                    expect(self.heading(page, TASKS[0])).to_be_visible()
                else:
                    # A second task over the first takes its entry (#1660): Back then closes the panel, never shows the first again.
                    self.card_button(page, TASKS[1]).click()
                    expect(self.heading(page, TASKS[1])).to_be_visible()
                    expect(self.heading(page, TASKS[0])).to_have_count(0)
                    page.go_back()
                    self.no_panel(page)
                    page.go_forward()
                    expect(self.heading(page, TASKS[1])).to_be_visible()
                shown = TASKS[1] if computer else TASKS[0]
                # Reload names the task by its address; Back from it closes it and stays on the Board, Forward opens it again.
                page.reload()
                expect(self.heading(page, shown)).to_be_visible()
                page.go_back()
                expect(page).to_have_url(re.compile(rf"/projects/{self.project}/tasks$"))
                expect(page.locator(".tb-card").first).to_be_visible()
                page.wait_for_timeout(800)
                self.no_panel(page)
                page.go_forward()
                expect(self.heading(page, shown)).to_be_visible()
                page.go_back()
                self.no_panel(page)
                page.go_back()
                expect(page).to_have_url(re.compile(r"/projects$"))

    def test_11_a_task_link_reloaded_then_closed_leaves_no_stray_entry(self) -> None:
        for computer in (True, False):
            with self.subTest(computer=computer):
                page = self.moving_page(computer=computer)
                page.goto("/projects")
                expect(page.get_by_role("link", name=re.compile("Community garden sensors")).first).to_be_visible()
                page.goto(f"/projects/{self.project}/tasks?open=work:{self.world['ids'][TASKS[2]]}")
                expect(self.heading(page, TASKS[2])).to_be_visible()
                page.reload()
                expect(self.heading(page, TASKS[2])).to_be_visible()
                page.locator("#details").get_by_role("button", name="Close details").click()
                self.no_panel(page)
                page.wait_for_timeout(800)
                self.no_panel(page)
                page.go_back()
                expect(page).to_have_url(re.compile(r"/projects$"))

    def test_12_esc_and_the_close_button_right_after_opening(self) -> None:
        for computer in (True, False):
            for slow in (False, True):
                with self.subTest(computer=computer, slow_back=slow):
                    page = self.moving_page(computer=computer)
                    self.into_tasks(page)
                    if slow:
                        page.evaluate("window.__slowBack = true")
                    # The task's panel is up at once and its address follows: a key or a tap before it arrives still closes it, once.
                    self.card_button(page, TASKS[3]).click()
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(3000 if slow else 1200)
                    self.no_panel(page)
                    expect(page).to_have_url(re.compile(rf"/projects/{self.project}/tasks$"))
                    page.evaluate("window.__slowBack = false")
                    page.go_back()
                    expect(page).to_have_url(re.compile(r"/projects$"))
                    # The same for a thread once its panel is up (a key in the very frame of the press is heard by nothing yet, on main as well).
                    self.into_conversation(page)
                    if slow:
                        page.evaluate("window.__slowBack = true")
                    page.locator(".convo-replies__open").first.click()
                    page.wait_for_timeout(250)
                    page.keyboard.press("Escape")
                    page.wait_for_timeout(3000 if slow else 1200)
                    expect(page.locator("#thread-composer")).to_have_count(0)
                    expect(page).to_have_url(re.compile(rf"/projects/{self.project}$"))

    def test_13_esc_closes_a_task_opened_from_a_card_and_the_computer_keeps_the_focus_on_it(self) -> None:
        for computer in (True, False):
            with self.subTest(computer=computer):
                page = self.moving_page(computer=computer)
                self.into_tasks(page)
                card = self.card_button(page, TASKS[0])
                card.click()
                expect(self.heading(page, TASKS[0])).to_be_visible()
                # Focus is inside the panel or the sheet, so Esc is heard there.
                page.wait_for_function("!!document.activeElement && !!document.activeElement.closest('#details, .ui-overlay')")
                page.keyboard.press("Escape")
                self.no_panel(page)
                if computer:
                    expect(card).to_be_focused()


if __name__ == "__main__":
    unittest.main()
