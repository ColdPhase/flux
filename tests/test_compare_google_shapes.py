"""scripts/compare_google_shapes.py (C-82, #1645): prints only the differences between the emulation's and a real sign-in's shapes."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts/compare_google_shapes.py"


def shape(path: str, status: int = 200, sent=(), returned=(), query=(), host: str = "daily-cloudcode-pa.googleapis.com") -> dict:
    return {"host": host, "method": "POST", "path": path, "query": list(query), "status": status, "sent": list(sent), "returned": list(returned)}


class CompareGoogleShapes(unittest.TestCase):
    def run_compare(self, emulated: list[dict], real: list[dict]) -> subprocess.CompletedProcess:
        with tempfile.TemporaryDirectory() as folder:
            a, b = Path(folder, "emulated.json"), Path(folder, "real.json")
            a.write_text(json.dumps({"shapes": emulated}))
            b.write_text(json.dumps({"shapes": real}))
            return subprocess.run([sys.executable, str(SCRIPT), str(a), str(b)], capture_output=True, text=True, check=False)

    def test_the_same_shapes_print_no_differences(self) -> None:
        shapes = [shape("/v1internal:loadCodeAssist", sent=[".:object", ".metadata:object"], returned=[".:object", ".currentTier:object"])]
        result = self.run_compare(shapes, shapes)
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "no differences"))

    def test_only_the_differences_are_printed(self) -> None:
        emulated = [
            shape("/v1internal:loadCodeAssist", sent=[".metadata:object"], returned=[".currentTier:object", ".allowedTiers:array"]),
            shape("/v1internal:writeTrajectoryAcls"),
            shape("/v1internal:streamGenerateContent", status=429, returned=[".error:object"], query=["alt"]),
        ]
        real = [
            shape("/v1internal:loadCodeAssist", sent=[".metadata:object", ".mode:string"], returned=[".currentTier:object"]),
            shape("/v1internal:streamGenerateContent", status=200, returned=["event.response:object"], query=["alt"]),
            shape("/v1internal:recordCodeAssistMetrics"),
        ]
        result = self.run_compare(emulated, real)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout.strip().splitlines(), [
            "+ endpoint POST daily-cloudcode-pa.googleapis.com/v1internal:recordCodeAssistMetrics (statuses [200]): requested in the real sign-in, not emulated",
            "- endpoint POST daily-cloudcode-pa.googleapis.com/v1internal:writeTrajectoryAcls: emulated, not requested in the real sign-in",
            "+ POST daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist sent .mode:string",
            "- POST daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist returned 200 .allowedTiers:array",
            "+ POST daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent status 200 (the emulation never answers it)",
        ])

    def test_the_checked_in_emulated_shapes_hold_no_values(self) -> None:
        data = json.loads((ROOT / "app/tests/cli-runtime/google-shapes.emulated.json").read_text(encoding="utf-8"))
        text = json.dumps(data)
        for marker in ("ya29.", "1//", "4/0A", "@example", "GOCSPX", "eyJ"):
            self.assertNotIn(marker, text)
        for item in data["shapes"]:
            for path in item["sent"] + item["returned"]:
                self.assertRegex(path, r"^(?:event|form|body)?[^\s]*:(?:object|array|string|number|boolean|null|unparsed|[a-z/+-]+)$|^form\.[\w.-]+$")


if __name__ == "__main__":
    unittest.main()
