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

from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, press_shortcut, shot, start_forwarder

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

        # The Tasks board and its toolbar (L2b): the four states, the controls and a card's due day read in Polish; the List's counts are Polish plurals.
        label = self.api(page, "POST", f"/api/v1/projects/{project}/labels", {"name": "Hardware", "colour": "teal"}, 201)
        made: dict[str, dict] = {}
        for title, more in (("Sweep the dock", {"priority": "urgent", "labelIds": [label["id"]], "dueOn": "2031-03-14"}), ("Check the pump", {"status": "in_progress"}), ("Order seals", {"status": "blocked", "blocker": "Waiting for the supplier"}), ("Sand the hull", {})):
            made[title] = self.api(page, "POST", f"/api/v1/projects/{project}/work", {"title": title, **({"repeat": {"unit": "day", "every": 3}} if title == "Sweep the dock" else {}), **more}, 201)
        # What a card counts (#1696): subtasks Done of all, the discussion's messages (Polish plurals: 1, 2 and 5) and ↻.
        self.api(page, "POST", f"/api/v1/projects/{project}/work", {"title": "Rinse the filter", "parentId": made["Sweep the dock"]["id"]}, 201)
        self.api(page, "POST", f"/api/v1/projects/{project}/work", {"title": "Dry the filter", "parentId": made["Sweep the dock"]["id"], "status": "done"}, 201)
        for title, lines in (("Sweep the dock", 2), ("Check the pump", 1), ("Sand the hull", 5)):
            for number in range(lines):
                self.api(page, "POST", f"/api/v1/work/{made[title]['id']}/discussion", {"body": f"Note {number + 1}", "clientMessageId": str(uuid.uuid4())}, 201)
        page.goto(f"/projects/{project}/tasks")
        for column in ("Do zrobienia", "W toku", "Zablokowane", "Zrobione"):
            expect(page.get_by_role("heading", name=column, exact=True)).to_be_visible()
        toolbar = page.locator(".tb-bar")
        expect(toolbar.get_by_role("button", name="Nowe zadanie", exact=True)).to_be_visible()
        expect(toolbar.get_by_label("Szukaj zadań")).to_be_visible()
        expect(toolbar.get_by_role("button", name="Moje", exact=True)).to_be_visible()
        expect(toolbar.get_by_role("button", name=re.compile(r"^Widok: Tablica"))).to_be_visible()
        expect(page.locator(".tb-card", has_text="Sweep the dock")).to_contain_text("Termin: 14 mar 2031")
        sweep = page.locator(".tb-card", has_text="Sweep the dock")
        expect(sweep.locator(".sub-count")).to_contain_text("Podzadania: zrobione 1 z 2")
        expect(sweep.locator(".msg-count")).to_contain_text("2 wiadomości w dyskusji")
        expect(sweep.locator(".rpt-mark")).to_contain_text("Powtarza się:")
        expect(page.locator(".tb-card", has_text="Check the pump").locator(".msg-count")).to_contain_text("1 wiadomość w dyskusji")
        expect(page.locator(".tb-card", has_text="Sand the hull").locator(".msg-count")).to_contain_text("5 wiadomości w dyskusji")
        shot(page, "l2b-tasks-pl-1440")
        toolbar.get_by_role("button", name="Filtr", exact=True).click()
        expect(page.get_by_role("dialog", name="Filtr")).to_contain_text("Po terminie")
        page.keyboard.press("Escape")
        toolbar.get_by_role("button", name=re.compile(r"^Widok: Tablica")).click()
        page.get_by_role("radio", name="Lista", exact=True).click()
        expect(page.get_by_text("Brak zadań")).to_have_count(0)
        expect(page.locator(".ws-group__h", has_text="Do zrobienia")).to_be_visible()
        phone = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block", viewport=PHONE, device_scale_factor=2, is_mobile=True, has_touch=True, storage_state=context.storage_state())
        self.addCleanup(phone.close)
        small = phone.new_page()
        small.goto(f"/projects/{project}/tasks?view=board")
        expect(small.get_by_role("tab", name=re.compile(r"^Do zrobienia")).first).to_be_visible()
        expect(small.locator(".tb-card", has_text="Sweep the dock")).to_contain_text("Termin: 14 mar 2031")
        shot(small, "l2b-tasks-pl-390")

        # The space's line under its name and a thread's head count in Polish plurals (#1809): 1 osoba, 2 osoby; 3 odpowiedzi.
        small.goto(f"/projects/{project}")
        expect(small.locator(".phead__sub")).to_have_text("1 osoba")
        colleague = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block")
        self.addCleanup(colleague.close)
        other = f"jan.lang+{STAMP}@example.test"
        signed_up = colleague.request.post("/api/auth/sign-up/email", data={"name": "Jan Nowak", "email": other, "password": PASSWORD}, headers={"origin": ORIGIN})
        self.assertEqual(signed_up.status, 200, signed_up.text())
        self.api(page, "POST", f"/api/v1/workspaces/{workspace}/members", {"email": other, "role": "member"}, 201)
        for number in range(3):
            self.api(page, "POST", f"/api/v1/conversations/{conversation['id']}/messages", {"body": f"Reply {number + 1}", "clientMessageId": str(uuid.uuid4())}, 201)
        small.reload()
        expect(small.locator(".phead__sub")).to_have_text("2 osoby")
        small.goto(f"/projects/{project}/tasks")
        expect(small.locator(".phead__sub")).to_have_text("2 osoby")
        small.goto(f"/projects/{project}")
        small.locator(".convo-replies__open", has_text="3 odpowiedzi").click()
        expect(small.locator("#details-meta")).to_have_text("3 odpowiedzi")
        shot(small, "1809-thread-pl-390")
        page.goto(f"/projects/{project}")
        page.locator(".convo-replies__open", has_text="3 odpowiedzi").click()
        expect(page.locator("#details-meta")).to_have_text("3 odpowiedzi")

    def test_a_polish_browser_opens_the_create_window_with_c_and_makes_a_task(self) -> None:
        """The Create window (L2e): `C` opens it in Polish on a computer, its tabs, fields and footer are Polish, and a task made in it is stored;
        the phone's "+" opens the same window as a sheet."""
        context = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", timezone_id="Europe/Warsaw", service_workers="block", viewport=DESKTOP)
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto("/sign-up")
        page.get_by_label("Imię i nazwisko").fill("Ada Kowalska")
        page.get_by_label("E-mail").fill(f"ada.create+{STAMP}@example.test")
        page.get_by_label("Hasło").fill(PASSWORD)
        page.get_by_role("button", name="Załóż konto").click()
        expect(page.get_by_role("heading", level=1, name="Start")).to_be_visible()
        workspace = self.api(page, "POST", "/api/v1/workspaces", {"name": "Ogrody"}, 201)["id"]
        project = self.api(page, "POST", f"/api/v1/workspaces/{workspace}/projects", {"name": "Ogród społeczny", "visibility": "workspace"}, 201)["id"]
        page.goto(f"/projects/{project}")
        expect(page.get_by_role("heading", level=1, name="Ogród społeczny")).to_be_visible()
        page.wait_for_timeout(300)  # the shortcut is bound once the place is shown
        press_shortcut(page, "c")
        window = page.get_by_role("dialog", name="Nowe zadanie")
        expect(window).to_be_visible()
        tabs = window.get_by_role("tablist", name="Utwórz")
        for name in ("Zadanie", "Decyzja", "Strona", "Przestrzeń"):
            expect(tabs.get_by_role("tab", name=name, exact=True)).to_be_visible()
        title = window.get_by_label("Tytuł", exact=True)
        expect(title).to_have_attribute("placeholder", "Co trzeba zrobić?")
        expect(window.get_by_role("button", name=re.compile(r"^Utwórz zadanie"))).to_be_visible()
        expect(window.get_by_text("Trafia do Zadań i do rozmowy")).to_be_visible()
        shot(page, "l2e-create-pl-1440")
        tabs.get_by_role("tab", name="Decyzja", exact=True).click()
        decision = page.get_by_role("dialog", name="Nowa decyzja")
        expect(decision.get_by_role("button", name=re.compile(r"^Zaproponuj decyzję"))).to_be_visible()
        decision.get_by_role("tablist", name="Utwórz").get_by_role("tab", name="Zadanie", exact=True).click()
        expect(window).to_be_visible()
        window.get_by_label("Tytuł", exact=True).fill("Skalibrować czujniki gleby")
        window.get_by_role("button", name=re.compile(r"^Utwórz zadanie")).click()
        expect(window).to_have_count(0)
        stored = [item["title"] for item in self.api(page, "GET", f"/api/v1/projects/{project}/work?limit=100")["items"]]
        self.assertIn("Skalibrować czujniki gleby", stored)

        # The phone: the dock's "+" opens the same window as a sheet.
        phone = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", timezone_id="Europe/Warsaw", service_workers="block", viewport=PHONE,
                                         is_mobile=True, has_touch=True, storage_state=context.storage_state())
        self.addCleanup(phone.close)
        small = phone.new_page()
        small.on("pageerror", lambda error: errors.append(str(error)))
        small.goto(f"/projects/{project}/tasks")
        small.get_by_role("button", name="Utwórz", exact=True).click()
        sheet = small.get_by_role("dialog", name="Nowe zadanie")
        expect(sheet).to_be_visible()
        expect(sheet.get_by_role("button", name=re.compile(r"^Utwórz zadanie"))).to_be_visible()
        shot(small, "l2e-create-pl-390")
        self.assertEqual(errors, [], "no uncaught page errors")


if __name__ == "__main__":
    unittest.main()
