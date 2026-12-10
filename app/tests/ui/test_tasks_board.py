"""Browser tests for the Tasks board (issue #136, Studio 11.6 UI116-4).

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose
application. Three people and one agent share a project with open, in-progress, blocked, done and
not-pursued tasks that come from messages. The tests cover the columns and
cards, dragging with drop feedback on the card list only, keyboard and menu moves, a refused
move that restores the stored state, the List, phone and tablet layouts, a reader without
changes, and contrast in Light and Dark. Every move is checked against the API.
"""

from __future__ import annotations

import json
import re
import time
import unittest
import uuid
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Browser, BrowserContext, Locator, Page, expect, sync_playwright

from create_window import add_task
from task_view import choose_view, expect_view, open_view
from test_app_shell import UI_BROWSER, DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder
from contrast import MEASURE

PASSWORD = "boards keep the work moving"
STAMP = int(time.time() * 1000)
ADA = {"name": "Ada Lind", "email": f"ada.board+{STAMP}@example.test"}
KAI = {"name": "Kai Berg", "email": f"kai.board+{STAMP}@example.test"}
NIA = {"name": "Nia Okafor", "email": f"nia.board+{STAMP}@example.test"}
TABLET = {"width": 820, "height": 1180}
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

MESSAGE = "If we agree on the ToF route, I can place the order with Mouser this afternoon."
ORDER = "Order two VL53L5CX ToF sensor boards"
CALIBRATE = "Calibrate the ToF sensor against the camera at 5 lux"
SOLDER = "Solder the sensor board into the second enclosure"
BLOCKER = "the sensor delivery from Mouser"
DIFFUSER = "Sketch a diffuser that keeps the electronics reachable"
MOUNT = "Mount a manual off switch in the lamp base"
FIRMWARE = "Flash the firmware with the long-range sensor mode"
PROTOCOL = "Write the low-light test protocol"
CAMERA = "Camera-only gesture control"
PETG = "Print a diffuser sample in white PETG"
SAMPLE = "Print three diffuser samples for the reading corner"
PROPOSAL = "Prefer the ToF sensor for the next prototype"
RULE = "Keep every sensor reading on the lamp itself"
COUNTED = "Check the diffuser against the log"
COUNTED_SUB = "Photograph the diffuser"
COUNTED_NONE = "Wipe the workbench"


class TasksBoardJourney(unittest.TestCase):
    """Tests run in name order and share three accounts, an agent and two projects."""

    maxDiff = None
    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    ids: dict[str, str] = {}
    numbers: dict[str, int] = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        expect.set_options(timeout=8000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    # ---------------------------------------------------------------- helpers

    def context(self, who: str | None, *, viewport: dict | None = None, phone: bool = False, dark: bool = False, touch: bool = False) -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw",
                         "service_workers": "block"}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=viewport or DESKTOP, device_scale_factor=1, has_touch=touch)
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

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None, headers: dict | None = None) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def task(self, page: Page, key: str) -> dict:
        return self.api(page, "GET", f"/api/v1/work/{self.ids[key]}", status=200)

    def board(self, who: str, project: str = "project", **kwargs) -> Page:
        page = self.page(who, **kwargs)
        page.goto(f"/projects/{self.ids[project]}/tasks")
        expect(page.locator(".tb-board")).to_be_visible()
        return page

    def column(self, page: Page, name: str) -> Locator:
        return page.get_by_role("region", name=name, exact=True)

    def card(self, scope: Page | Locator, title: str) -> Locator:
        return scope.locator(".tb-card").filter(has_text=title)

    def lift(self, page: Page, card: Locator) -> None:
        """Press on a card's quiet top line and move past the drag threshold."""
        box = card.bounding_box()
        assert box
        page.mouse.move(box["x"] + 24, box["y"] + 14)
        page.mouse.down()
        page.mouse.move(box["x"] + 40, box["y"] + 26, steps=4)

    def hover(self, page: Page, target: Locator, dy: float | None = None) -> None:
        box = target.bounding_box()
        assert box
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + (dy if dy is not None else min(box["height"] / 2, 40)), steps=8)

    def no_sideways_scroll(self, page: Page, width: int, label: str) -> None:
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), width, f"{label}: no sideways page scroll")
        self.assertTrue(page.locator(".pane-scroll").first.evaluate("(el) => el.scrollWidth <= el.clientWidth + 1"), f"{label}: nothing clipped sideways in the board")

    # ---------------------------------------------------------------- a realistic project

    def test_01_three_people_and_an_agent_share_a_project(self) -> None:
        for key, person in (("ada", ADA), ("kai", KAI), ("nia", NIA)):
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
        kai = self.page("kai")
        ws = self.api(ada, "POST", "/api/v1/workspaces", {"name": "Riverside Makers"}, status=201)
        for person in (KAI, NIA):
            self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/members", {"email": person["email"], "role": "member"}, status=201)
        project = self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Gesture lamp", "visibility": "restricted"}, status=201)
        pid = project["id"]
        self.api(ada, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": KAI["id"]}, "role": "contributor"}, status=201)
        self.api(ada, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": NIA["id"]}, "role": "contributor"}, status=201)
        agent = self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/agents", {"name": "Codex", "owner": "self"}, status=201)
        thread = self.api(ada, "POST", f"/api/v1/projects/{pid}/conversations", {"body": "Should the lamp use a ToF sensor instead of the camera?", "clientMessageId": str(uuid.uuid4())}, status=201)
        message = self.api(kai, "POST", f"/api/v1/conversations/{thread['id']}/messages", {"body": MESSAGE, "clientMessageId": str(uuid.uuid4())}, status=201)
        base = f"/api/v1/projects/{pid}/work"
        human = lambda person: {"kind": "human", "id": person["id"]}  # noqa: E731
        made = {
            "order": self.api(kai, "POST", base, {"title": ORDER, "owners": [human(KAI)], "sources": [{"type": "message", "id": message["id"]}]}, status=201),
            "calibrate": self.api(ada, "POST", base, {"title": CALIBRATE, "status": "in_progress", "owners": [human(ADA)], "sources": [{"type": "message", "id": thread["messages"][0]["id"]}]}, status=201),
            "solder": self.api(ada, "POST", base, {"title": SOLDER, "status": "blocked", "blocker": BLOCKER, "owners": [human(ADA)]}, status=201),
            "diffuser": self.api(ada, "POST", base, {"title": DIFFUSER, "owners": [{"kind": "agent", "id": agent["id"]}]}, status=201),
            "mount": self.api(ada, "POST", base, {"title": MOUNT, "owners": [human(ADA)], "dueOn": "2031-05-01"}, status=201),
            "protocol": self.api(kai, "POST", base, {"title": PROTOCOL, "status": "done", "owners": [human(KAI)]}, status=201),
            "camera": self.api(ada, "POST", base, {"title": CAMERA, "status": "done"}, status=201),
        }
        # A dropped task is Done with a "dropped" note (#868): it is finished first, then dropped.
        self.api(ada, "PATCH", f"/api/v1/work/{made['camera']['id']}", {"dropped": True, "expectedVersion": made["camera"]["version"]}, status=200)
        made["firmware"] = self.api(kai, "POST", base, {"title": FIRMWARE, "owners": [human(KAI)], "dependencyIds": [made["order"]["id"]]}, status=201)
        self.api(kai, "POST", f"/api/v1/projects/{pid}/decisions", {"title": PROPOSAL, "rationale": "It works in the dark and stores no images."}, status=201)
        rule = self.api(ada, "POST", f"/api/v1/projects/{pid}/decisions", {"title": RULE, "rationale": "Nothing about a bedroom leaves the lamp."}, status=201)
        self.api(ada, "POST", f"/api/v1/decisions/{rule['id']}/accept", {"expectedVersion": 1}, status=200)
        # A second project with one task and two empty columns.
        study = self.api(ada, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Diffuser study", "visibility": "restricted"}, status=201)
        made["sample"] = self.api(ada, "POST", f"/api/v1/projects/{study['id']}/work", {"title": SAMPLE, "owners": [human(ADA)]}, status=201)
        type(self).ids = {"workspace": ws["id"], "project": pid, "study": study["id"], "agent": agent["id"], "conversation": thread["id"],
                          "message": message["id"],
                          **{key: item["id"] for key, item in made.items()}}
        type(self).numbers = {key: item["number"] for key, item in made.items()}

    # ---------------------------------------------------------------- columns and cards

    def test_02_columns_and_cards_show_the_stored_work(self) -> None:
        page = self.board("ada")
        expect_view(page, "Board")
        self.assertNotIn("view=", page.url, "Board is the default and needs no URL parameter")
        # Four columns, the four states (#868).
        open_, doing, blocked_column, done = (self.column(page, name) for name in ("To do", "Doing", "Blocked", "Done"))
        for column, titles in ((open_, (ORDER, DIFFUSER, MOUNT, FIRMWARE)), (doing, (CALIBRATE,)), (blocked_column, (SOLDER,)), (done, (PROTOCOL, CAMERA))):
            expect(column.locator(".tb-card")).to_have_count(len(titles))
            for title in titles:
                expect(self.card(column, title)).to_be_visible()
        expect(open_.locator(".tb-col__n")).to_have_text(re.compile(r"^4"))
        for column, status in ((open_, "open"), (doing, "in_progress"), (blocked_column, "blocked"), (done, "done")):
            expect(column.locator(".tb-col__head .ui-glyph--" + status)).to_have_count(1)  # glyph plus word, not a coloured dot
        # No column has a "+" (#868), and the header rules line up.
        expect(page.locator(".tb-col__head button")).to_have_count(0)
        rules = [column.locator(".tb-col__head").evaluate("(el) => Math.round(el.getBoundingClientRect().bottom)") for column in (open_, doing, blocked_column, done)]
        self.assertEqual(len(set(rules)), 1, f"column headers end at one height: {rules}")
        # A blocked card says what it waits for in one line (#868).
        expect(self.card(blocked_column, SOLDER).locator(".tb-card__blocker")).to_have_text(f"Waiting for {BLOCKER}")
        # Cards have no ⋯ and no "came from" link (#868, guide §8).
        expect(page.locator(".tb-card [aria-haspopup]")).to_have_count(0)
        expect(page.locator(".tb-card a")).to_have_count(0)
        # The ID, the title, where it came from, the owner and the agent that owns a task.
        order = self.card(open_, ORDER)
        # A task is named by its number in the project, "#12" (#276); the id stays in the tooltip.
        self.assertEqual(self.numbers["order"], 1, "the project's first task is #1")
        expect(order.locator(".tb-card__id")).to_have_text("Task #1")
        number = order.locator(".ui-task-number")
        self.assertIn("monospace", number.evaluate("node => getComputedStyle(node).fontFamily"))
        self.assertGreaterEqual(number.evaluate("node => parseFloat(getComputedStyle(node).fontSize)"), 12)
        expect(order.locator(".tb-card__id")).to_have_attribute("title", f"Task #1 · {self.ids['order']}")
        expect(self.card(blocked_column, SOLDER).locator(".tb-card__id")).to_have_text(f"Task #{self.numbers['solder']}")
        expect(order.get_by_role("button", name=ORDER, exact=True)).to_be_visible()
        expect(order.locator(".tb-card__owner")).to_contain_text("Kai Berg")
        # The reader is named as every view names them (personas-33): the full name and "(you)", never "You" alone.
        expect(self.card(doing, CALIBRATE).locator(".tb-card__name")).to_have_text(f"{ADA['name']} (you)")
        expect(self.card(doing, CALIBRATE).locator(".tb-av")).to_have_css("width", "20px")
        owner = self.card(open_, DIFFUSER).locator(".tb-card__owner")
        expect(owner.locator(".agent-id__name")).to_have_text(f"{ADA['name'].split()[0]}'s Codex")
        expect(owner.locator(".agent-id > .kreska")).to_have_count(1)  # an agent is Kreska, never initials (#339)
        expect(owner.locator(".agent-tag, .agent-for")).to_have_count(1)  # one label: "Ada's Codex", or the tag while the owner is unknown (#1364)
        # A due day shows on its card (#868).
        expect(self.card(open_, MOUNT).locator(".tb-card__due")).to_have_text(re.compile(r"^Due "))
        # A dropped task is Done with a "dropped" note (#868).
        expect(self.card(done, CAMERA).locator(".tb-card__state")).to_have_text("dropped")
        # There is no Decisions view (#342) and the board does not point at the Inbox either (#865): what waits for
        # the person is listed in the Inbox alone.
        expect(page.get_by_role("button", name="Decisions & results")).to_have_count(0)
        expect(page.get_by_text("decision needs you in the Inbox")).to_have_count(0)
        self.no_sideways_scroll(page, DESKTOP["width"], "desktop")
        shot(page, "tasks-board-1440-light")

        # The system's text size reaches the board (#763 TY-1, #1419 item 17): at 112.5 % the card titles, the column
        # headers and the project name in the header scale by the same 112.5 % as the rest, and the name is larger than the tabs.
        sizes = """() => Object.fromEntries([['card', '.tb-card__t'], ['column', '.tb-col__h'], ['project', '.top__title h1'],
          ['tab', '.top__views .ui-tabs__tab']].map(([key, sel]) => [key, parseFloat(getComputedStyle(document.querySelector(sel)).fontSize)]))"""
        normal = page.evaluate(sizes)
        self.assertEqual({key: normal[key] for key in ("card", "column", "project")}, {"card": 14, "column": 13, "project": 16}, "the type tokens at the default size")
        self.assertGreater(normal["project"], normal["tab"], "the project name is larger than the view tabs (TY-3)")
        page.evaluate("document.documentElement.style.fontSize = '112.5%'")
        large = page.evaluate(sizes)
        page.evaluate("document.documentElement.style.removeProperty('font-size')")
        for key, size in normal.items():
            self.assertAlmostEqual(large[key], size * 1.125, delta=0.05, msg=f"{key} follows Large text: {normal} → {large}")

        # A card opens its existing details.
        order.get_by_role("button", name=ORDER, exact=True).click()
        expect(page.locator("#details").get_by_role("heading", name=ORDER)).to_be_visible()
        expect(page.locator("#details").get_by_role("button", name="Status", exact=True)).to_contain_text("To do")
        page.keyboard.press("Escape")

        # Mine and the search narrow the board; the URL keeps Mine.
        mine = page.get_by_role("button", name="Mine", exact=True)
        mine.click()
        expect(mine).to_have_attribute("aria-pressed", "true")
        self.assertIn("show=mine", page.url)
        expect(self.card(page, ORDER)).to_have_count(0)
        for title in (CALIBRATE, SOLDER, MOUNT):
            expect(self.card(page, title)).to_be_visible()
        mine.click()
        expect(self.card(page, ORDER)).to_be_visible()
        search = page.get_by_label("Search tasks")
        search.fill("solder")
        expect(page.locator(".tb-card")).to_have_count(1)
        expect(open_).to_contain_text("Nothing here matches.")
        # "#n" finds exactly that task; a number no task has finds none (#276).
        search.fill(f"#{self.numbers['solder']}")
        expect(page.locator(".tb-card")).to_have_count(1)
        expect(self.card(page, SOLDER)).to_be_visible()
        search.fill("#99")
        expect(page.locator(".tb-card")).to_have_count(0)
        # One empty message for the search, not one more in every column (#763 C7).
        expect(page.locator(".tb-none")).to_contain_text("No task matches “#99”.")
        expect(page.locator(".tb-col__empty")).to_have_count(0)
        search.press("Escape")
        expect(search).to_have_value("")
        expect(page.locator(".tb-card")).to_have_count(8)

    # ---------------------------------------------------------------- drag feedback

    def test_03_drag_feedback_lights_only_the_card_list_and_clears(self) -> None:
        page = self.board("ada")
        patches: list[str] = []
        page.on("request", lambda request: patches.append(request.url) if request.method == "PATCH" else None)
        open_, doing, done = (self.column(page, name) for name in ("To do", "Doing", "Done"))
        head = doing.locator(".tb-col__head")
        neutral = head.evaluate("(el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el.querySelector('h2')).color, getComputedStyle(el.querySelector('.tb-col__n')).color]")
        order = self.card(open_, ORDER)
        self.lift(page, order)
        expect(page.locator(".tb-ghost")).to_be_visible()
        expect(order).to_have_class(re.compile("is-dragging"))
        # Over another column's cards, only that card list lights up.
        self.hover(page, doing.locator(".tb-col__cards"))
        expect(page.locator(".is-over")).to_have_count(1)
        expect(doing.locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
        self.assertEqual(head.evaluate("(el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el.querySelector('h2')).color, getComputedStyle(el.querySelector('.tb-col__n')).color]"), neutral,
                         "the header, title and count stay neutral")
        self.assertEqual(doing.evaluate("(el) => getComputedStyle(el).backgroundColor"), "rgba(0, 0, 0, 0)", "the column itself is not highlighted")
        # The card under the pointer is not lit as if it were the target: only its card list is.
        under = doing.locator(".tb-card:hover")
        if under.count():
            self.assertEqual(under.first.evaluate("(el) => getComputedStyle(el).borderColor"),
                             done.locator(".tb-card").first.evaluate("(el) => getComputedStyle(el).borderColor"), "no card hover while dragging")
        shot(page, "tasks-board-1440-drag")
        # The header is still a drop target: over it, the same card list stays lit.
        self.hover(page, head, dy=10)
        expect(doing.locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
        expect(page.locator(".is-over")).to_have_count(1)
        # Leaving every column clears the feedback; its own column never lights up.
        self.hover(page, page.locator(".tb-bar"))
        expect(page.locator(".is-over")).to_have_count(0)
        self.hover(page, open_.locator(".tb-col__cards"))
        expect(page.locator(".is-over")).to_have_count(0)
        self.hover(page, done.locator(".tb-col__cards"))
        expect(done.locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
        # Escape cancels: no feedback, no ghost, and releasing afterwards moves nothing.
        page.keyboard.press("Escape")
        expect(page.locator(".is-over")).to_have_count(0)
        expect(page.locator(".tb-ghost")).to_have_count(0)
        expect(order).not_to_have_class(re.compile("is-dragging"))
        page.mouse.up()
        expect(page.locator("#details").get_by_role("heading", name=ORDER)).to_have_count(0)
        # A drop outside every column does nothing either.
        self.lift(page, order)
        self.hover(page, page.locator(".tb-bar"))
        page.mouse.up()
        expect(page.locator(".tb-ghost")).to_have_count(0)
        expect(page.locator(".is-over")).to_have_count(0)
        page.wait_for_timeout(600)
        self.assertEqual(patches, [], "cancelled and outside drops send no change")
        expect(self.card(open_, ORDER)).to_be_visible()
        self.assertEqual(self.task(page, "order")["status"], "open")

    # ---------------------------------------------------------------- drag and drop persists

    def test_04_a_drop_on_the_header_or_an_empty_column_persists(self) -> None:
        page = self.board("ada")
        doing = self.column(page, "Doing")
        self.lift(page, self.card(self.column(page, "To do"), ORDER))
        self.hover(page, doing.locator(".tb-col__head"), dy=10)
        # Each header's place in the board's own scroll area: a banner above the columns would push them down.
        heads_before = page.locator(".tb-col__head").evaluate_all("els => els.map(el => { const s = el.closest('.pane-scroll'); return el.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop; })")
        with page.expect_response(lambda response: response.request.method == "PATCH" and response.url.endswith(f"/api/v1/work/{self.ids['order']}")) as moved:
            page.mouse.up()
        response = moved.value
        self.assertEqual(response.status, 200, response.text())
        command = json.loads(response.request.post_data or "{}")
        self.assertEqual(command["status"], "in_progress")
        self.assertRegex(command["clientCommandId"], UUID, "the existing command carries a stable command id")
        self.assertEqual(response.request.all_headers().get("if-match"), '"1"', "the move names the version it saw")
        expect(self.card(doing, ORDER)).to_be_visible()
        # A drop is confirmed like a key: the bottom toast with Undo (Z), and nothing above the board moves (#763 C3).
        toast = page.locator(".ui-toast").filter(has_text=re.compile(r"#\d+ moved to Doing"))
        expect(toast.get_by_role("button", name="Undo")).to_be_visible()
        expect(page.locator(".tb-note--ok")).to_have_count(0)
        heads_after = page.locator(".tb-col__head").evaluate_all("els => els.map(el => { const s = el.closest('.pane-scroll'); return el.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop; })")
        self.assertEqual(heads_after, heads_before, "the drop's confirmation shifts no column")
        self.assertEqual(self.task(page, "order")["status"], "in_progress")
        page.reload()
        expect(self.card(self.column(page, "Doing"), ORDER)).to_be_visible()
        expect(self.card(self.column(page, "To do"), ORDER)).to_have_count(0)

        # Empty columns still have a usable target.
        study = self.board("ada", "study")
        target = self.column(study, "Doing").locator(".tb-col__cards")
        expect(target).to_contain_text("Nothing here yet.")
        box = target.bounding_box()
        assert box
        self.assertGreaterEqual(box["height"], 120, "an empty column keeps a real drop area")
        self.lift(study, self.card(study, SAMPLE))
        self.hover(study, target)
        expect(target).to_have_class(re.compile("is-over"))
        study.mouse.up()
        expect(self.card(self.column(study, "Doing"), SAMPLE)).to_be_visible()
        # The card moves at once; the stored state is read once the move is confirmed.
        expect(study.locator(".ui-toast").filter(has_text=re.compile(r"#\d+ moved to Doing"))).to_be_visible()
        self.assertEqual(self.task(study, "sample")["status"], "in_progress")
        # Undo takes the drop back (#763 C3).
        study.locator(".ui-toast").filter(has_text=re.compile(r"#\d+ moved to Doing")).get_by_role("button", name="Undo").click()
        expect(study.locator(".ui-toast").filter(has_text="back to To do")).to_be_visible()
        expect(self.card(self.column(study, "To do"), SAMPLE)).to_be_visible()
        self.assertEqual(self.task(study, "sample")["status"], "open")

    # ---------------------------------------------------------------- keyboard

    def test_05_keyboard_picks_up_chooses_and_drops(self) -> None:
        page = self.board("ada")
        open_, doing, done = (self.column(page, name) for name in ("To do", "Doing", "Done"))
        spoken = page.locator(".tb-wrap > p[aria-live]")
        mount = self.card(open_, MOUNT)
        button = mount.get_by_role("button", name=MOUNT, exact=True)
        expect(button).to_have_accessible_description(re.compile("Space picks the task up"))
        button.focus()
        page.keyboard.press("Space")
        expect(mount).to_have_class(re.compile("is-lifted"))
        expect(spoken).to_contain_text(f"Picked up “{MOUNT}” in To do.")
        page.keyboard.press("ArrowRight")
        expect(doing.locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
        page.keyboard.press("ArrowRight")
        expect(self.column(page, "Blocked").locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
        page.keyboard.press("ArrowRight")
        expect(done.locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
        page.keyboard.press("ArrowLeft")
        expect(page.locator(".is-over")).to_have_count(1)
        page.keyboard.press("ArrowLeft")
        expect(doing.locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
        # The destination and the keys are on screen too, not only announced (visual review of #194).
        expect(page.locator(".tb-note--moving")).to_contain_text(f"Moving “{MOUNT}” to Doing")
        expect(page.locator(".tb-note--moving")).to_contain_text("Enter or Space drops it")
        shot(page, "tasks-board-1440-keyboard")
        # Escape cancels without a change.
        page.keyboard.press("Escape")
        expect(page.locator(".is-over")).to_have_count(0)
        expect(page.locator(".tb-note--moving")).to_have_count(0)
        expect(mount).not_to_have_class(re.compile("is-lifted"))
        expect(spoken).to_contain_text("Cancelled.")
        self.assertEqual(self.task(page, "mount")["status"], "open")
        # Space, Right, Space moves it; focus stays on the card and Details stays closed.
        page.keyboard.press("Space")
        page.keyboard.press("ArrowRight")
        page.keyboard.press("Space")
        moved = self.card(doing, MOUNT)
        expect(moved).to_be_visible()
        expect(moved.get_by_role("button", name=MOUNT, exact=True)).to_be_focused()
        expect(page.locator("#details").get_by_role("heading", name=MOUNT)).to_have_count(0)
        expect(page.locator(".ui-toast").filter(has_text=re.compile(r"#\d+ moved to Doing"))).to_be_visible()
        self.assertEqual(self.task(page, "mount")["status"], "in_progress")
        # Enter still opens the card.
        page.keyboard.press("Enter")
        expect(page.locator("#details").get_by_role("heading", name=MOUNT)).to_be_visible()

    # ---------------------------------------------------------------- refused moves

    def test_07_a_refused_move_restores_the_stored_state(self) -> None:
        # Kai changes the task meanwhile; Ada's board still shows the earlier version. Her tab hears changes on the live stream and reads
        # the board again at once, so "meanwhile" is made exact: the stream's work changes wait while she moves the card (WebKit read
        # Kai's change before the keys and the move it refused was never made).
        held = {"on": True}

        def stream(socket) -> None:
            server = socket.connect_to_server()
            server.on_message(lambda message: None if held["on"] and isinstance(message, str) and '"kind":"project.work_' in message else socket.send(message))

        page = self.page("ada")
        page.route_web_socket(re.compile(r".*/api/v1/stream.*"), stream)
        page.goto(f"/projects/{self.ids['project']}/tasks")
        expect(page.locator(".tb-board")).to_be_visible()
        open_, doing = self.column(page, "To do"), self.column(page, "Doing")
        expect(self.card(open_, DIFFUSER)).to_be_visible()
        kai = self.page("kai")
        before = self.task(kai, "diffuser")
        self.api(kai, "PATCH", f"/api/v1/work/{self.ids['diffuser']}", {"status": "in_progress", "clientCommandId": str(uuid.uuid4())}, status=200,
                 headers={"if-match": f'"{before["version"]}"'})
        expect(self.card(open_, DIFFUSER)).to_be_visible()
        # Cards have no ⋯ (#868): the keyboard moves it (Space, arrows to Done, Space).
        self.card(open_, DIFFUSER).get_by_role("button", name=DIFFUSER, exact=True).focus()
        page.keyboard.press("Space")
        for _ in range(3):
            page.keyboard.press("ArrowRight")
        with page.expect_response(lambda response: response.request.method == "PATCH" and response.url.endswith(f"/api/v1/work/{self.ids['diffuser']}")) as refused:
            page.keyboard.press("Space")
        self.assertEqual(refused.value.status, 409)
        held["on"] = False
        alert = page.get_by_role("alert").filter(has_text=DIFFUSER)
        expect(alert).to_contain_text("was changed by someone else a moment ago, so it was not moved")
        # The true, stored state: in progress, as Kai left it, and not done.
        expect(self.card(doing, DIFFUSER)).to_be_visible()
        expect(self.card(self.column(page, "Done"), DIFFUSER)).to_have_count(0)
        self.assertEqual(self.task(page, "diffuser")["status"], "in_progress")
        shot(page, "tasks-board-1440-refused")
        alert.get_by_role("button", name="Dismiss").click()
        expect(page.get_by_role("alert").filter(has_text=DIFFUSER)).to_have_count(0)
        # A task waiting for an unfinished prerequisite cannot start; it stays where it is.
        firmware = self.card(open_, FIRMWARE)
        firmware.get_by_role("button", name=FIRMWARE, exact=True).focus()
        page.keyboard.press("Space")
        page.keyboard.press("ArrowRight")
        page.keyboard.press("Space")
        expect(page.get_by_role("alert").filter(has_text=FIRMWARE)).to_contain_text("it can start or finish only when every task it waits for is done")
        expect(self.card(open_, FIRMWARE)).to_be_visible()
        expect(self.card(open_, FIRMWARE).get_by_role("button", name=FIRMWARE, exact=True)).to_be_focused()
        self.assertEqual(self.task(page, "firmware")["status"], "open")

    # ---------------------------------------------------------------- List

    def test_08_the_list_stays_and_is_remembered_per_person(self) -> None:
        page = self.board("ada")
        # Neither the board nor the List points at the Inbox (#865).
        expect(page.get_by_role("link", name=re.compile("needs you in the Inbox"))).to_have_count(0)
        controls = ".tb-bar button, .tb-bar input"
        named = lambda: [re.sub(r"^View, .*", "View", el.get_attribute("aria-label") or el.inner_text() or el.get_attribute("placeholder")) for el in page.locator(controls).all()]
        bar = named()
        choose_view(page, "List")
        # The List has the board's one control row and no row of its own (#868).
        expect(page.get_by_role("navigation", name="Task views")).to_have_count(0)
        self.assertEqual(named(), bar)
        expect(page.get_by_role("region", name=re.compile("^Blocked"))).to_contain_text(SOLDER)
        expect(page.get_by_role("region", name=re.compile("^Needs you"))).to_have_count(0)
        expect(page.get_by_text(PROPOSAL)).to_have_count(0)
        expect(page.get_by_role("region", name=re.compile("^Doing"))).to_contain_text(CALIBRATE)
        # The List's groups are the Board's columns in the Board's order: To do, Doing, Blocked, Done (#1581).
        self.assertEqual(page.locator(".ws-group__h").evaluate_all("els => els.map((el) => el.firstChild.textContent.trim())"), ["To do", "Doing", "Blocked", "Done"])
        self.assertEqual(page.evaluate(f"localStorage.getItem('flux.tasks.mode.{ADA['id']}')"), "list")
        self.assertNotIn("view=", page.url)
        page.reload()
        expect_view(page, "List")
        # The List adds a task through the same Create window as the board.
        add_task(page, PETG)
        expect(page.locator("#details").get_by_role("heading", name=PETG)).to_be_visible()
        page.keyboard.press("Escape")
        expect(page.get_by_role("region", name=re.compile("^To do"))).to_contain_text(PETG)
        shot(page, "tasks-board-1440-list")
        # Back to the board, which is remembered too.
        choose_view(page, "Board")
        expect(self.card(self.column(page, "To do"), PETG)).to_be_visible()
        page.reload()
        expect_view(page, "Board")
        self.assertEqual(page.evaluate(f"localStorage.getItem('flux.tasks.mode.{ADA['id']}')"), "board")
        # The way to the proposal is the Inbox; the choice of Kanban is untouched.
        page.goto("/inbox")
        expect(page.locator(".nyc", has_text=PROPOSAL)).to_be_visible()
        self.assertEqual(page.evaluate(f"localStorage.getItem('flux.tasks.mode.{ADA['id']}')"), "board")
        # The Decisions view's list and archive are gone, and so are its old links: an address with one is just the board.
        for old in ("needs", "rules"):
            page.goto(f"/projects/{self.ids['project']}/tasks?status={old}")
            # The board mirrors its view into the address (replaceState), so the unknown status leaves it once the board is drawn:
            # either address is the board, never another list.
            expect(page).to_have_url(re.compile(rf"/tasks(\?status={old})?$"))
            expect_view(page, "Board")
        page.goto(f"/projects/{self.ids['project']}/tasks?view=list")
        expect(page.get_by_role("region", name=re.compile("^(Needs you|Decisions|Results)"))).to_have_count(0)
        # A link to one state opens the List on it, saying so in one line with its way back.
        page.goto(f"/projects/{self.ids['project']}/tasks?status=blocked")
        expect(page.locator(".ws-only")).to_contain_text("Only Blocked")
        expect(page.get_by_role("region", name=re.compile("^Blocked"))).to_contain_text(SOLDER)
        page.locator(".ws-only").get_by_role("button", name="Show all tasks").click()
        expect(page.locator(".ws-only")).to_have_count(0)
        # Another person's choice is their own.
        kai = self.board("kai")
        expect_view(kai, "Board")

    # ---------------------------------------------------------------- phone

    def test_09_phone_has_the_same_control_row_and_changes_state_with_one_tap(self) -> None:
        page = self.page("kai", phone=True, dark=True)
        page.goto(f"/projects/{self.ids['project']}/tasks?view=list")
        # The phone has the computer's controls: the Search pill with a 44 px Filter and a 44 px View on one line, and the chips (Mine, This week,
        # Urgent) in one row under it, without "+ Task" (#868, #1696): the floating Create is the phone's one "+". Mine is in the same place in both views.
        rows = page.locator(".ws-task")
        expect(rows.first).to_be_visible()
        bar = page.locator(".tb-bar")
        expect(bar).to_be_visible()
        view = bar.get_by_role("button", name=re.compile("^View, "))
        expect(view).to_be_visible()
        line, chips, pill = view.bounding_box(), bar.get_by_role("button", name="Mine", exact=True).bounding_box(), bar.get_by_label("Search tasks").locator("xpath=..").bounding_box()
        self.assertLessEqual(abs((line["y"] + line["height"] / 2) - (pill["y"] + pill["height"] / 2)), 4, "the Search, Filter and View are one line")
        self.assertGreaterEqual(chips["y"], pill["y"] + pill["height"] - 1, "the chips are their own row under it")
        self.assertLessEqual(bar.bounding_box()["height"], 124, "two lines, not three")
        expect(page.get_by_role("group", name="Whose tasks")).to_have_count(0)
        expect(page.get_by_role("button", name="New Task", exact=True)).to_have_count(0)
        mine = bar.get_by_role("button", name="Mine", exact=True)
        in_list = mine.bounding_box()
        solder = rows.filter(has_text=SOLDER)
        # The line says Blocked; the row has no second, dark "Blocked" pill (release audit P3 9).
        expect(solder.locator(".ui-pill--inv")).to_have_count(0)
        expect(solder.locator(".ws-item__s")).to_contain_text("Blocked")
        expect(solder.locator(".ui-task-number")).to_have_text(f"#{self.numbers['solder']}")
        self.assertGreaterEqual(solder.locator(".ui-task-number").evaluate("node => parseFloat(getComputedStyle(node).fontSize)"), 12.5, "F-026 phone metadata remains readable")
        self.no_sideways_scroll(page, PHONE["width"], "phone")
        for control in (mine, rows.filter(has_text=ORDER).locator(".ws-task__glyph"), rows.filter(has_text=ORDER).locator(".ws-item")):
            box = control.bounding_box()
            assert box
            self.assertGreaterEqual(box["height"], 44, "touch target")
        shot(page, "tasks-phone-390-dark")
        # One tap on the glyph moves the task forward and shows a toast with Undo, which restores it through the API.
        before = self.task(page, "order")
        order = rows.filter(has_text=ORDER)
        order.locator(".ws-task__glyph").tap()
        toast = page.locator(".ui-toast")
        forward = {"open": "in_progress", "in_progress": "done", "done": "open", "blocked": "in_progress"}[before["status"]]
        expect(toast).to_contain_text(f"#{self.numbers['order']} " + {"in_progress": "moved to Doing", "done": "moved to Done", "open": "moved to To do"}[forward])
        self.assertEqual(self.task(page, "order")["status"], forward)
        toast.get_by_role("button", name="Undo").tap()
        expect(toast).to_have_count(0)
        restored = self.task(page, "order")
        self.assertEqual(restored["status"], before["status"])
        self.assertGreater(restored["version"], before["version"] + 1, "Undo is a new version, not a rewrite")
        mine.tap()
        expect(rows.filter(has_text=CALIBRATE)).to_have_count(0)  # Ada's task; Kai's own stay
        expect(rows.filter(has_text=ORDER)).to_have_count(1)
        self.assertIn("show=mine", page.url)
        # The board on the phone shows one status at a time (#1560), and Mine has not moved.
        view.tap()
        page.get_by_role("radiogroup", name="Show tasks as").get_by_role("radio", name="Board", exact=True).tap()
        expect(page.locator(".tb-board")).to_be_visible()
        self.assertEqual(round(mine.bounding_box()["x"]), round(in_list["x"]), "Mine sits in the same place in both views")
        self.assertEqual(page.locator(".tb-col").count(), 4)
        self.assertEqual(page.locator(".tb-col:visible").count(), 1, "one status at a time")
        self.no_sideways_scroll(page, PHONE["width"], "phone board")
        shot(page, "tasks-phone-390-board-dark")

    # ---------------------------------------------------------------- the phone's Board: one status at a time (#1560)

    def phone_projects(self) -> dict[str, str]:
        """Two more spaces of Ada's, made once: one with long titles in every status but Blocked, one with no tasks at all."""
        if not type(self).phone_ids:
            page = self.page("ada")
            ws = self.ids["workspace"]
            busy = self.api(page, "POST", f"/api/v1/workspaces/{ws}/projects", {"name": "Phone board", "visibility": "restricted"}, status=201)["id"]
            empty = self.api(page, "POST", f"/api/v1/workspaces/{ws}/projects", {"name": "Quiet space", "visibility": "restricted"}, status=201)["id"]
            base = f"/api/v1/projects/{busy}/work"
            long = "Order the twelve replacement gaskets for the cold frames from the supplier in Gdańsk before the frost arrives on Thursday"
            for body in ({"title": long}, {"title": "Label the seed trays"}, {"title": "Check the greenhouse vents", "status": "in_progress"},
                         {"title": "Collect the rainwater sensor readings from every barrel on the north side of the allotment", "status": "done"}):
                self.api(page, "POST", base, body, status=201)
            type(self).phone_ids = {"busy": busy, "empty": empty}
        return type(self).phone_ids

    phone_ids: dict[str, str] = {}

    def no_board_scroll(self, page: Page, width: int, label: str) -> None:
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), width, f"{label}: no sideways page scroll")
        self.assertTrue(page.locator(".tb-board").evaluate("el => el.scrollWidth <= el.clientWidth + 1"), f"{label}: the board does not scroll sideways")
        self.assertTrue(page.locator(".pane-scroll").first.evaluate("el => el.scrollWidth <= el.clientWidth + 1"), f"{label}: nothing is clipped sideways")

    def swipe(self, page: Page, dx: float, dy: float = 6) -> None:
        """A touch swipe on the visible column, as the pointer events a finger makes."""
        page.evaluate("""([dx, dy]) => {
          // Anywhere in the tab's scroll area: a short column leaves most of it empty, and a swipe there moves the status too.
          const pane = document.querySelector('.pane-scroll'), box = pane.getBoundingClientRect();
          const x = box.left + box.width / 2 - dx / 2, y = box.top + box.height * 0.6;
          const target = document.elementFromPoint(x, y) || pane;
          const event = (type, cx, cy) => new PointerEvent(type, { pointerType: 'touch', pointerId: 7, isPrimary: true, bubbles: true, cancelable: true, clientX: cx, clientY: cy });
          target.dispatchEvent(event('pointerdown', x, y));
          target.dispatchEvent(event('pointerup', x + dx, y + dy));
        }""", [dx, dy])

    def test_09b_the_phone_board_shows_one_status_at_a_time_without_a_sideways_scroll(self) -> None:
        ids = self.phone_projects()
        for width in (390, 320):
            for dark in (False, True):
                tag = f"{width}-{'dark' if dark else 'light'}"
                page = self.page("ada", phone=True, dark=dark)
                page.set_viewport_size({"width": width, "height": 844 if width == 390 else 568})
                page.goto(f"/projects/{ids['busy']}/tasks?view=board")
                expect(page.locator(".tb-board")).to_be_visible()
                status = page.get_by_role("tablist", name="Task status")
                tabs = status.get_by_role("tab")
                expect(tabs).to_have_count(4)
                for tab, word, count in zip(tabs.all(), ("To do", "Doing", "Blocked", "Done"), ("2", "1", "0", "1")):
                    expect(tab.locator(".ui-tabs__label")).to_have_text(word)
                    expect(tab.locator(".ui-tabs__count [aria-hidden]")).to_have_text(count)
                    expect(tab.locator(".ui-glyph")).to_have_count(1)
                # All four statuses with their counts are in view at once, inside the screen, and the first is open.
                for tab in tabs.all():
                    box = tab.bounding_box()
                    self.assertGreaterEqual(box["x"], 0)
                    self.assertLessEqual(box["x"] + box["width"], width + .5, "the status row fits the screen")
                    self.assertGreaterEqual(box["height"], 43.9, "a 44 px target")
                expect(tabs.nth(0)).to_have_attribute("aria-selected", "true")
                self.assertEqual(page.locator(".tb-col:visible").count(), 1)
                expect(self.column_of(page, "open")).to_be_visible()
                expect(self.card(page, "Order the twelve replacement gaskets")).to_be_visible()
                self.no_board_scroll(page, width, f"phone board {tag}")
                for card in page.locator(".tb-card:visible").all():
                    box = card.bounding_box()
                    self.assertLessEqual(box["x"] + box["width"], width + .5, "a card with a long title stays inside the screen")
                shot(page, f"1560-phone-board-todo-{tag}")
                # A tap on a status shows its column; the row stays.
                tabs.nth(1).tap()
                expect(tabs.nth(1)).to_have_attribute("aria-selected", "true")
                expect(self.column_of(page, "in_progress")).to_be_visible()
                expect(self.column_of(page, "open")).to_be_hidden()
                expect(self.card(page, "Check the greenhouse vents")).to_be_visible()
                # An empty status inside a board that has tasks keeps its short line.
                tabs.nth(2).tap()
                expect(self.column_of(page, "blocked").locator(".tb-col__empty")).to_have_text("Nothing here yet.")
                shot(page, f"1560-phone-board-empty-column-{tag}")
                tabs.nth(3).tap()
                expect(self.card(page, "Collect the rainwater sensor readings")).to_be_visible()
                self.no_board_scroll(page, width, f"phone board Done {tag}")
                shot(page, f"1560-phone-board-done-{tag}")
                # A swipe sideways moves to the next status and back; a mostly vertical one does not.
                self.swipe(page, 120)  # right: the previous status
                expect(tabs.nth(2)).to_have_attribute("aria-selected", "true")
                self.swipe(page, -120)  # left: the next
                expect(tabs.nth(3)).to_have_attribute("aria-selected", "true")
                self.swipe(page, -120)  # no status after Done
                expect(tabs.nth(3)).to_have_attribute("aria-selected", "true")
                self.swipe(page, -80, 200)
                expect(tabs.nth(3)).to_have_attribute("aria-selected", "true")
                # The keyboard moves along the row as along any tabs.
                tabs.nth(3).focus()
                page.keyboard.press("ArrowLeft")
                expect(tabs.nth(2)).to_have_attribute("aria-selected", "true")
                # A card still opens its panel, where its state changes.
                tabs.nth(0).tap()
                self.card(page, "Label the seed trays").locator(".tb-card__open").tap()
                expect(page.locator("#details .wd--task")).to_be_visible()

    def column_of(self, page: Page, column: str) -> Locator:
        return page.locator(f'.tb-col[data-column="{column}"]')

    def test_09c_an_empty_space_shows_one_empty_state_in_the_board_and_the_list(self) -> None:
        ids = self.phone_projects()
        for phone in (True, False):
            page = self.page("ada", phone=phone)
            blocks = {}
            for view in ("board", "list"):
                page.goto(f"/projects/{ids['empty']}/tasks?view={view}")
                heading = page.get_by_role("heading", name="No tasks yet")
                expect(heading).to_be_visible()
                expect(page.get_by_text("A task starts when one of you makes it from a message")).to_be_visible()
                expect(page.locator(".tb-col")).to_have_count(0)
                expect(page.get_by_text("Nothing here yet.")).to_have_count(0)
                expect(page.get_by_role("tablist", name="Task status")).to_have_count(0)
                blocks[view] = page.locator(".view-empty").bounding_box()
                shot(page, f"1560-empty-{'phone' if phone else 'computer'}-{view}")
            # The computer's List keeps its count line's hairline above the block, so the block stands a line lower there.
            for edge in ("x", "width", "height") if not phone else ("x", "y", "width", "height"):
                self.assertAlmostEqual(blocks["board"][edge], blocks["list"][edge], delta=1, msg=f"the empty state is the same block in both views ({edge})")
            self.assertLess(abs(blocks["board"]["y"] - blocks["list"]["y"]), 60, "and it stands in the same place, within a line")

    # ---------------------------------------------------------------- tablet and laptop

    def test_10_tablet_and_laptop_use_their_width(self) -> None:
        page = self.board("ada", viewport=TABLET, touch=True)
        # The tablet's sidebar is the rail, so the board has room for its four columns side by side.
        for name in ("To do", "Doing", "Blocked", "Done"):
            expect(self.column(page, name)).to_be_visible()
        self.no_sideways_scroll(page, TABLET["width"], "tablet")
        shot(page, "tasks-board-820-light")
        # A narrow board keeps its four columns side by side and scrolls them sideways; no row of status tabs (#868).
        narrow = self.board("kai", viewport={"width": 660, "height": 900}, touch=True)
        expect(narrow.get_by_role("navigation", name="Task status")).to_have_count(0)
        board = narrow.locator(".tb-board")
        self.assertGreater(board.evaluate("e => e.scrollWidth - e.clientWidth"), 0, "the columns run on sideways inside the board")
        self.no_sideways_scroll(narrow, 660, "narrow board")
        laptop = self.board("ada", viewport={"width": 1024, "height": 768})
        for name in ("To do", "Doing", "Blocked", "Done"):
            expect(self.column(laptop, name)).to_be_visible()
        self.no_sideways_scroll(laptop, 1024, "laptop")
        shot(laptop, "tasks-board-1024-light")

    def test_11_a_floating_panel_leaves_the_board_its_room_at_200_percent(self) -> None:
        """#1581 (v0.2.1 review look-3 d): at 200 % (720 px) the task panel floats over the board's right edge, and a card brought into view while it
        is open was scrolled to the board's right edge, under the panel, so the columns before it were cut at the board's left edge. The board now
        scrolls clear of the panel: the card lands left of it with its left edge whole."""
        page = self.page("ada", viewport={"width": 720, "height": 450})
        page.goto(f"/projects/{self.ids['project']}/tasks?open=work:{self.ids['calibrate']}")
        panel = page.locator(".ui-panel--float")
        expect(panel.get_by_role("heading", name=CALIBRATE)).to_be_visible()
        expect(self.column(page, "Done")).to_be_attached()
        # The keyboard (or a returned focus) brings a card of the last column into view.
        self.card(self.column(page, "Done"), PROTOCOL).get_by_role("button", name=PROTOCOL, exact=True).focus()
        page.wait_for_timeout(400)
        geometry = page.evaluate("""(title) => { const board = document.querySelector('.tb-board'), panel = document.querySelector('.ui-panel--float');
          const card = [...document.querySelectorAll('.tb-card')].find((el) => el.textContent.includes(title));
          const b = board.getBoundingClientRect(), p = panel.getBoundingClientRect(), c = card.getBoundingClientRect();
          return { boardLeft: b.left, panelLeft: p.left, cardLeft: c.left, cardRight: c.right, scrolled: board.scrollLeft }; }""", PROTOCOL)
        self.assertGreater(geometry["scrolled"], 0, f"the board scrolled to the card {geometry}")
        self.assertGreaterEqual(geometry["cardLeft"], geometry["boardLeft"], f"the card's left edge is whole {geometry}")
        self.assertLess(geometry["cardLeft"], geometry["panelLeft"] - 20, f"the card begins left of the panel, not under it {geometry}")
        self.assertLessEqual(geometry["cardRight"], geometry["panelLeft"] - 10, f"the whole card is in the room beside the panel {geometry}")
        # The last column can be scrolled out from under the panel.
        reach = page.evaluate("""() => { const board = document.querySelector('.tb-board'); board.scrollLeft = board.scrollWidth;
          const last = [...document.querySelectorAll('.tb-col')].at(-1).getBoundingClientRect(), p = document.querySelector('.ui-panel--float').getBoundingClientRect();
          return { lastRight: last.right, panelLeft: p.left }; }""")
        self.assertLessEqual(reach["lastRight"], reach["panelLeft"] + 1, f"the last column ends left of the panel {reach}")
        shot(page, "tasks-board-720-panel-200")

    # ---------------------------------------------------------------- contrast

    def test_12_light_and_dark_keep_readable_contrast(self) -> None:
        measured: list[dict] = []
        for theme in ("Light", "Dark"):
            with self.subTest(theme=theme):
                context = self.context("ada")
                context.add_init_script(f"localStorage.setItem('flux.theme', '{theme.lower()}')")
                page = context.new_page()
                page.goto(f"/projects/{self.ids['project']}/tasks")
                expect(page.locator("html")).to_have_attribute("data-theme", theme.lower())
                expect(page.locator(".tb-card").first).to_be_visible()
                page.wait_for_timeout(250)
                for selector, minimum, spec in (
                    (".tb-card__id", 4.5, {}), (".tb-card__title", 4.5, {}), (".tb-card__due", 4.5, {}), (".tb-card__name", 4.5, {}),
                    (".tb-card__state", 4.5, {}), (".tb-card__blocker", 4.5, {}), (".tb-col__n", 4.5, {}),
                    (".tb-col__h", 4.5, {}), (".tb-filter", 4.5, {}), (".tb-view", 4.5, {}),
                    (".tb-mine", 4.5, {}), (".tb-search input", 4.5, {"pseudo": "::placeholder"}),
                    (".tb-col__head .ui-glyph--in_progress", 3, {}), (".tb-search", 3, {"property": "color"}),
                ):
                    value = page.evaluate(MEASURE, {"selector": selector, **spec})
                    value.update(theme=theme, minimum=minimum)
                    measured.append(value)
                    self.assertGreaterEqual(value["ratio"], minimum, value)
                shot(page, f"tasks-board-1440-{theme.lower()}")
                # The task open in the panel keeps every word at 4.5:1 on its fill (v0.2.1 audit P2-1: --pick put its number and owner
                # under 4.5:1; design L69).
                page.goto(f"/projects/{self.ids['project']}/tasks?open=work:{self.ids['mount']}")
                opened = '.tb-card:has(.tb-card__open[aria-current="true"])'
                expect(page.locator(opened)).to_have_count(1)
                page.wait_for_function("""(sel) => {
                    const el = document.querySelector(sel), shut = document.querySelector('.tb-card:not(:has(.tb-card__open[aria-current="true"]))');
                    return !!el && !!shut && !el.getAnimations().some((a) => a.playState === 'running')
                      && getComputedStyle(el).backgroundColor !== getComputedStyle(shut).backgroundColor;
                }""", arg=opened, timeout=5000)
                for part in (".tb-card__id", ".tb-card__title", ".tb-card__due", ".tb-card__name"):
                    value = page.evaluate(MEASURE, {"selector": f"{opened} {part}"})
                    value.update(theme=theme, minimum=4.5, open=True)
                    measured.append(value)
                    self.assertGreaterEqual(value["ratio"], 4.5, value)
        self.assertEqual(len(measured), 2 * (14 + 4))

    def test_13_delayed_native_columns_say_which_tasks_are_loading(self) -> None:
        for phone in (False, True):  # True: a narrow board whose columns scroll sideways
            with self.subTest(phone=phone):
                # The request hold must reach the actual API; a controlling service worker can
                # bypass page.route. PWA behavior is covered separately.
                page = self.page("ada", viewport={"width": 660, "height": 900} if phone else None, touch=phone)
                held = []
                def hold(route):
                    query = parse_qs(urlsplit(route.request.url).query)
                    if query.get("purpose") == ["tasks"] and query.get("group", [""])[0] in ("open", "in_progress", "blocked", "finished"):
                        response = route.fetch()
                        self.assertEqual(response.status, 200)
                        held.append((route, response))
                        page.evaluate("count => window.loadingTaskReadsHeld = count", len(held))
                    else:
                        route.continue_()
                page.route(f"**/api/v1/projects/{self.ids['project']}/work-view?**", hold)
                self.addCleanup(lambda page=page: page.unroute_all(behavior="ignoreErrors"))
                page.goto(f"/projects/{self.ids['project']}/tasks?view=board")
                for column in ("To do", "Doing", "Blocked", "Done"):
                    label = self.column(page, column).locator(".tb-col__empty")
                    expect(label).to_have_text(f"Loading {column} tasks…")
                    if not phone:
                        expect(label).to_be_visible()
                    self.assertEqual(label.evaluate("e => e.tagName"), "P")
                    expect(label).to_have_attribute("class", "tb-col__empty")
                page.wait_for_function("window.loadingTaskReadsHeld >= 4")
                self.assertGreaterEqual(len(held), 4, "each real native status read waits")
                shot(page, f"323-board-loading-{'phone' if phone else 'desktop'}")
                for route, response in held:
                    route.fulfill(response=response)
                page.unroute_all(behavior="wait")
                expect(page.locator(".tb")).to_have_attribute("data-work-observed-at", re.compile(r".+"))
                expect(page.locator(".tb-col__empty").filter(has_text=re.compile("^Loading"))).to_have_count(0)
                self.assertGreater(page.locator(".tb-card").count(), 0, "the stored task cards appear after their responses arrive")


    # ---------------------------------------------------------------- the whole lane takes the drop (#1673, C-81)

    def lane_boxes(self, page: Page) -> dict[str, dict]:
        return {name: self.column(page, name).bounding_box() or {} for name in ("To do", "Doing", "Blocked", "Done")}

    def test_14_the_whole_lane_takes_a_dragged_task_at_any_height(self) -> None:
        ada = self.page("ada")
        task = self.api(ada, "POST", f"/api/v1/projects/{self.ids['project']}/work", {"title": "Dry the labelled soil samples"}, status=201)
        for width, height in ((1280, 800), (1920, 1080)):
            with self.subTest(width=width):
                page = self.page("ada", viewport={"width": width, "height": height})
                page.goto(f"/projects/{self.ids['project']}/tasks")
                expect(page.locator(".tb-board")).to_be_visible()
                patches: list[str] = []
                page.on("request", lambda request: patches.append(request.url) if request.method == "PATCH" else None)
                lanes = self.lane_boxes(page)
                scroller = page.locator(".pane-scroll").first.bounding_box() or {}
                bottom = scroller["y"] + scroller["height"]
                # The lanes stretch to the board's height: the Done lane is as tall as the visible board, not as tall as its cards.
                for name, box in lanes.items():
                    self.assertGreaterEqual(box["y"] + box["height"], bottom - 48, f"{name} reaches the bottom of the board ({box})")
                card = self.card(self.column(page, "To do"), "Dry the labelled soil samples")
                card.scroll_into_view_if_needed()
                self.lift(page, card)
                expect(page.locator(".tb-ghost")).to_be_visible()
                doing = self.column(page, "Doing")
                # Far below its last card, by the pointer's x alone: the whole lane is lit, from its cards to the bottom of the board.
                x = lanes["Doing"]["x"] + lanes["Doing"]["width"] / 2
                page.mouse.move(x, bottom - 60, steps=6)
                cards = doing.locator(".tb-col__cards")
                expect(cards).to_have_class(re.compile("is-over"))
                expect(page.locator(".is-over")).to_have_count(1)
                lit = cards.bounding_box() or {}
                self.assertGreaterEqual(lit["y"] + lit["height"], bottom - 48, "the outline spans the visible board")
                self.assertGreaterEqual(lit["width"], lanes["Doing"]["width"] - 2, "and the whole width of the lane")
                shot(page, f"tasks-board-{width}-lane-drop")
                # A gap between two lanes gives the nearer lane.
                gap_after_doing = lanes["Doing"]["x"] + lanes["Doing"]["width"] + 3
                page.mouse.move(gap_after_doing, lanes["Doing"]["y"] + 260, steps=4)
                expect(cards).to_have_class(re.compile("is-over"))
                gap_before_blocked = lanes["Blocked"]["x"] - 3
                page.mouse.move(gap_before_blocked, lanes["Blocked"]["y"] + 260, steps=4)
                expect(self.column(page, "Blocked").locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
                expect(page.locator(".is-over")).to_have_count(1)
                # Beside the four lanes, and above the board, is no lane: nothing is lit, and a drop there cancels.
                page.mouse.move(lanes["Done"]["x"] + lanes["Done"]["width"] + 40, lanes["Done"]["y"] + 200, steps=4)
                expect(page.locator(".is-over")).to_have_count(0)
                page.mouse.up()
                expect(page.locator(".tb-ghost")).to_have_count(0)
                page.wait_for_timeout(500)
                self.assertEqual(patches, [], "a drop outside the board sends no change")
                self.assertEqual(self.api(page, "GET", f"/api/v1/work/{task['id']}", status=200)["status"], "open")
                # A drop far below the last card of the Doing lane moves the task there.
                card.scroll_into_view_if_needed()
                self.lift(page, card)
                page.mouse.move(x, bottom - 60, steps=6)
                with page.expect_response(lambda response: response.request.method == "PATCH" and response.url.endswith(f"/api/v1/work/{task['id']}")) as moved:
                    page.mouse.up()
                self.assertEqual(moved.value.status, 200, moved.value.text())
                self.assertEqual(self.api(page, "GET", f"/api/v1/work/{task['id']}", status=200)["status"], "in_progress")
                expect(self.card(self.column(page, "Doing"), "Dry the labelled soil samples")).to_be_visible()
                # Put it back for the next width.
                current = self.api(page, "GET", f"/api/v1/work/{task['id']}", status=200)
                self.api(page, "PATCH", f"/api/v1/work/{task['id']}", {"status": "open", "clientCommandId": str(uuid.uuid4())}, status=200, headers={"If-Match": f'"{current["version"]}"'})

    def test_15_an_empty_lane_says_where_the_task_goes(self) -> None:
        page = self.board("ada", "study")
        blocked = self.column(page, "Blocked")
        expect(blocked.locator(".tb-col__empty")).to_have_text("Nothing here yet.")
        self.lift(page, self.card(page, SAMPLE))
        for name in ("Doing", "Blocked", "Done"):
            expect(self.column(page, name).locator(".tb-col__empty")).to_have_text("Drop here")
        lanes = self.lane_boxes(page)
        scroller = page.locator(".pane-scroll").first.bounding_box() or {}
        page.mouse.move(lanes["Blocked"]["x"] + lanes["Blocked"]["width"] / 2, scroller["y"] + scroller["height"] - 60, steps=6)
        expect(blocked.locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
        page.keyboard.press("Escape")
        page.mouse.up()
        expect(blocked.locator(".tb-col__empty")).to_have_text("Nothing here yet.")
        self.assertEqual(self.task(page, "sample")["status"], "open")

    def test_16_the_lane_drop_in_light_and_dark_at_1440(self) -> None:
        """Screenshots for the review (the lit lane and the empty lane's "Drop here", light and dark); the behaviour is in test 14 and 15."""
        for dark in (False, True):
            with self.subTest(dark=dark):
                page = self.page("ada", viewport={"width": 1440, "height": 900}, dark=dark)
                page.goto(f"/projects/{self.ids['project']}/tasks")
                expect(page.locator(".tb-board")).to_be_visible()
                card = self.card(self.column(page, "To do"), "Dry the labelled soil samples").first
                card.scroll_into_view_if_needed()
                self.lift(page, card)
                lanes = self.lane_boxes(page)
                scroller = page.locator(".pane-scroll").first.bounding_box() or {}
                page.mouse.move(lanes["Blocked"]["x"] + lanes["Blocked"]["width"] / 2, scroller["y"] + scroller["height"] - 60, steps=6)
                expect(self.column(page, "Blocked").locator(".tb-col__cards")).to_have_class(re.compile("is-over"))
                shot(page, f"tasks-board-1440-lane-drop-{'dark' if dark else 'light'}")
                page.keyboard.press("Escape")
                page.mouse.up()

    def test_17_a_card_and_a_list_row_count_subtasks_messages_and_repeats_whole(self) -> None:
        """#1696: `1/2` of its subtasks, the discussion's messages and ↻ show only when they are not zero or set, on the card and the List row, and the
        meta row wraps whole items: at a narrow width no item breaks inside itself."""
        page = self.page("ada", viewport={"width": 1440, "height": 900})
        study = self.ids["study"]
        base = f"/api/v1/projects/{study}/work"
        due = time.strftime("%Y-%m-%d", time.gmtime(time.time() + 3 * 86400))
        parent = self.api(page, "POST", base, {"title": COUNTED, "dueOn": due, "repeat": {"unit": "day", "every": 1}, "owners": [{"kind": "human", "id": ADA["id"]}]}, status=201)
        first = self.api(page, "POST", base, {"title": COUNTED_SUB, "parentId": parent["id"]}, status=201)
        self.api(page, "POST", base, {"title": f"{COUNTED_SUB} two", "parentId": parent["id"], "status": "done"}, status=201)
        self.api(page, "POST", base, {"title": COUNTED_NONE}, status=201)
        for text in ("First of two lines", "Second of two lines"):
            self.api(page, "POST", f"/api/v1/work/{parent['id']}/discussion", {"body": text, "clientMessageId": str(uuid.uuid4())}, status=201)
        self.api(page, "POST", f"/api/v1/work/{first['id']}/discussion", {"body": "A single line", "clientMessageId": str(uuid.uuid4())}, status=201)
        page.goto(f"/projects/{study}/tasks")
        expect(page.locator(".tb-board")).to_be_visible()
        card = self.card(page, COUNTED)
        expect(card.locator(".sub-count")).to_contain_text("1/2")
        expect(card.locator(".sub-count")).to_contain_text("Subtasks: 1 of 2 done")
        expect(card.locator(".msg-count")).to_contain_text("2 messages in the discussion")
        expect(card.locator(".rpt-mark")).to_have_count(1)
        # A subtask has its own count of one line, and says it in the singular; a task with none shows none, never 0/0 or a bare 0.
        expect(self.card(page, COUNTED_SUB).first.locator(".msg-count")).to_contain_text("1 message in the discussion")
        expect(self.card(page, COUNTED_SUB).first.locator(".sub-count")).to_have_count(0)
        plain = self.card(page, COUNTED_NONE)
        for mark in (".sub-count", ".msg-count", ".rpt-mark"):
            expect(plain.locator(mark)).to_have_count(0)
        self.assertNotIn("0/0", plain.inner_text())
        # Whole items: squeeze the card's meta row, and every item in it (the due day with its ↻, each count) stays on one line.
        foot = card.locator(".tb-card__foot")
        foot.evaluate("(el) => { el.style.width = '150px'; }")
        heights = foot.evaluate("(el) => [...el.children].map((child) => [child.className, Math.round(child.getBoundingClientRect().height)])")
        self.assertGreaterEqual(len(heights), 5, heights)
        for name, height in heights:
            self.assertLessEqual(height, 26, f"{name} is one line, not broken inside itself")
        # The List row shows the same three, after the due day.
        choose_view(page, "List")
        row = page.locator(".ws-item", has_text=COUNTED).first
        expect(row.locator(".sub-count")).to_contain_text("1/2")
        expect(row.locator(".msg-count")).to_contain_text("2 messages in the discussion")
        expect(row.locator(".rpt-mark")).to_have_count(1)
        for mark in (".sub-count", ".msg-count", ".rpt-mark"):
            expect(page.locator(".ws-item", has_text=COUNTED_NONE).first.locator(mark)).to_have_count(0)

    def test_18_a_card_count_follows_a_line_written_in_its_discussion_without_a_reload(self) -> None:
        """#1801: two people have the board open; one writes, replies and deletes in a task's discussion, and the other's card count goes from none to
        1, 2 and 1 again, with no reload (the first line, a reply and a delete are the three writers of a task's message)."""
        ada = self.page("ada", viewport={"width": 1440, "height": 900})
        title = f"Weigh the diffuser {STAMP}"
        task = self.api(ada, "POST", f"/api/v1/projects/{self.ids['project']}/work", {"title": title, "owners": [{"kind": "human", "id": ADA["id"]}]}, status=201)
        kai = self.board("kai", viewport={"width": 1440, "height": 900})
        ada.goto(f"/projects/{self.ids['project']}/tasks")
        expect(self.card(ada, title)).to_have_count(1)
        card = self.card(kai, title)
        expect(card).to_have_count(1)
        expect(card.locator(".msg-count")).to_have_count(0)
        first = self.api(ada, "POST", f"/api/v1/work/{task['id']}/discussion", {"body": "Weighed: 41 g", "clientMessageId": str(uuid.uuid4())}, status=201)
        expect(card.locator(".msg-count")).to_contain_text("1 message in the discussion", timeout=10000)
        reply = self.api(ada, "POST", f"/api/v1/conversations/{first['conversationId']}/messages", {"body": "Again: 40 g", "clientMessageId": str(uuid.uuid4())}, status=201)
        expect(card.locator(".msg-count")).to_contain_text("2 messages in the discussion", timeout=10000)
        removed = ada.request.delete(f"{ORIGIN}/api/v1/conversations/{first['conversationId']}/messages/{reply['id']}", headers={"origin": ORIGIN})
        self.assertEqual(removed.status, 200, removed.text())
        expect(card.locator(".msg-count")).to_contain_text("1 message in the discussion", timeout=10000)


if __name__ == "__main__":
    unittest.main()
