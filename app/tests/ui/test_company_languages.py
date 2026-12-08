"""Settings › Company › Languages (C-84, #1586): the owner's ordered list, its menus and Add a language, and what the others see.

Real accounts through the running Compose app (scripts/check_ui.sh), in the engine FLUX_UI_BROWSER names. The UI stack's worker does not
read scans (FLUX_FILE_OCR is off there), so the list's real answer says only what search does; the states of text in scans (a pack that
downloads, one that failed, the size an Add downloads) are one stubbed answer of the page, as the rest of the page stays real. The list is
the whole Flux's: it is back at Polish and English when the module ends.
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
from test_settings import assert_touch_target

PASSWORD = "a calm list of languages"
STAMP = int(time.time() * 1000)
UI_BROWSER = os.environ.get("FLUX_UI_BROWSER", "chromium")
if UI_BROWSER not in ("chromium", "webkit"):
    raise ValueError(f"FLUX_UI_BROWSER must be chromium or webkit, got {UI_BROWSER!r}")
LANGUAGES_PATH = re.compile(r".*/api/v1/workspaces/[0-9a-f-]{36}/languages$")


class CompanyLanguages(unittest.TestCase):
    browser: Browser
    states: dict[str, dict] = {}
    ids: dict[str, str] = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        print(f"ACTUAL_UI_ENGINE={cls.browser.browser_type.name}")
        expect.set_options(timeout=10000)

    @classmethod
    def tearDownClass(cls) -> None:
        if "owner" in cls.states:
            context = cls.browser.new_context(base_url=ORIGIN, service_workers="block", storage_state=cls.states["owner"])
            context.request.fetch(f"{ORIGIN}/api/v1/workspaces/{cls.ids['company']}/languages", method="PUT",
                                  headers={"origin": ORIGIN, "content-type": "application/json"}, data=json.dumps({"languages": ["pl", "en"]}))
            context.close()
        cls.browser.close()
        cls.pw.stop()

    # ---------------------------------------------------------------- helpers

    def page(self, who: str, *, viewport: dict | None = None, scheme: str = "light") -> Page:
        mobile = viewport == PHONE
        context = self.browser.new_context(base_url=ORIGIN, color_scheme=scheme, locale="en-GB", timezone_id="Europe/Warsaw", service_workers="block",
                                           viewport=viewport or DESKTOP, device_scale_factor=1, has_touch=mobile, is_mobile=mobile,
                                           storage_state=self.states[who])
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None):
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json", "idempotency-key": str(uuid.uuid4())},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        text = response.text()
        return json.loads(text) if text else None

    def sign_up(self, key: str, name: str) -> str:
        email = f"{key}.languages+{STAMP}@example.test"
        context = self.browser.new_context(base_url=ORIGIN, service_workers="block", viewport=DESKTOP)
        page = context.new_page()
        page.goto("/sign-up")
        page.get_by_label("Name").fill(name)
        page.get_by_label("Email").fill(email)
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Create account").click()
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        type(self).states[key] = context.storage_state()
        context.close()
        return email

    def company(self) -> None:
        if "company" in self.ids:
            return
        self.sign_up("owner", "Oliwia Languages")
        member = self.sign_up("member", "Marek Languages")
        admin = self.sign_up("admin", "Ada Languages")
        page = self.page("owner")
        made = self.api(page, "POST", "/api/v1/workspaces", {"name": "Riverside Bakery"}, status=201)
        type(self).ids["company"] = made["id"]
        self.api(page, "POST", f"/api/v1/workspaces/{made['id']}/members", {"email": member, "role": "member"}, status=201)
        self.api(page, "POST", f"/api/v1/workspaces/{made['id']}/members", {"email": admin, "role": "admin"}, status=201)
        self.api(page, "PUT", f"/api/v1/workspaces/{made['id']}/languages", {"languages": ["pl", "en"]}, status=200)

    def section(self, page: Page):
        page.goto("/settings/company")
        section = page.locator("section[data-company-languages]")
        expect(section.get_by_role("heading", name="Languages")).to_be_visible()
        return section

    def order(self, section) -> list[str]:
        return section.get_by_role("list", name="The company’s languages").locator("li .people__who > b").all_inner_texts()

    # ---------------------------------------------------------------- the owner's list

    def test_01_the_owner_adds_moves_and_removes_a_language_and_the_order_sets_the_default(self) -> None:
        self.company()
        page = self.page("owner")
        section = self.section(page)
        rows = section.get_by_role("list", name="The company’s languages")
        expect(rows.locator("li")).to_have_count(2)
        expect(rows.locator("li").nth(0)).to_contain_text("Polski")
        expect(rows.locator("li").nth(0)).to_contain_text("Polish · Default · Ready")
        expect(rows.locator("li").nth(1)).to_contain_text("English · Ready")
        expect(section.get_by_text("Text in scans and photos isn’t read on this server.")).to_be_visible()
        expect(section.get_by_text("The languages your team works in. Search understands their word forms")).to_be_visible()

        # Add a language: a search field, the matching languages with what they give, and Add.
        section.get_by_role("button", name="Add a language").click()
        form = section.get_by_role("group", name="Add a language")
        field = form.get_by_role("searchbox", name="Search languages")
        expect(field).to_be_focused()
        field.fill("deutsch")
        option = form.locator("li[data-option='de']")
        expect(option).to_contain_text("Deutsch")
        expect(option).to_contain_text("German · Search: word forms")
        field.fill("ukr")
        expect(form.locator("li[data-option='uk']")).to_contain_text("Ukrainian · Search: basic (no word forms)")
        field.fill("chinese")
        expect(form.get_by_text("No language matches. Flux reads the languages written with spaces between words.")).to_be_visible()
        field.fill("Deu")
        form.get_by_role("button", name="Add German").click()
        expect(rows.locator("li")).to_have_count(3)
        self.assertEqual(self.order(section), ["Polski", "English", "Deutsch"])
        expect(section.get_by_role("status").filter(has_text="Deutsch added.")).to_be_attached()
        expect(field).to_be_focused()
        expect(form.locator("li[data-option='de']")).to_have_count(0)
        form.get_by_role("button", name="Close").click()
        expect(form).to_have_count(0)
        expect(section.get_by_role("button", name="Add a language")).to_be_focused()

        # The first row has no Move up, the last no Move down; a move keeps the focus on the row's ⋯ and says where it went.
        section.get_by_role("button", name="More for Polski").click()
        menu = page.get_by_role("menu", name="More for Polski")
        expect(menu.get_by_role("menuitem", name="Move up")).to_have_count(0)
        expect(menu.get_by_role("menuitem", name="Move down")).to_be_visible()
        page.keyboard.press("Escape")
        section.get_by_role("button", name="More for Deutsch").click()
        expect(page.get_by_role("menu", name="More for Deutsch").get_by_role("menuitem", name="Move down")).to_have_count(0)
        page.get_by_role("menu", name="More for Deutsch").get_by_role("menuitem", name="Move up").click()
        expect(section.get_by_role("button", name="More for Deutsch")).to_be_focused()
        expect(section.get_by_role("status").filter(has_text="Deutsch, moved to position 2 of 3")).to_be_attached()
        section.get_by_role("button", name="More for Deutsch").click()
        page.get_by_role("menu", name="More for Deutsch").get_by_role("menuitem", name="Move up").click()
        expect(rows.locator("li").nth(0)).to_contain_text("German · Default · Ready")
        self.assertEqual(self.order(section), ["Deutsch", "Polski", "English"])
        self.assertEqual([language["code"] for language in self.api(page, "GET", f"/api/v1/workspaces/{self.ids['company']}/languages", status=200)["languages"]],
                         ["de", "pl", "en"], "the order is saved")

        # Remove is at once, with Undo.
        section.get_by_role("button", name="More for Deutsch").click()
        page.get_by_role("menu", name="More for Deutsch").get_by_role("menuitem", name="Remove").click()
        expect(rows.locator("li")).to_have_count(2)
        expect(rows.locator("li").nth(0)).to_contain_text("Polish · Default · Ready")
        page.get_by_role("button", name="Undo").click()
        expect(rows.locator("li")).to_have_count(3)
        self.assertEqual(self.order(section), ["Deutsch", "Polski", "English"])
        section.get_by_role("button", name="More for Deutsch").click()
        page.get_by_role("menu", name="More for Deutsch").get_by_role("menuitem", name="Remove").click()
        expect(rows.locator("li")).to_have_count(2)
        self.assertEqual(self.order(section), ["Polski", "English"])
        page.reload()
        self.assertEqual(self.order(self.section(page)), ["Polski", "English"], "the list is the server's")

    def test_02_six_at_most_and_the_only_language_has_nothing_to_move_or_remove(self) -> None:
        self.company()
        page = self.page("owner")
        self.api(page, "PUT", f"/api/v1/workspaces/{self.ids['company']}/languages", {"languages": ["pl", "en", "de", "fr", "es", "it"]}, status=200)
        section = self.section(page)
        expect(section.get_by_text("Six languages at most. Remove one to add another.")).to_be_visible()
        expect(section.get_by_role("button", name="Add a language")).to_have_count(0)
        self.api(page, "PUT", f"/api/v1/workspaces/{self.ids['company']}/languages", {"languages": ["pl"]}, status=200)
        section = self.section(page)
        self.assertEqual(self.order(section), ["Polski"])
        expect(section.get_by_role("button", name="More for Polski")).to_have_count(0, timeout=2000)
        expect(section.get_by_role("list", name="The company’s languages").locator("li").nth(0)).to_contain_text("Polish · Default · Ready")
        self.api(page, "PUT", f"/api/v1/workspaces/{self.ids['company']}/languages", {"languages": ["pl", "en"]}, status=200)

    def test_03_an_admin_and_a_member_read_the_list_and_only_the_owner_changes_it(self) -> None:
        self.company()
        for who in ("admin", "member"):
            page = self.page(who)
            section = self.section(page)
            self.assertEqual(self.order(section), ["Polski", "English"])
            expect(section.get_by_text("Only the owner changes the languages.")).to_be_visible()
            expect(section.get_by_role("button", name=re.compile(r"^More for "))).to_have_count(0)
            expect(section.get_by_role("button", name="Add a language")).to_have_count(0)

    # ---------------------------------------------------------------- text in scans (a stubbed answer: the UI stack does not read scans)

    def stubbed(self, page: Page) -> None:
        real = self.api(page, "GET", f"/api/v1/workspaces/{self.ids['company']}/languages", status=200)
        options = [option for option in real["options"] if option["code"] not in ("vi", "cs")]
        vietnamese = next(option for option in real["options"] if option["code"] == "vi")
        czech = next(option for option in real["options"] if option["code"] == "cs")
        shown = {**real, "scansOn": True, "rereading": 214, "options": options,
                 "search": {"rebuilding": True, "done": 400, "total": 1000, "failed": None},
                 "languages": [{**language, "scans": "ready"} for language in real["languages"]] + [
                     {**vietnamese, "scans": "downloading", "downloadedBytes": 131072, "error": None, "packUrl": None, "pack": "vie"},
                     {**czech, "scans": "failed", "downloadedBytes": None, "error": "the server answered 404", "pack": "ces",
                      "packUrl": "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/ces.traineddata"}]}
        page.route(LANGUAGES_PATH, lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps(shown)) if route.request.method == "GET" else route.continue_())

    def test_04_downloads_failures_and_the_way_without_internet_are_said_on_the_row(self) -> None:
        self.company()
        for viewport, scheme, name in ((DESKTOP, "light", "computer-light"), (DESKTOP, "dark", "computer-dark"), (PHONE, "light", "phone-light"), (PHONE, "dark", "phone-dark")):
            page = self.page("owner", viewport=viewport, scheme=scheme)
            self.stubbed(page)
            section = self.section(page)
            rows = section.get_by_role("list", name="The company’s languages")
            expect(rows.locator("li[data-language='vi']")).to_contain_text("Tiếng Việt")
            expect(rows.locator("li[data-language='vi']")).to_contain_text("Vietnamese · Downloading… 0.5 MB, then reading 214 earlier pictures in the background")
            failed = rows.locator("li[data-language='cs']")
            expect(failed).to_contain_text("Czech · Text in scans couldn’t be downloaded (the server answered 404). Without internet: ./flux ocr-language add ces <file>, the file from https://raw.githubusercontent.com/")
            expect(failed.locator("code")).to_have_text("./flux ocr-language add ces <file>")
            expect(section.get_by_text("Search is learning the new languages: 40 %. It answers as before until then.")).to_be_visible()
            expect(section.get_by_role("button", name="Try again")).to_be_visible()
            if viewport == PHONE:
                assert_touch_target(self, page, section.get_by_role("button", name="More for Polski"))
            # The whole row stays inside the page, the address wrapping rather than widening it.
            width = page.evaluate("() => document.documentElement.scrollWidth")
            self.assertLessEqual(width, viewport["width"], f"{name}: nothing is wider than the page")
            section.scroll_into_view_if_needed()
            shot(page, f"company-languages-{name}")
            section.get_by_role("button", name="Add a language").click()
            form = section.get_by_role("group", name="Add a language")
            form.get_by_role("searchbox", name="Search languages").fill("sv")
            expect(form.locator("li[data-option='sv']")).to_contain_text("Swedish · Search: word forms · Text in scans: download 4.2 MB")
            form.get_by_role("searchbox", name="Search languages").fill("fr")
            expect(form.locator("li[data-option='fr']")).to_contain_text("French · Search: word forms · Text in scans: ready")
            form.scroll_into_view_if_needed()
            card, field_box = form.bounding_box(), form.get_by_role("searchbox", name="Search languages").bounding_box()
            self.assertGreaterEqual(field_box["x"] - card["x"], 12, f"{name}: the card keeps its padding around the field and the rows")
            shot(page, f"company-languages-add-{name}")

    def test_05_the_real_list_as_the_owner_and_as_a_member_sees_it(self) -> None:
        self.company()
        for who, viewport, scheme, name in (("owner", DESKTOP, "light", "owner-computer-light"), ("owner", PHONE, "dark", "owner-phone-dark"),
                                            ("member", DESKTOP, "dark", "member-computer-dark"), ("member", PHONE, "light", "member-phone-light")):
            page = self.page(who, viewport=viewport, scheme=scheme)
            section = self.section(page)
            expect(section.get_by_role("list", name="The company’s languages").locator("li")).to_have_count(2)
            expect(section.get_by_text("Polish · Default · Ready")).to_be_visible()
            width = page.evaluate("() => document.documentElement.scrollWidth")
            self.assertLessEqual(width, viewport["width"], f"{name}: nothing is wider than the page")
            section.scroll_into_view_if_needed()
            shot(page, f"company-languages-{name}")


if __name__ == "__main__":
    unittest.main()
