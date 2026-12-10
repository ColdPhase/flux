"""#1669 (C-76; founder decision, Hubert, 2026-11-22): a task has owners, everyone who is to do it. The Board's card shows up to three
faces then "+2", "No owner" when there is none; the task panel's Owners row lists a chip per owner (face, first name, ×) with a + that
adds one, on the computer and the phone, from the keyboard and to a screen reader; Create makes one task for two people; the task is in
each owner's My tasks. Real records through the API; Chromium and WebKit (FLUX_UI_BROWSER)."""
from __future__ import annotations

import unittest
import uuid

from playwright.sync_api import expect, sync_playwright

from app_select import choose
from create_window import dialog, open_from_tasks, submit_button
from test_app_shell import ORIGIN, UI_BROWSER, UPSTREAM, shot, start_forwarder
from test_work_pagination import api
from touch_targets import has_minimum_hit_area, hit_area

PASSWORD = "Everyone who is to do it"
PEOPLE = {"ada": "Ada Kowalska", "jonas": "Jonas Berg", "kai": "Kai Tanaka", "lee": "Lee Moreno", "mia": "Mia Novak"}
SETTLED = "() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity)"


class TaskOwners(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        print(f"ACTUAL_UI_ENGINE={cls.browser.browser_type.name}", flush=True)
        expect.set_options(timeout=10000)
        stamp = uuid.uuid4().hex[:8]
        cls.ctx, cls.ids, emails = {}, {}, {}
        for key, name in PEOPLE.items():
            cls.ctx[key] = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
            emails[key] = f"owners-{key}-{stamp}@example.test"
            api(cls.ctx[key], "POST", "/api/auth/sign-up/email", {"name": name, "email": emails[key], "password": PASSWORD})
            cls.ids[key] = api(cls.ctx[key], "GET", "/api/v1/me")["user"]["id"]
        ada = cls.ctx["ada"]
        workspace = api(ada, "POST", "/api/v1/workspaces", {"name": "Harbour repair shop"}, 201)["id"]
        for key in ("jonas", "kai", "lee", "mia"):
            api(ada, "POST", f"/api/v1/workspaces/{workspace}/members", {"email": emails[key], "role": "member"}, 201)
        cls.project = api(ada, "POST", f"/api/v1/workspaces/{workspace}/projects", {"name": "Boat engines", "visibility": "workspace"}, 201)["id"]
        root = f"/api/v1/projects/{cls.project}"
        human = lambda key: {"kind": "human", "id": cls.ids[key]}  # noqa: E731
        cls.everyone = api(ada, "POST", root + "/work", {"title": "Strip and clean the outboard carburettor", "owners": [human(k) for k in PEOPLE]}, 201)
        cls.pair = api(ada, "POST", root + "/work", {"title": "Order a new impeller for the blue skiff", "owners": [human("jonas"), human("kai")]}, 201)
        cls.alone = api(ada, "POST", root + "/work", {"title": "Check the fuel lines on the ferry", "owners": [human("ada")]}, 201)
        cls.nobody = api(ada, "POST", root + "/work", {"title": "Sweep the slipway", "owners": []}, 201)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def page(self, who="ada", phone=False, scheme="light"):
        ctx = self.browser.new_context(base_url=ORIGIN, storage_state=self.ctx[who].storage_state(), color_scheme=scheme,
                                       viewport={"width": 390 if phone else 1440, "height": 844 if phone else 900},
                                       device_scale_factor=2 if phone else 1, is_mobile=phone, has_touch=phone, locale="en-GB", service_workers="block")
        self.addCleanup(ctx.close)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught browser errors"))
        return page

    def stored(self, task):
        return [owner["id"] for owner in api(self.ctx["ada"], "GET", f"/api/v1/work/{task['id']}")["owners"]]

    def open_task(self, page, task):
        page.goto(f"/projects/{self.project}/tasks?open=work:{task['id']}")
        panel = page.locator("#details")
        expect(panel.locator(f".wd[data-detail-id='{task['id']}']")).to_be_visible()
        expect(panel.get_by_role("list", name="Task activity")).to_be_visible()
        page.wait_for_function(SETTLED)
        return panel

    # ---------------------------------------------------------------- the Board and the List: faces, then "+2"

    def test_01_a_card_shows_three_faces_then_the_rest_as_a_number_and_no_owner_when_there_is_none(self):
        everyone = "Owners: Ada Kowalska (you), Jonas Berg, Kai Tanaka, Lee Moreno, Mia Novak"
        for phone in (False, True):
            for scheme in ("light", "dark"):
                with self.subTest(phone=phone, scheme=scheme):
                    page = self.page(phone=phone, scheme=scheme)
                    page.goto(f"/projects/{self.project}/tasks?view=board")
                    card = page.locator(f".tb-card[data-card-id='{self.everyone['id']}']")
                    faces = card.get_by_role("img", name=everyone)
                    expect(faces).to_be_visible()
                    expect(faces.locator(".ws-faces__one")).to_have_count(3)
                    expect(faces.locator(".ws-faces__more")).to_have_text("+2")
                    expect(page.locator(f".tb-card[data-card-id='{self.pair['id']}']").get_by_role("img", name="Owners: Jonas Berg, Kai Tanaka")).to_be_visible()
                    expect(page.locator(f".tb-card[data-card-id='{self.nobody['id']}']")).to_contain_text("No owner")
                    # One owner reads as before: the face and the full name.
                    expect(page.locator(f".tb-card[data-card-id='{self.alone['id']}']")).to_contain_text("Ada Kowalska (you)")
                    shot(page, f"1669-board-{'phone-390' if phone else 'computer-1440'}-{scheme}")
        page = self.page()
        page.goto(f"/projects/{self.project}/tasks?view=list")
        row = page.locator(f".ws-task[data-work-id='{self.everyone['id']}']")
        expect(row.locator(".ws-faces__one")).to_have_count(3)
        expect(row.locator(".ws-faces__more")).to_have_text("+2")
        shot(page, "1669-list-computer-1440-light")

    # ---------------------------------------------------------------- the task panel's Owners row

    def test_02_the_owners_row_adds_and_removes_from_the_keyboard_and_says_what_changed(self):
        task = api(self.ctx["ada"], "POST", f"/api/v1/projects/{self.project}/work",
                   {"title": "Replace the anodes on the red skiff", "owners": [{"kind": "human", "id": self.ids["jonas"]}, {"kind": "human", "id": self.ids["kai"]}]}, 201)
        page = self.page()
        panel = self.open_task(page, task)
        owners = panel.get_by_role("list", name="Owners", exact=True)
        expect(owners.get_by_role("listitem")).to_have_count(2)
        expect(owners.get_by_role("listitem").nth(0)).to_contain_text("Jonas")
        expect(owners.get_by_role("listitem").nth(1)).to_contain_text("Kai")
        for scheme in ("light", "dark"):
            page.emulate_media(color_scheme=scheme)
            shot(page, f"1669-panel-computer-1440-{scheme}")
        page.emulate_media(color_scheme="light")
        # The × of Jonas from the keyboard: only Jonas goes, focus moves to the next chip's ×, and a screen reader hears it once.
        jonas = panel.get_by_role("button", name="Remove Jonas Berg as an owner", exact=True)
        jonas.focus()
        page.keyboard.press("Enter")
        expect(owners.get_by_role("listitem")).to_have_count(1)
        expect(panel.get_by_role("button", name="Remove Kai Tanaka as an owner", exact=True)).to_be_focused()
        expect(panel.locator(".wd-owners").get_by_role("status")).to_have_text("Removed Jonas Berg")
        self.assertEqual(self.stored(task), [self.ids["kai"]])
        # Tab goes on to +; Enter opens the menu of who can be added, without Kai.
        page.keyboard.press("Tab")
        add = panel.get_by_role("button", name="Add an owner", exact=True)
        expect(add).to_be_focused()
        page.keyboard.press("Enter")
        menu = page.get_by_role("menu", name="Add an owner")
        expect(menu).to_be_visible()
        expect(menu.get_by_role("menuitem", name="Kai Tanaka")).to_have_count(0)
        for scheme in ("light", "dark"):
            page.emulate_media(color_scheme=scheme)
            shot(page, f"1669-add-owner-computer-1440-{scheme}")
        page.emulate_media(color_scheme="light")
        menu.get_by_role("menuitem", name="Jonas Berg").click()
        expect(owners.get_by_role("listitem")).to_have_count(2)
        expect(owners.get_by_role("listitem").nth(1)).to_contain_text("Jonas")  # added last
        expect(add).to_be_focused()
        expect(panel.locator(".wd-owners").get_by_role("status")).to_have_text("Added Jonas Berg")
        self.assertEqual(self.stored(task), [self.ids["kai"], self.ids["jonas"]])
        activity = panel.get_by_role("list", name="Task activity")
        expect(activity).to_contain_text("Ada Kowalska (you) removed Jonas Berg as an owner")
        expect(activity).to_contain_text("Ada Kowalska (you) added Jonas Berg as an owner")
        # The last × leaves "No owner" and its +, which has the focus.
        for left, name in ((1, "Kai Tanaka"), (0, "Jonas Berg")):
            panel.get_by_role("button", name=f"Remove {name} as an owner", exact=True).click()
            expect(owners.get_by_role("listitem")).to_have_count(left)
        expect(panel.locator(".wd-owners")).to_contain_text("No owner")
        expect(add).to_be_focused()
        self.assertEqual(self.stored(task), [])

    def test_03_on_the_phone_each_remove_and_the_add_are_a_finger_wide(self):
        for scheme in ("light", "dark"):
            with self.subTest(scheme=scheme):
                page = self.page(phone=True, scheme=scheme)
                panel = self.open_task(page, self.everyone)
                owners = panel.get_by_role("list", name="Owners", exact=True)
                expect(owners.get_by_role("listitem")).to_have_count(5)
                # The chips wrap within the sheet; nothing runs past its edge.
                self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), 390)
                # Everyone in the space owns it, so there is nobody to add and no +; the + is measured on the next task.
                expect(panel.get_by_role("button", name="Add an owner", exact=True)).to_have_count(0)
                for button in (panel.get_by_role("button", name="Remove Jonas Berg as an owner", exact=True),
                               panel.get_by_role("button", name="Remove Mia Novak as an owner", exact=True)):
                    area = hit_area(button)
                    near = button.evaluate("""(el) => { const r = el.getBoundingClientRect(), x = r.left + r.width / 2;
                        const at = (y) => { const hit = document.elementFromPoint(x, y); return hit ? `${hit.tagName}.${hit.className}` : null; };
                        return {above: at(r.top - 5), below: at(r.bottom + 5)}; }""")
                    self.assertTrue(has_minimum_hit_area(area), f"a finger reaches {button} over 44 px: {area}, {near}")
                shot(page, f"1669-panel-phone-390-{scheme}")
        page = self.page(phone=True)
        panel = self.open_task(page, self.pair)
        panel.get_by_role("button", name="Remove Kai Tanaka as an owner", exact=True).tap()
        expect(panel.get_by_role("list", name="Owners", exact=True).get_by_role("listitem")).to_have_count(1)
        self.assertEqual(self.stored(self.pair), [self.ids["jonas"]])
        add = panel.get_by_role("button", name="Add an owner", exact=True)
        area = hit_area(add)
        self.assertTrue(has_minimum_hit_area(area), f"a finger reaches the + over 44 px: {area}")
        # The Labels row's + is the same 32 px drawing under the same 44 px hit area (#1794): the box stays small, the finger's reach does not.
        label = panel.get_by_role("button", name="Add a label", exact=True)
        area = hit_area(label)
        self.assertTrue(has_minimum_hit_area(area), f"a finger reaches the Add a label + over 44 px: {area}")
        self.assertLessEqual(area["box"][0], 32, f"the + is still drawn 32 px wide: {area}")
        add.tap()
        sheet = page.get_by_role("menu", name="Add an owner")
        expect(sheet).to_be_visible()
        for scheme in ("light", "dark"):
            page.emulate_media(color_scheme=scheme)
            shot(page, f"1669-add-owner-phone-390-{scheme}")
        page.emulate_media(color_scheme="light")
        sheet.get_by_role("menuitem", name="Kai Tanaka").tap()
        expect(panel.get_by_role("list", name="Owners", exact=True).get_by_role("listitem")).to_have_count(2)
        self.assertEqual(self.stored(self.pair), [self.ids["jonas"], self.ids["kai"]])

    # ---------------------------------------------------------------- Create: one task for two people

    def test_04_create_makes_one_task_for_two_people_and_it_is_in_both_my_tasks(self):
        for phone in (False, True):
            with self.subTest(phone=phone):
                title = f"Paint the hull of the {'green' if phone else 'white'} dinghy"
                page = self.page(phone=phone)
                page.goto(f"/projects/{self.project}/tasks")
                open_from_tasks(page).fill(title)
                window = dialog(page)
                expect(window.locator(".create__chip--owner")).to_have_count(0)
                expect(window.locator(".create__chip--owner-add")).to_contain_text("No owner")
                add = window.get_by_role("combobox", name="Add an owner")
                choose(add, label="Lee Moreno")
                choose(add, label="Mia Novak")
                chips = window.locator(".create__chip--owner")
                expect(chips).to_have_count(2)
                expect(chips.nth(0)).to_contain_text("Lee")
                expect(chips.nth(1)).to_contain_text("Mia")
                expect(window.locator(".create__chip--owner-add")).to_contain_text("Add owner")
                # × takes one off, and it can be added again.
                window.get_by_role("button", name="Remove Mia Novak as an owner", exact=True).click()
                expect(chips).to_have_count(1)
                choose(add, label="Mia Novak")
                expect(chips).to_have_count(2)
                shot(page, f"1669-create-{'phone-390' if phone else 'computer-1440'}-light")
                submit_button(page).click()
                expect(dialog(page)).to_have_count(0)
                made = [item for item in api(self.ctx["ada"], "GET", f"/api/v1/projects/{self.project}/work?limit=100")["items"] if item["title"] == title]
                self.assertEqual(len(made), 1, "one task, not one per person")
                self.assertEqual([owner["id"] for owner in made[0]["owners"]], [self.ids["lee"], self.ids["mia"]])
        for who in ("lee", "mia"):
            with self.subTest(who=who):
                page = self.page(who)
                page.goto("/tasks")
                expect(page.get_by_text("Paint the hull of the white dinghy")).to_be_visible()
                expect(page.get_by_text("Paint the hull of the green dinghy")).to_be_visible()
                expect(page.get_by_text("Strip and clean the outboard carburettor")).to_be_visible()
        dark = self.page(scheme="dark")
        dark.goto(f"/projects/{self.project}/tasks")
        open_from_tasks(dark).fill("Fit the new bilge pump")
        choose(dialog(dark).get_by_role("combobox", name="Add an owner"), label="Jonas Berg")
        choose(dialog(dark).get_by_role("combobox", name="Add an owner"), label="Kai Tanaka")
        shot(dark, "1669-create-computer-1440-dark")


if __name__ == "__main__":
    unittest.main()
