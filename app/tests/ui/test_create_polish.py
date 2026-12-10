"""#1586 part 2 (C-95), batch L2e: the Create window speaks the person's language.

Runs through scripts/check_ui.sh against the running Compose application (Chromium: one call). A person whose browser is Polish and who chose
nothing opens the Create window on a computer and on a phone-sized screen: its name, tabs, fields, footers and buttons are Polish, and the
Decision tab and the New task link pickers keep to it.
"""

from __future__ import annotations

import json
import re
import time
import unittest

from playwright.sync_api import Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder

PASSWORD = "one way to create"
EMAIL = f"ada.createpl+{int(time.time() * 1000)}@example.test"


class CreatePolish(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch()
        expect.set_options(timeout=10000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def api(self, page: Page, method: str, path: str, body: dict, status: int = 201) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json"}, data=json.dumps(body))
        self.assertEqual(response.status, status, response.text())
        return json.loads(response.text())

    def test_a_polish_browser_sees_the_create_window_in_polish(self) -> None:
        english = self.browser.new_context(base_url=ORIGIN, locale="en-GB", service_workers="block", viewport=DESKTOP)
        self.addCleanup(english.close)
        page = english.new_page()
        page.goto("/sign-up")
        page.get_by_label("Name").fill("Ada Kowalska")
        page.get_by_label("Email").fill(EMAIL)
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Create account").click()
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        workspace = self.api(page, "POST", "/api/v1/workspaces", {"name": "Ogrody"})
        self.api(page, "POST", f"/api/v1/workspaces/{workspace['id']}/projects", {"name": "Ogród społeczny", "visibility": "restricted"})
        state = english.storage_state()

        context = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block", viewport=DESKTOP, storage_state=state)
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto("/")
        expect(page.locator("html")).to_have_attribute("lang", "pl")
        page.keyboard.press("c")
        window = page.get_by_role("dialog", name="Nowe zadanie")
        expect(window).to_be_visible()
        tabs = window.get_by_role("tablist", name="Utwórz")
        for name in ("Zadanie", "Decyzja", "Strona", "Przestrzeń"):
            expect(tabs.get_by_role("tab", name=name, exact=True)).to_be_visible()
        expect(window.get_by_placeholder("Co trzeba zrobić?")).to_be_visible()
        expect(window.get_by_role("button", name=re.compile(r"^Utwórz zadanie"))).to_be_visible()
        expect(window.get_by_text("Trafia do Zadań i do rozmowy")).to_be_visible()
        expect(window.get_by_text("Właściciele", exact=True)).to_be_visible()
        window.get_by_placeholder("Co trzeba zrobić?").fill("Skalibrować czujniki gleby")
        window.get_by_role("button", name="+ Z wiadomości").click()
        expect(window.get_by_role("searchbox", name="Szukaj wiadomości")).to_be_visible()
        expect(window.get_by_text("Wpisz kilka słów z wiadomości.")).to_be_visible()
        shot(page, "l2e-create-pl-1440")
        window.get_by_role("button", name="+ Część zadania").click()
        expect(window.get_by_role("searchbox", name="Szukaj zadań")).to_be_visible()
        tabs.get_by_role("tab", name="Decyzja", exact=True).click()
        decision = page.get_by_role("dialog", name="Nowa decyzja")
        expect(decision.get_by_placeholder("Dlaczego (opcjonalnie)")).to_be_visible()
        expect(decision.get_by_role("button", name=re.compile(r"^Zaproponuj decyzję"))).to_be_visible()
        expect(decision.get_by_text("Ta decyzja zastępuje starszą…")).to_be_visible()
        decision.get_by_label("Decyzja", exact=True).fill("Czujniki co dwie godziny")
        decision.get_by_role("button", name=re.compile(r"^Zaproponuj decyzję")).click()
        expect(page.get_by_text("Decyzja zaproponowana")).to_be_visible()
        page.set_viewport_size(PHONE)
        page.keyboard.press("c")
        expect(page.get_by_role("dialog", name="Nowe zadanie")).to_be_visible()
        shot(page, "l2e-create-pl-390")
        self.assertEqual(errors, [], "no uncaught page errors")


if __name__ == "__main__":
    unittest.main()
