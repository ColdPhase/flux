"""Kreska (#339, final design F-026 §3): the Flux logo, every agent's icon with the "Agent" tag and
"for <owner>", each agent's own colour wherever it appears (final design §2), and the install icons.

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose app.
"""

from __future__ import annotations

import json
import re
import time
import unittest
import uuid

from playwright.sync_api import Browser, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder

PASSWORD = "a face in a squircle"
EMAIL = f"ada.kreska+{int(time.time() * 1000)}@example.test"
TILE = "M7 0H17C21.2 0 24 2.8 24 7V17C24 21.2 21.2 24 17 24H7C2.8 24 0 21.2 0 17V7C0 2.8 2.8 0 7 0Z"
INK = "e => { const i = document.createElement('i'); i.style.color = 'var(--inv)'; document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; }"


class KreskaJourney(unittest.TestCase):
    browser: Browser
    state: dict = {}
    ids: dict = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch()
        expect.set_options(timeout=8000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def page(self, *, phone: bool = False, scheme: str = "light", reduced: bool = False, signed_in: bool = True) -> Page:
        options: dict = {"base_url": ORIGIN, "color_scheme": scheme, "locale": "en-GB", "timezone_id": "Europe/Warsaw",
                         "service_workers": "block", "reduced_motion": "reduce" if reduced else "no-preference"}
        options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True) if phone else options.update(viewport=DESKTOP, device_scale_factor=1)
        if signed_in and self.state:
            options["storage_state"] = self.state
        context = self.browser.new_context(**options)
        self.addCleanup(context.close)
        return context.new_page()

    def api(self, page: Page, method: str, path: str, body: dict) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json"}, data=json.dumps(body))
        self.assertEqual(response.status, 201, response.text())
        return json.loads(response.text())

    def ensure_account(self) -> None:
        if self.state:
            return
        page = self.page(signed_in=False)
        page.goto("/sign-up")
        page.get_by_label("Name").fill("Ada Zamojska-Kreska Research Lead")
        page.get_by_label("Email").fill(EMAIL)
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Create account").click()
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        workspace = self.api(page, "POST", "/api/v1/workspaces", {"name": "Garden sensors"})
        project = self.api(page, "POST", f"/api/v1/workspaces/{workspace['id']}/projects", {"name": "Soil probes", "visibility": "restricted"})
        agent = self.api(page, "POST", f"/api/v1/workspaces/{workspace['id']}/agents", {"name": "Codex", "owner": "self"})
        self.api(page, "POST", f"/api/v1/projects/{project['id']}/work", {"title": "Calibrate the probes", "owners": [{"kind": "agent", "id": agent["id"]}]})
        self.api(page, "POST", f"/api/v1/projects/{project['id']}/work", {"title": "Order the enclosures", "owners": [{"kind": "human", "id": self.me(page)}]})
        type(self).ids = {"workspace": workspace["id"], "project": project["id"], "agent": agent["id"]}
        type(self).state = page.context.storage_state()

    def me(self, page: Page) -> str:
        return json.loads(page.request.get(f"{ORIGIN}/api/v1/me").text())["user"]["id"]

    def test_01_the_logo_is_the_tile_with_the_face_knocked_out(self) -> None:
        self.ensure_account()
        for scheme in ("light", "dark"):
            with self.subTest(scheme=scheme):
                signed_out = self.page(scheme=scheme, signed_in=False)
                signed_out.goto("/sign-in")
                brand = signed_out.locator(".brand")
                expect(brand.locator("svg.flux-logo")).to_have_count(1)
                expect(brand.locator(".brand__name")).to_have_text("flux")
                self.assertEqual(brand.locator(".flux-logo__tile").get_attribute("d"), TILE)
                self.assertEqual(brand.locator(".flux-logo__tile").evaluate("e => getComputedStyle(e).fill"), signed_out.evaluate(INK, None))
                page = self.page(scheme=scheme)
                page.goto("/")
                logo = page.get_by_role("img", name="Flux")
                expect(logo.locator("svg.flux-logo")).to_have_count(1)
                # Nothing leaves the tile: the face is drawn inside its 24×24 box.
                box = logo.locator(".flux-logo__face").evaluate("e => { const b = e.getBBox(); return [b.x, b.y, b.x + b.width, b.y + b.height]; }")
                self.assertTrue(all(0 <= value <= 24 for value in box), box)
                shot(page, f"339-logo-sidebar-{scheme}")

    def test_02_agents_are_kreska_with_the_tag_and_people_keep_their_initials(self) -> None:
        self.ensure_account()
        page = self.page()
        page.goto(f"/projects/{self.ids['project']}/tasks")
        agent_card = page.locator(".tb-card", has_text="Calibrate the probes")
        owner = agent_card.locator(".tb-card__owner")
        expect(owner.locator(".agent-id > .kreska")).to_have_count(1)
        # One label on one line (#1364): the agent, a dot and whose agent it is, with no tag of its own.
        expect(owner.locator(".agent-id")).to_have_text(re.compile(r"^Ada's \S.*$"))
        expect(owner.locator(".agent-tag")).to_have_count(0)
        expect(owner.locator(".agent-for")).to_have_text("Ada's")
        label = owner.locator(".agent-id__label").evaluate("el => ({ h: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.4 })")
        self.assertLess(label["h"], label["line"] * 1.5, f"the label is on one line: {label}")
        expect(agent_card.locator(".tb-av")).to_have_count(0)
        person_card = page.locator(".tb-card", has_text="Order the enclosures")
        expect(person_card.locator(".tb-av")).to_have_text("AL")
        expect(person_card.locator(".kreska")).to_have_count(0)
        # Codex is a bare identity here, not one of Ada's agents with its own settings, so it has no colour of its own to show (test_03c has one that does).
        self.assertEqual(owner.locator(".agent-id > .kreska").get_attribute("class").strip(), "kreska")
        shot(page, "339-tasks-agent-owner")

    def test_03_integrated_task_owner_is_static_under_reduced_motion(self) -> None:
        self.ensure_account()
        page = self.page(reduced=True)
        page.goto(f"/projects/{self.ids['project']}/tasks")
        face = page.locator(".tb-card .kreska").first
        expect(face).to_be_visible()
        # The frame, both eyes and the brow are drawn, and nothing animates.
        self.assertGreaterEqual(face.locator("path").count(), 3)
        self.assertEqual(page.evaluate("document.getAnimations().filter(a => a.effect?.target?.closest?.('.kreska')).length"), 0)

    def test_03b_native_list_and_phone_metadata_include_scoped_owner(self) -> None:
        self.ensure_account()
        webkit = self.pw.webkit.launch()
        self.addCleanup(webkit.close)
        for engine in (self.browser, webkit):
            for scheme in ("light", "dark"):
                for mode in ("list", "board"):
                    # The phone is always the list; the board's narrow layout is the widest touch width below 700 px.
                    viewport = PHONE if mode == "list" else {"width": 660, "height": 900}
                    context = engine.new_context(base_url=ORIGIN, storage_state=self.state, viewport=viewport, is_mobile=True, has_touch=True, color_scheme=scheme, service_workers="block")
                    self.addCleanup(context.close)
                    page = context.new_page()
                    page.goto(f"/projects/{self.ids['project']}/tasks?view={mode}")
                    agent_row = page.locator(".ws-task" if mode == "list" else ".tb-card", has_text="Calibrate the probes")
                    relation = agent_row.locator(".agent-for")
                    expect(relation).to_have_text("Ada's")
                    expect(agent_row.locator(".agent-tag")).to_have_count(0)
                    expect(agent_row.locator(".ws-av, .tb-av")).to_have_count(0)
                    human_row = page.locator(".ws-task" if mode == "list" else ".tb-card", has_text="Order the enclosures")
                    expect(human_row.locator(".ws-av, .tb-av")).to_have_text("AL")
                    expect(human_row.locator(".kreska")).to_have_count(0)
                    tag = agent_row.locator(".agent-id__label")
                    for enlarged in (False, True):
                        if enlarged:
                            page.evaluate("document.documentElement.style.fontSize = '32px'")
                        self.assertGreaterEqual(tag.evaluate("e => parseFloat(getComputedStyle(e).fontSize)"), 25 if enlarged else 12.5)
                        expect(tag).to_be_visible()
                        expect(relation).to_be_visible()
                        self.assertLessEqual(relation.evaluate("e => e.scrollWidth - e.clientWidth"), 1, "full owner relation wraps within its box")
                        self.assertTrue(relation.evaluate("e => { const r=e.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }"), "the full owner stays in the phone viewport")
                        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth - innerWidth"), 1)
                        shot(page, f"339-native-{mode}-{engine.browser_type.name}-phone-{scheme}{'-text200' if enlarged else ''}")

    def test_03c_an_agents_own_colour_shows_everywhere_it_appears_in_tasks(self) -> None:
        """Final design §2 (release audit P2-3): the colour is on a task's owner (the board card, the list row, the Owner field), the Owner picker's
        "Your agents" and "In this task", not only in Messages and Settings > AI."""
        self.ensure_account()
        page = self.page()
        project = self.ids["project"]
        # Two of Ada's own agents: the first takes ink, the second the next colour (teal), so a colour that shows is not the plain default. The task
        # is given to the second before it is one of her agents, so nothing runs on it (a run would be a different test).
        first = self.api(page, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/agents", {"name": "Assistant", "owner": "self"})
        second = self.api(page, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/agents", {"name": "Planner", "owner": "self"})
        self.api(page, "POST", f"/api/v1/projects/{project}/work", {"title": "Check the planner's colour", "owners": [{"kind": "agent", "id": second["id"]}]})
        pick = json.loads(page.request.get(f"{ORIGIN}/api/v1/personal-assistant/model").text())["default"]
        for made in (first, second):
            self.api(page, "POST", "/api/v1/my-agents", {"agentId": made["id"], "connection": pick["connection"], "model": pick["model"]})
        mine = {item["id"]: item["colour"] for item in json.loads(page.request.get(f"{ORIGIN}/api/v1/my-agents").text())["items"]}
        self.assertEqual((mine[first["id"]], mine[second["id"]]), ("ink", "teal"), "the first agent is ink and the second takes the first colour after it (#1377)")
        coloured = re.compile(r"(^|\s)kreska--teal(\s|$)")
        page.goto(f"/projects/{project}/tasks?view=board")
        expect(page.locator(".tb-card", has_text="Check the planner's colour").locator(".tb-card__owner .kreska")).to_have_class(coloured)
        page.goto(f"/projects/{project}/tasks?view=list")
        row = page.locator(".ws-task", has_text="Check the planner's colour")
        expect(row.locator(".ws-item__r .kreska")).to_have_class(coloured)
        # A person's row keeps its initials and no colour.
        expect(page.locator(".ws-task", has_text="Order the enclosures").locator(".kreska")).to_have_count(0)
        row.get_by_role("button", name=re.compile("Check the planner's colour")).click()
        panel = page.get_by_role("complementary", name="Details")
        owner = panel.get_by_role("list", name="Owners")
        # The agent's own icon, not the small Kreska of the "Agent" tag that stands in until the owner's name is read.
        expect(owner.locator(".agent-id > .kreska")).to_have_class(coloured)
        # "In this task": Ada's two agents, Assistant in ink and Planner in teal.
        people = panel.locator("[data-task-people]")
        expect(people.locator(".kreska--teal")).to_have_count(1)
        expect(people.locator(".kreska--ink")).to_have_count(1)
        # The Owners' + offers her other agent in its own colour; Planner is already an owner (#1669).
        panel.get_by_role("button", name="Add an owner").click()
        menu = page.get_by_role("menu", name="Add an owner")
        expect(menu.get_by_role("menuitem", name=re.compile("Assistant")).locator(".kreska")).to_have_class(re.compile(r"kreska--ink"))
        expect(menu.get_by_role("menuitem", name=re.compile("Planner"))).to_have_count(0)
        shot(page, "kreska-agent-colour-task-panel")

    def test_04_install_icons_and_the_tab_icon_are_the_logo(self) -> None:
        page = self.page(signed_in=False)
        svg = page.request.get(f"{ORIGIN}/icons/icon.svg")
        self.assertEqual(svg.status, 200)
        self.assertIn(TILE, svg.text())
        self.assertIn('fill="#18181B"', svg.text())
        manifest = json.loads(page.request.get(f"{ORIGIN}/manifest.webmanifest").text())
        purposes = {icon["purpose"] for icon in manifest["icons"]}
        self.assertEqual(purposes, {"any", "maskable"})
        for icon in manifest["icons"]:
            response = page.request.get(f"{ORIGIN}{icon['src']}")
            self.assertEqual(response.status, 200, icon)
            self.assertEqual(response.body()[:8], b"\x89PNG\r\n\x1a\n", icon)
        page.goto("/sign-in")
        self.assertEqual(page.locator('link[rel="icon"][type="image/svg+xml"]').get_attribute("href"), "/icons/icon.svg")

    def linked_objects(self, page, project: str, conversation: str, message: str, title: str):
        """A message's linked objects, the panel a space and its thread no longer have a version of (#1419): the message has more tasks than it
        shows, so its "view linked objects" opens the rest; the page that holds `title` is found with Next."""
        for index in range(52):
            self.api(page, "POST", f"/api/v1/projects/{project}/work", {"title": f"Soil check {index + 1:02d}", "sources": [{"type": "message", "id": message}]})
        page.goto(f"/projects/{project}/conversations/{conversation}")
        expect(page.get_by_label("Reply", exact=True)).to_be_visible()
        opening = page.locator(f"#message-{message}")
        opening.scroll_into_view_if_needed()
        opening.hover()
        opening.get_by_role("button", name=re.compile("view linked objects")).click()
        overview = page.locator(".ov")
        expect(overview).to_have_attribute("data-overview-phase", "ready")
        pages = overview.get_by_role("navigation", name="Overview object pages")
        for _ in range(3):
            if overview.locator(".ov-row", has_text=title).count():
                break
            pages.get_by_role("button", name="Next", exact=True).click()
            expect(overview).to_have_attribute("data-overview-phase", "ready")
        return overview

    def test_05_overview_names_an_agent_owner_with_kreska_the_tag_and_the_owner(self) -> None:
        self.ensure_account()
        page = self.page()
        thread = self.api(page, "POST", f"/api/v1/projects/{self.ids['project']}/conversations", {"body": "Probe the soil at two depths.", "clientMessageId": str(uuid.uuid4())})
        message = thread["messages"][0]["id"]
        self.api(page, "POST", f"/api/v1/projects/{self.ids['project']}/work", {"title": "Log the soil readings", "owners": [{"kind": "agent", "id": self.ids["agent"]}], "sources": [{"type": "message", "id": message}]})
        overview = self.linked_objects(page, self.ids["project"], thread["id"], message, "Log the soil readings")
        row = overview.locator(".ov-row", has_text="Log the soil readings")
        # The agent's own icon is its direct child; the "Agent" tag carries its own small Kreska.
        expect(row.locator(".ov-row__s .agent-id > .kreska")).to_have_count(1)
        expect(row.locator(".ov-row__s .agent-tag")).to_have_count(0)
        expect(row.locator(".ov-row__s .agent-for")).to_have_text("Ada's")
        shot(page, "339-overview-agent-owner")

    def test_06_a_revoked_agent_keeps_its_scoped_owner_on_the_overview(self) -> None:
        # A separate project, so the revocation never changes the fixtures of the other journeys.
        self.ensure_account()
        page = self.page()
        project = self.api(page, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/projects", {"name": "Retained owners", "visibility": "restricted"})
        agent = self.api(page, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/agents", {"name": "Scout", "owner": "self"})
        thread = self.api(page, "POST", f"/api/v1/projects/{project['id']}/conversations", {"body": "Keep the owner after the grant ends.", "clientMessageId": str(uuid.uuid4())})
        message = thread["messages"][0]["id"]
        self.api(page, "POST", f"/api/v1/projects/{project['id']}/work", {"title": "Check the retained owner", "owners": [{"kind": "agent", "id": agent["id"]}], "sources": [{"type": "message", "id": message}]})
        # Revoke only the agent (it has no grant of its own, F-036); the owner keeps the project and stays in the audience.
        revoked = page.request.fetch(f"{ORIGIN}/api/v1/agents/{agent['id']}", method="DELETE", headers={"origin": ORIGIN})
        self.assertEqual(revoked.status, 200, revoked.text())
        overview = self.linked_objects(page, project["id"], thread["id"], message, "Check the retained owner")
        row = overview.locator(".ov-row", has_text="Check the retained owner")
        expect(row.locator(".ov-row__s .agent-id > .kreska")).to_have_count(1)
        expect(row.locator(".ov-row__s .agent-tag")).to_have_count(0)
        expect(row.locator(".ov-row__s .agent-for")).to_have_text("Ada's")
        shot(page, "339-overview-retained-agent-owner")


if __name__ == "__main__":
    unittest.main()
