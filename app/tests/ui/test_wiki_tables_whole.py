"""A table written over broken lines reads as a table on the Wiki page (C-80, #1659).

A model wrote its plan's tables with blank lines between the rows and a cell's text going on after a blank line, and the
page showed raw "| --- |" lines. Every text saved whole is put back together before it is stored (core `tablesWhole`;
tests/app/mcp-doc-actions.test.ts proves an agent's flux_create_doc, this proves what a person then sees): the page here
is written through the API with such a table and shows one table card with its rows and cells, at 1440x900 and 390x844,
light and dark.
"""

from __future__ import annotations

import json
import os
import time
import unittest
import uuid

from playwright.sync_api import Browser, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder
from wiki_text import wait_until_shared

STAMP = int(time.time() * 1000)
PERSON = {"name": "Ewa Mazur", "email": f"ewa.tables+{STAMP}@example.test"}
PASSWORD = "a table stays a table"
# As the model wrote it: blank lines between the rows, and one cell's text that goes on after a blank line.
BROKEN = "\n".join([
    "Plan na najbliższe tygodnie: najpierw kawiarnie, subskrypcja i nowa strona wiosną.", "",
    "## Etapy", "",
    "| Etap | Co robimy | Kto | Do kiedy |", "",
    "| --- | --- | --- | --- |", "",
    "| 1 | Prezentacja oferty dla kawiarni Pod Lipą | Filip | czwartek |", "",
    "| 2 | Degustacje w trzech kawiarniach", "", "z naszej listy | Ewa | przyszły tydzień |", "",
    "| 3 | Zgłoszenie na targi kawowe | Filip | koniec stycznia |", "",
    "Subskrypcję i nową stronę zaczynamy wiosną.",
])


def api_of(page):
    def api(method, path, body=None, headers=None):
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, data=json.dumps(body) if body is not None else None,
                                      headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})})
        assert response.status < 300, response.text()
        return json.loads(response.text() or "{}")
    return api


class WikiTablesWhole(unittest.TestCase):
    browser: Browser
    state: dict
    path = ""
    body = ""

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
        api = api_of(page)
        ws = api("POST", "/api/v1/workspaces", {"name": "Palarnia"})
        project = api("POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Palarnia Ziarno", "visibility": "restricted"})
        doc = api("POST", f"/api/v1/projects/{project['id']}/docs", {"title": "Plan palarni", "body": BROKEN}, {"idempotency-key": str(uuid.uuid4())})
        cls.path = f"/projects/{project['id']}/docs/{doc['id']}"
        cls.body = doc["body"]
        cls.state = ctx.storage_state()
        ctx.close()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def test_the_saved_text_has_the_table_whole(self) -> None:
        self.assertIn("| --- | --- | --- | --- |\n| 1 |", self.body)
        self.assertIn("| 2 | Degustacje w trzech kawiarniach z naszej listy | Ewa | przyszły tydzień |\n| 3 |", self.body)
        self.assertNotIn("\n\n| ", self.body.split("## Etapy\n\n", 1)[1], "no blank line inside the table")

    def test_the_page_shows_one_table_on_computer_and_phone(self) -> None:
        for name, viewport, touch in (("1440", DESKTOP, False), ("390", PHONE, True)):
            for theme in ("light", "dark"):
                with self.subTest(viewport=name, theme=theme):
                    options = dict(base_url=ORIGIN, viewport=viewport, storage_state=self.state, color_scheme=theme, locale="pl-PL")
                    if touch:
                        options.update(is_mobile=True, has_touch=True, device_scale_factor=2)
                    context = self.browser.new_context(**options, service_workers="block")
                    self.addCleanup(context.close)
                    context.add_init_script(f"localStorage.setItem('flux.theme', '{theme}')")
                    page = context.new_page()
                    errors: list[str] = []
                    page.on("pageerror", lambda error: errors.append(str(error)))
                    page.goto(self.path)
                    expect(page.locator(".wiki-page").get_by_role("heading", level=2, name="Plan palarni")).to_be_visible()
                    wait_until_shared(page, "pl")  # a Polish browser reads the Wiki in Polish (C-95)
                    card = page.locator(".cm-md-table-card table")
                    expect(card).to_have_count(1)
                    expect(card.locator("tr")).to_have_count(4)
                    expect(card.locator("th")).to_have_text(["Etap", "Co robimy", "Kto", "Do kiedy"])
                    expect(card.locator("td").nth(5)).to_have_text("Degustacje w trzech kawiarniach z naszej listy")
                    expect(page.locator(".wiki-editor .cm-line").filter(has_text="| ---")).to_have_count(0)
                    shot(page, f"wiki-tables-whole-{name}-{theme}")
                    self.assertEqual(errors, [], "no uncaught page errors")


if __name__ == "__main__":
    unittest.main()
