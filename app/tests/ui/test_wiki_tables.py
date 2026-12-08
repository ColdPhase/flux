"""A Wiki table is written cell by cell where it is read (C-78, #1666, #1646), and a list in a quote is a list (#1664).

On the live page a table stays the reader's card with its cells formatted (bold in a cell is bold, never `**`). A click writes
in that cell; Tab, Enter, the arrows and Esc move between cells and out; the table's ⋯ adds a row or a column and shows the
Markdown. The page's Markdown changes only by the characters typed, on that row's line, so two people writing in one table keep
both their words and Undo takes back one's own. Checked at 1440x900 and 390x844 (touch), light and dark.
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
from wiki_text import LIVE, existing_text, saved_version, text_of, wait_until_shared

STAMP = int(time.time() * 1000)
PERSON = {"name": "Ada Kowalska", "email": f"ada.wikitables+{STAMP}@example.test"}
PASSWORD = "tables are written in their cells"
TABLE = ("| Bed | Crop | Note |\n| --- | :-: | --: |\n| **1. North bed** | **Early tomatoes** | Needs `drip` |\n"
         "| 2. South bed | [Herbs](https://example.org/herbs) | Watered ~~twice~~ |\n")
BODY = f"Where the beds are planted this spring.\n\n{TABLE}\nThe list is reviewed on Mondays.\n"
QUOTE = "Before the call:\n\n> **Note:**\n>\n> * **Email:** answered within a day\n> * **Phone:** only on weekdays\n> 1. ask for the budget\n\nAfter the quote.\n"


def api_of(page: Page):
    def api(method, path, body=None, headers=None):
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, data=json.dumps(body) if body is not None else None,
                                      headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})})
        assert response.status < 300, response.text()
        return json.loads(response.text() or "{}")
    return api


class WikiTables(unittest.TestCase):
    browser: Browser
    state: dict
    project_id = ""

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, os.environ.get("FLUX_UI_BROWSER", "chromium")).launch()
        expect.set_options(timeout=8000)
        ctx = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
        page = ctx.new_page()
        page.goto("/sign-up")
        page.get_by_label("Name").fill(PERSON["name"])
        page.get_by_label("Email").fill(PERSON["email"])
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Create account").click()
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        cls.api = staticmethod(api_of(page))
        ws = cls.api("POST", "/api/v1/workspaces", {"name": "Studio"})
        cls.project_id = cls.api("POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Garden plan", "visibility": "restricted"})["id"]
        cls.state = ctx.storage_state()
        cls.context = ctx

    @classmethod
    def tearDownClass(cls) -> None:
        cls.context.close()
        cls.browser.close()
        cls.pw.stop()

    def new_doc(self, title: str, body: str = BODY) -> str:
        return self.api("POST", f"/api/v1/projects/{self.project_id}/docs", {"title": title, "body": body}, {"idempotency-key": str(uuid.uuid4())})["id"]

    def open(self, doc_id: str, viewport=DESKTOP, theme="light", touch=False) -> Page:
        options = dict(base_url=ORIGIN, viewport=viewport, storage_state=self.state, color_scheme=theme, locale="en-GB")
        if touch:
            options.update(is_mobile=True, has_touch=True, device_scale_factor=2)
        context = self.browser.new_context(**options, service_workers="block")
        self.addCleanup(context.close)
        context.add_init_script(f"localStorage.setItem('flux.theme', '{theme}')")
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        page.goto(f"/projects/{self.project_id}/docs/{doc_id}")
        wait_until_shared(page)
        expect(page.get_by_role("region", name="Table")).to_have_count(1)
        return page

    def cell(self, page: Page, row: int, column: int):
        """A drawn cell: row 0 is the heading row."""
        table = page.get_by_role("region", name="Table").locator("table")
        return table.locator("thead th").nth(column) if row == 0 else table.locator("tbody tr").nth(row - 1).locator("td").nth(column)

    def writing(self, page: Page):
        return page.locator(".cm-md-cell--writing")

    def test_01_a_table_reads_formatted_and_a_click_writes_in_that_cell_only(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                doc_id = self.new_doc(f"Beds {theme}")
                page = self.open(doc_id, theme=theme)
                text = existing_text(page)
                table = page.get_by_role("region", name="Table")
                # Bold, code, a link and strikethrough in the cells are drawn, never their marks (#1646).
                expect(table.locator("td strong")).to_have_text(["1. North bed", "Early tomatoes"])
                expect(table.locator("td code")).to_have_text("drip")
                expect(table.locator("td .cm-md-link")).to_have_text("Herbs")  # drawn as the page draws a link while it is written
                expect(table.locator("td s")).to_have_text("twice")
                self.assertNotIn("**", table.inner_text())
                shot(page, f"wiki-table-read-1440-{theme}")
                # A click writes in that cell: the table stays the card, the cell shows its marks and nothing else changes.
                target = self.cell(page, 1, 1)
                box = target.bounding_box()
                page.mouse.click(box["x"] + box["width"] - 12, box["y"] + box["height"] / 2)
                expect(self.writing(page)).to_have_count(1)
                expect(page.get_by_role("region", name="Table")).to_have_count(1)
                expect(page.locator(".cm-md-table-source")).to_have_count(0)
                expect(self.writing(page)).to_contain_text("**Early tomatoes**")
                self.assertTrue(page.evaluate("!!document.activeElement.closest('.cm-md-cell--writing')"), "the caret is in the cell")
                shot(page, f"wiki-table-writing-1440-{theme}")
                page.keyboard.press("Control+End")  # the end of the cell, not of a wrapped line
                page.keyboard.type(" and herbs")
                # Tab goes to the next cell, Enter to the cell below; a typed pipe stays in its cell.
                page.keyboard.press("Tab")
                page.keyboard.press("Control+Home")
                page.keyboard.type("Often ")
                page.keyboard.press("Enter")
                page.keyboard.press("Control+End")  # the end of the cell, not of a wrapped line
                page.keyboard.type(" a|b")
                expected = BODY.replace("| **Early tomatoes** | Needs", "| **Early tomatoes** and herbs | Often Needs").replace(
                    "Watered ~~twice~~ |", "Watered ~~twice~~ a\\|b |")
                page.wait_for_function("([node, want]) => node.cmTile?.root?.view?.state.doc.toString() === want", arg=[text.element_handle(), expected])
                # Esc leaves the table to the line under it; the formatted card is back.
                page.keyboard.press("Escape")
                expect(self.writing(page)).to_have_count(0)
                expect(text).to_be_focused()
                expect(self.cell(page, 1, 1)).to_have_text("Early tomatoes and herbs")
                expect(self.cell(page, 1, 1).locator("strong")).to_have_text("Early tomatoes")
                saved = saved_version(page, doc_id, "Often Needs")
                self.assertEqual(saved["body"], expected, "the Markdown changed only by what was typed, on those rows' lines")

    def test_02_keys_move_between_cells_and_never_join_a_line_to_a_row(self) -> None:
        doc_id = self.new_doc("Keys")
        page = self.open(doc_id)
        text = existing_text(page)
        before = text_of(text)
        # ArrowDown from the line above goes into the heading's first cell; ArrowUp from it leaves the table again.
        text.focus()
        page.keyboard.press("Control+Home")
        page.keyboard.press("ArrowDown")
        page.keyboard.press("ArrowDown")
        expect(self.writing(page)).to_have_count(1)
        expect(self.writing(page)).to_have_text("Bed")
        page.keyboard.press("ArrowUp")
        expect(self.writing(page)).to_have_count(0)
        # Backspace at the start of the line under the table goes into its last cell, and joins nothing.
        page.evaluate("""(node) => { const view = node.cmTile.root.view; const at = view.state.doc.toString().indexOf('\\nThe list is reviewed'); view.focus();
          view.dispatch({ selection: { anchor: at } }); }""", text.element_handle())
        page.keyboard.press("Backspace")
        expect(self.writing(page)).to_have_count(1)
        self.assertEqual(text_of(text), before, "nothing was deleted from the page")
        # The keyboard's larger steps stay in the cell: Select all takes the cell's words, not the page; a word step past its edge is the
        # next cell; deleting at its edge deletes nothing (the browser's own Ctrl+A had taken the whole page).
        page.keyboard.press("Control+a")
        page.keyboard.type("Watered daily")
        page.keyboard.press("Control+Home")
        page.keyboard.press("Backspace")
        page.keyboard.press("Control+ArrowLeft")
        page.keyboard.press("Control+ArrowLeft")
        page.keyboard.press("Control+End")
        page.keyboard.press("Delete")
        page.keyboard.type(" for sure")
        self.assertEqual(text_of(text), before.replace("| Watered ~~twice~~ |", "| Watered daily |").replace("[Herbs](https://example.org/herbs) |", "[Herbs](https://example.org/herbs) for sure |"))
        page.keyboard.press("Control+ArrowRight")
        # Tab in the last cell adds a row and writes in its first cell.
        page.keyboard.press("Tab")
        page.keyboard.type("3. East bed")
        page.keyboard.press("Escape")
        self.assertIn("| Watered daily |\n| 3. East bed |  |  |\n", text_of(text))
        expect(page.get_by_role("region", name="Table").locator("tbody tr")).to_have_count(3)

    def test_03_the_tables_menu_adds_a_row_and_a_column_and_shows_its_markdown(self) -> None:
        doc_id = self.new_doc("Menu")
        page = self.open(doc_id)
        text = existing_text(page)
        table = page.get_by_role("region", name="Table")
        table.hover()
        more = page.get_by_role("button", name="Table actions")
        expect(more).to_be_visible()
        more.click()
        menu = page.get_by_role("menu", name="Table actions")
        expect(menu.get_by_role("menuitem")).to_have_text(["Add row", "Add column", "Edit as Markdown"])
        menu.get_by_role("menuitem", name="Add row").click()
        expect(table.locator("tbody tr")).to_have_count(3)
        expect(self.writing(page)).to_have_count(1)
        page.keyboard.type("Seedlings")
        page.get_by_role("region", name="Table").hover()
        page.get_by_role("button", name="Table actions").click()
        page.get_by_role("menu", name="Table actions").get_by_role("menuitem", name="Add column").click()
        expect(page.get_by_role("region", name="Table").locator("thead th")).to_have_count(4)
        page.keyboard.type("Owner")
        source = text_of(text)
        self.assertIn("| Bed | Crop | Note | Owner |\n| --- | :-: | --: | --- |", source)
        self.assertIn("| Seedlings |  |  |  |", source)
        # Edit as Markdown: the table's own text in mono, until the caret leaves it.
        page.get_by_role("region", name="Table").hover()
        page.get_by_role("button", name="Table actions").click()
        page.get_by_role("menu", name="Table actions").get_by_role("menuitem", name="Edit as Markdown").click()
        expect(page.get_by_role("region", name="Table")).to_have_count(0)
        expect(page.locator(".cm-md-table-source")).to_have_count(5)
        self.assertEqual(page.locator(".cm-md-table-source").first.evaluate("e => getComputedStyle(e).fontFamily").split(",")[0].strip('"'), "Geist Mono")
        shot(page, "wiki-table-markdown-1440-light")
        for _ in range(6):
            page.keyboard.press("ArrowDown")
        expect(page.get_by_role("region", name="Table")).to_have_count(1)
        expect(page.locator(".cm-md-table-source")).to_have_count(0)

    def test_04_drag_across_cells_selects_their_words_and_writes_nothing(self) -> None:
        doc_id = self.new_doc("Selecting")
        page = self.open(doc_id)
        first, second = self.cell(page, 1, 0).bounding_box(), self.cell(page, 1, 1).bounding_box()
        page.mouse.move(first["x"] + 4, first["y"] + first["height"] / 2)
        page.mouse.down()
        page.mouse.move(second["x"] + second["width"] - 4, second["y"] + second["height"] / 2, steps=8)
        page.mouse.up()
        page.wait_for_timeout(200)
        self.assertIn("Early tomatoes", page.evaluate("String(getSelection())"))
        expect(self.writing(page)).to_have_count(0)

    @unittest.skipUnless(LIVE, "two people writing at once needs live editing")
    def test_05_two_people_write_in_one_table_and_undo_takes_back_ones_own(self) -> None:
        doc_id = self.new_doc("Together")
        ada, other = self.open(doc_id), self.open(doc_id)
        for page, (row, column), words in ((ada, (1, 0), " now"), (other, (2, 2), " twice")):
            box = self.cell(page, row, column).bounding_box()
            page.mouse.click(box["x"] + box["width"] - 6, box["y"] + box["height"] / 2)
            expect(self.writing(page)).to_have_count(1)
            page.keyboard.press("Control+End")  # the end of the cell, not of a wrapped line
            page.keyboard.type(words)
        both = BODY.replace("**1. North bed** |", "**1. North bed** now |").replace("Watered ~~twice~~ |", "Watered ~~twice~~ twice |")
        for page in (ada, other):
            page.wait_for_function("([node, want]) => node.cmTile?.root?.view?.state.doc.toString() === want", arg=[existing_text(page).element_handle(), both])
        expect(self.cell(other, 1, 0)).to_contain_text("now")
        # Undo in Ada's cell takes back her words only.
        ada.wait_for_timeout(600)
        ada.keyboard.press("Control+z")
        mine_gone = BODY.replace("Watered ~~twice~~ |", "Watered ~~twice~~ twice |")
        for page in (ada, other):
            page.wait_for_function("([node, want]) => node.cmTile?.root?.view?.state.doc.toString() === want", arg=[existing_text(page).element_handle(), mine_gone])

    def test_06_on_the_phone_a_tap_writes_in_the_cell(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                doc_id = self.new_doc(f"Phone {theme}")
                page = self.open(doc_id, viewport=PHONE, theme=theme, touch=True)
                self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"])
                expect(page.get_by_role("button", name="Table actions")).to_be_visible()  # always shown on a touch screen
                self.cell(page, 2, 0).tap()
                expect(self.writing(page)).to_have_count(1)
                page.keyboard.press("Control+End")  # the end of the cell, not of a wrapped line
                page.keyboard.type(" soon")
                page.wait_for_function("([node]) => node.cmTile?.root?.view?.state.doc.toString().includes('| 2. South bed soon |')",
                                       arg=[existing_text(page).element_handle()])
                shot(page, f"wiki-table-writing-phone-390-{theme}")

    def test_07_a_list_in_a_quote_is_a_list_inside_the_quote(self) -> None:
        for viewport, label in ((DESKTOP, "1440"), (PHONE, "390")):
            for theme in ("light", "dark"):
                with self.subTest(viewport=label, theme=theme):
                    doc_id = self.new_doc(f"Quote {label} {theme}", QUOTE)
                    options = dict(base_url=ORIGIN, viewport=viewport, storage_state=self.state, color_scheme=theme, locale="en-GB")
                    context = self.browser.new_context(**options, service_workers="block")
                    self.addCleanup(context.close)
                    context.add_init_script(f"localStorage.setItem('flux.theme', '{theme}')")
                    page = context.new_page()
                    page.goto(f"/projects/{self.project_id}/docs/{doc_id}")
                    wait_until_shared(page)
                    items = page.locator(".cm-line.cm-md-quote.cm-md-li")
                    expect(items).to_have_count(3)
                    expect(items.locator(".cm-md-bullet")).to_have_text(["•", "•", "1."])
                    for index in range(3):
                        line = items.nth(index)
                        self.assertFalse(re.match(r"^\s*[*\-]", line.inner_text()), f"no raw marker: {line.inner_text()!r}")
                        quote_left = line.bounding_box()["x"]
                        bullet_left = line.locator(".cm-md-bullet").bounding_box()["x"]
                        self.assertGreaterEqual(bullet_left, quote_left + 12, "the bullet hangs inside the quote's bar")
                    shot(page, f"wiki-quote-list-{label}-{theme}")

    def test_08_on_the_phone_a_wide_table_scrolls_and_keeps_its_words_whole(self) -> None:
        """Four columns of long words on a 390 px phone: no word is split to fit a column, in a drawn cell or while one is written."""
        wide = ("Plan\n\n| Step | What we do | Who | By when |\n| --- | --- | --- | --- |\n"
                "| 1 | Demonstration of the greenhouse irrigation controllers | Mira | Thursday |\n"
                "| 2 | Measurements across three allotments from our shortlist | Tomasz | next week |\n"
                "| 3 | Registration for the horticultural fair | Mira | end of January |\n\nAfter\n")
        split = """(root) => { const out = []; const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let node;
          while ((node = walker.nextNode())) { let at = 0; for (const word of node.textContent.split(' ')) {
            if (word.length > 1) { const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + word.length);
              if (range.getClientRects().length > 1) out.push(word); }
            at += word.length + 1; } }
          return out; }"""
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                page = self.open(self.new_doc(f"Wide {theme}", wide), viewport=PHONE, theme=theme, touch=True)
                table = page.get_by_role("region", name="Table")
                expect(table.locator("td").nth(1)).to_have_text("Demonstration of the greenhouse irrigation controllers")
                self.assertEqual(table.evaluate(split), [], "every word of a drawn cell is on one line")
                self.assertGreater(table.evaluate("(card) => card.scrollWidth - card.clientWidth"), 0, "the card scrolls sideways")
                self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"], "the page does not")
                shot(page, f"wiki-table-wide-phone-390-{theme}")
                self.cell(page, 2, 1).tap()
                expect(self.writing(page)).to_have_count(1)
                self.assertEqual(self.writing(page).evaluate(split), [], "every word of the cell being written is on one line")

    def test_09_words_typed_under_a_table_are_a_paragraph_never_a_row(self) -> None:
        """Review of #1715: ArrowDown out of the last row, or a click under the card, then typing: in GFM a line right under a table is
        one more row, so the first letter became a row and the rest went into the heading's first cell. A blank line stays between."""
        doc_id = self.new_doc("Under")
        page = self.open(doc_id)
        text = existing_text(page)
        box = self.cell(page, 2, 1).bounding_box()
        page.mouse.click(box["x"] + box["width"] - 6, box["y"] + box["height"] / 2)
        expect(self.writing(page)).to_have_count(1)
        page.keyboard.press("Control+End")
        page.keyboard.press("ArrowDown")
        expect(self.writing(page)).to_have_count(0)
        page.keyboard.type("Next steps")
        under = BODY.replace("Watered ~~twice~~ |\n\n", "Watered ~~twice~~ |\n\nNext steps\n")
        page.wait_for_function("([node, want]) => node.cmTile?.root?.view?.state.doc.toString() === want", arg=[text.element_handle(), under])
        expect(self.writing(page)).to_have_count(0)
        expect(page.get_by_role("region", name="Table").locator("tbody tr")).to_have_count(2)
        expect(self.cell(page, 0, 0)).to_have_text("Bed")
        # A click on the blank line under the card, then typing, keeps it apart the same way.
        card = page.get_by_role("region", name="Table").bounding_box()
        page.mouse.click(card["x"] + 40, card["y"] + card["height"] + 10)
        expect(self.writing(page)).to_have_count(0)
        page.keyboard.type("Owner: Ada")
        self.assertNotIn("Owner: Ada", text_of(text).split("\n\n")[1], "nothing typed reached the table's text")
        expect(page.get_by_role("region", name="Table").locator("tbody tr")).to_have_count(2)
        expect(self.cell(page, 0, 0)).to_have_text("Bed")


if __name__ == "__main__":
    unittest.main()
