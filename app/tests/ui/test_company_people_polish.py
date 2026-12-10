"""#1586 part 2 (C-95): Settings > Company, the company's people, read in Polish in a Polish browser (the busiest screen of the people area).

Runs through scripts/check_ui.sh against the running Compose application, on the engine named by FLUX_UI_BROWSER (Chromium: one call).
Ada signs up in a Polish browser and starts a company; Kai and Lee have accounts and she adds them by address. The page reads in Polish
with Polish role words and a Polish plural in its "add" button, and nothing runs off a 390 px phone. Screenshots (people-pl-*.png)
go to FLUX_UI_SCREENSHOTS.
"""

from __future__ import annotations

import time
import unittest

from playwright.sync_api import Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, shot, start_forwarder

PASSWORD = "people before projects"
STAMP = int(time.time() * 1000)
COMPANY = "Riverside Makers"


class CompanyPeoplePolish(unittest.TestCase):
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

    def sign_up_in_polish(self, name: str, email: str) -> Page:
        context = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block", viewport=DESKTOP)
        self.addCleanup(context.close)
        page = context.new_page()
        page.goto("/sign-up")
        page.get_by_label("Imię i nazwisko").fill(name)
        page.get_by_label("E-mail").fill(email)
        page.get_by_label("Hasło").fill(PASSWORD)
        page.get_by_role("button", name="Załóż konto").click()
        expect(page.get_by_role("heading", level=1, name="Start")).to_be_visible()
        return page

    def test_the_companys_people_read_in_polish(self) -> None:
        kai = ("Kai Tanaka", f"kai.pl+{STAMP}@example.test")
        lee = ("Lee Harper", f"lee.pl+{STAMP}@example.test")
        for name, email in (kai, lee):  # accounts exist first, as people would create them at this Flux address
            context = self.browser.new_context(base_url=ORIGIN)
            self.addCleanup(context.close)
            signed = context.request.post("/api/auth/sign-up/email", data={"email": email, "password": PASSWORD, "name": name}, headers={"origin": ORIGIN})
            self.assertEqual(signed.status, 200, signed.text())
        ada = self.sign_up_in_polish("Ada Kowalska", f"ada.pl+{STAMP}@example.test")
        created = ada.request.post("/api/v1/workspaces", data={"name": COMPANY}, headers={"origin": ORIGIN})
        self.assertIn(created.status, (200, 201), created.text())
        workspace = created.json()["id"]
        for email, role in ((kai[1], "admin"), (lee[1], "guest")):
            added = ada.request.post(f"/api/v1/workspaces/{workspace}/members", data={"email": email, "role": role}, headers={"origin": ORIGIN})
            self.assertIn(added.status, (200, 201), added.text())

        ada.goto("/settings/company")
        expect(ada.get_by_text(f"Wszyscy z {COMPANY} pracują w jednym Flux.")).to_be_visible()
        people = ada.get_by_role("list", name=f"Osoby w {COMPANY}")
        expect(people).to_contain_text("Kai Tanaka")
        expect(people).to_contain_text("Lee Harper")
        expect(people.get_by_text("Gość").first).to_be_visible()
        invite = ada.get_by_role("button", name="Zaproś", exact=True)
        expect(invite).to_be_visible()
        invite.click()
        expect(ada.get_by_role("region", name="Zaproś osoby")).to_be_visible()
        shot(ada, "people-pl-1440")

        ada.set_viewport_size(PHONE)
        ada.goto("/settings/company")
        expect(ada.get_by_text(f"Wszyscy z {COMPANY} pracują w jednym Flux.")).to_be_visible()
        self.assertLessEqual(ada.evaluate("document.documentElement.scrollWidth"), PHONE["width"], "nothing runs off the phone's width")
        shot(ada, "people-pl-390")


if __name__ == "__main__":
    unittest.main()
