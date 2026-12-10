"""#1586 part 2 (C-95): the AI areas speak Polish (Connect AI, the keys, Your agents, the local app page).

Runs through scripts/check_ui.sh against the running Compose application, on the engine named by FLUX_UI_BROWSER. A Polish browser gets
Polish on Settings › Agents (Connect AI, Your agents), in the Connect AI window and its API key step, and on the page of the person's own
Claude Code or Codex; the English wording is the source and stays covered by the other AI modules.
"""

from __future__ import annotations

import re
import time
import unittest

from playwright.sync_api import Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, shot as save_shot, start_forwarder

PASSWORD = "one way to do each thing"
STAMP = int(time.time() * 1000)


def shot(page: Page, name: str) -> None:
    save_shot(page, name if UI_BROWSER == "chromium" else f"{name}-{UI_BROWSER}")


class PolishAiAndAgents(unittest.TestCase):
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

    def page(self, viewport: dict, name: str) -> Page:
        context = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block", viewport=viewport)
        self.addCleanup(context.close)
        page = context.new_page()
        page.goto("/sign-up")
        page.get_by_label("Imię i nazwisko").fill("Ada Kowalska")
        page.get_by_label("E-mail").fill(f"ada.ai.{name}+{STAMP}@example.test")
        page.get_by_label("Hasło").fill(PASSWORD)
        page.get_by_role("button", name="Załóż konto").click()
        expect(page.get_by_role("heading", level=1, name="Start")).to_be_visible()
        return page

    def settings(self, page: Page) -> None:
        page.goto("/settings/agents")
        expect(page.get_by_role("heading", name="Połącz AI", exact=True)).to_be_visible()
        expect(page.get_by_text("Połącz AI, za które płacisz.").first).to_be_visible()
        expect(page.get_by_text("Nic nie jest jeszcze połączone.")).to_be_visible()

    def window(self, page: Page, name: str) -> None:
        """The Connect AI window and its API key step read in Polish; the key form keeps its fields and hints."""
        page.locator(".cai__empty").get_by_role("button", name="Połącz AI").click()
        dialog = page.get_by_role("dialog", name="Połącz swoje AI")
        expect(dialog).to_be_visible()
        expect(dialog.get_by_role("button", name="Anuluj")).to_be_visible()
        key = dialog.locator("label[data-choice=api_key]")
        if key.count():
            expect(key).to_contain_text("Klucz API")
            expect(key).to_contain_text("jeden dzienny budżet")
            key.click()
            dialog.get_by_role("button", name="Dalej").click()
            expect(dialog.get_by_role("heading", name="Użyj klucza API")).to_be_visible()
            expect(dialog.get_by_label("Dostawca").first).to_be_visible()
            expect(dialog.get_by_text("Dzienny budżet: 5.00 USD")).to_be_visible()
            dialog.get_by_role("button", name="Więcej ustawień").click()
            expect(dialog.get_by_label("Dzienny budżet (USD)")).to_be_visible()
            expect(dialog.get_by_text("Gdy ta kwota się wyczerpie, Twoi agenci zatrzymają się do końca dnia.")).to_be_visible()
        shot(page, name)
        dialog.get_by_role("button", name="Anuluj").click()
        expect(dialog).to_have_count(0)

    def test_a_polish_person_reads_the_ai_pages_in_polish_on_a_computer(self) -> None:
        page = self.page(DESKTOP, "desk")
        self.settings(page)
        expect(page.get_by_role("heading", name="Twoi agenci", exact=True)).to_be_visible()
        self.window(page, "polish-ai-agents-desktop-1440")
        page.goto("/settings/agents/connect")
        expect(page.get_by_role("heading", name="Claude Code, Codex lub inna aplikacja na Twoim komputerze")).to_be_visible()
        expect(page.get_by_text("Nic nie jest jeszcze połączone. Dodaj Flux do aplikacji, której używasz, poniżej; zapyta Cię raz.")).to_be_visible()
        expect(page.get_by_role("heading", name="Połącz to z Flux")).to_be_visible()
        expect(page.get_by_role("tab", name="Inna aplikacja")).to_be_visible()
        page.get_by_role("tab", name="Codex").click()
        expect(page.get_by_role("heading", name="Dodaj Flux do Codex")).to_be_visible()
        expect(page.get_by_text(re.compile("^Pokaż polecenie$"))).to_be_visible()

    def test_a_polish_person_reads_the_ai_pages_in_polish_on_a_phone(self) -> None:
        page = self.page(PHONE, "phone")
        self.settings(page)
        self.window(page, "polish-ai-agents-phone-390")
        scroll = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
        self.assertLessEqual(scroll, 1, "no sideways scroll on the phone")


if __name__ == "__main__":
    unittest.main()
