"""#1695 and #1696 (C-93; founder direction, Hubert, 2026-12-08): a card has a place in its column that everyone in the space shares (a drag with the mouse, Alt+Up and
Alt+Down, a long press and a drag on the phone; a second person sees it move), and the toolbar is search, quick chips, Filter and View, with the filters in the address.
Real records through the API; Chromium (FLUX_UI_BROWSER)."""
from __future__ import annotations

import re
import unittest
import uuid

from playwright.sync_api import Page, expect, sync_playwright

from create_window import dialog  # noqa: F401  (kept for parity with the other task modules)
from message_gestures import touch
from task_view import choose_view
from test_app_shell import ORIGIN, UI_BROWSER, UPSTREAM, shot, start_forwarder
from test_work_pagination import api

PASSWORD = "Everyone shares the order"
PEOPLE = {"ada": "Ada Kowalska", "jonas": "Jonas Berg"}
TITLES = ["Sand the transom", "Seal the hatch", "Order a new impeller", "Check the fuel lines", "Sweep the slipway"]


class TasksOrderToolbar(unittest.TestCase):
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
            emails[key] = f"order-{key}-{stamp}@example.test"
            api(cls.ctx[key], "POST", "/api/auth/sign-up/email", {"name": name, "email": emails[key], "password": PASSWORD})
            cls.ids[key] = api(cls.ctx[key], "GET", "/api/v1/me")["user"]["id"]
        ada = cls.ctx["ada"]
        workspace = api(ada, "POST", "/api/v1/workspaces", {"name": "Harbour repair shop"}, 201)["id"]
        api(ada, "POST", f"/api/v1/workspaces/{workspace}/members", {"email": emails["jonas"], "role": "member"}, 201)
        cls.project = api(ada, "POST", f"/api/v1/workspaces/{workspace}/projects", {"name": "Boat engines", "visibility": "workspace"}, 201)["id"]
        cls.root = f"/api/v1/projects/{cls.project}"
        cls.label = api(ada, "POST", f"{cls.root}/labels", {"name": "Hardware", "colour": "teal"}, 201)
        human = lambda key: {"kind": "human", "id": cls.ids[key]}  # noqa: E731
        # Made oldest first: the newest is on top, so the column reads Sweep, Check, Order, Seal, Sand.
        extra = [{"owners": [human("ada")], "priority": "urgent", "labelIds": [cls.label["id"]]}, {"owners": [human("ada"), human("jonas")]}, {"owners": [human("jonas")]}, {}, {"priority": "urgent"}]
        cls.tasks = {title: api(ada, "POST", f"{cls.root}/work", {"title": title, **more}, 201) for title, more in zip(TITLES, extra)}

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def page(self, who="ada", phone=False, scheme="light") -> Page:
        ctx = self.browser.new_context(base_url=ORIGIN, storage_state=self.ctx[who].storage_state(), color_scheme=scheme,
                                       viewport={"width": 390 if phone else 1440, "height": 844 if phone else 900},
                                       device_scale_factor=2 if phone else 1, is_mobile=phone, has_touch=phone, locale="en-GB", service_workers="block")
        self.addCleanup(ctx.close)
        page = ctx.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught browser errors"))
        return page

    def stored(self, status="open") -> list[str]:
        """The titles of a column in the order the server has them."""
        read = api(self.ctx["ada"], "GET", f"/api/v1/projects/{self.project}/work-view?purpose=tasks&group={status}&limit=50")
        return [item["title"] for item in read["items"]]

    def titles(self, page: Page, column="open") -> list[str]:
        return page.locator(f".tb-col[data-column='{column}'] .tb-card__title").all_inner_texts()

    def board(self, page: Page, **query) -> None:
        extra = "".join(f"&{key}={value}" for key, value in query.items())
        page.goto(f"/projects/{self.project}/tasks?view=board{extra}")
        expect(page.locator(".tb-col[data-column='open'] .tb-card").first).to_be_visible()

    def reset(self) -> None:
        """Puts the five tasks back in the order they were made (newest on top)."""
        for title in TITLES:
            api(self.ctx["ada"], "POST", f"/api/v1/work/{self.tasks[title]['id']}/place", {"edge": "top"}, 200)

    # ---------------------------------------------------------------- the order

    def test_01_a_drag_with_the_mouse_puts_a_card_above_or_below_another_and_an_ink_line_shows_where(self):
        self.reset()
        page = self.page()
        self.board(page)
        self.assertEqual(self.titles(page), list(reversed(TITLES)), "the newest task is on top")
        source = page.locator(".tb-col[data-column='open'] .tb-card", has_text="Sweep the slipway")
        target = page.locator(".tb-col[data-column='open'] .tb-card", has_text="Order a new impeller")
        box, aim = source.bounding_box(), target.bounding_box()
        assert box and aim
        page.mouse.move(box["x"] + 30, box["y"] + 10)
        page.mouse.down()
        page.mouse.move(box["x"] + 30, box["y"] + 40, steps=4)
        page.mouse.move(aim["x"] + 30, aim["y"] + aim["height"] - 6, steps=10)
        expect(page.locator(".tb-card.is-slot-before, .tb-card.is-slot-after")).to_have_count(1)
        line = page.locator(".tb-card.is-slot-before, .tb-card.is-slot-after").first
        self.assertEqual(line.evaluate("el => getComputedStyle(el, el.classList.contains('is-slot-before') ? '::before' : '::after').height"), "2px", "the ink line is 2 px")
        shot(page, "1695-drag-line-computer")
        page.mouse.up()
        expected = ["Check the fuel lines", "Order a new impeller", "Sweep the slipway", "Seal the hatch", "Sand the transom"]
        expect(page.locator(".tb-col[data-column='open'] .tb-card__title").nth(2)).to_have_text("Sweep the slipway")
        self.assertEqual(self.titles(page), expected)
        page.wait_for_function("() => !document.querySelector('.tb-card.is-saving')")
        self.assertEqual(self.stored(), expected, "the server has the same order")
        # A reload, and the List grouped by Status, show it too.
        self.board(page)
        self.assertEqual(self.titles(page), expected)
        page.goto(f"/projects/{self.project}/tasks?view=list")
        expect(page.locator(".ws-task").first).to_be_visible()
        expect(page.locator("#ws-open .ws-task")).to_have_count(5)

    def test_02_alt_up_and_alt_down_move_the_focused_card_and_the_focus_stays(self):
        self.reset()
        page = self.page()
        self.board(page)
        card = page.locator(".tb-col[data-column='open'] .tb-card", has_text="Sweep the slipway")
        button = card.locator(".tb-card__open")
        button.focus()
        spoken = page.locator(".tb-wrap > p[aria-live='polite']")

        def press(key: str) -> None:
            page.keyboard.press(key)
            page.wait_for_function("() => !document.querySelector('.tb-card.is-saving')")
            expect(button).to_be_focused()  # the card is moved in the list; the focus is on it again before the next key

        press("Alt+ArrowDown")
        expect(spoken).to_contain_text("is now 2 of 5")
        self.assertEqual(self.titles(page)[:3], ["Check the fuel lines", "Sweep the slipway", "Order a new impeller"])
        expect(button).to_be_focused()
        press("Alt+ArrowDown")
        expect(spoken).to_contain_text("is now 3 of 5")
        self.assertEqual(self.titles(page)[:3], ["Check the fuel lines", "Order a new impeller", "Sweep the slipway"])
        press("Alt+ArrowUp")
        expect(spoken).to_contain_text("is now 2 of 5")
        press("Alt+ArrowUp")
        expect(spoken).to_contain_text("is now 1 of 5")
        press("Alt+ArrowUp")
        expect(spoken).to_contain_text("already first")
        self.assertEqual(self.titles(page)[0], "Sweep the slipway")
        page.wait_for_function("() => !document.querySelector('.tb-card.is-saving')")
        self.assertEqual(self.stored()[0], "Sweep the slipway")

    def test_03_on_the_phone_a_long_press_and_a_drag_move_a_card_within_the_shown_status(self):
        self.reset()
        page = self.page(phone=True)
        self.board(page)
        cards = page.locator(".tb-col[data-column='open']:not([hidden]) .tb-card")
        first, third = cards.nth(0).bounding_box(), cards.nth(2).bounding_box()
        assert first and third
        x, y, goal = first["x"] + 80, first["y"] + first["height"] / 2, third["y"] + third["height"] + 4
        # The touch pointer's own events (a long press, then a drag), as the Spaces list's check sends them.
        card = cards.nth(0)
        touch(card, "pointerdown", x, y)
        page.wait_for_timeout(650)
        for step in range(1, 11):
            touch(card, "pointermove", x, y + (goal - y) * step / 10)
            page.wait_for_timeout(16)
        page.wait_for_timeout(260)
        expect(page.locator(".tb-col__list[data-reordering]")).to_have_count(1)  # the long press lifted the card
        touch(card, "pointerup", x, goal)
        expect(page.locator(".tb-col__list[data-reordering]")).to_have_count(0)  # the drop ended the drag
        page.wait_for_function("() => !document.querySelector('.tb-card.is-saving')")
        self.assertEqual(self.stored()[:3], ["Check the fuel lines", "Order a new impeller", "Sweep the slipway"])
        self.assertEqual(self.titles(page)[:3], ["Check the fuel lines", "Order a new impeller", "Sweep the slipway"])

    def test_04_a_second_person_sees_the_move_within_two_seconds(self):
        self.reset()
        watcher = self.page("jonas")
        self.board(watcher)
        self.assertEqual(self.titles(watcher)[0], "Sweep the slipway")
        api(self.ctx["ada"], "POST", f"/api/v1/work/{self.tasks['Sweep the slipway']['id']}/place", {"edge": "bottom"}, 200)
        watcher.wait_for_function("() => document.querySelector(\".tb-col[data-column='open'] .tb-card__title\")?.textContent !== 'Sweep the slipway'", timeout=2000)
        self.assertEqual(self.titles(watcher)[-1], "Sweep the slipway")

    # ---------------------------------------------------------------- the toolbar

    def test_05_the_chips_and_each_filter_section_on_the_computer_and_the_phone_and_the_address_round_trip(self):
        self.reset()
        for phone in (False, True):
            with self.subTest(phone=phone):
                page = self.page(phone=phone)
                self.board(page)
                bar = page.locator(".tb-bar")
                for name in ("Mine", "This week", "Urgent"):
                    expect(bar.get_by_role("button", name=name, exact=True)).to_have_attribute("aria-pressed", "false")
                # Urgent is a chip: two urgent tasks, and the address says so.
                bar.get_by_role("button", name="Urgent", exact=True).click()
                expect(bar.get_by_role("button", name="Urgent", exact=True)).to_have_attribute("aria-pressed", "true")
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(2)
                self.assertIn("priority=urgent", page.url)
                # Mine on top of it: only Ada's urgent task; "1 of 5 tasks".
                bar.get_by_role("button", name="Mine", exact=True).click()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(1)
                expect(bar.locator(".tb-count")).to_have_text("1 of 5 tasks")
                bar.get_by_role("button", name="Clear filters", exact=True).click()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(5)
                # Each section of Filter: People, Labels, Due, Priority.
                bar.get_by_role("button", name=re.compile(r"^Filter")).click()
                sheet = page.get_by_role("dialog", name="Filter")
                for section in ("People", "Labels", "Due", "Priority"):
                    expect(sheet.get_by_role("heading", name=section)).to_be_visible()
                sheet.get_by_label("Jonas Berg").check()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(2)
                sheet.get_by_label("No owner").check()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(4)
                sheet.get_by_role("checkbox", name=re.compile("Urgent$")).check()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(1)
                shot(page, f"1696-filter-{'phone-390' if phone else 'computer-1440'}")
                expect(sheet.get_by_role("button", name="Clear filters")).to_be_enabled()
                sheet.get_by_role("button", name="Clear filters").click()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(5)
                sheet.get_by_label("Hardware").check()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(1)
                sheet.get_by_label("No date").check()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(1)
                sheet.get_by_label("Hardware").uncheck()
                sheet.get_by_label("No date").uncheck()
                sheet.get_by_label("Jonas Berg").check()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(2)
                page.keyboard.press("Escape")
                # The address holds it: a shared link opens the same filtered view, and Back removes the choice.
                shared = page.url
                self.assertIn("people=human", shared)
                other = self.page(phone=phone)
                other.goto(shared)
                expect(other.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(2)
                expect(other.locator(".tb-active")).to_contain_text("Jonas Berg")
                page.go_back()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(5)
                page.go_forward()
                expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(2)
                other.locator(".tb-active").get_by_role("button", name=re.compile("^Remove")).click()
                expect(other.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(5)
                self.assertNotIn("people=", other.url)

    def test_06_the_list_is_grouped_by_person_with_a_task_of_two_owners_under_each_and_filters_on_the_server(self):
        self.reset()
        page = self.page()
        page.goto(f"/projects/{self.project}/tasks?view=list")
        expect(page.locator(".ws-task").first).to_be_visible()
        page.get_by_role("button", name=re.compile(r"^View, ")).click()
        page.get_by_role("radiogroup", name="Group the List by").get_by_role("radio", name="Person").click()
        expect(page.locator(".ws-group__h", has_text="Ada Kowalska")).to_be_visible()
        both = page.locator(f".ws-task[data-work-id='{self.tasks['Seal the hatch']['id']}']")
        expect(both).to_have_count(2)
        expect(page.locator(".ws-group__h", has_text="No owner")).to_be_visible()
        self.assertIn("group=person", page.url)
        expect(page.get_by_role("button", name="View, List · Person")).to_be_visible()
        shot(page, "1696-list-by-person")
        # A filter narrows the List on the server: the total in its pager follows.
        page.get_by_role("button", name="Urgent", exact=True).click()
        expect(page.get_by_role("navigation", name="Work pages")).to_contain_text("2 tasks")
        choose_view(page, "Board")
        expect(page.locator(".tb-col[data-column='open'] .tb-card")).to_have_count(2)


if __name__ == "__main__":
    unittest.main()
