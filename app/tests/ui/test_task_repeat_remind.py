"""#1697, #1698 (C-94; founder direction, Hubert, 2026-12-08): a task repeats, and a person can ask to be reminded of a task.

- Repeat: the due day's picker has a Repeat section; "Every 2 weeks on Friday" is saved at once and the panel says "↻ Every 2 weeks on Friday"; Done
  (key 4) makes exactly one next task in To do with ↻, Undo takes it back, Done again makes one; Custom… sets every 3 days.
- Remind me: the panel's row sets a reminder from a date and a time; at its time it is an item of the Inbox, "Reminder · #N …", with Open and Remind me
  later; Remind me later sets it again 3 hours ahead and puts the item away; a reminder on a task that was finished since says Done. Computer and phone 390,
  light and dark.

Real records through the API; Chromium and WebKit (FLUX_UI_BROWSER). Synthetic content only. The worker's own tick fires a reminder (once a minute), so the
reminder test waits for it: nothing is faked in the application.
"""
from __future__ import annotations

import datetime
import json
import re
import time
import unittest
import urllib.parse
import uuid

from playwright.sync_api import expect, sync_playwright

from test_app_shell import ORIGIN, UI_BROWSER, UPSTREAM, shot, start_forwarder
from test_work_pagination import api

PASSWORD = "Repeat it, remind me, mark it done"
SETTLED = "() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity)"
# The browser's own day and clock a given number of seconds ahead, as the panel's fields read them.
AHEAD = """(seconds) => { const d = new Date(Date.now() + seconds * 1000); const p = (n) => String(n).padStart(2, '0');
  return [`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, `${p(d.getHours())}:${p(d.getMinutes())}`]; }"""


def day(offset: int) -> str:
    return (datetime.date.today() + datetime.timedelta(days=offset)).isoformat()


def friday() -> datetime.date:
    today = datetime.date.today()
    return today + datetime.timedelta(days=(4 - today.weekday()) % 7 or 7)


class TaskRepeatRemind(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        print(f"ACTUAL_UI_ENGINE={cls.browser.browser_type.name}", flush=True)
        expect.set_options(timeout=10000)
        stamp = uuid.uuid4().hex[:8]
        cls.ada = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
        api(cls.ada, "POST", "/api/auth/sign-up/email", {"name": "Ada Kowalska", "email": f"repeat-ada-{stamp}@example.test", "password": PASSWORD})
        cls.me = api(cls.ada, "GET", "/api/v1/me")["user"]["id"]
        workspace = api(cls.ada, "POST", "/api/v1/workspaces", {"name": "Soil lab"}, 201)["id"]
        cls.project = api(cls.ada, "POST", f"/api/v1/workspaces/{workspace}/projects", {"name": "Field survey", "visibility": "workspace"}, 201)["id"]
        cls.root = f"/api/v1/projects/{cls.project}"
        owner = [{"kind": "human", "id": cls.me}]
        make = lambda body: api(cls.ada, "POST", cls.root + "/work", {"owners": owner, **body}, 201)  # noqa: E731
        cls.weekly = make({"title": "Calibrate the soil probes", "dueOn": friday().isoformat(), "checklist": ["Rinse the probes", "Read the probes"]})
        cls.custom = make({"title": "Water the north beds"})
        cls.barrel = make({"title": "Check the rain barrel", "dueOn": day(1), "repeat": {"unit": "day", "every": 1}, "checklist": ["Read the level"]})
        cls.trays = make({"title": "Order the seed trays"})
        cls.sheets = make({"title": "Print the survey sheets"})
        cls.finished = make({"title": "Label the sample bags"})

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def page(self, phone=False, scheme="light"):
        ctx = self.browser.new_context(base_url=ORIGIN, storage_state=self.ada.storage_state(), color_scheme=scheme,
                                       viewport={"width": 390 if phone else 1440, "height": 844 if phone else 900},
                                       device_scale_factor=2 if phone else 1, is_mobile=phone, has_touch=phone, locale="en-GB", service_workers="block")
        self.addCleanup(ctx.close)
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught browser errors"))
        return page

    def stored(self, task):
        return api(self.ada, "GET", f"/api/v1/work/{task['id']}")

    def named(self, title):
        return [item for item in api(self.ada, "GET", f"{self.root}/work?limit=100")["items"] if item["title"] == title]

    def open_task(self, page, task):
        page.goto(f"/projects/{self.project}/tasks?open=work:{task['id']}")
        panel = page.locator("#details")
        expect(panel.locator(f".wd[data-detail-id='{task['id']}']")).to_be_visible()
        expect(panel.get_by_role("list", name="Task activity")).to_be_visible()
        page.wait_for_function(SETTLED)
        return panel

    def settled(self, read, want):
        deadline = time.monotonic() + 10
        found = read()
        while found != want and time.monotonic() < deadline:
            time.sleep(0.2)
            found = read()
        self.assertEqual(found, want)

    def reminder(self, task):
        return api(self.ada, "GET", f"/api/v1/work/{task['id']}/reminder")["reminder"]

    # ---------------------------------------------------------------- #1698 repeat

    def test_01_the_due_picker_sets_a_repeat_and_the_panel_says_it(self):
        page = self.page()
        panel = self.open_task(page, self.weekly)
        row = panel.locator(".wd-row", has=page.locator("dt", has_text="Due"))
        row.get_by_role("button", name=re.compile(r"^Due ")).click()
        picker = page.get_by_role("dialog").filter(has=page.get_by_role("radiogroup", name="Repeat"))
        group = picker.get_by_role("radiogroup", name="Repeat")
        expect(group.get_by_role("radio")).to_have_count(7)
        self.assertEqual([option.inner_text().strip() for option in group.get_by_role("radio").all()],
                         ["Never", "Every day", "Every weekday", "Every week on Friday", "Every 2 weeks on Friday", f"Every month on the {ordinal(friday().day)}", "Custom…"])
        group.get_by_role("radio", name="Every 2 weeks on Friday").click()
        self.settled(lambda: self.stored(self.weekly)["repeat"], {"unit": "week", "every": 2, "weekdays": [5]})
        expect(picker.get_by_text(re.compile(r"^When #\d+ is done, the next one appears in To do for"))).to_be_visible()
        shot(page, "1698-due-picker-repeat-computer-1440-light")
        page.keyboard.press("Escape")
        expect(row).to_contain_text("↻ Every 2 weeks on Friday")
        # The history says it; the card says it with ↻.
        expect(panel.get_by_role("list", name="Task activity")).to_contain_text("set the repeat to every 2 weeks on Friday")
        page.goto(f"/projects/{self.project}/tasks")
        expect(page.locator(".tb-card, .ws-item", has_text="Calibrate the soil probes").first.locator(".rpt-mark")).to_be_visible()

    def test_02_custom_sets_every_three_days_and_a_repeat_without_a_day_sets_today(self):
        page = self.page()
        panel = self.open_task(page, self.custom)
        row = panel.locator(".wd-row", has=page.locator("dt", has_text="Due"))
        row.get_by_role("button", name=re.compile(r"^Due")).click()
        picker = page.get_by_role("dialog").filter(has=page.get_by_role("radiogroup", name="Repeat"))
        picker.get_by_role("radio", name="Custom…").click()
        custom = picker.get_by_role("group", name="Custom repeat")
        custom.get_by_label("Every how many").fill("3")
        # The Unit choices are a radio group too (#1777): one Tab stop, the chosen unit, and an arrow chooses the next or previous one.
        units = custom.get_by_role("radiogroup", name="Unit").get_by_role("radio")
        expect(custom.get_by_role("radiogroup", name="Unit").locator("[role=radio][tabindex='0']")).to_have_count(1)
        units.first.focus()
        page.keyboard.press("ArrowDown")
        expect(units.nth(1)).to_be_focused()
        expect(units.nth(1)).to_have_attribute("aria-checked", "true")
        expect(units.nth(1)).to_have_attribute("tabindex", "0")
        page.keyboard.press("ArrowUp")
        expect(units.first).to_be_focused()
        expect(units.first).to_have_attribute("aria-checked", "true")
        custom.get_by_role("radio", name="days").click()
        custom.get_by_role("button", name="Done").click()
        self.settled(lambda: self.stored(self.custom)["repeat"], {"unit": "day", "every": 3})
        self.assertEqual(self.stored(self.custom)["dueOn"], datetime.date.today().isoformat(), "a repeat without a due day sets today")
        expect(picker.get_by_role("radio", name=re.compile(r"^Custom"))).to_be_focused()
        page.keyboard.press("Escape")
        expect(row).to_contain_text("↻ Every 3 days")

    def test_03_done_makes_exactly_one_next_task_and_undo_takes_it_back(self):
        page = self.page()
        page.goto(f"/projects/{self.project}/tasks")
        row = page.get_by_role("button", name=re.compile("Check the rain barrel")).first
        expect(row).to_be_visible()
        row.focus()
        page.keyboard.press("4")
        toast = page.locator(".ui-toast").filter(has_text="moved to Done")
        expect(toast).to_be_visible()
        self.settled(lambda: sorted(item["status"] for item in self.named("Check the rain barrel")), ["done", "open"])
        made = [item for item in self.named("Check the rain barrel") if item["status"] == "open"][0]
        self.assertEqual((made["dueOn"], made["repeat"], [item["done"] for item in made["checklist"]]), (day(2), {"unit": "day", "every": 1}, [False]))
        expect(page.locator(".tb-card", has_text="Check the rain barrel").locator(".rpt-mark").first).to_be_visible()
        toast.get_by_role("button", name=re.compile(r"^Undo")).click()
        self.settled(lambda: [item["status"] for item in self.named("Check the rain barrel")], ["open"])
        # Undo took the next task away on the server; the board drops its card with its next read. Both cards have this title and the next one
        # sits on top of the column (the task order, C-93), so pressing 4 before that read lands on a card that is already gone (404).
        expect(page.locator(".tb-card", has_text="Check the rain barrel")).to_have_count(1)
        row = page.get_by_role("button", name=re.compile("Check the rain barrel")).first
        row.focus()
        page.keyboard.press("4")
        self.settled(lambda: sorted(item["status"] for item in self.named("Check the rain barrel")), ["done", "open"])

    # ---------------------------------------------------------------- #1697 remind me

    def test_04_a_reminder_comes_to_the_inbox_with_open_and_remind_me_later(self):
        page = self.page()
        panel = self.open_task(page, self.trays)
        row = panel.locator(".wd-row", has=page.locator("dt", has_text="Remind me"))
        expect(row).to_contain_text("Not set")
        row.get_by_role("button").first.click()
        menu = page.get_by_role("menu", name="Remind me")
        expect(menu.get_by_role("menuitemradio", name="Tomorrow")).to_be_visible()
        expect(menu.get_by_role("menuitemradio", name="Next Monday")).to_be_visible()
        shot(page, "1697-remind-me-menu-computer-1440-light")
        menu.get_by_role("menuitemradio", name="Pick a date and time…").click()
        # The field takes whole minutes: 170 s ahead is 111 to 170 s whatever second it is, past the minute the server asks for.
        soon_day, soon_time = page.evaluate(AHEAD, 170)
        pick = panel.locator(".wd-remind-pick")
        pick.get_by_label("Reminder day").fill(soon_day)
        page.keyboard.press("Enter")
        pick.get_by_label("Reminder time").fill(soon_time)
        page.keyboard.press("Enter")
        pick.get_by_role("button", name="Set").click()
        expect(row).to_contain_text("only you")
        self.assertIsNotNone(self.reminder(self.trays))
        self.assertNotIn("reminder", self.stored(self.trays), "the task itself holds none: it is the person's own")
        # A second one by the API, on a task that is finished before it comes: the reminder still comes and says Done.
        later = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=100)).isoformat()
        for task in (self.sheets, self.finished):
            api(self.ada, "PUT", f"/api/v1/work/{task['id']}/reminder", {"at": later})
        finished = self.stored(self.finished)
        response = self.ada.request.fetch(f"{ORIGIN}/api/v1/work/{finished['id']}", method="PATCH", headers={"origin": ORIGIN, "content-type": "application/json", "if-match": f'"{finished["version"]}"'},
                                          data=json.dumps({"status": "done", "clientCommandId": str(uuid.uuid4())}))
        self.assertEqual(response.status, 200, response.text())
        # The worker's tick fires them once a minute.
        inbox = self.page(scheme="dark")
        inbox.goto("/inbox")
        article_name = re.compile(r"^Reminder in Field survey")
        deadline = time.monotonic() + 240
        while time.monotonic() < deadline and not inbox.get_by_text(re.compile(r"^#\d+ Order the seed trays")).count():
            time.sleep(5)
            inbox.reload()
        item = inbox.get_by_role("button", name=re.compile(r"Order the seed trays")).first
        expect(item).to_be_visible()
        item.click()
        article = inbox.get_by_role("article", name=article_name).first
        expect(article).to_contain_text(re.compile(r"Reminder · (To do|Doing)"))
        expect(article.get_by_role("button", name="Open")).to_be_visible()
        expect(article.get_by_role("button", name="Remind me later")).to_be_visible()
        shot(inbox, "1697-inbox-reminder-computer-1440-dark")
        # A task finished since says Done.
        inbox.get_by_role("button", name=re.compile(r"Label the sample bags")).first.click()
        expect(inbox.get_by_role("article", name=article_name).first).to_contain_text("Reminder · Done")
        # Remind me later: three hours ahead, and the item is put away.
        inbox.get_by_role("button", name=re.compile(r"Order the seed trays")).first.click()
        before = datetime.datetime.now(datetime.timezone.utc)
        inbox.get_by_role("article", name=article_name).first.get_by_role("button", name="Remind me later").click()
        expect(inbox.locator(".ui-toast").filter(has_text="Reminder set for")).to_be_visible()
        self.settled(lambda: self.reminder(self.trays) is not None, True)
        at = datetime.datetime.fromisoformat(self.reminder(self.trays)["at"].replace("Z", "+00:00"))
        self.assertAlmostEqual((at - before).total_seconds(), 3 * 3600, delta=120)
        expect(inbox.get_by_role("button", name=re.compile(r"Order the seed trays"))).to_have_count(0)

    def test_05_the_reminder_item_on_a_phone_opens_its_task(self):
        page = self.page(phone=True)
        page.goto("/inbox")
        deadline = time.monotonic() + 240
        while time.monotonic() < deadline and not page.get_by_role("button", name=re.compile(r"Print the survey sheets")).count():
            time.sleep(5)
            page.reload()
        row = page.get_by_role("button", name=re.compile(r"Print the survey sheets")).first
        expect(row).to_be_visible()
        shot(page, "1697-inbox-reminder-phone-390-light")
        # On a phone a card is one row with its one action: Open takes the person to the task.
        card = page.locator("li.nyc", has_text="Print the survey sheets")
        card.get_by_role("button", name="Open", exact=True).first.click()
        expect(page.locator(".wd").first).to_be_visible()
        self.assertIn(f"open=work:{self.sheets['id']}", urllib.parse.unquote(page.url))


def ordinal(number: int) -> str:
    suffix = "th" if 10 <= number % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(number % 10, "th")
    return f"{number}{suffix}"


if __name__ == "__main__":
    unittest.main()
