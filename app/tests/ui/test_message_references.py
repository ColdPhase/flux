"""Browser tests for old map addresses and for file details in the message (#469, F-026 §6).

Runs with the other tests/ui journeys through scripts/check_ui.sh; FLUX_UI_BROWSER selects chromium (default) or webkit.
Since C-75 (#1688) removed the map, nothing is cited any more (a message was no longer citable since #867, a thought went with the map).
A map's or a thought's address pasted before (a thought's Copy link, #1376) stays in the message as the plain text it was written as: no
chip, no link and no link card, in a conversation, a thread and a task's discussion. (A message's old thought card is the API's: it reads
as a card with the thought's words and no target, app/tests/app/message-references.test.ts.) A file row names the pages, rows or playing
time the server read from its bytes.
"""

from __future__ import annotations

import os
import re
import struct
import time
import unittest
import uuid

from playwright.sync_api import Browser, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, start_forwarder

UI_BROWSER = os.environ.get("FLUX_UI_BROWSER", "chromium")
if UI_BROWSER not in ("chromium", "webkit"):
    raise ValueError(f"FLUX_UI_BROWSER must be chromium or webkit, got {UI_BROWSER!r}")

PASSWORD = "references need a place"
STAMP = int(time.time() * 1000)
PEOPLE = {"ada": ("Ada Kowalska", f"ada.refs+{STAMP}@example.test"), "jonas": ("Jonas Berg", f"jonas.refs+{STAMP}@example.test"),
          "kai": ("Kai Lund", f"kai.refs+{STAMP}@example.test")}
ZERO = "00000000-0000-4000-8000-000000000000"
PDF = (b"%PDF-1.4\n1 0 obj\n<< /Type /Pages /Kids [2 0 R 3 0 R] /Count 2 >>\nendobj\n2 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n"
       b"3 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n%%EOF")
CSV = b"bed,reading\nfar east,-112\nnear,-80\nhedge,-95\n"


def wav(seconds: int, rate: int = 8000) -> bytes:
    data = bytes(seconds * rate * 2)
    header = (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
              + b"data" + struct.pack("<I", len(data)))
    return header + data


class MessageReferences(unittest.TestCase):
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
        contexts = {}
        for key, (name, email) in PEOPLE.items():
            context = cls.browser.new_context(base_url=ORIGIN, service_workers="block")
            response = context.request.post("/api/auth/sign-up/email", data={"email": email, "password": PASSWORD, "name": name}, headers={"origin": ORIGIN})
            assert response.status == 200, response.text()
            cls.ids[key] = context.request.get("/api/v1/me").json()["user"]["id"]
            cls.states[key] = context.storage_state()
            contexts[key] = context

        def post(who: str, path: str, body: dict) -> dict:
            response = contexts[who].request.post(path, data=body, headers={"origin": ORIGIN, "idempotency-key": str(uuid.uuid4())})
            assert response.status in (200, 201), f"{path}: {response.status} {response.text()}"
            return response.json()

        def upload(who: str, project: str, name: str, data: bytes) -> str:
            response = contexts[who].request.post(f"/api/v1/projects/{project}/files?uploadId={uuid.uuid4()}&name={name}", data=data,
                                                  headers={"origin": ORIGIN, "content-type": "application/octet-stream"})
            assert response.status == 201, response.text()
            return response.json()["id"]

        ws = post("ada", "/api/v1/workspaces", {"name": "Community garden"})
        for key in ("jonas", "kai"):
            post("ada", f"/api/v1/workspaces/{ws['id']}/members", {"email": PEOPLE[key][1], "role": "member"})
        open_project = post("ada", f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Garden sensors", "visibility": "workspace"})["id"]
        cls.ids.update(workspace=ws["id"], project=open_project)
        def root(who: str, body: str, files: list[str] | None = None) -> dict:
            payload = {"body": body, "clientMessageId": str(uuid.uuid4())}
            if files:
                payload["attachmentIds"] = files
            return post(who, f"/api/v1/projects/{open_project}/conversations", payload)

        # Addresses of a space's map thought and of My map, as a thought's Copy link wrote them before C-75.
        cls.ids["old_thought_link"] = f"{ORIGIN}/projects/{open_project}/map/{ZERO}#thought-{ZERO}"
        cls.ids["old_map_link"] = f"{ORIGIN}/map/{ZERO}"
        pasted = root("ada", f"See {cls.ids['old_thought_link']} and {cls.ids['old_map_link']}")
        cls.ids.update(pasted=pasted["messages"][0]["id"], pasted_root=pasted["id"])
        reply = post("ada", f"/api/v1/conversations/{pasted['id']}/messages", {"body": f"Also {cls.ids['old_thought_link']}", "clientMessageId": str(uuid.uuid4())})
        cls.ids["pasted_reply"] = reply["id"]
        task = post("ada", f"/api/v1/projects/{open_project}/work", {"title": "Mount the panel"})
        post("ada", f"/api/v1/work/{task['id']}/discussion", {"body": f"Here: {cls.ids['old_thought_link']}", "clientMessageId": str(uuid.uuid4())})
        cls.ids["pasted_task"] = task["id"]
        cls.ids["files"] = root("ada", "Drawing, readings and a note", [
            upload("ada", open_project, "probe-v2-drawing.pdf", PDF), upload("ada", open_project, "lora-range-far-beds.csv", CSV),
            upload("ada", open_project, "voice-note.wav", wav(3)), upload("ada", open_project, "plain-notes.txt", b"a,b\n1,2\n"),
            upload("ada", open_project, "not-really.pdf", b"hello world")])["messages"][0]["id"]
        for context in contexts.values():
            context.close()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def page(self, who: str = "ada", phone: bool = False, dark: bool = False, path: str | None = None) -> Page:
        options: dict = {"base_url": ORIGIN, "locale": "en-GB", "timezone_id": "Europe/Warsaw", "storage_state": self.states[who],
                         "color_scheme": "dark" if dark else "light"}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=DESKTOP, device_scale_factor=1)
        context = self.browser.new_context(service_workers="block", **options)
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        page.goto(path or f"/projects/{self.ids['project']}")
        return page

    def test_e_an_old_map_address_in_a_message_is_plain_text_where_it_was_pasted(self) -> None:
        """C-75 (#1688): no chip, no link and no link card; the words are there as they were written, for every reader."""
        project = self.ids["project"]
        places = {
            "conversation": (f"/projects/{project}", f"#message-{self.ids['pasted']}", (self.ids["old_thought_link"], self.ids["old_map_link"])),
            "thread": (f"/projects/{project}/conversations/{self.ids['pasted_root']}", f"[data-message-id='{self.ids['pasted_reply']}'], #message-{self.ids['pasted_reply']}",
                       (self.ids["old_thought_link"],)),
            "task": (f"/projects/{project}/tasks?open=work:{self.ids['pasted_task']}", "[aria-label='Task activity']", (self.ids["old_thought_link"],)),
        }
        for who in ("ada", "kai"):
            for place, (path, scope, links) in places.items():
                with self.subTest(who=who, place=place):
                    page = self.page(who, path=path)
                    where = page.locator(scope).first
                    for link in links:
                        expect(where).to_contain_text(link)
                    expect(where.locator(".ref-chip, .ref-card, .link-preview")).to_have_count(0)
                    expect(where.locator("a[href*='/map']")).to_have_count(0)

    def test_f_a_file_row_names_its_pages_rows_or_playing_time(self) -> None:
        for phone in (False, True):
            with self.subTest(phone=phone):
                page = self.page("jonas", phone=phone)
                rows = page.locator(f"#message-{self.ids['files']} .file-row")
                expect(rows).to_have_count(5)
                expect(rows.nth(0).locator("small")).to_have_text(re.compile(r"^PDF · 2 pages · \d+ B$"))
                expect(rows.nth(1).locator("small")).to_have_text(re.compile(r"^Table · 3 rows · \d+ B$"))
                expect(rows.nth(2).locator(".voice-note__line")).to_contain_text("0:03")
                expect(rows.nth(3).locator("small")).to_have_text(re.compile(r"^Document · \d+ B$"))
                # A name alone says nothing: a ".pdf" that is not one has no pages.
                expect(rows.nth(4).locator("small")).to_have_text(re.compile(r"^PDF · \d+ B$"))

    def test_g_a_voice_note_plays_and_pauses_for_its_reader(self) -> None:
        """#469: actual playback of a stored voice note (the server read its 3 s from the bytes; the player must agree)."""
        for phone in (False, True):
            with self.subTest(phone=phone):
                page = self.page("jonas", phone=phone)
                heard: list[str] = []
                page.on("pageerror", lambda error: heard.append(f"pageerror {error}"))
                page.on("console", lambda message: heard.append(f"{message.type}: {message.text}") if message.type in ("error", "warning") else None)
                page.wait_for_load_state("networkidle")
                selector = f"#message-{self.ids['files']} .voice-note"
                note = page.locator(selector)
                expect(note.locator(".voice-note__line")).to_contain_text("0:03")
                note.get_by_role("button", name=re.compile("^Play voice-note.wav")).click()
                # The element is looked up on every poll: what matters is the one on the page, not one held from before.
                state = "(() => { const a = document.querySelector(%r + ' audio'); return a ? { paused: a.paused, t: a.currentTime, ready: a.readyState, net: a.networkState, error: a.error ? a.error.code : null, src: (a.currentSrc || a.src || '').slice(0, 10), duration: a.duration } : null; })()" % selector
                try:
                    page.wait_for_function("() => { const s = %s; return !!s && s.t > 0.2 && !s.paused; }" % state, timeout=15000)
                except Exception:
                    self.fail(f"the voice note did not start playing after one press: {page.evaluate('() => ' + state)} at {page.url}, {page.locator('.voice-note').count()} voice notes, {page.locator('audio').count()} audio elements; heard {heard}; page says {page.locator('body').inner_text()[:300]!r}")
                seen = page.evaluate("() => " + state)
                self.assertIsNone(seen["error"], seen)
                self.assertAlmostEqual(seen["duration"], 3.0, delta=0.2, msg="the player agrees with the duration the server read")
                note.get_by_role("button", name=re.compile("^Pause voice-note.wav")).click()
                self.assertTrue(page.evaluate("() => " + state)["paused"])


if __name__ == "__main__":
    unittest.main()
