"""Settings › Company › Handwriting (C-91, #1580): which of the owner's own keys reads the pictures OCR could not, who sees it, and what it says.

Real accounts through the running Compose app (scripts/check_ui.sh), in the engine FLUX_UI_BROWSER names. The UI stack's worker does not read scans
(FLUX_FILE_OCR is off there), so the real answer is the plain "this server doesn't read scans" state; the owner's keys, the choice, the cost, what waits
and what stopped it are stubbed answers of the one route, as the rest of the page stays real. Nothing is sent to a provider here: the API side (the
selection of pictures, the audience, the caps, the budget) is tests/app/handwriting.test.ts.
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

PASSWORD = "a calm card about handwriting"
STAMP = int(time.time() * 1000)
UI_BROWSER = os.environ.get("FLUX_UI_BROWSER", "chromium")
if UI_BROWSER not in ("chromium", "webkit"):
    raise ValueError(f"FLUX_UI_BROWSER must be chromium or webkit, got {UI_BROWSER!r}")
HANDWRITING_PATH = re.compile(r".*/api/v1/workspaces/[0-9a-f-]{36}/handwriting$")

WORK_KEY = {"connectionId": "5b0c1a52-0d8e-4f0f-9a43-2f2d8b7c9a01", "name": "Work key", "provider": "anthropic", "providerName": "Anthropic", "model": "claude-sonnet-5",
            "modelName": "Claude Sonnet 5", "maxPictureMicros": 32800, "unusable": None}
ROUTER_KEY = {"connectionId": "5b0c1a52-0d8e-4f0f-9a43-2f2d8b7c9a02", "name": "Router key", "provider": "openrouter", "providerName": "OpenRouter", "model": "vendor/small",
              "modelName": "Small", "maxPictureMicros": None, "unusable": "This key’s model can’t see pictures."}
READER = {k: WORK_KEY[k] for k in ("provider", "providerName", "model", "modelName", "maxPictureMicros")}


def answer(**fields) -> dict:
    return {"canChange": True, "reader": None, "options": [WORK_KEY, ROUTER_KEY], "scansOn": True, "aiOn": True, "waiting": 12, "problem": None, **fields}


class CompanyHandwriting(unittest.TestCase):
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
        email = f"{key}.handwriting+{STAMP}@example.test"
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
        self.sign_up("owner", "Oliwia Handwriting")
        member = self.sign_up("member", "Marek Handwriting")
        page = self.page("owner")
        made = self.api(page, "POST", "/api/v1/workspaces", {"name": "Riverside Bakery"}, status=201)
        type(self).ids["company"] = made["id"]
        self.api(page, "POST", f"/api/v1/workspaces/{made['id']}/members", {"email": member, "role": "member"}, status=201)

    def section(self, page: Page):
        page.goto("/settings/company")
        section = page.locator("section[data-company-handwriting]")
        expect(section.get_by_role("heading", name="Handwriting")).to_be_visible()
        return section

    def stub(self, page: Page, shown: dict, *, put=None) -> list[dict]:
        """The page's answer of the route: `shown` for a GET, and for a PUT `put(body)` (an (status, json) pair), recording what the page sent."""
        sent: list[dict] = []

        def handle(route) -> None:
            if route.request.method == "GET":
                route.fulfill(status=200, content_type="application/json", body=json.dumps(shown))
            elif route.request.method == "PUT" and put:
                body = json.loads(route.request.post_data or "{}")
                sent.append(body)
                status, content = put(body)
                route.fulfill(status=status, content_type="application/json", body=json.dumps(content))
            else:
                route.continue_()
        page.route(HANDWRITING_PATH, handle)
        return sent

    # ---------------------------------------------------------------- the real answer

    def test_01_on_a_server_that_does_not_read_scans_it_says_so_and_nothing_can_be_chosen(self) -> None:
        self.company()
        for who in ("owner", "member"):
            page = self.page(who)
            section = self.section(page)
            expect(section.get_by_text("Search finds words in handwriting")).to_be_visible()
            expect(section.get_by_text("This server doesn’t read text in scans and photos, so there is nothing to hand to a model.")).to_be_visible()
        owner = self.page("owner")
        section = self.section(owner)
        expect(section.get_by_role("combobox", name=re.compile("Pictures are read with"))).to_be_disabled()
        member = self.page("member")
        section = self.section(member)
        expect(section.get_by_text("Off", exact=True)).to_be_visible()
        expect(section.get_by_text("Only the owner changes this.")).to_be_visible()
        expect(section.get_by_role("combobox")).to_have_count(0)

    # ---------------------------------------------------------------- the owner's choice (a stubbed answer)

    def test_02_the_owner_picks_a_key_and_the_provider_and_the_cost_are_said_then_picks_off(self) -> None:
        self.company()
        page = self.page("owner")
        state = {"now": answer()}

        def put(body: dict):
            state["now"] = answer(reader=READER) if body["connectionId"] else answer()
            return 200, state["now"]
        sent = self.stub(page, state["now"], put=put)
        section = self.section(page)
        expect(section.get_by_text("Nothing is sent to an AI provider.")).to_be_visible()
        expect(section.get_by_text("12 pictures are waiting")).to_have_count(0)
        field = section.get_by_role("combobox", name=re.compile("Pictures are read with"))
        expect(field).to_have_text("Off")
        field.click()
        listbox = page.get_by_role("listbox")
        expect(listbox.get_by_role("option", name="Work key · Anthropic · Claude Sonnet 5")).to_be_visible()
        unusable = listbox.get_by_role("option", name=re.compile("Router key"))
        expect(unusable).to_contain_text("This key’s model can’t see pictures")
        expect(unusable).to_have_attribute("aria-disabled", "true")
        listbox.get_by_role("option", name="Work key · Anthropic · Claude Sonnet 5").click()
        self.assertEqual(sent, [{"connectionId": WORK_KEY["connectionId"]}])
        expect(section.get_by_text("Only pictures Flux couldn’t read, in spaces where AI is on, are sent to Anthropic, one at a time. Never in encrypted spaces or direct messages.")).to_be_visible()
        expect(section.get_by_text("A picture costs at most $0.04, from the key’s daily budget.")).to_be_visible()
        expect(field).to_contain_text("Work key")
        field.click()
        page.get_by_role("listbox").get_by_role("option", name="Off").click()
        self.assertEqual(sent[-1], {"connectionId": None})
        expect(section.get_by_text("Nothing is sent to an AI provider.")).to_be_visible()

    def test_03_a_refusal_is_the_servers_own_words_and_nothing_changes(self) -> None:
        self.company()
        page = self.page("owner")
        message = "This server doesn’t run AI on API keys."
        sent = self.stub(page, answer(), put=lambda body: (409, {"code": "HANDWRITING_NEEDS_AI", "message": message}))
        section = self.section(page)
        field = section.get_by_role("combobox", name=re.compile("Pictures are read with"))
        field.click()
        page.get_by_role("listbox").get_by_role("option", name="Work key · Anthropic · Claude Sonnet 5").click()
        expect(page.get_by_text(message).first).to_be_visible()
        self.assertEqual(len(sent), 1)
        expect(field).to_have_text("Off")

    def test_04_what_waits_and_what_stopped_it_are_said_in_words_and_the_card_fits_the_phone_and_both_themes(self) -> None:
        self.company()
        for viewport, scheme, name in ((DESKTOP, "light", "computer-light"), (DESKTOP, "dark", "computer-dark"), (PHONE, "light", "phone-light"), (PHONE, "dark", "phone-dark")):
            page = self.page("owner", viewport=viewport, scheme=scheme)
            self.stub(page, answer(reader=READER, problem="budget"))
            section = self.section(page)
            expect(section.get_by_role("combobox", name=re.compile("Pictures are read with"))).to_contain_text("Work key")
            expect(section.get_by_text("The key’s daily budget is used up. Pictures wait for tomorrow.")).to_be_visible()
            expect(section.get_by_text("12 pictures are waiting")).to_have_count(0)
            if viewport == PHONE:
                assert_touch_target(self, page, section.get_by_role("combobox", name=re.compile("Pictures are read with")))
            width = page.evaluate("() => document.documentElement.scrollWidth")
            self.assertLessEqual(width, viewport["width"], f"{name}: nothing is wider than the page")
            section.scroll_into_view_if_needed()
            shot(page, f"company-handwriting-{name}")
            page2 = self.page("owner", viewport=viewport, scheme=scheme)
            self.stub(page2, answer(reader=READER))
            section2 = self.section(page2)
            expect(section2.get_by_text("12 pictures are waiting to be read, earlier ones included.")).to_be_visible()
            section2.scroll_into_view_if_needed()
            shot(page2, f"company-handwriting-waiting-{name}")

    def test_05_everyone_but_a_guest_sees_which_provider_receives_the_pictures_and_only_the_owner_changes_it(self) -> None:
        self.company()
        for viewport, scheme, name in ((DESKTOP, "dark", "member-computer-dark"), (PHONE, "light", "member-phone-light")):
            page = self.page("member", viewport=viewport, scheme=scheme)
            self.stub(page, answer(canChange=False, options=[], reader=READER))
            section = self.section(page)
            expect(section.get_by_text("Read with Claude Sonnet 5 · Anthropic")).to_be_visible()
            expect(section.get_by_text("Only the owner changes this.")).to_be_visible()
            expect(section.get_by_text("Work key")).to_have_count(0)
            expect(section.get_by_role("combobox")).to_have_count(0)
            width = page.evaluate("() => document.documentElement.scrollWidth")
            self.assertLessEqual(width, viewport["width"], f"{name}: nothing is wider than the page")
            section.scroll_into_view_if_needed()
            shot(page, f"company-handwriting-{name}")


if __name__ == "__main__":
    unittest.main()
