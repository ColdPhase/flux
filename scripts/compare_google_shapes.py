#!/usr/bin/env python3
"""TEST ONLY (C-82, #1645): prints only where a real Google sign-in differs from the emulation of Google's plan path.

Both inputs are shape lists (app/tests/app/support/google-shapes.ts): for each exchange its host, method, path, query parameter names,
status, and the key paths and JSON types of what was sent and returned. They hold no values, so neither file nor this output can hold a
token, a code, an address, a prompt or an answer.

    python3 scripts/compare_google_shapes.py <emulated.json> <real.json>

`emulated.json` defaults to app/tests/cli-runtime/google-shapes.emulated.json (the emulation's shapes from its last full check);
`real.json` is what `scripts/check_cli_runtime_antigravity.sh --real-record` saved. Lines: `+` only in the real sign-in, `-` only in the
emulation. Exit 0 with "no differences", else 1.
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path

DEFAULT_EMULATED = Path(__file__).resolve().parent.parent / "app/tests/cli-runtime/google-shapes.emulated.json"


def load(path: Path) -> list[dict]:
    data = json.loads(path.read_text(encoding="utf-8"))
    shapes = data.get("shapes", data) if isinstance(data, dict) else data
    if not isinstance(shapes, list):
        raise SystemExit(f"{path}: no list of shapes")
    return [shape for shape in shapes if isinstance(shape, dict) and shape.get("host")]


def grouped(shapes: list[dict]) -> dict[str, dict]:
    """Per endpoint (method host path): its query names, its statuses, everything sent, and what was returned per status."""
    out: dict[str, dict] = defaultdict(lambda: {"query": set(), "status": set(), "sent": set(), "returned": defaultdict(set)})
    for shape in shapes:
        key = f"{shape.get('method', '?')} {shape['host']}{shape.get('path', '')}"
        entry = out[key]
        entry["query"].update(shape.get("query") or [])
        status = int(shape.get("status") or 0)
        entry["status"].add(status)
        entry["sent"].update(shape.get("sent") or [])
        entry["returned"][status].update(shape.get("returned") or [])
    return out


def differences(emulated: list[dict], real: list[dict]) -> list[str]:
    lines: list[str] = []
    mock, live = grouped(emulated), grouped(real)
    for key in sorted(set(live) - set(mock)):
        lines.append(f"+ endpoint {key} (statuses {sorted(live[key]['status'])}): requested in the real sign-in, not emulated")
    for key in sorted(set(mock) - set(live)):
        lines.append(f"- endpoint {key}: emulated, not requested in the real sign-in")
    for key in sorted(set(mock) & set(live)):
        a, b = mock[key], live[key]
        for name in sorted(b["query"] - a["query"]):
            lines.append(f"+ {key} query {name}")
        for name in sorted(a["query"] - b["query"]):
            lines.append(f"- {key} query {name}")
        for status in sorted(b["status"] - a["status"]):
            lines.append(f"+ {key} status {status} (the emulation never answers it)")
        for path in sorted(b["sent"] - a["sent"]):
            lines.append(f"+ {key} sent {path}")
        for path in sorted(a["sent"] - b["sent"]):
            lines.append(f"- {key} sent {path}")
        for status in sorted(set(a["returned"]) & set(b["returned"])):
            for path in sorted(b["returned"][status] - a["returned"][status]):
                lines.append(f"+ {key} returned {status} {path}")
            for path in sorted(a["returned"][status] - b["returned"][status]):
                lines.append(f"- {key} returned {status} {path}")
    return lines


def main(argv: list[str]) -> int:
    if len(argv) == 1:
        emulated, real = DEFAULT_EMULATED, Path(argv[0])
    elif len(argv) == 2:
        emulated, real = Path(argv[0]), Path(argv[1])
    else:
        print(__doc__.strip().splitlines()[0], file=sys.stderr)
        print("usage: compare_google_shapes.py [<emulated.json>] <real.json>", file=sys.stderr)
        return 2
    lines = differences(load(emulated), load(real))
    print("\n".join(lines) if lines else "no differences")
    return 1 if lines else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
