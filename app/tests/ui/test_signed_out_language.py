"""#1586 part 2 (C-95): the sign-in, sign-up and password-reset pages run before anyone has a stored language, so they follow the browser.

Runs through scripts/check_ui.sh against the running Compose application, on the engine named by FLUX_UI_BROWSER (Chromium: one call).
A Polish browser reads them in Polish and an English browser in English; moving between them is the app's own navigation (the page is not
reloaded, a marker set on the window survives), and a refusal is worded in the page's language.
"""

from __future__ import annotations

import re
import unittest

from playwright.sync_api import expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, UI_BROWSER, UPSTREAM, start_forwarder


class SignedOutLanguage(unittest.TestCase):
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

    def test_a_polish_browser_reads_the_signed_out_pages_in_polish_without_a_reload(self) -> None:
        context = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block", viewport=DESKTOP)
        self.addCleanup(context.close)
        page = context.new_page()
        page.goto("/sign-in")
        expect(page.locator("html")).to_have_attribute("lang", "pl")
        expect(page.get_by_role("button", name="Zaloguj się", exact=True)).to_be_visible()
        expect(page.get_by_label("Hasło")).to_be_visible()
        page.evaluate("window.__signedOutMarker = 1")

        # A refusal is worded in the page's language.
        page.get_by_label("E-mail").fill("nobody@example.test")
        page.get_by_label("Hasło").fill("not the password at all")
        page.get_by_role("button", name="Zaloguj się", exact=True).click()
        expect(page.get_by_text("Ten e-mail i hasło nie pasują do żadnego konta.")).to_be_visible()

        # The page's own links: forgot password, then back, then sign up. Each is read in Polish and none reloads the page.
        page.get_by_role("link", name="Nie pamiętasz hasła?").click()
        expect(page).to_have_url(re.compile(r"/forgot-password"))
        expect(page.get_by_text(re.compile("Zresetuj hasło|Reset hasła e-mailem nie jest skonfigurowany"))).to_be_visible()
        page.go_back()
        expect(page.get_by_role("button", name="Zaloguj się", exact=True)).to_be_visible()
        page.get_by_role("link", name="Załóż konto").click()
        expect(page).to_have_url(re.compile(r"/sign-up"))
        expect(page.get_by_text("Załóż swoje konto we Flux")).to_be_visible()
        expect(page.get_by_label("Imię i nazwisko")).to_be_visible()
        expect(page.get_by_text("Co najmniej 12 znaków.", exact=False)).to_be_visible()
        self.assertEqual(page.evaluate("window.__signedOutMarker"), 1, "the page was not reloaded on the way")

    def test_an_english_browser_reads_them_in_english(self) -> None:
        context = self.browser.new_context(base_url=ORIGIN, locale="en-US", service_workers="block", viewport=DESKTOP)
        self.addCleanup(context.close)
        page = context.new_page()
        page.goto("/sign-in")
        expect(page.locator("html")).to_have_attribute("lang", "en")
        expect(page.get_by_role("button", name="Sign in", exact=True)).to_be_visible()
        page.get_by_role("link", name="Create an account").click()
        expect(page.get_by_text("Create your Flux account")).to_be_visible()


if __name__ == "__main__":
    unittest.main()
