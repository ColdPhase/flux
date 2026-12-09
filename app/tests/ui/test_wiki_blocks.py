"""The Wiki editor round (C-85): the "/" insert menu (#1709), checklists, callouts and code blocks (#1712), and History and an
earlier version read by the one Markdown renderer (#1663).

"/" at the start of a line opens the menu on the computer (a listbox the page's text names) and the Insert sheet on the phone; a row
puts its one Markdown form in, as one change and one Undo. A checklist's box ticks by one character, also while another person
writes in the same item; a reader cannot tick. A Note and a Warning are drawn with their icon and word; a code block has its
language and Copy. History and an earlier version draw the same blocks from the stored Markdown, with the page's chips and anchors.
Checked at 1440x900 and 390x844 (touch), light and dark.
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
from wiki_text import LIVE, existing_text, text_of, wait_until_shared

STAMP = int(time.time() * 1000)
PERSON = {"name": "Ada Kowalska", "email": f"ada.wikiblocks+{STAMP}@example.test"}
PASSWORD = "blocks are inserted from a slash"
INTRO = "Plan for the allotment this spring.\n\n"
CHECKS = "Before Saturday:\n\n- [ ] Order seeds\n- [x] Fix the gate\n- [ ] Oil the hinge\n\nAfter the list.\n"
RICH = ("Watering\n\n> [!NOTE]\n> Water the seedlings twice a day while it is above 25 °C.\n\n"
        "> [!WARNING]\n> The shed tap is not drinking water.\n\n```sh\n./pump --bed north\n./pump --status\n```\n\n"
        "> Plant beans after the last frost.\n\n---\n\nThe end.\n")


def api_of(page: Page):
    def api(method, path, body=None, headers=None):
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, data=json.dumps(body) if body is not None else None,
                                      headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})})
        assert response.status < 300, response.text()
        return json.loads(response.text() or "{}")
    return api


def doc_is(page: Page, want: str) -> None:
    """The page's Markdown is exactly `want` (within the wait); a failure names what it is."""
    try:
        page.wait_for_function("([node, want]) => node.cmTile?.root?.view?.state.doc.toString() === want", arg=[existing_text(page).element_handle(), want], timeout=10000)
    except Exception:
        raise AssertionError(f"the page's Markdown is {text_of(existing_text(page))!r}, not {want!r}") from None


class WikiBlocks(unittest.TestCase):
    browser: Browser
    state: dict
    project_id = ""
    me = ""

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
        cls.me = cls.api("GET", "/api/v1/me")["user"]["id"]
        ws = cls.api("POST", "/api/v1/workspaces", {"name": "Studio"})
        cls.project_id = cls.api("POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Allotment", "visibility": "restricted"})["id"]
        cls.state = ctx.storage_state()
        cls.context = ctx

    @classmethod
    def tearDownClass(cls) -> None:
        cls.context.close()
        cls.browser.close()
        cls.pw.stop()

    def new_doc(self, title: str, body: str) -> str:
        return self.api("POST", f"/api/v1/projects/{self.project_id}/docs", {"title": title, "body": body}, {"idempotency-key": str(uuid.uuid4())})["id"]

    def open(self, doc_id: str, viewport=DESKTOP, theme="light", touch=False, path="") -> Page:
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
        page.goto(f"/projects/{self.project_id}/docs/{doc_id}{path}")
        if not path:
            wait_until_shared(page)
        return page

    def at_end(self, page: Page) -> None:
        existing_text(page).focus()
        page.keyboard.press("Control+End")

    def menu(self, page: Page):
        return page.get_by_role("listbox", name="Insert")

    # ---------------------------------------------------------------- the "/" menu on the computer (#1709)

    def test_01_slash_opens_the_menu_and_a_row_inserts_its_markdown_in_one_undo(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                page = self.open(self.new_doc(f"Menu {theme}", INTRO), theme=theme)
                text = existing_text(page)
                self.at_end(page)
                page.keyboard.type("/")
                menu = self.menu(page)
                expect(menu).to_be_visible()
                expect(menu.get_by_role("option")).to_have_text([
                    re.compile(r"^Heading"), re.compile(r"^Subheading"), re.compile(r"^Bulleted list"), re.compile(r"^Numbered list"),
                    re.compile(r"^Checklist"), re.compile(r"^Table"), re.compile(r"^Quote"), re.compile(r"^Note"), re.compile(r"^Warning"),
                    re.compile(r"^Code block"), re.compile(r"^Divider"), re.compile(r"^Image or file"), re.compile(r"^Task"), re.compile(r"^Link to a page")])
                # The focus stays in the page's text, which names the chosen row; the Markdown of each row is its hint.
                expect(text).to_be_focused()
                expect(text).to_have_attribute("aria-activedescendant", "wiki-insert-menu-heading")
                expect(menu.get_by_role("option", name=re.compile("^Checklist"))).to_contain_text("[ ]")
                self.assertEqual(round(menu.evaluate("el => el.closest('.wiki-insert').getBoundingClientRect().width")), 300)
                self.assertEqual(round(menu.get_by_role("option").first.bounding_box()["height"]), 34)
                shot(page, f"wiki-insert-menu-1440-{theme}")
                # Letters filter; ↓ and Enter choose; the "/" and the letters become the row's Markdown.
                page.keyboard.type("li")
                expect(menu.get_by_role("option")).to_have_text([re.compile(r"^Bulleted list"), re.compile(r"^Numbered list"), re.compile(r"^Link to a page")])
                page.keyboard.press("ArrowDown")
                expect(text).to_have_attribute("aria-activedescendant", "wiki-insert-menu-numbers")
                page.keyboard.press("Enter")
                expect(menu).to_have_count(0)
                doc_is(page, INTRO + "1. ")
                page.keyboard.type("Dig the beds")
                doc_is(page, INTRO + "1. Dig the beds")
                # One Undo gives back exactly what was typed, "/li"; the next removes it.
                page.wait_for_timeout(600)
                page.keyboard.press("Control+z")
                doc_is(page, INTRO + "1. ")
                page.keyboard.press("Control+z")
                doc_is(page, INTRO + "/li")
                expect(menu).to_have_count(0)
                page.keyboard.press("Control+Shift+Z")  # Redo
                doc_is(page, INTRO + "1. ")

    def test_02_esc_and_no_match_leave_the_text_and_a_slash_in_a_word_is_a_slash(self) -> None:
        page = self.open(self.new_doc("Esc", INTRO))
        self.at_end(page)
        page.keyboard.type("/che")
        expect(self.menu(page).get_by_role("option")).to_have_text([re.compile(r"^Checklist")])
        page.keyboard.press("Escape")
        expect(self.menu(page)).to_have_count(0)
        doc_is(page, INTRO + "/che")
        page.keyboard.press("Control+End")
        page.keyboard.type(" and/or /zzz")
        expect(self.menu(page)).to_have_count(0)
        doc_is(page, INTRO + "/che and/or /zzz")
        # Inside inline code a "/" is a slash: "`cd /`".
        page.keyboard.type(" `cd x`")
        page.keyboard.press("ArrowLeft")
        page.keyboard.press("ArrowLeft")
        page.keyboard.type("/")
        expect(self.menu(page)).to_have_count(0)
        doc_is(page, INTRO + "/che and/or /zzz `cd /x`")

    def test_03_each_block_row_and_the_table_writes_in_its_first_cell(self) -> None:
        page = self.open(self.new_doc("Blocks", INTRO))
        text = existing_text(page)
        for letters, markdown, words in (("head", "## ", "Beds"), ("che", "- [ ] ", "Buy twine"), ("note", "> [!NOTE]\n> ", "Rain on Friday"),
                                          ("warn", "> [!WARNING]\n> ", "Sharp edges"), ("code", "```text\n", "make"), ("quote", "> ", "Slow is smooth"),
                                          ("div", "---\n", "Next part")):
            # A new line under the last block: Enter twice also ends a list or a quote (its empty item's marker goes).
            self.at_end(page)
            page.keyboard.press("Enter")
            page.keyboard.press("Enter")
            page.keyboard.type("/" + letters)
            page.keyboard.press("Enter")
            page.keyboard.type(words)
            want = markdown + words + ("\n```" if letters == "code" else "")
            try:
                page.wait_for_function("([node, want]) => node.cmTile?.root?.view?.state.doc.toString().endsWith('\\n' + want)", arg=[text.element_handle(), want], timeout=10000)
            except Exception:
                raise AssertionError(f"{letters}: the page's Markdown is {text_of(text)!r}") from None
        # The table: three columns and two empty rows, the caret in the first empty cell.
        self.at_end(page)
        page.keyboard.press("Enter")
        page.keyboard.type("/tab")
        page.keyboard.press("Enter")
        expect(page.locator(".cm-md-cell--writing")).to_have_count(1)
        page.keyboard.type("Mira")
        page.wait_for_function("([node]) => node.cmTile?.root?.view?.state.doc.toString().includes('| Column 1 | Column 2 | Column 3 |\\n| --- | --- | --- |\\n| Mira |  |  |\\n|  |  |  |')",
                               arg=[text.element_handle()])
        expect(page.get_by_role("region", name="Table").locator("thead th")).to_have_text(["Column 1", "Column 2", "Column 3"])
        # The blocks are drawn: a heading, a checklist box, a Note and a Warning, a code block, a quote and the table.
        expect(page.locator(".cm-md-callout-head")).to_have_text(["Note", "Warning"])
        expect(page.get_by_role("checkbox", name="Buy twine")).to_have_attribute("aria-checked", "false")
        expect(page.locator(".cm-md-codebar").get_by_role("button", name="Copy")).to_have_count(1)

    def test_04_task_row_finds_a_task_or_creates_one_owned_by_the_person(self) -> None:
        existing = self.api("POST", f"/api/v1/projects/{self.project_id}/work", {"title": "Order compost"}, {"idempotency-key": str(uuid.uuid4())})
        page = self.open(self.new_doc("Tasks", INTRO + "Fence repair "))
        text = existing_text(page)
        self.at_end(page)
        page.keyboard.type("/task")
        page.keyboard.press("Enter")
        picker = page.get_by_role("dialog", name="Insert a task")
        expect(picker).to_be_visible()
        page.keyboard.type("compost")
        expect(picker.get_by_role("option", name=re.compile("Order compost"))).to_be_visible()
        page.keyboard.press("Enter")
        doc_is(page, INTRO + f"Fence repair [#{existing['number']} Order compost](flux:work/{existing['id']})")
        # With nothing typed, the line's words name the new task; it is made as Create makes it: the person owns it.
        page.keyboard.press("Enter")
        chip = text.locator("a.doc-ref").filter(has_text="Order compost")
        expect(chip).to_have_count(1)  # the chip, once the caret left its line
        self.assertEqual(chip.inner_text().count(f"#{existing['number']}"), 1, "the chip says the task's number once")
        page.keyboard.type("Paint the shed /task")
        page.keyboard.press("Enter")
        expect(picker.get_by_role("option", name="Create task “Paint the shed”")).to_be_visible()
        picker.get_by_role("option", name="Create task “Paint the shed”").click()
        expect(picker).to_have_count(0)
        page.wait_for_function("([node]) => /Paint the shed \\[#\\d+ Paint the shed\\]\\(flux:work\\/[0-9a-f-]{36}\\)$/.test(node.cmTile?.root?.view?.state.doc.toString())",
                               arg=[text.element_handle()])
        made_id = re.search(r"Paint the shed\]\(flux:work/([0-9a-f-]{36})\)", text_of(text)).group(1)
        task = self.api("GET", f"/api/v1/work/{made_id}")
        self.assertEqual(task["title"], "Paint the shed")
        self.assertEqual([owner["id"] for owner in task.get("owners", [])], [self.me], "the person who made it is its one owner")

    def test_05_link_row_opens_the_link_picker(self) -> None:
        target = self.new_doc("Seed list", "Beans, peas.\n")
        page = self.open(self.new_doc("Links", INTRO))
        text = existing_text(page)
        self.at_end(page)
        page.keyboard.type("/link")
        page.keyboard.press("Enter")
        search = page.get_by_role("combobox", name="Find a Wiki page, decision, task or message")
        expect(search).to_be_focused()
        page.keyboard.type("Seed list")
        page.get_by_role("option", name=re.compile("Seed list")).first.click()
        doc_is(page, INTRO + f"[Seed list](flux:doc/{target})")
        page.keyboard.press("Enter")
        expect(text.locator("a.doc-ref")).to_have_count(1)
        # A web address typed in the picker (the format bar's Link, #1710) replaces the typed "/link" too, and leaves nothing of it in the page.
        page.keyboard.type("/link")
        page.keyboard.press("Enter")
        expect(search).to_be_focused()
        page.keyboard.type("https://example.org/a")
        page.keyboard.press("Enter")
        page.wait_for_function("([node, want]) => node.cmTile?.root?.view?.state.doc.toString().includes(want)",
                               arg=[text.element_handle(), "[https://example.org/a](https://example.org/a)"], timeout=10000)
        self.assertNotIn("/link", text_of(text))

    # ---------------------------------------------------------------- the phone's Insert sheet (#1709)

    def test_06_on_the_phone_slash_opens_the_insert_sheet_and_back_closes_it(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                page = self.open(self.new_doc(f"Phone {theme}", INTRO), viewport=PHONE, theme=theme, touch=True)
                self.at_end(page)
                page.keyboard.type("/")
                sheet = page.get_by_role("dialog", name="Insert")
                expect(sheet).to_be_visible()
                rows = sheet.locator(".wiki-insert-sheet__row")
                expect(rows).to_have_count(14)
                self.assertEqual(round(rows.first.bounding_box()["height"]), 52)
                tops = rows.evaluate_all("rows => rows.slice(0, 2).map((row) => Math.round(row.getBoundingClientRect().top))")
                self.assertEqual(tops[0], tops[1], "two columns")
                expect(sheet).not_to_contain_text("[ ]")  # no Markdown on the phone
                expect(sheet).to_contain_text("The same list on the computer: type / on a new line.")
                self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"])
                shot(page, f"wiki-insert-sheet-390-{theme}")
                sheet.get_by_role("button", name="Checklist").tap()
                expect(sheet).to_have_count(0)
                doc_is(page, INTRO + "- [ ] ")
                expect(existing_text(page)).to_be_focused()
                page.keyboard.type("Water")
                doc_is(page, INTRO + "- [ ] Water")
        # Back closes the sheet and keeps the typed "/".
        page.keyboard.press("Enter")
        page.keyboard.press("Enter")
        page.keyboard.type("/")
        expect(page.get_by_role("dialog", name="Insert")).to_be_visible()
        page.go_back()
        expect(page.get_by_role("dialog", name="Insert")).to_have_count(0)
        self.assertTrue(text_of(existing_text(page)).endswith("/"))
        self.assertIn("/docs/", page.url, "Back closed the sheet, not the page")

    # ---------------------------------------------------------------- checklists (#1712)

    def test_07_a_checklist_box_ticks_one_character_and_undo_unticks(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                page = self.open(self.new_doc(f"Checks {theme}", CHECKS), theme=theme)
                order = page.get_by_role("checkbox", name="Order seeds")
                expect(order).to_have_attribute("aria-checked", "false")
                expect(page.get_by_role("checkbox", name="Fix the gate")).to_have_attribute("aria-checked", "true")
                done = page.locator(".cm-md-task--done")
                expect(done).to_have_count(1)
                self.assertEqual(done.evaluate("el => getComputedStyle(el).textDecorationLine"), "none", "done words are never struck through")
                self.assertEqual(*done.evaluate("""el => { const probe = document.createElement('span'); probe.style.color = 'var(--t3)'; el.append(probe);
                    const t3 = getComputedStyle(probe).color; probe.remove(); return [getComputedStyle(el).color, t3]; }"""), "done words are --t3")
                self.assertNotIn("[ ]", existing_text(page).inner_text())
                shot(page, f"wiki-checklist-1440-{theme}")
                existing_text(page).focus()
                order.click()
                doc_is(page, CHECKS.replace("- [ ] Order seeds", "- [x] Order seeds"))
                expect(page.get_by_role("checkbox", name="Order seeds")).to_have_attribute("aria-checked", "true")
                page.keyboard.press("Control+z")
                doc_is(page, CHECKS)
                # The keyboard ticks the focused box with Space.
                page.get_by_role("checkbox", name="Oil the hinge").focus()
                page.keyboard.press("Space")
                doc_is(page, CHECKS.replace("- [ ] Oil the hinge", "- [x] Oil the hinge"))
        # Enter at the end of an item goes on with an open box; Enter on an empty item ends the list.
        existing_text(page).focus()
        line = page.locator(".cm-line", has_text="Fix the gate")
        line.click(position={"x": line.bounding_box()["width"] - 4, "y": 8})
        page.keyboard.press("End")
        page.keyboard.press("Enter")
        page.keyboard.type("Paint it")
        page.wait_for_function("([node]) => node.cmTile?.root?.view?.state.doc.toString().includes('- [x] Fix the gate\\n- [ ] Paint it\\n')",
                               arg=[existing_text(page).element_handle()])

    def test_08_on_the_phone_a_tap_ticks_the_box_and_the_target_is_44(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                page = self.open(self.new_doc(f"Phone checks {theme}", CHECKS), viewport=PHONE, theme=theme, touch=True)
                box = page.get_by_role("checkbox", name="Order seeds")
                self.assertEqual(round(box.bounding_box()["width"]), 20)
                target = page.locator(".cm-md-check-slot").first.evaluate("el => { const s = getComputedStyle(el, '::before'); return [s.width, s.height]; }")
                self.assertEqual(target, ["44px", "44px"])
                shot(page, f"wiki-checklist-390-{theme}")
                box.tap()
                doc_is(page, CHECKS.replace("- [ ] Order seeds", "- [x] Order seeds"))

    @unittest.skipUnless(LIVE, "two people writing at once needs live editing")
    def test_09_two_people_tick_and_insert_at_once_and_keep_both(self) -> None:
        doc_id = self.new_doc("Together", CHECKS)
        ada, ben = self.open(doc_id), self.open(doc_id)
        # Ben writes in the words of the item Ada ticks: both changes stay.
        line = ben.locator(".cm-line", has_text="Order seeds")
        existing_text(ben).focus()
        line.click(position={"x": line.bounding_box()["width"] - 4, "y": 8})
        ben.keyboard.press("End")
        ben.keyboard.type(" and twine")
        existing_text(ada).focus()
        ada.get_by_role("checkbox", name=re.compile("^Order seeds")).click()
        both = CHECKS.replace("- [ ] Order seeds", "- [x] Order seeds and twine")
        for page in (ada, ben):
            doc_is(page, both)
        # Ada inserts a table from "/" while Ben types at the top: both stay, the table exact.
        self.at_end(ada)
        ada.keyboard.press("Enter")
        ada.keyboard.type("/tab")
        existing_text(ben).focus()
        ben.keyboard.press("Control+Home")
        ben.keyboard.type("Today. ")
        ada.keyboard.press("Enter")
        table = "| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |"
        want = "Today. " + both + "\n" + table
        for page in (ada, ben):
            doc_is(page, want)
        # Ada's Undo takes back her table only; Ben's words and the tick stay.
        existing_text(ada).focus()
        ada.keyboard.press("Escape")
        ada.wait_for_timeout(600)
        ada.keyboard.press("Control+z")
        for page in (ada, ben):
            page.wait_for_function("([node]) => { const t = node.cmTile?.root?.view?.state.doc.toString(); return t.startsWith('Today. ') && !t.includes('Column 1') && t.includes('[x] Order seeds and twine'); }",
                                   arg=[existing_text(page).element_handle()])

    # ---------------------------------------------------------------- callouts and code (#1712)

    def test_10_note_warning_and_code_are_drawn_and_copy_takes_the_code(self) -> None:
        for viewport, label, touch in ((DESKTOP, "1440", False), (PHONE, "390", True)):
            for theme in ("light", "dark"):
                with self.subTest(viewport=label, theme=theme):
                    page = self.open(self.new_doc(f"Rich {label} {theme}", RICH), viewport=viewport, theme=theme, touch=touch)
                    heads = page.locator(".cm-md-callout-head")
                    expect(heads).to_have_text(["Note", "Warning"])
                    self.assertNotIn("[!NOTE]", existing_text(page).inner_text())
                    note = page.locator(".cm-md-callout--note").first
                    warning = page.locator(".cm-md-callout--warning").first
                    fills = [note.evaluate("el => getComputedStyle(el).backgroundColor"), warning.evaluate("el => getComputedStyle(el).backgroundColor")]
                    self.assertNotEqual(fills[0], fills[1], "Note and Warning are told apart by their surface")
                    for fill in fills:
                        r, g, b = (int(part) for part in re.findall(r"\d+", fill)[:3])
                        self.assertLessEqual(max(r, g, b) - min(r, g, b), 8, f"no colour: {fill}")
                    bar = page.locator(".cm-md-codebar")
                    expect(bar).to_contain_text("sh")
                    self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), viewport["width"])
                    shot(page, f"wiki-callouts-code-{label}-{theme}")
                    if not touch and os.environ.get("FLUX_UI_BROWSER", "chromium") == "chromium":
                        page.context.grant_permissions(["clipboard-read", "clipboard-write"], origin=ORIGIN)
                        bar.get_by_role("button", name="Copy").click()
                        expect(bar.get_by_role("button", name="Copied")).to_be_visible()
                        self.assertEqual(page.evaluate("navigator.clipboard.readText()"), "./pump --bed north\n./pump --status")
                    # The caret on a callout's head shows its Markdown, to be written.
                    existing_text(page).focus()
                    page.keyboard.press("Control+Home")
                    page.keyboard.press("ArrowDown")
                    page.keyboard.press("ArrowDown")
                    expect(heads).to_have_text(["Warning"])

    # ---------------------------------------------------------------- History and an earlier version (#1663)

    def test_11_history_and_an_earlier_version_draw_the_blocks_with_chips_and_anchors(self) -> None:
        task = self.api("POST", f"/api/v1/projects/{self.project_id}/work", {"title": "Fix the gate latch"}, {"idempotency-key": str(uuid.uuid4())})
        first = (f"## Before Saturday\n\n- [ ] Order seeds\n- [ ] [#{task['number']} Fix the gate latch](flux:work/{task['id']})\n\n"
                 "Water the beds daily.\n\n```sh\n./pump --bed north\n```\n")
        second = (f"## Before Saturday\n\n- [x] Order seeds\n- [ ] [#{task['number']} Fix the gate latch](flux:work/{task['id']})\n\n"
                  "Water the beds weekly.\n\n> [!WARNING]\n> The shed tap is not drinking water.\n\n```sh\n./pump --bed south\n```\n")
        doc_id = self.new_doc("Saturday", first)
        self.api("PATCH", f"/api/v1/docs/{doc_id}", {"body": second}, {"if-match": '"1"', "idempotency-key": str(uuid.uuid4())})
        for viewport, label, touch in ((DESKTOP, "1440", False), (PHONE, "390", True)):
            for theme in ("light", "dark"):
                with self.subTest(viewport=label, theme=theme):
                    page = self.open(doc_id, viewport=viewport, theme=theme, touch=touch)
                    page.get_by_role("button", name="Page actions").click()
                    page.get_by_role("menu", name="Page actions").get_by_role("menuitem", name="History").click()
                    diff = page.get_by_label("Changes in the text")
                    # A ticked item is the item removed and the item added, each with its box.
                    expect(diff.locator("li.doc-check.wiki-chg--removed")).to_have_count(1)
                    expect(diff.locator("li.doc-check.wiki-chg--added .doc-check__box[aria-checked='true']")).to_have_count(1)
                    expect(diff.locator("p del")).to_have_text(["daily"])
                    expect(diff.locator("p ins")).to_have_text(["weekly"])
                    expect(diff.locator(".doc-callout--warning.wiki-chg--added")).to_contain_text("The shed tap is not drinking water.")
                    expect(diff.locator(".msg-codeblock ins")).to_have_text(["south"])
                    # The page's chips, never a raw flux: link; the heading keeps its anchor.
                    chip = diff.locator(f"a.doc-ref[data-ref-id='{task['id']}']").first
                    expect(chip).to_contain_text("Fix the gate latch")
                    self.assertEqual(chip.inner_text().count(f"#{task['number']}"), 1, "the chip says the task's number once")
                    expect(diff.locator("h2#section-1")).to_have_text("Before Saturday")
                    self.assertNotIn("flux:work", diff.inner_text())
                    self.assertNotIn("[ ]", diff.inner_text())
                    self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), viewport["width"])
                    shot(page, f"wiki-history-blocks-{label}-{theme}")
        # The earlier version reads as the page read then: its boxes are read only, its code has Copy.
        page = self.open(doc_id, path="/versions/1")
        prose = page.locator(".doc-prose").first
        expect(prose.get_by_role("checkbox")).to_have_count(2)
        expect(prose.get_by_role("checkbox", name="Order seeds")).to_have_attribute("aria-disabled", "true")
        expect(prose.locator(".msg-codeblock").get_by_role("button", name="Copy")).to_have_count(1)
        expect(prose.locator("h2#section-1")).to_have_text("Before Saturday")
        expect(prose.locator(f"a.doc-ref[data-ref-id='{task['id']}']")).to_have_count(1)
        prose.get_by_role("checkbox", name="Order seeds").click(force=True)
        expect(prose.get_by_role("checkbox", name="Order seeds")).to_have_attribute("aria-checked", "false")
        shot(page, "wiki-version-blocks-1440-light")


if __name__ == "__main__":
    unittest.main()
