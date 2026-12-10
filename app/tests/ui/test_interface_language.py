"""#1586 part 2 (C-95): each person picks their own interface language.

Runs through scripts/check_ui.sh against the running Compose application, on the engine named by FLUX_UI_BROWSER (Chromium: one call).
A Polish browser gets Polish with nothing chosen; the person switches to English and back in Settings › Account › Language, the choice is
kept on the account, and the converted areas (the shell, Settings › Account and Pinned) read in Polish with Polish counts.
"""

from __future__ import annotations

import json
import re
import time
import unittest
import uuid

from playwright.sync_api import Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, UI_BROWSER, UPSTREAM, start_forwarder

PASSWORD = "one way to do each thing"
STAMP = int(time.time() * 1000)
ADA = {"name": "Ada Kowalska", "email": f"ada.lang+{STAMP}@example.test"}


class InterfaceLanguage(unittest.TestCase):
    pw = None
    browser = None

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        expect.set_options(timeout=10000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int = 200) -> dict:
        headers = {"origin": ORIGIN, "idempotency-key": str(uuid.uuid4())}
        if body is not None:
            headers["content-type"] = "application/json"
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers=headers, data=json.dumps(body) if body is not None else None)
        self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def language(self, page: Page) -> tuple[str, bool]:
        user = self.api(page, "GET", "/api/v1/me")["user"]
        return user["language"], user["languageAuto"]

    def test_a_polish_browser_gets_polish_and_the_person_can_choose(self) -> None:
        context = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block", viewport=DESKTOP)
        self.addCleanup(context.close)
        page = context.new_page()
        page.goto("/sign-up")
        # Before anyone has signed in the page already follows the browser (no stored language yet), and nothing needs a reload.
        expect(page.get_by_text("Załóż swoje konto we Flux")).to_be_visible()
        expect(page.locator("html")).to_have_attribute("lang", "pl")
        page.get_by_label("Imię i nazwisko").fill(ADA["name"])
        page.get_by_label("E-mail").fill(ADA["email"])
        page.get_by_label("Hasło").fill(PASSWORD)
        page.get_by_role("button", name="Załóż konto").click()

        # Nothing chosen: the shell follows the browser, and the account keeps the browser's language (so emails and push follow it too).
        expect(page.get_by_role("heading", level=1, name="Start")).to_be_visible()
        expect(page.locator("html")).to_have_attribute("lang", "pl")
        expect(page.get_by_role("navigation", name="Miejsca").get_by_role("link", name=re.compile("Moje zadania"))).to_be_visible()
        expect(page.get_by_role("button", name="Szukaj").first).to_be_visible()
        for _ in range(20):
            if self.language(page) == ("pl", True):
                break
            page.wait_for_timeout(250)
        self.assertEqual(self.language(page), ("pl", True))

        # Settings › Account › Language: the row says what is in use, and a plural reads like Polish (12 znaków).
        page.goto("/settings/account")
        expect(page.get_by_role("heading", name="Konto", exact=True)).to_be_visible()
        row = page.locator("li.sset-acct", has=page.get_by_text("Język", exact=True))
        expect(row).to_contain_text("Taki jak w tej przeglądarce (Polski)")
        page.locator("li.sset-acct", has=page.get_by_text("Hasło", exact=True)).get_by_role("button", name=re.compile("^Zmień")).click()
        expect(page.get_by_text("Co najmniej 12 znaków.")).to_be_visible()
        page.locator("li.sset-acct", has=page.get_by_text("Hasło", exact=True)).get_by_role("button", name=re.compile("^Anuluj")).click()

        # Choosing English applies at once and stays chosen, whatever the browser says.
        row.get_by_role("button", name=re.compile("^Zmień")).click()
        page.get_by_role("combobox", name="Język interfejsu").click()
        page.get_by_role("option", name="English").click()
        expect(page.get_by_role("heading", name="Account", exact=True)).to_be_visible()
        expect(page.locator("html")).to_have_attribute("lang", "en")
        expect(page.get_by_role("navigation", name="Places").get_by_role("link", name=re.compile("My tasks"))).to_be_visible()
        self.assertEqual(self.language(page), ("en", False))
        page.reload()
        expect(page.get_by_role("heading", name="Account", exact=True)).to_be_visible()

        # And back to Polish by name; the pinned messages of a space (the worked example) read in Polish too.
        row = page.locator("li.sset-acct", has=page.get_by_text("Language", exact=True))
        row.get_by_role("button", name=re.compile("^Change")).click()
        page.get_by_role("combobox", name="Interface language").click()
        page.get_by_role("option", name="Polski").click()
        expect(page.get_by_role("heading", name="Konto", exact=True)).to_be_visible()
        self.assertEqual(self.language(page), ("pl", False))

        workspace = self.api(page, "POST", "/api/v1/workspaces", {"name": "Riverside Makers"}, 201)["id"]
        project = self.api(page, "POST", f"/api/v1/workspaces/{workspace}/projects", {"name": "Community garden sensors", "visibility": "workspace"}, 201)["id"]
        conversation = self.api(page, "POST", f"/api/v1/projects/{project}/conversations", {"body": "Which supplier do we order the probes from?", "clientMessageId": str(uuid.uuid4())}, 201)
        self.api(page, "PUT", f"/api/v1/projects/{project}/pins/{conversation['messages'][0]['id']}", None, 200)
        page.goto(f"/projects/{project}")
        page.get_by_role("button", name=re.compile(r"^Przypięte wiadomości: 1")).click()
        panel = page.locator("[data-pins-panel]")
        expect(panel).to_be_visible()
        expect(page.get_by_role("heading", name="Przypięte · 1")).to_be_visible()
        expect(panel).to_contain_text("przypięte przez: Ada Kowalska (Ty)")
        expect(panel).to_contain_text("Wszyscy w tej przestrzeni to widzą. Najnowsze przypięcie jest pierwsze.")


if __name__ == "__main__":
    unittest.main()
