"""Menus and Search show what README §4 and §7 draw (UI audit P3 batch #1376).

- ⌘K with an empty field lists the places last opened ("My tasks", not "Home · Tasks") and Go to Inbox; no assistant row, no sidebar toggle;
- a space's ⋯ has no row for the sidebar (and no key hint);
- a map's old address (My map, a space's map, a map or a thought) is the one "not available" page since C-75 removed the map (#1688);
- the Inbox's ⋯ is there on every Inbox address, an open item or a missing one included.
"""

from __future__ import annotations

import re
import time
import unittest
import uuid

from playwright.sync_api import Browser, Page, expect, sync_playwright

from test_app_shell import ORIGIN, PHONE, UI_BROWSER, UPSTREAM, start_forwarder

PASSWORD = "a long passphrase for the menu checks"
EMAIL = f"ada.m+{int(time.time() * 1000)}@example.test"
ZERO = "00000000-0000-4000-8000-000000000000"


class MenuDepartures(unittest.TestCase):
    pw = None
    browser: Browser
    state: dict = {}
    project = ""

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        expect.set_options(timeout=10000)
        context = cls.browser.new_context(service_workers="block", base_url=ORIGIN)
        response = context.request.post("/api/auth/sign-up/email", data={"email": EMAIL, "password": PASSWORD, "name": "Ada Kowalska"}, headers={"origin": ORIGIN})
        assert response.status == 200, response.text()
        headers = {"origin": ORIGIN, "idempotency-key": str(uuid.uuid4())}
        workspace = context.request.post("/api/v1/workspaces", data={"name": "Menus"}, headers=headers).json()["id"]
        cls.project = context.request.post(f"/api/v1/workspaces/{workspace}/projects", data={"name": "Community garden sensors", "visibility": "workspace"},
                                           headers={**headers, "idempotency-key": str(uuid.uuid4())}).json()["id"]
        cls.state = context.storage_state()
        context.close()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def page(self) -> Page:
        context = self.browser.new_context(service_workers="block", base_url=ORIGIN, storage_state=self.state, viewport={"width": 1440, "height": 900})
        self.addCleanup(context.close)
        return context.new_page()

    def test_01_the_empty_command_k_lists_places_and_go_to_inbox_only(self) -> None:
        page = self.page()
        page.goto("/tasks")
        expect(page.get_by_role("heading", name="My tasks").first).to_be_visible()
        page.goto("/")
        expect(page.get_by_role("heading", name="Home", level=1)).to_be_visible()
        page.get_by_role("complementary", name="Sidebar").get_by_role("button", name="Search", exact=True).click()
        palette = page.get_by_role("dialog", name="Search", exact=True)
        expect(palette.get_by_role("option", name="Go to Inbox", exact=True)).to_be_visible()
        expect(palette.get_by_role("option", name="My tasks", exact=True)).to_be_visible()
        for name in (re.compile("Ask my assistant"), re.compile("the sidebar$"), re.compile("Home · Tasks")):
            expect(palette.get_by_role("option", name=name)).to_have_count(0)

    def test_02_a_spaces_more_has_no_sidebar_row(self) -> None:
        page = self.page()
        page.goto(f"/projects/{self.project}")
        page.locator("header.top").get_by_role("button", name="More", exact=True).click()
        menu = page.get_by_role("menu", name="More")
        expect(menu.get_by_role("menuitem", name="Settings")).to_be_visible()
        expect(menu.get_by_role("menuitem", name=re.compile("details", re.I))).to_have_count(0)  # a space has no panel of its own (#1419)
        expect(menu.get_by_role("menuitem", name=re.compile("the sidebar"))).to_have_count(0)
        expect(menu.locator("kbd")).to_have_count(0)

    def test_03_an_old_map_address_is_the_not_available_page_on_the_computer_and_the_phone(self) -> None:
        """C-75 (#1688): nothing answers to a map's address any more; the page says so calmly, with the way Home, and the shell stays."""
        addresses = ("/map", f"/map/{ZERO}", f"/map/{ZERO}#thought-{ZERO}", f"/projects/{self.project}/map", f"/projects/{self.project}/map/{ZERO}")
        page = self.page()
        for path in addresses:
            page.goto(path)
            expect(page.get_by_role("heading", name="This page doesn’t exist")).to_be_visible()
            expect(page.get_by_role("link", name="Go to Home")).to_be_visible()
            expect(page.get_by_role("complementary", name="Sidebar").get_by_role("link", name="My map")).to_have_count(0)
            expect(page.locator(".sk-canvas, .sk-node")).to_have_count(0)
        context = self.browser.new_context(service_workers="block", base_url=ORIGIN, storage_state=self.state, viewport=PHONE, is_mobile=True, has_touch=True)
        self.addCleanup(context.close)
        phone = context.new_page()
        for path in (addresses[0], addresses[-1]):
            phone.goto(path)
            expect(phone.get_by_role("heading", name="This page doesn’t exist")).to_be_visible()
            expect(phone.get_by_role("link", name="Go to Home")).to_be_visible()

    def test_04_the_inbox_more_is_on_every_inbox_address(self) -> None:
        page = self.page()
        for path in ("/inbox", f"/inbox/{ZERO}"):
            page.goto(path)
            expect(page.locator("header.top").get_by_role("button", name="More", exact=True)).to_be_visible()


if __name__ == "__main__":
    unittest.main()
