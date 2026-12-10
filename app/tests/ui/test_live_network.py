"""A call on a weak connection (issue #1700, decision C-88): audio first, low delay, a smaller layer of a shared screen for a slow
viewer, and quick recovery. Measured, not guessed.

Runs only with ``FLUX_UI_LIVE=1`` against the pinned self-hosted SFU, through ``FLUX_LIVE_UI_PATTERN=test_live_network.py
scripts/check_live_ui.sh`` (or ``scripts/test.sh <sha> live chromium test_live_network``). The run starts a second participant
container, ``net-weak`` (docker/compose.live.net.test.yaml), with its own network: Jonas's real Chromium runs there and ``tc netem``
shapes his links (``net_peer.py``), so what is done to him reaches him alone. Ada (who speaks and shares a screen) and Nia (who only
watches) run in this container on a clean link.

What happens, in one call (one ``test_01``; every profile is a sub-test, so one failing profile does not hide the others):

* ``clean``  no impairment: the reference numbers (voices and Jonas's camera, no screen).
* ``a``      1 Mbit/s, 150 ms RTT, 2 % loss: voices and a camera, as the issue has it. ``a-screen`` is the same link with a screen shared
             (recorded; the issue's profile a has none), after ``clean-screen``, the clean call with the screen, which is the strong viewer's reference.
* ``b``      500 kbit/s, 300 ms RTT, 5 % loss, 30 ms jitter; 60 s of a shared screen at a weak viewer, a strong viewer beside him,
             and the weak-connection notice (his own line, the signal on his face for the others, no "Video paused" on a tile).
* ``c``      3G-like: 1.6 Mbit/s down, 750 kbit/s up, 300 ms RTT, 1 % loss, 20 ms jitter.
* ``d``      a drop to nothing for 5 s, then the link returns.
* ``e``      a network switch: his IP address changes under a running call.

Impairments are per direction: RTT is split in two, loss and jitter apply each way, the rate is the link's. The synthetic content is
continuous speech-like sound (``net_media.speech_wav``) and a canvas "screen" of scrolling monospace text (``net_media.SCREEN_JS``): no
real speech, no real screen. Numbers are read from ``getStats()`` every half second at each participant and printed as ``NET`` lines
(also written to ``$FLUX_UI_SCREENSHOTS/net-<profile>.json``). ``FLUX_NET_CALIBRATE=1`` records and enforces nothing.

Not measured here: physical devices, a real radio network, TURN over TLS (``docker/public-sim`` measures those), WebKit.
"""

from __future__ import annotations

import collections
import json
import os
import re
import statistics
import time
import unittest
import urllib.request

from playwright.sync_api import Browser, Page, expect, sync_playwright

from call_preview import confirm_preview
from net_media import SCREEN_JS, STATS_JS, speech_wav
from test_app_shell import DESKTOP, ORIGIN, PHONE, SHOTS, UPSTREAM, shot, start_forwarder
from test_live_sessions import INSTRUMENT, LIVE, LiveBase

PEER = os.environ.get("FLUX_NET_PEER", "net-weak-ctl")
CALIBRATE = os.environ.get("FLUX_NET_CALIBRATE", "") not in ("", "0")
# FLUX_NET_ONLY=a,b runs only those profiles (clean, a, b, c, d, e); the default runs all.
REPEAT_B = int(os.environ.get("FLUX_NET_REPEAT_B", "1") or 1)
ONLY = {name for name in os.environ.get("FLUX_NET_ONLY", "").replace(" ", "").split(",") if name}
WAV = "/tmp/net-speech.wav"
FAKE_DEVICES = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]
SCREEN = {"width": 1920, "height": 1080, "fps": 15}
STEP = 0.5

# What the link does in each direction. RTT is split between the two directions; loss and jitter apply each way.
PROFILES = {
    "a": {"words": "1 Mbit/s, 150 ms RTT, 2 % loss", "up": dict(rtt=150, rate=1000, loss=2), "down": dict(rtt=150, rate=1000, loss=2)},
    "b": {"words": "500 kbit/s, 300 ms RTT, 5 % loss, 30 ms jitter", "up": dict(rtt=300, rate=500, loss=5, jitter=30), "down": dict(rtt=300, rate=500, loss=5, jitter=30)},
    "c": {"words": "3G-like: 1.6 Mbit/s down, 750 kbit/s up, 300 ms RTT, 1 % loss, 20 ms jitter", "up": dict(rtt=300, rate=750, loss=1, jitter=20), "down": dict(rtt=300, rate=1600, loss=1, jitter=20)},
}


QUEUE_MS = 150  # what a link holds before it drops: a router's buffer (the delay of a full one). A deeper one is bufferbloat and shows up as delay no codec hides.


def netem(link: dict) -> dict:
    """One direction of a link for `net_peer`: netem's delay (half the RTT) with jitter and random loss, then the link's rate with a queue of QUEUE_MS."""
    delay = link["rtt"] / 2
    spec = f"delay {delay:g}ms" + (f" {link['jitter']}ms" if link.get("jitter") else "")
    if link.get("loss"):
        spec += f" loss {link['loss']}%"
    return {"netem": spec, "rate": link["rate"], "queue": QUEUE_MS}


def control(path: str, body: dict) -> dict:
    request = urllib.request.Request(f"http://{PEER}:3100{path}", data=json.dumps(body).encode(), headers={"content-type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=20) as response:
        answer = json.loads(response.read())
    if not answer.get("ok"):
        raise AssertionError(f"{path}: {answer}")
    return answer


def impair(profile: str | None) -> None:
    """Profile `profile` on his links, or nothing (None), or "drop": all lost."""
    if profile is None:
        control("/impair", {"off": True})
    elif profile == "drop":
        control("/impair", {"up": {"netem": "loss 100%"}, "down": {"netem": "loss 100%"}})
    else:
        spec = PROFILES[profile]
        control("/impair", {"up": netem(spec["up"]), "down": netem(spec["down"])})


# ---- the measurements -------------------------------------------------------------------------------------------------------------


class Series:
    """Statistics of every participant's connections, sampled every half second; `mark` notes what the test did, and when."""

    def __init__(self, pages: dict[str, Page]) -> None:
        self.pages = pages
        self.rows: list[tuple[float, str, dict]] = []
        self.marks: dict[str, float] = {}
        self.ui: list[tuple[float, str, str]] = []
        # What the weak-connection signal looked like on each page, sampled with the statistics: (time, who, his own line shown, faces with the signal, qualities).
        self.signal: list[tuple[float, str, bool, int, str]] = []
        # Called once, the first time his own line is on his page (the media server rates a link poor only now and then): what it looked like then.
        self.on_sight = None
        self.sighted = False

    def tick(self) -> float:
        now = time.time()
        for who, page in self.pages.items():
            try:
                stats = page.evaluate("window.__netStats()")
                status = page.evaluate("document.querySelector('.lv-bar .lv-status')?.textContent || ''")
                seen = page.evaluate("""() => [!!document.querySelector('.lv-line--weak'), document.querySelectorAll('.lv-face.is-weak').length,
                                               [...document.querySelectorAll('.lv-face')].map((face) => face.dataset.quality || '?').join(',')]""")
            except Exception:  # a page in the middle of a reload: the sample is missing, as it would be for a person
                continue
            self.rows.append((time.time(), who, stats))
            self.ui.append((time.time(), who, status))
            self.signal.append((time.time(), who, bool(seen[0]), int(seen[1]), str(seen[2])))
            if who == "jonas" and seen[0] and self.on_sight and not self.sighted:
                self.sighted = True
                self.on_sight()
        return now

    def run(self, seconds: float, events: list[tuple[float, str, object]] | None = None) -> None:
        events = sorted(events or [], key=lambda event: event[0])
        start = time.time()
        while time.time() - start < seconds:
            began = time.time()
            while events and time.time() - start >= events[0][0]:
                _, name, action = events.pop(0)
                if callable(action):
                    action()
                self.marks[name] = time.time()
            self.tick()
            time.sleep(max(0.0, STEP - (time.time() - began)))

    def snaps(self, who: str, t0: float, t1: float) -> list[tuple[float, dict]]:
        return [(t, stats) for t, name, stats in self.rows if name == who and t0 <= t <= t1]


def streams(snaps: list[tuple[float, dict]], kind: str) -> dict[int, list[tuple[float, dict]]]:
    found: dict[int, list[tuple[float, dict]]] = {}
    for t, stats in snaps:
        for item in stats["inbound"]:
            if item["kind"] == kind:
                found.setdefault(item["id"], []).append((t, item))
    return found


def audio_metrics(snaps: list[tuple[float, dict]]) -> dict | None:
    """The busiest incoming sound of a participant over the window: concealment, loss, jitter and the estimated one-way delay."""
    best = max(streams(snaps, "audio").values(), key=lambda series: series[-1][1]["packets"], default=None)
    if not best or len(best) < 2:
        return None
    (t0, a), (t1, b) = best[0], best[-1]
    samples = b["samples"] - a["samples"]
    emitted = b["jbCount"] - a["jbCount"]
    rtts = [stats["rtt"] for _, stats in snaps if stats["rtt"] is not None]
    jitter = 1000 * statistics.mean(item["jitter"] for _, item in best)
    jb = 1000 * (b["jbDelay"] - a["jbDelay"]) / emitted if emitted > 0 else None
    rtt = 1000 * statistics.mean(rtts) if rtts else None
    received, lost = b["packets"] - a["packets"], max(0, b["lost"] - a["lost"])
    return {
        "concealedPct": round(100 * (b["concealed"] - a["concealed"]) / max(1, samples), 2),
        "silentPct": round(100 * (b["silent"] - a["silent"]) / max(1, samples), 2),
        "lossPct": round(100 * lost / max(1, received + lost), 2),
        "jitterMs": round(jitter, 1), "jitterBufferMs": None if jb is None else round(jb, 1), "rttMs": None if rtt is None else round(rtt, 1),
        "delayMs": None if jb is None or rtt is None else round(rtt / 2 + jb, 1),
        "kbps": round(8 * (b["bytes"] - a["bytes"]) / max(0.001, t1 - t0) / 1000, 1),
    }


def video_metrics(snaps: list[tuple[float, dict]], screen: bool) -> dict | None:
    """The incoming screen (or camera) of a participant: frame rate, the longest stretch without a new frame, size and pauses."""
    # A participant who watches a screen and a camera at once has two video streams: the screen is the larger picture.
    candidates = sorted((series for series in streams(snaps, "video").values() if len(series) > 2),
                        key=lambda series: max(item["height"] for _, item in series))
    if not candidates or (not screen and len(candidates) < 2):
        return None
    best = candidates[-1] if screen else candidates[0]
    (t0, a), (t1, b) = best[0], best[-1]
    longest = run = 0.0
    for (ta, x), (tb, y) in zip(best, best[1:]):
        run = run + (tb - ta) if y["frames"] == x["frames"] else 0.0
        longest = max(longest, run)
    heights = sorted(item["height"] for _, item in best if item["height"])
    return {
        "fps": round((b["frames"] - a["frames"]) / max(0.001, t1 - t0), 1), "longestWithoutFrameS": round(longest, 1),
        "freezeS": round(b["freezeS"] - a["freezeS"], 1), "pauseS": round(b["pauseS"] - a["pauseS"], 1),
        "height": heights[len(heights) // 2] if heights else 0, "heightMax": heights[-1] if heights else 0,
        "kbps": round(8 * (b["bytes"] - a["bytes"]) / max(0.001, t1 - t0) / 1000, 1),
        "lossPct": round(100 * max(0, b["lost"] - a["lost"]) / max(1, b["packets"] - a["packets"]), 2),
        # Where the frames went, over the window: arrived, decoded, dropped before showing, key frames, retransmissions, picture requests, NACKs.
        "frames": {"received": b.get("recv", 0) - a.get("recv", 0), "decoded": b["frames"] - a["frames"], "dropped": b.get("dropped", 0) - a.get("dropped", 0),
                   "keyDecoded": b.get("key", 0) - a.get("key", 0), "retransmitted": b.get("rtx", 0) - a.get("rtx", 0), "packets": b["packets"] - a["packets"],
                   "pli": b["pli"] - a["pli"], "nack": b["nack"] - a["nack"]},
    }


def sent_metrics(snaps: list[tuple[float, dict]], kind: str) -> list[dict]:
    """What a participant sends of one kind, per layer (simulcast rid): size, rate and what limits the encoder."""
    layers: dict[tuple[int, str], list[tuple[float, dict]]] = {}
    for t, stats in snaps:
        for item in stats["outbound"]:
            if item["kind"] == kind:
                layers.setdefault((item["id"], item["rid"]), []).append((t, item))
    out = []
    for (_, rid), series in layers.items():
        if len(series) < 2:
            continue
        (t0, a), (t1, b) = series[0], series[-1]
        out.append({"rid": rid, "size": f"{b['width']}x{b['height']}", "fps": round((b["frames"] - a["frames"]) / max(0.001, t1 - t0), 1),
                    "kbps": round(8 * (b["bytes"] - a["bytes"]) / max(0.001, t1 - t0) / 1000, 1), "limit": b["limit"],
                    "scalability": b.get("scalability", ""), "keyframes": b.get("keyframes", 0) - a.get("keyframes", 0)})
    return sorted(out, key=lambda row: row["rid"])


def flowing_after(snaps: list[tuple[float, dict]], after: float, packets: int = 25) -> float | None:
    """Seconds from `after` until the busiest incoming sound delivers at least `packets` in a second again."""
    series = max(streams(snaps, "audio").values(), key=lambda s: s[-1][1]["packets"], default=[])
    for (t, a) in series:
        if t < after:
            continue
        later = [b for tb, b in series if t + 0.9 <= tb <= t + 1.6]
        if later and later[0]["packets"] - a["packets"] >= packets:
            return round(t - after, 1)
    return None


def audio_packets(snaps: list[tuple[float, dict]], t0: float, t1: float) -> int | None:
    """Sound packets the busiest incoming audio delivered between two moments: what a cut really cut."""
    series = max(streams(snaps, "audio").values(), key=lambda s: s[-1][1]["packets"], default=[])
    inside = [item["packets"] for t, item in series if t0 <= t <= t1]
    return inside[-1] - inside[0] if len(inside) > 1 else None


# ---- the call ---------------------------------------------------------------------------------------------------------------------


@unittest.skipUnless(LIVE, "needs the media server and the net-weak participant (scripts/check_live_ui.sh)")
class LiveNetwork(LiveBase):
    remote: Browser

    @classmethod
    def setUpClass(cls) -> None:
        if UPSTREAM:
            start_forwarder(ORIGIN, UPSTREAM)
        speech_wav(WAV)
        cls.pw = sync_playwright().start()
        cls.browser = cls.pw.chromium.launch(args=[*FAKE_DEVICES, f"--use-file-for-fake-audio-capture={WAV}"])
        # Jonas's computer: the same browser, with fake devices fed by the speech file the participant container wrote itself.
        cls.remote = cls.pw.chromium.connect(
            f"ws://{PEER}:3000/", timeout=60_000,
            headers={"x-playwright-launch-options": json.dumps({"args": [*FAKE_DEVICES, "--use-file-for-fake-audio-capture=/tmp/speech.wav"]})})
        expect.set_options(timeout=15000)

    @classmethod
    def tearDownClass(cls) -> None:
        for browser in (cls.remote, cls.browser):
            try:
                browser.close()
            except Exception:
                pass
        cls.pw.stop()

    def person(self, browser: Browser, who: str) -> Page:
        context = browser.new_context(base_url=ORIGIN, viewport=DESKTOP, device_scale_factor=1, color_scheme="light", locale="en-GB",
                                      timezone_id="Europe/Warsaw", storage_state=self.states[who])
        context.grant_permissions(["microphone", "camera"], origin=ORIGIN)
        for script in (INSTRUMENT, STATS_JS, f"window.__screen = {json.dumps(SCREEN)};", SCREEN_JS):
            context.add_init_script(script)
        self.addCleanup(context.close)
        page = context.new_page()
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, [], f"no uncaught page errors ({who})"))
        return page

    def join(self, page: Page) -> None:
        self.open_conversation(page)
        page.locator("header.top").get_by_role("button", name="Join", exact=True).click()
        confirm_preview(page)  # every way into a call opens the preview first (#1706); its Join joins
        expect(self.bar(page).get_by_role("status").first).to_contain_text("Live", timeout=30000)

    def record(self, profile: str, result: dict) -> None:
        print(f"NET {profile} {json.dumps(result, sort_keys=True)}", flush=True)
        if SHOTS:
            (SHOTS / f"net-{profile}.json").write_text(json.dumps(result, indent=2, sort_keys=True))

    def check(self, ok: bool, message: str) -> None:
        """An acceptance criterion of the issue. A calibration run records the numbers and enforces nothing."""
        print(f"NET   {'ok  ' if ok else 'MISS'} {message}", flush=True)
        if not CALIBRATE:
            with self.subTest(check=message[:60]):  # one miss does not hide the checks after it
                self.assertTrue(ok, message)

    def window(self, series: Series, seconds: float, events=None) -> tuple[float, float]:
        began = time.time()
        series.run(seconds, events)
        return began, time.time()

    def signal_summary(self, series: Series, since: float, until: float) -> dict:
        """How long, over the profile, his own line was on his page and the signal on his face for the others, and what the media server rated."""
        summary = {}
        for who in ("jonas", "ada", "nia"):
            rows = [row for row in series.signal if row[1] == who and since <= row[0] <= until]
            if rows:
                summary[who] = {"lineShownPct": round(100 * sum(1 for row in rows if row[2]) / len(rows)),
                                "faceSignalPct": round(100 * sum(1 for row in rows if row[3] > 0) / len(rows)),
                                "qualities": dict(collections.Counter(quality for row in rows for quality in row[4].split(",") if quality))}
        return summary

    def report(self, series: Series, profile: str, t0: float, t1: float, extra: dict | None = None) -> dict:
        weak, host, strong = (series.snaps(name, t0, t1) for name in ("jonas", "ada", "nia"))
        result = {
            "profile": profile, "seconds": round(t1 - t0), "load": os.getloadavg()[0] if hasattr(os, "getloadavg") else None,
            # What the weak participant hears of Ada, and sees of her screen; what Ada hears of him.
            "weakHears": audio_metrics(weak), "weakSeesScreen": video_metrics(weak, True), "adaHearsWeak": audio_metrics(host),
            "strongSeesScreen": video_metrics(strong, True), "strongSeesWeakCamera": video_metrics(strong, False),
            "adaSendsScreen": sent_metrics(host, "video"), "weakSendsCamera": sent_metrics(weak, "video"), "weakSendsVoice": sent_metrics(weak, "audio"),
            "signal": self.signal_summary(series, series.marks.get(f"{profile}:start", t0), t1),
        }
        result.update(extra or {})
        self.record(profile, result)
        if SHOTS:
            # Frame by frame, what the weak viewer's screen did, as counters so far: time, frames decoded, packets lost, NACKs, picture requests, height, frames received, frames dropped, key frames decoded, retransmissions received, padding bytes, packets received, jitter buffer delay and count.
            stream = max((s for s in streams(weak, "video").values()), key=lambda s: max(i["height"] for _, i in s), default=[])
            (SHOTS / f"net-{profile}-screen-samples.json").write_text(json.dumps(
                [[round(t - t0, 1), i["frames"], i["lost"], i["nack"], i["pli"], i["height"], i.get("recv", 0), i.get("dropped", 0), i.get("key", 0), i.get("rtx", 0), i.get("padding", 0), i.get("packets", 0), round(i.get("jbDelay", 0), 2), i.get("jbCount", 0)]
                 for t, i in stream], separators=(",", ":")))
        return result

    def measure(self, series: Series, name: str, label: str, seconds: int) -> tuple[dict, float]:
        """The link of profile `name` for `seconds` (after 25 s for the sender, the media server and the viewers to adapt); what it did to the call."""
        impair(name)
        began = time.time()
        series.marks[f"{label}:start"] = began
        series.run(25)
        settled = self.settle(series, began)
        t0, t1 = self.window(series, seconds)
        result = self.report(series, label, t0, t1, {"words": PROFILES[name]["words"], "settledAfterS": settled})
        limit = {"a": 5, "b": 10, "c": 10}[name]
        for who, heard in (("the weak participant", result["weakHears"]), ("Ada, hearing the weak participant", result["adaHearsWeak"])):
            self.check(bool(heard) and heard["concealedPct"] <= limit, f"{label}: concealed samples at {who} <= {limit} % (got {(heard or {}).get('concealedPct')})")
        if label in ("a", "c"):
            # Flux's own measure (C-88): a link with 2 % loss and 150 ms, or a 3G-like one, is not weak: no line for him, no signal on his face.
            # (A link that a shared screen fills, a-screen, is on the edge of the measure's loss: recorded in the signal field, not gated.)
            seen = result["signal"]
            shown = [seen.get("jonas", {}).get("lineShownPct", 0), *(seen.get(who, {}).get("faceSignalPct", 0) for who in ("ada", "nia"))]
            self.check(max(shown) <= 10, f"{label}: the link is not counted as weak: no line for him and no signal on his face (got {seen})")
        return result, t1

    def settle(self, series: Series, began: float) -> float | None:
        """Waits (up to 60 s after the link changed) until the weak participant's shared screen flows again: the media server moves a viewer down
        to a smaller layer only some seconds after his link got worse, and the window starts after that. None when he watches no screen; else the seconds it took."""
        while time.time() - began < 60:
            now = time.time()
            seen = video_metrics(series.snaps("jonas", now - 8, now), True)
            if seen is None:
                return None
            if time.time() - began >= 25 and seen["longestWithoutFrameS"] <= 1.5 and seen["fps"] >= 3:
                return round(time.time() - began, 1)
            series.run(1)
        return None

    def share_screen(self, ada: Page, nia: Page, jonas: Page, series: Series) -> None:
        self.bar(ada).get_by_role("button", name="Share a window, tab or screen").click()
        for page in (jonas, nia):
            self.see_shared_screen(page)
        series.run(12)  # the layers, the bandwidth estimate and the jitter buffers settle

    def test_01_profiles(self) -> None:
        self.seed()
        ada, nia, jonas = self.person(self.browser, "ada"), self.person(self.browser, "nia"), self.person(self.remote, "jonas")
        self.open_conversation(ada)
        self.call(ada)
        for page in (jonas, nia):
            self.join(page)
        expect(self.bar(ada).locator(".lv-face")).to_have_count(3)
        for page, devices in ((ada, ("Microphone",)), (jonas, ("Microphone", "Camera"))):
            for device in devices:
                self.bar(page).get_by_role("button", name=re.compile(f"^{device} off")).click()
                expect(self.bar(page).get_by_role("button", name=re.compile(f"^{device} on"))).to_be_visible(timeout=20000)
        series = Series({"ada": ada, "nia": nia, "jonas": jonas})
        series.run(12)  # everything settles: the layers, the bandwidth estimate, the jitter buffers
        everything = not ONLY

        # The call as the issue's profile a has it: voices and a camera, no screen. Then the same link with a screen shared (a-screen).
        with self.subTest(profile="clean"):
            if everything or "clean" in ONLY:
                t0, t1 = self.window(series, 30)
                clean = self.report(series, "clean", t0, t1)
                self.check(bool(clean["weakHears"]) and clean["weakHears"]["concealedPct"] <= 3, "clean: concealed samples <= 3 % of received audio")
        with self.subTest(profile="a"):
            if everything or "a" in ONLY:
                result, _ = self.measure(series, "a", "a", 30)
                self.check(result["weakHears"].get("delayMs") is not None and result["weakHears"]["delayMs"] <= 250,
                           f"a: estimated one-way delay <= 250 ms (got {result['weakHears'].get('delayMs')})")
                impair(None)
                series.run(10)  # the link is back; nothing carries over into the next profile
        self.share_screen(ada, nia, jonas, series)

        clean_height, clean_fps = 0, 0.0
        with self.subTest(profile="clean-screen"):
            t0, t1 = self.window(series, 20 if everything or "clean" in ONLY else 4)
            clean_screen = self.report(series, "clean-screen", t0, t1)
            clean_height, clean_fps = (clean_screen["strongSeesScreen"] or {}).get("heightMax", 0), (clean_screen["strongSeesScreen"] or {}).get("fps", 0.0)
            # A viewer on a good link who has the screen big gets the whole capture (1080 rows at the shared 15 fps), as before the layers existed.
            # The layers must not take that from him: the middle one is shorter than his tile, so the media server serves the top one (#1700, #1739).
            self.check(clean_height >= SCREEN["height"] and clean_fps >= 0.8 * SCREEN["fps"],
                       f"clean-screen: a strong viewer with the screen big gets the whole capture, {SCREEN['height']} rows at >= {0.8 * SCREEN['fps']:.0f} fps (got {clean_height} rows, {clean_fps} fps)")
        with self.subTest(profile="retina"):
            if everything or "clean" in ONLY:
                self.retina_one_to_one(nia, series)
        with self.subTest(profile="a-screen"):
            if everything or "a" in ONLY:
                self.measure(series, "a", "a-screen", 30)  # the delay with a screen on the same link is recorded, not gated: the issue's profile a has none
                impair(None)
                series.run(10)
        for name, seconds in (("b", 60), ("c", 30)):
            if ONLY and name not in ONLY:
                continue
            with self.subTest(profile=name):
                found: dict = {}
                if name == "b":
                    series.sighted = False
                    series.on_sight = lambda: self.look(ada, nia, jonas, found)
                try:
                    result, t1 = self.measure(series, name, name, seconds)
                except BaseException:
                    series.on_sight = None
                    raise
                if name == "b":
                    screen, strong = result["weakSeesScreen"] or {}, result["strongSeesScreen"] or {}
                    self.check(screen.get("fps", 0) >= 5 and screen.get("longestWithoutFrameS", 99) <= 2,
                               f"b: the weak viewer's screen has >= 5 fps and no stretch over 2 s without a frame (got {screen})")
                    # The layer a viewer gets is the one his tile asks for (the clean call says which); beside the weak one he keeps it, at the same speed.
                    self.check(strong.get("heightMax", 0) >= clean_height and strong.get("fps", 0) >= 0.8 * clean_fps and strong.get("pauseS", 0) == 0,
                               f"b: a strong viewer beside him still has his layer, {clean_height}p at >= {0.8 * clean_fps:.1f} fps, 80 % of the clean call's (got {strong})")
                    try:
                        self.weak_connection_signal(ada, nia, jonas, series, series.marks["b:start"], t1, found)
                    finally:
                        series.on_sight = None
                impair(None)
                series.run(10)  # the link is back; nothing carries over into the next profile
                if name == "b":
                    self.weak_connection_gone(ada, nia, jonas)
                    # FLUX_NET_REPEAT_B=3: profile b again, to see how often its screen does what (a diagnosis aid; the first one is the gated one).
                    for again in range(2, REPEAT_B + 1):
                        self.measure(series, "b", f"b{again}", 60)
                        impair(None)
                        series.run(10)

        with self.subTest(profile="d"):
            if ONLY and "d" not in ONLY:
                self.skipTest("not selected")
            t0, _ = self.window(series, 4)
            self.window(series, 5, [(0.0, "d:cut", lambda: impair("drop"))])
            impair(None)
            back = series.marks["d:back"] = time.time()
            self.window(series, 25)
            t1 = time.time()
            cut = series.marks["d:cut"]
            drop = {"audioBackAtWeakS": flowing_after(series.snaps("jonas", t0, t1), back), "audioBackAtAdaS": flowing_after(series.snaps("ada", t0, t1), back)}
            self.record("d", {"profile": "d", "words": "a drop to nothing for 5 s, then the link returns", **drop,
                              "soundPacketsAtWeakWhileCut": audio_packets(series.snaps("jonas", t0, t1), cut + 0.5, back),
                              "soundPacketsAtAdaWhileCut": audio_packets(series.snaps("ada", t0, t1), cut + 0.5, back),
                              "cutSeconds": round(back - cut, 1)})
            for who, seconds in drop.items():
                self.check(seconds is not None and seconds <= 3, f"d: {who} is back <= 3 s after the link returns (got {seconds})")
            self.stays_connected(jonas)

        with self.subTest(profile="e"):
            if ONLY and "e" not in ONLY:
                self.skipTest("not selected")
            t0, _ = self.window(series, 4)
            switched: dict = {}
            self.window(series, 1, [(0.0, "e:switch", lambda: switched.update(control("/switch", {})["addresses"]))])
            self.window(series, 29)
            t1 = time.time()
            moved = series.marks["e:switch"]
            status = [(t, text) for t, who, text in series.ui if who == "jonas" and t >= moved]
            left = next((t for t, text in status if text.startswith("Reconnecting")), None)
            live_again = None if left is None else next((round(t - moved, 1) for t, text in status if t > left and text == "Live"), None)
            audio_weak, audio_ada = flowing_after(series.snaps("jonas", t0, t1), moved), flowing_after(series.snaps("ada", t0, t1), moved)
            self.record("e", {"profile": "e", "words": "the participant's IP address changes under the call", "addresses": switched,
                              "audioBackAtWeakS": audio_weak, "audioBackAtAdaS": audio_ada, "stripSaidReconnectingAfterS": None if left is None else round(left - moved, 1),
                              "stripLiveAgainS": live_again})
            for who, seconds in (("the weak participant", audio_weak), ("Ada", audio_ada)):
                self.check(seconds is not None and seconds <= 5, f"e: {who} hears again <= 5 s after the switch, with no action (got {seconds})")
            self.stays_connected(jonas)

    def retina_one_to_one(self, nia: Page, series: Series) -> None:
        """A viewer on a display of two device pixels to one, 1:1: the screen fills 960x540 CSS pixels (1920x1080 of its own), and the picture
        asked for is the capture's 1080 rows, not the 540 of the middle layer (LiveKit asks for CSS pixels; C-88, #1739)."""
        cdp = nia.context.new_cdp_session(nia)
        cdp.send("Emulation.setDeviceMetricsOverride", {**DESKTOP, "deviceScaleFactor": 2, "mobile": False})
        view = nia.get_by_role("region", name="Call view")
        try:
            nia.locator(".lv-stage__view").hover()
            view.get_by_role("button", name="1:1").click()
            expect(view.get_by_role("button", name="1:1")).to_have_attribute("aria-pressed", "true")
            size = nia.evaluate("() => { const r = document.querySelector('.lv-screen video').getBoundingClientRect(); return [r.width, r.height, devicePixelRatio]; }")
            series.run(10)
            now = time.time()
            seen = video_metrics(series.snaps("nia", now - 6, now), True) or {}
            self.check(abs(size[0] - SCREEN["width"] / 2) <= 2 and size[2] == 2 and seen.get("heightMax", 0) >= SCREEN["height"],
                       f"retina: at 1:1 on a display of two device pixels to one the screen is {SCREEN['width'] // 2} CSS pixels wide and its {SCREEN['height']} rows are what arrives (got the element {size}, and {seen.get('heightMax')} rows)")
        finally:
            nia.locator(".lv-stage__view").hover()
            view.get_by_role("button", name="Fit").click()
            cdp.send("Emulation.clearDeviceMetricsOverride")

    def stays_connected(self, page: Page) -> None:
        """After an impairment the call is still the person's: Live, with no manual action (a reload or a new Join)."""
        status = self.bar(page).get_by_role("status").first
        try:
            expect(status).to_contain_text("Live", timeout=20000)
        except AssertionError:
            if not CALIBRATE:
                raise
            print("NET   MISS the strip does not say Live again", flush=True)

    def look(self, ada: Page, nia: Page, jonas: Page, found: dict) -> None:
        """What the weak-connection state looks like right now, as it is (no change of size, so a measurement under way is not disturbed)."""
        found.setdefault("videoPausedText", [0, 0, 0])
        # "Video paused" must be said on no tile (the notice's own line is not one: it says "video paused" in a sentence, outside the stage).
        found["videoPausedText"] = [max(old, page.locator(".lv-stage, .lv-tile").get_by_text(re.compile("video paused", re.I)).count())
                                    for old, page in zip(found["videoPausedText"], (ada, nia, jonas))]
        for page, who in ((jonas, "own"), (nia, "others")):
            shot(page, f"live-weak-connection-{who}-1440-light")

    def weak_connection_signal(self, ada: Page, nia: Page, jonas: Page, series: Series, since: float, until: float, found: dict) -> None:
        """In profile b: his own line, the signal for the others, and no "Video paused" on a tile (the founder's calls mockup, 2026-12-08)."""
        # The notice and the signal follow Flux's own measure of his link (C-88): loss and round trip over a window of about 20 s, read from his
        # browser's WebRTC statistics, and told to the others by the server. Profile b is weak by that rule as it is, with no help: the test waits
        # with the link as it is until the state is on every screen at once, to look at it in every size.
        waited = time.time()
        visible = False
        while time.time() - waited < 60:
            visible = bool(self.bar(jonas).locator(".lv-line--weak").count() and all(self.bar(page).locator(".lv-face.is-weak .lv-signal").count() for page in (ada, nia)))
            if visible:
                break
            series.run(1)
        seen = self.signal_summary(series, since, time.time())
        # What the sampling saw, and what is on every screen at this moment (the wait above looks between two samples).
        found.update({"lineShownPct": seen.get("jonas", {}).get("lineShownPct", 0) or (100 if visible else 0),
                      "othersSeeSignalPct": [seen.get(who, {}).get("faceSignalPct", 0) or (100 if visible else 0) for who in ("ada", "nia")],
                      "waitedS": round(time.time() - waited), "visibleAtTheEnd": visible,
                      "noticeText": self.bar(jonas).locator(".lv-line--weak").first.inner_text() if visible else None})
        self.look(ada, nia, jonas, found)
        # The weak person's tile, where the call shows tiles: the signal bars in its name chip, for everyone including him (C-88).
        pages = (ada, nia, jonas)
        found["tilesShown"] = [page.locator(".lv-tile").count() for page in pages]
        found["tileBars"] = [page.locator(".lv-tile__name .lv-signal").count() for page in pages]
        print(f"NET b signal {json.dumps(found)}", flush=True)
        self.check(found["lineShownPct"] > 0 and visible, f"b: the weak participant's own line, 'Your connection is weak — video paused', was shown (got {found})")
        self.check(all(pct > 0 for pct in found["othersSeeSignalPct"]), f"b: the others saw the signal on his face (got {found})")
        self.check(not any(found["videoPausedText"]), f"b: no tile says 'Video paused' (got {found})")
        if visible:
            self.check(all(bars >= 1 for shown, bars in zip(found["tilesShown"], found["tileBars"]) if shown), f"b: the signal is in the weak person's tile name chip where tiles are shown (got {found})")
        if visible:
            # What it looks like, on the weak person's own page and on another's: light and dark, computer and phone.
            for page, who in ((jonas, "own"), (nia, "others")):
                for scheme in ("light", "dark"):
                    page.emulate_media(color_scheme=scheme)
                    for size, name in ((DESKTOP, "1440"), (PHONE, "390")):
                        page.set_viewport_size(size)
                        shot(page, f"live-weak-connection-{who}-{name}-{scheme}")
                page.emulate_media(color_scheme="light")
                page.set_viewport_size(DESKTOP)

    def weak_connection_gone(self, ada: Page, nia: Page, jonas: Page) -> None:
        """When the link is back the line goes by itself, and the signal leaves his face for the others (within 45 s: the measure's window is about 20 s)."""
        began = time.time()
        gone = {"notice": False, "signal": False}
        while time.time() - began < 45 and not all(gone.values()):
            gone["notice"] = self.bar(jonas).locator(".lv-line--weak").count() == 0
            gone["signal"] = all(self.bar(page).locator(".lv-face.is-weak").count() == 0 for page in (ada, nia, jonas))
            time.sleep(1)
        print(f"NET b recovered {json.dumps({**gone, 'seconds': round(time.time() - began, 1)})}", flush=True)
        self.check(all(gone.values()), f"b: the line and the signal are gone after the link recovers (got {gone})")


if __name__ == "__main__":
    unittest.main()
