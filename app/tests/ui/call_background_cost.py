"""What a call's background costs the device (#1708): the measurement the issue asks for, and the budget it is read against.

Not part of the default suite (the name does not match test_*.py). It needs the live stack (the pinned self-hosted SFU), so it runs through
``FLUX_LIVE_UI_PATTERN=call_background_cost.py scripts/check_live_ui.sh`` or ``scripts/ci_test.sh <ref> live chromium call_background_cost``;
the Chromium module measures Chromium, and ``call_background_cost_webkit`` measures WebKit at an iPhone's viewport.

One person (Nia) joins a call with her camera on and another (Jonas) receives it, so the sender really encodes. Chromium's fake camera is
the source. For each CPU slowdown (1x, 4x, 6x: ``Emulation.setCPUThrottlingRate``, which slows the page's main thread only; the
background's worker, #1742, is slowed by the same factor by a shim in ``LONG_TASKS``), each capture size (640x360, 1280x720, 1920x1080, set
on the camera's own track before the processor starts) and each choice (None, Blur, a picture), the harness waits for the first processed
frame and three seconds of warm-up, then watches ten seconds, pressing a key once a second, and records

* the time a frame takes, median and slowest 5 % (p95): the numbers of Flux's own diagnostics row "Background: ..." (the last 60 frames);
* the frames a second the camera is sent at (the sender's own statistics, the diagnostics row "Sending camera");
* main-thread long tasks (> 50 ms, ``PerformanceObserver``): how many, and the longest; long animation frames (Chromium) likewise;
* INP of the window's key presses (Event Timing; p75 and the longest);
* the renderer processes' CPU time over the window (CDP ``SystemInfo.getProcessInfo``), as a share of one core;
* whether the page has a GPU (the WebGL renderer string; SwiftShader and llvmpipe are software). ``FLUX_LIVE_UI_GPU=1`` (local runs only)
  gives the browser this host's GPU (``docker/compose.live.gpu.test.yaml``).

The budget is on a phone-class CPU: Blur at 4x and 640x360 must send at least 15 frames a second, with p95 at most 50 ms a frame and no
long task. A missed budget is recorded with a proposed fix; this file asserts nothing about it, it writes ``background-cost.json`` and a table
to the log, so the numbers are the evidence and not a pass.

WebKit has no CDP and no ``longtask`` entry type: there only the frame times and the sent frame rate are recorded, at the iPhone's viewport.
"""
from __future__ import annotations

import json
import os
import re
import statistics
import time
import unittest
from pathlib import Path

from playwright.sync_api import Page, expect, sync_playwright

from app_select import choose
from call_preview import confirm_preview, join_button, preview
from test_app_shell import DESKTOP, ORIGIN, shot
from test_live_sessions import LIVE, LiveBase, PEOPLE

OUT = Path(os.environ.get("FLUX_UI_SCREENSHOTS", "/screenshots")) / "background-cost"
SIZES = {"640x360": (640, 360), "1280x720": (1280, 720), "1920x1080": (1920, 1080)}
# Key presses during each window, one a second: their Event Timing durations give the window's INP (#1690: p75 <= 100 ms on a computer).
PRESSES = 10
CHOICES = ("None", "Blur", "Sand")
WINDOW = 10.0
WARMUP = 3.0

LONG_TASKS = """
(() => {
  // Every peer connection, so the sender's own statistics can be read: the frames a second the call really sends, per layer.
  window.__pcs = [];
  const PC = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends PC { constructor(...args) { super(...args); window.__pcs.push(this); } };
  window.__long = [];
  try { new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__long.push(e.duration); }).observe({ type: 'longtask', buffered: false }); } catch (e) { window.__longUnsupported = true; }
  // Long animation frames (> 50 ms, Chromium): what a long task cost the page's frames, with the script time in them.
  window.__loaf = [];
  try { new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__loaf.push({ d: e.duration, block: e.blockingDuration || 0 }); }).observe({ type: 'long-animation-frame', buffered: false }); } catch (e) { window.__loaf = null; }
  // CDP's CPU slowdown slows the page's main thread only, not a worker (the fixed loop below shows it). Since #1742 a background is made in its
  // own worker, so the harness slows that worker by the same factor: a shim loaded before the worker's script busy-waits, as each processed
  // frame is made (new VideoFrame), (slowdown - 1) times what that frame took since it was read, which is what a thread slowed by that
  // factor would spend. The worker times a frame after that, so the frame times, the frames sent and the budget all include it.
  window.__workerSlowdown = 1;
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(url, options) {
      const href = new URL(String(url), location.href).href;
      if (!href.includes('/assets/background-worker-')) { super(url, options); return; }
      // The first frames (the model's first run, its GPU programs being built) are not slowed: a start-up cost the budget does not cover.
      const shim = `const SLOW = ${Number(window.__workerSlowdown) || 1}; let lastRead = 0; let made = 0;
        const read = ReadableStreamDefaultReader.prototype.read;
        ReadableStreamDefaultReader.prototype.read = function () { return read.call(this).then((r) => { lastRead = performance.now(); return r; }); };
        const Frame = self.VideoFrame;
        self.VideoFrame = class extends Frame { constructor(...args) {
          if (SLOW > 1 && lastRead && ++made > 3) { const until = performance.now() + (performance.now() - lastRead) * (SLOW - 1); while (performance.now() < until) {} }
          super(...args); } };
        importScripts(${JSON.stringify(href)});`;
      super(URL.createObjectURL(new Blob([shim], { type: 'text/javascript' })), options);
    }
  };
  // Interactions (Event Timing, >= 16 ms): the longest entry of each interactionId is that interaction's latency.
  window.__events = [];
  try { new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.interactionId) window.__events.push({ id: e.interactionId, d: e.duration }); }).observe({ type: 'event', durationThreshold: 16, buffered: false }); } catch (e) { window.__events = null; }
})();
"""


def numbers(text: str) -> list[float]:
    return [float(item) for item in re.findall(r"\d+(?:\.\d+)?", text)]


@unittest.skipUnless(LIVE, "set FLUX_UI_LIVE=1 (scripts/check_live_ui.sh)")
class BackgroundCost(LiveBase):
    results: list[dict] = []

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.webkit = cls.pw.webkit.launch()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.webkit.close()
        super().tearDownClass()

    def engine_page(self, engine: str, who: str) -> Page:
        """Chromium with its fake devices, or WebKit at an iPhone's viewport with its mock devices."""
        if engine == "chromium":
            return self.page(who)
        from test_live_platforms import PROTOTYPE_INSTRUMENT
        from test_live_sessions import INSTRUMENT
        options = {**self.pw.devices["iPhone 13"], "base_url": ORIGIN, "locale": "en-GB", "timezone_id": "Europe/Warsaw"}
        if who in self.states:
            options["storage_state"] = self.states[who]
        context = self.webkit.new_context(**options)
        context.grant_permissions(["microphone", "camera"], origin=ORIGIN)
        # WebKit does not take the instance-level hook of getUserMedia: the prototype's is the one that sees the capture (see live-media.md).
        context.add_init_script("\n".join((INSTRUMENT, PROTOTYPE_INSTRUMENT)))
        self.addCleanup(context.close)
        return context.new_page()

    # ---- Instruments ----

    def slowdown(self, page: Page) -> dict:
        """How much slower a fixed loop runs on the page's main thread and in a dedicated worker than unthrottled, at the current CPU slowdown.
        CDP's throttle is per thread; this records whether a worker (where a background is made since #1742) is slowed too."""
        return page.evaluate("""async () => {
          const body = 'let x = 0; const t0 = performance.now(); for (let i = 0; i < 2e7; i++) x = (x + i * 7) % 1000003; return performance.now() - t0;';
          const main = new Function(body)();
          const url = URL.createObjectURL(new Blob(['onmessage = () => postMessage((() => {' + body + '})())'], { type: 'text/javascript' }));
          const worker = new Worker(url);
          const inWorker = await new Promise((resolve) => { worker.onmessage = (e) => resolve(e.data); worker.postMessage(0); });
          worker.terminate(); URL.revokeObjectURL(url);
          return { mainMs: Math.round(main), workerMs: Math.round(inWorker) };
        }""")

    def gpu(self, page: Page) -> str:
        return page.evaluate("""() => { const c = document.createElement('canvas'); const gl = c.getContext('webgl2') || c.getContext('webgl');
          if (!gl) return 'no WebGL'; const info = gl.getExtension('WEBGL_debug_renderer_info');
          return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); }""")

    def renderer_cpu(self, browser_cdp) -> float:
        """Seconds of CPU the renderer processes have used so far."""
        info = browser_cdp.send("SystemInfo.getProcessInfo")["processInfo"]
        return sum(item["cpuTime"] for item in info if item["type"] == "renderer")

    def outbound(self, page: Page) -> list[dict]:
        """The sender's own statistics for each video layer it sends: size, frames encoded, the reason it is limited."""
        return page.evaluate("""async () => {
          const out = [];
          for (const pc of window.__pcs || []) {
            if (pc.connectionState === 'closed') continue;
            const report = await pc.getStats();
            report.forEach((s) => { if (s.type === 'outbound-rtp' && s.kind === 'video') out.push({ rid: s.rid || '', w: s.frameWidth || 0, h: s.frameHeight || 0, encoded: s.framesEncoded || 0, t: s.timestamp, limit: s.qualityLimitationReason || '' }); });
          }
          return out;
        }""")

    def top_layer_fps(self, before: list[dict], after: list[dict]) -> dict | None:
        """Frames a second of the largest layer that was sent during the window, from the difference of two samples."""
        best = None
        for end in after:
            start = next((item for item in before if item["rid"] == end["rid"]), None)
            if not start or end["t"] <= start["t"]:
                continue
            fps = (end["encoded"] - start["encoded"]) / ((end["t"] - start["t"]) / 1000)
            candidate = {"rid": end["rid"], "width": end["w"], "height": end["h"], "fps": round(fps, 1), "qualityLimitation": end["limit"]}
            if best is None or end["w"] > best["width"]:
                best = candidate
        return best

    @staticmethod
    def phone(page: Page) -> bool:
        return page.viewport_size["width"] <= 640

    def diag(self, page: Page) -> dict:
        """The call's own diagnostics rows: open ⋯, Connection details, read, close."""
        bar = self.bar(page)
        bar.get_by_role("button", name="Call details and more", exact=True).click()
        panel = page.get_by_role("dialog", name="Call details", exact=True)
        details = panel.get_by_role("button", name="Connection details")
        if self.phone(page):
            # WebKit's emulated phone reports the sheet's lower rows "outside of the viewport" after Playwright scrolls to them: scroll and press them in the page.
            shot(page, "live-phone-390-call-details-cost")
            details.evaluate("el => { el.scrollIntoView({ block: 'center' }); el.click(); }")
        else:
            details.click()
        rows = panel.locator(".lv-diag__row")
        expect(rows.filter(has_text="Sending camera").first).to_be_visible(timeout=20000)
        page.wait_for_timeout(2600)
        texts = [row.inner_text().replace("\n", " ") for row in rows.all()]
        panel.get_by_role("button", name="Close", exact=True).evaluate("el => el.click()")
        expect(panel).to_have_count(0)
        out: dict = {"rows": texts}
        for text in texts:
            if "Sending camera" in text:
                size = re.search(r"(\d+)×(\d+)", text)
                fps = re.search(r"([\d.]+)\s*fps", text)
                out["sent"] = {"width": int(size.group(1)) if size else None, "height": int(size.group(2)) if size else None, "fps": float(fps.group(1)) if fps else None}
            if "Background:" in text:
                median = re.search(r"([\d.]+)\s*ms a frame", text)
                p95 = re.search(r"([\d.]+)\s*ms slowest", text)
                if median and p95:
                    out["frame_ms"] = {"median": float(median.group(1)), "p95": float(p95.group(1))}
        return out

    def cannot_change_background(self, page: Page) -> bool:
        """Whether the Camera choice offers no background in this browser (it says one sentence instead of the four tiles)."""
        bar = self.bar(page)
        arrow = bar.get_by_role("button", name="Camera settings", exact=True)
        if arrow.count():
            arrow.click()
        else:
            bar.get_by_role("button", name="Call details and more", exact=True).click()
            page.get_by_role("dialog", name="Call details", exact=True).get_by_role("button", name="Camera settings", exact=False).click()
        panel = page.get_by_role("dialog", name="Camera settings")
        expect(panel).to_be_visible()
        refused = panel.get_by_text("This browser can’t change the background.").count() > 0
        panel.get_by_role("button", name="Close camera settings").click()
        expect(panel).to_have_count(0)
        return refused

    def choose_background(self, page: Page, word: str) -> bool:
        """Choose a background in the Camera choice; False when the choice then says this browser cannot change it (the processor did not start)."""
        bar = self.bar(page)
        arrow = bar.get_by_role("button", name="Camera settings", exact=True)
        if arrow.count():
            arrow.click()
        else:  # a phone's strip has no camera: ⋯ › Camera settings
            bar.get_by_role("button", name="Call details and more", exact=True).click()
            page.get_by_role("dialog", name="Call details", exact=True).get_by_role("button", name="Camera settings", exact=False).click()
        panel = page.get_by_role("dialog", name="Camera settings")
        panel.get_by_role("radio", name=word).click()
        expect(panel.get_by_text("Getting the background ready…")).to_have_count(0, timeout=90000)
        said = panel.inner_text()
        refused = "This browser can’t change the background." in said
        panel.get_by_role("button", name="Close camera settings").click()
        try:
            expect(panel).to_have_count(0)
        except AssertionError:
            print(f"cost: the Camera choice stayed open after Close on {word}: {json.dumps(said[:400])}", flush=True)
            shot(page, f"live-cost-camera-choice-stayed-{word.lower()}")
            raise
        return not refused

    # ---- The measurement ----

    def test_cost_chromium(self) -> None:
        self.measure("chromium")

    def measure(self, ENGINE: str) -> None:
        RATES = (1, 4, 6) if ENGINE == "chromium" else (1,)
        self.seed()
        ada = self.page("ada")
        project = self.api(ada, "POST", f"/api/v1/workspaces/{self.ids['workspace']}/projects", {"name": "Background cost", "visibility": "restricted"}, status=201)
        pid = project["id"]
        for key in ("nia", "jonas"):
            self.api(ada, "POST", f"/api/v1/projects/{pid}/grants", {"principal": {"kind": "human", "id": PEOPLE[key]["id"]}, "role": "contributor"}, status=201)
        nia = self.engine_page(ENGINE, "nia")
        nia.context.add_init_script(LONG_TASKS)
        console: list[str] = []
        failed: list[str] = []
        nia.on("console", lambda message: console.append(f"{message.type}: {message.text}") if message.type in ("error", "warning") else None)
        nia.on("pageerror", lambda error: console.append(f"pageerror: {error}"))
        nia.on("requestfailed", lambda request: failed.append(f"{request.url} {request.failure}"))
        nia.on("response", lambda response: failed.append(f"{response.url} {response.status}") if response.status >= 400 else None)
        nia.goto(f"/projects/{pid}")
        phone = ENGINE != "chromium"
        header = nia.locator("header.phead" if phone else "header.top")
        expect(header).to_be_visible(timeout=20000)
        if phone:  # Call is the first row of the space's More (#1239)
            header.get_by_role("button", name=re.compile("^More")).first.click()
            nia.get_by_role("menu", name="More").get_by_role("menuitem", name=re.compile("^Call")).click()
        else:
            header.get_by_role("button", name=re.compile("^Call$")).click()
        pane = preview(nia)
        expect(pane).to_be_visible(timeout=20000)
        pane.get_by_role("button", name=re.compile("^Camera off")).click()
        expect(pane.get_by_role("button", name=re.compile("^Camera on"))).to_be_visible()
        confirm_preview(nia)
        expect(self.bar(nia)).to_be_visible(timeout=30000)
        try:
            nia.wait_for_function("() => window.__live.tracks.some((t) => t.kind === 'video' && t.readyState === 'live')", timeout=30000)
        except Exception:
            seen = nia.evaluate("() => ({ gum: window.__live.gum, constraints: window.__live.gumConstraints, tracks: window.__live.tracks.map((t) => [t.kind, t.readyState, t.muted, t.label]) })")
            print(f"cost: engine {ENGINE}, no live camera track after Join: {json.dumps(seen)}", flush=True)
            print(f"cost: engine {ENGINE}, the page said: {json.dumps(nia.locator('body').inner_text()[:500])}; console: {json.dumps(console[-8:])}", flush=True)
            raise
        # The other person is on a computer in Chromium, and looks at Nia's camera on the stage, so the largest layer is the one that is sent.
        jonas = self.page("jonas")
        jonas.goto(f"/projects/{pid}")
        jonas.locator("header.top").get_by_role("button", name="Join", exact=True).click()
        confirm_preview(jonas)
        expect(self.bar(jonas).locator(".lv-face")).to_have_count(2, timeout=30000)
        cameras = self.bar(jonas).get_by_role("button", name=re.compile("^Cameras"))
        if cameras.count():
            cameras.first.click()
        jonas.wait_for_timeout(3000)
        gpu = self.gpu(nia)
        capability = nia.evaluate("""() => ({ OffscreenCanvas: typeof OffscreenCanvas, VideoFrame: typeof VideoFrame, createImageBitmap: typeof createImageBitmap,
          MediaStreamTrackProcessor: typeof MediaStreamTrackProcessor, captureStream: typeof HTMLCanvasElement.prototype.captureStream,
          webgl2: !!document.createElement('canvas').getContext('webgl2') })""")
        print(f"cost: engine {ENGINE}, the browser's capability for a background: {json.dumps(capability)}", flush=True)
        if self.cannot_change_background(nia):
            # The engine cannot make a background here: the camera's choice says so in its one sentence, and there is nothing to measure.
            print(f"cost: engine {ENGINE} says \"This browser can\u2019t change the background.\" (the library's own test and SIMD, asked of the browser)", flush=True)
            OUT.mkdir(parents=True, exist_ok=True)
            (OUT / f"background-cost-{ENGINE}.json").write_text(json.dumps([{"engine": ENGINE, "supported": False, "capability": capability, "gpu": gpu}], indent=1), encoding="utf-8")
            for page in (jonas, nia):
                self.bar(page).get_by_role("button", name="Leave", exact=True).click()
            return
        browser_cdp = self.browser.new_browser_cdp_session() if ENGINE == "chromium" else None
        page_cdp = nia.context.new_cdp_session(nia) if ENGINE == "chromium" else None
        print(f"cost: engine {ENGINE}, GPU renderer {gpu!r}", flush=True)
        rows: list[dict] = []
        for rate in RATES:
            if page_cdp:
                page_cdp.send("Emulation.setCPUThrottlingRate", {"rate": rate})
                nia.evaluate(f"window.__workerSlowdown = {rate}")  # the background worker started next is slowed the same way
            slowdown = self.slowdown(nia) if ENGINE == "chromium" else None
            print(f"cost: engine {ENGINE}, CPU slowdown {rate}x: a fixed loop takes {json.dumps(slowdown)}", flush=True)
            for size, (width, height) in (SIZES if ENGINE == "chromium" else {"mock": (0, 0)}).items():
                if ENGINE == "chromium":
                    # The size the processor starts from: the camera's own track, before any background is chosen.
                    self.choose_background(nia, "None")
                    applied = nia.evaluate("""async ([w, h]) => {
                      const track = window.__live.tracks.find((t) => t.kind === 'video' && t.readyState === 'live');
                      await track.applyConstraints({ width: { exact: w }, height: { exact: h }, frameRate: { ideal: 30 } });
                      const s = track.getSettings(); return [s.width, s.height]; }""", [width, height])
                else:  # the engine's mock camera as it is
                    applied = nia.evaluate("""() => { const t = window.__live.tracks.find((x) => x.kind === 'video' && x.readyState === 'live'); const s = t ? t.getSettings() : {}; return [s.width || null, s.height || null]; }""")
                nia.wait_for_timeout(1500)
                for choice in CHOICES:
                    if not self.choose_background(nia, choice):
                        # The files loaded (or not) and the processor did not start: Flux says so in the Camera choice and sends the plain camera.
                        # That is this engine's result; it is recorded as it is, with what the page and the network said.
                        print(f"cost: engine {ENGINE}: after choosing {choice} the Camera choice says \"This browser can\u2019t change the background.\"; "
                              f"console: {json.dumps(console[-10:])}; failed requests: {json.dumps(failed[-10:])}", flush=True)
                        rows.append({"engine": ENGINE, "cpuSlowdown": rate, "capture": size, "choice": choice, "supported": False, "gpu": gpu,
                                     "capability": capability, "console": console[-10:], "failedRequests": failed[-10:]})
                        OUT.mkdir(parents=True, exist_ok=True)
                        (OUT / f"background-cost-{ENGINE}.json").write_text(json.dumps(rows, indent=1, ensure_ascii=False), encoding="utf-8")
                        for page in (jonas, nia):
                            self.bar(page).get_by_role("button", name="Leave", exact=True).click()
                        return
                    nia.wait_for_timeout(int(WARMUP * 1000))
                    nia.evaluate("window.__long.length = 0; if (window.__loaf) window.__loaf.length = 0; if (window.__events) window.__events.length = 0")
                    cpu0 = self.renderer_cpu(browser_cdp) if browser_cdp else None
                    sent0 = self.outbound(nia)
                    t0 = time.monotonic()
                    for _ in range(PRESSES):  # a key press a second, which does nothing in the app: the page's responsiveness alone
                        nia.keyboard.press("Shift")
                        nia.wait_for_timeout(int(WINDOW * 1000 / PRESSES))
                    wall = time.monotonic() - t0
                    sent1 = self.outbound(nia)
                    cpu1 = self.renderer_cpu(browser_cdp) if browser_cdp else None
                    long_tasks = nia.evaluate("window.__long.slice()")
                    loaf = nia.evaluate("window.__loaf && window.__loaf.slice()")
                    events = nia.evaluate("window.__events && window.__events.slice()")
                    unsupported = nia.evaluate("!!window.__longUnsupported")
                    found = self.diag(nia)
                    row = {"engine": ENGINE, "cpuSlowdown": rate, "capture": size, "captureApplied": applied, "choice": choice, "gpu": gpu,
                           "sent": self.top_layer_fps(sent0, sent1), "diagnosticsSent": found.get("sent"), "frameMs": found.get("frame_ms"),
                           "longTasks": None if unsupported else len(long_tasks), "longestTaskMs": None if unsupported or not long_tasks else round(max(long_tasks), 1),
                           "rendererCpuShareOfOneCore": None if cpu0 is None else round((cpu1 - cpu0) / wall, 3), "windowSeconds": round(wall, 1),
                           "longAnimationFrames": None if loaf is None else len(loaf), "longestAnimationFrameMs": None if not loaf else round(max(f["d"] for f in loaf), 1),
                           "inp": self.inp(events), "slowdown": slowdown,
                           "diagnosticsRows": found["rows"]}
                    rows.append(row)
                    print("cost:", json.dumps({key: row[key] for key in row if key != "diagnosticsRows"}), flush=True)
                self.choose_background(nia, "None")
            if page_cdp:
                page_cdp.send("Emulation.setCPUThrottlingRate", {"rate": 1})
        OUT.mkdir(parents=True, exist_ok=True)
        (OUT / f"background-cost-{ENGINE}.json").write_text(json.dumps(rows, indent=1, ensure_ascii=False), encoding="utf-8")
        self.report(rows)
        for page in (jonas, nia):
            self.bar(page).get_by_role("button", name="Leave", exact=True).click()

    @staticmethod
    def inp(events: list[dict] | None) -> dict | None:
        """p75 and the longest of the window's key presses; a press with no entry took under 16 ms (Event Timing's threshold)."""
        if events is None:
            return None
        longest: dict = {}
        for event in events:
            longest[event["id"]] = max(longest.get(event["id"], 0), event["d"])
        values = sorted(list(longest.values()) + [0.0] * max(0, PRESSES - len(longest)))
        return {"p75": round(values[int(0.75 * (len(values) - 1))], 1), "max": round(values[-1], 1), "over16": len(longest)}

    def report(self, rows: list[dict]) -> None:
        print("\ncost table: engine, slowdown, capture, choice | fps sent | frame median/p95 ms | long tasks (longest ms) | long animation frames (longest ms) | INP p75/max ms | renderer CPU (1 = one core)", flush=True)
        for row in rows:
            frame = row["frameMs"] or {}
            sent = row["sent"] or {}
            print(f"cost table: {row['engine']:8} {row['cpuSlowdown']}x {row['capture']:9} {row['choice']:5} | {sent.get('fps')} fps | {frame.get('median')}/{frame.get('p95')} ms | "
                  f"{row['longTasks']} ({row['longestTaskMs']}) | {row.get('longAnimationFrames')} ({row.get('longestAnimationFrameMs')}) | "
                  f"{(row.get('inp') or {}).get('p75')}/{(row.get('inp') or {}).get('max')} | {row['rendererCpuShareOfOneCore']}", flush=True)
        budget = [row for row in rows if row["choice"] == "Blur" and row["cpuSlowdown"] == 4]
        for row in budget:
            frame = row["frameMs"] or {}
            sent = row["sent"] or {}
            met = (sent.get("fps") or 0) >= 15 and (frame.get("p95") or 1e9) <= 50 and row["longTasks"] == 0
            print(f"cost budget (Blur, 4x, {row['capture']}: >= 15 fps, p95 <= 50 ms, no long task): {'MET' if met else 'MISSED'} "
                  f"(fps {sent.get('fps')}, p95 {frame.get('p95')} ms, long tasks {row['longTasks']}, GPU {row['gpu']!r})", flush=True)


if __name__ == "__main__":
    unittest.main()
