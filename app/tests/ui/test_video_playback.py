"""Browser tests for videos that play inside Flux (C-61, #1352, #1761): the large frame in the message with its poster, play glyph and time,
playing in place with the browser's controls, the frame's full-screen button, Download in the message's ⋯ menu only, one video at a time,
leaving the conversation, seeking by byte ranges, a video being prepared or not playable, the composer's poster and limits, and the phone.

Runs through scripts/check_ui.sh test_video_playback (FLUX_UI_BROWSER selects chromium, the default, or webkit). The test stack gives the
API FLUX_VIDEO_MAX_MIB=12. The API half (ranges, limits, sniffing, access, posters) is tests/app/video-files.test.ts.

What a test browser decodes depends on its build: Playwright's Chromium and its Linux WebKit ship without some proprietary codecs (H.264/AAC
above all). The tests ask the browser what it plays (`canPlayType`), print it, and assert what Flux must do in each case: play and seek
where the browser can, and say "This video can’t be played here." (Download stays in ⋯) where it cannot. The VP9 WebM fixture is the one a
Chromium of the test image plays; a file whose codec nothing plays (the MOV with its codec's name changed) is the deterministic negative.
"""

from __future__ import annotations

import json
import os
import re
import time
import unittest
import uuid
from pathlib import Path

from playwright.sync_api import Browser, Page, expect, sync_playwright

from test_app_shell import DESKTOP, ORIGIN, PHONE, UPSTREAM, start_forwarder
from test_file_messages import png

UI_BROWSER = os.environ.get("FLUX_UI_BROWSER", "chromium")
if UI_BROWSER not in ("chromium", "webkit"):
    raise ValueError(f"FLUX_UI_BROWSER must be chromium or webkit, got {UI_BROWSER!r}")
SHOTS = os.environ.get("FLUX_UI_SCREENSHOTS")
PASSWORD = "videos need a place"
STAMP = int(time.time() * 1000)
PEOPLE = {"ada": ("Ada Nowak", f"ada.video+{STAMP}@example.test"), "jonas": ("Jonas Berg", f"jonas.video+{STAMP}@example.test")}
FIXTURES = Path(__file__).parent / "fixtures" / "video"
MP4, WEBM, MOV, PORTRAIT = ((FIXTURES / name).read_bytes() for name in ("clip.mp4", "clip.webm", "clip.mov", "portrait.webm"))
# A MOV whose video codec has a name no browser knows: a container that sniffs as a video and plays nowhere.
ODD_CODEC = MOV.replace(b"avc1", b"zzz1")
MIB = 1024 * 1024
MIME = {"webm": 'video/webm; codecs="vp9, opus"', "mp4": 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"'}


class VideoPlayback(unittest.TestCase):
    """One space with five sent videos: two WebMs (the first with a poster), an MP4, a MOV, and a MOV no browser can play."""

    pw = None
    browser: Browser
    states: dict[str, dict] = {}
    ids: dict[str, str] = {}
    plays: dict[str, str] = {}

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
        # What this browser decodes (the build decides): printed, so the run says what it could and could not play.
        probe = cls.browser.new_page()
        for kind, mime in MIME.items():
            cls.plays[kind] = probe.evaluate("mime => document.createElement('video').canPlayType(mime)", mime)
        probe.close()
        print(f"\n{UI_BROWSER} canPlayType: {cls.plays}")

        def post(path: str, body: dict) -> dict:
            response = contexts["ada"].request.post(path, data=body, headers={"origin": ORIGIN})
            assert response.status in (200, 201), f"{path}: {response.status} {response.text()}"
            return response.json()

        ws = post("/api/v1/workspaces", {"name": "Garden films"})
        post(f"/api/v1/workspaces/{ws['id']}/members", {"email": PEOPLE["jonas"][1], "role": "member"})
        project = post(f"/api/v1/workspaces/{ws['id']}/projects", {"name": "Garden films", "visibility": "restricted"})
        pid = cls.ids["project"] = project["id"]
        post(f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": cls.ids["jonas"]}, "role": "contributor"})

        def send(key: str, name: str, data: bytes, poster: bytes | None = None) -> None:
            response = contexts["ada"].request.post(f"/api/v1/projects/{pid}/files?uploadId={uuid.uuid4()}&name={name}", data=data,
                                                    headers={"origin": ORIGIN, "content-type": "application/octet-stream"})
            assert response.status == 201, response.text()
            staged = response.json()
            assert staged["video"] in ("mp4", "webm", "mov"), staged
            if poster:
                made = contexts["ada"].request.post(f"/api/v1/projects/{pid}/files/{staged['id']}/poster", data=poster,
                                                    headers={"origin": ORIGIN, "content-type": "application/octet-stream"})
                assert made.status == 201, made.text()
            started = post(f"/api/v1/projects/{pid}/conversations", {"body": "", "attachmentIds": [staged["id"]], "clientMessageId": str(uuid.uuid4())})
            cls.ids[key] = started["messages"][0]["id"]
            cls.ids[f"{key}:file"] = staged["id"]
            cls.ids[f"{key}:conversation"] = started["id"]

        bands = [(0.5, (88, 140, 200)), (1.0, (60, 120, 70))]
        send("webm", "Garden walk.webm", WEBM, poster=png(320, 180, bands))
        send("webm2", "Second walk.webm", WEBM)
        send("mp4", "Greenhouse tour.mp4", MP4)
        send("mov", "Compost heap.mov", MOV)
        send("odd", "Odd codec.mov", ODD_CODEC)
        send("portrait", "Portrait walk.webm", PORTRAIT, poster=png(90, 160, bands))
        # A video in a task's comment (no ⋯ menu there): the same frame, with its own Download icon.
        task = post(f"/api/v1/projects/{pid}/work", {"title": "Cut the garden film"})
        cls.ids["task"] = task["id"]
        staged = contexts["ada"].request.post(f"/api/v1/projects/{pid}/files?uploadId={uuid.uuid4()}&name=Task cut.webm", data=WEBM,
                                              headers={"origin": ORIGIN, "content-type": "application/octet-stream"})
        assert staged.status == 201, staged.text()
        cls.ids["task:file"] = staged.json()["id"]
        cls.ids["task:comment"] = post(f"/api/v1/work/{task['id']}/discussion", {"body": "First cut", "attachmentIds": [staged.json()["id"]],
                                                                                 "clientMessageId": str(uuid.uuid4()), "kind": "text"})["id"]
        # The worker reads the picture's size when it picks the video up (C-96, migration 0128): the contract carries it from then on.
        for _ in range(120):
            read = contexts["ada"].request.get(f"/api/v1/files/{cls.ids['portrait:file']}/video-state")
            assert read.status == 200, read.text()
            if read.json().get("width"):
                break
            time.sleep(0.5)
        assert read.json()["width"] == 90 and read.json()["height"] == 160, read.json()
        # The worker is done with every video before the tests start: a phone's MP4 or MOV gets its copy (or `failed`, where the sandbox is not there), so what a
        # test sees is settled. The newest video goes first, so these are the last.
        cls.real: dict[str, str] = {}
        for key in ("webm", "webm2", "mp4", "mov", "odd", "portrait", "task"):
            for _ in range(240):
                state = contexts["ada"].request.get(f"/api/v1/files/{cls.ids[f'{key}:file']}/video-state").json().get("videoState")
                if state != "preparing":
                    break
                time.sleep(0.5)
            cls.real[key] = state
        print(f"{UI_BROWSER} videoState after the worker: {cls.real}")
        for context in contexts.values():
            context.close()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.browser.close()
        cls.pw.stop()

    def page(self, who: str = "jonas", phone: bool = False, states: dict[str, str] | None = None, dark: bool = False, streams: list | None = None, before=None) -> Page:
        options: dict = {"base_url": ORIGIN, "locale": "en-GB", "timezone_id": "Europe/Warsaw", "storage_state": self.states[who]}
        if phone:
            options.update(viewport=PHONE, device_scale_factor=3, is_mobile=True, has_touch=True)
        else:
            options.update(viewport=DESKTOP, device_scale_factor=1)
        if dark:
            options["color_scheme"] = "dark"
        context = self.browser.new_context(service_workers="block", **options)
        self.addCleanup(context.close)
        if streams is not None:
            # The live stream is answered here, so a test sends the event the worker records when a video is done (`<place>.video_ready.v1`).
            context.route_web_socket(re.compile(r".*/api/v1/stream.*"), lambda route: streams.append(route))
        if states is not None:
            # The server's `videoState` (C-96, #1761) is put on the files the page reads, and answered for the frame's own question (`/video-state`), so the frame's
            # states are seen without a conversion: every JSON answer that names one of these files gets its state. `window.__states` can change while the page lives.
            context.add_init_script("""(states => {
                window.__states = states;
                const real = window.fetch.bind(window);
                const walk = node => {
                    if (Array.isArray(node)) node.forEach(walk);
                    else if (node && typeof node === 'object') {
                        if (window.__states[node.id] && node.video) node.videoState = window.__states[node.id];
                        Object.values(node).forEach(walk);
                    }
                };
                window.fetch = async (...args) => {
                    const url = typeof args[0] === 'string' ? args[0] : (args[0].url || String(args[0]));
                    const asked = url.match(new RegExp('/api/v1/files/([0-9a-f-]{36})/video-state'));
                    if (asked && window.__states[asked[1]]) return new Response(JSON.stringify({ videoState: window.__states[asked[1]] }), { status: 200, headers: { 'content-type': 'application/json' } });
                    const response = await real(...args);
                    if (!(response.headers.get('content-type') || '').includes('json')) return response;
                    const text = await response.clone().text();
                    if (!Object.keys(window.__states).some(id => text.includes(id))) return response;
                    const data = JSON.parse(text);
                    walk(data);
                    return new Response(JSON.stringify(data), { status: response.status, statusText: response.statusText, headers: response.headers });
                };
            })(%s)""" % json.dumps(states))
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], "no uncaught page errors"))
        if before:
            before(page)
        page.goto(f"/projects/{self.ids['project']}")
        expect(page.locator(f"#message-{self.ids['odd']}")).to_be_visible()
        return page

    def shot(self, page: Page, name: str) -> None:
        if SHOTS:
            page.wait_for_timeout(400)
            page.screenshot(path=os.path.join(SHOTS, f"{name}.png"))

    def frame(self, page: Page, key: str):
        return page.locator(f"#message-{self.ids[key]} .video-frame")

    def menu(self, page: Page, key: str):
        """The message's ⋯ menu on a computer: hover the message, press More actions."""
        message = page.locator(f"#message-{self.ids[key]}")
        message.hover()
        message.get_by_role("button", name="More actions").click()
        return page.get_by_role("menu", name="Message actions")

    def test_the_frame_shows_its_poster_plays_in_place_and_seeks_from_ranges(self) -> None:
        page = self.page()
        frame = self.frame(page, "webm")
        # The poster the sender's browser drew fills the frame, read through the access-checked route like any picture.
        poster = frame.locator("img.video-frame__poster[src^='blob:']")
        expect(poster).to_be_visible()
        self.assertTrue(poster.evaluate("image => image.naturalWidth > 0 && image.naturalWidth <= 640"), "the poster is a decoded picture of at most 640 px")
        expect(frame.locator(".video-frame__play")).to_be_visible()
        expect(frame.locator(".video-frame__time")).to_have_text("0:02")
        box = frame.bounding_box()
        self.assertAlmostEqual(box["width"], 360, delta=1, msg="a large frame: 360 px wide on a computer")
        self.assertAlmostEqual(box["width"] / box["height"], 16 / 9, delta=0.03, msg="in the video's own shape")
        # Download is the ⋯ menu's alone: no link, no download button on the frame, and no file row beside it.
        expect(frame.locator("a, [download]")).to_have_count(0)
        expect(page.locator(f"#message-{self.ids['webm']} .file-row")).to_have_count(0)
        # An MP4 sent without a poster is the same frame with its name instead of the picture, in 16:9.
        plain = self.frame(page, "mp4")
        expect(plain.locator(".video-frame__name")).to_have_text("Greenhouse tour.mp4")
        expect(plain.locator(".video-frame__poster")).to_have_count(0)
        self.assertAlmostEqual(plain.bounding_box()["width"] / plain.bounding_box()["height"], 16 / 9, delta=0.03)
        self.shot(page, "video-frame-1440")

        answers: list[tuple[int, str | None, str | None]] = []
        page.on("response", lambda response: answers.append((response.status, response.request.headers.get("range"), response.headers.get("content-range")))
                if response.url.endswith(f"/api/v1/files/{self.ids['webm:file']}/video") else None)
        frame.get_by_role("button", name="Play Garden walk.webm").click()
        expect(page.get_by_role("dialog")).to_have_count(0)  # it plays in the message, not in a viewer
        video = frame.locator("video.video-frame__video")
        if not self.plays["webm"]:
            # A browser without VP9 says so on the frame (still a deterministic outcome of the same file).
            expect(frame.get_by_text("This video can’t be played here.")).to_be_visible()
            return
        expect(video).to_have_attribute("src", f"/api/v1/files/{self.ids['webm:file']}/video")
        for attribute in ("controls", "playsinline"):
            self.assertTrue(video.evaluate(f"v => v.hasAttribute('{attribute}')"), attribute)
        self.assertEqual(video.get_attribute("preload"), "metadata")
        page.wait_for_function("() => { const v = document.querySelector('video.video-frame__video'); return v && v.readyState >= 1; }")
        self.assertAlmostEqual(video.evaluate("v => v.duration"), 2.0, delta=0.3)
        # The press is the press that plays it: one click, no second one on a poster (#1424).
        page.wait_for_function("() => { const v = document.querySelector('video.video-frame__video'); return v && (!v.paused || v.currentTime > 0); }", timeout=15000)
        self.assertTrue(video.evaluate("v => v.hasAttribute('controls') && !v.error"), "the browser's controls are there and the file plays")
        after = frame.bounding_box()
        self.assertAlmostEqual(after["width"], box["width"], delta=0.5, msg="the frame keeps its size when it plays")
        self.assertAlmostEqual(after["height"], box["height"], delta=0.5)
        self.shot(page, "video-frame-playing-1440")
        # It seeks: the browser asked the server for byte ranges, and the server answered 206 with the exact Content-Range.
        video.evaluate("v => { v.currentTime = 1.5; }")
        page.wait_for_function("() => { const v = document.querySelector('video.video-frame__video'); return !v.seeking && v.currentTime >= 1.4; }")
        partial = [item for item in answers if item[0] == 206]
        if UI_BROWSER == "chromium":
            self.assertTrue(partial, f"the browser used range requests: {answers}")
            self.assertTrue(all(item[1] and item[1].startswith("bytes=") for item in partial), partial)
            self.assertTrue(all(re.fullmatch(r"bytes \d+-\d+/\d+", item[2] or "") for item in partial), partial)
        # Playwright's Linux WebKit (GStreamer) fetches a small file whole, with no Range header; Safari's own media stack asks for
        # `bytes=0-1` first and cannot play without the 206. The server's side of that, whichever browser asked, is answered here and
        # for every shape of range in tests/app/video-files.test.ts.
        first = page.request.get(f"/api/v1/files/{self.ids['webm:file']}/video", headers={"range": "bytes=0-1"})
        self.assertEqual(first.status, 206)
        self.assertRegex(first.headers["content-range"], r"^bytes 0-1/\d+$")
        self.assertEqual(first.headers["content-type"], "video/webm")
        self.assertEqual(first.headers["accept-ranges"], "bytes")
        self.assertEqual(first.body(), WEBM[:2])

    def test_the_frame_reads_in_the_dark_theme_too(self) -> None:
        page = self.page(dark=True)
        frame = self.frame(page, "webm")
        expect(frame.locator("img.video-frame__poster")).to_be_visible()
        expect(frame.locator(".video-frame__time")).to_have_text("0:02")
        # The chip and the glyph sit on a dark scrim in both themes: light text on it.
        light = frame.locator(".video-frame__time").evaluate("e => getComputedStyle(e).color.match(/[\\d.]+/g).slice(0, 3).map(Number).every(c => c > 200)")
        self.assertTrue(light, "the time is light on its scrim")
        plain = self.frame(page, "mp4")
        expect(plain.locator(".video-frame__name")).to_be_visible()
        self.shot(page, "video-frame-1440-dark")

    def test_one_video_plays_at_a_time_and_leaving_the_conversation_stops_it(self) -> None:
        if not self.plays["webm"]:
            self.skipTest("this browser build has no VP9 decoder")
        page = self.page()
        first, second = self.frame(page, "webm"), self.frame(page, "webm2")
        first.get_by_role("button", name="Play Garden walk.webm").click()
        one = first.locator("video.video-frame__video")
        # Looped and muted, so it is still playing when the other one starts (the clip is two seconds long).
        one.evaluate("v => { v.loop = true; v.muted = true; return v.play(); }")
        page.wait_for_function("() => !document.querySelector('video.video-frame__video').paused")
        second.get_by_role("button", name="Play Second walk.webm").click()
        two = second.locator("video.video-frame__video")
        page.wait_for_function("""() => { const v = document.querySelectorAll('video.video-frame__video')[1]; return v && !v.paused; }""", timeout=15000)
        # The `play` event (which pauses the first) is queued after play() itself, so it is waited for, not read at once.
        page.wait_for_function("() => document.querySelectorAll('video.video-frame__video')[0].paused", timeout=5000)
        self.assertFalse(two.evaluate("v => v.paused"))
        # Leaving the conversation stops the video and its download: the player is gone, paused and with no source.
        two.evaluate("v => { window.__left = v; }")
        page.get_by_role("navigation", name="Places").get_by_role("link", name="Home").click()
        expect(page.locator("video")).to_have_count(0)
        self.assertTrue(page.evaluate("() => window.__left.paused && !window.__left.getAttribute('src')"))

    def test_playing_from_the_keyboard_moves_the_focus_to_the_player(self) -> None:
        if not self.plays["webm"]:
            self.skipTest("this browser build has no VP9 decoder")
        page = self.page()
        frame = self.frame(page, "webm")
        frame.get_by_role("button", name="Play Garden walk.webm").focus()
        page.keyboard.press("Enter")
        # The Play button is replaced by the player: the focus follows it instead of falling to the page.
        expect(frame.locator("video.video-frame__video")).to_be_focused()

    def test_the_full_screen_button_asks_the_browser_and_falls_back_to_the_iphones_player(self) -> None:
        if not self.plays["webm"]:
            self.skipTest("this browser build has no VP9 decoder")
        page = self.page()
        frame = self.frame(page, "webm")
        frame.get_by_role("button", name="Play Garden walk.webm").click()
        video = frame.locator("video.video-frame__video")
        page.wait_for_function("() => document.querySelector('video.video-frame__video').readyState >= 1")
        frame.hover()
        full = frame.get_by_role("button", name="Full screen")
        expect(full).to_be_visible()
        # The browser's own full screen of the video element.
        video.evaluate("v => { window.__fs = []; v.requestFullscreen = () => { window.__fs.push('element'); return Promise.resolve(); }; }")
        full.click()
        self.assertEqual(page.evaluate("window.__fs"), ["element"])
        # iPhone's WebKit has no element full screen, only the video's own player: the same button reaches it.
        video.evaluate("""v => { window.__fs = []; v.requestFullscreen = undefined; v.webkitRequestFullscreen = undefined; v.webkitEnterFullscreen = () => window.__fs.push('webkit'); }""")
        full.click()
        self.assertEqual(page.evaluate("window.__fs"), ["webkit"])

    def test_download_is_in_the_messages_menu_not_on_the_frame(self) -> None:
        page = self.page()
        menu = self.menu(page, "webm")
        items = [text.strip() for text in menu.get_by_role("menuitem").all_inner_texts()]
        self.assertIn("Download", items)
        self.assertLess(items.index("Copy link"), items.index("Download"))
        with page.expect_download() as download:
            menu.get_by_role("menuitem", name="Download").click()
        self.assertEqual(download.value.suggested_filename.replace("_", " "), "Garden walk.webm")  # WebKit writes spaces as underscores
        self.assertEqual(Path(download.value.path()).read_bytes(), WEBM)

    def can_play(self, page: Page, mime: str) -> bool:
        return page.evaluate("mime => document.createElement('video').canPlayType(mime) !== ''", mime)

    def test_a_video_the_browser_cannot_play_says_so_on_its_frame_and_has_download_on_it_and_in_the_menu(self) -> None:
        page = self.page()
        # No browser has a decoder for this codec's name; the container itself is a MOV by its bytes (the server accepted it as one).
        frame = self.frame(page, "odd")
        press = frame.get_by_role("button", name="Play Odd codec.mov")
        if press.count():
            press.click()  # a browser that claims the container finds out when it plays; one that does not already says so
        expect(frame.get_by_text("This video can’t be played here.")).to_be_visible()
        expect(page.get_by_role("dialog")).to_have_count(0)
        expect(frame.get_by_role("alert")).to_have_count(0)
        expect(frame.locator("button")).to_have_count(0)
        save = frame.get_by_role("link", name="Download")
        expect(save).to_have_attribute("href", f"/api/v1/files/{self.ids['odd:file']}")
        self.shot(page, "video-unplayable-1440")
        # The download itself is the whole file, as sent: from the frame, and from the message's menu.
        with page.expect_download() as download:
            save.click()
        self.assertEqual(Path(download.value.path()).read_bytes(), ODD_CODEC)
        menu = self.menu(page, "odd")
        with page.expect_download() as download:
            menu.get_by_role("menuitem", name="Download").click()
        self.assertEqual(download.value.suggested_filename.replace("_", " "), "Odd codec.mov")  # WebKit writes spaces as underscores
        self.assertEqual(Path(download.value.path()).read_bytes(), ODD_CODEC)

    def test_a_video_being_prepared_plays_its_original_where_the_browser_can_and_says_so_where_it_cannot(self) -> None:
        page = self.page(states={self.ids["webm:file"]: "preparing", self.ids["mp4:file"]: "ready"})
        preparing = self.frame(page, "webm")
        expect(preparing).to_have_attribute("data-video-state", "preparing")
        if self.can_play(page, "video/webm"):
            # The server serves the original while it prepares the copy: Play works, from the original's own address.
            preparing.get_by_role("button", name="Play Garden walk.webm").click()
            expect(preparing.locator("video")).to_have_attribute("src", f"/api/v1/files/{self.ids['webm:file']}/video")
            page.wait_for_function("(id) => { const v = document.querySelector(`#message-${id} video`); return v && v.currentTime > 0; }", arg=self.ids["webm"])
        else:
            expect(preparing.get_by_text("Preparing the video…")).to_be_visible()
            expect(preparing.locator("button, video")).to_have_count(0)
            expect(preparing.locator("img.video-frame__poster")).to_be_visible()  # the sender's poster stays
        expect(self.frame(page, "mp4").get_by_role("button", name="Play Greenhouse tour.mp4")).to_be_visible()
        self.shot(page, "video-states-1440")

    def test_a_failed_video_says_so_with_download_on_the_frame_and_in_the_menu(self) -> None:
        page = self.page(states={self.ids["odd:file"]: "failed"})
        failed = self.frame(page, "odd")
        expect(failed).to_have_attribute("data-video-state", "failed")
        press = failed.get_by_role("button", name="Play Odd codec.mov")
        if press.count():
            press.click()  # the browser claims the container: the original is served as sent and does not play
        expect(failed.get_by_text("This video can’t be played here.")).to_be_visible()
        expect(failed.get_by_role("link", name="Download")).to_have_attribute("href", f"/api/v1/files/{self.ids['odd:file']}")
        with page.expect_download() as download:
            self.menu(page, "odd").get_by_role("menuitem", name="Download").click()
        self.assertEqual(download.value.suggested_filename.replace("_", " "), "Odd codec.mov")

    def test_a_portrait_video_keeps_its_box_from_the_first_paint(self) -> None:
        held: list = []
        # The poster is held back, so the frame is measured before its picture is there and again after.
        page = self.page(states={}, before=lambda page: page.route(
            re.compile(r".*/api/v1/files/[0-9a-f-]{36}$"), lambda route: held.append(route) if route.request.method == "GET" else route.continue_()))
        frame = self.frame(page, "portrait")
        expect(frame).to_be_visible()
        before = frame.bounding_box()
        for _ in range(100):
            if held:
                break
            page.wait_for_timeout(50)
        self.assertTrue(held, "the poster was asked for")
        for route in held:
            route.continue_()
        expect(frame.locator("img.video-frame__poster")).to_be_visible()
        page.wait_for_timeout(300)
        after = frame.bounding_box()
        self.assertGreater(before["height"], before["width"] * 1.3, f"a portrait video's frame is taller than wide before its picture is there: {before}")
        self.assertAlmostEqual(before["height"], after["height"], delta=1)
        self.assertAlmostEqual(before["width"], after["width"], delta=1)
        self.shot(page, "video-portrait-1440")

    def test_a_video_in_a_tasks_comment_is_the_same_frame_with_its_own_download(self) -> None:
        page = self.page(states={})
        page.goto(f"/projects/{self.ids['project']}/tasks?open=work:{self.ids['task']}")
        frame = page.locator(".video-frame").first
        expect(frame).to_be_visible()
        self.assertEqual(frame.locator("button.video-frame__open").count(), 1)
        save = frame.get_by_role("link", name="Download Task cut.webm")
        expect(save).to_have_attribute("href", f"/api/v1/files/{self.ids['task:file']}")
        expect(page.locator(".file-row--preview")).to_have_count(0)  # no row and no dark viewer for a video any more
        if self.can_play(page, "video/webm"):
            frame.get_by_role("button", name="Play Task cut.webm").click()
            expect(frame.locator("video")).to_have_attribute("src", f"/api/v1/files/{self.ids['task:file']}/video")
            expect(page.get_by_role("dialog")).to_have_count(0)  # it plays in place
        with page.expect_download() as download:
            save.click()
        self.assertEqual(Path(download.value.path()).read_bytes(), WEBM)
        self.shot(page, "video-task-comment-1440")

    def test_the_ready_event_moves_the_frame_on_without_a_reload(self) -> None:
        streams: list = []
        page = self.page(states={self.ids["webm2:file"]: "preparing"}, streams=streams)
        page.evaluate("window.__marker = 'same page'")
        frame = self.frame(page, "webm2")
        expect(frame).to_have_attribute("data-video-state", "preparing")
        plays = self.can_play(page, "video/webm")
        if plays:
            frame.get_by_role("button", name="Play Second walk.webm").click()
            video = frame.locator("video")
            expect(video).to_have_attribute("src", f"/api/v1/files/{self.ids['webm2:file']}/video")
            video.evaluate("v => v.pause()")  # a play in progress is never restarted by the swap
        else:
            expect(frame.get_by_text("Preparing the video…")).to_be_visible()
        for _ in range(100):
            if streams:
                break
            page.wait_for_timeout(100)
        self.assertTrue(streams, "the page opened its live stream")
        # The worker is done: the server's answer is now `ready`, and the stream says a video of this space is.
        page.evaluate("id => { window.__states[id] = 'ready'; }", self.ids["webm2:file"])
        streams[-1].send(json.dumps({"type": "event", "cursor": "c1", "id": str(uuid.uuid4()), "kind": "project.video_ready.v1", "workspaceId": "00000000-0000-0000-0000-000000000000",
                                     "objectType": "project", "objectId": self.ids["project"], "createdAt": "2026-12-10T09:00:00.000Z"}))
        expect(frame).to_have_attribute("data-video-state", "ready")
        if plays:
            expect(frame.locator("video")).to_have_attribute("src", f"/api/v1/files/{self.ids['webm2:file']}/video?copy")
        else:
            expect(frame.get_by_role("button", name="Play Second walk.webm")).to_be_visible()
        self.assertEqual(page.evaluate("window.__marker"), "same page", "the page was not reloaded")

    def test_an_mp4_and_a_mov_play_from_their_copy_wherever_the_browser_plays_webm(self) -> None:
        """The server made the copy (C-96): the phone's MP4 and MOV are `ready` and play in a browser with no H.264."""
        page = self.page()
        for key, name in (("mp4", "Greenhouse tour.mp4"), ("mov", "Compost heap.mov")):
            with self.subTest(file=name):
                frame = self.frame(page, key)
                # The test image has the sandbox and ffmpeg: a browser-playable MP4 and MOV are converted, never `failed` (#1761: a run that crashed is a bug).
                self.assertEqual(self.real[key], "ready")
                expect(frame).to_have_attribute("data-video-state", "ready")
                press = frame.get_by_role("button", name=f"Play {name}")
                if self.plays["webm"]:
                    press.click()
                    page.wait_for_function("(id) => { const v = document.querySelector(`#message-${id} video`); return v && (v.readyState >= 1 || v.error); }", arg=self.ids[key])
                    self.assertAlmostEqual(frame.locator("video").evaluate("v => v.duration"), 2.0, delta=0.3)
                    self.assertEqual(frame.locator("video").evaluate("v => v.error"), None)
                elif press.count():
                    press.click()
                    # A browser that has no WebM plays the original where it decodes it, and says so with Download where its player errors. Never a dead frame.
                    page.wait_for_function("(id) => { const f = document.querySelector(`#message-${id} .video-frame`); const v = f && f.querySelector('video'); return !!(f && f.querySelector('.video-frame__note')) || !!(v && v.readyState >= 1); }", arg=self.ids[key])
                    if frame.locator("video").count():
                        self.assertEqual(frame.locator("video").evaluate("v => v.error"), None)
                    else:
                        expect(frame.get_by_text("This video can’t be played here.")).to_be_visible()
                else:
                    expect(frame.get_by_text("This video can’t be played here.")).to_be_visible()

    def test_the_composer_draws_a_poster_sends_a_video_over_five_mib_and_refuses_one_over_the_cap(self) -> None:
        page = self.page("ada")
        field = page.get_by_label("Write a message", exact=True)
        with page.expect_file_chooser() as chooser:
            page.get_by_role("button", name="Attach files").click()
        # Bigger than the 5 MiB of a file and under this stack's 12 MiB video cap: the container of the WebM, then filler.
        filler = 6 * MIB - len(WEBM) - 9
        long_clip = WEBM + b"\xec\x01" + filler.to_bytes(7, "big") + b"\x00" * filler  # an EBML Void element after the Segment
        chooser.value.set_files([{"name": "Long walk.webm", "mimeType": "video/webm", "buffer": long_clip},
                                 {"name": "Too long.mp4", "mimeType": "video/mp4", "buffer": MP4 + b"\x00" * (13 * MIB)}])
        draft = page.get_by_role("list", name="Files in your draft")
        expect(draft.get_by_role("listitem")).to_have_count(2)
        too_long = draft.get_by_role("listitem").filter(has_text="Too long.mp4")
        # A refused file says so on its row, why and how to send the rest under the draft (persona round 26).
        expect(too_long).to_contain_text("Can’t be sent")
        expect(page.locator("[data-refused-file]")).to_have_text("A video can be at most 12 MB. Remove Too long.mp4 to send the rest.")
        long = draft.get_by_role("listitem").filter(has_text="Long walk.webm")
        expect(long).to_contain_text("Ready to send")
        expect(long).to_contain_text("Video · ")
        expect(page.get_by_text("videos 12 MB", exact=False)).to_be_visible()
        too_long.get_by_role("button", name="Remove Too long.mp4").click()
        if self.plays["webm"] and UI_BROWSER == "chromium":
            expect(long.locator("img[src^='blob:']")).to_be_visible(timeout=20000)
        self.shot(page, "video-composer-1440")
        field.fill("A long walk through the beds")
        field.press("Enter")
        message = page.locator(".message-bubble").filter(has_text="A long walk through the beds").last
        expect(message.get_by_role("button", name="Play Long walk.webm")).to_be_visible()
        # Chromium draws the first frame of the clip. Playwright's Linux WebKit (GStreamer) paints a canvas of a video black; Flux then keeps
        # the page icon rather than a black poster, so a poster there is either absent or a real frame (Safari itself is not under test).
        poster = message.locator("img.video-frame__poster[src^='blob:']")
        if UI_BROWSER == "webkit":
            page.wait_for_timeout(4000)
        if self.plays["webm"] and (UI_BROWSER == "chromium" or poster.count()):
            expect(poster).to_be_visible(timeout=20000)
            # A frame of the video, not a black rectangle: the clip's colour bars at 0.1 s are bright.
            brightness = poster.evaluate("""async image => {
                await image.decode();
                const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
                const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
                const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
                let total = 0; for (let i = 0; i < data.length; i += 4) total += (data[i] + data[i + 1] + data[i + 2]) / 3;
                return total / (data.length / 4);
            }""")
            self.assertGreater(brightness, 40, f"the poster drawn in {UI_BROWSER} shows the video's first frame (mean brightness {brightness:.1f})")

    def test_the_phone_draws_the_frame_at_the_bubbles_width_and_plays_it_in_place(self) -> None:
        for dark in (False, True):
            with self.subTest(dark=dark):
                page = self.page(phone=True, dark=dark)
                frame = self.frame(page, "webm")
                frame.scroll_into_view_if_needed()
                box = frame.bounding_box()
                bubble = page.locator(f"#message-{self.ids['webm']} .message-bubble").bounding_box()
                self.assertLessEqual(box["x"] + box["width"], PHONE["width"] + 0.5, "the frame fits the phone")
                self.assertGreaterEqual(box["width"], bubble["width"] - 28, "it fills the bubble")
                self.assertGreater(box["height"], 120, "a large frame, not a 56 px row")
                expect(frame.locator("img.video-frame__poster")).to_be_visible()
                expect(frame.locator(".video-frame__time")).to_have_text("0:02")
                self.shot(page, f"video-frame-390-{'dark' if dark else 'light'}")
                if not self.plays["webm"]:
                    continue
                frame.get_by_role("button", name="Play Garden walk.webm").click()
                expect(page.get_by_role("dialog")).to_have_count(0)
                video = frame.locator("video.video-frame__video")
                expect(video).to_be_visible()
                page.wait_for_function("() => document.querySelector('video.video-frame__video').readyState >= 1")
                inside, now = video.bounding_box(), frame.bounding_box()
                self.assertLessEqual(inside["width"], now["width"] + 0.5)
                self.assertLessEqual(inside["height"], now["height"] + 0.5)
                self.assertTrue(video.evaluate("v => v.hasAttribute('controls') && v.hasAttribute('playsinline')"))
                # The full-screen button is on the frame without a hover and is a touch target.
                full = frame.get_by_role("button", name="Full screen").bounding_box()
                self.assertGreaterEqual(min(full["width"], full["height"]), 43.999, "the touch minimum")
                self.shot(page, f"video-frame-playing-390-{'dark' if dark else 'light'}")

if __name__ == "__main__":
    unittest.main()
