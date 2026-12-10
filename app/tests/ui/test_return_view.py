"""Browser tests for the return point behind Home's "Continue where you left off" (issue #106, #865).

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose
application. Two people share one project. Nia looks at Home and the project, Ari changes things
while she is away, and Nia comes back: Home continues with the one next step, following it moves
Home's return point, and a conversation shows no "Since you left" line. Account switching and revoked
access never show another person's items. Return points are read back from the API.
"""

from __future__ import annotations

import json
import re
import time
import unittest
import urllib.parse
import uuid

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright
from account import sign_out

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder

PASSWORD = "coming back is calm"
STAMP = int(time.time() * 1000)
ARI = {"name": "Ari Nowak", "email": f"ari.nowak+{STAMP}@example.test"}
NIA = {"name": "Nia Berg", "email": f"nia.berg+{STAMP}@example.test"}
OPENING = "Camera or sensor for the bedside lamp?"
QUESTION = "Nia, can you check the camera at 5 lux before Friday?"


class ReturnViewJourney(unittest.TestCase):
    """Tests run in name order and share two accounts and one project."""

    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    workspace_id: str = ""
    project_id: str = ""
    conversation_id: str = ""
    ids: dict[str, str] = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch()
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
        context = self.browser.new_context(service_workers="block", **options)
        self.addCleanup(context.close)
        return context

    def page(self, who: str | None, **kwargs) -> Page:
        page = self.context(who, **kwargs).new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None, headers: dict | None = None) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method,
                                      headers={"origin": ORIGIN, **({"content-type": "application/json"} if body is not None else {}), **(headers or {})},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def summary(self, page: Page, place: str) -> dict:
        query = "place=home" if place == "home" else f"place=project&id={self.project_id}"
        return self.api(page, "GET", f"/api/v1/return?{query}", status=200)

    def wait_saved(self, page: Page, place: str) -> None:
        """The view saves its point right after showing the summary; wait until the server has it."""
        for _ in range(40):
            if self.summary(page, place)["point"]["savedAt"] and not self.summary(page, place)["items"]:
                return
            page.wait_for_timeout(150)
        self.fail(f"return point for {place} was not saved")

    def point(self, page: Page) -> str | None:
        return self.summary(page, "project")["point"]["savedAt"]

    def say(self, page: Page, body: str) -> str:
        return self.api(page, "POST", f"/api/v1/conversations/{self.conversation_id}/messages", {"body": body, "clientMessageId": str(uuid.uuid4())}, status=201)["id"]

    def settle_waiting(self, who: str, message_id: str) -> None:
        """#1424: Home does not offer a next step again under "Continue where you left off" while the same thing waits in "Waiting for you";
        when the question reaches her Inbox she handles it there first, which is what these journeys then continue from (a question that
        never reached it needs nothing)."""
        page = self.page(who)
        mine: list[dict] = []
        for _ in range(32):
            mine = [item for item in self.api(page, "GET", "/api/v1/needs-you", status=200)["items"] if message_id in item["url"]]
            if mine:
                break
            page.wait_for_timeout(250)
        for item in mine:
            self.api(page, "POST", f"/api/v1/needs-you/{urllib.parse.quote(item['key'], safe='')}", {"action": "done"}, status=200)

    def no_horizontal_scroll(self, page: Page) -> None:
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), page.evaluate("window.innerWidth"))

    # ---------------------------------------------------------------- two people, one project

    def test_01_two_people_share_a_project(self) -> None:
        for key, person in (("ari", ARI), ("nia", NIA)):
            page = self.page(None)
            page.goto("/sign-up")
            page.get_by_label("Name").fill(person["name"])
            page.get_by_label("Email").fill(person["email"])
            page.get_by_label("Password").fill(PASSWORD)
            page.get_by_role("button", name="Create account").click()
            expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
            type(self).states[key] = page.context.storage_state()
            person["id"] = self.api(page, "GET", "/api/v1/me", status=200)["user"]["id"]
        ari = self.page("ari")
        ws = self.api(ari, "POST", "/api/v1/workspaces", {"name": "Lamp studio"}, status=201)
        self.api(ari, "POST", f"/api/v1/workspaces/{ws['id']}/members", {"email": NIA["email"], "role": "member"}, status=201)
        project = self.api(ari, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Gesture lamp", "visibility": "restricted"}, status=201)
        self.api(ari, "POST", f"/api/v1/projects/{project['id']}/grants", {"principal": {"kind": "human", "id": NIA["id"]}, "role": "contributor"}, status=201)
        type(self).workspace_id = ws["id"]
        type(self).project_id = project["id"]
        nia = self.page("nia")
        thread = self.api(nia, "POST", f"/api/v1/projects/{project['id']}/conversations", {"body": OPENING, "clientMessageId": str(uuid.uuid4())}, status=201)
        type(self).conversation_id = thread["id"]

    def test_02_viewing_saves_a_return_point_and_first_visits_are_quiet(self) -> None:
        page = self.page("nia")
        page.goto("/")
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        self.wait_saved(page, "home")
        page.goto(f"/projects/{self.project_id}/conversations/{self.conversation_id}")
        # One project conversation (UI116-1): the conversation's root opens with its thread beside the stream.
        expect(page.get_by_role("complementary", name="Replies").or_(page.get_by_role("dialog", name="Replies")).locator(".thread__root")).to_contain_text(OPENING)
        # Nothing competes with the conversation: there is no "Since you left" line (#865).
        expect(page.get_by_role("region", name="Since you left")).to_have_count(0)
        page.wait_for_timeout(500)
        self.assertIsNone(self.point(page), "viewing alone saves nothing")
        # Leaving the conversation for another place is what the person has seen: the point is saved then.
        page.get_by_role("navigation", name="Places").get_by_role("link", name="Home").click()
        for _ in range(40):
            if self.point(page):
                break
            page.wait_for_timeout(150)
        self.assertIsNotNone(self.point(page), "leaving the conversation saves the point")

    # ---------------------------------------------------------------- Ari works while Nia is away

    def test_03_changes_happen_while_nia_is_away(self) -> None:
        ari = self.page("ari")
        p = self.project_id
        question = self.say(ari, QUESTION)
        self.say(ari, "I ordered a PIR sensor too, it should arrive on Wednesday.")
        rule = self.api(ari, "POST", f"/api/v1/projects/{p}/decisions", {"title": "Use the camera for gestures", "rationale": "It sees hand shapes"}, status=201)
        self.api(ari, "POST", f"/api/v1/decisions/{rule['id']}/accept", {}, status=200, headers={"if-match": '"1"'})
        pivot = self.api(ari, "POST", f"/api/v1/projects/{p}/decisions", {"title": "Exclude gestures in the dark; use the PIR sensor at night", "supersedes": rule["id"]}, status=201)
        self.api(ari, "POST", f"/api/v1/decisions/{pivot['id']}/accept", {}, status=200, headers={"if-match": '"1"'})
        task = self.api(ari, "POST", f"/api/v1/projects/{p}/work", {"title": "Mount the PIR sensor in the lamp base", "owners": [{"kind": "human", "id": NIA["id"]}]}, status=201)
        lens = self.api(ari, "POST", f"/api/v1/projects/{p}/work", {"title": "Order the wide-angle lens"}, status=201)
        self.api(ari, "PATCH", f"/api/v1/work/{lens['id']}", {"status": "blocked"}, status=200, headers={"if-match": '"1"'})
        self.api(ari, "POST", f"/api/v1/projects/{p}/docs", {"title": "Low-light test plan", "body": "5 lux, 20 gestures, two people"}, status=201)
        type(self).ids = {"question": question, "pivot": pivot["id"], "task": task["id"]}

    # ---------------------------------------------------------------- Nia returns

    def test_04_home_continues_with_the_one_next_step(self) -> None:
        """The return contract (F5) feeds Home's "Continue where you left off" card (#342, P1)."""
        page = self.page("nia")
        page.goto("/")
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        # The question waits for her in "Waiting for you", so Home does not offer it a second time under Continue (#1424) ...
        expect(page.get_by_role("region", name=re.compile("^Waiting for you")).locator(".home__row").first).to_be_visible()
        expect(page.get_by_role("region", name="Continue where you left off")).to_have_count(0)
        self.assertEqual(self.summary(page, "home")["nextStep"]["text"], "Answer Ari's question", "the return summary still names it")
        # ... and once she has handled it in the Inbox it is what she continues from.
        self.settle_waiting("nia", self.ids["question"])
        page.reload()
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        card = page.get_by_role("region", name="Continue where you left off").get_by_role("link")
        expect(card).to_be_visible()
        expect(card).to_contain_text("Answer Ari's question")
        expect(card).to_contain_text(f"“{QUESTION}” Ari asked you in “Camera or sensor for the bedside lamp?”.")
        # Home does not list the changes (#865): only what waits for her and where to continue.
        expect(page.get_by_role("region", name=re.compile("^Since you left"))).to_have_count(0)
        expect(page.get_by_role("button", name="I have the context")).to_have_count(0)
        # Six updates (the new map was a seventh until C-75 removed the map), two of them needing her: Ari's question and the task made for her.
        self.assertEqual((len(self.summary(page, "home")["items"]), self.summary(page, "home")["needsYou"]), (6, 2))
        # No guilt: nothing to clear and no badges in the rail.
        expect(page.get_by_role("button", name=re.compile("Mark all", re.I))).to_have_count(0)
        shot(page, "return-home-desktop-1440")
        # Visiting acknowledges nothing (HOME-1, #190): a reload shows the same card and the server keeps its items.
        page.reload()
        expect(card).to_contain_text("Answer Ari's question")
        self.assertTrue(self.summary(page, "home")["items"], "the visit saved nothing")
        # Continuing is the acknowledgement: following the card moves Home's point, and the card is gone next time.
        card.click()
        expect(page).to_have_url(re.compile(f"/projects/{self.project_id}/conversations/{self.conversation_id}#message-"))
        self.wait_saved(page, "home")
        page.goto("/")
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        expect(page.get_by_role("region", name="Continue where you left off").get_by_role("link")).to_have_count(0)

    def test_08_matched_viewports_navigation_audience_and_composer(self) -> None:
        """Same state at 1440x900, 1280x800, 768x1024 and 390x844 (100% zoom): Home, the conversation with nothing over it, then navigation."""
        ari = self.page("ari")
        asked = self.say(ari, "The PIR mount fits, but the cable needs 2 cm more slack. Nia, can you print the clip with the longer channel?")
        self.api(ari, "POST", f"/api/v1/projects/{self.project_id}/decisions", {"title": "Route the cable through the lamp stem", "rationale": "Keeps the base flat"}, status=201)
        self.api(ari, "POST", f"/api/v1/projects/{self.project_id}/work", {"title": "Print a new cable clip", "owners": [{"kind": "human", "id": NIA["id"]}]}, status=201)
        # The question waits in her Inbox first; Home offers it under Continue once she has handled it there (#1424).
        self.settle_waiting("nia", asked)
        viewports = (("desktop-1440", {"width": 1440, "height": 900}, False),
                     ("desktop-1280", {"width": 1280, "height": 800}, False),
                     ("tablet-768", {"width": 768, "height": 1024}, True),
                     ("phone-390", {"width": 390, "height": 844}, True))
        # Home first, at every viewport: it reads nothing and saves nothing (HOME-1), so the four show the same state.
        for label, viewport, phone in viewports:
            page = self.context_at("nia", viewport, phone)
            page.goto("/")
            expect(page.get_by_role("region", name="Continue where you left off").get_by_role("link")).to_contain_text("Answer Ari's question")
            self.no_horizontal_scroll(page)
            shot(page, f"matched-home-{label}")
            self.assertTrue(self.summary(page, "home")["items"], "visiting Home saved nothing")
        # Then the conversation at each. One read to its end moves its space's point (C-77, #1650, #1723), so what it held is no longer
        # "since you left" and Home's Continue step for it is gone: the Home checks above come first, and the navigation below follows a new question.
        opened = []
        for label, viewport, phone in viewports:
            page = self.context_at("nia", viewport, phone)
            opened.append(page.context)
            page.goto(f"/projects/{self.project_id}/conversations/{self.conversation_id}")
            # The conversation comes first, with nothing floating over it.
            expect(page.locator(".project-convo__message", has_text="The PIR mount fits, but the cable needs 2 cm more slack.")).to_be_visible()
            expect(page.get_by_role("region", name="Since you left")).to_have_count(0)
            self.no_horizontal_scroll(page)
            shot(page, f"matched-project-{label}")
        # Nobody reads the next question as it arrives: the windows that read the conversation are closed first.
        for context in opened:
            context.close()
        asked = self.say(ari, "One more thing: the clip should also clear the lamp stem. Nia, can you check that it does?")
        self.settle_waiting("nia", asked)

        # Navigation from Home: the whole card opens the project on the whole message the next step names.
        page = self.page("nia")
        page.goto("/")
        page.get_by_role("region", name="Continue where you left off").get_by_role("link").click()
        expect(page).to_have_url(re.compile(f"/projects/{self.project_id}/conversations/{self.conversation_id}#message-"))
        expect(page.locator(".is-arrived")).to_be_in_viewport()
        # The thread's audience is the space's, the default, so its composer does not say who will read the reply (#871).
        expect(page.get_by_role("complementary", name="Replies").or_(page.get_by_role("dialog", name="Replies")).locator(".composer__audience")).to_have_count(0)
        # Following the card was continuing: back on Home it has moved on, now and after a reload.
        page.get_by_role("link", name="Home").first.click()
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        expect(page.get_by_role("region", name="Continue where you left off").get_by_role("link")).to_have_count(0)
        page.reload()
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        expect(page.get_by_role("region", name="Continue where you left off").get_by_role("link")).to_have_count(0)

        # Phone composer: after reading the line, the reply box is reachable, keeps its audience and sends.
        phone = self.page("nia", phone=True)
        phone.goto(f"/projects/{self.project_id}/conversations/{self.conversation_id}")
        # The conversation URL opens the thread as a sheet on the phone (UI116-1); its reply box answers there.
        composer = phone.locator("#thread-composer")
        composer.tap()
        composer.fill("Thanks, I will print the clip tonight.")
        expect(composer).to_be_in_viewport()
        expect(phone.get_by_role("button", name="Send reply")).to_be_in_viewport()
        self.no_horizontal_scroll(phone)
        shot(phone, "matched-project-phone-390-composer")
        phone.get_by_role("button", name="Send reply").tap()
        expect(phone.locator(".project-convo__message", has_text="Thanks, I will print the clip tonight.")).to_be_visible()

    def context_at(self, who: str, viewport: dict, phone: bool, scheme: str = "light") -> Page:
        options: dict = {"base_url": ORIGIN, "color_scheme": scheme, "locale": "en-GB", "timezone_id": "Europe/Warsaw",
                         "viewport": viewport, "device_scale_factor": 3 if phone else 1, "storage_state": self.states[who]}
        if phone:
            options.update(is_mobile=True, has_touch=True)
        context = self.browser.new_context(service_workers="block", **options)
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def sign_in(self, page: Page, person: dict) -> None:
        page.goto("/sign-in")
        page.get_by_label("Email").fill(person["email"])
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Sign in").click()

    def test_09_same_tab_account_switch_never_shows_the_previous_persons_items(self) -> None:
        """AC-5 in the client: nothing from one account's return view survives into the next, even before the API answers."""
        secret = f"Restricted launch note {STAMP}: Nia, can you keep the launch week quiet?"
        olek = {"name": "Olek Wiatr", "email": f"olek.wiatr+{STAMP}@example.test"}
        signup = self.page(None)
        signup.goto("/sign-up")
        signup.get_by_label("Name").fill(olek["name"])
        signup.get_by_label("Email").fill(olek["email"])
        signup.get_by_label("Password").fill(PASSWORD)
        signup.get_by_role("button", name="Create account").click()
        expect(signup.get_by_role("heading", level=1, name="Home")).to_be_visible()
        ari = self.page("ari")
        self.api(ari, "POST", f"/api/v1/workspaces/{self.workspace_id}/members", {"email": olek["email"], "role": "member"}, status=201)
        # Olek has a Home point (so he would see anything visible to him), then Ari writes in the restricted project.
        self.api(signup, "PUT", "/api/v1/return-points", {"place": {"type": "home"}, "mark": self.summary(signup, "home")["mark"]}, status=200)
        asked = self.say(ari, secret)
        self.settle_waiting("nia", asked)

        # One tab: Nia signs in fresh and sees the restricted item on Home.
        page = self.page(None)
        self.sign_in(page, NIA)
        expect(page.get_by_role("region", name="Continue where you left off").get_by_role("link")).to_contain_text("keep the launch week quiet")
        # Sign out in the same tab and sign in as Olek, with the return API held back.
        sign_out(page)
        expect(page).to_have_url(re.compile("/sign-in"))
        held: list = []
        summary_url = re.compile(r"/api/v1/return\?")
        page.route(summary_url, lambda route: held.append(route))
        self.sign_in(page, olek)
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Olek$"))).to_be_visible()
        for _ in range(40):
            if held:
                break
            page.wait_for_timeout(50)
        self.assertTrue(held, "the Home summary request was made")
        # Before the answer: nothing of Nia's return view is on the page.
        self.assertNotIn("launch week", page.content())
        expect(page.get_by_role("region", name="Continue where you left off").get_by_role("link")).to_have_count(0)
        for route in held:
            route.continue_()
        page.unroute(summary_url)
        page.wait_for_timeout(600)
        # After Olek's authorized answer: still nothing of it, and no hint of the restricted project.
        self.assertNotIn("launch week", page.content())
        self.assertNotIn("Gesture lamp", page.locator("#content").inner_text())

    def test_10_revoked_items_disappear_even_when_the_fresh_answer_is_empty(self) -> None:
        ari = self.page("ari")
        page = self.page("nia")
        line = f"Before the change {STAMP}: Nia, can you confirm the lens order?"
        self.say(ari, line)
        page.goto("/")
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        self.assertTrue(any("confirm the lens order" in item["text"] + (item.get("detail") or "") for item in self.summary(page, "home")["items"]))
        self.api(page, "PUT", "/api/v1/return-points", {"place": {"type": "home"}, "mark": self.summary(page, "home")["mark"]}, status=200)
        self.wait_saved(page, "home")
        # Nia is removed from the space; her Home point is also moved back, so only authorization can hide the item.
        grants = self.api(ari, "GET", f"/api/v1/projects/{self.project_id}/grants", status=200)
        gone = next(item["id"] for item in grants if item["principal"]["id"] == NIA["id"])
        self.api(ari, "DELETE", f"/api/v1/projects/{self.project_id}/grants/{gone}", status=204)
        self.api(page, "POST", "/api/v1/return-points/restore", {"place": {"type": "home"}}, status=200)
        fresh = self.summary(page, "home")
        self.assertEqual(fresh["items"], [], "the server's fresh answer is empty")
        # Navigating within the app, then reloading: the item is gone both times.
        page.get_by_role("navigation", name="Places").get_by_role("link", name="My tasks").click()
        expect(page.get_by_role("heading", name="No tasks of yours are open")).to_be_visible()
        page.get_by_role("navigation", name="Places").get_by_role("link", name="Home").click()
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        page.wait_for_timeout(600)
        self.assertNotIn("confirm the lens order", page.content())
        expect(page.get_by_role("region", name="Continue where you left off").get_by_role("link")).to_have_count(0)
        page.reload()
        expect(page.get_by_role("heading", level=2, name=re.compile("^Good (morning|afternoon|evening), Nia$"))).to_be_visible()
        page.wait_for_timeout(600)
        self.assertNotIn("confirm the lens order", page.content())
