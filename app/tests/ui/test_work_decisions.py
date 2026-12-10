"""Browser tests for work and decisions linked to conversations (issue #101, AC-5/AC-6).

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose
application. Two people sign up in their own browser contexts and share one project. From
messages they create work in one action, propose and accept a decision, finish an experiment with
what came of it and a decision that replaces another and moves no task; one of them works on a phone. Every step is
checked against the API, so the test proves persisted behaviour rather than local state.
"""

from __future__ import annotations

import json
import re
import time
import unittest
import uuid

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

from app_select import choose

from author_columns import assert_author_column
from create_window import add_task, open_decision, propose_decision, submit_button, title_field
from message_gestures import open_message_menu
from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, shot, start_forwarder, view_tab

PASSWORD = "decisions need reasons"
STAMP = int(time.time() * 1000)
OWNER = {"name": "Ada Lind", "email": f"ada.lind+{STAMP}@example.test"}
PARTNER = {"name": "Kai Berg", "email": f"kai.berg+{STAMP}@example.test"}
IDEA = "Test the camera in low light before we commit to it"
FINDING = "Camera caught 38% of gestures at 5 lux, so it fails in a dark bedroom"
# A task made from a message is titled with its first clause (#763 B5).
FINDING_TASK = "Camera caught 38% of gestures at 5 lux"
PIVOT = "Switch to a ToF distance sensor"


class WorkDecisionsJourney(unittest.TestCase):
    """Tests run in name order and share two accounts and one project."""

    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    project_id: str = ""
    conversation_id: str = ""
    messages: dict[str, str] = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        assert cls.browser.browser_type.name == UI_BROWSER
        print(f"ACTUAL_UI_ENGINE={cls.browser.browser_type.name}", flush=True)
        expect.set_options(timeout=8000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def context(self, who: str | None, *, phone: bool = False) -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw"}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=DESKTOP, device_scale_factor=1)
        if who and who in self.states:
            options["storage_state"] = self.states[who]
        context = self.browser.new_context(**options)
        self.addCleanup(context.close)
        return context

    def page(self, who: str | None, **kwargs) -> Page:
        page = self.context(who, **kwargs).new_page()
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

    def work(self, page: Page) -> dict:
        return {
            "work": self.api(page, "GET", f"/api/v1/projects/{self.project_id}/work?limit=100", status=200)["items"],
            "decisions": self.api(page, "GET", f"/api/v1/projects/{self.project_id}/decisions?limit=100", status=200)["items"],
        }

    def open_conversation(self, who: str, **kwargs) -> Page:
        page = self.page(who, **kwargs)
        page.goto(f"/projects/{self.project_id}/conversations/{self.conversation_id}")
        expect(page.locator(f"#message-{self.messages['idea']}")).to_be_visible()
        return page

    def details(self, page: Page):
        return page.locator("#details")

    def wait_decision(self, page: Page, title: str) -> dict:
        """A proposal is sent at once (#1424 L): its record, once it exists."""
        for _ in range(80):
            found = next((item for item in self.work(page)["decisions"] if item["title"] == title), None)
            if found:
                return found
            page.wait_for_timeout(250)
        self.fail(f"the proposal {title!r} was not sent")

    # ---------------------------------------------------------------- set up two people

    def test_01_two_people_share_a_project(self) -> None:
        for key, person in (("owner", OWNER), ("partner", PARTNER)):
            page = self.page(None)
            page.goto("/sign-up")
            page.get_by_label("Name").fill(person["name"])
            page.get_by_label("Email").fill(person["email"])
            page.get_by_label("Password").fill(PASSWORD)
            page.get_by_role("button", name="Create account").click()
            expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
            type(self).states[key] = page.context.storage_state()
            person["id"] = self.api(page, "GET", "/api/v1/me", status=200)["user"]["id"]
        owner = self.page("owner")
        ws = self.api(owner, "POST", "/api/v1/workspaces", {"name": "Lamp studio"}, status=201)
        self.api(owner, "POST", f"/api/v1/workspaces/{ws['id']}/members", {"email": PARTNER["email"], "role": "member"}, status=201)
        project = self.api(owner, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Gesture lamp", "visibility": "restricted"}, status=201)
        self.api(owner, "POST", f"/api/v1/projects/{project['id']}/grants", {"principal": {"kind": "human", "id": PARTNER["id"]}, "role": "contributor"}, status=201)
        type(self).project_id = project["id"]
        thread = self.api(owner, "POST", f"/api/v1/projects/{project['id']}/conversations", {"body": IDEA, "clientMessageId": str(uuid.uuid4())}, status=201)
        type(self).conversation_id = thread["id"]
        partner = self.page("partner")
        reply = self.api(partner, "POST", f"/api/v1/conversations/{thread['id']}/messages", {"body": FINDING, "clientMessageId": str(uuid.uuid4())}, status=201)
        pivot = self.api(owner, "POST", f"/api/v1/conversations/{thread['id']}/messages", {"body": PIVOT, "clientMessageId": str(uuid.uuid4())}, status=201)
        type(self).messages = {"idea": thread["messages"][0]["id"], "finding": reply["id"], "pivot": pivot["id"]}

    # ---------------------------------------------------------------- create from a message

    def test_02_create_work_from_a_message_in_one_action(self) -> None:
        page = self.open_conversation("owner")
        # The computer's header is one row without a state line (#340); the project starts empty.
        expect(page.get_by_label("Current state")).to_have_count(0)
        self.assertEqual(self.work(page), {"work": [], "decisions": []})
        message = page.locator(f"#message-{self.messages['idea']}")
        message.hover()
        message.get_by_role("button", name="Create task").click()
        # The one Create window opens with the message as its source, then the task opens in Details (#345).
        expect(title_field(page)).to_have_value(IDEA)
        submit_button(page).click()
        panel = self.details(page)
        expect(panel.get_by_role("heading", name=IDEA)).to_be_visible()
        expect(panel.get_by_role("button", name="Status", exact=True)).to_contain_text("To do")
        # The space's audience is the default, so the panel does not say it (#871).
        expect(panel).not_to_contain_text("Everyone in")
        expect(panel).not_to_contain_text("Who can see this")
        expect(panel.get_by_role("link", name=re.compile("^Message: Test the camera"))).to_be_visible()
        # The source stays in place. The task shows once in the stream (#1424): its card, never also a chip under the message; the open
        # thread, which has no task cards, shows it under its root.
        expect(message.locator(":scope > .message-bubble > .message-body").first).to_have_text(IDEA)
        expect(message.locator(".ws-chip")).to_have_count(0)
        card = page.locator(".project-convo__in .convo-notice").filter(has_text=IDEA)
        expect(card.locator(".convo-notice__card")).to_have_count(1)
        expect(card.locator(".convo-notice__what")).to_have_text("created a task from your message")
        expect(card.get_by_role("button", name=re.compile(r"^Open task #\d+ " + re.escape(IDEA) + "$"))).to_be_visible()
        # The panel's controls change the stored work (If-Match under the hood).
        panel.get_by_role("button", name="Status", exact=True).click()
        page.get_by_role("menuitemradio", name="Doing").click()
        expect(panel.get_by_role("button", name="Status", exact=True)).to_contain_text("Doing")
        # One change, one toast, and Undo puts the state back at once (S9).
        expect(page.locator(".ui-toast").filter(has_text=re.compile(r"moved to Doing")).get_by_role("button", name="Undo")).to_be_visible()
        # Details names the task by its number in the project (#276), and the space it is in, above the title (#1364).
        expect(page.locator("#details .wd__ref .ui-task-number")).to_have_text("#1")
        expect(card.locator(".convo-notice__task .ui-task-number")).to_have_text("#1")
        self.assertTrue(card.locator(".convo-notice__task").evaluate("node => node.querySelector('.ui-task-number').compareDocumentPosition(node.querySelector('.convo-notice__title')) & Node.DOCUMENT_POSITION_FOLLOWING"), "the number leads the title in a task reference")
        # Owners (#1669): the task from your own message is yours; add Kai, and the card shows you both; leave it, and it is Kai's.
        panel.get_by_role("button", name="Add an owner", exact=True).click()
        page.get_by_role("menuitem", name=re.compile(PARTNER["name"])).click()
        expect(card.locator(".convo-notice__owner")).to_contain_text(re.compile(r"\(you\) and Kai$"))
        panel.get_by_role("button", name=re.compile(r"^Remove .+ \(you\) as an owner$")).click()
        expect(card.locator(".convo-notice__owner")).to_contain_text("Kai Berg")
        stored = self.work(page)["work"]
        self.assertEqual(len(stored), 1, "one action creates exactly one work item")
        item = stored[0]
        self.assertEqual((item["title"], item["status"], item["owners"][0]["id"]), (IDEA, "in_progress", PARTNER["id"]))
        self.assertEqual([(link["role"], link["to"]) for link in item["links"]], [("source", {"type": "message", "id": self.messages["idea"]})])
        thread = self.api(page, "GET", f"/api/v1/conversations/{self.conversation_id}", status=200)
        self.assertEqual([m["body"] for m in thread["messages"]], [IDEA, FINDING, PIVOT], "no message was moved or copied")
        shot(page, "work-desktop-1440-created")

    # ---------------------------------------------------------------- propose and accept, by keyboard

    def test_03_propose_and_accept_a_decision_with_the_keyboard(self) -> None:
        page = self.open_conversation("owner")
        message = page.locator(f"#message-{self.messages['idea']}")
        # A message has no Propose a decision (#867): the Create window's Decision tab, opened with C, is the one form (#1419).
        window = open_decision(page)
        window.get_by_role("textbox", name="Decision", exact=True).fill(IDEA)
        # The replace choice is in the same window, reachable by keyboard.
        window.get_by_role("button", name="This replaces an older decision…").focus()
        expect(window.get_by_role("button", name="This replaces an older decision…")).to_be_focused()
        window.get_by_role("textbox", name="Decision", exact=True).fill("Use a camera for gesture control")
        window.get_by_role("textbox", name="Why", exact=True).fill("It recognises the richest set of gestures")
        expect(window.get_by_role("button", name="Propose decision", exact=True)).to_be_enabled()
        window.get_by_role("button", name="Propose decision", exact=True).focus()
        page.keyboard.press("Enter")
        # Proposing reaches the people who can accept it at once (#1424 L).
        expect(page.locator(".ui-toast", has_text="Decision proposed")).to_be_visible()
        proposed = self.wait_decision(page, "Use a camera for gesture control")
        self.assertEqual(proposed["status"], "proposed")
        page.goto(f"/projects/{self.project_id}?open=decision:{proposed['id']}")
        panel = self.details(page)
        # One state, one word (#1424).
        expect(panel.locator(".wd-eyebrow")).to_contain_text("Proposed")
        shot(page, "decision-desktop-1440-proposed")
        panel.get_by_role("button", name="Accept", exact=True).focus()
        page.keyboard.press("Enter")
        expect(panel.locator(".wd-eyebrow")).to_contain_text("Accepted")
        expect(panel).to_contain_text("Ada Lind")
        decision = self.work(page)["decisions"][0]
        self.assertEqual((decision["status"], decision["decidedBy"]["id"]), ("accepted", OWNER["id"]))
        page.keyboard.press("Escape")

    # ---------------------------------------------------------------- what came of it, other person

    def test_04_finishing_the_experiment_says_what_came_of_it(self) -> None:
        # A message has no "Record a result" (#867) and there is no Result object (#868): Done takes one optional line, made here through the API.
        page = self.open_conversation("partner")
        idea = next(item for item in self.work(page)["work"] if item["title"] == IDEA)
        made = self.api(page, "PATCH", f"/api/v1/work/{idea['id']}", {"status": "done", "cameOfIt": "The camera cannot track gestures below 10 lux",
                                                                       "expectedVersion": idea["version"]}, status=200)
        self.assertEqual((made["status"], made["cameOfIt"]), ("done", "The camera cannot track gestures below 10 lux"))
        stored = self.work(page)
        self.assertEqual(stored["work"][0]["status"], "done", "the experiment is finished")

        page.get_by_role("navigation", name="Space views").get_by_role("tab", name="Tasks").click()
        expect(page).to_have_url(re.compile(r"/tasks$"))
        # Finished work is grouped in the List (#136). Decisions wait in the Inbox and have no view here; what came of a task
        # shows in its details (#342).
        page.get_by_role("radio", name="List", exact=True).click()
        finished = page.get_by_role("region", name=re.compile("^Done"))
        expect(finished).to_contain_text(IDEA)
        expect(page.get_by_role("region", name=re.compile("^(Decisions|Results)"))).to_have_count(0)
        expect(page.get_by_role("button", name=re.compile("^Decisions & results"))).to_have_count(0)
        finished.get_by_role("button", name=re.compile(IDEA)).click()
        expect(self.details(page)).to_contain_text("The camera cannot track gestures")
        page.keyboard.press("Escape")

    # ---------------------------------------------------------------- a replacing decision moves no task (#871)

    def test_05_replacing_a_decision_keeps_history_and_moves_no_task(self) -> None:
        page = self.page("owner")
        page.goto(f"/projects/{self.project_id}/tasks")
        page.get_by_role("radio", name="List", exact=True).click()
        add_task(page, "Mount the camera in the lamp head")
        panel = self.details(page)
        expect(panel.get_by_role("heading", name="Mount the camera in the lamp head")).to_be_visible()
        add_task(page, "Design the diffuser")
        expect(panel.get_by_role("heading", name="Design the diffuser")).to_be_visible()

        # A message has no Propose a decision (#867): the one Create window proposes it, naming the decision it replaces (#1419).
        page.goto(f"/projects/{self.project_id}")
        propose_decision(page, PIVOT, why="The camera failed in low light; a ToF sensor works in the dark and stores no images", replaces="Use a camera for gesture control")
        pivot = self.wait_decision(page, PIVOT)
        page.goto(f"/projects/{self.project_id}?open=decision:{pivot['id']}")
        panel = self.details(page)
        # The panel says what it replaces in one plain sentence, and there is nothing to decide about tasks.
        expect(panel.get_by_text("This replaces the decision Use a camera for gesture control")).to_be_visible()
        expect(panel.get_by_role("heading", name="What happens to current work?")).to_have_count(0)
        expect(panel.get_by_label("Park")).to_have_count(0)
        expect(panel.get_by_role("button", name="Accept and pivot")).to_have_count(0)
        shot(page, "decision-desktop-1440-replaces")
        panel.get_by_role("button", name="Accept", exact=True).click()
        expect(panel.locator(".wd-eyebrow")).to_contain_text("Accepted")
        expect(panel.get_by_role("region", name="At this pivot")).to_have_count(0)

        stored = self.work(page)
        by_title = {item["title"]: item for item in stored["work"]}
        for title in ("Mount the camera in the lamp head", "Design the diffuser"):
            self.assertEqual(by_title[title]["status"], "open", f"{title} is left to people")
        rules = {item["title"]: item for item in stored["decisions"]}
        self.assertEqual(rules["Use a camera for gesture control"]["status"], "superseded")
        self.assertEqual(rules["Use a camera for gesture control"]["rationale"], "It recognises the richest set of gestures")

        page.get_by_role("navigation", name="Space views").get_by_role("tab", name="Tasks").click()
        expect(page.get_by_role("region", name=re.compile("^Parked"))).to_have_count(0)
        expect(page.get_by_text("parked by a pivot")).to_have_count(0)
        # The earlier decision and its reason stay in the decision's own details (S1: no archive).
        page.goto(f"/projects/{self.project_id}?open=decision:{rules['Use a camera for gesture control']['id']}")
        expect(self.details(page)).to_contain_text("Replaced")
        expect(self.details(page).get_by_text("This was replaced by the decision Switch to a ToF distance sensor")).to_be_visible()
        page.keyboard.press("Escape")
        shot(page, "tasks-desktop-1440")

    # ---------------------------------------------------------------- phone

    def test_06_phone_creates_work_and_reads_the_tasks_tab(self) -> None:
        page = self.open_conversation("partner", phone=True)
        message = page.locator(f"#message-{self.messages['finding']}")
        # On touch a long press opens a message's actions (F-026 S6); nothing sits under the message.
        expect(message.get_by_role("button", name="Create task")).to_have_count(0)  # the swipe actions stay hidden at rest
        expect(message.locator(".msg-acts")).to_have_count(0)
        shot(page, "work-phone-390-conversation")
        create = open_message_menu(message, phone=True).get_by_role("menuitem", name="Create task")
        self.assertGreaterEqual(create.bounding_box()["height"], 44, "touch target")
        create.tap()
        expect(title_field(page)).to_have_value(FINDING_TASK)
        submit_button(page).tap()
        sheet = page.get_by_role("dialog", name="Details")
        expect(sheet.get_by_role("heading", name=FINDING_TASK)).to_be_visible()
        expect(sheet).not_to_contain_text("Everyone in")
        shot(page, "work-phone-390-details")
        # The task took the thread's place in the one sheet; the way back leads to the reply it was made from.
        sheet.get_by_role("button", name="Thread", exact=True).tap()
        expect(message.get_by_role("button", name=re.compile(r"^Open task #\d+ " + re.escape(FINDING_TASK) + "$"))).to_be_visible()
        view_tab(page, "Tasks", tap=True)
        # The phone's Board shows one status at a time, To do first, as the status row's panel (#1560, C-66).
        expect(page.get_by_role("tablist", name="Task status").get_by_role("tab", name=re.compile("^To do"))).to_have_attribute("aria-selected", "true")
        expect(page.get_by_role("tabpanel", name=re.compile("^To do"))).to_contain_text(FINDING_TASK)
        shot(page, "tasks-phone-390")
        titles = [item["title"] for item in self.work(page)["work"]]
        self.assertEqual(titles.count(FINDING_TASK), 1)

    # ---------------------------------------------------------------- beyond one page

    def test_07_more_than_a_hundred_records_remain_reachable_through_native_pages(self) -> None:
        page = self.page("owner")
        spaces = self.api(page, "GET", "/api/v1/workspaces", status=200)
        project = self.api(page, "POST", f"/api/v1/workspaces/{spaces[0]['id']}/projects", {"name": "Big lamp", "visibility": "restricted"}, status=201)
        base = f"/api/v1/projects/{project['id']}"
        rule = self.api(page, "POST", f"{base}/decisions", {"title": "Oldest rule: battery powered"}, status=201)
        self.api(page, "POST", f"/api/v1/decisions/{rule['id']}/accept", {"expectedVersion": 1}, status=200)
        expected=set()
        # The proposals are the partner's: your own proposal is never in your own Inbox (personas-30), so the owner is asked about them.
        self.api(page, "POST", f"{base}/grants", {"principal": {"kind": "human", "id": PARTNER["id"]}, "role": "contributor"}, status=201)
        partner = self.page("partner")
        for index in range(1, 102):
            self.api(partner, "POST", f"{base}/decisions", {"title": f"Idea {index:03d}"}, status=201)
        for index in range(1, 102):
            item=self.api(page, "POST", f"{base}/work", {"title": f"Work item {index:03d}"}, status=201)
            expected.add(("work",item["id"]))
        self.assertEqual(self.api(page, "GET", f"{base}/work?limit=1", status=200)["total"], 101)
        page.goto(f"/projects/{project['id']}/tasks")
        # No pointer to the Inbox on the board or the List: what waits for the person is listed in the Inbox alone (#865).
        expect(page.get_by_role("link",name=re.compile("need you in the Inbox"))).to_have_count(0)
        page.get_by_role("radio", name="List", exact=True).click()
        # The List has no row of state views (#868): To do counts its 101 tasks in its heading.
        expect(page.get_by_role("navigation",name="Task views")).to_have_count(0)
        expect(page.get_by_role("region",name=re.compile("^To do"))).to_contain_text("101")
        # Decisions are not a section of the Tasks tab any more; they wait in the Inbox.
        expect(page.get_by_role("region",name=re.compile("^(Needs you|Decisions|Results)"))).to_have_count(0)
        pager=page.get_by_role("navigation",name="Work pages");seen=set();sizes=[]
        for index in range(3):
            before=index*50
            expect(pager).to_contain_text(f"{before+1}–{min(before+50,101)} of 101 tasks")
            rows=page.locator(".ws-tasks [data-work-id]").evaluate_all("els=>els.map(el=>[el.dataset.workKind,el.dataset.workId])")
            self.assertLessEqual(len(rows),50);sizes.append(len(rows));seen.update(tuple(row) for row in rows)
            if index<2:pager.get_by_role("button",name="Next",exact=True).click()
        self.assertEqual(sizes,[50,50,1])
        self.assertEqual({kind for kind,_ in seen},{"work"})
        self.assertEqual(len(seen),101,"every native task remains reachable beyond the first hundred")
        expect(pager.get_by_role("button",name="Next",exact=True)).to_be_disabled()
        pager.get_by_role("button",name="Previous",exact=True).click()
        expect(pager).to_contain_text("51–100 of 101 tasks")
        # The 101 proposals remain reachable: they wait in the Inbox, newest first, and each opens in its details.
        inbox = self.api(page, "GET", "/api/v1/needs-you", status=200)
        self.assertEqual(sum(1 for item in inbox["items"] if item["kind"] == "decision" and item["project"]["id"] == project["id"]), 101, "every proposal waits in the Inbox")
        self.assertEqual(self.api(page, "GET", f"{base}/decisions?limit=1", status=200)["total"], 102)

    # ---------------------------------------------------------------- phone task views (#136 AC-2)

    def test_08_phone_finds_own_blocked_work_and_returns_to_the_same_view(self) -> None:
        owner = self.page("owner")
        base = f"/api/v1/projects/{self.project_id}/work"
        mine = "Solder the ToF sensor board for the second prototype enclosure"
        theirs = "Order spare ToF sensors"
        me = {"kind": "human", "id": PARTNER["id"]}
        self.api(owner, "POST", base, {"title": mine, "status": "blocked", "blocker": "the sensor delivery", "owners": [me]}, status=201)
        self.api(owner, "POST", base, {"title": theirs, "status": "blocked", "blocker": "a supplier reply", "owners": [{"kind": "human", "id": OWNER["id"]}]}, status=201)
        self.api(owner, "POST", base, {"title": "Measure the lamp current", "status": "in_progress", "owners": [me]}, status=201)

        page = self.page("partner", phone=True)
        page.goto(f"/projects/{self.project_id}/tasks?view=list")
        # The phone has the computer's one control row and no row of state views (#868).
        expect(page.get_by_role("navigation", name="Task views")).to_have_count(0)
        expect(page.locator(".tb-bar").get_by_role("button", name="Mine", exact=True)).to_have_attribute("aria-pressed", "false")
        self.assertGreaterEqual(page.locator(".tb-bar").get_by_role("button", name="Mine", exact=True).bounding_box()["height"], 44, "touch target")
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"], "no sideways page scroll")
        row = page.locator(".ws-task").filter(has_text=mine)
        expect(row).to_be_visible()
        expect(page.locator(".ws-task").filter(has_text=theirs)).to_be_visible()
        shot(page, "tasks-phone-390-views")

        page.locator(".tb-bar").get_by_role("button", name="Mine", exact=True).tap()
        self.assertIn("show=mine", page.url)
        expect(row).to_be_visible()
        expect(page.locator(".ws-task").filter(has_text=theirs)).to_have_count(0)
        expect(row.locator(".ws-item__s")).to_contain_text("Waiting for the sensor delivery")
        shot(page, "tasks-phone-390-mine-blocked")

        # Opening the work and coming back keeps the chosen view.
        row.locator(".ws-item").tap()
        sheet = page.get_by_role("dialog", name="Details")
        expect(sheet.get_by_role("heading", name=mine)).to_be_visible()
        sheet.get_by_role("button", name="Close details").tap()
        expect(page.locator(".tb-bar").get_by_role("button", name="Mine", exact=True)).to_have_attribute("aria-pressed", "true")
        # A space's views are one place (#1547): the Tasks tab, not Back, returns to the view, and it keeps Mine.
        view_tab(page, "Conversation", tap=True)
        expect(page.locator(".project-convo__message-list")).to_be_visible()
        view_tab(page, "Tasks", tap=True)
        expect(page).to_have_url(re.compile(r"/tasks\?(?=[^#]*show=mine)"))
        expect(page.locator(".tb-bar").get_by_role("button", name="Mine", exact=True)).to_have_attribute("aria-pressed", "true")

        # Computer: a List of one state says so in one line, and Mine is the one in the control row.
        desk = self.page("partner")
        desk.goto(f"/projects/{self.project_id}/tasks?status=blocked")
        expect(desk.locator(".ws-only")).to_contain_text("Only Blocked")
        region = desk.get_by_role("region", name=re.compile("^Blocked"))
        expect(region).to_contain_text("2")
        expect(region).to_contain_text(mine)
        expect(region).to_contain_text(theirs)
        desk.get_by_role("button", name="Mine", exact=True).click()
        self.assertIn("show=mine", desk.url)
        expect(region).not_to_contain_text(theirs)
        desk.get_by_role("button", name="Mine", exact=True).click()
        expect(desk.get_by_role("button", name="Mine", exact=True)).to_have_attribute("aria-pressed", "false")
        expect(region).to_contain_text(theirs)

        # A List of Doing, as the board's "more in the List" opens it.
        desk = self.page("partner")
        desk.goto(f"/projects/{self.project_id}/tasks?status=in_progress")
        expect(desk.locator(".ws-only")).to_contain_text("Only Doing")
        expect(desk.get_by_role("region", name=re.compile("^Doing"))).to_contain_text("Measure the lamp current")
        shot(desk, "tasks-desktop-1440-in-progress")

    # ---------------------------------------------------------------- author sides (F-026, #481)

    def assert_columns(self, page: Page, label: str) -> None:
        # Opening Details slides the pane; measure once it has settled.
        page.wait_for_function("""() => new Promise((resolve) => {
          const el = document.querySelector('.thread__in');
          const first = el.getBoundingClientRect().x;
          setTimeout(() => resolve(el.getBoundingClientRect().x === first), 250);
        })""")
        # One project conversation (UI116-1): the root is in the stream and its replies in the thread
        # beside it (over it on a phone). Own messages are right; all other authors are left.
        feed = page.locator(".thread__in").bounding_box()
        mine = page.locator(f"#message-{self.messages['finding']} > .message-bubble").bounding_box()
        theirs = page.locator(f"#message-{self.messages['pivot']} > .message-bubble").bounding_box()
        stream = page.locator(".project-convo__in").bounding_box()
        root = page.locator(f"#message-{self.messages['idea']} > .message-bubble").bounding_box()
        assert feed and mine and theirs and stream and root
        for key in ("finding", "pivot", "idea"):
            message = page.locator(f"#message-{self.messages[key]}")
            assert_author_column(self, message, page.viewport_size["width"], f"{label}: {key}")
            bubble = message.locator(":scope > .message-bubble").bounding_box()
            if key == "finding":
                # #529: an own message carries no author line; its bubble is the right-aligned edge (checked below).
                expect(message.locator(".project-convo__message-meta")).to_have_count(0)
            else:
                meta = message.locator(".project-convo__message-meta").bounding_box()
                self.assertAlmostEqual(bubble["x"], meta["x"], delta=1, msg=f"{label}: {key} starts at the author-name edge")
        edges = page.locator(".thread__list").evaluate("el => { const r = el.getBoundingClientRect(); return {left:r.left, right:r.right}; }")
        inset = 42 if page.viewport_size["width"] <= 680 else 44
        self.assertAlmostEqual(mine["x"] + mine["width"], edges["right"], delta=1, msg=f"{label}: own bubble is right-aligned (#529: no avatar column on own messages)")
        self.assertAlmostEqual(theirs["x"], edges["left"] + inset, delta=1, msg=f"{label}: other bubble is left-aligned")
        own_fill = page.locator(f"#message-{self.messages['finding']} > .message-bubble").evaluate("el => getComputedStyle(el).backgroundColor")
        other_fill = page.locator(f"#message-{self.messages['pivot']} > .message-bubble").evaluate("el => getComputedStyle(el).backgroundColor")
        self.assertNotEqual(own_fill, other_fill, f"{label}: the own-message treatment still distinguishes it")
        self.assertLessEqual(mine["x"] + mine["width"], feed["x"] + feed["width"] + 1, f"{label}: inside the pane")
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), page.viewport_size["width"], f"{label}: no sideways scroll")
        # Linked work and decisions stay inside their column and the viewport on both sides.
        for column, pane in ((".project-convo__in", stream), (".thread__in", feed)):
            # A task made from a message is its card: in the stream, and under its message in the thread (#1424, design L1059).
            chips = page.locator(f"{column} :is(.project-convo__message .ws-chip, .convo-notice__card)")
            self.assertGreater(chips.count(), 0, f"{label}: {column} has linked objects")
            for index in range(chips.count()):
                box = chips.nth(index).bounding_box()
                if box is None:
                    continue  # a card folded away with its run of notices
                self.assertGreaterEqual(box["x"], pane["x"] - 1, f"{label}: linked object {index} starts inside {column}")
                self.assertLessEqual(box["x"] + box["width"], pane["x"] + pane["width"] + 1, f"{label}: linked object {index} ends inside {column}")
                self.assertLessEqual(box["x"] + box["width"], page.viewport_size["width"], f"{label}: linked object {index} is not cut off")

    def test_09_messages_keep_the_full_avatar_on_the_authors_side_on_every_viewport(self) -> None:
        page = self.open_conversation("partner")
        expect(page.locator(f"#message-{self.messages['finding']}")).to_have_class(re.compile("is-mine"))
        expect(page.locator(f"#message-{self.messages['pivot']}")).not_to_have_class(re.compile("is-mine"))
        expect(page.locator(f"#message-{self.messages['idea']}")).not_to_have_class(re.compile("is-mine"))
        # Complete names and genuine own-message identity remain visible.
        expect(page.locator(f"#message-{self.messages['finding']}")).to_have_attribute("aria-label", "Your message")
        expect(page.locator(f"#message-{self.messages['idea']}")).to_contain_text("Ada Lind")
        self.assert_columns(page, "desktop")
        # Hover actions never cover the author or time on either side.
        for key in ("finding", "idea"):
            message = page.locator(f"#message-{self.messages[key]}")
            message.hover()
            acts = message.locator(".msg-acts").bounding_box()
            # A docked thread puts the actions in the bubble's top corner, over no text (#763 A4); elsewhere beside it.
            corner = message.evaluate("el => !!el.closest('.thread__feed') && el.closest('.thread__feed').clientWidth < 520")
            for part in (message.locator(".message-time"),) if corner else (message.locator(".message-bubble"), message.locator(".message-time")):
                box = part.bounding_box()
                assert acts and box
                apart = acts["x"] + acts["width"] <= box["x"] or box["x"] + box["width"] <= acts["x"] or acts["y"] + acts["height"] <= box["y"] or box["y"] + box["height"] <= acts["y"]
                self.assertTrue(apart, f"{key}: actions clear of the meta line")
            if corner:
                bubble = message.locator(".message-bubble").bounding_box()
                self.assertLessEqual(acts["y"] + acts["height"], bubble["y"] + 14, f"{key}: in the bubble's top corner")
        shot(page, "conversation-author-column-1440")
        # Details take the thread's place in the one panel, with the way back to the thread (#488).
        page.locator(f"#message-{self.messages['finding']}").get_by_role("button", name=re.compile(r"^Open task #\d+ ")).first.click()
        expect(page.locator("#details").locator(".wd[data-detail-kind='work']")).to_be_visible()
        page.locator("#details").get_by_role("button", name="Thread", exact=True).click()
        expect(page.locator("#details .thread__in")).to_be_visible()
        self.assert_columns(page, "after the way back from details")
        shot(page, "conversation-author-column-1440-details")
        phone = self.open_conversation("partner", phone=True)
        self.assert_columns(phone, "phone")
        shot(phone, "conversation-author-column-390")

    # ---------------------------------------------------------------- reading position (#136 AC-2)

    def test_10_each_task_view_keeps_its_reading_position(self) -> None:
        owner = self.page("owner")
        me = {"kind": "human", "id": PARTNER["id"]}
        for index in range(1, 46):
            self.api(owner, "POST", f"/api/v1/projects/{self.project_id}/work",
                     {"title": f"Blocked step {index:02d}: check the ToF bracket", "status": "blocked", "blocker": "parts", "owners": [me]}, status=201)
        page = self.page("partner", phone=True)
        page.goto(f"/projects/{self.project_id}/tasks?view=list")
        pane = page.locator(".pane-scroll").first
        expect(page.locator(".ws-task").filter(has_text="Blocked step 45")).to_have_count(1)
        pane.evaluate("(el) => { el.scrollTop = 850; }")
        page.wait_for_timeout(300)
        saved = pane.evaluate("(el) => el.scrollTop")
        self.assertGreater(saved, 600, "the list is long enough to scroll")
        # Through the Conversation tab and back through the Tasks tab.
        view_tab(page, "Conversation", tap=True)
        expect(page.locator(".project-convo__message-list")).to_be_visible()
        view_tab(page, "Tasks", tap=True)
        expect(page.locator(".ws-task").first).to_be_visible()
        page.wait_for_timeout(300)
        self.assertLess(abs(page.locator(".pane-scroll").first.evaluate("(el) => el.scrollTop") - saved), 8, "the Tasks tab returns to the same reading position")
        # Mine on and off in the one control row (#868), pressed directly (no automatic scrolling into view).
        mine = page.locator(".tb-bar").get_by_role("button", name="Mine", exact=True)
        mine.evaluate("(button) => button.click()")
        page.wait_for_timeout(300)
        mine.evaluate("(button) => button.click()")
        page.wait_for_timeout(300)
        self.assertLess(abs(page.locator(".pane-scroll").first.evaluate("(el) => el.scrollTop") - saved), 8, "switching views keeps each view's position")

if __name__ == "__main__":
    unittest.main()
