"""Opt-in #1689 measurement of the phone's sheets: how soon a tap starts their motion and how smoothly they move, against the budgets below.

Not part of normal test_*.py discovery. Run it through `FLUX_PERF_PHASES=phone ./scripts/check_performance.sh` (the `phone` phase), or
alone with `FLUX_UI_SCREENSHOT_DIR=<dir> ./scripts/check_ui.sh phone_performance`; the report is written to phone-performance.json there.

Setup (#1689): Chromium with a 390x844 touch viewport at DPR 1 (viewport and CPU emulation, not a physical phone), CDP 4x CPU throttling and
Chrome DevTools' "Fast 4G" network preset from the moment each page is up (devtools-frontend `NetworkManager.ts`, read 2026-12-08: 9 Mbit/s down and 1.5 Mbit/s up, each
times 0.9, and 60 ms times 2.75 latency). One space is seeded through the public API with a conversation of 500 messages (with threads), 40
tasks and a Wiki of 20 pages. API, database and worker are uncapped. `FLUX_UI_BROWSER=webkit` runs the same interactions in WebKit at
390x844 without throttling (WebKit has no CDP); its numbers are reported, the budgets are Chromium's.

Interactions, each `FLUX_PHONE_SAMPLES` times (default 20) after `FLUX_PHONE_WARMUPS` (default 3): a task opened and closed from a card in
the conversation, from a Board card and from a List row; a thread opened from Replies; a message's actions (a long press); Create (+); the
task's Owner and Due pickers; Search.

What is measured, in the page (`PROBE`), for every sample:
- tapToMotion: from the trusted tap (its `pointerup`; a long press from the moment its hold ends, `pointerdown` + HOLD_MS) to the frame after
  the first frame in which a sheet (`.ui-overlay`) runs its motion: the following-frame proxy of motion_performance.py, not a raster claim.
- requestsBeforeMotion: resources (API reads and code) that started between the tap and that frame.
- longTasks: long tasks (over 50 ms) that started within 300 ms of the tap.
- droppedPct: frames missed by the page's frame loop while the sheet moves (requestAnimationFrame gaps against 60 Hz). That loop runs on the
  main thread, so it is stricter than the compositor's own frames that a trace counts.
- interaction: the tap's Event Timing latency (the longest entry of its interactionId), whose p75 is held to the INP budget.

The run fails when a budget fails. Observed failures are reported, never hidden.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
import time
import unittest
import uuid

from playwright.sync_api import sync_playwright
from task_view import choose_view, open_view
from test_app_shell import ORIGIN, UPSTREAM, start_forwarder

OUT = Path(os.environ.get("FLUX_UI_SCREENSHOTS", "/screenshots"))
UI_BROWSER = os.environ.get("FLUX_UI_BROWSER", "chromium")
WARMUPS = int(os.environ.get("FLUX_PHONE_WARMUPS", "3"))
SAMPLES = int(os.environ.get("FLUX_PHONE_SAMPLES", "20"))
PASSWORD = "phones should keep up with a thumb"
STAMP = uuid.uuid4().hex[:10]
PHONE = {"width": 390, "height": 844}
CPU = 4
# Chrome DevTools' "Fast 4G" (devtools-frontend front_end/core/sdk/NetworkManager.ts, Fast4GConditions), in bytes a second and ms.
FAST_4G = {"offline": False, "downloadThroughput": 9 * 1000 * 1000 / 8 * 0.9, "uploadThroughput": 1.5 * 1000 * 1000 / 8 * 0.9, "latency": 60 * 2.75}
# The message's long press (work/messageActions.tsx HOLD_MS): its sheet answers the hold, not the release.
HOLD_MS = 450
# The #1689 budgets. tapToMotion and interaction are p75s over each interaction's samples; requestsBeforeMotion and longTasks are counts that
# must be zero in every sample; droppedPct is the share of frames missed over each interaction's samples together.
BUDGETS = {"tapToMotionP75": 100, "requestsBeforeMotion": 0, "longTasks": 0, "longTaskWindowMs": 300, "droppedPct": 5, "interactionP75": 200}
MESSAGES = 500
TASKS = 40
PAGES = 20

PROBE = r"""(() => {
  try { performance.setResourceTimingBufferSize(100000); } catch {}
  const probe = window.__sheetProbe = { armed: null, result: null, longTasks: [], events: [] };
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) probe.longTasks.push({ start: e.startTime, duration: e.duration }); }).observe({ type: 'longtask', buffered: true });
  } catch { probe.longTasks = null; }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.interactionId) probe.events.push({ id: e.interactionId, name: e.name, start: e.startTime, duration: e.duration });
    }).observe({ type: 'event', durationThreshold: 16, buffered: true });
  } catch { probe.events = null; }
  // Report only: the long animation frames (Chromium's Long Animation Frames API), which say what a long task spent its time on: script, the
  // style and layout a script forced, and the frame's own style and layout.
  probe.frames = [];
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) probe.frames.push(e.toJSON()); }).observe({ type: 'long-animation-frame', buffered: true });
  } catch { probe.frames = null; }
  // The sheets of the app are its overlays (ui/Overlay.tsx): `state` is the overlay's data-state while it opens ('open') or leaves ('closing').
  const moving = (state) => [...document.querySelectorAll(`.ui-overlay[data-state="${state}"]`)].some((overlay) =>
    [overlay.querySelector('.ui-overlay__surface'), overlay.querySelector('.ui-scrim')].some((el) => el && el.getAnimations().some((a) => a.playState === 'running')));
  probe.arm = (state, hold) => { probe.result = null; probe.armed = { state, hold }; };
  const begin = (t0) => {
    const armed = probe.armed;
    probe.armed = null;
    const run = { t0, motion: null, end: null, frames: [], timeout: false };
    let seen = null;
    const step = (now) => {
      if (seen !== null) run.frames.push(now);
      if (seen === null && moving(armed.state)) { seen = now; run.frames.push(now); requestAnimationFrame((next) => { run.motion = next - t0; }); }
      else if (seen !== null && run.motion !== null && !moving(armed.state)) { run.end = now - t0; probe.result = run; return; }
      if (now - t0 > 10000) { run.timeout = true; probe.result = run; return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  document.addEventListener('pointerdown', (event) => {
    if (!event.isTrusted || !probe.armed || !probe.armed.hold) return;
    begin(event.timeStamp + probe.armed.hold);
  }, true);
  document.addEventListener('pointerup', (event) => {
    if (!event.isTrusted || !probe.armed || probe.armed.hold) return;
    begin(event.timeStamp);
  }, true);
  probe.read = () => {
    const run = probe.result;
    if (!run || run.timeout || run.motion === null) return run;
    const t0 = run.t0, motionAt = t0 + run.motion;
    const requests = performance.getEntriesByType('resource').filter((e) => e.startTime >= t0 && e.startTime < motionAt).map((e) => e.name.replace(location.origin, ''));
    const long = probe.longTasks === null ? null : probe.longTasks.filter((e) => e.start >= t0 - 1 && e.start < t0 + __WINDOW__ && e.duration > 50);
    const longTasks = long === null ? null : long.map((e) => Math.round(e.duration));
    // Where each one started, from the tap, against the motion's start: what the tap did, or what came after the sheet moved.
    const longTasksAt = long === null ? null : long.map((e) => Math.round(e.start - t0));
    // Each long frame from the tap: its length, its script time, the style and layout its scripts forced, its own style and layout at the end,
    // and its longest script's invoker ("start+length s<script> f<forced> r<style and layout> <invoker>").
    const framesAt = probe.frames === null ? null : probe.frames.filter((f) => f.startTime + f.duration > t0 && f.startTime < t0 + __WINDOW__ && f.duration > 50).map((f) => {
      const scripts = f.scripts || [];
      const script = Math.round(scripts.reduce((sum, x) => sum + x.duration, 0));
      const forced = Math.round(scripts.reduce((sum, x) => sum + (x.forcedStyleAndLayoutDuration || 0), 0));
      const rendering = f.styleAndLayoutStart ? Math.round(f.startTime + f.duration - f.styleAndLayoutStart) : 0;
      const top = scripts.slice().sort((a, b) => b.duration - a.duration)[0];
      return `${Math.round(f.startTime - t0)}+${Math.round(f.duration)} s${script} f${forced} r${rendering}${top ? ` ${String(top.invoker).slice(0, 40)}` : ''}`;
    });
    let dropped = 0;
    for (let i = 1; i < run.frames.length; i += 1) dropped += Math.max(0, Math.round((run.frames[i] - run.frames[i - 1]) / (1000 / 60)) - 1);
    const span = run.frames.length ? run.frames[run.frames.length - 1] - run.frames[0] : 0;
    const near = probe.events === null ? [] : probe.events.filter((e) => Math.abs(e.start - (t0 - (run.hold || 0))) < 1000);
    const ids = new Set(near.filter((e) => e.name === 'pointerup' || e.name === 'click' || e.name === 'pointerdown').map((e) => e.id));
    const latency = probe.events === null ? null : Math.max(0, ...probe.events.filter((e) => ids.has(e.id)).map((e) => e.duration));
    return { tapToMotion: run.motion, motionEnd: run.end, requests, longTasks, longTasksAt, framesAt, frames: run.frames.length, dropped, expected: Math.max(1, Math.round(span / (1000 / 60)) + 1), interaction: latency };
  };
})();""".replace("__WINDOW__", str(BUDGETS["longTaskWindowMs"]))


def percentile(values, q):
    data = sorted(v for v in values if v is not None)
    if not data:
        return None
    index = max(0, min(len(data) - 1, int(round(q * (len(data) - 1)))))
    return round(data[index], 1)


def build_fixture(browser):
    """Ada (owner) and Kai, one space with 500 messages (every 25th root with two replies), 40 tasks (the last five after the messages, so their
    cards are at the conversation's end) and 20 Wiki pages, through the public API only."""
    states, ids = {}, {}
    started = time.monotonic()
    for key, name in (("ada", "Ada Kowalska"), ("kai", "Kai Tanaka")):
        context = browser.new_context(base_url=ORIGIN)
        response = context.request.post("/api/auth/sign-up/email", data={"email": f"phone-{key}-{STAMP}@example.test", "name": name, "password": PASSWORD}, headers={"origin": ORIGIN})
        assert response.status == 200, response.text()
        ids[key] = context.request.get("/api/v1/me").json()["user"]["id"]
        states[key] = context.storage_state()
        context.close()
    contexts = {key: browser.new_context(base_url=ORIGIN, storage_state=states[key]) for key in states}

    def post(who, path, body, headers=None):
        response = contexts[who].request.post(path, data=body, headers={"origin": ORIGIN, **(headers or {})})
        assert response.status in (200, 201), f"{path}: {response.status} {response.text()}"
        return response.json()
    workspace = post("ada", "/api/v1/workspaces", {"name": "Riverside Makers"})["id"]
    post("ada", f"/api/v1/workspaces/{workspace}/members", {"email": f"phone-kai-{STAMP}@example.test", "role": "member"})
    project = post("ada", f"/api/v1/workspaces/{workspace}/projects", {"name": "Community garden sensors", "visibility": "restricted"})["id"]
    post("ada", f"/api/v1/projects/{project}/grants", {"principal": {"kind": "human", "id": ids["kai"]}, "role": "contributor"})
    topics = ["the far east bed", "the shed gateway", "the rain gauge", "the probe batteries", "the Thursday workday", "the school visit"]
    for index in range(TASKS - 5):
        post("ada", f"/api/v1/projects/{project}/work", {"title": f"Check {topics[index % len(topics)]} ({index + 1})", "clientCommandId": str(uuid.uuid4())})
    for index in range(MESSAGES - (MESSAGES // 25) * 2):
        who = "ada" if index % 3 == 0 else "kai"
        body = f"Note {index + 1} on {topics[index % len(topics)]}: compare the reading at dusk with the one at noon before we choose a threshold."
        root = post(who, f"/api/v1/projects/{project}/conversations", {"body": body, "clientMessageId": str(uuid.uuid4())})
        if index % 25 == 24:
            for reply in ("Agreed, I will read it again tonight.", "The noon one was 4% lower."):
                post("kai" if who == "ada" else "ada", f"/api/v1/conversations/{root['id']}/messages", {"body": reply, "clientMessageId": str(uuid.uuid4())})
    for index in range(TASKS - 5, TASKS):
        post("ada", f"/api/v1/projects/{project}/work", {"title": f"Order {topics[index % len(topics)]} parts ({index + 1})", "clientCommandId": str(uuid.uuid4())})
    for index in range(PAGES):
        post("ada", f"/api/v1/projects/{project}/docs", {"title": f"Garden notes {index + 1}", "body": f"## {topics[index % len(topics)]}\n\nWhat we measured on workday {index + 1}."},
             {"idempotency-key": str(uuid.uuid4())})
    for context in contexts.values():
        context.close()
    return {"states": states, "ids": ids, "project": project, "seconds": round(time.monotonic() - started, 1)}


class PhonePerformance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = getattr(cls.pw, UI_BROWSER).launch()
        fixture = build_fixture(cls.browser)
        cls.states, cls.project = fixture["states"], fixture["project"]
        cls.report = {"schema": 1, "sourceCommit": os.environ.get("FLUX_GIT_COMMIT", "unavailable"), "browser": f"{UI_BROWSER} {cls.browser.version}",
                      "startedUTC": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "fixtureSeconds": fixture["seconds"],
                      "fixture": {"messages": MESSAGES, "tasks": TASKS, "wikiPages": PAGES},
                      "setup": {"viewport": PHONE, "dpr": 1, "cpuThrottling": CPU if UI_BROWSER == "chromium" else None, "network": "Fast 4G" if UI_BROWSER == "chromium" else None},
                      "method": {"warmups": WARMUPS, "samples": SAMPLES}, "budgets": BUDGETS, "interactions": {}}

    @classmethod
    def tearDownClass(cls):
        OUT.mkdir(parents=True, exist_ok=True)
        (OUT / "phone-performance.json").write_text(json.dumps(cls.report, indent=2) + "\n")
        cls.browser.close()
        cls.pw.stop()

    def open_page(self, path):
        context = self.browser.new_context(base_url=ORIGIN, storage_state=self.states["ada"], viewport=PHONE, device_scale_factor=1, locale="en-GB",
                                           has_touch=True, is_mobile=UI_BROWSER == "chromium")
        context.add_init_script(PROBE)
        self.addCleanup(context.close)
        page = context.new_page()
        page.goto(path)
        page.wait_for_selector("#content")
        page.wait_for_load_state("networkidle")
        # The phone and its network are throttled once the page is up: what is measured is the interactions, not the first load.
        if UI_BROWSER == "chromium":
            cdp = context.new_cdp_session(page)
            cdp.send("Emulation.setCPUThrottlingRate", {"rate": CPU})
            cdp.send("Network.enable")
            cdp.send("Network.emulateNetworkConditions", FAST_4G)
        page.wait_for_timeout(1500)
        return page

    def tap(self, page, locator):
        locator.scroll_into_view_if_needed()
        box = locator.bounding_box()
        assert box, f"{locator} has a box"
        page.touchscreen.tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)

    def hold(self, page, locator):
        """A long press through Chromium's own touch input (trusted pointer events): down, held past HOLD_MS, up."""
        locator.scroll_into_view_if_needed()
        box = locator.bounding_box()
        x, y = box["x"] + min(40, box["width"] / 2), box["y"] + box["height"] / 2
        cdp = page.context.new_cdp_session(page)
        try:
            cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
            page.wait_for_timeout(HOLD_MS + 250)
            cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        finally:
            cdp.detach()

    def measure(self, page, state, act, hold=0):
        page.evaluate("([state, hold]) => window.__sheetProbe.arm(state, hold)", [state, hold])
        act()
        page.wait_for_function("() => window.__sheetProbe.result !== null", timeout=30000)
        page.wait_for_timeout(500)
        result = page.evaluate("() => window.__sheetProbe.read()")
        self.assertTrue(result and not result.get("timeout") and result.get("tapToMotion") is not None, f"a sheet moved ({state}): {result}")
        return result

    def run_interaction(self, name, page, open_act, close_act, hold=0, measure_close=False, nested=False):
        """`nested`: the sheet opens over the task's sheet, which stays."""
        samples, closes = [], []
        overlays = 1 if nested else 0
        for index in range(WARMUPS + SAMPLES):
            opened = self.measure(page, "open", lambda: open_act(page), hold)
            page.wait_for_timeout(400)
            if measure_close:
                closed = self.measure(page, "closing", lambda: close_act(page))
            else:
                close_act(page)
                closed = None
            page.wait_for_function("(n) => document.querySelectorAll('.ui-overlay').length <= n", arg=overlays, timeout=10000)
            page.wait_for_timeout(300)
            if index >= WARMUPS:
                samples.append(opened)
                if closed:
                    closes.append(closed)
        self.report["interactions"][name] = self.summarise(samples)
        if closes:
            self.report["interactions"][f"{name} (close)"] = self.summarise(closes)

    @staticmethod
    def summarise(samples):
        dropped = sum(s["dropped"] for s in samples)
        expected = sum(s["expected"] for s in samples)
        long_tasks = [d for s in samples for d in (s["longTasks"] or [])]
        return {
            "samples": len(samples),
            "tapToMotionP75": percentile([s["tapToMotion"] for s in samples], 0.75),
            "tapToMotionMax": percentile([s["tapToMotion"] for s in samples], 1.0),
            "requestsBeforeMotion": sum(len(s["requests"]) for s in samples),
            "requestExamples": sorted({r for s in samples for r in s["requests"]})[:6],
            "longTasks": None if any(s["longTasks"] is None for s in samples) else len(long_tasks),
            "longestTaskMs": max(long_tasks) if long_tasks else 0,
            # Report only: the start of each long task from the tap, as "start+duration" ms, and the median motion start beside it.
            "longTasksAt": [f"{at}+{d}" for s in samples for at, d in zip(s.get("longTasksAt") or [], s["longTasks"] or [])][:12],
            "longFrames": [frame for s in samples for frame in (s.get("framesAt") or [])][:6],
            "droppedPct": round(100 * dropped / max(1, expected), 1),
            "interactionP75": percentile([s["interaction"] for s in samples], 0.75),
        }

    def failures(self):
        failed = []
        for name, row in self.report["interactions"].items():
            if row["tapToMotionP75"] is not None and row["tapToMotionP75"] > BUDGETS["tapToMotionP75"]:
                failed.append(f"{name}: tap to motion p75 {row['tapToMotionP75']} ms > {BUDGETS['tapToMotionP75']} ms")
            if row["requestsBeforeMotion"] > BUDGETS["requestsBeforeMotion"]:
                failed.append(f"{name}: {row['requestsBeforeMotion']} requests before the motion ({', '.join(row['requestExamples'])})")
            if row["longTasks"] is not None and row["longTasks"] > BUDGETS["longTasks"]:
                failed.append(f"{name}: {row['longTasks']} long tasks within {BUDGETS['longTaskWindowMs']} ms of the tap (longest {row['longestTaskMs']} ms)")
            if row["droppedPct"] > BUDGETS["droppedPct"]:
                failed.append(f"{name}: {row['droppedPct']}% frames dropped while moving > {BUDGETS['droppedPct']}%")
            if row["interactionP75"] is not None and row["interactionP75"] > BUDGETS["interactionP75"]:
                failed.append(f"{name}: interaction p75 {row['interactionP75']} ms > {BUDGETS['interactionP75']} ms")
        return failed

    def test_phone_sheets_within_budgets(self):
        project = self.project
        close_panel = lambda page: self.tap(page, page.locator("#details").get_by_role("button", name="Close details"))
        escape = lambda page: page.keyboard.press("Escape")

        # The conversation: a task's card at its end (in the fold of task updates), a thread's Replies, a message's long press.
        page = self.open_page(f"/projects/{project}")
        page.wait_for_selector(".project-convo__message")
        self.tap(page, page.locator(".convo-fold__b").last)
        card = lambda page: page.locator(".convo-notice__task").last
        card(page).wait_for()
        self.run_interaction("task from a conversation card", page, lambda page: self.tap(page, card(page)), close_panel, measure_close=True)
        replies = lambda page: page.locator(".convo-replies__open").last
        self.run_interaction("thread from Replies", page, lambda page: self.tap(page, replies(page)),
                             lambda page: self.tap(page, page.locator("#details").get_by_role("button", name="Close replies")), measure_close=True)
        message = lambda page: page.locator(".project-convo__message .message-body").nth(-3)
        self.run_interaction("message actions (long press)", page, lambda page: self.hold(page, message(page)), escape, hold=HOLD_MS)
        page.context.close()

        # Tasks: a Board card, its Owner and Due pickers, Create (+), then a List row.
        page = self.open_page(f"/projects/{project}/tasks")
        board_card = lambda page: page.locator(".tb-card__open").first
        self.run_interaction("task from a Board card", page, lambda page: self.tap(page, board_card(page)), close_panel, measure_close=True)
        self.run_interaction("Create (+)", page, lambda page: self.tap(page, page.locator(".phone-fab")), escape)
        self.tap(page, board_card(page))
        page.wait_for_selector("#details .wd-state")
        page.wait_for_timeout(1000)
        owner = lambda page: page.get_by_role("button", name="Add an owner")
        self.run_interaction("Owner picker", page, lambda page: self.tap(page, owner(page)), escape, nested=True)
        due = lambda page: page.locator("#details .wd-due")
        self.run_interaction("Due picker", page, lambda page: self.tap(page, due(page)), escape, nested=True)
        close_panel(page)
        page.wait_for_function("() => !document.querySelector('.ui-overlay')", timeout=10000)
        self.tap(page, page.get_by_role("button", name=re.compile(r"^View, ")))
        self.tap(page, page.locator(".seg__b[data-mode='list']"))
        row = lambda page: page.locator(".ws-item").first
        row(page).wait_for()
        self.run_interaction("task from a List row", page, lambda page: self.tap(page, row(page)), close_panel, measure_close=True)
        # The board is where the next visit starts.
        self.tap(page, page.get_by_role("button", name=re.compile(r"^View, ")))
        self.tap(page, page.locator(".seg__b[data-mode='board']"))
        page.context.close()

        # Search, from Home's dock.
        page = self.open_page("/")
        self.run_interaction("Search", page, lambda page: self.tap(page, page.locator(".phone-dock__search")), escape)

        failed = self.failures()
        self.report["observedFailures"] = failed
        self.report["outcome"] = "observed-budget-failures" if failed else "within-budgets"
        for name, row in self.report["interactions"].items():
            print(f"phone {name}: tap to motion p75 {row['tapToMotionP75']} ms, requests {row['requestsBeforeMotion']}, long tasks {row['longTasks']} "
                  f"(longest {row['longestTaskMs']} ms), dropped {row['droppedPct']}%, interaction p75 {row['interactionP75']} ms", flush=True)
            if row.get("longTasksAt"):
                print(f"  long tasks at (ms from the tap + length): {' '.join(row['longTasksAt'])}", flush=True)
            if row.get("longFrames"):
                print(f"  long frames (start+length s<script> f<forced style and layout> r<frame style and layout>): {' | '.join(row['longFrames'])}", flush=True)
        if UI_BROWSER == "chromium":
            self.assertEqual(failed, [], "the phone's sheets are within the #1689 budgets")


if __name__ == "__main__":
    unittest.main()
