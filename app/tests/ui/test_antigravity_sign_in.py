"""Browser tests for the Google AI plan's sign-in through Antigravity (C-82, #1645): Settings › AI › Sign in to Google and Connect AI.

scripts/check_ui.sh runs with the agent runtime off, so the runtime status, the console ticket and the console WebSocket are stubbed
here, as in test_codex_sign_in.py: the stubbed socket sends exactly the closed messages the API relays from the slot (`link`,
`problem`, `done`). This proves the page's words, the card (Open Google, Paste), what is sent to the CLI's prompt, the outcome, the
Connect AI row and choice, at 390×844 and 1440×900 in light and dark. The real `agy`'s sign-in against the Google emulation is proven by
scripts/check_cli_runtime_antigravity.sh; no real Google account has been used (2026-12-08).
"""

from __future__ import annotations

import copy
import json
import os
import re
import time
import unittest

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, shot, start_forwarder

UI_BROWSER = os.environ.get("FLUX_UI_BROWSER", "chromium")
PASSWORD = "a google sign in of mine"
STAMP = int(time.time() * 1000)
GIL = {"name": "Gil Google", "email": f"gil.google+{STAMP}@example.test"}
# The shape `agy acp --login` prints (observed with 1.5.26 against the emulation); the client id here is synthetic.
GOOGLE_URL = ("https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=123-synthetic.apps.googleusercontent.com"
              "&code_challenge=abc&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code"
              "&scope=openid&state=st4te")
SIGNED_OUT = {
    "enabled": True, "clients": {"claude_code": "available", "codex": "available", "antigravity": "available"}, "commercialTerms": None,
    "idleReleaseDays": None, "pool": "available", "lastRelease": None,
    "binding": {"state": "active", "boundAt": "2026-12-08T10:00:00.000Z", "lastUsedAt": None, "idleReleaseAt": None},
    "connections": {"claude_code": None, "codex": None, "antigravity": None}, "auth": {},
}
SIGNED_IN = copy.deepcopy(SIGNED_OUT)
SIGNED_IN["connections"]["antigravity"] = {
    "state": "signed_in", "signInMethod": "google_account", "authMethod": "google_oauth", "plan": None, "accountLabel": "p***@example.test",
    "signedInAt": "2026-12-08T10:05:00.000Z", "payer": "google_plan", "accountChange": None, "signOut": None,
    "usage": {"window": None, "leftPercent": 80, "resetsAt": None, "limitReached": False},
}
OFF = copy.deepcopy(SIGNED_OUT)
OFF["clients"]["antigravity"] = "off"


class AntigravitySignIn(unittest.TestCase):
    pw = None
    browser: Browser
    state: dict | None = None

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        expect.set_options(timeout=15000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def context(self, *, phone: bool, dark: bool = False) -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "service_workers": "block"}
        options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True) if phone else options.update(viewport=DESKTOP, device_scale_factor=1)
        if self.state:
            options["storage_state"] = self.state
        context = self.browser.new_context(**options)
        self.addCleanup(context.close)
        return context

    def stubbed(self, *, phone: bool, script: list[dict], status: dict | None = None, dark: bool = False, clipboard: str | None = None) -> tuple[Page, list[dict]]:
        """A page whose runtime status, ticket and console socket are stubbed; the socket answers `attach` with `script`."""
        context = self.context(phone=phone, dark=dark)
        received: list[dict] = []
        context.route(re.compile(r".*/api/v1/agent-runtime$"), lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps(status or SIGNED_OUT)))

        def ticket(route) -> None:
            received.append({"ticket": json.loads(route.request.post_data or "{}")})
            route.fulfill(status=200, content_type="application/json", body=json.dumps({"ticket": "stub-ticket", "expiresAt": "2026-12-08T10:01:00.000Z"}))

        context.route(re.compile(r".*/api/v1/agent-runtime/console$"), ticket)
        context.add_init_script("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => undefined, readText: "
                                + ("async () => { throw new DOMException('denied', 'NotAllowedError'); }" if clipboard is None else f"async () => {json.dumps(clipboard)}") + " } });")

        def console(ws) -> None:
            def on_message(message) -> None:
                data = json.loads(message)
                received.append(data)
                if data.get("t") == "attach":
                    for frame in script:
                        ws.send(json.dumps(frame))
            ws.on_message(on_message)

        context.route_web_socket(re.compile(r".*/api/v1/agent-runtime/console$"), console)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        return page, received

    def no_sideways_scroll(self, page: Page) -> None:
        self.assertLessEqual(page.evaluate("document.scrollingElement.scrollWidth"), page.evaluate("document.scrollingElement.clientWidth"))

    def until(self, page: Page, check, what: str, timeout_ms: int = 10000) -> None:
        """Waits on state: each evaluate lets Playwright deliver pending socket events; no fixed sleep."""
        deadline = time.monotonic() + timeout_ms / 1000
        while not check():
            if time.monotonic() > deadline:
                self.fail(f"timed out waiting for {what}")
            page.evaluate("() => new Promise((resolve) => requestAnimationFrame(() => resolve(true)))")

    def test_01_sign_up(self) -> None:
        page = self.context(phone=False).new_page()
        page.goto("/sign-up")
        page.get_by_label("Name").fill(GIL["name"])
        page.get_by_label("Email").fill(GIL["email"])
        page.get_by_label("Password").fill(PASSWORD)
        with page.expect_response(lambda response: response.url.endswith("/api/auth/sign-up/email") and response.request.method == "POST") as registered:
            page.get_by_role("button", name="Create account").click()
        self.assertEqual(registered.value.status, 200)
        expect(page).not_to_have_url(re.compile(r"/sign-up(?:\?|$)"))
        type(self).state = page.context.storage_state()

    def test_02_the_page_says_what_signing_in_means_before_it_starts(self) -> None:
        """RT-6 and C-82's words before sign-in: the operator can read the login, Google's human review, a Workspace account's starter quota."""
        for phone in (True, False):
            for dark in (False, True):
                page, received = self.stubbed(phone=phone, dark=dark, script=[])
                page.goto("/settings/agents/antigravity")
                if not phone:  # on a phone the pane's own header names the page, as on the Codex page
                    expect(page.get_by_role("heading", name="Sign in to Google", level=2)).to_be_visible()
                before = page.get_by_role("list", name="Before you sign in")
                expect(before).to_contain_text("operator")
                expect(before).to_contain_text("Google")
                expect(page.get_by_role("button", name="Sign in with Google")).to_be_enabled()
                if phone:
                    self.assertGreaterEqual(page.get_by_role("button", name="Sign in with Google").bounding_box()["height"], 44)
                self.no_sideways_scroll(page)
                shot(page, f"antigravity-before-{'phone-390' if phone else 'desktop-1440'}-{'dark' if dark else 'light'}")
                self.assertEqual([item for item in received if "ticket" in item], [], "nothing starts before the button")
                page.context.close()

    def test_03_the_card_opens_google_and_pastes_the_code_into_antigravity(self) -> None:
        """The Claude card's two steps with Google's words: the link Antigravity printed, then Paste sends the clipboard to its prompt."""
        for phone in (True, False):
            for dark in (False, True):
                page, received = self.stubbed(phone=phone, dark=dark, clipboard="4/0Asynthetic-code",
                                              script=[{"t": "state", "state": "running"}, {"t": "link", "url": GOOGLE_URL}])
                page.goto("/settings/agents/antigravity")
                page.get_by_role("button", name="Sign in with Google").click()
                expect(page.get_by_text("Sign in to Google:")).to_be_visible()
                expect(page.get_by_text("Open Google and approve.")).to_be_visible()
                expect(page.get_by_text("Paste the code here.")).to_be_visible()
                opener = page.get_by_role("link", name="Open Google")
                expect(opener).to_have_attribute("href", GOOGLE_URL)
                expect(opener).to_have_attribute("rel", "noopener noreferrer")
                self.assertIn({"ticket": {"client": "antigravity", "method": "google_account"}}, received)
                if phone:
                    self.assertGreaterEqual(opener.bounding_box()["height"], 44)
                self.no_sideways_scroll(page)
                shot(page, f"antigravity-card-{'phone-390' if phone else 'desktop-1440'}-{'dark' if dark else 'light'}")
                page.get_by_role("button", name="Paste", exact=True).click()
                self.until(page, lambda: {"t": "in", "d": "4/0Asynthetic-code\r"} in received, f"the code to reach Antigravity's prompt ({received})")
                expect(page.get_by_text(re.compile("Code sent. Flux notices when Antigravity accepts it."))).to_be_visible()
                page.context.close()

    def test_04_signed_in_says_who_and_who_pays_and_connect_ai_lists_the_plan(self) -> None:
        done = {"t": "done", "ended": "exited", "disposition": "accepted", "signedIn": True, "status": SIGNED_IN}
        page, _ = self.stubbed(phone=True, script=[{"t": "state", "state": "running"}, {"t": "link", "url": GOOGLE_URL}, done])
        page.goto("/settings/agents/antigravity")
        page.get_by_role("button", name="Sign in with Google").click()
        expect(page.get_by_role("heading", name="Signed in · p***@example.test")).to_be_visible()
        expect(page.get_by_text("Who pays: Your Google AI plan (plan limits, not visible to Flux).")).to_be_visible()
        page.context.close()
        for phone in (True, False):
            for dark in (False, True):
                page, _ = self.stubbed(phone=phone, script=[], status=SIGNED_IN, dark=dark)
                page.goto("/settings/agents")
                row = page.get_by_role("region", name="Connect AI", exact=True).locator("li[data-connection=google_plan]")
                expect(row.locator(".sset-row__t")).to_have_text("Google AI plan · Connected")
                row.get_by_role("link", name="Change Google AI plan").click()
                expect(page).to_have_url(re.compile(r"/settings/agents/antigravity$"))
                block = page.locator("section.rt")
                expect(block.get_by_role("heading", name="Google AI plan · connected")).to_be_visible()
                expect(block).to_contain_text("p***@example.test")
                expect(block.get_by_role("button", name="Sign out", exact=True)).to_be_visible()
                self.no_sideways_scroll(page)
                shot(page, f"antigravity-signed-in-{'phone-390' if phone else 'desktop-1440'}-{'dark' if dark else 'light'}")
                page.context.close()

    def test_05_an_account_google_refuses_says_so(self) -> None:
        """No tier for the account: Google signed it in but refused it for Antigravity; Flux deleted the login and says what to try."""
        done = {"t": "done", "ended": "exited", "disposition": "accepted", "signedIn": False, "status": SIGNED_OUT}
        page, _ = self.stubbed(phone=True, script=[{"t": "state", "state": "running"}, {"t": "link", "url": GOOGLE_URL}, {"t": "problem", "problem": "not_eligible"}, done])
        page.goto("/settings/agents/antigravity")
        page.get_by_role("button", name="Sign in with Google").click()
        expect(page.get_by_text(re.compile("Google signed you in, but says this account can’t use Antigravity. Flux deleted the login."))).to_be_visible()
        self.no_sideways_scroll(page)
        shot(page, "antigravity-not-eligible-phone-390-light")

    def test_06_connect_ai_offers_the_google_plan_only_where_the_server_runs_it(self) -> None:
        for status, shown in ((SIGNED_OUT, True), (OFF, False)):
            page, received = self.stubbed(phone=False, script=[{"t": "state", "state": "running"}, {"t": "link", "url": GOOGLE_URL}], status=status)
            page.goto("/settings/agents")
            page.get_by_role("region", name="Connect AI", exact=True).get_by_role("button", name="Connect AI", exact=True).click()
            window = page.get_by_role("dialog", name="Connect your AI")
            choice = window.locator("[data-choice=google_plan]")
            if not shown:
                expect(choice).to_have_count(0)
                page.context.close()
                continue
            expect(choice).to_contain_text("Google AI plan")
            choice.click()
            window.get_by_role("button", name="Continue").click()
            expect(window.get_by_role("link", name="Open Google")).to_have_attribute("href", GOOGLE_URL)
            self.assertIn({"ticket": {"client": "antigravity", "method": "google_account"}}, received)
            shot(page, "connect-ai-google-desktop-1440-light")
            page.context.close()
        page, _ = self.stubbed(phone=True, script=[], status=OFF)
        page.goto("/settings/agents/antigravity")
        expect(page.get_by_text("Signing in with a Google AI plan isn’t offered on this Flux server.")).to_be_visible()


if __name__ == "__main__":
    unittest.main()
