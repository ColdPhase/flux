"""`scripts/check_contrast.py` on the final design's tokens (#338): `--failures-only` (#201) prints only
failing pairs and a summary with the same exit code, an accent colour fails, dark text below the
APCA bounds (#432) fails even when its WCAG 2 ratio passes, and a task label's name on its pill (C-89, #1694) is checked on
every colour, surface and theme.

Runs the script on the real tokens and on a copy with one deliberately weakened token.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/check_contrast.py"
TOKENS = ROOT / "app/apps/web/src/ui/tokens.css"


def run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, timeout=30)


class FailuresOnlyTest(unittest.TestCase):
    def test_passing_tokens_print_only_the_summary(self) -> None:
        result = run("--failures-only")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        lines = result.stdout.strip().splitlines()
        self.assertEqual(len(lines), 1, result.stdout)
        self.assertRegex(lines[0], r"^\d+ pairs checked, 0 failed$")

    def test_a_weak_token_prints_that_pair_and_exits_1(self) -> None:
        css = TOKENS.read_text()
        original = "--t3: #636363;"
        self.assertIn(original, css, "fixture expects the light muted text token")
        with tempfile.TemporaryDirectory() as tmp:
            broken = Path(tmp) / "tokens.css"
            broken.write_text(css.replace(original, "--t3: #c8ccd4;", 1))
            result = run("--failures-only", "--tokens", str(broken))
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        lines = result.stdout.strip().splitlines()
        self.assertTrue(lines[:-1], "the failing pairs are printed")
        self.assertTrue(all(line.startswith("FAIL") for line in lines[:-1]), result.stdout)
        self.assertTrue(any("--t3 on --bg" in line for line in lines[:-1]), result.stdout)
        self.assertRegex(lines[-1], r"^\d+ pairs checked, [1-9]\d* failed$")

    def test_an_accent_token_fails(self) -> None:
        css = TOKENS.read_text()
        with tempfile.TemporaryDirectory() as tmp:
            broken = Path(tmp) / "tokens.css"
            broken.write_text(css.replace("--t1: #18181b;", "--t1: #18181b;\n  --accent: #28664f;", 1))
            result = run("--failures-only", "--tokens", str(broken))
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("accent", result.stdout)

    def test_the_previous_dark_muted_text_fails_apca_only(self) -> None:
        css = TOKENS.read_text()
        current = "--t3: #a1a1a1;"
        self.assertEqual(css.count(current), 2, "fixture expects the dark muted text token in both dark blocks")
        with tempfile.TemporaryDirectory() as tmp:
            broken = Path(tmp) / "tokens.css"
            broken.write_text(css.replace(current, "--t3: #8c8c8c;"))
            result = run("--failures-only", "--tokens", str(broken))
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        failing = result.stdout.strip().splitlines()[:-1]
        self.assertTrue(failing, result.stdout)
        self.assertTrue(all(line.startswith("FAIL dark") and "--t3 on" in line for line in failing), result.stdout)
        self.assertTrue(any("APCA" in line for line in failing), result.stdout)

    def test_apca_matches_the_reference_extremes(self) -> None:
        spec = importlib.util.spec_from_file_location("check_contrast", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.assertAlmostEqual(module.apca("#000000", "#ffffff"), 106.04, places=1)
        self.assertAlmostEqual(module.apca("#ffffff", "#000000"), -107.88, places=1)
        self.assertEqual(module.apca("#777777", "#777777"), 0.0)

    def test_every_label_colour_is_checked_on_every_surface_in_both_themes(self) -> None:
        pills = [line for line in run().stdout.splitlines() if "label pill" in line]
        self.assertEqual(len(pills), 2 * 7 * 4, "two themes, seven colours (grey is --t3), four surfaces")
        self.assertTrue(all(line.startswith("ok") for line in pills), "\n".join(pills))
        for colour in ("--agent-teal", "--agent-indigo", "--agent-ochre", "--agent-clay", "--agent-sage", "--agent-plum", "--t3"):
            self.assertTrue(any(f"on a {colour} label pill over --hov" in line for line in pills), colour)

    def test_a_label_pill_tinted_too_strongly_fails(self) -> None:
        spec = importlib.util.spec_from_file_location("check_contrast", SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.assertEqual(module.blend("#000000", "#ffffff", 0.1), "#e6e6e6")
        self.assertEqual(module.blend("#ffffff", "#000000", 0.1), "#1a1a1a")
        module.LABEL_TINT = 0.6
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = module.main(["--failures-only"])
        self.assertEqual(code, 1, out.getvalue())
        failing = out.getvalue().strip().splitlines()[:-1]
        self.assertTrue(failing and all("label pill" in line for line in failing), out.getvalue())

    def test_default_output_is_unchanged(self) -> None:
        result = run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(result.stdout.startswith("ok   light"), result.stdout[:80])
        self.assertNotIn("pairs checked", result.stdout)


if __name__ == "__main__":
    unittest.main()
