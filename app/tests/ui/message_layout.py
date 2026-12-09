"""Geometry probes for the message toolbar (#591) and selection mode (#594).

They read what the browser laid out (rectangles, computed opacity), not class names, so a layout that only hides
its overflow or only fades a second toolbar cannot pass. Rectangles are in viewport pixels.
"""

from __future__ import annotations

import unittest

from playwright.sync_api import Locator, Page

# A toolbar counts as showing from the first frame it has any opacity: a half-faded one is still on screen.
SHOWING = 0.001

MESSAGE = "[data-message-id], .project-convo__message[id^='message-']"


def overflow(page: Page, selector: str) -> dict:
    """scrollWidth and clientWidth of a scrolling pane: equal when nothing is laid out beyond its edge."""
    return page.locator(selector).first.evaluate("el => ({scroll: el.scrollWidth, client: el.clientWidth})")


def assert_no_sideways_scroll(case: unittest.TestCase, page: Page, selector: str, label: str) -> None:
    measured = overflow(page, selector)
    case.assertLessEqual(measured["scroll"], measured["client"], f"{label}: {selector} scrolls sideways ({measured})")
    case.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"), page.viewport_size["width"], f"{label}: the page scrolls sideways")


def toolbars(page: Page, scope: str = "body") -> list[dict]:
    """Every message toolbar in scope, whether or not it is showing, with the id of the message it belongs to."""
    return page.evaluate("""([scope, message]) => [...document.querySelector(scope).querySelectorAll('.msg-acts')].map((el) => {
      const style = getComputedStyle(el), box = el.getBoundingClientRect(), host = el.closest(message);
      return {id: host ? (host.dataset.messageId || host.id) : null, opacity: parseFloat(style.opacity),
        left: box.left, right: box.right, top: box.top, bottom: box.bottom};
    })""", [scope, MESSAGE])


def showing(page: Page, scope: str = "body") -> list[dict]:
    return [bar for bar in toolbars(page, scope) if bar["opacity"] > SHOWING]


def layout_key(page: Page, scope: str) -> str:
    """What a measurement in the pane depends on: its scroll, its size, whether fonts are still arriving, and where every bubble stands."""
    return page.evaluate("""(scope) => { const feed = document.querySelector(scope);
      return [feed.scrollTop, feed.scrollHeight, feed.clientHeight, feed.clientWidth, document.fonts.status,
        ...[...feed.querySelectorAll('.message-bubble')].map((el) => el.getBoundingClientRect().top)].join(); }""", scope)


def settle(page: Page, scope: str, frames: int = 12) -> str:
    """Waits until the pane's fonts are in and its layout is the same for `frames` frames running; returns its key (layout_key).

    A late font or a late preview re-flows a thread a moment after it opened, more than a second after it on a loaded runner, and the browser
    then moves the pane's scroll to keep what is read (#1726: 6 px, between a toolbar's read and its bubble's). The wait is for the layout,
    not for a number of milliseconds; it gives up after 8 s, and what is measured after that is judged as it is."""
    page.evaluate("""([scope, frames]) => new Promise((done) => { const feed = document.querySelector(scope); const stop = performance.now() + 8000;
      const key = () => [feed.scrollTop, feed.scrollHeight, feed.clientHeight, feed.clientWidth, document.fonts.status,
        ...[...feed.querySelectorAll('.message-bubble')].map((el) => el.getBoundingClientRect().top)].join();
      let last = key(), still = 0;
      const tick = () => { const now = key(); still = now === last && document.fonts.status === 'loaded' ? still + 1 : 0; last = now;
        if (still >= frames || performance.now() > stop) done(true); else requestAnimationFrame(tick); };
      requestAnimationFrame(tick); })""", [scope, frames])
    return layout_key(page, scope)


def pointer_read(page: Page, scope: str, message: Locator, read, attempts: int = 6):
    """Puts the pointer over `message`'s bubble and returns what `read()` measures, once the pane's layout did not change between the pointer
    arriving and the last of those reads. Several evaluates cannot be one instant; a re-flow between two of them (#1726) would show a toolbar
    from one layout and its bubble from the next, so the whole attempt is made again. The last attempt is returned whatever it saw, so a
    layout that never holds still fails the test instead of passing it."""
    for _ in range(attempts):
        message.scroll_into_view_if_needed()
        before = settle(page, scope)
        message.locator(".message-bubble").first.hover()
        page.wait_for_timeout(200)
        measured = read()
        if layout_key(page, scope) == before:
            break
    return measured


def start_counting(page: Page) -> None:
    """Counts, on every frame from now on, how many toolbars are showing at once, to catch a hand-over that overlaps."""
    page.evaluate("""() => {
      const state = window.__toolbarCount = {max: 0, frames: 0, stop: false};
      const tick = () => {
        const n = [...document.querySelectorAll('.msg-acts')].filter((el) => parseFloat(getComputedStyle(el).opacity) > %s).length;
        state.max = Math.max(state.max, n); state.frames++;
        if (!state.stop) requestAnimationFrame(tick);
      };
      tick();
    }""" % SHOWING)


def stop_counting(page: Page) -> dict:
    return page.evaluate("() => { const state = window.__toolbarCount; state.stop = true; return {max: state.max, frames: state.frames}; }")


def rect(locator: Locator) -> dict:
    box = locator.first.evaluate("el => { const r = el.getBoundingClientRect(); return {left: r.left, right: r.right, top: r.top, bottom: r.bottom}; }")
    return box


def intersects(a: dict, b: dict, slack: float = 0.5) -> bool:
    """True when two rectangles share area (touching edges and sub-pixel rounding do not count)."""
    return a["left"] < b["right"] - slack and b["left"] < a["right"] - slack and a["top"] < b["bottom"] - slack and b["top"] < a["bottom"] - slack


def covered_parts(page: Page, scope: str, bar: dict) -> list[str]:
    """What else in the pane the toolbar overlaps: any bubble, author row, time or other toolbar, even its own bubble."""
    parts = page.evaluate("""([scope, bar]) => {
      const hit = (r) => r.left < bar.right - .5 && bar.left < r.right - .5 && r.top < bar.bottom - .5 && bar.top < r.bottom - .5;
      const found = [];
      for (const el of document.querySelector(scope).querySelectorAll('.message-bubble, .dm-msg__body, .dm-msg__meta, .project-convo__message-meta, .message-time, .dm-replies, .convo-replies')) {
        const r = el.getBoundingClientRect();
        if (r.width && r.height && hit(r)) found.push((el.closest('[data-message-id]') || el).id + ' ' + el.className);
      }
      return found;
    }""", [scope, bar])
    return parts


TEXT = ".message-bubble > .message-body, .dm-msg__body, .dm-msg__meta b, .project-convo__message-meta strong, .message-time, .dm-replies, .convo-replies button, .ws-chip, .wiki-card"


def covered_text(page: Page, scope: str, bar: dict) -> list[str]:
    """What text in the pane the toolbar overlaps, measured on the text's own line boxes (not on the bubbles' padding)."""
    return page.evaluate("""([scope, bar, selector]) => {
      const hit = (r) => r.left < bar.right - .5 && bar.left < r.right - .5 && r.top < bar.bottom - .5 && bar.top < r.bottom - .5;
      const found = [];
      for (const el of document.querySelector(scope).querySelectorAll(selector)) {
        const range = document.createRange();
        range.selectNodeContents(el);
        for (const r of range.getClientRects()) if (r.width && r.height && hit(r)) { found.push((el.closest('[data-message-id]') || el).id + ' ' + el.className + ' ' + (el.textContent || '').slice(0, 24)); break; }
      }
      return found;
    }""", [scope, bar, TEXT])
