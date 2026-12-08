"""Browser tests for Connect AI in Settings › AI (#854, #843; F-036 CA-1 to CA-3; earlier F-022 T2, #277).

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose application
(composed with the TEST-ONLY anthropic-mock fixture key connection that test_personal_assistant uses; no
model is called). Settings › AI shows Connect AI first: one row per connection a person holds at the same time
(a Claude plan, a ChatGPT plan, API keys), each with one usage line and "Change" on the right; then the assistant,
which uses one of them; then their own agent app. The check stack runs without the agent runtime, so the plans are
rendered from a stubbed runtime status (wording and layout, not sign-in). Flux shows no limits of its own and never
offers to switch a connection. Details link there; the project Agents view shows each MCP entry; and a second member
never sees, or can change, the first member's connections, keys or the runtime.

Two members share one workspace: Ines (owner of an MCP connection and of the assistant) and Tom (nothing
connected, the no-AI journey).
"""

from __future__ import annotations

import json
import os
import re
import time
import unittest
from datetime import datetime, timedelta, timezone

from playwright.sync_api import Browser, BrowserContext, Locator, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder

UI_BROWSER = os.environ.get("FLUX_UI_BROWSER", "chromium")
if UI_BROWSER not in ("chromium", "webkit"):
    raise ValueError(f"FLUX_UI_BROWSER must be chromium or webkit, got {UI_BROWSER!r}")

PASSWORD = "one place for both ways"
STAMP = int(time.time() * 1000)
INES = {"name": "Ines Moreau", "email": f"ines.connect+{STAMP}@example.test"}
TOM = {"name": "Tom Reyes", "email": f"tom.connect+{STAMP}@example.test"}
CONNECTION = "Ines desk laptop"
KEY_NAME = "Ines lab key"
CLIENT_ROWS = "li[data-client]"  # the person's own Claude Code or Codex: one row each in the Connect AI card (F-026 §7, #1363)
# F-027 AST-10.2: words no Flux screen shows. "API" is allowed in "API key", "API keys", "API credits", and the
# payer labels "API billing" that the #277 change list names.
JARGON = re.compile(r"\b(scopes?|grants?|MCP|tokens?|capabilit(?:y|ies)|execut(?:e|ion)|runtimes?|transports?|OAuth|"
                    r"policy|policies|proposals?|payloads?|slots?|jobs?|reactions?|cron)\b|\bAPI\b(?!\s+(?:keys?|credits|billing)\b)", re.I)
# Words of a limit Flux would set itself, or of a switch to another payer; none may appear (#843, #854).
FLUX_LIMITS = re.compile(r"(?i)\b(runs? a day|requests? a day|per run|changes per run|per request|allowance|switch to|use another|instead)\b")
RUNTIME_ON = {"enabled": True, "clients": {"claude_code": "available", "codex": "available", "antigravity": "off"}, "commercialTerms": None,
              "idleReleaseDays": None, "pool": "available", "binding": None, "lastRelease": None,
              "connections": {"claude_code": None, "codex": None, "antigravity": None}}
SOON = (datetime.now(timezone.utc) + timedelta(hours=3)).isoformat().replace("+00:00", "Z")
LATER = (datetime.now(timezone.utc) + timedelta(days=3)).isoformat().replace("+00:00", "Z")


def usage(left: int | None, window: str | None = None, resets: str | None = None, reached: bool = False) -> dict:
    return {"leftPercent": left, "window": window, "resetsAt": resets, "limitReached": reached, "readAt": "2026-10-16T10:30:00.000Z"}


def signed_in(method: str, payer: str, auth: str, at: str, used: dict | None = None) -> dict:
    return {"state": "signed_in", "signInMethod": method, "authMethod": auth, "plan": None, "accountLabel": None,
            "signedInAt": at, "payer": payer, "accountChange": None, "signOut": None, "usage": used}


def runtime_signed_in(claude: dict | None, codex: dict | None) -> dict:
    """Both plans signed in (or one of them), with what each provider reported."""
    return {**RUNTIME_ON, "binding": {"state": "active", "boundAt": "2026-10-16T10:00:00.000Z", "lastUsedAt": None, "idleReleaseAt": None},
            "connections": {"claude_code": claude, "codex": codex}, "auth": {}}


CLAUDE = signed_in("claude_account", "claude_plan", "claude.ai", "2026-10-16T10:05:00.000Z")
CODEX = signed_in("device_code", "chatgpt_plan", "chatgpt", "2026-10-16T10:07:00.000Z", usage(48, "weekly", LATER))


class ConnectAiJourney(unittest.TestCase):
    """Tests run in name order and share two accounts and one project."""

    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    ids: dict[str, str] = {}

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

    def context(self, who: str | None, *, phone: bool = False) -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "service_workers": "block"}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=DESKTOP, device_scale_factor=1)
        if who and who in self.states:
            options["storage_state"] = self.states[who]
        context = self.browser.new_context(**options)
        self.addCleanup(context.close)
        return context

    def page(self, who: str | None, **kwargs) -> Page:
        page = self.context(who, **kwargs).new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None):
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json"},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def no_horizontal_scroll(self, page: Page) -> None:
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), page.evaluate("window.innerWidth"))

    def above(self, first, second) -> bool:
        a = first.bounding_box()
        b = second.bounding_box()
        self.assertIsNotNone(a, "first element is visible")
        self.assertIsNotNone(b, "second element is visible")
        return a["y"] < b["y"]

    def stub_runtime(self, page: Page, status: dict | None = None) -> None:
        """A stubbed runtime status (the check suite runs with it off); the sign-in pages are not read here."""
        page.route(re.compile(r".*/api/v1/agent-runtime$"), lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps(status or RUNTIME_ON)))

    def sections(self, page: Page) -> tuple[Locator, Locator, Locator]:
        """Connect AI, Your agents and the rows of the person's own Claude Code or Codex (inside Connect AI's card)."""
        return (page.get_by_role("region", name="Connect AI", exact=True), page.get_by_role("region", name="Your agents", exact=True),
                page.locator(CLIENT_ROWS))

    def assert_change_beside_the_text(self, row: Locator) -> None:
        """#854: "Change" sits on the right of its row, vertically centred, and never overlaps the name or the usage line."""
        geometry = row.evaluate("""row => {
          const box = (node) => { const r = node.getBoundingClientRect(); return {left: r.left, right: r.right, top: r.top, bottom: r.bottom}; };
          const change = row.querySelector('.cai__change');
          const texts = [...row.querySelectorAll('.sset-row__t, .cai__usage-text')].map((node) => {
            const range = document.createRange(); range.selectNodeContents(node);
            const rects = [...range.getClientRects()];
            return {right: Math.max(...rects.map((r) => r.right)), top: Math.min(...rects.map((r) => r.top)), bottom: Math.max(...rects.map((r) => r.bottom))};
          });
          return {row: box(row), change: box(change), texts};
        }""")
        change, row_box = geometry["change"], geometry["row"]
        for text in geometry["texts"]:
            self.assertLessEqual(text["right"], change["left"] - 4, f"the text ends before Change: {geometry}")
        self.assertLessEqual(row_box["right"] - change["right"], 24, f"Change is at the right of its row: {geometry}")
        middle = (row_box["top"] + row_box["bottom"]) / 2
        self.assertAlmostEqual((change["top"] + change["bottom"]) / 2, middle, delta=2, msg=f"Change is vertically centred: {geometry}")

    def test_01_two_members_one_connection(self) -> None:
        for key, person in (("ines", INES), ("tom", TOM)):
            page = self.page(None)
            page.goto("/sign-up")
            page.get_by_label("Name").fill(person["name"])
            page.get_by_label("Email").fill(person["email"])
            page.get_by_label("Password").fill(PASSWORD)
            page.get_by_role("button", name="Create account").click()
            expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
            type(self).states[key] = page.context.storage_state()
            person["id"] = self.api(page, "GET", "/api/v1/me", status=200)["user"]["id"]
        ines = self.page("ines")
        ws = self.api(ines, "POST", "/api/v1/workspaces", {"name": "Connect studio"}, status=201)
        self.api(ines, "POST", f"/api/v1/workspaces/{ws['id']}/members", {"email": TOM["email"], "role": "member"}, status=201)
        project = self.api(ines, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Two ways", "visibility": "workspace"}, status=201)
        agent = self.api(ines, "POST", f"/api/v1/workspaces/{ws['id']}/agents", {"name": "Ines's coding agent", "owner": "self"}, status=201)
        connection = self.api(ines, "POST", "/api/v1/integration/agent-connections", {"agentId": agent["id"],
                              "name": CONNECTION, "clientDesignation": "codex"}, status=201)
        type(self).ids = {"workspace": ws["id"], "project": project["id"], "agent": agent["id"], "connection": connection["id"]}

    def test_02_settings_ai_puts_connect_ai_first_then_the_assistant_and_the_agent_app(self) -> None:
        """#854 (mockup Main): with nothing connected yet, Connect AI opens its window with what this server offers. The check stack does not
        run the plans, so they are not listed at all, not as greyed rows (#1419); an API key is offered. The assistant and the agent app follow."""
        page = self.page("ines")
        page.goto("/settings/agents")
        expect(page.get_by_role("heading", level=2, name="AI", exact=True)).to_be_visible()
        connect, assistant, app = self.sections(page)
        expect(connect).to_contain_text("Connect the AI you pay for.")  # plain words, not engineer's (#1419 item 15)
        expect(connect.get_by_role("button", name="Connect another")).to_have_count(0)
        connect.get_by_role("button", name="Connect AI", exact=True).click()
        window = page.get_by_role("dialog", name="Connect your AI")
        expect(window).to_contain_text("Connect the AI you pay for.")
        expect(window).not_to_contain_text("each agent uses one")
        # Only what this server offers is listed (#1419): the plans it cannot run are not greyed rows, they are not there.
        for kind in ("claude_plan", "chatgpt_plan"):
            expect(window.locator(f"[data-choice={kind}]")).to_have_count(0)
        expect(window).not_to_contain_text("Not offered")
        api_key = window.locator("[data-choice=api_key]")
        expect(api_key).to_contain_text("API key")
        expect(api_key.locator("input")).to_be_checked()
        # #1363: the person's own Claude Code or Codex is the window's fourth choice, whatever the server runs.
        local = window.locator("[data-choice=local_client]")
        expect(local).to_contain_text("Claude Code or Codex on your computer")
        expect(local.locator("input")).to_be_enabled()
        window.get_by_role("button", name="Cancel").click()
        expect(window).to_have_count(0)
        # Opening Settings makes no agent: Assistant is made on the server when the person connects AI (#857), and this check stack's
        # fixture key is not a connection the person made.
        expect(assistant).to_contain_text("You have no agents. Make one with New agent.")
        expect(assistant.get_by_role("list", name="Your agents")).to_have_count(0)
        self.assertTrue(self.above(connect, assistant), "Connect AI comes first")
        # The person's own Claude Code or Codex is one row of Connect AI's card, as drawn (#1363): its name, what it is for, its tag ("Ask me first on" or "Ask me first off")
        # (a link to where it is changed) and Disconnect. No client guide with command-line words on this page.
        self.assertTrue(self.above(app.first, assistant), "the client's row is in Connect AI's card, above the agents")
        expect(app).to_have_count(1)
        expect(app.first).to_contain_text(CONNECTION)
        expect(app.first).to_contain_text("For code on your computer. Same rules as your agents.")
        expect(app.first.get_by_role("link")).to_have_attribute("href", "/settings/agents/connect")
        expect(app.first.get_by_role("button", name=re.compile("^Disconnect"))).to_be_visible()
        expect(page.locator(".pane-in")).not_to_contain_text("Local co-work")
        expect(page.locator(".pane-in")).not_to_contain_text("claude mcp add")
        for region in (connect, assistant):
            self.assertIsNone(FLUX_LIMITS.search(region.inner_text()), f"no Flux limit or switch: {region.inner_text()!r}")
        shot(page, "connect-ai-desktop-1440")
        # One mark for the app everywhere (F-026 §7, v0.2.1 UI audit P3 5): the terminal, in this row and on its own page; it is not an agent,
        # so never a Kreska or an agent's colour.
        mark = app.first.locator(".sset-row__ic svg").inner_html()
        expect(app.first.locator(".kreska")).to_have_count(0)
        page.goto("/settings/agents/connect")
        saved = page.locator(".connection__saved").filter(has_text=CONNECTION)
        expect(saved).to_have_count(1)
        expect(saved.locator(".kreska")).to_have_count(0)
        self.assertEqual(saved.locator(".connection__mark svg").inner_html(), mark)

    def test_03_phone_width_keeps_every_section_readable(self) -> None:
        page = self.page("ines", phone=True)
        page.goto("/settings/agents")
        connect, assistant, app = self.sections(page)
        expect(connect).to_be_visible()
        expect(assistant).to_be_visible()
        expect(app.first).to_be_visible()
        self.assertTrue(self.above(connect, assistant))
        self.no_horizontal_scroll(page)
        shot(page, "connect-ai-phone-390")
        page.goto("/settings")
        expect(page.get_by_role("link", name=re.compile("^AI\\b"))).to_have_attribute("href", "/settings/agents")
        self.no_horizontal_scroll(page)

    def test_05_no_ai_journey_nothing_connected(self) -> None:
        page = self.page("tom")
        page.goto("/settings/agents")
        connect, assistant, app = self.sections(page)
        expect(connect.locator("li[data-connection]")).to_have_count(0)
        expect(connect.get_by_role("button", name="Connect AI", exact=True)).to_be_visible()
        expect(assistant.get_by_role("list", name="Your agents")).to_have_count(0)
        expect(assistant).to_contain_text("You have no agents. Make one with New agent.")
        expect(app).to_have_count(0)
        expect(page.get_by_text("Your connected apps couldn’t be loaded")).to_have_count(0)

    def test_05a_a_full_load_lays_out_the_empty_cards_as_drawn(self) -> None:
        """Review of v0.2.1 (P2-2): a full load of Settings › AI (a typed address, a reload) loads the stylesheets in another order than
        in-app navigation. The cards' own layout must not depend on it: "Nothing is connected yet" is a flex row with Connect AI on its
        right, inside the card, and "Your agents" is a padded card, after the first load and after a reload alike."""
        page = self.page("tom")
        page.goto("/settings/agents")
        for load in ("first load", "reload"):
            if load == "reload":
                page.reload()
            connect, assistant, _ = self.sections(page)
            empty = connect.locator(".cai__empty")
            expect(empty).to_contain_text("Nothing is connected yet.")
            button = empty.get_by_role("button", name="Connect AI", exact=True)
            expect(button).to_be_visible()
            agents = assistant.locator(".agl__empty")
            expect(agents).to_contain_text("You have no agents.")
            css = lambda node: node.evaluate("e => { const s = getComputedStyle(e); return [s.display, s.paddingTop, s.paddingLeft]; }")
            self.assertEqual(css(empty), ["flex", "12px", "14px"], f"{load}: the Connect AI card is a padded row")
            self.assertEqual(css(agents), ["flex", "12px", "14px"], f"{load}: the Your agents card is padded")
            card, inside = empty.bounding_box(), button.bounding_box()
            self.assertGreaterEqual(inside["y"], card["y"] + 4, f"{load}: Connect AI is inside its card: {card} {inside}")
            self.assertLessEqual(inside["y"] + inside["height"], card["y"] + card["height"] - 4, f"{load}: Connect AI is inside its card: {card} {inside}")
            self.assertLessEqual(inside["x"] + inside["width"], card["x"] + card["width"] - 8, f"{load}: Connect AI is at the card's right: {card} {inside}")
            self.assertGreater(inside["x"], card["x"] + card["width"] / 2, f"{load}: Connect AI is on the right of the line: {card} {inside}")
            self.assertGreaterEqual(agents.bounding_box()["height"], 40, f"{load}: Your agents is a card, not a strip")

    def test_05b_the_lines_say_what_the_connections_give(self) -> None:
        """#1173: with nothing connected Connect AI says its rule once. A connection listed above that cannot run an agent (a plan to
        sign in to again, a key whose model has no known price) is not answered with "Connect AI first" below it."""
        page = self.page("tom")
        page.goto("/settings/agents")
        connect, _, _ = self.sections(page)
        expect(connect.locator(".cai__empty")).to_contain_text("Nothing is connected yet.")
        expect(connect).not_to_contain_text("several connections")
        self.assertEqual(connect.inner_text().count("Connect the AI you pay for."), 1, "the lead is said once")
        listed = self.page("tom")
        self.stub_runtime(listed, runtime_signed_in({**CLAUDE, "state": "sign_in_again"}, None))
        listed.route(re.compile(r".*/api/v1/personal-assistant/model$"), lambda route: route.fulfill(
            status=200, content_type="application/json", body=json.dumps({"current": None, "default": None, "groups": [], "saved": False})))
        listed.goto("/settings/agents")
        connect, assistant, _ = self.sections(listed)
        expect(connect.locator("li[data-connection=claude_plan]")).to_be_visible()
        expect(assistant).to_contain_text("None of your connections can run an agent yet. Your first agent, Assistant, appears once one can")
        expect(assistant).not_to_contain_text("Connect AI first")

    def test_06_a_second_agent_is_listed_in_settings_not_among_the_computer_apps(self) -> None:
        ines = self.page("ines")
        assistant = self.api(ines, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/agents", {"name": "Ines personal assistant", "owner": "self"}, status=201)
        type(self).ids["assistant_agent"] = assistant["id"]
        # #854: the model of a connection, Connect AI's default here (the TEST-ONLY fixture key); nothing else to agree to.
        choice = self.api(ines, "GET", "/api/v1/personal-assistant/model", status=200)
        self.assertIsNotNone(choice["default"])
        self.api(ines, "POST", "/api/v1/my-agents", {"agentId": assistant["id"], **choice["default"]}, status=201)
        # Settings lists the owner’s agents with their model (and the connection only with several); the app list holds only the computer's apps (#857).
        ines.goto("/settings/agents")
        _, section, app = self.sections(ines)
        expect(app).to_have_count(1)
        expect(section.get_by_role("list", name="Your agents")).to_contain_text("Ines personal assistant")
        # #1424: with one connection the agents just use it, so the list names the model and not the connection.
        expect(section).not_to_contain_text("Test fixture key")
        # #1173: the model line names Opus and the Claude limit only beside a Claude plan that offers Opus; an API key is not one.
        section.get_by_role("link", name=re.compile("Ines personal assistant")).click()
        ines.get_by_role("button", name="More settings").click()  # the Model is behind More (#1419)
        expect(ines.locator("#agent-model")).to_have_text("Model")
        plan = {"connection": "claude_plan", "account": "claude_plan", "label": "Claude plan", "company": "Claude",
                "options": [{"id": model, "name": name, "note": ""} for model, name in (("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku"))]}
        with_plan = json.dumps({**choice, "groups": [plan, *choice["groups"]]})
        ines.route(re.compile(r".*/api/v1/personal-assistant/model$"), lambda route: route.fulfill(status=200, content_type="application/json", body=with_plan))
        ines.reload()
        ines.get_by_role("button", name="More settings").click()
        expect(ines.locator("#agent-model")).to_have_text("Model · Opus thinks longest and uses your Claude limit fastest.")

    def test_07_a_second_member_never_sees_or_changes_the_first_members_connections(self) -> None:
        ines = self.page("ines")
        key = self.api(ines, "POST", "/api/v1/background-compute-connections", {"name": KEY_NAME, "provider": "anthropic", "model": "claude-sonnet-5",
                       "apiKey": f"sk-ant-api03-{'connect-ai-ui-key-' * 3}CA01", "dailyBudgetCents": 750, "timeZone": "Europe/Warsaw"}, status=201)
        type(self).ids["key"] = key["id"]
        tom = self.page("tom")
        # What Tom sees: his own page, not her agents or keys.
        tom.goto("/settings/agents")
        connect, assistant, app = self.sections(tom)
        expect(app).to_have_count(0)
        expect(assistant).not_to_contain_text("Ines")
        expect(assistant).not_to_contain_text("Assistant on")
        expect(connect).not_to_contain_text(KEY_NAME)
        expect(connect.locator("li[data-connection]")).to_have_count(0)
        # What Tom's API calls return and refuse.
        own = self.api(tom, "GET", "/api/v1/agent-connections", status=200)
        self.assertEqual([item for item in own if item["id"] == self.ids["connection"]], [])
        mine = {item["id"] for item in self.api(tom, "GET", "/api/v1/my-agents", status=200)["items"]}
        hers = {item["id"] for item in self.api(self.page("ines"), "GET", "/api/v1/my-agents", status=200)["items"]}
        self.assertTrue(hers and not (mine & hers), "Tom's agents are his own; none of Ines's")
        self.assertIsNone(self.api(tom, "GET", "/api/v1/personal-assistant", status=200)["enablement"], "Tom has no agent, and Ines's is never his")
        self.assertEqual([item for item in self.api(tom, "GET", "/api/v1/background-compute-connections", status=200) if item["id"] == key["id"]], [])
        changed = tom.request.fetch(f"{ORIGIN}/api/v1/background-compute-connections/{key['id']}", method="PATCH",
                                    headers={"origin": ORIGIN, "content-type": "application/json"}, data=json.dumps({"dailyBudgetCents": 100000}))
        self.assertIn(changed.status, (403, 404), changed.text())
        runtime = self.api(tom, "GET", "/api/v1/agent-runtime", status=200)
        self.assertIsNone(runtime.get("binding"))
        self.assertNotIn(INES["id"], json.dumps(runtime))
        revoke = tom.request.fetch(f"{ORIGIN}/api/v1/agent-connections/{self.ids['connection']}", method="DELETE", headers={"origin": ORIGIN})
        self.assertIn(revoke.status, (403, 404), revoke.text())
        # Control: the connection and the key are still Ines's and unchanged.
        live = [item for item in self.api(ines, "GET", "/api/v1/agent-connections", status=200) if item["id"] == self.ids["connection"]]
        self.assertEqual(len(live), 1)
        self.assertIsNone(live[0].get("revokedAt"))
        mine = [item for item in self.api(ines, "GET", "/api/v1/background-compute-connections", status=200) if item["id"] == key["id"]]
        self.assertEqual([item["dailyBudgetCents"] for item in mine], [750])

    def test_08_several_connections_side_by_side_each_with_one_usage_line(self) -> None:
        """#854 (mockups Main and ConnectAI): a Claude plan, a ChatGPT plan and an API key at the same time, in the order they were
        made. Each row: its name and state, one usage line (the provider's remaining usage, "Plan limits apply" when it reported
        none, or the key's daily budget) and "Change" on the right, vertically centred, never over the text."""
        for phone in (False, True):
            width = "phone-390" if phone else "desktop-1440"
            page = self.page("ines", phone=phone)
            self.stub_runtime(page, runtime_signed_in(CLAUDE, CODEX))
            page.goto("/settings/agents")
            connect, assistant, _ = self.sections(page)
            rows = connect.locator("li[data-connection]")
            expect(rows).to_have_count(3)
            expect(rows.nth(0)).to_have_attribute("data-connection", "claude_plan")
            expect(rows.nth(1)).to_have_attribute("data-connection", "chatgpt_plan")
            expect(rows.nth(2)).to_have_attribute("data-connection", "api_key")
            expect(rows.nth(0).locator(".sset-row__t")).to_have_text("Claude plan · Connected")
            expect(rows.nth(0).locator(".cai__usage-text")).to_have_text("Plan limits apply")
            expect(rows.nth(0).locator(".cai__bar")).to_have_count(0)
            expect(rows.nth(1).locator(".sset-row__t")).to_have_text("ChatGPT plan · Connected")
            expect(rows.nth(1).locator(".cai__usage-text")).to_have_text(re.compile(r"^48% of your weekly limit left · resets \S+"))
            expect(rows.nth(2).locator(".sset-row__t")).to_have_text(f"{KEY_NAME} · Connected")
            expect(rows.nth(2).locator(".cai__usage-text")).to_have_text("$0.00 of $7.50 today")
            for index, to in enumerate(("/settings/agents/claude-code", "/settings/agents/codex", f"/settings/ai-connections?key={self.ids['key']}")):
                change = rows.nth(index).get_by_role("link", name=re.compile("^Change "))
                expect(change).to_have_count(1)
                expect(change).to_have_attribute("href", to)
                self.assert_change_beside_the_text(rows.nth(index))
            # Nothing offers to move work to another connection, and no limit of Flux's own is shown.
            self.assertIsNone(FLUX_LIMITS.search(connect.inner_text()), connect.inner_text())
            expect(connect.get_by_role("button", name=re.compile("switch", re.I))).to_have_count(0)
            self.no_horizontal_scroll(page)
            shot(page, f"connect-ai-three-{width}")
            # "Connect another" offers only what is not connected yet: another API key.
            connect.get_by_role("button", name="Connect another").click()
            window = page.get_by_role("dialog", name="Connect your AI")
            # ... and the person's own Claude Code or Codex, which is no connection of Flux's (#1363).
            expect(window.locator("[data-choice]")).to_have_count(2)
            expect(window.locator("[data-choice=api_key] input")).to_be_checked()
            window.get_by_role("button", name="Cancel").click()
            expect(window).to_have_count(0)
            expect(connect.get_by_role("button", name="Connect another")).to_be_visible()
            page.context.close()

    def test_08d_connect_ai_is_one_window_in_steps(self) -> None:
        """#854 (the guide, mockup ConnectAI): choose, sign in, fail and enter a key in one window, without leaving Settings."""
        for phone in (False, True):
            page = self.page("tom", phone=phone)
            self.stub_runtime(page, RUNTIME_ON)
            page.route(re.compile(r".*/api/v1/agent-runtime/console$"), lambda route: route.fulfill(status=409, content_type="application/json",
                       body=json.dumps({"error": "Your runtime is busy with another sign-in", "code": "AGENT_RUNTIME_BUSY"})))
            page.goto("/settings/agents")
            connect, _, _ = self.sections(page)
            connect.get_by_role("button", name="Connect AI", exact=True).click()
            window = page.get_by_role("dialog", name="Connect your AI")
            expect(window.get_by_role("heading", name="Connect your AI")).to_be_visible()
            expect(window.locator("[data-choice]")).to_have_count(4)
            window.locator("[data-choice=claude_plan]").click()
            window.get_by_role("button", name="Continue").click()
            expect(window.get_by_role("heading", name="Couldn’t connect")).to_be_visible()
            expect(window.get_by_role("alert")).to_contain_text("busy")
            expect(window.get_by_role("button", name="Try again")).to_be_visible()
            shot(page, f"connect-ai-window-failed-{'phone' if phone else 'desktop'}")
            window.get_by_role("button", name="Use an API key").click()
            expect(window.get_by_role("heading", name="Use an API key")).to_be_visible()
            expect(window.get_by_label("Daily budget (USD)", exact=True)).to_have_value("5.00")
            expect(page).to_have_url(re.compile(r"/settings/agents$"))
            # #1424: the window's buttons keep their side from step to step: the secondary one, then the one primary, on the right.
            cancel, primary, frame = (window.get_by_role("button", name="Cancel").bounding_box(), window.get_by_role("button", name="Connect", exact=True).bounding_box(),
                                      window.bounding_box())
            self.assertLess(cancel["x"], primary["x"], "Cancel is left of Connect, as it is left of Continue")
            self.assertGreater(primary["x"] + primary["width"] / 2, frame["x"] + frame["width"] / 2, "the primary sits on the right, as Continue and Try again do")
            self.no_horizontal_scroll(page)
            # B-6: Cancel closes the window on this step too, as it does on the first; it does not go back one step.
            window.get_by_role("button", name="Cancel").click()
            expect(window).to_have_count(0)
            page.context.close()

    def test_08f_escape_closes_connect_ai_after_a_step_changed(self) -> None:
        """#910: the button that held focus goes with its step, and focus must stay in the window, or Escape reaches nothing."""
        for phone in (False, True):
            page = self.page("tom", phone=phone)
            self.stub_runtime(page, RUNTIME_ON)
            page.route(re.compile(r".*/api/v1/agent-runtime/console$"), lambda route: route.fulfill(status=409, content_type="application/json",
                       body=json.dumps({"error": "Your runtime is busy with another sign-in", "code": "AGENT_RUNTIME_BUSY"})))
            page.goto("/settings/agents")
            connect, _, _ = self.sections(page)
            window = page.get_by_role("dialog", name="Connect your AI")
            for choice, heading in (("claude_plan", "Couldn’t connect"), ("api_key", "Use an API key")):
                connect.get_by_role("button", name="Connect AI", exact=True).click()
                expect(window).to_be_visible()
                window.locator(f"[data-choice={choice}]").click()
                window.get_by_role("button", name="Continue").click()
                expect(window.get_by_role("heading", name=heading)).to_be_visible()
                self.assertTrue(page.evaluate("document.activeElement !== document.body && !!document.activeElement.closest('.cai-window, .ui-overlay')"),
                                f"focus is inside the window at {heading!r}")
                page.keyboard.press("Escape")
                expect(window).to_have_count(0)
            page.context.close()

    def test_08g_a_plan_that_is_not_ready_is_not_offered_and_a_busy_start_says_what_to_do(self) -> None:
        """#910: while the place to sign in is not ready (it is starting, or the host cannot run it), the plans say so and the sign-in
        is not offered; a sign-in that still fails because it is starting shows the server's words and who to ask."""
        starting = {**RUNTIME_ON, "pool": "starting"}
        page = self.page("tom")
        self.stub_runtime(page, starting)
        page.goto("/settings/agents")
        connect, _, _ = self.sections(page)
        connect.get_by_role("button", name="Connect AI", exact=True).click()
        window = page.get_by_role("dialog", name="Connect your AI")
        for plan in ("claude_plan", "chatgpt_plan"):
            expect(window.locator(f"[data-choice={plan}] input")).to_be_disabled()
            expect(window.locator(f"[data-choice={plan}]")).to_contain_text("Not ready yet. If this stays, ask whoever runs Flux.")
        expect(window.locator("[data-choice=api_key] input")).to_be_checked()
        window.get_by_role("button", name="Cancel").click()
        # Ready, but the start fails with the server's own words: they are shown, with who to ask when it stays.
        page.unroute(re.compile(r".*/api/v1/agent-runtime$"))
        self.stub_runtime(page, RUNTIME_ON)
        page.route(re.compile(r".*/api/v1/agent-runtime/console$"), lambda route: route.fulfill(status=503, content_type="application/json",
                   body=json.dumps({"error": "The agent runtime is starting; try again shortly", "code": "AGENT_RUNTIME_UNAVAILABLE"})))
        page.reload()
        connect, _, _ = self.sections(page)
        connect.get_by_role("button", name="Connect AI", exact=True).click()
        window = page.get_by_role("dialog", name="Connect your AI")
        window.locator("[data-choice=claude_plan]").click()
        window.get_by_role("button", name="Continue").click()
        expect(window.get_by_role("alert")).to_have_text("The agent runtime is starting; try again shortly. If it stays like this, ask whoever runs Flux.")
        page.context.close()

    def test_08h_a_host_without_the_runtime_tells_owners_why_and_offers_no_plans(self) -> None:
        """#1438, #1441: `./flux up` turns the runtime on where the host can run it; elsewhere the company's owners and admins read the
        reason in one line, and nobody gets plan choices that could not work."""
        off = {**RUNTIME_ON, "enabled": False, "pool": "off", "clients": {"claude_code": "disabled", "codex": "disabled", "antigravity": "off"},
               "offReason": "the Docker engine is not a Linux engine"}
        for role, shown in (("member", False), ("admin", True), ("owner", True)):
            with self.subTest(role=role):
                page = self.page("tom")
                self.stub_runtime(page, off)

                def as_role(route, _request=None, role=role):
                    response = route.fetch()
                    body = response.json()
                    for item in body or []:
                        item["role"] = role  # the shell's company (or only workspace) is the one whose role counts
                    route.fulfill(response=response, json=body)
                page.route(re.compile(r".*/api/v1/workspaces(\?.*)?$"), as_role)
                page.goto("/settings/agents")
                connect, _, _ = self.sections(page)
                expect(connect).to_be_visible()
                line = connect.locator("[data-runtime-off-reason]")
                if shown:
                    expect(line).to_have_text("Subscription plans can’t run on this Flux server: the Docker engine is not a Linux engine.")
                else:
                    expect(line).to_have_count(0)
                connect.get_by_role("button", name=re.compile("^Connect (AI|another)$")).first.click()
                window = page.get_by_role("dialog", name="Connect your AI")
                for plan in ("claude_plan", "chatgpt_plan"):
                    expect(window.locator(f"[data-choice={plan}]")).to_have_count(0)
                expect(window.locator("[data-choice=api_key] input")).to_be_enabled()

    def test_08i_a_claude_plan_the_server_has_left_off_tells_its_owners_how_to_turn_it_on(self) -> None:
        """#1471: the first ./flux up asks about Anthropic's Commercial Terms and the default answer is No: ChatGPT plans on, Claude plans off.
        An owner or admin keeps the Claude plan row, with how to turn it on in its one line and the command in the mono face; a member is
        shown no plan the server does not offer (#1419), and a server whose plans are all off shows none to anyone. The ChatGPT plan is still offered."""
        claude_off = {**RUNTIME_ON, "clients": {"claude_code": "off", "codex": "available", "antigravity": "off"}}
        everything_off = {**RUNTIME_ON, "enabled": False, "clients": {"claude_code": "off", "codex": "off", "antigravity": "off"}}
        for who, status, line in (("ines", claude_off, "Not turned on. Run ./flux ai on on the server."),
                                  ("tom", claude_off, None),
                                  ("ines", everything_off, None)):
            with self.subTest(who=who, enabled=status["enabled"]):
                page = self.page(who)
                self.stub_runtime(page, status)
                page.goto("/settings/agents")
                connect, _, _ = self.sections(page)
                connect.get_by_role("button", name=re.compile(r"^Connect (AI|another)$")).click()
                window = page.get_by_role("dialog", name="Connect your AI")
                claude = window.locator("[data-choice=claude_plan]")
                if line is None:
                    expect(claude).to_have_count(0)
                else:
                    expect(claude.locator(".cai-window__detail")).to_have_text(line)
                    expect(claude.locator("input")).to_be_disabled()
                    expect(claude.locator("code")).to_have_text("./flux ai on")
                    self.no_horizontal_scroll(page)
                if status["enabled"]:
                    expect(window.locator("[data-choice=chatgpt_plan] input")).to_be_enabled()
                window.get_by_role("button", name="Cancel").click()
                page.context.close()

    def test_08b_a_plan_at_its_limit_says_so_in_one_line_and_nothing_switches(self) -> None:
        """#854: "Claude limit reached, resumes at 14:00", or without a time when the provider gave none. The line stays one
        line beside Change, also on the phone; there is no switch button anywhere on the page."""
        cases = (
            (usage(None, None, SOON, reached=True), re.compile(r"^Claude limit reached, resumes \S+")),
            (usage(None, None, None, reached=True), re.compile(r"^Claude limit reached$")),
        )
        for phone in (False, True):
            for index, (reported, line) in enumerate(cases):
                page = self.page("ines", phone=phone)
                claude = signed_in("claude_account", "claude_plan", "claude.ai", "2026-10-16T10:05:00.000Z", reported)
                self.stub_runtime(page, runtime_signed_in(claude, None))
                page.goto("/settings/agents")
                connect, _, _ = self.sections(page)
                row = connect.locator("li[data-connection=claude_plan]")
                expect(row.locator(".cai__usage-text")).to_have_text(line)
                self.assert_change_beside_the_text(row)
                expect(page.get_by_role("button", name=re.compile("switch|use another|instead", re.I))).to_have_count(0)
                expect(page.get_by_role("link", name=re.compile("switch|use another|instead", re.I))).to_have_count(0)
                self.no_horizontal_scroll(page)
                if index == 0:
                    shot(page, f"connect-ai-claude-limit-{'phone-390' if phone else 'desktop-1440'}")
                page.context.close()

    def test_08c_a_plan_to_sign_in_again_keeps_its_row(self) -> None:
        expired = {**CLAUDE, "state": "sign_in_again"}
        page = self.page("ines")
        self.stub_runtime(page, runtime_signed_in(expired, None))
        page.goto("/settings/agents")
        connect, _, _ = self.sections(page)
        row = connect.locator("li[data-connection=claude_plan]")
        expect(row.locator(".sset-row__t")).to_have_text("Claude plan · Sign in again")
        expect(row.locator(".cai__usage-text")).to_have_text("Sign in again to keep using it")
        expect(row.get_by_role("link", name="Change Claude plan")).to_have_attribute("href", "/settings/agents/claude-code")

    def test_08e_a_failed_read_of_the_plans_says_so_and_never_calls_them_not_offered(self) -> None:
        """#854: a plan is never hidden by a failed read; it keeps its row, with its own line, and the page offers Try again (#1419: what the server cannot run is not listed)."""
        page = self.page("tom")
        page.route(re.compile(r".*/api/v1/agent-runtime$"), lambda route: route.fulfill(status=500, content_type="application/json", body="{}"))
        page.goto("/settings/agents")
        connect, _, _ = self.sections(page)
        expect(connect).to_contain_text("Your plans couldn’t be loaded.")
        connect.get_by_role("button", name="Connect AI", exact=True).click()
        window = page.get_by_role("dialog", name="Connect your AI")
        expect(window.locator("[data-choice=claude_plan]")).to_contain_text("Flux couldn’t check this just now")
        expect(window.locator("[data-choice=claude_plan]")).not_to_contain_text("Not offered")
        window.get_by_role("button", name="Cancel").click()
        page.unroute(re.compile(r".*/api/v1/agent-runtime$"))
        self.stub_runtime(page, RUNTIME_ON)
        connect.get_by_role("button", name="Try again").click()
        expect(connect).not_to_contain_text("Your plans couldn’t be loaded.")
        page.context.close()

    def test_09_the_page_uses_no_jargon_words_with_runtime_on_or_off(self) -> None:
        """AST-10.2 (#277): no visible text on the page uses the listed words; scanner negative control first."""
        self.assertIsNotNone(JARGON.search("Ask the MCP server"), "negative control: the scanner flags a jargon word")
        self.assertIsNotNone(JARGON.search("Your runtime"), "negative control: the scanner flags runtime")
        self.assertIsNone(JARGON.search("Use an API key. API keys and API credits, API billing, Claude · your subscription"), "allowed API phrases pass")
        self.assertIsNotNone(FLUX_LIMITS.search("20 requests a day"), "negative control: the limit scanner flags a Flux limit")
        for runtime_on in (False, True):
            for phone in (False, True):
                page = self.page("ines", phone=phone)
                if runtime_on:
                    self.stub_runtime(page, runtime_signed_in(CLAUDE, CODEX))
                page.goto("/settings/agents")
                expect(page.get_by_role("region", name="Connect AI", exact=True)).to_be_visible()
                page.locator(CLIENT_ROWS).first.wait_for()
                for details in page.locator("details").all():
                    details.locator("summary").click()
                text = page.locator(".pane-in").first.inner_text()
                match = JARGON.search(text)
                self.assertIsNone(match, f"jargon on the page (runtime {'on' if runtime_on else 'off'}): {match and match.group(0)}")
                page.context.close()


if __name__ == "__main__":
    unittest.main()
