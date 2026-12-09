"""Blocked tasks wait for one thing (#550, #868): a person, a decision or another task. The Details picker, the Create
window (which has none: a new task is To do, #1424), the Inbox item of the person waited on (with its Done), the one short line in the project conversation and the
tasks going back to Doing by themselves when what they waited for is resolved. Computer and phone. Ada owns the task
and Kai is the person she waits for. Screenshots (waiting-for-*.png) go to FLUX_UI_SCREENSHOTS."""
from __future__ import annotations

import re
import unittest
import uuid

from playwright.sync_api import expect, sync_playwright

from create_window import dialog, open_from_tasks, submit_button
from test_app_shell import ORIGIN, UPSTREAM, shot, start_forwarder
from inbox_items import open_item
from test_work_pagination import api

PASSWORD = "Waiting for a person, calmly"


class WaitingFor(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if UPSTREAM: start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start(); cls.browser = cls.pw.chromium.launch(); expect.set_options(timeout=10000)
        cls.ada_ctx = cls.browser.new_context(service_workers="block", base_url=ORIGIN)
        cls.kai_ctx = cls.browser.new_context(service_workers="block", base_url=ORIGIN)
        stamp = uuid.uuid4().hex[:8]
        api(cls.ada_ctx, "POST", "/api/auth/sign-up/email", {"name": "Ada Kowalska", "email": f"wf-ada-{stamp}@example.test", "password": PASSWORD})
        cls.ada = api(cls.ada_ctx, "GET", "/api/v1/me")["user"]["id"]
        kai_email = f"wf-kai-{stamp}@example.test"
        api(cls.kai_ctx, "POST", "/api/auth/sign-up/email", {"name": "Kai Nowak", "email": kai_email, "password": PASSWORD})
        cls.kai = api(cls.kai_ctx, "GET", "/api/v1/me")["user"]["id"]
        cls.workspace = api(cls.ada_ctx, "POST", "/api/v1/workspaces", {"name": "Riverside makers"}, 201)["id"]
        api(cls.ada_ctx, "POST", f"/api/v1/workspaces/{cls.workspace}/members", {"email": kai_email, "role": "member"}, 201)
        cls.project = api(cls.ada_ctx, "POST", f"/api/v1/workspaces/{cls.workspace}/projects", {"name": "Library lighting", "visibility": "restricted"}, 201)["id"]
        api(cls.ada_ctx, "POST", f"/api/v1/projects/{cls.project}/grants", {"principal": {"kind": "human", "id": cls.kai}, "role": "contributor"}, 201)
        cls.root = f"/api/v1/projects/{cls.project}"

    @classmethod
    def tearDownClass(cls): cls.browser.close(); cls.pw.stop()

    def page(self, who: str, phone: bool = False):
        ctx = self.browser.new_context(service_workers="block", base_url=ORIGIN, storage_state=(self.ada_ctx if who == "ada" else self.kai_ctx).storage_state(),
            viewport={"width": 390 if phone else 1440, "height": 844 if phone else 900}, device_scale_factor=2 if phone else 1, is_mobile=phone, has_touch=phone, locale="en-GB")
        self.addCleanup(ctx.close); page = ctx.new_page(); errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught browser errors")); return page

    def task(self, title: str, **fields):
        return api(self.ada_ctx, "POST", self.root + "/work", {"title": title, "owners": [{"kind": "human", "id": self.ada}], **fields}, 201)

    def block(self, task, **fields):
        return api(self.ada_ctx, "PATCH", f"/api/v1/work/{task['id']}", {"status": "blocked", "expectedVersion": task["version"], **fields})

    def panel(self, page, task):
        page.goto(f"/projects/{self.project}/tasks?open=work:{task['id']}")
        panel = page.locator(f".wd[data-detail-kind='work'][data-detail-id='{task['id']}']"); expect(panel).to_be_visible()
        expect(panel.locator("[data-detail-relations-phase]")).to_have_attribute("data-detail-relations-phase", "ready"); return panel

    def test_01_the_details_panel_names_who_it_waits_for_and_undo_puts_it_back(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                task = self.block(self.task(f"Order the light sensors {'phone' if phone else 'computer'}"), blocker="Waiting for the price list")
                page = self.page("ada", phone); panel = self.panel(page, task)
                card = panel.get_by_role("region", name="Blocker")
                expect(card).not_to_contain_text("Waiting for Kai")
                card.get_by_role("button", name="Edit").click()
                # One field (#1438 point 12): the reason as words, or a person from the list under it.
                field = card.get_by_role("combobox", name="Waiting for")
                expect(field).to_have_value("Waiting for the price list")
                expect(card.get_by_role("button", name=re.compile("^Stop waiting for "))).to_have_count(0)
                with page.expect_response(lambda r: r.request.method == "PATCH" and r.url.endswith(f"/api/v1/work/{task['id']}")) as saved:
                    field.focus()
                    card.get_by_role("option", name="Kai Nowak").click()
                self.assertEqual(saved.value.status, 200)
                stored = api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")
                self.assertEqual(stored["waitingFor"]["id"], self.kai)
                self.assertEqual(stored["blocker"], "Waiting for the price list")
                expect(card.get_by_role("button", name="Stop waiting for Kai Nowak")).to_be_visible()
                # The reason written after the pick saves over the pick, never as a conflict with it (personas-30: "Someone changed this…").
                field.fill("The new price list")
                card.get_by_role("button", name="Save", exact=True).click()
                expect(card).to_contain_text("Waiting for Kai Nowak · The new price list")
                expect(panel.get_by_text(re.compile("Someone changed this"))).to_have_count(0)
                self.assertEqual(api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")["blocker"], "The new price list")
                shot(page, f"waiting-for-details-{'phone' if phone else 'computer'}")
                # Resolving ends the wait; the toast's Undo puts the reason and the person back without a second blocker message.
                panel.get_by_role("button", name="Unblock").click()
                expect(card).to_have_count(0)
                self.assertIsNone(api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")["waitingFor"])
                page.get_by_role("button", name="Undo").click()
                expect(card).to_contain_text("Waiting for Kai Nowak")
                back = api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")
                self.assertEqual((back["status"], back["blocker"], back["waitingFor"]["id"]), ("blocked", "The new price list", self.kai))

    def test_02_the_create_window_has_no_status_and_no_waiting_for_a_new_task_is_to_do(self):
        """#1424: a new task is always To do, so Create offers neither Status nor Waiting for; it is blocked in the panel that opens on it."""
        for phone in (False, True):
            with self.subTest(phone=phone):
                page = self.page("ada", phone); page.goto(f"/projects/{self.project}/tasks")
                title = f"Book the lift {'phone' if phone else 'computer'}"
                open_from_tasks(page).fill(title)
                expect(dialog(page).get_by_role("combobox", name="Status")).to_have_count(0)
                expect(dialog(page).get_by_role("combobox", name="Waiting for")).to_have_count(0)
                shot(page, f"waiting-for-create-{'phone' if phone else 'computer'}")
                submit_button(page).click(); expect(dialog(page)).to_have_count(0)
                stored = next(item for item in api(self.ada_ctx, "GET", self.root + "/work?limit=100")["items"] if item["title"] == title)
                self.assertEqual((stored["status"], stored["waitingFor"]), ("open", None))

    def test_03_the_person_waited_on_has_an_inbox_item_with_open_task(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                title = f"Choose the diffuser {'phone' if phone else 'computer'}"
                task = self.block(self.task(title), blocker="Which finish?", waitingFor={"kind": "human", "id": self.kai})
                page = self.page("kai", phone); page.goto("/inbox")
                # The task is the title, and the reason the line under it, said once (personas-28).
                heading = f"Ada Kowalska is waiting for you: #{task['number']} {title}"
                item = page.get_by_role("listitem").filter(has=page.get_by_role("button", name=heading))
                expect(item.first).to_be_visible()
                expect(item.first).to_contain_text("Which finish?")
                expect(item.first.get_by_role("button", name="Unblock")).to_have_count(0)
                if not phone: expect(open_item(item.first).get_by_role("button", name="Done", exact=True)).to_be_visible()
                shot(page, f"waiting-for-inbox-{'phone' if phone else 'computer'}")
                open_item(item.first).get_by_role("button", name="Open", exact=True).click()
                expect(page.locator(f".wd[data-detail-id='{task['id']}']")).to_be_visible()
                expect(page.get_by_role("region", name="Blocker")).to_contain_text("Waiting for Kai Nowak")

    def test_04_the_conversation_shows_one_line_for_blocked_and_one_for_unblocked(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                task = self.task(f"Hang the shelf lamp {'phone' if phone else 'computer'}")
                blocked = self.block(task, blocker="Missing bracket", waitingFor={"kind": "human", "id": self.kai})
                edited = api(self.ada_ctx, "PATCH", f"/api/v1/work/{task['id']}", {"blocker": "Missing bracket, ordered", "expectedVersion": blocked["version"]})
                api(self.ada_ctx, "PATCH", f"/api/v1/work/{task['id']}", {"status": "in_progress", "expectedVersion": edited["version"]})
                page = self.page("ada", phone); page.goto(f"/projects/{self.project}")
                number = task["number"]
                # Three updates in a row fold into one line (S8); open every fold so each line can be read.
                expect(page.locator(".convo-notice, .convo-fold").first).to_be_visible()
                closed = page.locator(".convo-fold__b[aria-expanded='false']")
                while closed.count(): closed.first.click()
                line_blocked = page.get_by_role("button", name=re.compile(rf"^Open task #{number} ")).filter(has_text=f"#{number} blocked · waiting for Kai Nowak")
                expect(line_blocked).to_have_count(1)
                expect(page.get_by_text(f"#{number} unblocked", exact=True)).to_have_count(1)
                expect(page.get_by_text(re.compile(rf"#{number} blocked"))).to_have_count(1, timeout=2000)
                shot(page, f"waiting-for-conversation-{'phone' if phone else 'computer'}")
                line_blocked.click()
                expect(page.locator(f".wd[data-detail-id='{task['id']}']")).to_be_visible()

    def test_05_undo_from_the_list_puts_back_the_person_and_does_not_say_the_blocker_again(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                tag = "phone" if phone else "computer"; title = f"Fit the rail {tag}"; reason = f"Rail is late {tag}"
                task = self.block(self.task(title), blocker=reason, waitingFor={"kind": "human", "id": self.kai})
                page = self.page("ada", phone); page.goto(f"/projects/{self.project}/tasks")
                page.get_by_role("radio", name="List", exact=True).click()
                row = page.locator(".ws-task").filter(has_text=title).first
                row.get_by_role("button", name=re.compile(r"^Blocked\. Set to")).click()
                toast = page.locator(".ui-toast"); expect(toast).to_be_visible()
                self.assertNotEqual(api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")["status"], "blocked")
                toast.get_by_role("button", name="Undo").click()
                expect(page.locator(".ui-toast").filter(has_text="back to blocked")).to_be_visible()
                back = api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")
                self.assertEqual((back["status"], back["blocker"], back["waitingFor"]["id"]), ("blocked", reason, self.kai))
                # The reason was said once in the task's discussion, and the Undo did not say it again (a task's discussion is not mirrored into the
                # project conversation since #868; the conversation has one line per task event).
                said = [m for m in api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}/discussion")["messages"] if m.get("body") == reason]
                self.assertEqual(len(said), 1)

    def test_06_the_board_and_the_list_say_who_and_why_as_the_panel_does(self):
        # #763 C1: "Waiting for <person> · <reason>", or the reason alone, never "Waiting for <reason>".
        named = self.block(self.task("Move the LoRa gateway to the fence post"), blocker="Needs the gateway in its new place first.", waitingFor={"kind": "human", "id": self.kai})
        unnamed = self.block(self.task("Seal the probe cables"), blocker="Needs the heat-shrink delivery.")
        page = self.page("ada"); page.goto(f"/projects/{self.project}/tasks")
        page.get_by_role("radio", name="Board", exact=True).click()
        card = page.locator(f".tb-card[data-card-id='{named['id']}'] .tb-card__blocker")
        # The card says what it waits for (#868) in the words of the panel, the List, Home and the Inbox (personas-28): the person and the reason.
        expect(card).to_have_text("Waiting for Kai Nowak · Needs the gateway in its new place first.")
        expect(page.locator(f".tb-card[data-card-id='{unnamed['id']}'] .tb-card__blocker")).to_have_text("Needs the heat-shrink delivery.")
        page.get_by_role("radio", name="List", exact=True).click()
        row = page.locator(".ws-task").filter(has_text="Move the LoRa gateway to the fence post").first
        expect(row).to_contain_text("Waiting for Kai Nowak · Needs the gateway in its new place first.")
        expect(row).not_to_contain_text(re.compile("waiting for Needs", re.I))
        expect(page.locator(".ws-task").filter(has_text="Seal the probe cables").first).not_to_contain_text(re.compile("waiting for Needs", re.I))

    def decision(self, title: str):
        return api(self.ada_ctx, "POST", self.root + "/decisions", {"title": title, "rationale": "So the far beds can be reached."}, 201)

    def notice(self, page, number: int, words: str):
        """The one line of the conversation for a task (folds opened, as a run of lines folds into one)."""
        page.goto(f"/projects/{self.project}")
        expect(page.locator(".convo-notice, .convo-fold").first).to_be_visible()
        closed = page.locator(".convo-fold__b[aria-expanded='false']")
        while closed.count(): closed.first.click()
        line = page.get_by_role("button", name=re.compile(rf"^Open task #{number} ")).filter(has_text=words)
        expect(line).to_have_count(1); return line

    def test_07_the_person_waited_on_says_done_in_the_inbox_and_the_task_goes_back_to_doing(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                tag = "phone" if phone else "computer"; title = f"Pick the bracket finish {tag}"
                task = self.block(self.task(title), blocker="Which finish?", waitingFor={"kind": "human", "id": self.kai})
                page = self.page("kai", phone); page.goto("/inbox")
                item = page.get_by_role("listitem").filter(has=page.get_by_role("button", name=re.compile(rf"is waiting for you: #{task['number']} ")))
                expect(item.first).to_be_visible()
                if phone:
                    item.first.locator(".nyc__scroll").evaluate("element => element.scrollTo({ left: element.scrollWidth, behavior: 'instant' })")
                    item.first.locator(".nyc__tray").get_by_role("button", name="Done").tap()
                else:
                    open_item(item.first).get_by_role("button", name="Done", exact=True).click()
                expect(page.get_by_role("button", name=re.compile(rf"is waiting for you: #{task['number']} "))).to_have_count(0)
                expect(page.locator(".ui-toast")).to_contain_text(f"#{task['number']} can continue")
                for _ in range(40):
                    stored = api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")
                    if stored["status"] != "blocked": break
                    page.wait_for_timeout(250)
                self.assertEqual((stored["status"], stored["waitingFor"], stored["blocker"]), ("in_progress", None, None))
                self.notice(self.page("ada", phone), task["number"], f"#{task['number']} can continue: Kai Nowak is done")

    def test_01b_enter_with_one_person_found_picks_that_person(self):
        """In every person picker, Enter with exactly one person found picks that person (founder decision, round 8, #1424)."""
        task = self.block(self.task("Order the reading lamps"), blocker="Waiting for the quote")
        page = self.page("ada"); panel = self.panel(page, task)
        card = panel.get_by_role("region", name="Blocker")
        card.get_by_role("button", name="Edit").click()
        field = card.get_by_role("combobox", name="Waiting for")
        field.fill("Kai")
        expect(card.get_by_role("option", name="Kai Nowak")).to_be_visible()
        with page.expect_response(lambda r: r.request.method == "PATCH" and r.url.endswith(f"/api/v1/work/{task['id']}")) as saved:
            field.press("Enter")
        self.assertEqual(saved.value.status, 200)
        expect(card.get_by_role("button", name="Stop waiting for Kai Nowak")).to_be_visible()
        self.assertEqual(api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")["waitingFor"]["id"], self.kai)

    def test_08_the_panel_waits_for_a_decision_or_a_task_and_the_card_says_what(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                tag = "phone" if phone else "computer"
                decision = self.decision(f"Use LoRa for the far beds {tag}")
                other = self.task(f"Order the gateway {tag}")
                task = self.block(self.task(f"Mount the far sensor {tag}"), blocker="Needs a go-ahead")
                page = self.page("ada", phone); panel = self.panel(page, task)
                card = panel.get_by_role("region", name="Blocker")
                card.get_by_role("button", name="Edit").click()
                field = card.get_by_role("combobox", name="Waiting for")
                with page.expect_response(lambda r: r.request.method == "PATCH" and r.url.endswith(f"/api/v1/work/{task['id']}")) as saved:
                    field.focus()
                    card.get_by_role("option", name=f"Use LoRa for the far beds {tag}").click()
                self.assertEqual(saved.value.status, 200)
                stored = api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")
                self.assertEqual((stored["waitingOn"]["kind"], stored["waitingOn"]["id"], stored["waitingFor"]), ("decision", decision["id"], None))
                expect(card.get_by_role("button", name=re.compile(r"^Stop waiting for .*Use LoRa for the far beds"))).to_be_visible()
                # Another thing: take the first off (it saves), then pick the other, found by typing part of its name.
                with page.expect_response(lambda r: r.request.method == "PATCH" and r.url.endswith(f"/api/v1/work/{task['id']}")):
                    card.get_by_role("button", name=re.compile(r"^Stop waiting for ")).click()
                field.fill(f"gateway {tag}")
                with page.expect_response(lambda r: r.request.method == "PATCH" and r.url.endswith(f"/api/v1/work/{task['id']}")) as again:
                    card.get_by_role("option", name=re.compile(rf"#{other['number']} Order the gateway {tag}")).click()
                self.assertEqual(again.value.status, 200)
                stored = api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")
                self.assertEqual((stored["waitingOn"]["kind"], stored["waitingOn"]["id"], stored["waitingOn"]["number"]), ("task", other["id"], other["number"]))
                card.get_by_role("button", name="Cancel").click()
                expect(card).to_contain_text(f"Waiting for #{other['number']} Order the gateway {tag}")
                shot(page, f"waiting-for-task-details-{tag}")
                # The board's card and the list's row say it in one line, as drawn.
                page.goto(f"/projects/{self.project}/tasks")
                if not phone: page.get_by_role("radio", name="Board", exact=True).click()
                expect(page.locator(f".tb-card[data-card-id='{task['id']}'] .tb-card__blocker")).to_have_text(f"Waiting for #{other['number']} · Needs a go-ahead")
                page.get_by_role("radio", name="List", exact=True).click()
                expect(page.locator(".ws-task").filter(has_text=f"Mount the far sensor {tag}").first).to_contain_text(f"Waiting for #{other['number']} · Needs a go-ahead")

    def test_09_an_accepted_decision_sends_the_task_back_to_doing_and_the_stream_says_so(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                tag = "phone" if phone else "computer"
                decision = self.decision(f"Mount the sensor on the post {tag}")
                task = self.block(self.task(f"Drill the post {tag}"), blocker="Waits for the decision", waitingOn={"kind": "decision", "id": decision["id"]})
                self.assertEqual(task["waitingOn"]["title"], f"Mount the sensor on the post {tag}")
                # Kai, a contributor, accepts it: the task goes back to Doing in the same step.
                api(self.kai_ctx, "POST", f"/api/v1/decisions/{decision['id']}/accept", {"expectedVersion": decision["version"]})
                stored = api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}")
                self.assertEqual((stored["status"], stored["waitingOn"], stored["blocker"]), ("in_progress", None, None))
                page = self.page("ada", phone)
                self.notice(page, task["number"], f"#{task['number']} can continue: the decision was accepted")
                shot(page, f"waiting-for-resumed-{tag}")
                activity = api(self.ada_ctx, "GET", f"/api/v1/work/{task['id']}/activity")["items"][0]
                self.assertEqual((activity["automation"], activity["status"]["to"]), ("wait_resolved", "in_progress"))

    def test_10_a_done_task_sends_the_task_that_waited_for_it_back_to_doing(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                tag = "phone" if phone else "computer"
                first = self.task(f"Run the power cable {tag}")
                second = self.block(self.task(f"Fit the gateway {tag}"), blocker="Needs power", waitingOn={"kind": "task", "id": first["id"]})
                page = self.page("ada", phone); panel = self.panel(page, first)
                panel.get_by_role("button", name="Status", exact=True).click()
                page.get_by_role("menuitemradio", name=re.compile(r"^Done")).click()
                expect(page.locator(".ui-toast")).to_be_visible()
                stored = api(self.ada_ctx, "GET", f"/api/v1/work/{second['id']}")
                self.assertEqual((stored["status"], stored["waitingOn"]), ("in_progress", None))
                self.notice(self.page("ada", phone), second["number"], f"#{second['number']} can continue: #{first['number']} is done")


if __name__ == "__main__":
    unittest.main()
