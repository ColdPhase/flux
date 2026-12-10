"""Opt-in #1690 measurement of how fast the whole app feels: the time from a tap or click to its result, on a phone and on a computer.

Not part of normal test_*.py discovery. Run it through `FLUX_PERF_PHASES=interactions ./scripts/check_performance.sh` (the `interactions` phase), or
alone with `FLUX_UI_SCREENSHOT_DIR=<dir> ./scripts/check_ui.sh interactions_performance`; the report is written to interactions-performance.json there.
`FLUX_INTERACTIONS_PROFILES=phone` (or `computer`) runs one profile.

Profiles (Chromium; viewport and CPU emulation, not a physical phone):
- computer: 1440x900, DPR 1, no throttling, mouse and keyboard.
- phone: 390x844, DPR 1, touch, CDP 4x CPU throttling and Chrome DevTools' "Fast 4G" (the numbers of phone_performance.py), from the moment each page is up.
  The cold start is throttled from its first request.

Space (through the public API): one conversation of MESSAGES messages (every 25th a root with two replies), TASKS tasks, a Wiki of PAGES pages in a tree
(every tenth page a parent of nine), six people, and a second small space for the space switch. Agents are not seeded (they need an AI connection).

What is measured, in the page, for every sample (`PROBE`):
- moveMs (a move between views or spaces): from the trusted click or tap (its `pointerup`; `keydown` for a key) to the first frame in which the view
  it leads to shows its content (`ready`, a marker of the real view) with no loading state (`[data-pending-view]`) drawn. The views are kept, so none of them
  may show a skeleton: the budget is for views whose data has been seen.
- inp: the interaction's latency by the Event Timing API: the longest entry of its interactionId (the number web-vitals' INP library takes from the browser),
  per interaction; the budget is its p75 over the samples of interactions 2 to 12.
- longTasks: long tasks (over 50 ms; the phone's budget counts those over 100 ms) that started from the press until the view showed, plus 300 ms.
- cold start: LCP and first contentful paint of a signed-in visit with nothing cached, and the JS and CSS the page downloaded.
- scrolling: frames a second while the conversation is flicked up through MESSAGES messages (rAF gaps per second, median), and the JavaScript heap's growth
  after a forced collection.

Interaction 7 (drag a card) is the computer's: a touch drag begins with a long press, which phone_performance's sheets do not need and this does not measure.
Observed failures are reported, never hidden. The run fails when a budget fails.
"""
from __future__ import annotations

import json
import os
import re
import statistics
import time
import unittest
import uuid
from pathlib import Path

from playwright.sync_api import sync_playwright
from test_app_shell import ORIGIN, UPSTREAM, start_forwarder

OUT = Path(os.environ.get("FLUX_UI_SCREENSHOTS", "/screenshots"))
PASSWORD = "an app that keeps up with a thumb"
STAMP = uuid.uuid4().hex[:10]
WARMUPS = int(os.environ.get("FLUX_INTERACTIONS_WARMUPS", "2"))
SAMPLES = int(os.environ.get("FLUX_INTERACTIONS_SAMPLES", "10"))
COLD_SAMPLES = int(os.environ.get("FLUX_INTERACTIONS_COLD", "5"))
PROFILES = [p for p in os.environ.get("FLUX_INTERACTIONS_PROFILES", "computer phone").split() if p in ("computer", "phone")]
MESSAGES = int(os.environ.get("FLUX_INTERACTIONS_MESSAGES", "1000"))
TASKS = int(os.environ.get("FLUX_INTERACTIONS_TASKS", "300"))
PAGES = int(os.environ.get("FLUX_INTERACTIONS_PAGES", "300"))
INBOX_ITEMS = 12
SCREEN = {"computer": {"width": 1440, "height": 900}, "phone": {"width": 390, "height": 844}}
CPU = 4
FAST_4G = {"offline": False, "downloadThroughput": 9 * 1000 * 1000 / 8 * 0.9, "uploadThroughput": 1.5 * 1000 * 1000 / 8 * 0.9, "latency": 60 * 2.75}
# The #1690 budgets, per profile.
BUDGETS = {
    "computer": {"inpP75": 100, "moveMsP75": 150, "longTaskMs": 50, "lcpMs": None, "scrollFps": None, "heapGrowthMB": 50},
    "phone": {"inpP75": 200, "moveMsP75": 300, "longTaskMs": 100, "lcpMs": 2500, "scrollFps": 55, "heapGrowthMB": 50},
}
# The interactions that are moves between views or spaces: the number each is listed under (see `run_profile`).
MOVES = ("2", "3a", "3b", "3c", "11a", "12")
TOPICS = ["the far east bed", "the shed gateway", "the rain gauge", "the probe batteries", "the Thursday workday", "the school visit"]

PROBE = r"""(() => {
  try { performance.setResourceTimingBufferSize(100000); } catch {}
  const probe = window.__interactionProbe = { armed: null, result: null, longTasks: [], events: [], lcp: null, fcp: null };
  try { new PerformanceObserver((list) => { for (const e of list.getEntries()) probe.longTasks.push({ start: e.startTime, duration: e.duration }); }).observe({ type: 'longtask', buffered: true }); } catch { probe.longTasks = null; }
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.interactionId) probe.events.push({ id: e.interactionId, name: e.name, start: e.startTime, duration: e.duration }); })
      .observe({ type: 'event', durationThreshold: 16, buffered: true });
  } catch { probe.events = null; }
  try { new PerformanceObserver((list) => { for (const e of list.getEntries()) probe.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch {}
  try { new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.name === 'first-contentful-paint') probe.fcp = e.startTime; }).observe({ type: 'paint', buffered: true }); } catch {}
  // `arm(ready, on)`: the next trusted input of kind `on` ('up' = pointerup, 'key' = keydown) starts the clock; `ready` (a function's source) is asked every frame
  // until it says the view shows its content, with no loading state drawn.
  probe.arm = (ready, on) => { probe.result = null; probe.armed = { ready: ready ? new Function(`return (${ready})()`) : null, on }; };
  const begin = (t0) => {
    const armed = probe.armed;
    probe.armed = null;
    const run = { t0, ready: null, timeout: false };
    if (!armed.ready) { run.ready = 0; probe.result = run; return; }
    const step = (now) => {
      let ok = false;
      try { ok = !!armed.ready() && !document.querySelector('[data-pending-view]'); } catch {}
      if (ok) { run.ready = now - t0; probe.result = run; return; }
      if (now - t0 > 8000) { run.timeout = true; probe.result = run; return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  document.addEventListener('pointerup', (event) => { if (event.isTrusted && probe.armed && probe.armed.on === 'up') begin(event.timeStamp); }, true);
  document.addEventListener('keydown', (event) => { if (event.isTrusted && probe.armed && probe.armed.on === 'key') begin(event.timeStamp); }, true);
  probe.read = (window_ms) => {
    const run = probe.result;
    if (!run || run.timeout) return run;
    const t0 = run.t0, end = t0 + Math.max(run.ready, 0) + 300 + (window_ms || 0);
    const long = probe.longTasks === null ? null : probe.longTasks.filter((e) => e.start >= t0 - 1 && e.start < end).map((e) => Math.round(e.duration));
    const near = probe.events === null ? [] : probe.events.filter((e) => Math.abs(e.start - t0) < 1000);
    const ids = new Set(near.filter((e) => ['pointerup', 'click', 'keydown', 'pointerdown', 'keyup'].includes(e.name)).map((e) => e.id));
    const inp = probe.events === null ? null : Math.max(0, ...probe.events.filter((e) => ids.has(e.id)).map((e) => e.duration));
    return { ready: run.ready, longTasks: long, inp };
  };
})();"""

MARKERS = {
    "home": "() => /^\\/$/.test(location.pathname) && !!document.querySelector('main h1, #content h1')",
    "conversation": "() => !!document.querySelector('.project-convo__message') && /^Conversation/.test(document.querySelector('[role=\"tab\"][aria-selected=\"true\"]')?.textContent || '')",
    "tasks": "() => /\\/tasks/.test(location.pathname) && !!document.querySelector('.tb-card__open, .ws-item')",
    "wiki": "() => /\\/docs/.test(location.pathname) && !!document.querySelector('.wiki-layout .wiki-page')",
    "wikiPage": "() => !!document.querySelector('.wiki-page .cm-content[aria-label=\"Page text\"][contenteditable=\"true\"]')",
    "panel": "() => !!document.querySelector('#details .wd-state')",
    "thread": "() => !!document.querySelector('#details .thread, #details [aria-label=\"Replies\"]')",
    "inbox": "() => /^\\/inbox/.test(location.pathname) && !!document.querySelector('.nyq__list .nyc')",
    "search": "() => !!document.querySelector('.jump__input')",
}


def percentile(values, q):
    data = sorted(v for v in values if v is not None)
    if not data:
        return None
    return round(data[max(0, min(len(data) - 1, int(round(q * (len(data) - 1)))))], 1)


def build_fixture(browser):
    """Ada (owner), Kai and four more people; the busy space and a second one; through the public API only."""
    states, ids = {}, {}
    started = time.monotonic()
    people = [("ada", "Ada Kowalska"), ("kai", "Kai Tanaka"), ("lia", "Lia Moreno"), ("tom", "Tom Weaver"), ("noa", "Noa Adler"), ("sam", "Sam Okafor")]
    for key, name in people:
        context = browser.new_context(base_url=ORIGIN)
        response = context.request.post("/api/auth/sign-up/email", data={"email": f"perf-{key}-{STAMP}@example.test", "name": name, "password": PASSWORD}, headers={"origin": ORIGIN})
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
    for key, _ in people[1:]:
        post("ada", f"/api/v1/workspaces/{workspace}/members", {"email": f"perf-{key}-{STAMP}@example.test", "role": "member"})
    project = post("ada", f"/api/v1/workspaces/{workspace}/projects", {"name": "Community garden sensors", "visibility": "workspace"})["id"]
    other = post("ada", f"/api/v1/workspaces/{workspace}/projects", {"name": "Tool library", "visibility": "workspace"})["id"]
    for index in range(3):
        post("ada", f"/api/v1/projects/{other}/conversations", {"body": f"Tool note {index + 1}: the drill needs a new bit", "clientMessageId": str(uuid.uuid4())})
    post("ada", f"/api/v1/projects/{other}/work", {"title": "Sharpen the saws", "clientCommandId": str(uuid.uuid4())})
    for index in range(TASKS - 5):
        post("ada", f"/api/v1/projects/{project}/work", {"title": f"Check {TOPICS[index % len(TOPICS)]} ({index + 1})", "clientCommandId": str(uuid.uuid4())})
    speakers = ["ada", "kai", "lia", "tom", "noa", "sam"]
    index = 0
    while index < MESSAGES:
        who = speakers[index % len(speakers)]
        body = f"Note {index + 1} on {TOPICS[index % len(TOPICS)]}: compare the reading at dusk with the one at noon before we choose a threshold."
        root = post(who, f"/api/v1/projects/{project}/conversations", {"body": body, "clientMessageId": str(uuid.uuid4())})
        index += 1
        if index % 25 == 0:
            for reply in ("Agreed, I will read it again tonight.", "The noon one was 4% lower."):
                post("kai" if who == "ada" else "ada", f"/api/v1/conversations/{root['id']}/messages", {"body": reply, "clientMessageId": str(uuid.uuid4())})
                index += 1
    for number in range(TASKS - 5, TASKS):
        post("ada", f"/api/v1/projects/{project}/work", {"title": f"Order {TOPICS[number % len(TOPICS)]} parts ({number + 1})", "clientCommandId": str(uuid.uuid4())})
    # The Wiki is a tree: every tenth page is a parent of the nine after it.
    parent = None
    for number in range(PAGES):
        body = {"title": f"Garden notes {number + 1}", "body": f"## {TOPICS[number % len(TOPICS)]}\n\nWhat we measured on workday {number + 1}."}
        if number % 10 == 0:
            parent = None
        elif parent is not None:
            body["parentId"] = parent
        made = post("ada", f"/api/v1/projects/{project}/docs", body, {"idempotency-key": str(uuid.uuid4())})
        if number % 10 == 0:
            parent = made["id"]
    for context in contexts.values():
        context.close()
    return {"states": states, "ids": ids, "project": project, "other": other, "seconds": round(time.monotonic() - started, 1)}


class InteractionsPerformance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(args=["--enable-precise-memory-info"])
        fixture = build_fixture(cls.browser)
        cls.states, cls.ids, cls.project, cls.other = fixture["states"], fixture["ids"], fixture["project"], fixture["other"]
        cls.report = {"schema": 1, "sourceCommit": os.environ.get("FLUX_GIT_COMMIT", "unavailable"), "browser": f"chromium {cls.browser.version}",
                      "startedUTC": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "fixtureSeconds": fixture["seconds"],
                      "fixture": {"messages": MESSAGES, "tasks": TASKS, "wikiPages": PAGES, "people": 6},
                      "method": {"warmups": WARMUPS, "samples": SAMPLES, "coldSamples": COLD_SAMPLES, "cpuThrottling": CPU, "network": "Fast 4G"},
                      "budgets": BUDGETS, "profiles": {}}

    @classmethod
    def tearDownClass(cls):
        OUT.mkdir(parents=True, exist_ok=True)
        (OUT / "interactions-performance.json").write_text(json.dumps(cls.report, indent=2) + "\n")
        cls.browser.close()
        cls.pw.stop()

    # -- the page -----------------------------------------------------------------------------------------------------------------------

    def context(self, profile, throttle_from_start=False):
        phone = profile == "phone"
        context = self.browser.new_context(base_url=ORIGIN, storage_state=self.states["ada"], viewport=SCREEN[profile], device_scale_factor=1, locale="en-GB",
                                           has_touch=phone, is_mobile=phone)
        context.add_init_script(PROBE)
        self.addCleanup(context.close)
        return context

    def throttle(self, profile, context, page):
        if profile != "phone":
            return
        cdp = context.new_cdp_session(page)
        cdp.send("Emulation.setCPUThrottlingRate", {"rate": CPU})
        cdp.send("Network.enable")
        cdp.send("Network.emulateNetworkConditions", FAST_4G)

    def open_page(self, profile, path):
        context = self.context(profile)
        page = context.new_page()
        page.goto(path)
        page.wait_for_selector("#content")
        page.wait_for_load_state("networkidle")
        self.throttle(profile, context, page)
        page.wait_for_timeout(1500)
        return page

    @staticmethod
    def at_start(page, path):
        page.wait_for_function("(path) => location.pathname === path && !document.querySelector('[data-pending-view]')", arg=path, timeout=20000)
        page.wait_for_timeout(300)

    @staticmethod
    def press(page, profile, locator):
        locator.scroll_into_view_if_needed()
        if profile == "phone":
            box = locator.bounding_box()
            assert box, f"{locator} has a box"
            page.touchscreen.tap(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        else:
            locator.click()

    def measure(self, page, name, ready, act, on="up", settle=200):
        page.evaluate("([ready, on]) => window.__interactionProbe.arm(ready, on)", [ready and MARKERS.get(ready, ready), on])
        act()
        page.wait_for_function("() => window.__interactionProbe.result !== null", timeout=30000)
        page.wait_for_timeout(settle + 300)
        result = page.evaluate("() => window.__interactionProbe.read(0)")
        where = "" if result and not result.get("timeout") else page.evaluate("() => `${location.pathname} :: ${(document.querySelector('#content')?.innerText || '').slice(0, 160).replace(/\\s+/g, ' ')}`")
        self.assertTrue(result and not result.get("timeout"), f"{name}: the view showed its content: {result} {where}")
        return result

    @staticmethod
    def summarise(samples, profile):
        budget = BUDGETS[profile]
        long_tasks = [d for s in samples for d in (s["longTasks"] or []) if d > budget["longTaskMs"] or budget["longTaskMs"] <= 50]
        ready = [s["ready"] for s in samples if s["ready"] is not None]
        return {"samples": len(samples), "moveMsP75": percentile(ready, 0.75), "moveMsMax": percentile(ready, 1.0),
                "inpP75": percentile([s["inp"] for s in samples], 0.75), "longTasks": len(long_tasks), "longestTaskMs": max(long_tasks) if long_tasks else 0}

    def series(self, profile, name, page, act, ready=None, on="up", between=None, count=None):
        samples = []
        for index in range(WARMUPS + (count or SAMPLES)):
            result = self.measure(page, name, ready, lambda: act(page), on)
            if between:
                between(page)
            if index >= WARMUPS:
                samples.append(result)
        self.report["profiles"][profile]["interactions"][name] = self.summarise(samples, profile)

    # -- cold start ---------------------------------------------------------------------------------------------------------------------

    def cold_start(self, profile):
        rows = []
        for _ in range(COLD_SAMPLES):
            context = self.context(profile)
            page = context.new_page()
            self.throttle(profile, context, page)
            page.goto("/", wait_until="commit")
            page.wait_for_selector("#content", timeout=60000)
            page.wait_for_load_state("networkidle")
            page.wait_for_timeout(500)
            # The JS and CSS asked for before the largest paint: the first screen's own, not what the page fetches in its idle time afterwards.
            rows.append(page.evaluate("""() => {
              const until = window.__interactionProbe.lcp || Infinity;
              const files = performance.getEntriesByType('resource').filter((e) => /\\.(js|css)(\\?|$)/.test(e.name) && e.startTime <= until);
              return { lcp: window.__interactionProbe.lcp, fcp: window.__interactionProbe.fcp, bytes: files.reduce((sum, e) => sum + (e.encodedBodySize || 0), 0), files: files.length };
            }"""))
            context.close()
        self.report["profiles"][profile]["coldStart"] = {"samples": len(rows), "lcpMsP75": percentile([r["lcp"] for r in rows], 0.75), "fcpMsP75": percentile([r["fcp"] for r in rows], 0.75),
                                                          "jsCssKBTransferred": round(statistics.median(r["bytes"] for r in rows) / 1024, 1), "files": rows[0]["files"] if rows else 0}

    # -- scrolling ----------------------------------------------------------------------------------------------------------------------

    def heap_mb(self, page):
        cdp = page.context.new_cdp_session(page)
        cdp.send("HeapProfiler.collectGarbage")
        return round(cdp.send("Runtime.getHeapUsage")["usedSize"] / 1048576, 1)

    def scroll_up(self, profile, page):
        """Flicks the conversation up, again and again, until its first message is there or FLICKS are done: frames a second while it moves."""
        scroller = page.evaluate("""() => { const el = document.querySelector('.project-convo__message').closest('.pane-scroll, [data-own-place]') || document.scrollingElement; el.setAttribute('data-measured', ''); return true; }""")
        assert scroller
        before = self.heap_mb(page)
        page.evaluate("""() => { const frames = window.__scrollFrames = []; const tick = (now) => { frames.push(now); if (window.__scrollFrames === frames) requestAnimationFrame(tick); }; requestAnimationFrame(tick); }""")
        cdp = page.context.new_cdp_session(page)
        flicks = 0
        # Earlier messages load by themselves as the top is reached: flick on until the conversation's first message is in the page and the top is reached.
        first = "() => [...document.querySelectorAll('.project-convo__message')].some((el) => el.textContent.includes('Note 1 on '))"
        top = "() => { const el = document.querySelector('[data-measured]'); return el ? el.scrollTop <= 1 : true; }"
        while flicks < 150:
            flicks += 1
            cdp.send("Input.synthesizeScrollGesture", {"x": SCREEN[profile]["width"] // 2, "y": SCREEN[profile]["height"] // 2, "yDistance": 1800, "speed": 3000,
                                                       "gestureSourceType": "touch" if profile == "phone" else "mouse", "preventFling": False})
            if page.evaluate(top):
                page.wait_for_timeout(400)
                if page.evaluate(top) and page.evaluate(first):
                    break
        frames = page.evaluate("() => { const f = window.__scrollFrames; window.__scrollFrames = null; return f; }")
        after = self.heap_mb(page)
        seconds = {}
        for t in frames:
            seconds[int(t // 1000)] = seconds.get(int(t // 1000), 0) + 1
        # A second counts when frames were being drawn in at least 400 ms of it (the scroll itself), the first and last seconds are partial.
        full = list(seconds.values())[1:-1] or list(seconds.values())
        gaps = [b - a for a, b in zip(frames, frames[1:])]
        return {"flicks": flicks, "fpsMedian": round(statistics.median(full), 1) if full else None, "frames": len(frames), "worstGapMs": round(max(gaps), 1) if gaps else None,
                "heapStartMB": before, "heapEndMB": after, "heapGrowthMB": round(after - before, 1)}

    # -- the profile --------------------------------------------------------------------------------------------------------------------

    def run_profile(self, profile):
        phone = profile == "phone"
        self.report["profiles"][profile] = {"interactions": {}}
        project, other = self.project, self.other
        self.cold_start(profile)
        tab = lambda page, name: page.get_by_role("tablist", name="Space views").get_by_role("tab", name=re.compile(f"^{name}")).first
        # 2. A place with the spaces in it -> a space, back to it between the samples (a kept view each time after the first): Home on a computer (the
        # sidebar lists the spaces), Spaces on a phone (its bottom bar has Home, Spaces and Inbox).
        start, back_name = ("/projects", "Spaces") if phone else ("/", "Home")
        back_link = lambda page: page.get_by_role("link", name=back_name, exact=True).first
        page = self.open_page(profile, start)
        space_link = lambda page: page.locator(f'a[href^="/projects/{project}"]').first
        self.series(profile, f"2 {back_name} → a space", page, lambda page: self.press(page, profile, space_link(page)), "conversation",
                    between=lambda page: (page.go_back() if phone else self.press(page, profile, back_link(page)), self.at_start(page, start)))
        # The last sample went back to the list: into the space again for the views.
        self.press(page, profile, space_link(page))
        page.wait_for_selector(".project-convo__message")
        page.wait_for_timeout(500)
        # 3. Conversation -> Tasks -> Wiki -> Conversation.
        steps = (("3a Conversation → Tasks", "tasks", "Tasks"), ("3b Tasks → Wiki", "wiki", "Wiki"), ("3c Wiki → Conversation", "conversation", "Conversation"))
        moves = {name: [] for name, _, _ in steps}
        for index in range(WARMUPS + SAMPLES):
            for name, marker, target in steps:
                result = self.measure(page, name, marker, lambda target=target: self.press(page, profile, tab(page, target)))
                if index >= WARMUPS:
                    moves[name].append(result)
        for name, samples in moves.items():
            self.report["profiles"][profile]["interactions"][name] = self.summarise(samples, profile)
        # 12. Switch spaces: the sidebar's row on the computer; the phone has Home.
        if not phone:
            other_link = lambda page: page.locator(f'a[href^="/projects/{other}"]').first
            mine_link = lambda page: page.locator(f'a[href^="/projects/{project}"]').first
            self.series(profile, "12 Switch spaces from the sidebar", page, lambda page: self.press(page, profile, other_link(page)), "conversation",
                        between=lambda page: (self.press(page, profile, mine_link(page)), page.wait_for_selector(".project-convo__message")))
        # 4. Send a message: Enter (the computer) or the Send button (the phone); its line is the optimistic result.
        field = lambda page: page.get_by_label("Write a message", exact=True)
        def send(page):
            text = f"Measured note {uuid.uuid4().hex[:6]}"
            field(page).click()
            page.keyboard.type(text)
            page.evaluate("([ready, on]) => window.__interactionProbe.arm(ready, on)", ["() => true", "up" if phone else "key"])
            if phone:
                self.press(page, profile, page.get_by_role("button", name="Send message"))
            else:
                page.keyboard.press("Enter")
        self.series(profile, "4 Send a message", page, lambda page: send(page), None, "up" if phone else "key", count=5)
        # 8. Open a thread (Replies) and close it.
        replies = lambda page: page.locator(".convo-replies__open").last
        replies(page).scroll_into_view_if_needed()
        self.series(profile, "8 Open a thread", page, lambda page: self.press(page, profile, replies(page)), "thread",
                    between=lambda page: (page.keyboard.press("Escape"), page.wait_for_timeout(500)))
        # 5, 6. Tasks: open a task from a Board card, and change a task's status on the List.
        tab(page, "Tasks").click() if not phone else tab(page, "Tasks").tap()
        page.wait_for_selector(".tb-card__open")
        card = lambda page: page.locator(".tb-card__open").first
        self.series(profile, "5 Open a task", page, lambda page: self.press(page, profile, card(page)), "panel",
                    between=lambda page: (page.keyboard.press("Escape"), page.wait_for_timeout(500)))
        if not phone:
            # 7. Drag a card from its column to the next.
            def drag(page):
                source = page.locator(".tb-card").first
                box = source.bounding_box()
                columns = page.locator(".tb-col")
                target = columns.nth(1).bounding_box()
                page.mouse.move(box["x"] + 20, box["y"] + 20)
                page.mouse.down()
                page.mouse.move(box["x"] + 40, box["y"] + 40, steps=3)
                page.mouse.move(target["x"] + target["width"] / 2, target["y"] + 60, steps=8)
                page.evaluate("([ready, on]) => window.__interactionProbe.arm(ready, on)", ["() => true", "up"])
                page.mouse.up()
            self.series(profile, "7 Drag a card", page, drag, None, "up", count=5)
        self.press(page, profile, page.get_by_role("button", name=re.compile(r"^View, ")))
        self.press(page, profile, page.locator(".seg__b[data-mode='list']"))
        page.get_by_role("radiogroup", name="Show tasks as").wait_for(state="detached")
        page.wait_for_selector(".ws-item")
        glyph = lambda page: page.locator(".ws-task__glyph").first
        self.series(profile, "6 Change a task's status", page, lambda page: self.press(page, profile, glyph(page)), None, count=6)
        self.press(page, profile, page.get_by_role("button", name=re.compile(r"^View, ")))
        self.press(page, profile, page.locator(".seg__b[data-mode='board']"))
        page.get_by_role("radiogroup", name="Show tasks as").wait_for(state="detached")
        # 9. Wiki: open a page and type in it.
        tab(page, "Wiki").click() if not phone else tab(page, "Wiki").tap()
        page.wait_for_selector(".wiki-page")
        rows = lambda page: page.locator(".wiki-tree__row .wiki-tree__t")
        if phone:
            self.report["profiles"][profile]["interactions"]["9 Open a Wiki page"] = {"note": "the phone's Pages sheet is measured with the sheets (phone_performance)"}
        else:
            counter = {"n": 1}
            def open_page(page):
                counter["n"] = 2 + (counter["n"] % 8)
                self.press(page, profile, rows(page).nth(counter["n"]))
            self.series(profile, "9a Open a Wiki page", page, open_page, "wikiPage")
        # Typing in the page: each key is an interaction; INP of three letters.
        editor = page.locator(".wiki-page .cm-content[aria-label='Page text']").first
        typed = []
        if editor.count():
            editor.click()
            for _ in range(WARMUPS + SAMPLES):
                for letter in "abc":
                    page.evaluate("([ready, on]) => window.__interactionProbe.arm(ready, on)", [None, "key"])
                    page.keyboard.press(letter)
                    page.wait_for_function("() => window.__interactionProbe.result !== null", timeout=10000)
                    page.wait_for_timeout(150)
                    typed.append(page.evaluate("() => window.__interactionProbe.read(0)"))
            self.report["profiles"][profile]["interactions"]["9b Type in a Wiki page"] = self.summarise(typed[WARMUPS * 3:], profile)
        # 10. Search: open it and type three letters. From Home, where a phone's round Search button is (inside a space it is in the More menu).
        page.goto("/")
        self.at_start(page, "/")
        search_samples = []
        for index in range(WARMUPS + SAMPLES):
            open_search = page.get_by_role("button", name="Search", exact=True).first
            result = self.measure(page, "10 Search", "search", lambda: self.press(page, profile, open_search))
            keys = []
            for letter in "rai":
                page.evaluate("([ready, on]) => window.__interactionProbe.arm(ready, on)", [None, "key"])
                page.keyboard.press(letter)
                page.wait_for_function("() => window.__interactionProbe.result !== null", timeout=10000)
                page.wait_for_timeout(250)
                keys.append(page.evaluate("() => window.__interactionProbe.read(0)"))
            page.keyboard.press("Escape")
            page.wait_for_timeout(400)
            if index >= WARMUPS:
                search_samples.append(result)
                search_samples.extend(keys)
        self.report["profiles"][profile]["interactions"]["10 Search (open, then three letters)"] = self.summarise(search_samples, profile)
        # 11. The Inbox: open it, mark the first item done. Its items are made now, by Kai, for Ada: the status changes above would have taken them.
        browser_context = self.browser.new_context(base_url=ORIGIN, storage_state=self.states["kai"])
        for number in range(INBOX_ITEMS):
            made = browser_context.request.post(f"/api/v1/projects/{project}/work", data={"title": f"Fit the cap {number + 1}", "owners": [{"kind": "human", "id": self.ids["ada"]}]}, headers={"origin": ORIGIN})
            assert made.status in (200, 201), f"an Inbox item: {made.status} {made.text()}"
        browser_context.close()
        inbox_link = lambda page: page.get_by_role("link", name=re.compile("^Inbox")).first
        done = lambda page: page.get_by_role("button", name=re.compile("^Done")).first
        home_link = lambda page: page.get_by_role("link", name="Home", exact=True).first
        page.goto("/")
        self.at_start(page, "/")
        self.series(profile, "11a Open the Inbox", page, lambda page: self.press(page, profile, inbox_link(page)), "inbox",
                    between=lambda page: (self.press(page, profile, home_link(page)), self.at_start(page, "/")), count=6)
        self.press(page, profile, inbox_link(page))
        page.wait_for_selector(".nyq__list .nyc")
        self.series(profile, "11b Mark an Inbox item done", page, lambda page: self.press(page, profile, done(page)), None, count=min(INBOX_ITEMS - WARMUPS - 1, 6))
        page.context.close()
        # 13. Scroll the long conversation up.
        page = self.open_page(profile, f"/projects/{project}")
        page.wait_for_selector(".project-convo__message", timeout=90000)
        self.report["profiles"][profile]["scroll"] = self.scroll_up(profile, page)
        page.context.close()

    def failures(self, profile):
        budget, data, failed = BUDGETS[profile], self.report["profiles"][profile], []
        for name, row in data["interactions"].items():
            if "note" in row:
                continue
            number = int(re.match(r"\d+", name).group())
            # Interactions 2 to 12 are held to the interaction latency and the long tasks; a move is also held to the time its view takes to show.
            if not 2 <= number <= 12:
                continue
            if name.split(" ")[0] in MOVES and row["moveMsP75"] is not None and row["moveMsP75"] > budget["moveMsP75"]:
                failed.append(f"{name}: the view shows in p75 {row['moveMsP75']} ms > {budget['moveMsP75']} ms")
            if row["inpP75"] is not None and row["inpP75"] > budget["inpP75"]:
                failed.append(f"{name}: interaction p75 {row['inpP75']} ms > {budget['inpP75']} ms")
            if row["longTasks"] > 0:
                failed.append(f"{name}: {row['longTasks']} long tasks over {budget['longTaskMs']} ms (longest {row['longestTaskMs']} ms)")
        cold = data["coldStart"]
        if budget["lcpMs"] and cold["lcpMsP75"] is not None and cold["lcpMsP75"] > budget["lcpMs"]:
            failed.append(f"cold start: LCP p75 {cold['lcpMsP75']} ms > {budget['lcpMs']} ms")
        scroll = data.get("scroll")
        if scroll:
            if budget["scrollFps"] and scroll["fpsMedian"] is not None and scroll["fpsMedian"] < budget["scrollFps"]:
                failed.append(f"scrolling {MESSAGES} messages: median {scroll['fpsMedian']} fps < {budget['scrollFps']}")
            if scroll["heapGrowthMB"] > budget["heapGrowthMB"]:
                failed.append(f"scrolling {MESSAGES} messages: heap grew {scroll['heapGrowthMB']} MB > {budget['heapGrowthMB']} MB")
        return failed

    def report_profile(self, profile):
        data = self.report["profiles"][profile]
        for name, row in data["interactions"].items():
            if "note" in row:
                print(f"{profile} {name}: {row['note']}", flush=True)
                continue
            print(f"{profile} {name}: view shows p75 {row['moveMsP75']} ms, interaction p75 {row['inpP75']} ms, long tasks {row['longTasks']} (longest {row['longestTaskMs']} ms)", flush=True)
        print(f"{profile} cold start: {data['coldStart']}", flush=True)
        if data.get("scroll"):
            print(f"{profile} scrolling: {data['scroll']}", flush=True)

    def profile_test(self, profile):
        self.run_profile(profile)
        failed = self.failures(profile)
        self.report["profiles"][profile]["observedFailures"] = failed
        self.report_profile(profile)
        for line in failed:
            print(f"{profile} OVER BUDGET {line}", flush=True)
        self.assertEqual(failed, [], f"the {profile} is within the #1690 budgets")

    def test_1_computer(self):
        if "computer" not in PROFILES:
            self.skipTest("computer profile not asked for")
        self.profile_test("computer")

    def test_2_phone(self):
        if "phone" not in PROFILES:
            self.skipTest("phone profile not asked for")
        self.profile_test("phone")


if __name__ == "__main__":
    unittest.main()
