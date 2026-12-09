"""Browser journey: a person's agent takes a task assigned to its owner (#856, F-036 AG-5; #904).

Runs with the other tests/ui journeys through scripts/check_ui.sh, whose stack is composed with the TEST-ONLY switch
`FLUX_TEST_PERSONAL_RUNS=anthropic-mock`: every person has a fixture key connection and the real worker sends runs through the
real `@flux/agent-runtime` Anthropic adapter to `tests/ui/anthropic_mock.py`. Nothing here calls a model; no test is a provider,
billing or compatibility pass.

The journey: Ada assigns Kai a task. Kai gives it to his agent with the task's Owners field (the only way since #1419: no setting
does it by itself), so his agent takes it, says it is on it, works, writes its report in the task and, with Ask me first off, marks
it Done. With Ask me first on it hands the task back to Kai instead. The Owners field offers a person's own agents and nobody else's.
"""

from __future__ import annotations

import json
import os
import re
import time
import unittest
import urllib.request
import uuid

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder

MOCK = os.environ.get("FLUX_ANTHROPIC_MOCK_URL", "http://127.0.0.1:8090")
UI_BROWSER = os.environ.get("FLUX_UI_BROWSER", "chromium")
PASSWORD = "an agent that takes my tasks"
STAMP = int(time.time() * 1000)
ADA = {"name": "Ada Kowalska", "email": f"ada.takes+{STAMP}@example.test"}
KAI = {"name": "Kai Lund", "email": f"kai.takes+{STAMP}@example.test"}
REPORT = "I compared the last 40 readings with the sensor log. The wiring is the problem, not the level."


def mock(path: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(f"{MOCK}{path}", data=data, method="POST" if body is not None else "GET", headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.loads(response.read())


class AgentTakesTask(unittest.TestCase):
    """Tests run in name order and share two accounts and one space."""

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
        mock("/__script", {"reset": True})

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def context(self, who: str | None, phone: bool = False) -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "viewport": DESKTOP, "device_scale_factor": 1}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        if who and who in self.states:
            options["storage_state"] = self.states[who]
        context = self.browser.new_context(service_workers="block", **options)
        self.addCleanup(context.close)
        return context

    def page(self, who: str | None, phone: bool = False) -> Page:
        page = self.context(who, phone).new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None, headers: dict | None = None) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def task(self, page: Page, title: str, owner_id: str | None) -> dict:
        body: dict = {"title": title}
        if owner_id:
            body["owners"] = [{"kind": "human", "id": owner_id}]
        return self.api(page, "POST", f"/api/v1/projects/{self.ids['project']}/work", body, status=201)

    def give(self, task: dict) -> dict:
        """Kai gives a task he was assigned to his agent with its Owner field (#1419), as the Owner menu does."""
        return self.api(self.page("kai"), "PATCH", f"/api/v1/work/{task['id']}", {"owners": [{"kind": "agent", "id": self.ids["agent"]}]},
                        status=200, headers={"if-match": f"\"{task['version']}\""})

    def agent_line(self, page: Page, work: str, wanted: str, timeout: float = 60) -> dict:
        """The agent's state on a task, read until it is the wanted line (the worker is real, so it takes a moment)."""
        deadline = time.time() + timeout
        state: dict = {}
        while time.time() < deadline:
            state = self.api(page, "GET", f"/api/v1/work/{work}/agent", status=200)
            if state.get("line") == wanted:
                return state
            page.wait_for_timeout(500)
        self.fail(f"the agent never reached {wanted!r} on the task; last state {state}")

    def open_task(self, who: str, work: str) -> Page:
        page = self.page(who)
        page.goto(f"/projects/{self.ids['project']}/tasks?open=work:{work}")
        expect(page.get_by_role("complementary", name="Details")).to_be_visible()
        return page

    # ---------------------------------------------------------------- setup

    def test_01_two_people_share_a_space_and_kai_has_an_agent(self) -> None:
        for key, person in (("ada", ADA), ("kai", KAI)):
            page = self.page(None)
            page.goto("/sign-up")
            page.get_by_label("Name").fill(person["name"])
            page.get_by_label("Email").fill(person["email"])
            page.get_by_label("Password").fill(PASSWORD)
            page.get_by_role("button", name="Create account").click()
            expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
            type(self).states[key] = page.context.storage_state()
            person["id"] = self.api(page, "GET", "/api/v1/me", status=200)["user"]["id"]
        ada = self.page("ada")
        ws = self.api(ada, "POST", "/api/v1/workspaces", {"name": "Garden sensors"}, status=201)
        self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/members", {"email": KAI["email"], "role": "member"}, status=201)
        project = self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Rain barrel monitor", "visibility": "workspace"}, status=201)
        kai = self.page("kai")
        agent = self.api(kai, "POST", f"/api/v1/workspaces/{ws['id']}/agents", {"name": "Planner", "owner": "self"}, status=201)
        pick = self.api(kai, "GET", "/api/v1/personal-assistant/model", status=200)["default"]
        self.api(kai, "POST", "/api/v1/my-agents", {"agentId": agent["id"], "connection": pick["connection"], "model": pick["model"]}, status=201)
        type(self).ids = {"workspace": ws["id"], "project": project["id"], "agent": agent["id"]}

    # ---------------------------------------------------------------- #904: the Owners field offers your own agents only

    def test_02_the_owner_field_offers_only_your_own_agents(self) -> None:
        task = self.task(self.page("ada"), "Which sensor reads full?", None)
        type(self).ids["first"] = task["id"]
        for who, expected in (("ada", 0), ("kai", 1)):
            page = self.open_task(who, task["id"])
            panel = page.get_by_role("complementary", name="Details")
            panel.get_by_role("button", name="Add an owner").click()
            menu = page.get_by_role("menu", name="Add an owner")
            expect(menu).to_contain_text("People")
            self.assertEqual(menu.get_by_role("menuitem", name=re.compile(r"Planner")).count(), expected, f"{who}'s Owner choices")
        # Ada cannot give it to Kai's agent by the API either: she reaches it through Kai.
        refused = self.api(self.page("ada"), "PATCH", f"/api/v1/work/{task['id']}", {"owners": [{"kind": "agent", "id": self.ids["agent"]}]},
                           status=422, headers={"if-match": f"\"{task['version']}\""})
        self.assertEqual(refused["code"], "OWNER_NOT_YOUR_AGENT")

    # ---------------------------------------------------------------- no setting gives tasks away (#1419)

    def test_03_settings_ai_has_no_rule_that_gives_assigned_tasks_away(self) -> None:
        page = self.page("kai")
        page.goto("/settings/agents")
        expect(page.get_by_role("heading", name="Your agents")).to_be_visible()
        expect(page.locator("[data-task-taking]")).to_have_count(0)
        expect(page.get_by_text("When someone assigns a task to me")).to_have_count(0)
        expect(page.get_by_role("heading", name="How your AI works")).to_have_count(0)
        self.api(page, "GET", "/api/v1/me/task-taking", status=404)

    # ---------------------------------------------------------------- the journey: assigned, taken, worked, reported, Done

    def test_04_ada_assigns_kai_a_task_and_he_gives_it_to_his_agent_which_does_it(self) -> None:
        mock("/__script", {"reset": True, "text": REPORT})
        ada = self.page("ada")
        task = self.task(ada, "Calibrate the overflow sensor", KAI["id"])
        type(self).ids["task"] = task["id"]
        type(self).ids["number"] = str(task["number"])
        # Assigned to Kai, it stays with Kai: nothing starts until he gives it to Planner with the Owner field, where everyone sees it.
        kai = self.open_task("kai", task["id"])
        kai.wait_for_timeout(1500)
        self.assertEqual(self.api(kai, "GET", f"/api/v1/work/{task['id']}", status=200)["owners"][0]["kind"], "human")
        panel = kai.get_by_role("complementary", name="Details")
        # He adds Planner beside himself (#1669): the agent among the owners holds the task and works on it.
        panel.get_by_role("button", name="Add an owner").click()
        kai.get_by_role("menu", name="Add an owner").get_by_role("menuitem", name=re.compile(r"Planner")).click()
        state = self.agent_line(self.page("kai"), task["id"], "done")
        self.assertEqual(state["agent"]["name"], "Planner")
        # The task is the agent's, Doing became Done, and Kai is told in the task: the agent's words and one plain line.
        page = self.open_task("kai", task["id"])
        panel = page.get_by_role("complementary", name="Details")
        # Done is said once, by the history line, for every reader (personas-26, #856): Kai's carries his Undo.
        expect(panel.locator("[data-agent-line]")).to_have_count(0)
        done_line = panel.get_by_role("list", name="Task activity").locator("li").filter(has_text=re.compile(r"marked it done"))
        expect(done_line).to_have_count(1)
        expect(panel.get_by_text(re.compile(r"marked (it )?done", re.I))).to_have_count(1)
        expect(done_line.get_by_role("button", name="Undo")).to_have_count(1)
        kai_text = re.sub(r"\s*Undo\s*$", "", done_line.inner_text().strip())
        expect(panel.locator(".wd-act__item--message").filter(has_text="Got it, I'm on it.")).to_be_visible()
        expect(panel.locator(".wd-act__item--message").filter(has_text="the wiring is the problem")).to_be_visible()
        expect(panel.get_by_text("Planner").first).to_be_visible()
        # Ada reads the same one line, without the Undo, which is the agent's owner's.
        ada_view = self.open_task("ada", task["id"])
        ada_panel = ada_view.get_by_role("complementary", name="Details")
        ada_line = ada_panel.get_by_role("list", name="Task activity").locator("li").filter(has_text=re.compile(r"marked it done"))
        expect(ada_line).to_have_count(1)
        expect(ada_panel.get_by_text(re.compile(r"marked (it )?done", re.I))).to_have_count(1)
        expect(ada_panel.locator("[data-agent-line]")).to_have_count(0)
        expect(ada_line.get_by_role("button", name="Undo")).to_have_count(0)
        self.assertEqual(ada_line.inner_text().strip(), kai_text, "the same words for every reader")
        self.assertEqual(self.api(ada, "GET", f"/api/v1/work/{task['id']}", status=200)["status"], "done")
        # Train 37 row 24: the conversation's lines name the agent "Kai's Planner", with the space before the dot (an inline-block part
        # dropped it: "Planner· Kai's agent"). innerText is the text as drawn.
        talk = self.api(ada, "GET", f"/api/v1/work/{task['id']}/discussion", status=200)
        stream = self.page("ada")
        stream.goto(f"/projects/{self.ids['project']}/conversations/{talk['conversationId']}")
        label = stream.locator(":is(.project-convo__message-meta, .thread__root-meta) .agent-id__label").filter(has_text="Planner").first
        expect(label).to_be_visible(timeout=20000)
        self.assertEqual(" ".join(label.inner_text().split()), "Kai's Planner")

    def test_04a_the_report_waits_in_the_agents_chat_with_an_unread_dot_and_never_in_the_inbox(self) -> None:
        """#919: when the run ends, one line in the agent's private chat; the agent's name is bold in the sidebar and in Messages until Kai opens
        it, as every unread conversation (#1424 decision 10)."""
        kai = self.page("kai")
        agent = self.ids["agent"]
        unread = re.compile(r"\bis-unread\b")
        kai.goto("/")
        expect(kai.locator(f".side__agent[data-agent='{agent}']")).to_have_class(unread)
        kai.goto("/dm")
        row = kai.locator(f".dm-index [data-agent='{agent}']")
        expect(row).to_have_class(unread)
        shot(kai, "919-agent-report-unread-messages-1440")
        # Reports never go to the Inbox.
        inbox = self.api(kai, "GET", "/api/v1/inbox", status=200)
        self.assertEqual([item for item in inbox["items"] if "Done:" in f"{item['title']} {item['body']}"], [])
        row.click()
        line = kai.locator("[data-chat-agent][data-run-id]").filter(has_text=f"Done: #{self.ids['number']} Calibrate the overflow sensor")
        expect(line).to_be_visible()
        # The agent's own words and the task chip are above the muted change line (mockup AgentReports).
        expect(line).to_contain_text("wiring is the problem")
        expect(line.get_by_role("link", name=re.compile(rf"^#{self.ids['number']} Calibrate the overflow sensor"))).to_be_visible()
        # The run changed nothing but its own reply in the task's thread, which is no part of an Undo: no count and no Undo.
        expect(line.locator(".agc__line")).not_to_contain_text("change")
        expect(line.get_by_role("button", name="Undo")).to_have_count(0)
        shot(kai, "919-agent-report-line-1440")
        # Opening the chat read it: not bold in Messages, nor in the sidebar.
        kai.goto("/dm")
        expect(kai.locator(f".dm-index [data-agent='{agent}']")).not_to_have_class(unread)
        expect(kai.locator(f".side__agent[data-agent='{agent}']")).not_to_have_class(unread)

    def test_05_undo_takes_it_back_to_kai_and_reopens_it(self) -> None:
        page = self.open_task("kai", self.ids["task"])
        panel = page.get_by_role("complementary", name="Details")
        done_line = panel.get_by_role("list", name="Task activity").locator("li").filter(has_text=re.compile(r"marked it done"))
        done_line.get_by_role("button", name="Undo").click()
        expect(panel.get_by_role("list", name="Task activity").get_by_role("button", name="Undo")).to_have_count(0)
        task = self.api(page, "GET", f"/api/v1/work/{self.ids['task']}", status=200)
        self.assertEqual((task["status"], task["owners"][0]["id"]), ("in_progress", KAI["id"]), "reopened and back with Kai, and not taken again")
        page.wait_for_timeout(1500)
        self.assertEqual(self.api(page, "GET", f"/api/v1/work/{self.ids['task']}", status=200)["owners"][0]["kind"], "human")

    def test_05a_a_new_page_is_a_change_and_undo_on_the_done_line_says_the_task_is_back(self) -> None:
        """v0.2.1 real-model gate rows 10, 15, 17: the run's only change is a new Wiki page. The chat's Done line counts it with Undo, and its
        Undo takes the page and the Done back and says "#N is back with you"."""
        mock("/__script", {"reset": True, "text": "Wrote the plan as a Wiki page.",
                           "tool": {"name": "flux_create_doc", "input": {"clientCommandId": str(uuid.uuid4()), "doc": {"title": "Shift plan", "body": "Two half-shifts."}}}})
        task = self.task(self.page("ada"), "Draft the shift plan", KAI["id"])
        self.give(task)
        self.agent_line(self.page("kai"), task["id"], "done")
        kai = self.page("kai")
        kai.goto("/dm")
        kai.locator(f".dm-index [data-agent='{self.ids['agent']}']").click()
        line = kai.locator("[data-chat-agent][data-run-id]").filter(has_text=f"Done: #{task['number']} Draft the shift plan")
        expect(line.locator(".agc__line")).to_contain_text(f"Done: #{task['number']} Draft the shift plan · 1 change")
        line.get_by_role("button", name="Undo").click()
        expect(line.locator(".agc__line-note")).to_have_text(f"Undid 1 change. #{task['number']} is back with you")
        expect(line.locator(".agc__line")).to_contain_text("Undone by you")
        shot(kai, "agent-chat-done-undo-back-1440")
        current = self.api(kai, "GET", f"/api/v1/work/{task['id']}", status=200)
        self.assertEqual((current["status"], current["owners"][0]["id"]), ("in_progress", KAI["id"]))

    # ---------------------------------------------------------------- Ask me first: handed back to check

    def test_06_with_ask_me_first_the_task_comes_back_to_check(self) -> None:
        kai = self.page("kai")
        mine = next(item for item in self.api(kai, "GET", "/api/v1/my-agents", status=200)["items"] if item["id"] == self.ids["agent"])
        self.api(kai, "PATCH", f"/api/v1/agent-connections/{mine['connectionId']}", {"mayDo": "ask"}, status=200)
        mock("/__script", {"reset": True, "text": REPORT})
        task = self.task(self.page("ada"), "Re-check the south barrel wiring", KAI["id"])
        self.give(task)
        state = self.agent_line(kai, task["id"], "handed_back")
        self.assertEqual(state["text"], "Back with you to check")
        current = self.api(kai, "GET", f"/api/v1/work/{task['id']}", status=200)
        self.assertEqual((current["status"], current["owners"][0]["kind"], current["owners"][0]["id"]), ("in_progress", "human", KAI["id"]))
        page = self.open_task("kai", task["id"])
        expect(page.get_by_role("complementary", name="Details").locator(".wd-act__item--message").filter(has_text="the wiring is the problem")).to_be_visible()
        # AG-7: the hand-back reaches Kai's Inbox as one item for the run (and a notification), not silently.
        deadline = time.time() + 30
        items: list[dict] = []
        while time.time() < deadline and not items:
            items = [item for item in self.api(kai, "GET", "/api/v1/inbox?limit=50", status=200)["items"] if "ready for you to check" in item["title"] and "Re-check the south barrel wiring" in item["title"]]
            page.wait_for_timeout(300)
        self.assertEqual(len(items), 1, "one Inbox item for the run")
        # Mockup AgentStates 8: "Mark done" closes it from the line once it is checked.
        line = page.get_by_role("complementary", name="Details").locator("[data-agent-line='handed_back']")
        expect(line).to_contain_text("Back with you to check")
        line.get_by_role("button", name="Mark done").click()
        expect(line).to_have_count(0)
        self.assertEqual(self.api(kai, "GET", f"/api/v1/work/{task['id']}", status=200)["status"], "done")

    def test_06a_after_the_last_approve_the_line_says_back_with_you_without_a_reload(self) -> None:
        """v0.2.1 real-model gate row 19: with Ask me first on, the run's two new tasks wait for Kai's OK. He approves one and skips the other
        (a Skip changes nothing in the space, so nothing else tells the panel): the line above the cards is read again, "Back with you to
        check", not "Waiting for your OK" until a reload."""
        kai = self.page("kai")
        mock("/__script", {"reset": True, "text": REPORT, "tool": [
            {"name": "flux_create_task", "input": {"clientCommandId": str(uuid.uuid4()), "task": {"title": "Get three print quotes"}}},
            {"name": "flux_create_task", "input": {"clientCommandId": str(uuid.uuid4()), "task": {"title": "Pick up the flyers on 10 April"}}}]})
        task = self.task(self.page("ada"), "Plan the flyer print run", KAI["id"])
        self.give(task)
        self.agent_line(kai, task["id"], "waiting_for_ok")
        # The run has ended and handed the task back with both changes waiting.
        deadline = time.time() + 60
        while time.time() < deadline and self.api(kai, "GET", f"/api/v1/work/{task['id']}", status=200)["owners"][0]["kind"] != "human":
            kai.wait_for_timeout(500)
        page = self.open_task("kai", task["id"])
        panel = page.get_by_role("complementary", name="Details")
        expect(panel.locator("[data-agent-line='waiting_for_ok']")).to_contain_text("Waiting for your OK")
        cards = panel.locator(".assistant-waiting__card")
        expect(cards).to_have_count(2)
        cards.filter(has_text="Get three print quotes").get_by_role("button", name="Approve").click()
        expect(cards).to_have_count(1)
        expect(panel.locator("[data-agent-line='waiting_for_ok']")).to_contain_text("Waiting for your OK")
        cards.filter(has_text="Pick up the flyers on 10 April").get_by_role("button", name="Skip").click()
        expect(cards).to_have_count(0)
        expect(panel.locator("[data-agent-line='handed_back']")).to_contain_text("Back with you to check")
        expect(panel.locator("[data-agent-line='waiting_for_ok']")).to_have_count(0)

    # ---------------------------------------------------------------- a task assigned to a person stays with them

    def test_07_a_task_assigned_to_kai_starts_nothing(self) -> None:
        kai = self.page("kai")
        runs_before = len(self.api(kai, "GET", "/api/v1/assistant-runs?limit=50", status=200)["items"])
        task = self.task(self.page("ada"), "Order six capacitive probes", KAI["id"])
        self.page("kai").wait_for_timeout(2500)
        self.assertEqual(self.api(kai, "GET", f"/api/v1/work/{task['id']}", status=200)["owners"][0]["kind"], "human")
        self.assertEqual(len(self.api(kai, "GET", "/api/v1/assistant-runs?limit=50", status=200)["items"]), runs_before, "no run was made")
        self.assertEqual(self.api(kai, "GET", f"/api/v1/work/{task['id']}/agent", status=200)["line"], None)


    # ---------------------------------------------------------------- Stop: the owner or a space admin, and the owner is told who

    def test_08_a_space_admin_stops_the_agent_and_the_owner_is_told_who(self) -> None:
        kai = self.page("kai")
        mock("/__script", {"reset": True, "text": REPORT, "delay": 20})
        task = self.task(self.page("ada"), "Weigh the full barrel on Thursday", KAI["id"])
        self.give(task)
        self.agent_line(kai, task["id"], "working")
        # One card for the one run, on the computer's sidebar and the phone's Home (v0.2.1 release gate, M18/M41): it names the agent and the
        # task and has Stop; no second card calls the agent "not signed in yet", and none says "Your assistant · writing an answer".
        for phone in (False, True):
            home = self.page("kai", phone)
            home.goto("/")
            card = home.locator("[data-ai-surface='working-assistant']")
            expect(card).to_have_count(1)
            expect(card).to_have_attribute("aria-label", f"Planner · Working on #{task['number']} · Weigh the full barrel on Thursday")
            expect(card.get_by_role("button", name="Stop Planner")).to_be_visible()
            expect(home.locator("[data-ai-surface='working-agent']")).to_have_count(0)
            expect(home.get_by_text("not signed in yet")).to_have_count(0)
        # Ada owns the space: she may stop Kai's agent, though she may not prompt it.
        page = self.open_task("ada", task["id"])
        line = page.get_by_role("complementary", name="Details").locator("[data-agent-line='working']")
        line.get_by_role("button", name="Stop").click()
        state = self.agent_line(kai, task["id"], "stopped")
        self.assertEqual(state["text"], "Stopped by Ada Kowalska · the task is back with you")
        self.assertEqual(state["stoppedBy"]["id"], ADA["id"])
        current = self.api(kai, "GET", f"/api/v1/work/{task['id']}", status=200)
        self.assertEqual((current["owners"][0]["kind"], current["owners"][0]["id"]), ("human", KAI["id"]), "back with Kai, and not taken again")
        mock("/__script", {"reset": True})
        page.wait_for_timeout(1500)
        self.assertEqual(self.api(kai, "GET", f"/api/v1/work/{task['id']}", status=200)["owners"][0]["kind"], "human")
        view = self.open_task("kai", task["id"])
        expect(view.get_by_role("complementary", name="Details").locator(".wd-act__item--message").filter(has_text="Stopped.")).to_be_visible()
        expect(view.get_by_role("complementary", name="Details").locator(".wd-act__item--message").filter(has_text="Stopped by")).to_have_count(0)
        # Round 15 ai P3: the agent's own line no longer names who stopped it ("Stopped by Marek Zieliński." to Marek, without "(you)"): the history line does.
        # The history says a stop, not a take or a finish (v0.2.1 release gate, M21), to each reader in their words.
        history = view.get_by_role("complementary", name="Details").get_by_role("list", name="Task activity")
        # The owner is named by the full name, the reader with "(you)" (F-026 "Naming people", personas-33).
        expect(history).to_contain_text(f"stopped Kai's Planner; the task is back with {KAI['name']} (you)")
        expect(history).not_to_contain_text("its agent finished")
        ada_view = self.open_task("ada", task["id"])
        expect(ada_view.get_by_role("complementary", name="Details").get_by_role("list", name="Task activity")).to_contain_text("stopped Kai's Planner; the task is back with Kai")
        # #919: the stop is reported to the agent's chat too, by name.
        lines = self.api(kai, "GET", f"/api/v1/agent-chats/{self.ids['agent']}/messages", status=200)["items"]
        self.assertIn(f"Stopped by Ada Kowalska: #{task['number']} Weigh the full barrel on Thursday", [line["body"] for line in lines])

    # ---------------------------------------------------------------- failed: Try again, or Take it back

    def test_09_a_failed_run_keeps_the_task_and_its_owner_tries_again(self) -> None:
        kai = self.page("kai")
        mine = next(item for item in self.api(kai, "GET", "/api/v1/my-agents", status=200)["items"] if item["id"] == self.ids["agent"])
        self.api(kai, "PATCH", f"/api/v1/agent-connections/{mine['connectionId']}", {"mayDo": "act"}, status=200)
        mock("/__script", {"reset": True, "status": 500})
        task = self.task(self.page("ada"), "Re-check the north barrel", KAI["id"])
        self.give(task)
        state = self.agent_line(kai, task["id"], "failed")
        self.assertEqual((state["canTryAgain"], state["canTakeBack"]), (True, True))
        self.assertEqual(self.api(self.page("ada"), "GET", f"/api/v1/work/{task['id']}/agent", status=200)["canTryAgain"], False, "only the owner tries again")
        mock("/__script", {"reset": True, "text": REPORT})
        page = self.open_task("kai", task["id"])
        line = page.get_by_role("complementary", name="Details").locator("[data-agent-line='failed']")
        expect(line).to_contain_text("Couldn't finish")
        line.get_by_role("button", name="Try again").click()
        self.agent_line(kai, task["id"], "done")


if __name__ == "__main__":
    unittest.main()
