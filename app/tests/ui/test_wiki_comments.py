"""The Wiki's format bar and comments on a passage (#1710, #1648, C-85; founder direction, Hubert, 2026-12-08).

Selected words in a page show the format bar over them (on mouse-up, never during the drag); its buttons write one Markdown form each and
a pressed one takes its mark off; Esc puts it away and Alt F10 goes into it. Comment opens the one detail panel with the passage quoted; the
first message makes the thread, whose passage gets a fill and a marker with the number of messages, and which never changes the page's text.
Two people writing around the passage keep it on its words; deleting its words leaves the thread on removed text, also after Undo.
On a phone the bar stands at the bottom of the screen with Comment as its end button (Insert, the "+" that opens the Insert sheet, at a caret),
and at 320 px its format buttons scroll inside it.
Checked at 1440x900 and 390x844 (touch), light and dark. Synthetic content only.
"""

from __future__ import annotations

import json
import os
import time
import unittest
import uuid

from playwright.sync_api import Browser, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder
from wiki_text import LIVE, existing_text, saved_version, text_of, wait_until_shared

STAMP = int(time.time() * 1000)
PERSON = {"name": "Ada Kowalska", "email": f"ada.wikicomments+{STAMP}@example.test"}
PASSWORD = "comments sit beside the words"
PASSAGE = "the deposit pays for a new one"
BODY = ("A tool is late from the day after it was due back. We don't fine anyone: we ask, and most people just forgot.\n\n"
        "## The deposit\n\n"
        f"We keep only what a new tool costs. After a month, {PASSAGE} and the rest goes back to the borrower.\n\n"
        "## If it comes back broken\n\nTag it red and tell Jonas. If it can't be fixed, the deposit pays for it as above.\n")
VIEW = "node => node.cmTile.root.view"
SELECT = """([node, words]) => { const view = node.cmTile.root.view; const at = view.state.doc.toString().indexOf(words);
  view.focus(); view.dispatch({ selection: { anchor: at, head: at + words.length } }); return at; }"""


def api_of(page: Page):
    def api(method, path, body=None, headers=None):
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, data=json.dumps(body) if body is not None else None,
                                      headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})})
        assert response.status < 300, response.text()
        return json.loads(response.text() or "{}")
    return api


@unittest.skipUnless(LIVE, "a comment is anchored to the page's shared text, which needs live editing")
class WikiComments(unittest.TestCase):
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
        ws = cls.api("POST", "/api/v1/workspaces", {"name": "Tool library"})
        cls.project_id = cls.api("POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Lending", "visibility": "restricted"})["id"]
        cls.state = ctx.storage_state()
        cls.context = ctx

    @classmethod
    def tearDownClass(cls) -> None:
        cls.context.close()
        cls.browser.close()
        cls.pw.stop()

    def new_doc(self, title: str, body: str = BODY) -> str:
        return self.api("POST", f"/api/v1/projects/{self.project_id}/docs", {"title": title, "body": body}, {"idempotency-key": str(uuid.uuid4())})["id"]

    def open(self, doc_id: str, viewport=DESKTOP, theme="light", touch=False, query="") -> Page:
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
        page.goto(f"/projects/{self.project_id}/docs/{doc_id}{query}")
        wait_until_shared(page)
        return page

    def select(self, page: Page, words: str) -> None:
        page.evaluate(SELECT, [existing_text(page).element_handle(), words])

    def bar(self, page: Page):
        return page.get_by_role("toolbar", name="Format")

    def comment(self, page: Page, words: str, message: str) -> None:
        """Selects the words, presses Comment and sends the first message."""
        self.select(page, words)
        self.bar(page).get_by_role("button", name="Comment").click()
        panel = page.locator("#comment-panel")
        expect(panel.locator(".cthread__quote")).to_contain_text(words)
        field = page.get_by_label("Write a comment")
        field.fill(message)
        panel.get_by_role("button", name="Send").click()
        expect(page.get_by_label("Reply to this comment")).to_be_visible()

    def test_01_the_format_bar_shows_over_selected_words_and_writes_one_form_each(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                doc_id = self.new_doc(f"Format {theme}")
                page = self.open(doc_id, theme=theme)
                text = existing_text(page)
                expect(self.bar(page)).to_have_count(0)
                # A mouse drag shows nothing while it selects; the bar comes on mouse-up, over the selection.
                start = page.evaluate("""([node, words]) => { const view = node.cmTile.root.view; const at = view.state.doc.toString().indexOf(words);
                  const a = view.coordsAtPos(at, 1), b = view.coordsAtPos(at + words.length, -1); return [a.left + 1, (a.top + a.bottom) / 2, b.left - 1, (b.top + b.bottom) / 2]; }""",
                                      [text.element_handle(), "red and tell"])
                page.mouse.move(start[0], start[1])
                page.mouse.down()
                page.mouse.move(start[2], start[3], steps=6)
                expect(self.bar(page)).to_have_count(0)
                page.mouse.up()
                expect(self.bar(page)).to_be_visible()
                buttons = self.bar(page).get_by_role("button")
                expect(buttons).to_have_count(8)
                for name in ("Bold", "Italic", "Strikethrough", "Code", "Link", "Heading", "List", "Comment"):
                    expect(self.bar(page).get_by_role("button", name=name)).to_be_visible()
                bar_box, words = self.bar(page).bounding_box(), page.evaluate("String(getSelection())")
                self.assertIn("red", words)
                selection_top = page.evaluate("getSelection().getRangeAt(0).getBoundingClientRect().top")
                self.assertLess(bar_box["y"] + bar_box["height"], selection_top + 1, "the bar stands above the selection")
                shot(page, f"wiki-format-bar-1440-{theme}")
                # Bold wraps exactly the selected words, keeps them selected and reads as pressed; pressed again it takes the mark off.
                self.select(page, "Tag it red")
                bold = self.bar(page).get_by_role("button", name="Bold")
                bold.click()
                self.assertIn("**Tag it red** and tell", text_of(text))
                expect(bold).to_have_attribute("aria-pressed", "true")
                bold.click()
                self.assertEqual(text_of(text), BODY)
                # Esc puts the bar away and keeps the selection; Alt F10 goes into it, the arrows move along it, Esc goes back to the words.
                self.select(page, "Tag it red")
                expect(self.bar(page)).to_be_visible()
                page.keyboard.press("Escape")
                expect(self.bar(page)).to_have_count(0)
                self.assertEqual(page.evaluate("String(getSelection())"), "Tag it red")
                self.select(page, "Tag it")
                expect(self.bar(page)).to_be_visible()
                page.keyboard.press("Alt+F10")
                expect(self.bar(page).get_by_role("button", name="Bold")).to_be_focused()
                page.keyboard.press("ArrowRight")
                expect(self.bar(page).get_by_role("button", name="Italic")).to_be_focused()
                page.keyboard.press("Enter")
                self.assertIn("*Tag it* red", text_of(text))
                page.keyboard.press("Escape")
                expect(text).to_be_focused()
                # Heading turns the selected line into one; a typed web address in the link picker links the words.
                self.select(page, "We keep only")
                self.bar(page).get_by_role("button", name="Link").click()
                picker = page.get_by_role("dialog", name="Link to something in this space")
                picker.get_by_label("Find a Wiki page, decision, task, map or message").fill("https://example.org/deposits")
                expect(picker.get_by_role("option")).to_contain_text("https://example.org/deposits")
                page.keyboard.press("Enter")
                self.assertIn("[We keep only](https://example.org/deposits) what", text_of(text))
                saved = saved_version(page, doc_id, "](https://example.org/deposits)")
                self.assertIn("*Tag it* red", saved["body"])

    def test_02_a_comment_on_a_passage_opens_in_the_panel_and_never_changes_the_text(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                doc_id = self.new_doc(f"Late returns {theme}")
                page = self.open(doc_id, theme=theme)
                text = existing_text(page)
                self.comment(page, PASSAGE, "Do we keep the whole deposit, or only what a new drill costs?")
                panel = page.locator("#comment-panel")
                expect(panel.locator(".cthread__msg")).to_have_count(1)
                expect(page.locator(".ui-panel__meta")).to_have_text(f"on Late returns {theme}")
                # The passage has its fill and the marker after it counts the messages; the Markdown is as it was.
                expect(page.locator(".wiki-comment")).to_have_text(PASSAGE)
                expect(page.locator(".wiki-comment-marker")).to_have_text("1")
                self.assertEqual(text_of(text), BODY)
                page.get_by_label("Reply to this comment").fill("Only what a new one costs. The rest goes back.")
                page.keyboard.press("Enter")
                expect(panel.locator(".cthread__msg")).to_have_count(2)
                expect(page.locator(".wiki-comment-marker")).to_have_text("2")
                shot(page, f"wiki-comment-thread-1440-{theme}")
                threads = self.api("GET", f"/api/v1/docs/{doc_id}/comments")["comments"]
                self.assertEqual([len(thread["messages"]) for thread in threads], [2])
                versions = self.api("GET", f"/api/v1/docs/{doc_id}/versions?limit=10&offset=0")["items"]
                self.assertEqual(len(versions), 1, "a comment makes no version")
                # Resolve hides the fill and the marker; ⋯ › Comments lists the thread as resolved, and it reopens.
                page.locator(".ui-panel__actions").get_by_role("button", name="Resolve").click()
                expect(page.locator(".ui-panel__actions").get_by_role("button", name="Reopen")).to_be_visible()
                page.get_by_role("button", name="Close comment").click()
                expect(page.locator(".wiki-comment-marker")).to_have_count(0)
                expect(page.locator(".wiki-comment")).to_have_count(0)
                page.get_by_role("button", name="Page actions").click()
                page.get_by_role("menuitem", name="Comments").click()
                rows = page.get_by_role("list", name="Comments on this page").get_by_role("button")
                expect(rows).to_have_count(1)
                expect(rows.first).to_contain_text("Resolved")
                shot(page, f"wiki-comments-list-1440-{theme}")
                rows.first.click()
                page.locator(".ui-panel__actions").get_by_role("button", name="Reopen").click()
                expect(page.locator(".wiki-comment-marker")).to_have_text("2")
                # A notice's link opens the page with the thread in the panel.
                thread_id = threads[0]["id"]
                linked = self.open(doc_id, theme=theme, query=f"?comment={thread_id}")
                expect(linked.locator("#comment-panel .cthread__msg")).to_have_count(2)
                expect(linked.locator(".wiki-comment.is-active")).to_have_text(PASSAGE)
                # A click on the marker opens the thread too.
                linked.get_by_role("button", name="Close comment").click()
                expect(linked.locator("#comment-panel")).to_have_count(0)
                linked.wait_for_timeout(600)  # the page settles into its place as the panel leaves
                linked.locator(".wiki-comment-marker").click()
                expect(linked.locator("#comment-panel .cthread__msg")).to_have_count(2)

    def test_03_two_people_write_around_the_passage_and_its_thread_follows_the_words(self) -> None:
        doc_id = self.new_doc("Together")
        ada, jon = self.open(doc_id), self.open(doc_id)
        self.comment(ada, PASSAGE, "Is this still the rule?")
        expect(jon.locator(".wiki-comment")).to_have_text(PASSAGE)
        # Both write at once: Ada before the passage, Jon inside the sentence after it.
        ada_text, jon_text = existing_text(ada), existing_text(jon)
        ada.evaluate("""(node) => { const view = node.cmTile.root.view; const at = view.state.doc.toString().indexOf('After a month');
          view.focus(); view.dispatch({ selection: { anchor: at } }); }""", ada_text.element_handle())
        jon.evaluate("""(node) => { const view = node.cmTile.root.view; const at = view.state.doc.toString().indexOf(' and the rest');
          view.focus(); view.dispatch({ selection: { anchor: at } }); }""", jon_text.element_handle())
        ada.keyboard.type("Since March: ")
        jon.keyboard.type(", at most")
        for page in (ada, jon):
            page.wait_for_function("([node]) => { const t = node.cmTile.root.view.state.doc.toString(); return t.includes('Since March: After') && t.includes('new one, at most'); }",
                                   arg=[existing_text(page).element_handle()])
            expect(page.locator(".wiki-comment")).to_have_text(PASSAGE)
            expect(page.locator(".wiki-comment-marker")).to_have_text("1")
        # Jon deletes the passage's words: the thread stays, on removed text, for both.
        self.select(jon, PASSAGE)
        jon.keyboard.press("Backspace")
        for page in (ada, jon):
            expect(page.locator(".wiki-comment")).to_have_count(0)
        expect(ada.locator("#comment-panel .cthread__removed")).to_have_text("On removed text")
        # His Undo brings the words back as new characters: the thread stays on removed text for both alike and lands on no other words (C-85 (17)).
        jon.wait_for_timeout(600)
        jon.keyboard.press("Control+z")
        for page in (ada, jon):
            page.wait_for_function("([node, words]) => node.cmTile.root.view.state.doc.toString().includes(words)", arg=[existing_text(page).element_handle(), PASSAGE])
        ada.wait_for_timeout(800)
        for page in (ada, jon):
            expect(page.locator(".wiki-comment")).to_have_count(0)
        expect(ada.locator("#comment-panel .cthread__removed")).to_have_text("On removed text")
        jon.get_by_role("button", name="Page actions").click()
        jon.get_by_role("menuitem", name="Comments").click()
        expect(jon.get_by_role("list", name="Comments on this page").get_by_role("button")).to_contain_text("On removed text")

    def test_04_on_the_phone_the_bar_stands_at_the_bottom_with_comment_and_scrolls_at_320(self) -> None:
        for viewport, label in ((PHONE, "390"), ({"width": 320, "height": 640}, "320")):
            for theme in ("light", "dark") if label == "390" else ("light",):
                with self.subTest(viewport=label, theme=theme):
                    doc_id = self.new_doc(f"Phone {label} {theme}")
                    page = self.open(doc_id, viewport=viewport, theme=theme, touch=True)
                    self.select(page, PASSAGE)
                    bar = self.bar(page)
                    expect(bar).to_be_visible()
                    box = bar.bounding_box()
                    self.assertAlmostEqual(box["height"], 52, delta=1)
                    self.assertAlmostEqual(box["y"] + box["height"], viewport["height"], delta=2, msg="the bar stands at the bottom edge")
                    comment = bar.get_by_role("button", name="Comment")
                    end = comment.bounding_box()
                    self.assertLessEqual(end["x"] + end["width"], viewport["width"], "the end button stays on the screen")
                    self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), viewport["width"], "the page never scrolls sideways")
                    if label == "320":
                        self.assertTrue(bar.locator(".wiki-format__scroll").evaluate("el => el.scrollWidth > el.clientWidth"), "the format buttons scroll inside the bar")
                    shot(page, f"wiki-format-bar-phone-{label}-{theme}")
                    comment.tap()
                    expect(page.locator("#comment-panel .cthread__quote")).to_contain_text(PASSAGE)
                    expect(self.bar(page)).to_have_count(0)
                    page.get_by_label("Write a comment").fill("Which tools need a deposit?")
                    page.locator("#comment-panel").get_by_role("button", name="Send").tap()
                    expect(page.locator("#comment-panel .cthread__msg")).to_have_count(1)
                    shot(page, f"wiki-comment-phone-{label}-{theme}")
                    page.get_by_role("button", name="Close comment").tap()
                    expect(page.locator(".wiki-comment-marker")).to_have_text("1")
                    shot(page, f"wiki-comment-marker-phone-{label}-{theme}")
                    # A tap on the passage opens its thread as the sheet.
                    page.locator(".wiki-comment-marker").tap()
                    expect(page.locator("#comment-panel .cthread__msg")).to_have_count(1)

    def test_05_on_the_phone_the_bar_ends_in_insert_at_a_caret_and_opens_the_insert_sheet(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                doc_id = self.new_doc(f"Phone insert {theme}")
                page = self.open(doc_id, viewport=PHONE, theme=theme, touch=True)
                text = existing_text(page)
                text.focus()
                page.keyboard.press("Control+End")
                bar = self.bar(page)
                expect(bar.get_by_role("button", name="Insert")).to_be_visible()
                expect(bar.get_by_role("button", name="Comment")).to_have_count(0)
                shot(page, f"wiki-format-bar-insert-phone-390-{theme}")
                bar.get_by_role("button", name="Insert").tap()
                sheet = page.get_by_role("dialog", name="Insert")
                expect(sheet).to_be_visible()
                sheet.get_by_role("button", name="Quote").tap()
                expect(sheet).to_have_count(0)
                self.assertTrue(text_of(text).endswith("above.\n> "), "the Quote row replaced the typed slash")
                # Inside a word "/" opens nothing, so a space comes first and the sheet opens.
                page.evaluate("""(node) => { const view = node.cmTile.root.view; const at = view.state.doc.toString().indexOf('Tag it') + 3;
                  view.focus(); view.dispatch({ selection: { anchor: at } }); }""", text.element_handle())
                bar.get_by_role("button", name="Insert").tap()
                expect(page.get_by_role("dialog", name="Insert")).to_be_visible()
                self.assertIn("Tag / it red", text_of(text))


if __name__ == "__main__":
    unittest.main()
