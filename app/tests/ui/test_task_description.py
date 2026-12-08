"""A task's description is Markdown, subtasks are added by hand, and the task panel's lines start where its labels do (#1671, #1670, #1653; C-81).

- The description is drawn as formatted text with its line breaks and the chips of a message, never as HTML (raw HTML shows as typed); a click on it,
  "Edit description" or "Add a description" opens the raw Markdown in a growing field; Esc cancels, Ctrl+Enter or leaving the field saves at the
  version the person saw, and a newer version is told as the title's is; 20,000 characters; the phone's sheet shows the first lines with "More";
  Create's Details is the same Markdown.
- "+ Add a subtask" makes subtasks with Enter and stays open; with none it is one quiet line; a subtask has no "Add a subtask" and a "Part of" row
  that opens the parent and sets or clears it; New › Task has "Part of"; the Undo of a subtask's creation takes it out of the list.
- "Undo task creation" and "Call" start at the left edge of the panel's labels (measured), in light and dark, on the computer and the phone.

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose application. Synthetic content only.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import time
import unittest
import urllib.parse
import uuid

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

from create_window import dialog, open_create as open_new, open_from_tasks, submit_button, title_field, window
from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, UI_BROWSER, shot, start_forwarder

PASSWORD = "descriptions are plain words"
STAMP = int(time.time() * 1000)
ADA = {"name": "Ada Lind", "email": f"ada.desc+{STAMP}@example.test"}
REDIRECT = "http://127.0.0.1:19737/callback"
PROBES = "Calibrate the soil probes"
MARKDOWN = (
    "## Steps\n"
    "First line of the plan\n"
    "Second line, **kept** apart\n"
    "\n"
    "- [ ] Order the probes (see #{other})\n"
    "- [x] Read the manual\n"
    "\n"
    "See [the guide](https://example.test/guide) and [[Soil notes]].\n"
    "\n"
    '<script>window.__pwned = 1</script><img src=x onerror="window.__pwned = 2">\n'
)
LONG = "\n\n".join(f"Paragraph {n}: the probes go ten centimetres deep, away from the drip line, and are read every morning." for n in range(1, 13))


class AgentClient:
    """Ada's external agent: a real OAuth bearer and MCP-over-HTTP calls (as test_scenarios.McpAgent), to make a task an agent created, whose creation
    its owner may undo."""

    def __init__(self, pw, owner, project_id: str) -> None:
        self.http = pw.request.new_context()
        self.project_id, self.calls = project_id, 0
        registered = owner.fetch(f"{ORIGIN}/api/v1/integration/oauth-clients", method="POST", headers={"origin": ORIGIN, "content-type": "application/json",
                                 "authorization": f"Bearer {os.environ['FLUX_FIXTURE_TOKEN']}"},
                                 data=json.dumps({"name": "Ada's Claude Code (fields test)", "redirectUris": [REDIRECT]}))
        assert registered.status == 201, registered.text()
        client = json.loads(registered.text())
        verifier = secrets.token_urlsafe(32)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        query = urllib.parse.urlencode({"client_id": client["clientId"], "redirect_uri": REDIRECT, "response_type": "code", "code_challenge": challenge,
                                        "code_challenge_method": "S256", "state": str(uuid.uuid4()), "scope": "offline_access", "resource": f"{ORIGIN}/mcp", "prompt": "consent"})
        start = owner.fetch(f"{ORIGIN}/api/auth/oauth2/authorize?{query}", headers={"origin": ORIGIN, "accept": "text/html"}, max_redirects=0)
        location = start.headers.get("location") if start.status == 302 else json.loads(start.text()).get("url")
        destination = urllib.parse.urlsplit(urllib.parse.urljoin(ORIGIN, location))
        consent = owner.fetch(f"{ORIGIN}/api/auth/oauth2/consent", method="POST", headers={"origin": ORIGIN, "content-type": "application/json"},
                              data=json.dumps({"accept": True, "oauth_query": destination.query}))
        assert consent.status == 200, consent.text()
        body = json.loads(consent.text())
        callback = urllib.parse.urlsplit(body.get("url") or body.get("redirect_uri"))
        code = urllib.parse.parse_qs(callback.query)["code"][0]
        token = self.http.post(f"{ORIGIN}/api/auth/oauth2/token", form={"grant_type": "authorization_code", "code": code, "redirect_uri": REDIRECT,
                                                                       "client_id": client["clientId"], "code_verifier": verifier})
        assert token.status == 200, token.text()
        self.bearer = json.loads(token.text())["access_token"]
        self.runtime = self.tool("flux_bootstrap", {"projectId": project_id, "clientSessionId": str(uuid.uuid4())})["runtime"]["id"]

    def tool(self, name: str, arguments: dict) -> dict:
        self.calls += 1
        response = self.http.post(f"{ORIGIN}/mcp", headers={
            "authorization": f"Bearer {self.bearer}", "content-type": "application/json", "accept": "application/json",
            "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name},
            data=json.dumps({"jsonrpc": "2.0", "id": self.calls, "method": "tools/call", "params": {"name": name, "arguments": arguments, "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": {"name": "flux-fields-test", "version": "1"},
                "io.modelcontextprotocol/clientCapabilities": {}}}}))
        assert response.status == 200, response.text()
        text = response.text()
        if "text/event-stream" in (response.headers.get("content-type") or ""):
            text = next(line[6:] for line in text.split("\n") if line.startswith("data: "))
        result = json.loads(text).get("result") or {}
        assert not result.get("isError"), text
        return json.loads(result["content"][0]["text"])


class TaskDescription(unittest.TestCase):
    """Tests run in name order and share one person, one space and their tasks."""

    maxDiff = None
    pw = None
    browser: Browser
    state: dict = {}
    ids: dict[str, str] = {}
    numbers: dict[str, int] = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        expect.set_options(timeout=8000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    # ---------------------------------------------------------------- helpers

    def context(self, *, phone: bool = False, dark: bool = False) -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "service_workers": "block"}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=DESKTOP, device_scale_factor=1)
        if self.state:
            options["storage_state"] = self.state
        context = self.browser.new_context(**options)
        self.addCleanup(context.close)
        return context

    def page(self, **kwargs) -> Page:
        page = self.context(**kwargs).new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None, headers: dict | None = None) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json", **(headers or {})},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def work(self, page: Page, key: str) -> dict:
        return self.api(page, "GET", f"/api/v1/work/{self.ids[key]}", status=200)

    def make(self, page: Page, key: str, body: dict) -> dict:
        task = self.api(page, "POST", f"/api/v1/projects/{self.ids['project']}/work", body, status=201)
        self.ids[key] = task["id"]
        self.numbers[key] = task["number"]
        return task

    def open_task(self, page: Page, key: str) -> None:
        page.goto(f"/projects/{self.ids['project']}/tasks?open=work:{self.ids[key]}")
        expect(page.locator("#details .details__title")).to_be_visible()

    def panel(self, page: Page):
        return page.locator("#details")

    def description(self, page: Page):
        return page.get_by_label("Task description, in Markdown")

    # ---------------------------------------------------------------- setup

    def test_01_a_person_with_a_space_and_tasks(self) -> None:
        page = self.page()
        page.goto("/sign-up")
        page.get_by_label("Name").fill(ADA["name"])
        page.get_by_label("Email").fill(ADA["email"])
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Create account").click()
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        type(self).state = page.context.storage_state()
        ws = self.api(page, "POST", "/api/v1/workspaces", {"name": "Garden Makers"}, status=201)
        project = self.api(page, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Soil sensors", "visibility": "restricted"}, status=201)
        type(self).ids = {"workspace": ws["id"], "project": project["id"]}
        type(self).numbers = {}
        self.make(page, "other", {"title": "Order the probes"})
        self.make(page, "marked", {"title": PROBES, "outcome": MARKDOWN.replace("{other}", str(self.numbers["other"]))})
        self.make(page, "bare", {"title": "Plan the beds"})
        self.make(page, "long", {"title": "Write the field guide", "outcome": LONG})
        self.make(page, "parent", {"title": "Build the weather station"})
        self.make(page, "elsewhere", {"title": "Replace the gateway antenna"})
        # A task the agent made: its owner may undo its creation, so the panel has "Undo task creation".
        agent = AgentClient(self.pw, page.context.request, project["id"])
        self.addCleanup(agent.http.dispose)
        made = agent.tool("flux_create_task", {"projectId": project["id"], "clientCommandId": str(uuid.uuid4()), "sources": [], "task": {"title": "Sketch the mast bracket"}})
        self.ids["agent"] = str(made["workId"])
        self.assertTrue(self.work(page, "agent")["creationUndo"]["eligible"], "an agent's unchanged task can be taken back")

    # ---------------------------------------------------------------- the description as Markdown

    def test_02_the_description_is_drawn_as_text_with_chips_and_never_as_html(self) -> None:
        page = self.page()
        self.open_task(page, "marked")
        text = self.panel(page).locator(".wd-desc__text .wd-desc__doc")
        expect(text).to_be_visible()
        # The Wiki's document renderer (#1663), its "##" under the panel's own h3 title and h4 sections.
        expect(text.locator("h5")).to_have_text("Steps")
        paragraph = text.locator("p").filter(has_text="First line of the plan")
        self.assertEqual(paragraph.locator("br").count(), 1, "the line break between the two lines is kept")
        self.assertIn("First line of the plan<br>Second line", paragraph.inner_html().replace("\n", ""))
        expect(paragraph.locator("strong")).to_have_text("kept")
        checks = text.locator("ul.doc-checks > li.doc-check")
        expect(checks).to_have_count(2)
        expect(checks.nth(0).locator(".doc-check__box")).to_have_attribute("aria-checked", "false")
        expect(checks.nth(1).locator(".doc-check__box")).to_have_attribute("aria-checked", "true")
        expect(checks.nth(0).locator(".ref-chip--task")).to_have_text(f"#{self.numbers['other']}")
        expect(text.locator(".ref-chip--wiki")).to_have_text("Soil notes")
        link = text.get_by_role("link", name="the guide")
        expect(link).to_have_attribute("href", "https://example.test/guide")
        expect(link).to_have_attribute("target", "_blank")
        self.assertIn("noopener", link.get_attribute("rel") or "")
        # Raw HTML is the text that was typed: no element, no handler, nothing that runs.
        self.assertIn('<script>window.__pwned = 1</script>', text.inner_text())
        self.assertIn('<img src=x onerror="window.__pwned = 2">', text.inner_text())
        self.assertEqual(text.locator("script, img, style, iframe, [onerror]").count(), 0)
        self.assertIsNone(page.evaluate("window.__pwned ?? null"))
        shot(page, "description-1440-light")

    def test_03_a_click_opens_the_raw_markdown_and_esc_leaves_it_as_it_was(self) -> None:
        page = self.page()
        self.open_task(page, "marked")
        before = self.work(page, "marked")
        self.panel(page).locator(".wd-desc__text .wd-desc__doc h5").click()
        field = self.description(page)
        expect(field).to_be_focused()
        self.assertEqual(field.input_value(), before["outcome"], "the raw Markdown, line breaks as typed")
        expect(field).to_have_attribute("maxlength", "20000")
        shot(page, "description-editing-1440-light")
        field.press("End")
        field.type(" and more words")
        page.keyboard.press("Escape")
        expect(field).to_have_count(0)
        after = self.work(page, "marked")
        self.assertEqual((after["outcome"], after["version"]), (before["outcome"], before["version"]), "Esc changes nothing")
        # A press on a link does what the link says, and does not open the field.
        self.panel(page).get_by_role("link", name="the guide").evaluate("(a) => a.addEventListener('click', (e) => e.preventDefault())")
        self.panel(page).get_by_role("link", name="the guide").click()
        expect(field).to_have_count(0)

    def test_04_ctrl_enter_and_leaving_the_field_save_at_the_version_the_person_saw(self) -> None:
        page = self.page()
        self.open_task(page, "bare")
        panel = self.panel(page)
        self.assertEqual(self.work(page, "bare")["outcome"], "")
        panel.get_by_role("button", name="Add a description").click()
        field = self.description(page)
        expect(field).to_be_focused()
        field.fill("First thought\nSecond **line**")
        field.press("Control+Enter")
        expect(field).to_have_count(0)
        saved = self.work(page, "bare")
        self.assertEqual(saved["outcome"], "First thought\nSecond **line**")
        expect(panel.locator(".wd-desc__text strong")).to_have_text("line")
        # Leaving the field saves too.
        panel.get_by_role("button", name="Edit description").click()
        self.description(page).fill("Left by clicking away")
        panel.locator(".wd__ref").click()
        expect(self.description(page)).to_have_count(0)
        self.assertEqual(self.work(page, "bare")["outcome"], "Left by clicking away")
        # Clearing it leaves the "Add a description" line.
        panel.get_by_role("button", name="Edit description").click()
        self.description(page).fill("")
        self.description(page).press("Control+Enter")
        expect(panel.get_by_role("button", name="Add a description")).to_be_visible()
        self.assertEqual(self.work(page, "bare")["outcome"], "")
        # The history says it changed, never what it said.
        entries = self.api(page, "GET", f"/api/v1/work/{self.ids['bare']}/activity", status=200)["items"]
        self.assertEqual([entry["kind"] for entry in entries[:3]], ["description"] * 3)
        self.assertNotIn("Left by clicking away", json.dumps(entries))

    def test_05_a_description_that_changed_meanwhile_is_told_and_the_text_typed_is_kept(self) -> None:
        page = self.page()
        self.open_task(page, "bare")
        panel = self.panel(page)
        panel.get_by_role("button", name="Add a description").click()
        field = self.description(page)
        field.fill("Mine, written while the other person wrote theirs")
        current = self.work(page, "bare")
        self.api(page, "PATCH", f"/api/v1/work/{self.ids['bare']}", {"outcome": "Theirs", "clientCommandId": str(uuid.uuid4())}, status=200,
                 headers={"If-Match": f'"{current["version"]}"'})
        expect(panel.get_by_text("The description changed while you were writing.")).to_be_visible()
        self.assertEqual(field.input_value(), "Mine, written while the other person wrote theirs", "what was typed stays")
        # Saving puts the typed text over it: the first try is told the version moved, the next saves.
        for _ in range(3):
            panel.get_by_role("button", name="Save", exact=True).click()
            try:
                expect(field).to_have_count(0, timeout=2500)
                break
            except AssertionError:
                continue
        expect(field).to_have_count(0)
        self.assertEqual(self.work(page, "bare")["outcome"], "Mine, written while the other person wrote theirs")

    def test_06_the_phone_shows_the_first_lines_with_more(self) -> None:
        page = self.page(phone=True)
        self.open_task(page, "long")
        panel = self.panel(page)
        text = panel.locator(".wd-desc__text")
        expect(text).to_have_class(re.compile(r"wd-desc__text--clamped"))
        more = panel.get_by_role("button", name="More", exact=True)
        expect(more).to_be_visible()
        short = text.evaluate("(el) => el.getBoundingClientRect().height")
        shot(page, "description-390-light")
        more.click()
        expect(panel.get_by_role("button", name="Less", exact=True)).to_be_visible()
        self.assertGreater(text.evaluate("(el) => el.getBoundingClientRect().height"), short * 2, "all of it once it is open")
        panel.get_by_role("button", name="Less", exact=True).click()
        expect(text).to_have_class(re.compile(r"wd-desc__text--clamped"))
        # The computer shows it whole, with no More.
        wide = self.page()
        self.open_task(wide, "long")
        expect(self.panel(wide).get_by_role("button", name="More", exact=True)).to_have_count(0)
        self.assertGreater(self.panel(wide).locator(".wd-desc__text").evaluate("(el) => el.getBoundingClientRect().height"), 300)
        # Editing on the phone is the same field.
        panel.get_by_role("button", name="Edit description").click()
        expect(self.description(page)).to_be_visible()
        self.description(page).press("Escape")

    def test_07_creates_details_is_the_same_markdown(self) -> None:
        page = self.page()
        page.goto(f"/projects/{self.ids['project']}/tasks")
        open_new(page)
        title_field(page).fill("Label the sample bags")
        details = window(page).get_by_label("Details", exact=True)
        details.fill("Use **waterproof** pens\nand one bag per bed")
        submit_button(page).click()
        expect(dialog(page)).to_have_count(0)
        expect(self.panel(page).locator(".wd-desc__text strong")).to_have_text("waterproof")
        listed = self.api(page, "GET", f"/api/v1/projects/{self.ids['project']}/work?limit=100", status=200)["items"]
        made = next(item for item in listed if item["title"] == "Label the sample bags")
        self.assertEqual(made["outcome"], "Use **waterproof** pens\nand one bag per bed")

    # ---------------------------------------------------------------- the panel's lines start at its labels

    def left_edges(self, page: Page, selector: str) -> dict:
        """Where the label column starts and where the content of the button under test starts (its icon or its words, whichever is leftmost)."""
        return page.evaluate("""(selector) => {
          const button = document.querySelector(selector);
          const label = document.querySelector('#details .wd-row dt');
          if (!button || !label) return null;
          let left = Infinity;
          const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            if (!walker.currentNode.textContent.trim()) continue;
            const range = document.createRange(); range.selectNodeContents(walker.currentNode);
            const box = range.getBoundingClientRect(); if (box.width) left = Math.min(left, box.left);
          }
          for (const icon of button.querySelectorAll('svg')) { const box = icon.getBoundingClientRect(); if (box.width) left = Math.min(left, box.left); }
          return { label: label.getBoundingClientRect().left, content: left };
        }""", selector)

    def test_08_undo_task_creation_and_call_start_where_the_labels_start(self) -> None:
        for dark in (False, True):
            for phone in (False, True):
                with self.subTest(dark=dark, phone=phone):
                    page = self.page(dark=dark, phone=phone)
                    # This stack has no media server, so no Call is drawn; the capability is said as a server with one would say it.
                    page.route("**/api/v1/live-sessions/capabilities", lambda route: route.fulfill(json={"status": "configured"}))
                    page.route(re.compile(r".*/api/v1/projects/[^/]+/live-sessions\?.*"), lambda route: route.fulfill(json={"items": [], "nextBefore": None}))
                    self.open_task(page, "agent")
                    panel = self.panel(page)
                    undo = panel.get_by_role("button", name="Undo task creation")
                    expect(undo).to_be_visible()
                    call = panel.locator(".lv-inline .ui-btn")
                    expect(call).to_be_visible()
                    for name, selector in (("Undo task creation", "#details .wd-undo .ui-btn"), ("Call", "#details .lv-inline .ui-btn")):
                        edges = self.left_edges(page, selector)
                        self.assertIsNotNone(edges, name)
                        self.assertAlmostEqual(edges["content"], edges["label"], delta=1.0, msg=f"{name} starts at the labels' left edge ({edges}; dark={dark}, phone={phone})")
                    shot(page, f"panel-lines-{'390' if phone else '1440'}-{'dark' if dark else 'light'}")

    # ---------------------------------------------------------------- subtasks

    def test_09_add_a_subtask_makes_one_with_enter_and_stays_open_for_the_next(self) -> None:
        page = self.page()
        self.open_task(page, "parent")
        panel = self.panel(page)
        section = panel.locator("[data-subtasks]")
        # With none, the section is one quiet line.
        expect(section.locator("h4")).to_have_count(0)
        expect(section.get_by_role("button", name="Add a subtask")).to_be_visible()
        shot(page, "subtasks-none-1440-light")
        section.get_by_role("button", name="Add a subtask").click()
        field = panel.get_by_label("New subtask title")
        expect(field).to_be_focused()
        for title in ("Mount the mast", "Fit the rain gauge", "Wire the sensors"):
            field.fill(title)
            field.press("Enter")
            expect(section.get_by_role("button", name=re.compile(re.escape(title)))).to_be_visible()
            expect(field).to_be_focused()
            self.assertEqual(field.input_value(), "", "the field is ready for the next one")
        expect(section.locator("h4")).to_have_text("Subtasks · 0 of 3 done")
        detail = self.work(page, "parent")
        self.assertEqual(detail["id"], self.ids["parent"])
        children = self.api(page, "GET", f"/api/v1/projects/{self.ids['project']}/work-objects/work/{self.ids['parent']}", status=200)["object"]["subtasks"]
        self.assertEqual([child["title"] for child in children], ["Mount the mast", "Fit the rain gauge", "Wire the sensors"])
        self.ids["child"] = children[0]["id"]
        self.numbers["child"] = children[0]["number"]
        shot(page, "subtasks-3-1440-light")
        # Esc closes the field; the line comes back.
        field.press("Escape")
        expect(field).to_have_count(0)
        expect(section.get_by_role("button", name="Add a subtask")).to_be_visible()
        # One of them done: "1 of 3 done".
        self.api(page, "PATCH", f"/api/v1/work/{self.ids['child']}", {"status": "done", "clientCommandId": str(uuid.uuid4())}, status=200,
                 headers={"If-Match": f'"{self.work(page, "child")["version"]}"'})
        page.reload()
        expect(self.panel(page).locator("[data-subtasks] h4")).to_have_text("Subtasks · 1 of 3 done")

    def test_10_a_subtask_has_part_of_and_no_add_a_subtask(self) -> None:
        page = self.page()
        self.open_task(page, "child")
        panel = self.panel(page)
        row = panel.locator(".wd-row").filter(has_text="Part of")
        expect(row).to_be_visible()
        expect(row).to_contain_text("Build the weather station")
        # The parent is said once, in its row: "Also linked" does not repeat it as a "part of" line.
        expect(panel.locator('section[aria-label="Also linked"]').filter(has_text="Build the weather station")).to_have_count(0)
        expect(panel.get_by_role("button", name="Add a subtask")).to_have_count(0)
        shot(page, "part-of-1440-light")
        # It sets another task as its parent ...
        row.get_by_role("button", name="Part of").click()
        page.get_by_role("menu", name="Part of").get_by_role("menuitemradio", name=re.compile(re.escape(self.title_of("elsewhere")))).click()
        expect(row).to_contain_text("Replace the gateway antenna")
        parent = self.api(page, "GET", f"/api/v1/projects/{self.ids['project']}/work-objects/work/{self.ids['child']}", status=200)["object"]["parent"]
        self.assertEqual(parent["id"], self.ids["elsewhere"])
        # ... and clears it: it is a task of its own again.
        row.get_by_role("button", name="Part of").click()
        page.get_by_role("menu", name="Part of").get_by_role("menuitemradio", name=re.compile("Not part of a task")).click()
        expect(panel.locator(".wd-row").filter(has_text="Part of")).to_have_count(0)
        expect(panel.get_by_role("button", name="Add a subtask")).to_be_visible()
        self.assertNotIn("parent", self.api(page, "GET", f"/api/v1/projects/{self.ids['project']}/work-objects/work/{self.ids['child']}", status=200)["object"])

    def title_of(self, key: str) -> str:
        return {"elsewhere": "Replace the gateway antenna", "parent": "Build the weather station"}[key]

    def test_11_the_server_refuses_a_second_level_and_changes_nothing(self) -> None:
        """A task with subtasks cannot become one (one level): the server refuses and the subtasks stay."""
        page = self.page()
        self.open_task(page, "elsewhere")
        panel = self.panel(page)
        # Give the task a subtask, then try to make it a subtask of another task by the API: the server refuses and nothing changes.
        sub = self.api(page, "POST", f"/api/v1/projects/{self.ids['project']}/work", {"title": "Order a spare antenna", "parentId": self.ids["elsewhere"]}, status=201)
        refused = page.request.fetch(f"{ORIGIN}/api/v1/work/{self.ids['elsewhere']}", method="PATCH", headers={"origin": ORIGIN, "content-type": "application/json",
                                     "If-Match": f'"{self.work(page, "elsewhere")["version"]}"'}, data=json.dumps({"parentId": self.ids["parent"], "clientCommandId": str(uuid.uuid4())}))
        self.assertEqual((refused.status, json.loads(refused.text())["code"]), (422, "TASK_SUBTASK_DEPTH"))
        expect(panel.locator("[data-subtasks]").get_by_role("button", name=re.compile("Order a spare antenna"))).to_be_visible()
        self.assertEqual(self.api(page, "GET", f"/api/v1/work/{sub['id']}", status=200)["title"], "Order a spare antenna")

    def test_12_new_task_has_part_of_and_the_undo_of_a_subtask_takes_it_out_of_the_list(self) -> None:
        page = self.page()
        page.goto(f"/projects/{self.ids['project']}/tasks")
        open_new(page)
        title_field(page).fill("Level the weather station base")
        win = window(page)
        win.get_by_role("button", name="+ Part of a task").click()
        win.get_by_label("Search tasks").fill("weather")
        win.locator(".create__result").filter(has_text="Build the weather station").click()
        expect(win.locator(".create__chip--link").filter(has_text="Build the weather station")).to_be_visible()
        shot(page, "create-part-of-1440-light")
        submit_button(page).click()
        expect(dialog(page)).to_have_count(0)
        listed = self.api(page, "GET", f"/api/v1/projects/{self.ids['project']}/work?limit=100", status=200)["items"]
        made = next(item for item in listed if item["title"] == "Level the weather station base")
        parent = self.api(page, "GET", f"/api/v1/projects/{self.ids['project']}/work-objects/work/{made['id']}", status=200)["object"]["parent"]
        self.assertEqual(parent["id"], self.ids["parent"])
        # The panel of the new subtask shows its parent; its toast offers Undo, and Undo takes it out of the parent's list.
        expect(self.panel(page).locator(".wd-row").filter(has_text="Part of")).to_contain_text("Build the weather station")
        self.open_task(page, "parent")
        section = self.panel(page).locator("[data-subtasks]")
        expect(section.get_by_role("button", name=re.compile("Level the weather station base"))).to_be_visible()
        section.get_by_role("button", name="Add a subtask").click()
        field = self.panel(page).get_by_label("New subtask title")
        field.fill("Made by mistake")
        field.press("Enter")
        expect(section.get_by_role("button", name=re.compile("Made by mistake"))).to_be_visible()
        page.locator(".ui-toast").filter(has_text=re.compile(r"Task #\d+ created")).last.get_by_role("button", name=re.compile(r"^Undo")).click()
        expect(section.get_by_role("button", name=re.compile("Made by mistake"))).to_have_count(0)
        expect(section.get_by_role("button", name=re.compile("Level the weather station base"))).to_be_visible()

    def test_13_the_panel_and_create_in_light_and_dark_on_the_computer_and_the_phone(self) -> None:
        """Screenshots for the review: the description, the subtasks, Part of and Create's Part of in each of the four looks."""
        self.make(self.page(), "atlas", {"title": "Check the gateway firmware", "parentId": self.ids["parent"]})
        for dark in (False, True):
            for phone in (False, True):
                with self.subTest(dark=dark, phone=phone):
                    page = self.page(dark=dark, phone=phone)
                    look = f"{'390' if phone else '1440'}-{'dark' if dark else 'light'}"
                    self.open_task(page, "marked")
                    expect(self.panel(page).locator(".wd-desc__text")).to_be_visible()
                    shot(page, f"description-{look}")
                    self.open_task(page, "parent")
                    section = self.panel(page).locator("[data-subtasks]")
                    section.scroll_into_view_if_needed()
                    expect(section.locator("h4")).to_be_visible()
                    shot(page, f"subtasks-{look}")
                    self.open_task(page, "atlas")
                    row = self.panel(page).locator(".wd-row").filter(has_text="Part of")
                    row.scroll_into_view_if_needed()
                    expect(row).to_be_visible()
                    shot(page, f"part-of-{look}")
                    page.goto(f"/projects/{self.ids['project']}/tasks")
                    open_from_tasks(page)
                    title_field(page).fill("Level the weather station base")
                    window(page).get_by_role("button", name="+ Part of a task").click()
                    window(page).get_by_label("Search tasks").fill("weather")
                    window(page).locator(".create__result").filter(has_text="Build the weather station").click()
                    expect(window(page).locator(".create__chip--link").filter(has_text="Build the weather station")).to_be_visible()
                    shot(page, f"create-part-of-{look}")
                    page.keyboard.press("Escape")


    def test_14_a_description_nested_thousands_deep_still_opens(self) -> None:
        """20,000 characters of `>` or `- ` nest thousands of levels deep: the panel still opens, with the first levels drawn and the rest as typed."""
        page = self.page()
        self.make(page, "quoted", {"title": "Quoted all the way down", "outcome": ">" * 19_980 + " the bottom"})
        self.make(page, "listed", {"title": "Listed all the way down", "outcome": "- " * 9_990 + "the bottom"})
        for key in ("quoted", "listed"):
            with self.subTest(key=key):
                self.open_task(page, key)
                text = self.panel(page).locator(".wd-desc__text .wd-desc__doc")
                expect(text).to_be_visible()
                expect(text).to_contain_text("the bottom")
                depth = text.evaluate("(el) => { let d = 0; for (let n = el; n.firstElementChild; n = n.firstElementChild) d++; return d; }")
                self.assertLess(depth, 60, "a few levels are drawn as elements, the rest is the text as typed")
                expect(self.panel(page).get_by_role("button", name="Edit description")).to_be_visible()


if __name__ == "__main__":
    unittest.main()
