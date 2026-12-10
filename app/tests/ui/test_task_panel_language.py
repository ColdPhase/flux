"""#1586 part 2 (C-95): the task panel speaks Polish, and Unblock still moves focus to Status (it is found by its field, not its label)."""
from __future__ import annotations

import json
import re
import time
import unittest
import uuid

from playwright.sync_api import Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UI_BROWSER, UPSTREAM, shot, start_forwarder

PASSWORD = "one way to do each thing"
ADA = {"name": "Ada Kowalska", "email": f"ada.panel+{int(time.time() * 1000)}@example.test"}


class TaskPanelLanguage(unittest.TestCase):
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

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int = 200, version: int | None = None) -> dict:
        headers = {"origin": ORIGIN, "idempotency-key": str(uuid.uuid4())}
        if version is not None:
            headers["if-match"] = f'"{version}"'
        if body is not None:
            headers["content-type"] = "application/json"
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers=headers, data=json.dumps(body) if body is not None else None)
        self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def test_a_blocked_task_reads_in_polish_and_unblock_keeps_the_focus_on_status(self) -> None:
        context = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block", viewport=PHONE, device_scale_factor=2, is_mobile=True, has_touch=True)
        self.addCleanup(context.close)
        page = context.new_page()
        page.goto("/sign-up")
        page.get_by_label("Imię i nazwisko").fill(ADA["name"])
        page.get_by_label("E-mail").fill(ADA["email"])
        page.get_by_label("Hasło").fill(PASSWORD)
        page.get_by_role("button", name="Załóż konto").click()
        expect(page.get_by_role("heading", level=1, name="Start")).to_be_visible()

        workspace = self.api(page, "POST", "/api/v1/workspaces", {"name": "Riverside Makers"}, 201)["id"]
        project = self.api(page, "POST", f"/api/v1/workspaces/{workspace}/projects", {"name": "Community garden sensors", "visibility": "workspace"}, 201)["id"]
        task = self.api(page, "POST", f"/api/v1/projects/{project}/work", {"title": "Order seals", "status": "blocked", "blocker": "Waiting for the bracket", "priority": "urgent", "dueOn": "2031-03-14"}, 201)

        page.goto(f"/projects/{project}/tasks?open=work:{task['id']}")
        panel = page.locator("#details")
        expect(panel.locator(".wd")).to_be_visible()
        for word in ("Właściciele", "Bez właściciela", "Termin", "Priorytet", "Pilny", "Odblokuj", "Przypomnij mi", "Nie ustawiono", "utworzył(a) zadanie"):
            expect(panel).to_contain_text(re.compile(re.escape(word)))
        shot(page, "l2a-panel-pl-390")

        panel.get_by_role("button", name="Odblokuj").click()
        expect(panel.locator('[data-field="status"] .wd-state')).to_be_focused()
        expect(panel.locator('[data-field="status"] .wd-state')).to_contain_text("W toku")
        # The activity line about what was just done is third person with the founder's "(a)" (2026-12-10).
        expect(panel.locator(".wd-act__line").last).to_contain_text("oznaczył(a) jako w toku")

    def test_the_history_of_an_owner_a_label_a_checklist_and_a_parent_reads_in_polish(self) -> None:
        """The activity lines nobody saw live yet (L2f): who owns it, labels, checklist, priority, due day, title and parent, third person with "(a)"."""
        context = self.browser.new_context(base_url=ORIGIN, locale="pl-PL", service_workers="block", viewport=DESKTOP)
        self.addCleanup(context.close)
        page = context.new_page()
        page.goto("/sign-up")
        page.get_by_label("Imię i nazwisko").fill("Ola Nowak")
        page.get_by_label("E-mail").fill(f"ola.history+{int(time.time() * 1000)}@example.test")
        page.get_by_label("Hasło").fill(PASSWORD)
        page.get_by_role("button", name="Załóż konto").click()
        expect(page.get_by_role("heading", level=1, name="Start")).to_be_visible()
        me = self.api(page, "GET", "/api/v1/me")["user"]["id"]
        workspace = self.api(page, "POST", "/api/v1/workspaces", {"name": "Riverside Makers"}, 201)["id"]
        project = self.api(page, "POST", f"/api/v1/workspaces/{workspace}/projects", {"name": "Community garden sensors", "visibility": "workspace"}, 201)["id"]
        parent = self.api(page, "POST", f"/api/v1/projects/{project}/work", {"title": "Build the weather station"}, 201)
        task = self.api(page, "POST", f"/api/v1/projects/{project}/work", {"title": "Order seals"}, 201)
        label = self.api(page, "POST", f"/api/v1/projects/{project}/labels", {"name": "Hardware", "colour": "teal"}, 201)
        task = self.api(page, "PATCH", f"/api/v1/work/{task['id']}", {"owners": [{"kind": "human", "id": me}], "labelIds": [label["id"]], "priority": "high", "dueOn": "2031-03-14"}, version=task["version"])
        task = self.api(page, "PATCH", f"/api/v1/work/{task['id']}", {"title": "Order the seals", "parentId": parent["id"]}, version=task["version"])
        item = self.api(page, "POST", f"/api/v1/work/{task['id']}/checklist", {"text": "Measure the bracket"}, 200)
        item = self.api(page, "POST", f"/api/v1/work/{task['id']}/checklist", {"text": "Pick the rubber"}, 200)
        first = item["checklist"][0]["id"]
        self.api(page, "PATCH", f"/api/v1/work/{task['id']}/checklist/{first}", {"done": True})

        page.goto(f"/projects/{project}/tasks?open=work:{task['id']}")
        panel = page.locator("#details")
        expect(panel.locator(".wd")).to_be_visible()
        lines = panel.locator(".wd-act__line")
        for said in ("dołączył(a) do właścicieli", "dodał(a) etykietę: Hardware", "ustawił(a) priorytet: Wysoki", "ustawił(a) termin na",
                     "zmienił(a) nazwę na „Order the seals”", "dodał(a) to zadanie do: ", "dodał(a) „Measure the bracket” do listy kontrolnej",
                     "zaznaczył(a) „Measure the bracket”"):
            expect(lines.filter(has_text=said).first, said).to_be_visible()
        self.assertNotRegex(" ".join(lines.all_inner_texts()), r"\b(added|ticked|renamed|became|set the)\b")
        expect(panel.get_by_placeholder("Napisz o tym zadaniu…")).to_be_visible()
        shot(page, "l2f-panel-pl-1440")
        page.set_viewport_size(PHONE)
        expect(panel.locator(".wd")).to_be_visible()
        shot(page, "l2f-panel-pl-390")


if __name__ == "__main__":
    unittest.main()
