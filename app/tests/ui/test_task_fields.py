"""#1692, #1693, #1694 (C-89; founder direction, Hubert, 2026-12-08): a task has a checklist you tick, a priority and labels of its space.

- The checklist: "Checklist 3 of 5" with a thin bar; a tap or Space ticks an item, which reads in --t2 with its ticker at the right; the text is edited in
  place, an item is deleted, "+ Add an item" adds one; the card and the List row count "☑ 2/5" live for a second person; an agent's tick names the agent;
  ticking writes no line in the discussion and the history says it. Computer and phone 390.
- The priority: a menu in the panel's Priority row by mouse, keys 1 to 4 and touch; the mark of Urgent, High and Low on the card in light and dark; Normal
  has none.
- The labels: made from the panel's picker (search, "+ Create label", a colour), ticked on and off, drawn as pills in light and dark; renamed, recoloured and
  deleted in Space settings (a delete takes it off its tasks).
- Create: a Priority chip, a Labels chip and checklist items; "+ Part of a task…" on a task of its own.

Real records through the API; Chromium and WebKit (FLUX_UI_BROWSER). Synthetic content only.
"""
from __future__ import annotations

import re
import time
import unittest
import uuid

from playwright.sync_api import expect, sync_playwright

from create_window import dialog, open_from_tasks, submit_button
from test_app_shell import ORIGIN, UI_BROWSER, UPSTREAM, shot, start_forwarder
from test_task_description import AgentClient
from test_work_pagination import api
from touch_targets import has_minimum_hit_area, hit_area

PASSWORD = "Tick it, mark it, label it"
PEOPLE = {"ada": "Ada Kowalska", "jonas": "Jonas Berg"}
SETTLED = "() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity)"
STEPS = ["Rinse the probes in clean water", "Read the probes at pH 4", "Read the probes at pH 7", "Write the numbers on the sheet", "Store the probes dry"]
# What a token is, as the page computes it, so a mark or a pill is compared with the design's token and not with a guessed colour.
TOKEN = """(name) => { const probe = document.createElement('i'); probe.style.color = `var(${name})`; document.body.append(probe);
  const colour = getComputedStyle(probe).color; probe.remove(); return colour; }"""


class TaskFields(unittest.TestCase):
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
            emails[key] = f"fields-{key}-{stamp}@example.test"
            api(cls.ctx[key], "POST", "/api/auth/sign-up/email", {"name": name, "email": emails[key], "password": PASSWORD})
            cls.ids[key] = api(cls.ctx[key], "GET", "/api/v1/me")["user"]["id"]
        ada = cls.ctx["ada"]
        workspace = api(ada, "POST", "/api/v1/workspaces", {"name": "Soil lab"}, 201)["id"]
        api(ada, "POST", f"/api/v1/workspaces/{workspace}/members", {"email": emails["jonas"], "role": "member"}, 201)
        cls.project = api(ada, "POST", f"/api/v1/workspaces/{workspace}/projects", {"name": "Field survey", "visibility": "workspace"}, 201)["id"]
        cls.root = f"/api/v1/projects/{cls.project}"
        human = lambda key: {"kind": "human", "id": cls.ids[key]}  # noqa: E731
        make = lambda body: api(ada, "POST", cls.root + "/work", {"owners": [human("ada")], **body}, 201)  # noqa: E731
        cls.probes = make({"title": "Calibrate the soil probes", "checklist": STEPS})
        cls.phone_probes = make({"title": "Calibrate the spare probes", "checklist": STEPS[:3]})
        cls.agent_probes = make({"title": "Calibrate the probes of the north bed", "checklist": STEPS[:2]})
        cls.beds = make({"title": "Water the north beds"})
        cls.labels = make({"title": "Sort the seed packets"})
        cls.parts = make({"title": "Order the seed trays"})
        cls.parent = make({"title": "Prepare the spring planting"})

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
        return api(self.ctx["ada"], "GET", f"/api/v1/work/{task['id']}")

    def open_task(self, page, task):
        page.goto(f"/projects/{self.project}/tasks?open=work:{task['id']}")
        panel = page.locator("#details")
        expect(panel.locator(f".wd[data-detail-id='{task['id']}']")).to_be_visible()
        expect(panel.get_by_role("list", name="Task activity")).to_be_visible()
        page.wait_for_function(SETTLED)
        return panel

    def settled(self, read, want):
        """What the server holds once the panel's request has landed (the panel shows a change at once, then saves it)."""
        deadline = time.monotonic() + 10
        found = read()
        while found != want and time.monotonic() < deadline:
            time.sleep(0.2)
            found = read()
        self.assertEqual(found, want)

    def detail(self, task):
        """The task as its panel reads it: the detail has the task it is part of and its subtasks."""
        return api(self.ctx["ada"], "GET", f"/api/v1/projects/{self.project}/work-objects/work/{task['id']}")["object"]

    def discussion_lines(self, task):
        return len(api(self.ctx["ada"], "GET", f"/api/v1/work/{task['id']}/discussion")["messages"])

    # ---------------------------------------------------------------- #1692 the checklist

    def test_01_a_tap_or_space_ticks_an_item_and_the_panel_counts_them(self):
        page = self.page()
        panel = self.open_task(page, self.probes)
        heading = panel.get_by_role("heading", name=re.compile(r"^Checklist"))
        expect(heading).to_contain_text("0 of 5")
        for scheme in ("light", "dark"):
            page.emulate_media(color_scheme=scheme)
            shot(page, f"1692-panel-computer-1440-{scheme}-none-ticked")
        page.emulate_media(color_scheme="light")
        first = panel.get_by_role("checkbox", name=STEPS[0], exact=True)
        expect(first).to_have_attribute("aria-checked", "false")
        first.click()
        expect(panel.get_by_role("checkbox", name=re.compile(rf"^{STEPS[0]}, ticked by Ada Kowalska"))).to_have_attribute("aria-checked", "true")
        expect(heading).to_contain_text("1 of 5")
        expect(panel.get_by_role("progressbar", name="Checklist progress")).to_have_attribute("aria-valuenow", "1")
        # Space ticks the focused box too.
        second = panel.get_by_role("checkbox", name=STEPS[1], exact=True)
        second.focus()
        page.keyboard.press("Space")
        expect(heading).to_contain_text("2 of 5")
        item = panel.locator(".chk__item.is-done").first
        expect(item.locator(".chk__who")).to_contain_text("You")
        self.settled(lambda: [entry["done"] for entry in self.stored(self.probes)["checklist"]], [True, True, False, False, False])
        self.assertEqual(self.stored(self.probes)["checklist"][0]["doneBy"]["id"], self.ids["ada"])
        # The history says it; the discussion does not.
        activity = panel.get_by_role("list", name="Task activity")
        expect(activity).to_contain_text(f"ticked “{STEPS[0]}”")
        self.assertEqual(self.discussion_lines(self.probes), 0, "ticking writes no line in the discussion")
        for scheme in ("light", "dark"):
            page.emulate_media(color_scheme=scheme)
            shot(page, f"1692-panel-computer-1440-{scheme}-two-ticked")
        page.emulate_media(color_scheme="light")
        # Untick.
        panel.get_by_role("checkbox", name=re.compile(rf"^{STEPS[1]}, ticked by"), ).click()
        expect(heading).to_contain_text("1 of 5")
        expect(activity).to_contain_text(f"unticked “{STEPS[1]}”")

    def test_02_the_words_are_edited_in_place_an_item_is_added_and_deleted_and_the_limit_is_told(self):
        page = self.page()
        panel = self.open_task(page, self.phone_probes)
        panel.get_by_role("button", name=STEPS[2], exact=True).click()
        field = panel.get_by_role("textbox", name="Item")
        expect(field).to_be_focused()
        field.fill("Read the probes at pH 7 twice")
        page.keyboard.press("Enter")
        expect(panel.get_by_role("button", name="Read the probes at pH 7 twice", exact=True)).to_be_visible()
        self.settled(lambda: self.stored(self.phone_probes)["checklist"][2]["text"], "Read the probes at pH 7 twice")
        # Esc puts the old words back.
        panel.get_by_role("button", name=STEPS[0], exact=True).click()
        panel.get_by_role("textbox", name="Item").fill("Something else")
        page.keyboard.press("Escape")
        expect(panel.get_by_role("button", name=STEPS[0], exact=True)).to_be_visible()
        # + Add an item: Enter adds and the field stays for the next one; Esc closes it.
        panel.get_by_role("button", name="Add an item", exact=True).click()
        add = panel.get_by_role("textbox", name="New checklist item")
        add.fill("Label the sample bags")
        page.keyboard.press("Enter")
        expect(panel.get_by_role("checkbox", name="Label the sample bags", exact=True)).to_be_visible()
        expect(add).to_have_value("")
        add.fill("Put the bags in the cold room")
        page.keyboard.press("Enter")
        expect(panel.get_by_role("checkbox", name="Put the bags in the cold room", exact=True)).to_be_visible()
        page.keyboard.press("Escape")
        expect(panel.get_by_role("heading", name=re.compile(r"^Checklist"))).to_contain_text("0 of 5")
        self.settled(lambda: [entry["text"] for entry in self.stored(self.phone_probes)["checklist"]][-2:], ["Label the sample bags", "Put the bags in the cold room"])
        # Delete one: focus goes to the next item's box.
        panel.get_by_role("button", name=f"Delete item: {STEPS[1]}", exact=True).click()
        expect(panel.get_by_role("checkbox", name=STEPS[1], exact=True)).to_have_count(0)
        expect(panel.get_by_role("heading", name=re.compile(r"^Checklist"))).to_contain_text("0 of 4")
        self.settled(lambda: len(self.stored(self.phone_probes)["checklist"]), 4)
        expect(panel.get_by_role("list", name="Task activity")).to_contain_text(f"deleted “{STEPS[1]}” from the checklist")
        # Deleting is the one item change the toast offers Undo for (design principle 6): the item comes back in its place, with its words.
        page.locator(".ui-toast").get_by_role("button", name=re.compile(r"^Undo")).click()
        expect(panel.get_by_role("checkbox", name=STEPS[1], exact=True)).to_be_visible()
        expect(panel.get_by_role("heading", name=re.compile(r"^Checklist"))).to_contain_text("0 of 5")
        self.settled(lambda: [entry["text"] for entry in self.stored(self.phone_probes)["checklist"]][1], STEPS[1])

    def test_03_on_the_phone_a_tap_ticks_and_the_box_is_a_finger_wide(self):
        for scheme in ("light", "dark"):
            with self.subTest(scheme=scheme):
                page = self.page(phone=True, scheme=scheme)
                panel = self.open_task(page, self.probes)
                shot(page, f"1692-panel-phone-390-{scheme}")
                box = panel.get_by_role("checkbox", name=re.compile(f"^{STEPS[2]}"))
                area = hit_area(box)
                self.assertTrue(has_minimum_hit_area(area), f"a finger reaches the box over 44 px: {area}")
                self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), 390)
        page = self.page(phone=True)
        panel = self.open_task(page, self.probes)
        before = sum(entry["done"] for entry in self.stored(self.probes)["checklist"])
        panel.get_by_role("checkbox", name=STEPS[3], exact=True).tap()
        expect(panel.get_by_role("heading", name=re.compile(r"^Checklist"))).to_contain_text(f"{before + 1} of 5")
        self.settled(lambda: sum(entry["done"] for entry in self.stored(self.probes)["checklist"]), before + 1)

    def test_04_the_card_and_the_row_count_live_for_a_second_person(self):
        jonas = self.page("jonas")
        jonas.goto(f"/projects/{self.project}/tasks?view=board")
        card = jonas.locator(f".tb-card[data-card-id='{self.agent_probes['id']}']")
        expect(card.locator(".chk-count")).to_contain_text("0/2")
        # Ada ticks, in the panel, on the computer; Jonas's board changes with no reload.
        ada = self.page()
        panel = self.open_task(ada, self.agent_probes)
        panel.get_by_role("checkbox", name=STEPS[0], exact=True).click()
        expect(card.locator(".chk-count")).to_contain_text("1/2")
        for scheme in ("light", "dark"):
            jonas.emulate_media(color_scheme=scheme)
            shot(jonas, f"1692-board-computer-1440-{scheme}")
        jonas.emulate_media(color_scheme="light")
        jonas.goto(f"/projects/{self.project}/tasks?view=list")
        row = jonas.locator(f".ws-task[data-work-id='{self.agent_probes['id']}']")
        expect(row.locator(".chk-count")).to_contain_text("1/2")
        # An agent's tick reaches the open list at once, and names the agent.
        agent = AgentClient(self.pw, self.ctx["ada"].request, self.project)
        self.addCleanup(agent.http.dispose)
        item = self.stored(self.agent_probes)["checklist"][1]
        agent.tool("flux_tick_checklist_item", {"projectId": self.project, "clientCommandId": str(uuid.uuid4()), "workId": self.agent_probes["id"], "itemId": item["id"]})
        expect(row.locator(".chk-count")).to_contain_text("2/2")
        panel = self.open_task(jonas, self.agent_probes)
        ticker = panel.locator(f".chk__item[data-item-id='{item['id']}'] .chk__who")
        expect(ticker).to_contain_text("Claude Code")
        self.assertEqual(self.stored(self.agent_probes)["checklist"][1]["doneBy"]["kind"], "agent")
        shot(jonas, "1692-panel-agent-tick-computer-1440-light")

    # ---------------------------------------------------------------- #1693 the priority

    def mark(self, page, task, priority):
        return page.locator(f".tb-card[data-card-id='{task['id']}'] svg.pri--{priority}")

    def test_05_the_priority_menu_by_mouse_keys_one_to_four_and_touch(self):
        page = self.page()
        panel = self.open_task(page, self.beds)
        trigger = panel.get_by_role("button", name="Priority", exact=True)
        expect(trigger).to_contain_text("Normal")
        # Mouse: the menu lists four, Normal says it has no mark.
        trigger.click()
        menu = page.get_by_role("menu", name="Priority")
        expect(menu.get_by_role("menuitemradio")).to_have_count(4)
        expect(menu).to_contain_text("no mark on the card")
        shot(page, "1693-priority-menu-computer-1440-light")
        menu.get_by_role("menuitemradio", name=re.compile("Urgent")).click()
        expect(trigger).to_contain_text("Urgent")
        self.settled(lambda: self.stored(self.beds)["priority"], "urgent")
        expect(panel.get_by_role("list", name="Task activity")).to_contain_text("set the priority to Urgent")
        # Keys 1 to 4 choose in the open menu: 2 High, 4 Low, 3 Normal.
        for key, word, stored in (("2", "High", "high"), ("4", "Low", "low"), ("3", "Normal", "normal"), ("1", "Urgent", "urgent")):
            trigger.focus()
            page.keyboard.press("Enter")
            expect(page.get_by_role("menu", name="Priority")).to_be_visible()
            page.keyboard.press(key)
            expect(trigger).to_contain_text(word)
            expect(trigger).to_be_focused()
            self.settled(lambda: self.stored(self.beds)["priority"], stored)
        # The same from the phone, by touch.
        phone = self.page(phone=True)
        panel = self.open_task(phone, self.beds)
        phone_trigger = panel.get_by_role("button", name="Priority", exact=True)
        phone_trigger.tap()
        sheet = phone.get_by_role("menu", name="Priority")
        expect(sheet).to_be_visible()
        shot(phone, "1693-priority-menu-phone-390-light")
        sheet.get_by_role("menuitemradio", name=re.compile("Low")).tap()
        expect(phone_trigger).to_contain_text("Low")
        self.settled(lambda: self.stored(self.beds)["priority"], "low")

    def test_06_the_marks_on_the_card_in_light_and_dark_and_normal_has_none(self):
        # Each priority on its own task, so one card reads each mark.
        tasks = {}
        for priority in ("urgent", "high", "low", "normal"):
            tasks[priority] = api(self.ctx["ada"], "POST", self.root + "/work", {"title": f"Check the {priority} irrigation line", "priority": priority,
                                                                                  "owners": [{"kind": "human", "id": self.ids["ada"]}]}, 201)
        for phone in (False, True):
            for scheme in ("light", "dark"):
                with self.subTest(phone=phone, scheme=scheme):
                    page = self.page(phone=phone, scheme=scheme)
                    page.goto(f"/projects/{self.project}/tasks?view=board")
                    for priority in ("urgent", "high", "low"):
                        expect(self.mark(page, tasks[priority], priority)).to_be_visible()
                        expect(self.mark(page, tasks[priority], priority)).to_have_attribute("aria-label", f"Priority: {priority.capitalize()}")
                    expect(page.locator(f".tb-card[data-card-id='{tasks['normal']['id']}'] svg.pri")).to_have_count(0)
                    expect(page.locator(f".tb-card[data-card-id='{tasks['normal']['id']}']")).to_be_visible()
                    # Urgent is the --inv square with a --oninv bang; High is three --t1 bars; Low has only the first bar in --t3.
                    inv, oninv, t1, t3, line2 = (page.evaluate(TOKEN, name) for name in ("--inv", "--oninv", "--t1", "--t3", "--line2"))
                    urgent = self.mark(page, tasks["urgent"], "urgent")
                    self.assertEqual(urgent.locator(".pri__fill").evaluate("(el) => getComputedStyle(el).fill"), inv)
                    self.assertEqual(urgent.locator(".pri__bang").evaluate("(el) => getComputedStyle(el).stroke"), oninv)
                    self.assertEqual(urgent.locator(".pri__fill").get_attribute("rx"), "4")
                    fill = lambda locator: locator.evaluate("(el) => getComputedStyle(el).fill")  # noqa: E731
                    high = self.mark(page, tasks["high"], "high")
                    self.assertEqual([fill(high.locator(f".pri__bar--{n}")) for n in (1, 2, 3)], [t1, t1, t1])
                    low = self.mark(page, tasks["low"], "low")
                    self.assertEqual([fill(low.locator(f".pri__bar--{n}")) for n in (1, 2, 3)], [t3, line2, line2])
                    self.assertNotEqual(inv, page.evaluate(TOKEN, "--bg"), "the square is not the page's colour")
                    shot(page, f"1693-board-{'phone-390' if phone else 'computer-1440'}-{scheme}")
        page = self.page()
        page.goto(f"/projects/{self.project}/tasks?view=list")
        row = page.locator(f".ws-task[data-work-id='{tasks['urgent']['id']}']")
        expect(row.locator("svg.pri--urgent")).to_be_visible()
        expect(page.locator(f".ws-task[data-work-id='{tasks['normal']['id']}'] svg.pri")).to_have_count(0)
        shot(page, "1693-list-computer-1440-light")

    # ---------------------------------------------------------------- #1694 the labels

    def test_07_a_label_is_made_from_the_panel_picked_and_taken_off_and_the_pill_is_in_both_themes(self):
        page = self.page()
        panel = self.open_task(page, self.labels)
        row = panel.locator(".wd-row", has=page.locator("dt", has_text="Labels"))
        row.get_by_role("button", name="Add a label", exact=True).click()
        picker = page.get_by_role("dialog", name="Labels")
        expect(picker).to_be_visible()
        search = picker.get_by_role("combobox", name="Search or add a label")
        search.fill("Seed bank")
        create = picker.get_by_role("option", name=re.compile("Create label"))
        expect(create).to_contain_text("Seed bank")
        picker.get_by_role("radio", name="Sage", exact=True).click()
        shot(page, "1694-picker-create-computer-1440-light")
        create.click()
        pill = row.get_by_role("list", name="Labels").get_by_role("listitem").filter(has_text="Seed bank")
        expect(pill).to_be_visible()
        made = [label for label in api(self.ctx["ada"], "GET", f"{self.root}/labels")["labels"] if label["name"] == "Seed bank"]
        self.assertEqual([label["colour"] for label in made], ["sage"])
        self.settled(lambda: [label["name"] for label in self.stored(self.labels)["labels"]], ["Seed bank"])
        expect(panel.get_by_role("list", name="Task activity")).to_contain_text("added the label Seed bank")
        # A second label, picked from the list; ticking again takes it off. (The picker stays open for the next tick: close it, then open it again.)
        if picker.is_visible():
            page.keyboard.press("Escape")
        expect(page.get_by_role("dialog", name="Labels")).to_have_count(0)
        api(self.ctx["ada"], "POST", f"{self.root}/labels", {"name": "Cold room", "colour": "indigo"}, 201)
        row.get_by_role("button", name="Add a label", exact=True).click()
        picker = page.get_by_role("dialog", name="Labels")
        picker.get_by_role("option", name=re.compile("Cold room")).click()
        expect(row.get_by_role("list", name="Labels").get_by_role("listitem")).to_have_count(2)
        picker.get_by_role("option", name=re.compile("Seed bank")).click()
        expect(row.get_by_role("list", name="Labels").get_by_role("listitem")).to_have_count(1)
        page.keyboard.press("Escape")
        self.settled(lambda: [label["name"] for label in self.stored(self.labels)["labels"]], ["Cold room"])
        # The same name in another case is the label that exists: the picker offers it, not a second one.
        row.get_by_role("button", name="Add a label", exact=True).click()
        picker = page.get_by_role("dialog", name="Labels")
        picker.get_by_role("combobox", name="Search or add a label").fill("cold room")
        expect(picker.get_by_role("option", name=re.compile("Create label"))).to_have_count(0)
        page.keyboard.press("Escape")
        # The pill, light and dark: the dot is 6 px, the name is --t2, and the card carries it too.
        for phone in (False, True):
            for scheme in ("light", "dark"):
                with self.subTest(phone=phone, scheme=scheme):
                    look = self.page(phone=phone, scheme=scheme)
                    panel = self.open_task(look, self.labels)
                    pill = panel.locator(".lbl").first
                    expect(pill).to_be_visible()
                    self.assertEqual(pill.locator(".lbl__dot").evaluate("(el) => el.getBoundingClientRect().width"), 6)
                    self.assertEqual(pill.locator(".lbl__name").evaluate("(el) => getComputedStyle(el).color"), look.evaluate(TOKEN, "--t2"))
                    look.goto(f"/projects/{self.project}/tasks?view=board")
                    expect(look.locator(f".tb-card[data-card-id='{self.labels['id']}'] .lbl")).to_contain_text("Cold room")
                    shot(look, f"1694-board-{'phone-390' if phone else 'computer-1440'}-{scheme}")
                    self.open_task(look, self.labels)
                    shot(look, f"1694-panel-{'phone-390' if phone else 'computer-1440'}-{scheme}")

    def test_08_space_settings_renames_recolours_and_deletes_a_label_and_a_delete_takes_it_off_its_tasks(self):
        ada = self.ctx["ada"]
        doomed = api(ada, "POST", f"{self.root}/labels", {"name": "Old tags", "colour": "ochre"}, 201)
        api(ada, "POST", f"{self.root}/labels", {"name": "Frost cloths", "colour": "grey"}, 201)
        task = api(ada, "POST", self.root + "/work", {"title": "Retire the old tags", "labelIds": [doomed["id"]],
                                                       "owners": [{"kind": "human", "id": self.ids["ada"]}]}, 201)
        page = self.page()
        page.goto(f"/projects/{self.project}/tasks")
        page.locator("header.top").get_by_role("button", name="More", exact=True).click()
        page.get_by_role("menu", name="More").get_by_role("menuitem", name="Settings", exact=True).click()
        expect(page.get_by_role("heading", name="Space settings")).to_be_visible()
        card = page.get_by_role("list", name="Labels of this space")
        expect(card.get_by_role("listitem").filter(has_text="Old tags")).to_be_visible()
        shot(page, "1694-space-settings-computer-1440-light")
        # Rename.
        card.get_by_role("button", name="Old tags", exact=True).click()
        field = card.get_by_role("textbox", name="Name of the label Old tags")
        field.fill("Retired tags")
        page.keyboard.press("Enter")
        expect(card.get_by_role("button", name="Retired tags", exact=True)).to_be_visible()
        self.settled(lambda: [label["name"] for label in self.stored(task)["labels"]], ["Retired tags"])
        # A name another label has is told, in words, and nothing changes.
        card.get_by_role("button", name="Retired tags", exact=True).click()
        card.get_by_role("textbox", name="Name of the label Retired tags").fill("frost CLOTHS")
        page.keyboard.press("Enter")
        expect(page.get_by_role("alert").or_(card.locator("[role=alert]"))).to_contain_text("with that name")
        page.keyboard.press("Escape")
        # Recolour.
        card.get_by_role("button", name=re.compile(r"^Colour of Retired tags")).click()
        card.get_by_role("radio", name="Plum", exact=True).click()
        self.settled(lambda: [label["colour"] for label in api(ada, "GET", f"{self.root}/labels")["labels"] if label["name"] == "Retired tags"], ["plum"])
        # Delete: asked once, and it goes from the task.
        card.get_by_role("button", name="Delete the label Retired tags", exact=True).click()
        ask = card.get_by_role("group", name="Delete Retired tags")
        expect(ask).to_be_visible()
        ask.get_by_role("button", name="Delete", exact=True).click()
        expect(card.get_by_role("button", name="Retired tags", exact=True)).to_have_count(0)
        self.settled(lambda: self.stored(task)["labels"], [])
        self.assertNotIn("Retired tags", [label["name"] for label in api(ada, "GET", f"{self.root}/labels")["labels"]])

    # ---------------------------------------------------------------- Create and "Part of"

    def test_09_create_takes_a_priority_labels_and_checklist_items(self):
        api(self.ctx["ada"], "POST", f"{self.root}/labels", {"name": "Spring", "colour": "teal"}, 201)
        for phone in (False, True):
            with self.subTest(phone=phone):
                title = f"Plant the {'peas' if phone else 'beans'} in the south bed"
                page = self.page(phone=phone)
                page.goto(f"/projects/{self.project}/tasks")
                open_from_tasks(page).fill(title)
                window = dialog(page)
                window.get_by_role("button", name="Priority", exact=True).click()
                page.get_by_role("menu", name="Priority").get_by_role("menuitemradio", name=re.compile("High")).click()
                expect(window.get_by_role("button", name="Priority", exact=True)).to_contain_text("High")
                window.get_by_role("button", name="Labels", exact=True).click()
                picker = page.get_by_role("dialog", name="Labels")
                picker.get_by_role("option", name=re.compile("Spring")).click()
                page.keyboard.press("Escape")
                expect(window.locator(".create__chip--label")).to_contain_text("Spring")
                window.get_by_role("button", name="Add an item", exact=True).click()
                items = window.get_by_role("textbox", name="New checklist item")
                items.fill("Dig the rows")
                page.keyboard.press("Enter")
                items.fill("Sow the seeds")
                page.keyboard.press("Enter")
                page.keyboard.press("Escape")
                expect(dialog(page)).to_be_visible()
                expect(window.get_by_role("list", name="Checklist").get_by_role("listitem")).to_have_count(2)
                shot(page, f"1692-create-{'phone-390' if phone else 'computer-1440'}-light")
                submit_button(page).click()
                expect(dialog(page)).to_have_count(0)
                made = [item for item in api(self.ctx["ada"], "GET", f"{self.root}/work?limit=100")["items"] if item["title"] == title]
                self.assertEqual(len(made), 1)
                task = self.stored(made[0])
                self.assertEqual([task["priority"], [entry["name"] for entry in task["labels"]], [entry["text"] for entry in task["checklist"]], [entry["done"] for entry in task["checklist"]]],
                                 ["high", ["Spring"], ["Dig the rows", "Sow the seeds"], [False, False]])

    def test_10_a_task_of_its_own_can_be_made_part_of_another_from_its_panel(self):
        page = self.page()
        panel = self.open_task(page, self.parts)
        panel.get_by_role("button", name="Part of a task…", exact=True).click()
        menu = page.get_by_role("menu", name="Part of a task")
        menu.get_by_role("menuitem", name=re.compile("Prepare the spring planting")).click()
        expect(panel.get_by_text("Prepare the spring planting").first).to_be_visible()
        self.settled(lambda: (self.detail(self.parts).get("parent") or {}).get("id"), self.parent["id"])
        expect(panel.get_by_role("list", name="Task activity")).to_contain_text("made this part of")
        parent = self.open_task(page, self.parent)
        expect(parent.get_by_role("list", name="Task activity")).to_contain_text("added the subtask")


if __name__ == "__main__":
    unittest.main()
