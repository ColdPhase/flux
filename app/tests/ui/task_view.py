"""The Tasks toolbar's View (C-93, #1696): Board | List live in the View layer, which tests open here."""
from __future__ import annotations

import re

from playwright.sync_api import Locator, Page


def open_view(page: Page) -> Locator:
    """Opens the View layer (when it is not open) and returns its "Show tasks as" radio group."""
    button = page.get_by_role("button", name=re.compile(r"^View, "))
    if button.get_attribute("aria-expanded") != "true":
        button.click()
    group = page.get_by_role("radiogroup", name="Show tasks as")
    group.wait_for()
    return group


def choose_view(page: Page, name: str, *, tap: bool = False) -> None:
    """Chooses Board or List in the View layer, which then closes."""
    radio = open_view(page).get_by_role("radio", name=name, exact=True)
    radio.tap() if tap else radio.click()
    # The sheet on the phone leaves with a short slide: what is tapped next is under it until it has gone.
    page.get_by_role("radiogroup", name="Show tasks as").wait_for(state="detached")


def expect_view(page: Page, name: str) -> None:
    """The View layer says `name` is the chosen view; the layer is closed again."""
    from playwright.sync_api import expect
    expect(open_view(page).get_by_role("radio", name=name, exact=True)).to_be_checked()
    page.keyboard.press("Escape")
    expect(page.get_by_role("radiogroup", name="Show tasks as")).to_have_count(0)
