"""The Wiki's page tree (C-83, #1649; design guide "Wiki"): a persistent, collapsible column on the computer, the Pages sheet on the phone.

The column (240 px, a hairline on its right): the tree button (`]` folds it) and "Find a page" (↑ ↓ and Enter open a match), rows of 32 px
in 13 px text, 16 px further in per level, ▸/▾ only on pages with pages under them, ← → folding, an ARIA tree; the current page raised,
its parents unfolded; "+" on the hovered row ("New page under …"); "+ New page" pinned at the bottom. Moving: dragging onto a row or
between rows, or ⋯ › Move to… with "Top level"; a page never goes under itself or its own pages; a move says so in a toast with Undo and
makes no version. Folded, it is a 48 px rail; the fold and the unfolded branches are remembered. What folds first, measured at 1440, 1366,
1280, 1200, 1024, 1001 and 820 with and without the panel: the tree, then the sidebar; the text never under 420 px from 1001 px up.
The phone: the tree button starts the row above the title and opens the Pages sheet (44 px rows; "+" on the current row; Back closes it).
Others see the tree change without a reload.
"""

from __future__ import annotations

import json
import os
import re
import time
import unittest
import uuid

from playwright.sync_api import Browser, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder
from wiki_text import wait_until_shared

STAMP = int(time.time() * 1000)
PASSWORD = "the tool library lends drills"
ADA = {"name": "Ada Kowalska", "email": f"ada.wikitree+{STAMP}@example.test"}
JONAS = {"name": "Jonas Berg", "email": f"jonas.wikitree+{STAMP}@example.test"}
SPACE = "Tool library"
# The pages, as made: (title, parent title).
PAGES = (("Lending rules", None), ("Deposits", "Lending rules"), ("Late returns", "Lending rules"), ("Opening checklist", None),
         ("Closing up", "Opening checklist"), ("Safety and repairs", None), ("Sharpening", "Safety and repairs"), ("Tool list", None),
         ("Volunteer rota", None))
BODY = "A tool is late from the day after it was due back. We ask, and most people just forgot.\n\n## What we do\n\nWrite to the borrower.\n"
SMALL_PHONE = {"width": 320, "height": 640}
WIDTHS = (1440, 1366, 1280, 1200, 1024, 1001, 820)

# The widths that decide the folding: the sidebar, the tree (its column or its rail), the page's column and its text, and the panel.
LAYOUT = """() => {
  const width = (selector) => { const el = document.querySelector(selector); return el ? Math.round(el.getBoundingClientRect().width * 10) / 10 : 0; };
  const tree = document.querySelector('nav.wiki-tree');
  return { sidebar: width('.app__side'), tree: tree ? (tree.classList.contains('wiki-tree--rail') ? 'rail' : 'column') : 'none', treeWidth: width('nav.wiki-tree'),
           page: width('.wiki-frame'), text: width('.wiki-editor .cm-content'), panel: width('#details'), inner: innerWidth };
}"""
# The page's column at its narrowest beside the tree: 420 px of text and its two 40 px sides.
PAGE_MIN = 500
TOKEN = """(name) => { const probe = document.createElement('span'); probe.style.background = `var(${name})`; document.body.append(probe);
  const value = getComputedStyle(probe).backgroundColor; probe.remove(); return value; }"""


class WikiTree(unittest.TestCase):
    browser: Browser
    states: dict = {}
    ids: dict = {}
    project_id = ""
    task_id = ""

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, os.environ.get("FLUX_UI_BROWSER", "chromium")).launch()
        expect.set_options(timeout=8000)
        for key, person in (("ada", ADA), ("jonas", JONAS)):
            context = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
            page = context.new_page()
            page.goto("/sign-up")
            page.get_by_label("Name").fill(person["name"])
            page.get_by_label("Email").fill(person["email"])
            page.get_by_label("Password").fill(PASSWORD)
            page.get_by_role("button", name="Create account").click()
            expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
            cls.states[key] = context.storage_state()
            person["id"] = cls.call(page, "GET", "/api/v1/me")["user"]["id"]
            context.close()
        context = cls.browser.new_context(base_url=ORIGIN, service_workers="block", storage_state=cls.states["ada"])
        page = context.new_page()
        page.goto("/")
        ws = cls.call(page, "POST", "/api/v1/workspaces", {"name": "Neighbourhood"})
        cls.call(page, "POST", f"/api/v1/workspaces/{ws['id']}/members", {"email": JONAS["email"], "role": "member"})
        project = cls.call(page, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": SPACE, "visibility": "restricted"})
        cls.project_id = project["id"]
        cls.call(page, "POST", f"/api/v1/projects/{cls.project_id}/grants", {"principal": {"kind": "human", "id": JONAS["id"]}, "role": "contributor"})
        for title, parent in PAGES:
            body = {"title": title, "body": BODY.replace("A tool", f"{title}: a tool"), **({"parentId": cls.ids[parent]} if parent else {})}
            cls.ids[title] = cls.call(page, "POST", f"/api/v1/projects/{cls.project_id}/docs", body)["id"]
        cls.task_id = cls.call(page, "POST", f"/api/v1/projects/{cls.project_id}/work",
                               {"title": "Replace the worn drill bits", "owners": [{"kind": "human", "id": ADA["id"]}]})["id"]
        context.close()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    @staticmethod
    def call(page: Page, method: str, path: str, body=None, status: int | None = None):
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, data=json.dumps(body) if body is not None else None,
                                      headers={"origin": ORIGIN, "content-type": "application/json", "idempotency-key": str(uuid.uuid4())})
        if status is None:
            assert response.status < 300, f"{method} {path}: {response.status} {response.text()}"
        else:
            assert response.status == status, f"{method} {path}: {response.status} {response.text()}"
        return json.loads(response.text() or "{}")

    def open(self, who="ada", size=DESKTOP, theme="light", touch=False, path=None, page_title="Late returns", init="") -> Page:
        """A new browser context: the tree as a newcomer to this device sees it (nothing folded, no branch kept open)."""
        options = dict(base_url=ORIGIN, viewport=size, storage_state=self.states[who], color_scheme=theme, locale="en-GB", service_workers="block")
        if touch:
            options.update(is_mobile=True, has_touch=True, device_scale_factor=2)
        context = self.browser.new_context(**options)
        self.addCleanup(context.close)
        context.add_init_script(f"localStorage.setItem('flux.theme', '{theme}')")
        if init:
            context.add_init_script(init)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        page.goto(path or f"/projects/{self.project_id}/docs/{self.ids[page_title]}")
        expect(page.locator(".wiki-title").get_by_role("heading", level=2)).to_be_visible(timeout=20000)
        wait_until_shared(page)
        return page

    def tree(self, page: Page):
        return page.get_by_role("tree", name=f"Pages in {SPACE}")

    def row(self, page: Page, title: str):
        return self.tree(page).get_by_role("treeitem", name=title, exact=True)

    def doc(self, page: Page, title: str) -> dict:
        return self.call(page, "GET", f"/api/v1/docs/{self.ids[title]}")

    def top_level(self, page: Page) -> list[str]:
        return [item["title"] for item in sorted((item for item in self.call(page, "GET", f"/api/v1/projects/{self.project_id}/docs?limit=100")["items"]
                                                   if item["parentId"] is None), key=lambda item: (item["position"], item["title"]))]

    def listed(self, page: Page, title: str) -> dict:
        """A page as the space's list reads it now."""
        items = self.call(page, "GET", f"/api/v1/projects/{self.project_id}/docs?limit=100")["items"]
        return next(item for item in items if item["id"] == self.ids[title])

    def settle(self, page: Page, read, expected, what: str) -> None:
        """Waits, by reading the API, until `read()` is `expected`: a move is made on the server a moment after the tree shows it.
        (A read in the page, `page.wait_for_function` over a fetch, does not wait: it returns the Promise at once.)"""
        deadline = time.time() + 10
        value = read()
        while value != expected and time.time() < deadline:
            page.wait_for_timeout(100)
            value = read()
        self.assertEqual(value, expected, what)

    def blur(self, page: Page) -> None:
        page.evaluate("document.activeElement && document.activeElement.blur()")

    # ---------------------------------------------------------------- the column as drawn

    def test_01_the_column_as_drawn(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                page = self.open(theme=theme)
                column = page.get_by_role("navigation", name="Pages")
                box = column.bounding_box()
                self.assertAlmostEqual(box["width"], 240, delta=0.5)
                self.assertEqual(column.evaluate("e => getComputedStyle(e).borderRightColor"), page.evaluate(TOKEN, "--line"), "a --line hairline on its right")
                # The top row: the tree button and the 32 px Find a page.
                button = column.get_by_role("button", name="Fold pages")
                expect(button).to_have_attribute("aria-keyshortcuts", "]")
                self.assertAlmostEqual(column.get_by_label("Find a page").locator("xpath=..").bounding_box()["height"], 32, delta=0.5)
                # The tree: levels, sets and the current page with its parent unfolded.
                tree = self.tree(page)
                expect(tree.get_by_role("treeitem")).to_have_text(["Lending rules", "Deposits", "Late returns", "Opening checklist", "Safety and repairs",
                                                                   "Tool list", "Volunteer rota"])
                current = self.row(page, "Late returns")
                expect(current).to_have_attribute("aria-current", "page")
                expect(current).to_have_attribute("aria-level", "2")
                expect(current).to_have_attribute("aria-posinset", "2")
                expect(current).to_have_attribute("aria-setsize", "2")
                expect(self.row(page, "Lending rules")).to_have_attribute("aria-expanded", "true")
                expect(self.row(page, "Opening checklist")).to_have_attribute("aria-expanded", "false")
                expect(self.row(page, "Tool list")).not_to_have_attribute("aria-expanded", re.compile(".*"))
                expect(tree.locator('[role="treeitem"][tabindex="0"]')).to_have_count(1)
                self.assertEqual(current.evaluate("e => getComputedStyle(e).backgroundColor"), page.evaluate(TOKEN, "--el"), "the current page is raised")
                self.assertNotEqual(current.evaluate("e => getComputedStyle(e).boxShadow"), "none")
                # Rows: 32 px of 13 px text, 16 px further in per level; ▸/▾ only on pages with pages under them.
                for title in ("Lending rules", "Deposits", "Tool list"):
                    self.assertAlmostEqual(self.row(page, title).bounding_box()["height"], 32, delta=0.5)
                self.assertEqual(self.row(page, "Deposits").locator(".wiki-tree__t").evaluate("e => getComputedStyle(e).fontSize"), "13px")
                indent = self.row(page, "Deposits").locator(".wiki-tree__t").bounding_box()["x"] - self.row(page, "Lending rules").locator(".wiki-tree__t").bounding_box()["x"]
                self.assertAlmostEqual(indent, 16, delta=0.5)
                self.assertEqual(tree.locator("button.wiki-tree__tw").count(), 3, "a chevron on the three pages with pages under them")
                # Hover: --hov and "+", "New page under <title>".
                deposits = self.row(page, "Deposits")
                expect(deposits.locator(".wiki-tree__add")).to_be_hidden()
                deposits.hover()
                add = deposits.get_by_role("button", name="New page under Deposits")
                expect(add).to_be_visible()
                expect(add).to_have_attribute("data-tip", "New page under Deposits")
                self.assertEqual(deposits.evaluate("e => getComputedStyle(e).backgroundColor"), page.evaluate(TOKEN, "--hov"))
                # "+ New page" is pinned at the bottom of the column.
                new = column.get_by_role("button", name="New page", exact=True)
                self.assertLessEqual(box["y"] + box["height"] - (new.bounding_box()["y"] + new.bounding_box()["height"]), 24, "New page sits at the bottom")
                # One way to switch pages: the title is only the title, no switcher, no "Under …", no list of sub-pages under the text.
                title = page.locator(".wiki-title").get_by_role("heading", level=2, name="Late returns")
                expect(title.get_by_role("button", name="Late returns")).not_to_have_attribute("aria-haspopup", re.compile(".*"))
                expect(page.locator(".wiki-switch")).to_have_count(0)
                expect(page.locator(".wiki-page")).not_to_contain_text("Under Lending rules")
                self.mouse_away(page)
                shot(page, f"tree-1440-{theme}")

    def mouse_away(self, page: Page) -> None:
        page.mouse.move(900, 600)

    def test_02_keys_move_fold_and_open(self) -> None:
        page = self.open()
        find = page.get_by_role("navigation", name="Pages").get_by_label("Find a page")
        find.click()
        page.keyboard.press("ArrowDown")
        expect(self.row(page, "Late returns")).to_be_focused()
        page.keyboard.press("ArrowUp")
        page.keyboard.press("ArrowUp")
        lending = self.row(page, "Lending rules")
        expect(lending).to_be_focused()
        page.keyboard.press("ArrowLeft")
        expect(lending).to_have_attribute("aria-expanded", "false")
        expect(self.row(page, "Deposits")).to_have_count(0)
        page.keyboard.press("ArrowRight")
        expect(lending).to_have_attribute("aria-expanded", "true")
        page.keyboard.press("ArrowRight")
        expect(self.row(page, "Deposits")).to_be_focused()
        page.keyboard.press("Enter")
        expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Deposits")).to_be_visible()
        expect(self.row(page, "Deposits")).to_have_attribute("aria-current", "page")
        # ← on a page without pages goes to its parent.
        self.row(page, "Deposits").focus()
        page.keyboard.press("ArrowLeft")
        expect(lending).to_be_focused()

    def test_03_find_a_page_filters_and_opens_a_match(self) -> None:
        page = self.open()
        find = page.get_by_role("navigation", name="Pages").get_by_label("Find a page")
        find.fill("zzz")
        expect(page.get_by_role("navigation", name="Pages")).to_contain_text("No page matches “zzz”.")
        # A match shows with the pages above it; ↑ ↓ point at the matches and Enter opens the one pointed at.
        find.fill("re")
        expect(self.tree(page).get_by_role("treeitem")).to_have_text(["Lending rules", "Late returns", "Safety and repairs"])
        expect(self.row(page, "Late returns")).to_have_class(re.compile(r"\bis-active\b"))
        find.press("ArrowDown")
        expect(self.row(page, "Safety and repairs")).to_have_class(re.compile(r"\bis-active\b"))
        find.press("Enter")
        expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Safety and repairs")).to_be_visible()
        expect(find).to_have_value("")
        expect(self.row(page, "Safety and repairs")).to_have_attribute("aria-current", "page")

    def test_04_the_fold_and_the_branches_are_remembered(self) -> None:
        page = self.open()
        # A branch unfolded by its ▸ stays unfolded after a reload.
        safety = self.row(page, "Safety and repairs")
        safety.locator("button.wiki-tree__tw").click()
        expect(safety).to_have_attribute("aria-expanded", "true")
        expect(self.row(page, "Sharpening")).to_be_visible()
        # "]" folds the column to its 48 px rail, remembered on this device.
        self.blur(page)
        page.keyboard.press("]")
        rail = page.get_by_role("navigation", name="Pages")
        expect(rail).to_have_class(re.compile(r"\bwiki-tree--rail\b"))
        self.assertAlmostEqual(rail.bounding_box()["width"], 48, delta=0.5)
        shot(page, "tree-1440-rail-light")
        page.reload()
        wait_until_shared(page)
        expect(page.get_by_role("navigation", name="Pages")).to_have_class(re.compile(r"\bwiki-tree--rail\b"))
        # The rail's button unfolds it again; the branch is still as it was left.
        page.get_by_role("button", name="Show pages").click()
        expect(page.get_by_role("navigation", name="Pages")).not_to_have_class(re.compile(r"\bwiki-tree--rail\b"))
        expect(self.row(page, "Safety and repairs")).to_have_attribute("aria-expanded", "true")
        # A fold the person chose is never undone by the width: narrower and back, it stays a rail.
        self.blur(page)
        page.keyboard.press("]")
        page.set_viewport_size({"width": 1024, "height": 900})
        page.set_viewport_size(DESKTOP)
        page.wait_for_timeout(300)
        expect(page.get_by_role("navigation", name="Pages")).to_have_class(re.compile(r"\bwiki-tree--rail\b"))
        page.get_by_role("button", name="Show pages").click()
        expect(page.get_by_role("navigation", name="Pages")).not_to_have_class(re.compile(r"\bwiki-tree--rail\b"))

    # ---------------------------------------------------------------- making and moving pages

    def test_05_a_new_page_under_a_page_from_its_plus(self) -> None:
        page = self.open()
        opening = self.row(page, "Opening checklist")
        opening.hover()
        opening.get_by_role("button", name="New page under Opening checklist").click()
        name = page.get_by_label("Name of the new page under Opening checklist")
        expect(name).to_be_focused()
        name.fill("Keys and alarm")
        name.press("Enter")
        expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Keys and alarm")).to_be_visible()
        made = self.row(page, "Keys and alarm")
        expect(made).to_have_attribute("aria-current", "page")
        expect(made).to_have_attribute("aria-level", "2")
        expect(self.tree(page).get_by_role("treeitem")).to_contain_text(["Opening checklist", "Closing up", "Keys and alarm"])
        type(self).ids["Keys and alarm"] = re.search(r"/docs/([0-9a-f-]{36})$", page.url).group(1)
        self.assertEqual(self.doc(page, "Keys and alarm")["parentId"], self.ids["Opening checklist"])
        # "+ New page" at the bottom makes a top-level page, after the others.
        page.get_by_role("navigation", name="Pages").get_by_role("button", name="New page", exact=True).click()
        name = page.get_by_label("Name of the new page")
        name.fill("Donations")
        name.press("Enter")
        expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Donations")).to_be_visible()
        type(self).ids["Donations"] = re.search(r"/docs/([0-9a-f-]{36})$", page.url).group(1)
        self.assertEqual(self.top_level(page)[-1], "Donations")
        self.assertIsNone(self.doc(page, "Donations")["parentId"])

    def test_06_move_to_with_undo_and_no_version(self) -> None:
        page = self.open(page_title="Tool list")
        before = self.doc(page, "Tool list")
        page.get_by_role("button", name="Page actions").click()
        page.get_by_role("menu", name="Page actions").get_by_role("menuitem", name="Move to…").click()
        dialog = page.get_by_role("dialog", name="Move “Tool list” to…")
        places = dialog.get_by_role("group", name="Places in the tree")
        expect(places.get_by_role("button", name="Top level (where it is now)")).to_have_attribute("aria-current", "true")
        expect(places.get_by_role("button", name="Under Tool list")).to_be_disabled()
        # The picker is the tree: each level 16 px further in, under "Top level".
        inset = lambda name: float(places.get_by_role("button", name=name, exact=True).evaluate("e => parseFloat(getComputedStyle(e).paddingLeft)"))  # noqa: E731
        self.assertEqual((inset("Under Lending rules") - inset("Top level (where it is now)"), inset("Under Deposits") - inset("Under Lending rules")), (16, 16))
        shot(page, "tree-move-to-1440-light")
        places.get_by_role("button", name="Under Safety and repairs").click()
        expect(dialog).to_have_count(0)
        toast = page.locator(".ui-toast").filter(has_text="Moved “Tool list” under “Safety and repairs”.")
        expect(toast).to_be_visible()
        moved = self.row(page, "Tool list")
        expect(moved).to_have_attribute("aria-level", "2")
        expect(self.row(page, "Safety and repairs")).to_have_attribute("aria-expanded", "true")
        self.settle(page, lambda: self.doc(page, "Tool list")["parentId"], self.ids["Safety and repairs"], "the move reached the server")
        after = self.doc(page, "Tool list")
        self.assertEqual((after["version"], after["body"], after["title"]), (before["version"], before["body"], before["title"]), "a move makes no version")
        # Undo puts it back where it was: top level, between Safety and repairs and Volunteer rota.
        toast.get_by_role("button", name=re.compile("^Undo")).click()
        expect(moved).to_have_attribute("aria-level", "1")
        self.settle(page, lambda: self.doc(page, "Tool list")["parentId"], None, "Undo reached the server")
        order = self.top_level(page)
        self.assertEqual(order[order.index("Safety and repairs") + 1], "Tool list", f"{order} · the page itself: parentId {self.doc(page, 'Tool list')['parentId']}")
        self.assertEqual(self.doc(page, "Tool list")["version"], before["version"])

    def test_07_a_page_never_goes_under_itself_or_its_own_pages(self) -> None:
        page = self.open(page_title="Lending rules")
        page.get_by_role("button", name="Page actions").click()
        page.get_by_role("menu", name="Page actions").get_by_role("menuitem", name="Move to…").click()
        places = page.get_by_role("dialog", name="Move “Lending rules” to…").get_by_role("group", name="Places in the tree")
        for own in ("Under Lending rules", "Under Deposits", "Under Late returns"):
            expect(places.get_by_role("button", name=own)).to_be_disabled()
        expect(places.get_by_role("button", name="Under Opening checklist")).to_be_enabled()
        page.keyboard.press("Escape")
        # Dragged onto one of its own pages, it takes no drop.
        self.row(page, "Lending rules").locator("button.wiki-tree__tw").click()
        self.row(page, "Lending rules").drag_to(self.row(page, "Deposits"))
        expect(self.row(page, "Lending rules")).to_have_attribute("aria-level", "1")
        expect(page.locator(".ui-toast").filter(has_text="Moved")).to_have_count(0)
        # The server refuses it too.
        refused = self.call(page, "POST", f"/api/v1/docs/{self.ids['Lending rules']}/move", {"parentId": self.ids["Late returns"]}, status=422)
        self.assertEqual(refused["code"], "PAGE_UNDER_ITSELF")
        self.assertIsNone(self.doc(page, "Lending rules")["parentId"])

    def test_08_dragging_onto_a_row_and_between_rows(self) -> None:
        page = self.open()
        # Onto a row: under it.
        rota = self.row(page, "Volunteer rota")
        rota.drag_to(self.row(page, "Opening checklist"), target_position={"x": 120, "y": 16})
        expect(page.locator(".ui-toast").filter(has_text="Moved “Volunteer rota” under “Opening checklist”.")).to_be_visible()
        expect(self.row(page, "Volunteer rota")).to_have_attribute("aria-level", "2")
        self.settle(page, lambda: self.doc(page, "Volunteer rota")["parentId"], self.ids["Opening checklist"], "the drop reached the server")
        # Between rows: the top quarter of the first row puts it first at the top level.
        self.row(page, "Volunteer rota").drag_to(self.row(page, "Lending rules"), target_position={"x": 120, "y": 3})
        expect(page.locator(".ui-toast").filter(has_text="Moved “Volunteer rota” to the top level.")).to_be_visible()
        expect(self.tree(page).get_by_role("treeitem").first).to_have_text("Volunteer rota")
        self.settle(page, lambda: (self.listed(page, "Volunteer rota")["parentId"], self.listed(page, "Volunteer rota")["position"]), (None, 0), "first at the top level")
        self.assertEqual(self.top_level(page)[0], "Volunteer rota")
        # And back after Tool list, by dropping on the lower quarter of its row.
        self.row(page, "Volunteer rota").drag_to(self.row(page, "Tool list"), target_position={"x": 120, "y": 29})
        expect(page.locator(".ui-toast").filter(has_text="Moved “Volunteer rota”.")).to_be_visible()
        self.settle(page, lambda: self.listed(page, "Volunteer rota")["position"] > 0, True, "no longer first")
        order = self.top_level(page)
        self.assertEqual(order[order.index("Tool list") + 1], "Volunteer rota")

    def test_08b_a_row_let_go_over_the_pages_text_types_nothing_into_it(self) -> None:
        page = self.open()
        text = page.locator(".wiki-editor .cm-content")
        before, doc, dragged = text.inner_text(), self.doc(page, "Late returns"), self.doc(page, "Tool list")
        self.row(page, "Tool list").drag_to(text)
        page.wait_for_timeout(800)
        self.assertEqual(text.inner_text(), before, "the page's text is exactly as it was")
        self.assertNotIn("Tool list", text.inner_text())
        self.assertEqual(self.doc(page, "Late returns")["version"], doc["version"], "no version was made")
        self.assertEqual(self.doc(page, "Tool list")["parentId"], dragged["parentId"], "nothing moved either")

    def test_09_rename_in_place_from_the_title(self) -> None:
        page = self.open(page_title="Sharpening")
        page.locator(".wiki-title").get_by_role("heading", level=2).get_by_role("button", name="Sharpening").click()
        field = page.locator(".wiki-title input")
        expect(field).to_be_focused()
        expect(field).to_have_value("Sharpening")
        field.fill("Sharpening chisels")
        field.press("Enter")
        expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Sharpening chisels")).to_be_visible()
        expect(self.row(page, "Sharpening chisels")).to_have_attribute("aria-current", "page")
        title = page.locator(".wiki-title").get_by_role("heading", level=2).get_by_role("button", name="Sharpening chisels")
        expect(title).to_be_focused()
        # Esc keeps the name and gives the focus back to the title; ⋯ › Rename page puts the caret in the same place and gives it back to ⋯.
        title.click()
        page.locator(".wiki-title input").fill("Not this")
        page.keyboard.press("Escape")
        expect(title).to_be_focused()
        page.get_by_role("button", name="Page actions").click()
        page.get_by_role("menuitem", name="Rename page").click()
        expect(page.locator(".wiki-title input")).to_be_focused()
        page.keyboard.press("Escape")
        expect(page.get_by_role("button", name="Page actions")).to_be_focused()
        self.assertEqual(self.doc(page, "Sharpening")["title"], "Sharpening chisels")

    # ---------------------------------------------------------------- others see it

    def test_10_others_see_the_tree_change_without_a_reload(self) -> None:
        page = self.open()
        jonas = self.browser.new_context(base_url=ORIGIN, storage_state=self.states["jonas"], service_workers="block")
        self.addCleanup(jonas.close)
        other = jonas.new_page()
        other.goto("/")
        # Jonas moves a page under the one Ada is reading, makes a page and deletes one: Ada's tree follows.
        self.call(other, "POST", f"/api/v1/docs/{self.ids['Donations']}/move", {"parentId": self.ids["Lending rules"]})
        expect(self.row(page, "Donations")).to_have_attribute("aria-level", "2", timeout=10000)
        expect(self.tree(page).get_by_role("treeitem")).to_contain_text(["Lending rules", "Deposits", "Late returns", "Donations"])
        made = self.call(other, "POST", f"/api/v1/projects/{self.project_id}/docs", {"title": "Ladders", "body": "Two ladders, both tall.", "parentId": self.ids["Lending rules"]})
        expect(self.row(page, "Ladders")).to_be_visible(timeout=10000)
        expect(self.row(page, "Ladders")).to_have_attribute("aria-level", "2")
        response = other.request.delete(f"{ORIGIN}/api/v1/docs/{made['id']}", headers={"origin": ORIGIN, "if-match": '"1"', "idempotency-key": str(uuid.uuid4())})
        self.assertEqual(response.status, 204, response.text())
        expect(self.row(page, "Ladders")).to_have_count(0, timeout=10000)
        # The page being read was never reloaded or left.
        expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Late returns")).to_be_visible()

    def test_11_search_names_the_pages_above_a_page(self) -> None:
        page = self.open()
        self.blur(page)
        page.keyboard.press("Control+k")
        dialog = page.get_by_role("dialog", name="Search", exact=True)
        dialog.get_by_role("combobox", name="Search", exact=True).fill("Deposits")
        hit = dialog.get_by_role("option").filter(has_text="Deposits").first
        expect(hit).to_contain_text("Lending rules")
        shot(page, "tree-search-path-1440-light")

    # ---------------------------------------------------------------- what folds first

    def test_12_what_folds_first(self) -> None:
        table = []
        for panel in (False, True):
            path = f"/projects/{self.project_id}/docs/{self.ids['Late returns']}" + (f"?open=work:{self.task_id}" if panel else "")
            page = self.open(path=path)
            for width in WIDTHS:
                page.set_viewport_size({"width": width, "height": 900})
                page.wait_for_timeout(400)
                if panel:
                    expect(page.locator("#details")).to_contain_text("Replace the worn drill bits")
                layout = page.evaluate(LAYOUT)
                table.append((width, "panel" if panel else "no panel", layout))
                shot(page, f"fold-{width}-{'panel' if panel else 'nopanel'}")
                with self.subTest(width=width, panel=panel):
                    if panel:
                        self.assertGreaterEqual(layout["panel"], 380, f"the panel never folds by itself: {layout}")
                    if width <= 1000:
                        self.assertEqual(layout["tree"], "rail", f"at 1000 px and under the tree is a rail: {layout}")
                        continue
                    # From 1001 px the text never goes below 420 px.
                    self.assertGreaterEqual(layout["text"], 420, f"the text keeps 420 px: {layout}")
                    # The tree folds first, and only when its column would leave the page less than its narrowest.
                    if layout["tree"] == "rail":
                        self.assertLess(layout["page"] - (240 - 48), PAGE_MIN, f"the tree folded without need: {layout}")
                    # Then the sidebar, only once the tree is a rail and still only when needed.
                    if layout["sidebar"] < 100:
                        self.assertEqual(layout["tree"], "rail", f"the tree folds before the sidebar: {layout}")
                        self.assertLess(layout["page"] - (248 - 64), PAGE_MIN, f"the sidebar folded without need: {layout}")
                    if not panel:
                        self.assertEqual((layout["tree"], layout["sidebar"]), ("column", 248), f"without the panel nothing folds above 1000 px: {layout}")
                    if panel and width == 1440:
                        # The design's numbers at 1440 with everything open: sidebar 248 · tree 240 · page 514 · panel 420.
                        self.assertEqual((layout["sidebar"], layout["tree"], layout["treeWidth"], round(layout["page"]), layout["panel"]), (248, "column", 240, 514, 420), layout)
                    if panel and width in (1366, 1280):
                        self.assertEqual((layout["tree"], layout["sidebar"]), ("rail", 248), f"the tree folds, the sidebar stays: {layout}")
        print("\nWIKI-TREE FOLDING (width, panel: sidebar · tree · text · panel)")
        for width, panel, layout in table:
            print(f"  {width:>5} {panel:>8}: sidebar {layout['sidebar']:g} · tree {layout['tree']} {layout['treeWidth']:g} · page {layout['page']:g} (text {layout['text']:g}) · panel {layout['panel']:g}")

    def test_13_a_folded_tree_opens_over_the_page_where_there_is_no_room(self) -> None:
        for width, panel in ((1024, True), (820, False)):
            with self.subTest(width=width, panel=panel):
                path = f"/projects/{self.project_id}/docs/{self.ids['Late returns']}" + (f"?open=work:{self.task_id}" if panel else "")
                page = self.open(size={"width": width, "height": 900}, path=path)
                page.get_by_role("button", name="Show pages").click()
                over = page.get_by_role("dialog", name="Pages")
                expect(over).to_be_visible()
                expect(over.get_by_label("Find a page")).to_be_focused()
                shot(page, f"tree-{width}-over-the-page-light")
                page.keyboard.press("Escape")
                expect(over).to_have_count(0)
                expect(page.get_by_role("button", name="Show pages")).to_be_focused()
                # "]" opens it too; choosing a page closes it and opens the page.
                self.blur(page)
                page.keyboard.press("]")
                over.get_by_role("treeitem", name="Deposits", exact=True).click()
                expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Deposits")).to_be_visible()
                expect(over).to_have_count(0)

    def test_14_light_and_dark_at_1024_and_with_the_panel(self) -> None:
        for theme in ("light", "dark"):
            page = self.open(size={"width": 1024, "height": 768}, theme=theme)
            expect(page.get_by_role("navigation", name="Pages")).not_to_have_class(re.compile(r"\bwiki-tree--rail\b"))
            shot(page, f"tree-1024-{theme}")
            page = self.open(theme=theme, path=f"/projects/{self.project_id}/docs/{self.ids['Late returns']}?open=work:{self.task_id}")
            expect(page.locator("#details")).to_contain_text("Replace the worn drill bits")
            shot(page, f"tree-1440-panel-{theme}")

    # ---------------------------------------------------------------- the phone

    def test_15_the_phone_pages_sheet(self) -> None:
        for size in (PHONE, SMALL_PHONE):
            for theme in ("light", "dark"):
                with self.subTest(width=size["width"], theme=theme):
                    page = self.open(size=size, theme=theme, touch=True)
                    expect(page.get_by_role("navigation", name="Pages")).to_have_count(0)
                    head = page.locator(".wiki-head")
                    button = head.get_by_role("button", name="Pages")
                    box = button.bounding_box()
                    self.assertGreaterEqual(min(box["width"], box["height"]), 44, "a 44 px target")
                    for control in (head.locator(".wiki-head__meta"), page.get_by_role("button", name="Contents"), page.get_by_role("button", name="Page actions")):
                        self.assertLess(box["x"], control.bounding_box()["x"], "the tree button starts the row above the title")
                    if theme == "light":
                        shot(page, f"tree-{size['width']}-page-{theme}")
                    button.tap()
                    sheet = page.get_by_role("dialog", name="Pages")
                    expect(sheet.get_by_role("heading", name="Pages")).to_be_visible()
                    expect(sheet.get_by_role("button", name="Close pages")).to_be_visible()
                    expect(sheet.get_by_label("Find a page")).to_be_visible()
                    current = sheet.get_by_role("treeitem", name="Late returns", exact=True)
                    expect(current).to_have_attribute("aria-current", "page")
                    self.assertEqual(current.evaluate("e => getComputedStyle(e).backgroundColor"), page.evaluate(TOKEN, "--sub"), "the current page in --sub")
                    for row in (current, sheet.get_by_role("treeitem", name="Lending rules", exact=True)):
                        self.assertGreaterEqual(row.bounding_box()["height"], 43.5)
                    chevron = sheet.get_by_role("treeitem", name="Lending rules", exact=True).locator("button.wiki-tree__tw").bounding_box()
                    self.assertGreaterEqual(min(chevron["width"], chevron["height"]), 43.5, "▸/▾ in a 44 px target")
                    expect(sheet.locator(".wiki-tree__add")).to_have_count(1)
                    expect(current.get_by_role("button", name="New page under Late returns")).to_be_visible()
                    new = sheet.get_by_role("button", name="New page", exact=True)
                    sheet_box, new_box = sheet.bounding_box(), new.bounding_box()
                    self.assertGreater(new_box["y"], current.bounding_box()["y"], "New page is at the bottom")
                    self.assertLessEqual(sheet_box["x"] + sheet_box["width"], size["width"] + 0.5)
                    self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), size["width"])
                    shot(page, f"tree-{size['width']}-{theme}")
                    # Back closes the sheet first, and the page stays.
                    page.go_back()
                    expect(sheet).to_have_count(0)
                    expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Late returns")).to_be_visible()
                    # A tap opens the page and closes the sheet.
                    button.tap()
                    sheet.get_by_role("treeitem", name="Deposits", exact=True).tap()
                    expect(sheet).to_have_count(0)
                    expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Deposits")).to_be_visible()

    def test_16_the_phone_moves_a_page_with_move_to(self) -> None:
        page = self.open(size=PHONE, touch=True, page_title="Deposits")
        page.get_by_role("button", name="Page actions").tap()
        page.get_by_role("menuitem", name="Move to…").tap()
        places = page.get_by_role("dialog", name="Move “Deposits” to…").get_by_role("group", name="Places in the tree")
        expect(places.get_by_role("button", name="Under Lending rules (where it is now)")).to_be_visible()
        shot(page, "tree-390-move-to-light")
        places.get_by_role("button", name="Top level").tap()
        toast = page.locator(".ui-toast").filter(has_text="Moved “Deposits” to the top level.")
        expect(toast).to_be_visible()
        self.settle(page, lambda: self.doc(page, "Deposits")["parentId"], None, "the move reached the server")
        toast.get_by_role("button", name=re.compile("^Undo")).tap()
        self.settle(page, lambda: self.doc(page, "Deposits")["parentId"], self.ids["Lending rules"], "Undo reached the server")


    # ---------------------------------------------------------------- the keyboard, the tablet's rail and a large tree

    def test_17_the_keyboard_names_a_page_under_a_page_and_a_fold_keeps_the_focus(self) -> None:
        page = self.open()
        # "+" on the focused row is the hover "+" for the keyboard: it names a page under that page in place, Esc lets it go.
        self.row(page, "Tool list").focus()
        page.keyboard.press("+")
        field = page.get_by_label("Name of the new page under Tool list")
        expect(field).to_be_focused()
        page.keyboard.press("Escape")
        expect(field).to_have_count(0)
        expect(self.row(page, "Tool list")).to_be_focused()
        page.keyboard.press("+")
        field.fill("Weekly checks")
        page.keyboard.press("Enter")
        expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Weekly checks")).to_be_visible()
        made = next(item for item in self.call(page, "GET", f"/api/v1/projects/{self.project_id}/docs?limit=100")["items"] if item["title"] == "Weekly checks")
        self.assertEqual(made["parentId"], self.ids["Tool list"])
        expect(self.row(page, "Weekly checks")).to_have_attribute("aria-level", "2")
        # Folding the column from the keyboard hands the focus to the rail's button, and unfolding hands it back: the focus is never lost to the page.
        self.row(page, "Tool list").focus()
        page.keyboard.press("]")
        expect(page.get_by_role("button", name="Show pages")).to_be_focused()
        page.keyboard.press("Enter")
        expect(page.get_by_role("button", name="Fold pages")).to_be_focused()
        page.keyboard.press("Enter")
        expect(page.get_by_role("button", name="Show pages")).to_be_focused()

    def test_18_the_folded_trees_button_is_a_44_px_target_inside_its_rail_on_a_tablet(self) -> None:
        for width in (768, 820, 844):
            with self.subTest(width=width):
                page = self.open(size={"width": width, "height": 900}, touch=True)
                rail = page.get_by_role("navigation", name="Pages")
                expect(rail).to_have_class(re.compile(r"\bwiki-tree--rail\b"))
                button = rail.get_by_role("button", name="Show pages")
                box, around = button.bounding_box(), rail.bounding_box()
                self.assertGreaterEqual(min(box["width"], box["height"]), 43.5, f"a 44 px target at {width}")
                self.assertGreaterEqual(box["x"], around["x"] - 0.5, "inside the rail")
                self.assertLessEqual(box["x"] + box["width"], around["x"] + around["width"] + 0.5, "inside the rail")
                # Each of its four edges is on the button, 1 px in from the middle of the edge (its corners are rounded): a tap there opens the tree.
                for dx, dy in ((box["width"] / 2, 1), (box["width"] / 2, box["height"] - 1), (1, box["height"] / 2), (box["width"] - 1, box["height"] / 2)):
                    self.assertTrue(button.evaluate("(e, p) => e.contains(document.elementFromPoint(p[0], p[1]))", [box["x"] + dx, box["y"] + dy]), f"{dx},{dy}")
                button.tap()
                expect(page.get_by_role("dialog", name="Pages")).to_be_visible()

    def test_19_a_tree_of_300_pages_shows_at_once_holds_still_and_answers_keys(self) -> None:
        page = self.open()
        space = self.call(page, "GET", f"/api/v1/projects/{self.project_id}")
        big = self.call(page, "POST", f"/api/v1/workspaces/{space['workspaceId']}/projects", {"name": "Large wiki", "visibility": "restricted"})["id"]

        def make(title: str, parent: str | None = None) -> str:
            body = {"title": title, "body": f"{title}: notes.\n", **({"parentId": parent} if parent else {})}
            return self.call(page, "POST", f"/api/v1/projects/{big}/docs", body)["id"]

        parents: list[str] = []
        last = ""
        for guide in range(12):  # 12 guides, each with 4 sections of 5 items: 12 + 48 + 240 = 300 pages, three levels deep
            top = make(f"Guide {guide:02d}")
            parents.append(top)
            for section in range(4):
                mid = make(f"Guide {guide:02d} section {section}", top)
                parents.append(mid)
                for item in range(5):
                    last = make(f"Guide {guide:02d} section {section} item {item}", mid)
        self.assertEqual(self.call(page, "GET", f"/api/v1/projects/{big}/docs?limit=1")["total"], 300)
        sampler = """(() => { const log = { frames: [], first: null }; window.__tree = log;
          const tick = () => { const rows = document.querySelectorAll('nav.wiki-tree [role=treeitem]').length;
            if (rows) { if (log.first === null) log.first = Math.round(performance.now());
              const box = (selector) => { const el = document.querySelector(selector); return el ? el.getBoundingClientRect() : null; };
              const current = document.querySelector('nav.wiki-tree [role=treeitem][aria-current=page]'), scroller = box('.wiki-tree__scroll'), at = current && current.getBoundingClientRect();
              log.frames.push({ rows, tree: Math.round(box('nav.wiki-tree').width), frame: Math.round(box('.wiki-frame')?.x ?? -1) + ':' + Math.round(box('.wiki-frame')?.width ?? -1),
                shown: at && scroller ? at.top >= scroller.top - 1 && at.bottom <= scroller.bottom + 1 : null }); }
            requestAnimationFrame(tick); };
          requestAnimationFrame(tick); })()"""
        path = f"/projects/{big}/docs/{last}"
        # The last page, three levels down: its parents unfold and it comes into view before the first paint, and nothing moves afterwards.
        page = self.open(path=path, init=sampler)
        expect(page.locator(".wiki-title").get_by_role("heading", level=2, name="Guide 11 section 3 item 4")).to_be_visible(timeout=20000)
        page.wait_for_timeout(1500)
        log = page.evaluate("window.__tree")
        frames = log["frames"]
        self.assertTrue(frames, "the tree was drawn")
        self.assertEqual({frame["rows"] for frame in frames}, {12 + 4 + 5}, "its parents were unfolded before the first paint, no row came in later")
        self.assertEqual({frame["tree"] for frame in frames}, {240}, "the column never changed its width")
        self.assertEqual(len({frame["frame"] for frame in frames}), 1, "the page never moved beside the tree")
        self.assertEqual({frame["shown"] for frame in frames}, {True}, "the current page was in view in every frame")
        # Every branch unfolded: all 300 rows in the tree at once.
        page = self.open(path=path, init=sampler + f"; localStorage.setItem('flux.wiki-tree.open.{big}', JSON.stringify({json.dumps(parents)}))")
        tree = page.get_by_role("tree", name="Pages in Large wiki")
        expect(tree.get_by_role("treeitem")).to_have_count(300, timeout=20000)
        page.wait_for_timeout(1000)
        log = page.evaluate("window.__tree")
        scroller = page.locator(".wiki-tree__scroll")
        self.assertLessEqual(scroller.evaluate("e => e.scrollWidth - e.clientWidth"), 0, "no sideways scroll at three levels")
        self.assertEqual({frame["rows"] for frame in log["frames"]}, {300}, "all 300 rows in the first frame")
        self.assertEqual({frame["shown"] for frame in log["frames"]}, {True}, "the current page, the last row, was in view in every frame")
        # Keys: 40 steps down the tree, one row each.
        tree.get_by_role("treeitem").first.focus()
        started = time.time()
        for _ in range(40):
            page.keyboard.press("ArrowDown")
        walked = (time.time() - started) * 1000 / 40
        expect(tree.get_by_role("treeitem").nth(40)).to_be_focused()
        # Find a page: the filter's time from the typed letter to the rows drawn, measured in the page.
        filtered = page.evaluate("""() => new Promise((resolve) => {
          const input = document.querySelector('nav.wiki-tree input'); const started = performance.now();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'item 3');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          requestAnimationFrame(() => requestAnimationFrame(() => resolve({ ms: Math.round(performance.now() - started), rows: document.querySelectorAll('nav.wiki-tree [role=treeitem]').length })));
        })""")
        self.assertEqual(filtered["rows"], 12 + 48 + 48, "each item 3 with its section and guide")
        print(f"\nWIKI-TREE 300 PAGES ({os.environ.get('FLUX_UI_BROWSER', 'chromium')}): tree first drawn {log['first']} ms after the navigation started (with the list of 300 read in 3 requests), "
              f"ArrowDown {walked:.0f} ms a key (with the test driver's round trip), Find a page: {filtered['ms']} ms to filter and draw {filtered['rows']} rows")
        self.assertLess(walked, 250, "a key step through 300 rows is quick")
        self.assertLess(filtered["ms"], 1000, "Find a page filters 300 pages at once")
        self.assertLess(log["first"], 8000, "the tree is drawn with the page")
        shot(page, "tree-1440-300-pages")

if __name__ == "__main__":
    unittest.main()
