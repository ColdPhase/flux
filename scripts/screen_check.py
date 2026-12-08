#!/usr/bin/env python3
"""Drives the screen check page (app/apps/web/screen-check, #1665) in real browsers and writes one JSON line per run.

Each run captures the screen with Flux's exact options (createLocalScreenTracks(screenCapture(mode))), sends it over a loopback
RTCPeerConnection with Flux's exact sending settings, and records: the capture's result or error (and the words Flux would show), the
track's getSettings(), whether a sound track came with it, whether its frames are black, what the encoder sent after `--seconds`
(resolution, fps, kbit/s, qualityLimitationReason) and the browser's CPU over that window (100 = one core). `--mirrors` adds the
sharer's own preview while a whole screen is shared: none, Flux's still (96 px, once a second) or the live screen over the whole
window (the "hall of mirrors").

Browsers: chromium (Playwright's), chrome (the installed Google Chrome, Playwright channel "chrome"), firefox (Playwright's) and safari
(the installed Safari through safaridriver, macOS only; `sudo safaridriver --enable` first). Used by
.github/workflows/macos-screen-check.yml (macOS runners, and Linux Chromium under Xvfb at MacBook Retina screen sizes); needs the
built page (app/apps/web/vite.screen-check.config.ts). `--table results.jsonl` prints the runs as a Markdown table.
"""
from __future__ import annotations

import argparse
import functools
import http.server
import json
import os
import platform
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request

# The picker answered by itself with the whole screen, through the browser's real capture (on macOS, through its Screen & System Audio
# Recording permission). `<browser>+fakeui` adds Chrome's fake media UI, which also picks a screen but always asks the system for sound.
CHROME_ARGS = [
    "--auto-select-desktop-capture-source=Entire screen",
    "--autoplay-policy=no-user-gesture-required",
]


def cpu_seconds(text: str) -> float:
    """ps's cumulative CPU time: Linux "[dd-]hh:mm:ss", macOS "m:ss.ss"."""
    days = 0
    if "-" in text:
        day, text = text.split("-", 1)
        days = int(day)
    total = 0.0
    for part in text.split(":"):
        total = total * 60 + float(part)
    return days * 86400 + total


def processes() -> list[tuple[int, int, float, str]]:
    out = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,time=,comm="], capture_output=True, text=True, check=True).stdout
    rows = []
    for line in out.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4:
            rows.append((int(parts[0]), int(parts[1]), cpu_seconds(parts[2]), parts[3]))
    return rows


def browser_cpu(safari: bool) -> float:
    """CPU seconds so far of the browser: this driver's descendants without Playwright's own node process, or Safari's processes."""
    rows = processes()
    if safari:
        return sum(cpu for _, _, cpu, comm in rows if re.search(r"Safari|WebKit|safaridriver", os.path.basename(comm)))
    children: dict[int, list[int]] = {}
    for pid, ppid, _, _ in rows:
        children.setdefault(ppid, []).append(pid)
    tree, todo = set(), [os.getpid()]
    while todo:
        pid = todo.pop()
        for child in children.get(pid, []):
            if child not in tree:
                tree.add(child)
                todo.append(child)
    return sum(cpu for pid, _, cpu, comm in rows if pid in tree and not re.search(r"(^|/)(node|ps)$", comm))


def serve(directory: str) -> tuple[http.server.ThreadingHTTPServer, str]:
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args) -> None:  # noqa: D102 - the page's requests are not part of the result
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=directory))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    # localhost is a secure context, which getDisplayMedia needs.
    return server, f"http://localhost:{server.server_address[1]}/index.html"


def measured(read_phase, read_result, safari: bool, timeout: float) -> tuple[dict | None, float | None]:
    """Waits for the page's result; samples the browser's CPU between its "measure" and "measured" marks."""
    deadline = time.monotonic() + timeout
    start = None
    cpu = None
    while time.monotonic() < deadline:
        phase = read_phase()
        if phase == "measure" and start is None:
            start = (time.monotonic(), browser_cpu(safari))
        if phase == "measured" and start is not None and cpu is None:
            elapsed = time.monotonic() - start[0]
            cpu = round(100 * (browser_cpu(safari) - start[1]) / elapsed) if elapsed > 0 else None
        result = read_result()
        if result is not None:
            return result, cpu
        time.sleep(0.2)
    return None, cpu


def run_playwright(kind: str, url: str, runs: list[dict], args) -> list[dict]:
    from playwright.sync_api import sync_playwright

    results = []
    with sync_playwright() as pw:
        if kind == "firefox":
            browser = pw.firefox.launch(headless=not args.headed, firefox_user_prefs={
                "media.navigator.permission.disabled": True, "media.autoplay.default": 0})
        else:
            base, _, extra = kind.partition("+")

            def chromium(hide_with_mdns: bool):
                options = {"headless": not args.headed, "args": CHROME_ARGS + (["--use-fake-ui-for-media-stream"] if extra == "fakeui" else [])
                           + ([] if hide_with_mdns else ["--disable-features=WebRtcHideLocalIpsWithMdns"])
                           + ([f"--window-size={args.window}", "--window-position=0,0"] if args.window else [])}
                if base == "chrome":
                    options["channel"] = "chrome"
                return pw.chromium.launch(**options)

            # The loopback's two ends are one page; Flux's real peer is the media server, never a hidden host address. Chrome hides
            # host addresses behind mDNS names, which a runner may not resolve, so the measured runs turn that off; one first run
            # keeps Chrome's default, to show whether it matters there.
            first = chromium(True)
            results.extend(one_run(kind + " (mDNS default)", first, url, runs[0], args))
            first.close()
            browser = chromium(False)
        results.extend(one_run(kind, browser, url, run, args)[0] for run in runs)
        browser.close()
    return results


def one_run(kind: str, browser, url: str, options: dict, args) -> list[dict]:
    """One capture and loopback in a new context of an open Playwright browser."""
    context = browser.new_context(no_viewport=bool(args.window), viewport=None if args.window else {"width": 1440, "height": 900})
    page = context.new_page()
    page.goto(url)
    page.evaluate("(options) => { window.__options = options; }", options)
    page.click("#start")
    result, cpu = measured(lambda: page.evaluate("window.__phase ?? null"), lambda: page.evaluate("window.__result ?? null"),
                           False, options["seconds"] + 60)
    context.close()
    return [{"browser": kind, "version": browser.version, **options, "cpuPercent": cpu,
             "result": result if result is not None else {"ok": False, "error": {"name": "Timeout", "message": "no result: a picker or prompt waited"}}}]


class WebDriver:
    """The few WebDriver commands the Safari run needs, over safaridriver's HTTP endpoint."""

    def __init__(self, port: int):
        self.base = f"http://127.0.0.1:{port}"
        created = self.call("POST", "/session", {"capabilities": {"alwaysMatch": {"browserName": "safari"}}})
        self.session = created["sessionId"]
        self.version = created.get("capabilities", {}).get("browserVersion")

    def call(self, method: str, path: str, body: dict | None = None):
        request = urllib.request.Request(self.base + path, method=method, data=json.dumps(body or {}).encode() if method == "POST" else None,
                                         headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return json.loads(response.read() or b"{}").get("value", {})
        except urllib.error.HTTPError as error:
            # WebDriver says why in the body: keep it with the outcome.
            raise RuntimeError(f"{method} {path.replace(self.session if hasattr(self, 'session') else '-', '{session}')}: HTTP {error.code} "
                               f"{error.read().decode('utf-8', 'replace')[:600]}") from error

    def run(self, script: str, *args):
        return self.call("POST", f"/session/{self.session}/execute/sync", {"script": script, "args": list(args)})

    def quit(self):
        try:
            self.call("DELETE", f"/session/{self.session}")
        except Exception:  # noqa: BLE001 - the session may already be gone
            pass


def run_safari(url: str, runs: list[dict]) -> list[dict]:
    port = 4447
    driver = subprocess.Popen(["safaridriver", "-p", str(port)])
    results = []
    try:
        # safaridriver takes a moment to listen (2 s was not always enough on the runners, 2026-12-08).
        for attempt in range(30):
            try:
                web = WebDriver(port)
                break
            except urllib.error.URLError:
                if attempt == 29:
                    raise
                time.sleep(1)
        version = web.version
        for options in runs:
            web.call("POST", f"/session/{web.session}/url", {"url": url})
            web.run("window.__options = arguments[0];", options)
            element = web.call("POST", f"/session/{web.session}/element", {"using": "css selector", "value": "#start"})
            element_id = next(iter(element.values()))
            try:
                # A WebDriver click is Safari's user gesture; its screen picker then waits for a person.
                web.call("POST", f"/session/{web.session}/element/{element_id}/click")
            except Exception as error:  # noqa: BLE001 - recorded as the outcome
                results.append({"browser": "safari", **options, "result": {"ok": False, "error": {"name": "ClickFailed", "message": str(error)}}})
                continue
            result, cpu = measured(lambda: web.run("return window.__phase || null;"), lambda: web.run("return window.__result || null;"),
                                   True, options["seconds"] + 45)
            results.append({"browser": "safari", "version": version, **options, "cpuPercent": cpu,
                            "result": result if result is not None else {"ok": False, "error": {"name": "Timeout", "message": "no result within the time: Safari's screen picker waited for a person"}}})
        web.quit()
    except Exception as error:  # noqa: BLE001 - recorded as the outcome
        results.append({"browser": "safari", "result": {"ok": False, "error": {"name": type(error).__name__, "message": str(error)}}})
    finally:
        driver.terminate()
    return results


def table(path: str) -> str:
    rows = ["| Where | Browser | Mode / preview | Capture | Captured (surface) | Sound | Frames | Sent after the window | CPU (100 = 1 core) |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    with open(path, encoding="utf-8") as lines:
        for line in lines:
            row = json.loads(line)
            res = row["result"]
            where = row["system"].get("label") or row["system"]["os"]
            browser = f"{row['browser']} {str(row.get('version', ''))[:24]}".strip()
            mode = f"{row.get('mode', '')} / {row.get('mirror', '')}"
            if not res.get("ok"):
                words = (res.get("flux") or {}).get("note")
                rows.append(f"| {where} | {browser} | {mode} | **{res['error']['name']}**: {res['error']['message'][:160]} | | | | "
                            f"{'Flux says: ' + words if words else ''} | |")
                continue
            got = res["settings"]
            sent = res.get("sent") or {}
            first = f" (first asked: {res['askedFailed']['name']} {res['askedFailed']['message']})" if res.get("askedFailed") else ""
            rows.append(
                f"| {where} | {browser} | {mode} | ok in {res['ms']} ms{first} | {got['width']}×{got['height']} @ {got['frameRate']} ({got['displaySurface']}) "
                f"| {'yes' if res['audio']['present'] else 'no'} | {'black' if res['frames']['black'] else 'picture'} (luma {res['frames']['meanLuma']})"
                f"{'' if not res.get('framesLater') else ', later ' + ('black' if res['framesLater']['black'] else 'picture') + ' (luma ' + str(res['framesLater']['meanLuma']) + ')'} "
                f"| {sent.get('frameWidth')}×{sent.get('frameHeight')} · {sent.get('encodedFps')} fps · {sent.get('kbps')} kbit/s · "
                f"limit {sent.get('qualityLimitationReason')} · {sent.get('msPerFrame')} ms/frame ({sent.get('encoderImplementation')})"
                f"{' · ICE ' + str((sent.get('connection') or {}).get('ice')) if sent.get('connection') else ''} "
                f"| {row.get('cpuPercent')} |")
    return "\n".join(rows)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--table", help="print this results file as a Markdown table and stop")
    parser.add_argument("--page", help="the built page (dist/screen-check)")
    parser.add_argument("--browsers", default="chromium")
    parser.add_argument("--modes", default="text,motion")
    parser.add_argument("--mirrors", default="none")
    parser.add_argument("--seconds", type=int, default=10)
    parser.add_argument("--headed", action="store_true")
    parser.add_argument("--window", default="", help="W,H: a window over the whole screen (Xvfb runs)")
    parser.add_argument("--label", default="", help="what this run is, e.g. the screen size")
    parser.add_argument("--out")
    args = parser.parse_args()
    if args.table:
        print(table(args.table))
        return 0
    if not args.page or not args.out:
        parser.error("--page and --out are needed for a run")
    server, url = serve(os.path.abspath(args.page))
    runs = [{"mode": mode, "mirror": mirror, "seconds": args.seconds} for mode in args.modes.split(",") for mirror in args.mirrors.split(",")]
    system = {"os": platform.platform(), "mac": platform.mac_ver()[0] or None, "machine": platform.machine(), "label": args.label,
              "cpus": os.cpu_count()}
    with open(args.out, "a", encoding="utf-8") as out:
        for kind in args.browsers.split(","):
            try:
                results = run_safari(url, runs) if kind == "safari" else run_playwright(kind, url, runs, args)
            except Exception as error:  # noqa: BLE001 - a browser that cannot start is a result too
                results = [{"browser": kind, "result": {"ok": False, "error": {"name": type(error).__name__, "message": str(error)[:2000]}}}]
            for row in results:
                row.update(system=system)
                out.write(json.dumps(row) + "\n")
                out.flush()
                res = row["result"]
                summary = (f"{res['settings']['width']}x{res['settings']['height']} sent {res.get('sent', {}).get('frameWidth')}x"
                           f"{res.get('sent', {}).get('frameHeight')} {res.get('sent', {}).get('encodedFps')} fps {res.get('sent', {}).get('kbps')} kbps "
                           f"limit {res.get('sent', {}).get('qualityLimitationReason')} audio {res['audio']['present']} black {res['frames']['black']} "
                           f"cpu {row.get('cpuPercent')}%") if res.get("ok") else f"{res['error']['name']}: {res['error']['message']} | flux: {res.get('flux')}"
                print(f"{args.label} {kind} {row.get('mode', '')}/{row.get('mirror', '')}: {summary}", flush=True)
    server.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
