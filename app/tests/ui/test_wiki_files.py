"""Pictures and files in a Wiki page (C-85, #1711): pasted or dropped onto the page, they wait as a placeholder with their progress until
they are stored, and only then is their reference written into the page's Markdown, on a line of its own, as one step that Undo takes
back (the file stays for History). A picture is drawn at most the column's width with its caption under it and opens the photo viewer;
another file on its own line is the message's file card with Download. A failed upload keeps its place with Retry and Remove and leaves
nothing in the text; a file over the operator's cap is refused in the operator's number. Two people write around an upload and both
keep their words. Checked at 1440x900 and 390x844 (touch), light and dark. All content is synthetic.
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import struct
import time
import unittest
import uuid
import zipfile
import zlib

from playwright.sync_api import Browser, Page, Route, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder
from wiki_text import LIVE, TEXT, existing_text, saved_version, text_of, wait_until_shared

STAMP = int(time.time() * 1000)
PERSON = {"name": "Ada Kowalska", "email": f"ada.wikifiles+{STAMP}@example.test"}
PASSWORD = "pictures belong to their page"
BODY = "Opening checklist for the front shelf.\n\nBread goes on the left.\n"
# A sandboxed frame has no storage and says so, in each engine's words (Chromium: "lacks the 'allow-same-origin' flag"; WebKit: "The operation is insecure.").
SANDBOX_STORAGE = re.compile(r"document is sandboxed and lacks the 'allow-same-origin' flag|^The operation is insecure\.$")
REF = re.compile(r"flux:file/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})")


def png(width: int, height: int, bands: list[tuple[float, tuple[int, int, int]]]) -> bytes:
    """A real PNG of horizontal bands (a shelf, its bread, the counter)."""
    rows = []
    for y in range(height):
        colour = next(c for limit, c in bands if y < limit * height)
        rows.append(b"\x00" + bytes(colour) * width)

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b"")


SHELF = png(480, 300, [(0.3, (222, 206, 178)), (0.62, (176, 122, 70)), (0.7, (120, 84, 52)), (1.0, (214, 214, 210))])
PDF = b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n" + b"0" * 40_000
b64 = lambda data: base64.b64encode(data).decode()  # noqa: E731

# A paste or a drop of files, as a browser gives them: a DataTransfer of File objects (a file of `size` zero bytes when no content is given).
TRANSFER = """(items) => { const t = new DataTransfer();
  for (const [name, type, content, size] of items) t.items.add(new File([content ? Uint8Array.from(atob(content), (c) => c.charCodeAt(0)) : new Uint8Array(size)], name, { type }));
  return t; }"""
PASTE = """([selector, transfer]) => { const event = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
  document.querySelector(selector).dispatchEvent(event); return event.defaultPrevented; }"""


def api_of(page: Page):
    def api(method, path, body=None, headers=None):
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, data=json.dumps(body) if body is not None else None,
                                      headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})})
        assert response.status < 300, response.text()
        return json.loads(response.text() or "{}")
    return api


class WikiFiles(unittest.TestCase):
    browser: Browser
    state: dict
    project_id = ""

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, os.environ.get("FLUX_UI_BROWSER", "chromium")).launch()
        expect.set_options(timeout=10000)
        ctx = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
        page = ctx.new_page()
        page.goto("/sign-up")
        page.get_by_label("Name").fill(PERSON["name"])
        page.get_by_label("Email").fill(PERSON["email"])
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Create account").click()
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        cls.api = staticmethod(api_of(page))
        ws = cls.api("POST", "/api/v1/workspaces", {"name": "Bakery"})
        cls.project_id = cls.api("POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Front shop", "visibility": "restricted"})["id"]
        cls.limits = cls.api("GET", "/api/v1/files/limits")
        cls.state = ctx.storage_state()
        cls.context = ctx

    @classmethod
    def tearDownClass(cls) -> None:
        cls.context.close()
        cls.browser.close()
        cls.pw.stop()

    def new_doc(self, title: str, body: str = BODY) -> str:
        return self.api("POST", f"/api/v1/projects/{self.project_id}/docs", {"title": title, "body": body}, {"idempotency-key": str(uuid.uuid4())})["id"]

    def open(self, doc_id: str, viewport=DESKTOP, theme="light", touch=False, path: str | None = None) -> Page:
        options = dict(base_url=ORIGIN, viewport=viewport, storage_state=self.state, color_scheme=theme, locale="en-GB")
        if touch:
            options.update(is_mobile=True, has_touch=True, device_scale_factor=2)
        context = self.browser.new_context(**options, service_workers="block")
        self.addCleanup(context.close)
        context.add_init_script(f"localStorage.setItem('flux.theme', '{theme}')")
        page = context.new_page()
        errors: list[str] = []
        # The PDF viewer's sandboxed frame has no storage of its own and says so (C-60): that is the sandbox, not a fault of the page.
        page.on("pageerror", lambda error: None if SANDBOX_STORAGE.search(str(error)) else errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        page.goto(path or f"/projects/{self.project_id}/docs/{doc_id}")
        if path is None:
            wait_until_shared(page)
        return page

    def caret(self, page: Page, keys: str) -> None:
        existing_text(page).focus()
        for key in keys.split():
            page.keyboard.press(key)

    def paste(self, page: Page, items: list[tuple[str, str, bytes | None, int]]) -> bool:
        transfer = page.evaluate_handle(TRANSFER, [[name, kind, b64(data) if data else "", size] for name, kind, data, size in items])
        return page.evaluate(PASTE, [TEXT, transfer])

    def drop_on_line(self, page: Page, line: int, items: list[tuple[str, str, bytes | None, int]]) -> None:
        transfer = page.evaluate_handle(TRANSFER, [[name, kind, b64(data) if data else "", size] for name, kind, data, size in items])
        box = page.locator(f"{TEXT} .cm-line").nth(line).bounding_box()
        target = existing_text(page)
        target.dispatch_event("dragover", {"dataTransfer": transfer, "clientX": box["x"] + box["width"] - 4, "clientY": box["y"] + box["height"] / 2})
        target.dispatch_event("drop", {"dataTransfer": transfer, "clientX": box["x"] + box["width"] - 4, "clientY": box["y"] + box["height"] / 2})

    def refs(self, page: Page, count: int, timeout: float = 20000) -> list[str]:
        """Waits until the page's Markdown holds `count` file references; answers their ids in order."""
        page.wait_for_function("([node, n]) => ((node.cmTile?.root?.view?.state.doc.toString() ?? '').match(/flux:file\\//g) ?? []).length === n",
                               arg=[existing_text(page).element_handle(), count], timeout=timeout)
        return REF.findall(text_of(existing_text(page)))

    def same_text(self, page: Page, want: str) -> None:
        page.wait_for_function("([node, want]) => node.cmTile?.root?.view?.state.doc.toString() === want", arg=[existing_text(page).element_handle(), want])

    def test_01_a_pasted_picture_and_a_dropped_pdf_go_in_on_their_own_lines(self) -> None:
        for theme in ("light", "dark"):
            with self.subTest(theme=theme):
                doc_id = self.new_doc(f"Front shelf {theme}")
                page = self.open(doc_id, theme=theme)
                text = existing_text(page)
                # A picture pasted with the caret at the end of the text: stored first, then written on a line of its own.
                self.caret(page, "Control+End")
                self.assertTrue(self.paste(page, [("image.png", "image/png", SHELF, 0)]), "the paste is the page's, not the browser's")
                [picture] = self.refs(page, 1)
                self.same_text(page, f"{BODY}\n![](flux:file/{picture})")
                # It is drawn at most the column's width, in its own proportions, with "Add a caption" only while it is written.
                drawn = page.locator(f"{TEXT} .doc-file__picture img")
                expect(drawn).to_be_visible()
                box, column = drawn.bounding_box(), text.bounding_box()
                self.assertLessEqual(box["width"], column["width"] + 1)
                self.assertAlmostEqual(box["width"] / box["height"], 480 / 300, delta=0.05)
                self.assertNotIn("flux:file", text.inner_text(), "the address is never shown")
                # The caption is written in place, under the picture (the caret steps over the hidden address), and kept as the alt text.
                expect(page.locator(f"{TEXT} .cm-md-caption-hint")).to_have_count(0)
                self.caret(page, "Control+End ArrowLeft")
                expect(page.locator(f"{TEXT} .cm-md-caption-hint")).to_have_text("Add a caption")
                page.keyboard.type("The front shelf, ready at 10:00")
                caption = f"![The front shelf, ready at 10:00](flux:file/{picture})"
                self.same_text(page, f"{BODY}\n{caption}")
                # A PDF dropped on the first line goes in after it, as the message's file card with Download.
                self.drop_on_line(page, 0, [("probe-v2-drawing.pdf", "application/pdf", PDF, 0)])
                ids = self.refs(page, 2)
                pdf = next(i for i in ids if i != picture)
                exact = f"Opening checklist for the front shelf.\n\n[probe-v2-drawing.pdf](flux:file/{pdf})\n\nBread goes on the left.\n\n{caption}"
                self.same_text(page, exact)
                card = page.locator(f"{TEXT} .doc-file__card")
                expect(card.get_by_role("link", name="Download probe-v2-drawing.pdf")).to_be_visible()
                self.assertLessEqual(card.bounding_box()["width"], 421, "a card is at most 420 px wide on a computer")
                saved = saved_version(page, doc_id, f"[probe-v2-drawing.pdf](flux:file/{pdf})")
                self.assertEqual(saved["body"].rstrip("\n"), exact, "the stored Markdown is exactly the references, caption included")
                self.assertEqual(sorted(f["id"] for f in saved["files"]), sorted([picture, pdf]))
                page.evaluate("() => document.activeElement?.blur()")
                shot(page, f"wiki-files-page-1440-{theme}")
                # A click on the picture opens the photo viewer.
                drawn.click()
                expect(page.get_by_role("dialog")).to_be_visible()
                page.keyboard.press("Escape")
                expect(page.get_by_role("dialog")).to_have_count(0)

    def test_02_one_undo_removes_the_reference_the_file_stays_and_redo_puts_it_back(self) -> None:
        doc_id = self.new_doc("Undo")
        page = self.open(doc_id)
        self.caret(page, "Control+End")
        page.keyboard.type("Fresh rolls at eight.")
        page.wait_for_timeout(700)
        self.paste(page, [("image.png", "image/png", SHELF, 0)])
        [picture] = self.refs(page, 1)
        with_picture = f"{BODY}Fresh rolls at eight.\n\n![](flux:file/{picture})"
        self.same_text(page, with_picture)
        page.keyboard.press("Control+z")
        self.same_text(page, f"{BODY}Fresh rolls at eight.")
        self.assertEqual(page.request.get(f"/api/v1/files/{picture}").status, 200, "the file stays with the page for History")
        page.keyboard.press("Control+y")
        self.same_text(page, with_picture)
        expect(page.locator(f"{TEXT} .doc-file__picture img")).to_be_visible()
        # Backspace at the start of its caption takes the picture whole, in two steps: it is selected first, then removed.
        self.caret(page, "Control+End ArrowLeft")
        page.keyboard.press("Backspace")
        expect(page.locator(f"{TEXT} .cm-md-file--selected")).to_have_count(1)
        page.keyboard.press("Backspace")
        self.assertNotIn("flux:file", text_of(existing_text(page)))

    def test_03_a_failed_upload_shows_retry_and_remove_and_leaves_nothing_in_the_text(self) -> None:
        doc_id = self.new_doc("Failing")
        page = self.open(doc_id)
        failing = {"on": True}

        def upload(route: Route) -> None:
            if route.request.method == "POST" and failing["on"]:
                route.fulfill(status=503, content_type="application/json", body=json.dumps({"error": "The files volume is full right now", "code": "STORAGE_FULL"}))
            else:
                route.continue_()
        page.route("**/api/v1/docs/*/files?*", upload)
        self.caret(page, "Control+End")
        self.paste(page, [("image.png", "image/png", SHELF, 0)])
        placeholder = page.locator(f"{TEXT} .doc-file__upload")
        expect(placeholder).to_have_attribute("data-upload-state", "failed")
        expect(placeholder.get_by_role("alert")).to_contain_text("The files volume is full right now")
        self.assertEqual(text_of(existing_text(page)), BODY, "nothing in the text")
        shot(page, "wiki-files-failed-1440-light")
        placeholder.get_by_role("button", name="Remove").click()
        expect(placeholder).to_have_count(0)
        self.assertEqual(text_of(existing_text(page)), BODY)
        # Again, and this time Retry once the server takes it.
        self.caret(page, "Control+End")
        self.paste(page, [("image.png", "image/png", SHELF, 0)])
        expect(placeholder.get_by_role("button", name="Retry")).to_be_visible()
        failing["on"] = False
        placeholder.get_by_role("button", name="Retry").click()
        [picture] = self.refs(page, 1)
        self.same_text(page, f"{BODY}\n![](flux:file/{picture})")
        expect(placeholder).to_have_count(0)
        # A file over the operator's cap is refused before it is sent, in the operator's number.
        cap = self.limits["fileBytes"]
        words = f"Files can be up to {round(cap / 1048576 * 10) / 10:g} MB on this server."
        self.caret(page, "Control+End")
        self.paste(page, [("oven-log.bin", "application/octet-stream", None, cap + 1)])
        expect(placeholder.get_by_role("alert")).to_have_text(words)
        self.assertEqual(len(REF.findall(text_of(existing_text(page)))), 1, "nothing more in the text")

    @unittest.skipUnless(LIVE, "two people writing at once needs live editing")
    def test_04_two_people_write_around_an_upload_and_nobody_sees_a_broken_reference(self) -> None:
        doc_id = self.new_doc("Together")
        ada, ben = self.open(doc_id), self.open(doc_id)
        held: list[Route] = []
        ada.route("**/api/v1/docs/*/files?*", lambda route: held.append(route) if route.request.method == "POST" else route.continue_())
        self.caret(ada, "Control+Home End")
        self.paste(ada, [("image.png", "image/png", SHELF, 0)])
        expect(ada.locator(f"{TEXT} .doc-file__upload")).to_be_visible()
        deadline = time.monotonic() + 10
        while not held and time.monotonic() < deadline:
            ada.wait_for_timeout(100)
        self.assertTrue(held, "the upload is on its way")
        # Ben writes before and after while the file is on its way; he never sees a reference or a placeholder.
        self.caret(ben, "Control+Home")
        ben.keyboard.type("Morning: ")
        self.caret(ben, "Control+End")
        ben.keyboard.type("Closing at 18:00.")
        typed = "Morning: Opening checklist for the front shelf.\n\nBread goes on the left.\nClosing at 18:00."
        for page in (ada, ben):
            self.same_text(page, typed)
        expect(ben.locator(f"{TEXT} .doc-file__upload")).to_have_count(0)
        self.assertNotIn("flux:file", text_of(existing_text(ben)))
        held[0].continue_()
        [picture] = self.refs(ada, 1)
        both = f"Morning: Opening checklist for the front shelf.\n\n![](flux:file/{picture})\n\nBread goes on the left.\nClosing at 18:00."
        for page in (ada, ben):
            self.same_text(page, both)
        expect(ben.locator(f"{TEXT} .doc-file__picture img")).to_be_visible()
        expect(ben.locator(f"{TEXT} .doc-file__missing")).to_have_count(0)

    @unittest.skipUnless(LIVE, "two people writing at once needs live editing")
    def test_07_a_co_editor_typing_at_the_very_spot_keeps_the_reference_exact_and_undo_takes_only_it(self) -> None:
        doc_id = self.new_doc("Same spot")
        ada, ben = self.open(doc_id), self.open(doc_id)
        held: list[Route] = []
        ada.route("**/api/v1/docs/*/files?*", lambda route: held.append(route) if route.request.method == "POST" else route.continue_())
        self.caret(ada, "Control+End")
        self.paste(ada, [("image.png", "image/png", SHELF, 0)])
        deadline = time.monotonic() + 10
        while not held and time.monotonic() < deadline:
            ada.wait_for_timeout(100)
        self.assertTrue(held, "the upload is on its way")
        # Ben types at the very place Ada's file will go, a sentence of his own, and keeps typing when the file arrives.
        self.caret(ben, "Control+End")
        ben.keyboard.type("Closing at 18:00.")
        for page in (ada, ben):
            self.same_text(page, f"{BODY}Closing at 18:00.")
        held[0].continue_()
        [picture] = self.refs(ada, 1)
        both = f"{BODY}Closing at 18:00.\n\n![](flux:file/{picture})"
        for page in (ada, ben):
            self.same_text(page, both)
        # Ben's sentence is never cut by the reference, and Ada's one Undo takes only her reference: his words stay, for both of them.
        ada.keyboard.press("Control+z")
        for page in (ada, ben):
            self.same_text(page, f"{BODY}Closing at 18:00.")
        self.assertEqual(ada.request.get(f"/api/v1/files/{picture}").status, 200, "the file stays with the page")

    def test_08_a_search_result_for_a_file_the_text_no_longer_refers_to_opens_its_preview_over_the_page(self) -> None:
        doc_id, stored, _, _ = self.page_with_files("Found by name")
        # The current text of this page holds none of the files (its third version); search still finds them by name and opens the page with ?file=.
        for name in ("shelf.png", "probe-v2-drawing.pdf"):
            with self.subTest(file=name):
                page = self.open(doc_id, path=f"/projects/{self.project_id}/docs/{doc_id}?file={stored[name]}")
                dialog = page.get_by_role("dialog")
                expect(dialog).to_be_visible()
                page.keyboard.press("Escape")
                expect(dialog).to_have_count(0)
                expect(page).not_to_have_url(re.compile(r"[?&]file="))  # closing takes the link out of the address
        # A file of no page of this space opens nothing.
        page = self.open(doc_id, path=f"/projects/{self.project_id}/docs/{doc_id}?file={uuid.uuid4()}")
        expect(page.locator(".wiki-page")).to_be_visible()
        page.wait_for_timeout(500)
        expect(page.get_by_role("dialog")).to_have_count(0)

    def test_09_slash_image_or_file_opens_the_picker_and_each_file_goes_in_on_a_line_of_its_own(self) -> None:
        # "/" › Image or file is the first row of the menu's last group, on the computer and in the phone's Insert sheet; the system's picker opens and
        # what is chosen goes in at the place of the "/", one file after another (#1709, #1711).
        files = [{"name": "shelf.png", "mimeType": "image/png", "buffer": SHELF}, {"name": "probe-v2-drawing.pdf", "mimeType": "application/pdf", "buffer": PDF}]
        for label, viewport, touch, size in (("computer", DESKTOP, False, "1440"), ("phone", PHONE, True, "390")):
            with self.subTest(device=label):
                page = self.open(self.new_doc(f"Picker {label}"), viewport=viewport, touch=touch)
                self.caret(page, "Control+End")
                page.keyboard.type("/")
                if touch:
                    sheet = page.get_by_role("dialog", name="Insert")
                    expect(sheet).to_be_visible()
                    names = sheet.locator(".wiki-insert-sheet__row").all_inner_texts()
                    self.assertEqual(names[names.index("Image or file") + 1:][:2], ["Task", "Link to a page"], "the last group starts with it")
                    shot(page, f"wiki-files-insert-sheet-{size}-light")
                    with page.expect_file_chooser() as chooser:
                        sheet.get_by_role("button", name="Image or file").tap()
                else:
                    menu = page.get_by_role("listbox", name="Insert")
                    expect(menu).to_be_visible()
                    names = menu.get_by_role("option").all_inner_texts()
                    self.assertEqual([name.split("\n")[0] for name in names[-3:]], ["Image or file", "Task", "Link to a page"], "the last group starts with it")
                    shot(page, f"wiki-files-insert-menu-{size}-light")
                    with page.expect_file_chooser() as chooser:
                        menu.get_by_role("option", name=re.compile("^Image or file")).click()
                chooser.value.set_files(files)
                picture, pdf = self.refs(page, 2)
                self.same_text(page, f"{BODY}\n![](flux:file/{picture})\n\n[probe-v2-drawing.pdf](flux:file/{pdf})")
                expect(page.locator(f"{TEXT} .doc-file__picture img")).to_be_visible()
                expect(page.locator(f"{TEXT} .doc-file__card").get_by_role("link", name="Download probe-v2-drawing.pdf")).to_be_visible()
                if touch:
                    self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"])
                self.assertEqual(page.get_by_role("dialog", name="Insert").count() + page.get_by_role("listbox", name="Insert").count(), 0, "the menu is closed")

    def page_with_files(self, title: str) -> tuple[str, dict[str, str], str, int]:
        """A page whose second version refers to a stored picture, a stored PDF and a file that is gone, and whose third has none of them; answers the second's number."""
        doc_id = self.new_doc(title, "x")
        stored = {}
        for name, data in (("shelf.png", SHELF), ("probe-v2-drawing.pdf", PDF)):
            response = self.context.request.fetch(f"{ORIGIN}/api/v1/docs/{doc_id}/files?uploadId={uuid.uuid4()}&name={name}", method="POST",
                                                   data=data, headers={"origin": ORIGIN, "content-type": "application/octet-stream"})
            self.assertEqual(response.status, 201, response.text())
            stored[name] = json.loads(response.text())["id"]
        body = (f"The shelf at opening time.\n\n![The front shelf, ready at 10:00](flux:file/{stored['shelf.png']})\n\n"
                f"[probe-v2-drawing.pdf](flux:file/{stored['probe-v2-drawing.pdf']})\n\nAnd [one that is gone](flux:file/{uuid.uuid4()}).\n")
        current = self.api("GET", f"/api/v1/docs/{doc_id}")
        self.api("PATCH", f"/api/v1/docs/{doc_id}", {"body": body}, {"if-match": f'"{current["version"]}"'})
        self.api("PATCH", f"/api/v1/docs/{doc_id}", {"body": "The shelf is empty now.\n"}, {"if-match": f'"{current["version"] + 1}"'})
        return doc_id, stored, body, current["version"] + 1

    def test_05_the_old_version_the_phone_and_the_reader_show_the_picture_and_the_card(self) -> None:
        doc_id, _, body, old = self.page_with_files("Reader")
        for viewport, label, touch in ((DESKTOP, "1440", False), (PHONE, "390", True)):
            for theme in ("light", "dark"):
                with self.subTest(viewport=label, theme=theme):
                    page = self.open(doc_id, viewport=viewport, theme=theme, touch=touch, path=f"/projects/{self.project_id}/docs/{doc_id}/versions/{old}")
                    prose = page.locator(".doc-prose")
                    picture = prose.locator(".doc-file__picture img")
                    expect(picture).to_be_visible()
                    expect(prose.locator(".doc-file__caption")).to_have_text("The front shelf, ready at 10:00")
                    expect(prose.locator(".doc-file__card").get_by_role("link", name="Download probe-v2-drawing.pdf")).to_be_visible()
                    expect(prose.locator(".doc-file__missing")).to_contain_text(re.compile("not available", re.I))
                    self.assertLessEqual(picture.bounding_box()["width"], prose.bounding_box()["width"] + 1)
                    if touch:
                        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"])
                        card = prose.locator(".doc-file__card .file-row")
                        self.assertGreater(card.bounding_box()["width"], prose.bounding_box()["width"] - 2, "full width on the phone")
                    shot(page, f"wiki-files-version-{label}-{theme}")
                    picture.click()
                    expect(page.get_by_role("dialog")).to_be_visible()
                    page.keyboard.press("Escape")
        # The current page on the phone, as it reads with the picture and the card written back in.
        self.api("PATCH", f"/api/v1/docs/{doc_id}", {"body": body}, {"if-match": f'"{old + 1}"'})
        for theme in ("light", "dark"):
            with self.subTest(phone_page=theme):
                page = self.open(doc_id, viewport=PHONE, theme=theme, touch=True)
                expect(page.locator(f"{TEXT} .doc-file__picture img")).to_be_visible()
                expect(page.locator(f"{TEXT} .doc-file__card").get_by_role("link", name="Download probe-v2-drawing.pdf")).to_be_visible()
                self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), PHONE["width"])
                shot(page, f"wiki-files-page-390-{theme}")
        # A paste on the phone goes in the same way (on a page of its own, so the pages above keep their one picture).
        page = self.open(self.new_doc("Phone paste"), viewport=PHONE, touch=True)
        self.caret(page, "Control+End")
        self.paste(page, [("image.png", "image/png", SHELF, 0)])
        self.refs(page, 1)
        expect(page.locator(f"{TEXT} .doc-file__picture img")).to_be_visible()


    def test_06_a_page_with_files_exports_as_a_zip_with_its_files_and_a_page_without_them_as_one_md(self) -> None:
        doc_id, stored, _, old = self.page_with_files("Export")
        # The second version has its files: ⋯ › Export › Version 2 gives its .zip (the current text has none, so the current page is one .md).
        page = self.open(doc_id, path=f"/projects/{self.project_id}/docs/{doc_id}/versions/{old}")

        def export(item: str) -> tuple[str, bytes]:
            with page.expect_download() as info:
                page.get_by_role("button", name="Page actions").click()
                page.get_by_role("menu", name="Page actions").get_by_role("menuitem", name="Export").click()
                page.get_by_role("menu", name="Page actions").get_by_role("menuitem", name=re.compile(item)).click()
            download = info.value
            with open(download.path(), "rb") as handle:
                return download.suggested_filename, handle.read()

        name, data = export(r"^Version \d+ and its files as \.zip")
        self.assertTrue(name.endswith(".zip"), name)
        with zipfile.ZipFile(io.BytesIO(data)) as bundle:
            self.assertIsNone(bundle.testzip())
            names = bundle.namelist()
            self.assertEqual(sorted(n for n in names if n.startswith("files/")), ["files/probe-v2-drawing.pdf", "files/shelf.png"])
            markdown = bundle.read(next(n for n in names if n.endswith(".md"))).decode("utf-8")
            # The picture is the one the server stored (a picture is written again on upload, C-59), the PDF is byte for byte.
            self.assertEqual(bundle.read("files/shelf.png"), self.context.request.get(f"{ORIGIN}/api/v1/files/{stored['shelf.png']}").body())
            self.assertEqual(bundle.read("files/probe-v2-drawing.pdf"), PDF)
        self.assertIn("![The front shelf, ready at 10:00](files/shelf.png)", markdown)
        self.assertIn("[probe-v2-drawing.pdf](files/probe-v2-drawing.pdf)", markdown)
        self.assertNotIn("flux:file/" + stored["shelf.png"], markdown, "every address is written as the file's name in the folder")
        # The current page of the same document has no files: one .md, as before.
        page.goto(f"/projects/{self.project_id}/docs/{doc_id}")
        wait_until_shared(page)
        name, data = export(r"^This page as Markdown")
        self.assertTrue(name.endswith(".md"), name)
        self.assertTrue(data.decode("utf-8").startswith("# Export\n"), data[:40])

if __name__ == "__main__":
    unittest.main()
