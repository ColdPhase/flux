#!/usr/bin/env python3
"""Checks WCAG 2.2 and APCA contrast of the web app's colour tokens in both themes (final design, F-026).

Reads app/apps/web/src/ui/tokens.css (the light :root block and the dark block) and fails when a
text pair is below 4.5:1 or an icon, glyph or indicator pair is below 3:1. Gradients are checked
at both stops. Text tokens also have an APCA lower bound on --bg, --el and --sub (#432, founder
direction 2026-10-10): APCA predicts small light-on-dark text far better than the WCAG 2 ratio. `--failures-only` prints only failing pairs and a one-line summary; the exit code
is the same. A task label's pill (C-89, #1694) is checked too: --t2 on the label's colour at 10% over each surface.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

TOKENS = Path(__file__).resolve().parent.parent / "app/apps/web/src/ui/tokens.css"

# (foreground, background, minimum ratio, purpose). A name ending in @0 or @1 is the first or last
# stop of a gradient token. --t3 is muted text and also holds 4.5:1 on the quiet fills (--side, --sub,
# --hov), so meta text in the sidebar, in chips and on hovered rows passes (#433).
PAIRS = [
    ("--t1", "--own", 4.5, "own message text"),
    ("--t1", "--bg", 4.5, "body text on the screen"),
    ("--t1", "--el", 4.5, "text in cards, bubbles and fields"),
    ("--t1", "--side", 4.5, "sidebar item text"),
    ("--t1", "--sub", 4.5, "text on quiet fills and chips"),
    ("--t1", "--hov", 4.5, "text on hover"),
    ("--t2", "--bg", 4.5, "secondary text"),
    ("--t2", "--el", 4.5, "secondary text in cards"),
    ("--t2", "--side", 4.5, "sidebar labels and section headings"),
    ("--t2", "--sub", 4.5, "segmented control and chip labels"),
    ("--t2", "--hov", 4.5, "secondary text on hover"),
    ("--t3", "--bg", 4.5, "meta text on the screen"),
    ("--t3", "--el", 4.5, "meta text in cards and bubbles"),
    ("--t3", "--side", 4.5, "meta text in the sidebar"),
    ("--t3", "--sub", 4.5, "meta text in chips and segmented tracks"),
    ("--t3", "--hov", 4.5, "meta text on hovered rows"),
    ("--oninv", "--inv", 4.5, "inverted text: chosen chips"),
    ("--oninv", "--grad-inv@0", 4.5, "text on the inverted gradient, top"),
    ("--oninv", "--grad-inv@1", 4.5, "text on the inverted gradient, bottom"),
    # A toast is a raised --el card (founder direction, Hubert 2026-11-17, #1424): its words and actions in --t1, × in --t2, the key cap
    # Z in --t2 on --sub; the pairs --t1/--el, --t2/--el, --t2/--sub and --t1/--hov above cover them.
    # Direction C (#763, 2026-10-31): buttons are flat; the primary's hover, a composer's soft Send and option outlines.
    ("--oninv", "--inv-hov", 4.5, "primary button label on hover"),
    ("--oninv", "--inv-act", 4.5, "primary button label while pressed"),
    ("--t1", "--act", 4.5, "text on a pressed control"),
    ("--t2", "--act", 4.5, "secondary text on a pressed control"),
    ("--t1", "--own", 4.5, "soft Send and its icon"),
    ("--inv", "--bg", 3.0, "primary button and inverted pill on the screen"),
    ("--t1", "--bg", 3.0, "filled state glyphs"),
    ("--t1", "--el", 3.0, "glyphs in cards"),
    # The keyboard focus ring (founder direction, Hubert 2026-11-17, #1424): 3:1 on every surface it can surround (WCAG 2.4.11, 1.4.11),
    # and inside an inverted fill (--ring-inv).
    ("--ring", "--bg", 3.0, "focus ring on the screen"),
    ("--ring", "--el", 3.0, "focus ring in cards, toasts and menus"),
    ("--ring", "--side", 3.0, "focus ring in the sidebar"),
    ("--ring", "--sub", 3.0, "focus ring on quiet fills"),
    ("--ring", "--hov", 3.0, "focus ring on a hovered row"),
    ("--ring", "--pick", 3.0, "focus ring on a chosen row"),
    ("--ring-inv", "--inv", 3.0, "focus ring inside an inverted fill"),
    ("--t3", "--bg", 3.0, "open and not-pursued glyphs"),
    ("--t3", "--el", 3.0, "open and not-pursued glyphs in cards"),
    ("--t2", "--sub", 3.0, "icons on quiet fills"),
    # The fill of a chosen message row (#594): readable text on it, a visible check box, and a chosen own bubble
    # (and the screen around the row) apart from it.
    ("--t1", "--pick", 4.5, "text on the fill of a chosen message row"),
    ("--t2", "--pick", 4.5, "time and receipts in a chosen message row"),
    ("--t3", "--pick", 3.0, "the check box of a chosen message row"),
    ("--own", "--pick", 1.08, "a chosen own bubble stays apart from the row's fill"),
    ("--bg", "--pick", 1.15, "the fill of a chosen row stands out from the screen"),
    # Segmented controls and switches (#1238): the selected option is clearly lighter or raised against its track, its label and the
    # unselected labels read on their fills, and an off switch's knob is 3:1 on its track (its edge and knob are --t3, 3:1 on the card and the screen above).
    ("--seg-on", "--seg", 1.5, "the selected segmented option stands out from its track"),
    ("--t1", "--seg-on", 4.5, "the selected segmented option's label"),
    ("--seg-off", "--seg", 4.5, "unselected segmented labels on their track"),
    ("--t1", "--seg", 4.5, "a hovered unselected segmented label"),
    ("--t3", "--sub", 3.0, "an off switch's knob on its track"),
    ("--oninv", "--inv", 4.5, "human collaboration name label"),
    ("--t1", "--el", 3.0, "human collaboration cursor and caret"),
]

# APCA lower bounds (absolute Lc) for text tokens on the surfaces where text sits, in both themes.
APCA_MINIMUM = {"--t1": 90, "--t2": 60, "--t3": 45}
APCA_SURFACES = ("--bg", "--el", "--sub")

# A label pill (C-89, #1694) is a 6 px dot and the name in --t2 on the label's colour at about 10% (`color-mix(in srgb, var(--lc) 10%, transparent)`)
# over the surface it sits on. Each colour of a label (grey is --t3), in both themes, over every surface a pill is drawn on. Like every text token,
# the name holds the APCA bound on --bg, --el and --sub; on a hovered row (--hov) the WCAG 2 ratio alone is required, as for --t2 there above.
LABEL_COLOURS = ("--agent-teal", "--agent-indigo", "--agent-ochre", "--agent-clay", "--agent-sage", "--agent-plum", "--t3")
LABEL_SURFACES = ("--bg", "--el", "--sub", "--hov")
LABEL_TINT = 0.10
LABEL_WCAG_MINIMUM = 4.5
LABEL_APCA_MINIMUM = 60

HEX = r"#[0-9a-fA-F]{6}"


def parse(block: str) -> dict[str, str]:
    tokens = dict(re.findall(rf"(--[a-z0-9-]+):\s*({HEX}|var\(--[a-z0-9-]+\))", block))
    for name, first, last in re.findall(rf"(--[a-z0-9-]+):\s*linear-gradient\(\s*({HEX})\s*,\s*({HEX})\s*\)", block):
        tokens[f"{name}@0"], tokens[f"{name}@1"] = first, last
    return tokens


def resolve(tokens: dict[str, str], name: str, seen: tuple[str, ...] = ()) -> str:
    if name in seen:
        raise ValueError(f"cyclic token: {name}")
    value = tokens[name]
    return resolve(tokens, value[4:-1], (*seen, name)) if value.startswith("var(") else value


def luminance(hex_colour: str) -> float:
    channels = [int(hex_colour[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    linear = [c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]


def ratio(a: str, b: str) -> float:
    la, lb = sorted((luminance(a), luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def apca(text: str, background: str) -> float:
    """APCA-W3 0.0.98G-4g lightness contrast Lc; positive for dark on light, negative for light on dark."""

    def screen_luminance(hex_colour: str) -> float:
        r, g, b = (int(hex_colour[i:i + 2], 16) / 255 for i in (1, 3, 5))
        y = 0.2126729 * r ** 2.4 + 0.7151522 * g ** 2.4 + 0.0721750 * b ** 2.4
        return y + (0.022 - y) ** 1.414 if y < 0.022 else y

    yt, yb = screen_luminance(text), screen_luminance(background)
    if abs(yb - yt) < 0.0005:
        return 0.0
    if yb > yt:
        s = (yb ** 0.56 - yt ** 0.57) * 1.14
        return 0.0 if s < 0.1 else (s - 0.027) * 100
    s = (yb ** 0.65 - yt ** 0.62) * 1.14
    return 0.0 if s > -0.1 else (s + 0.027) * 100


def blend(colour: str, surface: str, alpha: float) -> str:
    """`colour` at `alpha` over `surface`, as the browser draws `color-mix(in srgb, colour alpha%, transparent)` there."""
    mixed = [round(int(colour[i:i + 2], 16) * alpha + int(surface[i:i + 2], 16) * (1 - alpha)) for i in (1, 3, 5)]
    return "#" + "".join(f"{channel:02x}" for channel in mixed)


def block_after(css: str, opener: str) -> str:
    start = css.index(opener)
    return css[start:css.index("}", start)]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check WCAG contrast of the web app's colour tokens.")
    parser.add_argument("--failures-only", action="store_true", help="print only failing pairs and a summary")
    parser.add_argument("--tokens", type=Path, default=TOKENS, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    quiet = args.failures_only
    css = args.tokens.read_text()
    light = parse(block_after(css, ":root {"))
    dark_block = block_after(css, ':root[data-theme="dark"] {')
    dark = {**light, **parse(dark_block)}
    failures = 0
    checked = 0
    for theme, tokens in (("light", light), ("dark", dark)):
        for fg, bg, minimum, purpose in PAIRS:
            value = ratio(resolve(tokens, fg), resolve(tokens, bg))
            ok = value >= minimum
            failures += not ok
            checked += 1
            if not (quiet and ok):
                print(f"{'ok  ' if ok else 'FAIL'} {theme:5} {value:5.2f}:1 (min {minimum}) {fg} on {bg}: {purpose}")
        for fg, minimum in APCA_MINIMUM.items():
            for bg in APCA_SURFACES:
                value = abs(apca(resolve(tokens, fg), resolve(tokens, bg)))
                ok = value >= minimum
                failures += not ok
                checked += 1
                if not (quiet and ok):
                    print(f"{'ok  ' if ok else 'FAIL'} {theme:5} APCA Lc {value:5.1f} (min {minimum}) {fg} on {bg}: text readability")
        for colour in LABEL_COLOURS:
            for surface in LABEL_SURFACES:
                pill = blend(resolve(tokens, colour), resolve(tokens, surface), LABEL_TINT)
                text = resolve(tokens, "--t2")
                value = ratio(text, pill)
                lightness = abs(apca(text, pill))
                ok = value >= LABEL_WCAG_MINIMUM and (surface not in APCA_SURFACES or lightness >= LABEL_APCA_MINIMUM)
                failures += not ok
                checked += 1
                if not (quiet and ok):
                    print(f"{'ok  ' if ok else 'FAIL'} {theme:5} {value:5.2f}:1 (min {LABEL_WCAG_MINIMUM}) APCA Lc {lightness:5.1f} (min {LABEL_APCA_MINIMUM if surface in APCA_SURFACES else 'n/a'}) "
                          f"--t2 on a {colour} label pill over {surface}")
    # The dark tokens are duplicated for prefers-color-scheme; they must match the toggle block.
    media = block_after(css, ':root:not([data-theme="light"]) {')
    normalise = lambda block: re.sub(r"\s+", "", re.sub(r"color-scheme:\s*dark;", "", block.split("{", 1)[1]))
    if normalise(media) != normalise(dark_block):
        print("FAIL dark tokens differ between the media query and [data-theme=dark]")
        failures += 1
    if re.search(r"--accent|data-accent", css):
        print("FAIL tokens.css defines an accent colour; the final design has none")
        failures += 1
    if quiet:
        print(f"{checked} pairs checked, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
