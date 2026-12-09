"""The call view of v0.2.3 (#1707, C-87) on realistic crowds: 2, 4 and 9 people, then a shared screen, in light and dark, at 390 and 1440.

Not part of the default suite (the name does not match test_*.py). It needs the live stack (the pinned self-hosted SFU), so it runs through
`FLUX_LIVE_UI_PATTERN=ui_audit_callview.py FLUX_UI_SCREENSHOT_DIR=<dir> scripts/check_live_ui.sh` or `scripts/ci_test.sh <ref> live chromium
ui_audit_callview`. Nine people are nine browser contexts, each its own person (a person is in a call from one window): five of the live
suite's and four more signed up here. Each window is measured by the #763 measurement and written beside the screenshot, as in ui_audit_call.
Chromium only. Synthetic names, fake devices.
"""
from __future__ import annotations

import json
import os
import re
import unittest
from pathlib import Path

from playwright.sync_api import Page, expect

import visual_consistency_audit as vca
from call_preview import confirm_preview
from test_live_sessions import INSTRUMENT, LIVE, PASSWORD, PEOPLE, STAMP, LiveBase

OUT = Path(os.environ.get("FLUX_UI_SCREENSHOTS", "/screenshots")) / "ui-audit-callview"
WINDOWS = {"1440": {"width": 1440, "height": 900}, "390": {"width": 390, "height": 844}}
CROWD = ("Maria Nowak", "Piotr Zielinski", "Zofia Wrona", "Adam Lis")


@unittest.skipUnless(LIVE, "set FLUX_UI_LIVE=1 (scripts/check_live_ui.sh)")
class CallViewCrowds(LiveBase):
    def capture(self, page: Page, name: str) -> None:
        OUT.mkdir(parents=True, exist_ok=True)
        page.wait_for_timeout(900)
        page.screenshot(path=str(OUT / f"{name}.png"), animations="disabled", caret="hide")
        found = page.evaluate(vca.MEASURE_JS, {})
        flags = [{k: f.get(k) for k in ("rule", "prio", "detail", "label", "sig")} for f in found["flags"]]
        (OUT / f"{name}.json").write_text(json.dumps(flags, indent=1, ensure_ascii=False), encoding="utf-8")
        print(f"call view {name}: {len(flags)} flags ({sum(1 for f in flags if f['prio'] == 'P2')} P2)", flush=True)

    def window(self, who: str, win: str, dark: bool) -> Page:
        if win == "1440":
            return self.page(who, viewport=WINDOWS[win], dark=dark)
        from test_app_shell import ORIGIN
        options = {"base_url": ORIGIN, "color_scheme": "dark" if dark else "light", "locale": "en-GB", "timezone_id": "Europe/Warsaw",
                   "viewport": WINDOWS[win], "device_scale_factor": 1, "is_mobile": True, "has_touch": True, "storage_state": self.states[who]}
        context = self.browser.new_context(**options)
        context.grant_permissions(["microphone", "camera"], origin=ORIGIN)
        context.add_init_script(INSTRUMENT)
        self.addCleanup(context.close)
        return context.new_page()

    def crowd(self, owner: Page, pid: str) -> list[str]:
        """Four more people, signed up once, in the workspace and on the space."""
        keys = []
        for index, name in enumerate(CROWD, 1):
            key = f"crowd{index}"
            if key not in self.states:
                email = f"{key}.live+{STAMP}@example.test"
                page = self.page(None)
                page.goto("/sign-up")
                page.get_by_label("Name").fill(name)
                page.get_by_label("Email").fill(email)
                page.get_by_label("Password").fill(PASSWORD)
                page.get_by_role("button", name="Create account").click()
                expect(page.get_by_role("heading", level=1, name="Home")).to_be_visible()
                type(self).states[key] = page.context.storage_state()
                PEOPLE[key] = {"name": name, "email": email, "id": self.api(page, "GET", "/api/v1/me", status=200)["user"]["id"]}
                page.context.close()
                self.api(owner, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/members", {"email": email, "role": "member"}, status=201)
            self.api(owner, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": PEOPLE[key]["id"]}, "role": "contributor"}, status=201)
            keys.append(key)
        return keys

    def join(self, page: Page, pid: str, *, camera: bool = False) -> None:
        page.goto(f"/projects/{pid}")
        header = page.locator("header.top, header.phead")
        join = header.get_by_role("button", name="Join", exact=True)
        expect(join).to_be_visible()
        join.click()
        confirm_preview(page)  # every way into a call opens the preview first (#1706)
        expect(self.bar(page).get_by_role("status").first).to_contain_text("Live", timeout=30000)
        if camera:
            self.bar(page).get_by_role("button", name=re.compile("^Camera off")).click()
            expect(self.bar(page).get_by_role("button", name=re.compile("^Camera on"))).to_be_visible(timeout=30000)

    def tiles_fit(self, page: Page, count: int, what: str) -> None:
        """Every person has a tile, all of them inside the window, none too small to read a face in, and the page does not scroll sideways."""
        view = page.get_by_role("region", name="Call view")
        tiles = view.locator(".lv-grid > .lv-tile")
        expect(tiles).to_have_count(count, timeout=30000)
        size = page.viewport_size
        boxes = tiles.evaluate_all("els => els.map((e) => { const b = e.getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; })")
        for x, y, width, height in boxes:
            self.assertGreaterEqual(x, -0.5, what)
            self.assertGreaterEqual(y, -0.5, what)
            self.assertLessEqual(x + width, size["width"] + 0.5, what)
            self.assertLessEqual(y + height, size["height"] + 0.5, what)
            self.assertGreaterEqual(min(width, height), 56, f"{what}: a tile is big enough to read a face in")
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"), 0, f"{what}: no sideways scroll")

    def test_01_two_four_and_nine_people_and_a_shared_screen(self) -> None:
        self.seed()
        owner = self.page("ada")
        for dark in (False, True):
            theme = "dark" if dark else "light"
            for win in WINDOWS:
                touch = win == "390"
                tag = f"{theme}-{win}"
                project = self.api(owner, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/projects", {"name": f"Crowd {tag}", "visibility": "restricted"}, status=201)
                pid = project["id"]
                for key in ("nia", "jonas", "kai", "lee"):
                    self.api(owner, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": PEOPLE[key]["id"]}, "role": "contributor"}, status=201)
                crowd = self.crowd(owner, pid)
                nia = self.page("nia")
                nia.goto(f"/projects/{pid}")
                self.call(nia)
                self.bar(nia).get_by_role("button", name=re.compile("^Camera off")).click()
                expect(self.bar(nia).get_by_role("button", name=re.compile("^Camera on"))).to_be_visible(timeout=30000)
                viewer = self.window("ada", win, dark)
                self.join(viewer, pid)
                header = viewer.locator("header.top, header.phead")
                view = viewer.get_by_role("region", name="Call view")
                press = (lambda locator: locator.tap()) if touch else (lambda locator: locator.click())
                press(header.get_by_role("button", name="In call", exact=True))
                expect(view).to_be_visible()
                view.get_by_role("radio", name="Grid").click()

                # Two people: one row, two columns.
                self.tiles_fit(viewer, 2, f"{tag} two")
                self.capture(viewer, f"{tag}-grid-2")
                press(view.get_by_role("radio", name="Speaker"))
                expect(view.locator(".lv-big .lv-tile")).to_have_count(1)
                self.capture(viewer, f"{tag}-speaker-2")
                press(view.get_by_role("radio", name="Grid"))

                # Four people: 2 × 2.
                others = []
                for key, camera in (("jonas", True), ("kai", False)):
                    page = self.page(key)
                    self.join(page, pid, camera=camera)
                    others.append(page)
                self.tiles_fit(viewer, 4, f"{tag} four")
                columns = viewer.locator(".lv-grid > .lv-tile").evaluate_all("els => new Set(els.map((e) => Math.round(e.getBoundingClientRect().x))).size")
                self.assertEqual(columns, 2, "four people are two columns")
                self.capture(viewer, f"{tag}-grid-4")

                # Nine: 3 × 3 on a computer, two columns on a phone.
                for key in ("lee", *crowd):
                    page = self.page(key)
                    self.join(page, pid)
                    others.append(page)
                self.tiles_fit(viewer, 9, f"{tag} nine")
                columns = viewer.locator(".lv-grid > .lv-tile").evaluate_all("els => new Set(els.map((e) => Math.round(e.getBoundingClientRect().x))).size")
                self.assertEqual(columns, 2 if touch else 3, "nine people are three columns on a computer and two on a phone")
                self.capture(viewer, f"{tag}-grid-9")
                press(view.get_by_role("radio", name="Speaker"))
                expect(view.locator(".lv-side .lv-tile")).to_have_count(8)
                self.capture(viewer, f"{tag}-speaker-9")

                # A shared screen: big, the people beside it (a row under it on a phone).
                self.bar(nia).get_by_role("button", name="Share a window, tab or screen").click()
                screen = view.locator(".lv-big .lv-screen")
                expect(screen).to_be_visible(timeout=20000)
                viewer.wait_for_function("() => { const v = document.querySelector('.lv-screen video'); return v && v.videoWidth > 0; }", timeout=30000)
                expect(view.locator(".lv-side .lv-tile")).to_have_count(9)
                self.capture(viewer, f"{tag}-screen-9")
                press(view.get_by_role("radio", name="Grid"))
                self.capture(viewer, f"{tag}-screen-grid-9")

                for page in (viewer, *others, nia):
                    leave = self.bar(page).get_by_role("button", name="Leave", exact=True)
                    if leave.count():
                        leave.click()
                    page.context.close()


if __name__ == "__main__":
    unittest.main()
