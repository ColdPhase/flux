"""Browser tests for stopping a working agent and for an agent's question with ready-made answers (F-026 S13, S14; #347).

Ada manages a project with Jonas (a contributor). Her "Claude Code agent" works on a task. Stop is offered to who the server lets
stop it (a manager, the agent's owner, the task's creator) and ends the hold for real: the test reads the task back. The question card
is drawn under a real agent-style message; the question read and the answer are stubbed here because a question can only be asked over
an MCP bearer (the real asking, notifying and answering is covered by tests/app/agent-stop-questions.test.ts).
"""

from __future__ import annotations

import json
import re
import time
import unittest

from playwright.sync_api import Browser, BrowserContext, Page, Route, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, shot as save_shot, start_forwarder

PASSWORD = "stop it before it goes on"
STAMP = int(time.time() * 1000)
ADA = {"name": "Ada Kowalska", "email": f"ada.stop+{STAMP}@example.test"}
JONAS = {"name": "Jonas Berg", "email": f"jonas.stop+{STAMP}@example.test"}


def shot(page: Page, name: str) -> None:
    save_shot(page, name if UI_BROWSER == "chromium" else f"{name}-{UI_BROWSER}")


class StopAndQuestions(unittest.TestCase):
    """Tests run in name order and share two accounts, one project, an agent and its tasks."""

    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    ids: dict[str, str] = {}
    question: dict = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        if cls.browser.browser_type.name != UI_BROWSER:
            raise AssertionError(f"Expected {UI_BROWSER}, launched {cls.browser.browser_type.name}")
        print(f"\n  Stop/questions browser: {cls.browser.browser_type.name}")
        expect.set_options(timeout=8000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def context(self, who: str | None, *, phone: bool = False, scheme: str = "light") -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": scheme, "locale": "en-GB", "timezone_id": "Europe/Warsaw", "service_workers": "block"}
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

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None) -> dict | list:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json"},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def task(self, key: str) -> dict:
        return self.api(self.page("ada"), "GET", f"/api/v1/work/{self.ids[key]}", status=200)

    def new_working_task(self, title: str, key: str) -> None:
        made = self.api(self.page("ada"), "POST", f"/api/v1/projects/{self.ids['project']}/work",
                        {"title": title, "status": "in_progress", "owners": [{"kind": "agent", "id": self.ids["agent"]}]}, status=201)
        type(self).ids = {**self.ids, key: made["id"]}

    def test_01_a_project_with_a_working_agent(self) -> None:
        for key, person in {"ada": ADA, "jonas": JONAS}.items():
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
        ws = self.api(ada, "POST", "/api/v1/workspaces", {"name": "Community garden"}, status=201)
        self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/members", {"email": JONAS["email"], "role": "member"}, status=201)
        project = self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Garden sensors", "visibility": "restricted"}, status=201)
        pid = project["id"]
        self.api(ada, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": JONAS["id"]}, "role": "contributor"}, status=201)
        agent = self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/agents", {"name": "Claude Code agent", "owner": "self"}, status=201)["id"]
        self.api(ada, "POST", "/api/v1/integration/agent-connections", {"agentId": agent, "name": "Desk laptop", "clientDesignation": "claude_code"}, status=201)
        type(self).ids = {"workspace": ws["id"], "project": pid, "agent": agent}
        self.new_working_task("Calibrate the probes at two soil depths", "first")

    def test_03_the_sidebar_card_shows_the_working_agent_and_stops_it(self) -> None:
        page = self.page("ada")
        def live_but_handed(route: Route) -> None:
            response = route.fetch()
            payload = response.json()
            # A current client session does not make a native held task currentWork without a live unit claim.
            for item in payload["items"]:
                item.update(online=True, signedIn=True, working=False)
            route.fulfill(response=response, json=payload)

        page.route("**/api/v1/working-agents", live_but_handed)
        page.goto("/")
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        card = page.locator(".agentlive--agent")
        expect(card).to_have_count(1)
        expect(card).to_contain_text("Claude Code agent")
        expect(card).to_have_attribute("aria-label", "Claude Code agent · Has #1 · Calibrate the probes at two soil depths")
        expect(card).to_contain_text("Has #1")
        expect(card).not_to_contain_text("working on")
        expect(card.locator("[data-expression]")).to_have_attribute("data-expression", "idle")
        expect(card.get_by_role("button", name="Stop Claude Code agent")).to_be_visible()
        shot(page, "stop-sidebar-card")
        card.get_by_role("button", name="Stop Claude Code agent").click()
        expect(page.get_by_text("Stopped Claude Code agent on #1")).to_be_visible()
        expect(card).to_have_count(0)
        task = self.task("first")
        self.assertEqual(task["owners"], [])
        self.assertEqual(task["status"], "open")
        stops = self.api(page, "GET", f"/api/v1/projects/{self.ids['project']}/agent-stops", status=200)["stops"]
        self.assertEqual([(s["taskNumber"], s["stoppedBy"]["name"]) for s in stops], [(1, ADA["name"])])

    def route_question(self, page: Page, *, asked: str, message_id: str, conversation_id: str) -> list[dict]:
        """Stubs the question read (its own and the conversation view's) and the answer; returns the answers the page sent."""
        sent: list[dict] = []
        pid = self.ids["project"]
        state = {"answer": None}

        def question() -> dict:
            return {"id": "00000000-0000-4000-8000-000000000347", "projectId": pid, "conversationId": conversation_id, "messageId": message_id,
                    "taskId": None, "agent": {"id": self.ids["agent"], "name": "Claude Code agent"}, "askedUserId": asked,
                    "question": "Should the offsets be per bed, or one value for all six?", "options": ["Per bed", "One value"],
                    "createdAt": "2026-10-08T10:00:00.000Z", "answer": state["answer"]}

        def read(route: Route) -> None:
            route.fulfill(status=200, content_type="application/json", body=json.dumps({"projectId": pid, "questions": [question()]}))

        def answer(route: Route) -> None:
            body = json.loads(route.request.post_data or "{}")
            sent.append(body)
            text = body.get("text") or ["Per bed", "One value"][body["optionIndex"]]
            state["answer"] = {"optionIndex": body.get("optionIndex"), "text": text, "by": {"id": JONAS["id"], "name": JONAS["name"]},
                               "messageId": message_id, "at": "2026-10-08T10:01:00.000Z"}
            route.fulfill(status=200, content_type="application/json", body=json.dumps(question()))

        def view(route: Route) -> None:
            # The conversation's first read carries its questions (#1109): the stub's question stands in them there too.
            response = route.fetch()
            body = response.json()
            body["agentQuestions"] = {"projectId": pid, "questions": [question()]}
            route.fulfill(response=response, json=body)

        page.route(re.compile(r".*/api/v1/projects/[^/]+/agent-questions$"), read)
        page.route(re.compile(r".*/api/v1/projects/[^/]+/conversation-view$"), view)
        page.route(re.compile(r".*/api/v1/agent-questions/[^/]+/answer$"), answer)
        return sent

    def test_07_a_question_is_a_card_with_ready_answers_for_the_person_asked(self) -> None:
        ada = self.page("ada")
        pid = self.ids["project"]
        conversation = self.api(ada, "POST", f"/api/v1/projects/{pid}/conversations",
                                {"body": "Should the offsets be per bed, or one value for all six?\n\n1. Per bed\n2. One value", "clientMessageId": "00000000-0000-4000-8000-0000000003a1"}, status=201)
        message_id, conversation_id = conversation["messages"][0]["id"], conversation["id"]
        type(self).question = {"message": message_id, "conversation": conversation_id}
        for scheme in ("light", "dark"):
            page = self.page("jonas", scheme=scheme)
            sent = self.route_question(page, asked=JONAS["id"], message_id=message_id, conversation_id=conversation_id)
            page.goto(f"/projects/{pid}/conversations/{conversation_id}")
            card = page.locator(".qcard").first
            expect(card).to_be_visible()
            expect(card).to_contain_text("Should the offsets be per bed, or one value for all six?")
            options = card.get_by_role("group", name="Ready answers")
            expect(options.get_by_role("button", name="Per bed")).to_be_visible()
            expect(options.get_by_role("button", name="One value")).to_be_visible()
            shot(page, f"question-card-desktop-{scheme}")
            if scheme == "light":
                options.get_by_role("button", name="One value").click()
                expect(card).to_have_attribute("data-state", "answered")
                expect(card).to_contain_text("One value")
                # The reader is named by their full name with "(you)", never "You" alone (F-026 "Naming people", personas-33).
                expect(card.locator(".qcard__by")).to_contain_text(f"{JONAS['name']} (you)")
                self.assertEqual(sent, [{"optionIndex": 1}])
                expect(card.get_by_role("button", name="Per bed")).to_have_count(0)
                shot(page, "question-answered-desktop")

    def test_08_everyone_else_sees_the_question_without_buttons_and_free_words_work_on_the_phone(self) -> None:
        pid = self.ids["project"]
        message_id, conversation_id = self.question["message"], self.question["conversation"]
        ada = self.page("ada")
        self.route_question(ada, asked=JONAS["id"], message_id=message_id, conversation_id=conversation_id)
        ada.goto(f"/projects/{pid}/conversations/{conversation_id}")
        card = ada.locator(".qcard").first
        expect(card).to_contain_text("Waiting for the person asked to answer.")
        expect(card.get_by_role("button")).to_have_count(0)
        # #347 review finding 2: the answers offered stay readable for a teammate, listed without buttons.
        offered = card.get_by_role("list", name="Answers offered")
        expect(offered).to_contain_text("Per bed")
        expect(offered).to_contain_text("One value")
        phone = self.page("jonas", phone=True)
        sent = self.route_question(phone, asked=JONAS["id"], message_id=message_id, conversation_id=conversation_id)
        phone.goto(f"/projects/{pid}/conversations/{conversation_id}")
        # On a phone the thread opens as a sheet over the stream: the card to use is the sheet's.
        card = phone.locator("#thread .qcard")
        expect(card).to_be_visible()
        # AC-3/4: an open project conversation is a focused phone surface, not the persistent Main places capsule or a row of chips: the
        # views are the underline tabs in the header (#873, #1239).
        expect(phone.get_by_role("navigation", name="Main places")).to_have_count(0)
        expect(phone.locator("header.phead").get_by_role("navigation", name="Space views")).to_be_visible()
        expect(phone.locator(".views--project")).to_have_count(0)
        overflow = phone.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
        self.assertLessEqual(overflow, 0, "no horizontal page scroll at 390px")
        for name in ("Per bed", "One value", "Reply in your own words"):
            box = card.get_by_role("button", name=name).bounding_box()
            assert box
            self.assertGreaterEqual(box["height"], 44, f"{name} is a touch target")
        shot(phone, "question-card-phone")
        card.get_by_role("button", name="Reply in your own words").tap()
        card.get_by_label("Your answer").fill("Per bed, but start with the north one")
        card.get_by_role("button", name="Send").tap()
        expect(card).to_have_attribute("data-state", "answered")
        self.assertEqual(sent, [{"text": "Per bed, but start with the north one"}])


    def test_09_home_lists_the_working_agent_with_stop_at_every_width(self) -> None:
        """AC-3: the working agent and its Stop are on Home at every width, listed once: on the computer in the sidebar card,
        which keeps its place on Home as everywhere (Spokój rule 7, #763 NV-2); on the phone, with no sidebar, in Home's own list."""
        title = "Log the soil moisture at dawn"
        self.new_working_task(title, "fourth")
        number = self.task("fourth")["number"]
        for phone in (False, True):
            page = self.page("ada", phone=phone)
            page.goto("/")
            expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
            home = page.get_by_role("region", name="Your agents working now") if phone else page.locator("aside.app__side")
            if not phone:
                expect(page.get_by_role("region", name="Your agents working now")).to_have_count(0)
            # The fixture's agent is not signed in, so Home says it holds the task (#347 N12), not the task's title.
            expect(home.locator(".agentlive--agent")).to_contain_text(f"Has #{number} · not signed in yet")
            expect(page.locator(".agentlive--agent")).to_have_count(1)
            stop = home.get_by_role("button", name="Stop Claude Code agent")
            expect(stop).to_be_visible()
            if phone:
                overflow = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
                self.assertLessEqual(overflow, 0, "no horizontal page scroll at 390px")
                box = stop.bounding_box()
                assert box
                self.assertGreaterEqual(box["height"], 44)
                self.assertGreaterEqual(box["width"], 44)
                shot(page, "stop-home-phone")
                stop.tap()
            else:
                shot(page, "stop-home-desktop")
                stop.click()
            expect(page.get_by_text(f"Stopped Claude Code agent on #{number}")).to_be_visible()
            expect(page.locator(".agentlive--agent")).to_have_count(0)
            self.assertEqual(self.task("fourth")["owners"], [])
            # Restore the agent's hold so the next width starts from a working agent.
            if not phone:
                title = "Log the soil moisture at dusk"
                self.new_working_task(title, "fourth")
                number = self.task("fourth")["number"]

    def test_10_phone_conversation_header_stops_the_working_agent(self) -> None:
        """AC-3: on the phone the conversation header carries Stop for the agent that works in that project."""
        self.new_working_task("Water the north bed", "fifth")
        number = self.task("fifth")["number"]
        pid, conversation_id = self.ids["project"], self.question["conversation"]
        page = self.page("ada", phone=True)
        # The project's conversation itself: an open thread is the one sheet, and a sheet dims the header (Spokój A09).
        page.goto(f"/projects/{pid}")
        header_stop = page.locator(".phead").get_by_role("button", name="Stop Claude Code agent")
        expect(header_stop).to_be_visible()
        overflow = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
        self.assertLessEqual(overflow, 0, "no horizontal page scroll at 390px")
        box = header_stop.bounding_box()
        assert box
        self.assertGreaterEqual(box["height"], 44)
        self.assertGreaterEqual(box["width"], 44)
        shot(page, "stop-conversation-header-phone")
        header_stop.tap()
        expect(page.get_by_text(f"Stopped Claude Code agent on #{number}")).to_be_visible()
        expect(page.locator(".top").get_by_role("button", name="Stop Claude Code agent")).to_have_count(0)
        self.assertEqual(self.task("fifth")["owners"], [])


if __name__ == "__main__":
    unittest.main()
