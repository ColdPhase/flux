"""What the call tests share about the preview before a call (#1706, C-86).

Every way into a call opens the preview first, and its Join (Start call for a call being started) is where the call is joined or started.
`confirm_preview` is that one step: the journeys that are about the call itself take it after the entry they click, and the journeys about the
preview (test_live_preview.py) look at it instead.
"""

from __future__ import annotations

import re

from playwright.sync_api import Locator, Page, expect

# The computer's pane under the header, or the phone's sheet.
PREVIEW = "section.lv-prev, .lv-prev__sheet"
JOIN = re.compile(r"^(Join|Start call)$")


def preview(page: Page) -> Locator:
    return page.locator(PREVIEW)


def join_button(page: Page) -> Locator:
    return preview(page).get_by_role("button", name=JOIN)


def confirm_preview(page: Page, timeout: float = 15000) -> None:
    """Join (or Start call) in the preview the entry opened; the preview is gone once it is pressed."""
    pane = preview(page)
    expect(pane).to_be_visible(timeout=timeout)
    button = join_button(page)
    expect(button).to_be_visible()
    button.click()
    expect(pane).to_have_count(0, timeout=timeout)
