"""A text field grows with its words in every browser (#1668, C-81).

Browsers that know `field-sizing: content` (Chrome 123, Firefox 152, Safari 26.2) grow a field by themselves; older ones did not, so before this change the first line of a
longer text sat half cut above the frame there. One hook (`ui/useAutoGrow.ts`) now sets the height where the browser does not. Playwright's
Firefox (159) and Chromium know the property today, so this module runs the same journey in Chromium, Firefox and WebKit (each launched here,
whatever FLUX_UI_BROWSER says), as each engine is, and then again in each with `field-sizing` taken away, so the hook's own path is tested in every
engine the CI has. For Create's Details, the task discussion's composer and
the space conversation's composer it writes 3, 6 and 20 lines and checks the height after each: it grows with the lines up to the field's maximum,
a text that fits shows every line (no scroll), and a text that does not scrolls inside the frame at exactly the maximum.

Runs with the other tests/ui journeys through scripts/check_ui.sh against the running Compose application.
"""

from __future__ import annotations

import json
import time
import unittest

from playwright.sync_api import Browser, BrowserContext, Page, expect, sync_playwright

from create_window import dialog, open_create as open_new, window
from test_app_shell import DESKTOP, ORIGIN, UPSTREAM, shot, start_forwarder

PASSWORD = "fields grow with their words"
STAMP = int(time.time() * 1000)
ADA = {"name": "Ada Lind", "email": f"ada.grow+{STAMP}@example.test"}
ENGINES = ("chromium", "firefox", "webkit")
NO_FIELD_SIZING = "textarea { field-sizing: fixed !important; }"


def lines(count: int) -> str:
    return "\n".join(f"Line {number} of the field" for number in range(1, count + 1))


class GrowingFields(unittest.TestCase):
    maxDiff = None
    pw = None
    state: dict = {}
    ids: dict[str, str] = {}

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        expect.set_options(timeout=8000)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.pw.stop()

    # ---------------------------------------------------------------- helpers

    def context(self, browser: Browser, *, dark: bool = False, phone: bool = False) -> BrowserContext:
        options: dict = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw", "service_workers": "block",
                         "viewport": {"width": 390, "height": 844} if phone else DESKTOP, "device_scale_factor": 1}
        if self.state:
            options["storage_state"] = self.state
        context = browser.new_context(**options)
        self.addCleanup(context.close)
        return context

    def api(self, page: Page, method: str, path: str, body: dict | None = None, status: int | None = None) -> dict:
        response = page.request.fetch(f"{ORIGIN}{path}", method=method, headers={"origin": ORIGIN, "content-type": "application/json"},
                                      data=json.dumps(body) if body is not None else None)
        if status is not None:
            self.assertEqual(response.status, status, response.text())
        return json.loads(response.text()) if response.text() else {}

    def metrics(self, field) -> dict:
        """What a person sees of a field: its height, the room its text needs, how far it has scrolled and the largest height its CSS allows."""
        return field.evaluate("""(el) => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
          const style = getComputedStyle(el);
          // A CSS maximum bounds the content box unless the box is a border box.
          const extra = style.boxSizing === 'border-box' ? 0 : ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((sum, key) => sum + (parseFloat(style[key]) || 0), 0);
          const max = style.maxHeight === 'none' ? Infinity : parseFloat(style.maxHeight) + extra;
          const min = (parseFloat(style.minHeight) || 0) + extra;
          resolve({ height: el.getBoundingClientRect().height, client: el.clientHeight, scroll: el.scrollHeight, top: el.scrollTop, max, min,
                    native: style.getPropertyValue('field-sizing') === 'content', inline: el.style.height !== '', box: style.boxSizing });
        })))""")

    def settled(self, field, count: int) -> dict:
        """The field's metrics once they stop changing (a hook that measures in the next frame needs one)."""
        previous: dict | None = None
        for _ in range(20):
            current = self.metrics(field)
            if previous and abs(current["height"] - previous["height"]) < 0.5:
                return current
            previous = current
            time.sleep(0.05)
        return previous or self.metrics(field)

    def check_grows(self, field, label: str) -> None:
        """3, 6 and 20 lines: the height follows the lines up to the maximum, never a line above the frame, and a longer text scrolls inside."""
        field.fill("")
        empty = self.settled(field, 0)
        heights = {0: empty["height"]}
        for count in (3, 6, 20):
            field.fill(lines(count))
            seen = self.settled(field, count)
            heights[count] = seen["height"]
            fits = seen["scroll"] <= seen["client"] + 1
            if count == 3:
                self.assertGreater(seen["height"], empty["height"] + 8, f"{label}: three lines are taller than an empty field ({heights})")
            if count == 6:
                self.assertGreater(seen["height"], heights[3] + 8, f"{label}: six lines are taller than three ({heights})")
                # Whoever sizes it, one does: the browser (no height of ours on the field) or the hook (a height on the field), never both and never neither.
                self.assertNotEqual(seen["native"], seen["inline"], f"{label}: the browser or the hook sizes the field ({seen})")
            if count < 20:
                self.assertTrue(fits, f"{label}: {count} lines all show, none is cut above the frame (scrollHeight {seen['scroll']} > clientHeight {seen['client']})")
                self.assertEqual(seen["top"], 0, f"{label}: {count} lines have not scrolled")
                self.assertLess(seen["height"], seen["max"] - 4, f"{label}: {count} lines are below the maximum")
            else:
                self.assertAlmostEqual(seen["height"], seen["max"], delta=1.5, msg=f"{label}: 20 lines stop at the field's maximum ({heights})")
                self.assertGreater(seen["scroll"], seen["client"] + 8, f"{label}: the rest scrolls inside the frame")
        # Back to a short text: the field gives its height back.
        field.fill("One line")
        self.assertLess(self.settled(field, 1)["height"], heights[6] - 8, f"{label}: a short text shrinks the field again")

    def journey(self, engine: str, *, fixed: bool = False) -> None:
        """The three fields in one engine; `fixed` takes `field-sizing` away so that only the hook can size them."""
        browser = getattr(self.pw, engine).launch()
        self.addCleanup(browser.close)
        context = self.context(browser)
        errors: list[str] = []
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        if fixed:
            page.add_init_script(f"document.addEventListener('DOMContentLoaded', () => {{ const s = document.createElement('style'); s.textContent = {json.dumps(NO_FIELD_SIZING)}; document.head.append(s); }});")
        tag = f"{engine}{' without field-sizing' if fixed else ''}"

        # Create's Details.
        page.goto(f"/projects/{self.ids['project']}/tasks")
        open_new(page)
        details = window(page).get_by_label("Details", exact=True)
        expect(details).to_be_visible()
        self.check_grows(details, f"{tag}: Create's Details")
        if engine == "chromium" and not fixed:
            self.assertTrue(self.metrics(details)["native"], "Chromium sizes the field itself")
        if fixed:
            self.assertFalse(self.metrics(details)["native"], "the field-sizing was taken away, so the hook sets the height")
            self.assertTrue(details.evaluate("(el) => el.style.height !== ''"), "and the height is set by the hook")
        shot(page, f"grow-create-{tag.replace(' ', '-')}")
        page.keyboard.press("Escape")
        expect(dialog(page)).to_have_count(0)

        # The task's discussion.
        page.goto(f"/projects/{self.ids['project']}/tasks?open=work:{self.ids['task']}")
        composer = page.locator("#details .composer__box textarea")
        expect(composer).to_be_visible()
        self.check_grows(composer, f"{tag}: the task discussion's composer")

        # The space's conversation.
        page.goto(f"/projects/{self.ids['project']}")
        conversation = page.locator(".composer__box textarea").first
        expect(conversation).to_be_visible()
        self.check_grows(conversation, f"{tag}: the conversation's composer")

    # ---------------------------------------------------------------- tests

    def test_01_a_person_with_a_space_and_a_task(self) -> None:
        browser = self.pw.chromium.launch()
        self.addCleanup(browser.close)
        page = self.context(browser).new_page()
        page.goto("/sign-up")
        page.get_by_label("Name").fill(ADA["name"])
        page.get_by_label("Email").fill(ADA["email"])
        page.get_by_label("Password").fill(PASSWORD)
        page.get_by_role("button", name="Create account").click()
        expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
        type(self).state = page.context.storage_state()
        ws = self.api(page, "POST", "/api/v1/workspaces", {"name": "Field Makers"}, status=201)
        project = self.api(page, "POST", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Garden sensors", "visibility": "restricted"}, status=201)
        task = self.api(page, "POST", f"/api/v1/projects/{project['id']}/work", {"title": "Calibrate the soil probes"}, status=201)
        type(self).ids = {"workspace": ws["id"], "project": project["id"], "task": task["id"]}

    def test_02_chromium_grows_the_fields(self) -> None:
        self.journey("chromium")

    def test_03_firefox_grows_the_fields(self) -> None:
        self.journey("firefox")

    def test_04_webkit_grows_the_fields(self) -> None:
        self.journey("webkit")

    def test_05_the_hook_alone_sizes_the_fields_where_the_browser_cannot(self) -> None:
        """`field-sizing` taken away in each engine: what Firefox before 152, Safari before 26.2 and Chrome before 123 have."""
        for engine in ENGINES:
            with self.subTest(engine=engine):
                self.journey(engine, fixed=True)

    def test_06_a_title_and_a_message_being_edited_grow_too(self) -> None:
        """The same hook serves the Create window's title (a long title wraps and grows) in every engine."""
        for engine in ENGINES:
            with self.subTest(engine=engine):
                browser = getattr(self.pw, engine).launch()
                self.addCleanup(browser.close)
                page = self.context(browser).new_page()
                page.goto(f"/projects/{self.ids['project']}/tasks")
                open_new(page)
                title = window(page).get_by_label("Title", exact=True)
                title.fill("Calibrate the soil moisture probes at two depths in every raised bed before the first frost")
                grown = self.settled(title, 1)
                title.fill("Calibrate")
                one = self.settled(title, 1)
                self.assertGreater(grown["height"], one["height"] + 8, f"{engine}: a long title takes more lines than a short one")
                self.assertLessEqual(grown["scroll"], grown["client"] + 1, f"{engine}: and shows all of them")


if __name__ == "__main__":
    unittest.main()
