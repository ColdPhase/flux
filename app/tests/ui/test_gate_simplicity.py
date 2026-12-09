"""Release-gate simplicity fixes (#1424): the Tasks List's search filters (the map's checks went with the map, C-75 #1688).
(Home's single appearance is in test_home_final, the Company list's missing Delete in test_space_settings, Create's missing Status in
test_create_window.) Computer and phone, against the API. Screenshots (gate-*.png) go to FLUX_UI_SCREENSHOTS when set."""
from __future__ import annotations

import os
import unittest
import uuid

from playwright.sync_api import expect, sync_playwright

from test_app_shell import ORIGIN, PHONE, UPSTREAM, shot, start_forwarder

DESKTOP = {"width": 1440, "height": 900}
TASKS = ("Buy two level sensors", "Mesh in front of the diverter", "Paint the rain barrel")


class GateSimplicity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, os.environ.get("FLUX_UI_BROWSER", "chromium")).launch()
        expect.set_options(timeout=10000)
        context = cls.browser.new_context(service_workers="block", base_url=ORIGIN)
        response = context.request.post("/api/auth/sign-up/email", data={
            "name": "Ada Kowalska", "email": f"gate-{uuid.uuid4()}@example.test", "password": "one calm gate, fewer things"}, headers={"origin": ORIGIN})
        assert response.status == 200, response.text()
        cls.state = context.storage_state()
        cls.workspace = cls.api(context, "POST", "/api/v1/workspaces", {"name": "Riverside Makers"}, 201)["id"]
        cls.space = cls.api(context, "POST", f"/api/v1/workspaces/{cls.workspace}/projects", {"name": "Community garden sensors", "visibility": "restricted"}, 201)["id"]
        for title in TASKS:
            cls.api(context, "POST", f"/api/v1/projects/{cls.space}/work", {"title": title}, 201)
        context.close()

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    @staticmethod
    def api(context, method, path, body=None, status=200):
        response = context.request.fetch(path, method=method, data=body, headers={"origin": ORIGIN, "idempotency-key": str(uuid.uuid4())})
        assert response.status == status, f"{path}: {response.status} {response.text()}"
        return response.json() if response.text() else None

    def page(self, phone: bool = False):
        options = dict(viewport=PHONE, device_scale_factor=3, has_touch=True, is_mobile=True) if phone else dict(viewport=DESKTOP)
        context = self.browser.new_context(service_workers="block", base_url=ORIGIN, storage_state=self.state, locale="en-GB", **options)
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught browser errors"))
        page.api = lambda method, path, body=None, status=200: self.api(context, method, path, body, status)  # type: ignore[attr-defined]
        return page

    # ---------------------------------------------------------------- the Tasks List's search

    def test_06_search_tasks_filters_the_list_and_is_never_greyed(self):
        page = self.page()
        page.goto(f"/projects/{self.space}/tasks")
        page.get_by_role("radio", name="List", exact=True).click()
        search = page.get_by_role("searchbox", name="Search tasks")
        expect(page.locator(".ws-task")).to_have_count(len(TASKS))
        expect(search).to_be_enabled()
        expect(page.locator(".tb-search.is-dimmed")).to_have_count(0)
        expect(page.get_by_text("Search works on the board")).to_have_count(0)
        search.fill("mesh")
        expect(page.locator(".ws-task")).to_have_count(1)
        expect(page.locator(".ws-task")).to_contain_text("Mesh in front of the diverter")
        expect(page.get_by_role("status").filter(has_text="1 match")).to_contain_text("1 match · 3 tasks")
        shot(page, "gate-tasks-list-search")
        search.fill("#2")
        expect(page.locator(".ws-task")).to_have_count(1)
        search.fill("no such task")
        expect(page.locator(".ws-task")).to_have_count(0)
        expect(page.get_by_text("No task matches “no such task”.")).to_be_visible()
        page.get_by_role("button", name="Clear the search").click()
        expect(search).to_have_value("")
        expect(page.locator(".ws-task")).to_have_count(len(TASKS))
        # The same search follows the person to the Board and filters its cards.
        search.fill("paint")
        page.get_by_role("radio", name="Board", exact=True).click()
        expect(search).to_have_value("paint")
        expect(page.locator(".tb-card")).to_have_count(1)
        expect(page.locator(".tb-card")).to_contain_text("Paint the rain barrel")

    def test_07_the_phone_list_search_filters_too(self):
        page = self.page(phone=True)
        page.goto(f"/projects/{self.space}/tasks")
        page.get_by_role("radio", name="List", exact=True).tap()
        expect(page.locator(".ws-task")).to_have_count(len(TASKS))
        search = page.get_by_role("searchbox", name="Search tasks")
        expect(search).to_be_enabled()
        search.fill("barrel")
        expect(page.locator(".ws-task")).to_have_count(1)
        shot(page, "gate-tasks-list-search-phone")


if __name__ == "__main__":
    unittest.main()
