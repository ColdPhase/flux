"""`./flux ocr-language add <language> <file>` hands the file to the API container's check (C-84 (3), #1586).

Runs the real `flux` launcher with a stub `docker`: nothing is built or started. The pack's size and sha256 are checked in the container
(app/apps/server/src/languages/cli.ts, tested in app/tests/app/company-languages.test.ts); here, the launcher refuses a wrong call before Docker,
says when Flux is not running, and otherwise passes the language and the file's bytes on standard input, unchanged.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INFO_OK = '{"OSType":"linux","OperatingSystem":"Ubuntu 24.04","MemoryLimit":true,"CpuCfsQuota":true,"PidsLimit":true}'

DOCKER_STUB = r"""#!/bin/sh
[ "${1:-}" != --log-level ] || shift 2
printf '%s\n' "$*" >> "$FLUX_TEST_LOG"
case "$1" in
  info) [ "${2:-}" != --format ] || printf '%s\n' "$FLUX_TEST_INFO" ;;
  compose)
    case "$*" in
      *'ps --status running --services'*) [ -z "${FLUX_TEST_RUNNING:-}" ] || printf 'api\nworker\n' ;;
      *'exec -T api node apps/server/dist/languages/cli.js add'*) cat > "$FLUX_TEST_STDIN"; printf 'Vietnamese (vie) checked and added.\n' ;;
    esac ;;
esac
exit 0
"""


class OcrLanguageCommandTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="flux-ocr-language-")
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.checkout = self.base / "checkout"
        (self.checkout / "docker").mkdir(parents=True)
        shutil.copy2(ROOT / "flux", self.checkout / "flux")
        shutil.copy2(ROOT / "docker/.env.example", self.checkout / "docker/.env.example")
        env_file = self.checkout / "docker/.env"
        env_file.write_text("FLUX_PROJECT=flux-ocr-language-test\nFLUX_PORT=8081\n")
        env_file.chmod(0o600)
        bin_dir = self.base / "bin"
        bin_dir.mkdir()
        (bin_dir / "docker").write_text(DOCKER_STUB)
        (bin_dir / "docker").chmod(0o700)
        self.bin_dir = bin_dir
        self.log = self.base / "docker-calls"
        self.stdin = self.base / "stdin"
        self.pack = self.base / "vie.traineddata"
        self.pack.write_bytes(bytes(range(256)) * 4)

    def run_flux(self, *args: str, running: bool = True) -> subprocess.CompletedProcess[str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("FLUX_")}
        env.update(PATH=f"{self.bin_dir}:{os.environ['PATH']}", FLUX_TEST_LOG=str(self.log), FLUX_TEST_INFO=INFO_OK, FLUX_TEST_STDIN=str(self.stdin))
        if running:
            env["FLUX_TEST_RUNNING"] = "1"
        return subprocess.run([str(self.checkout / "flux"), "ocr-language", *args], cwd=self.base, env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=60)

    def calls(self) -> list[str]:
        return self.log.read_text().splitlines() if self.log.exists() else []

    def test_the_file_goes_to_the_api_containers_check_unchanged(self) -> None:
        done = self.run_flux("add", "vi", str(self.pack))
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn("Vietnamese (vie) checked and added.", done.stdout)
        self.assertTrue(any(call.endswith("exec -T api node apps/server/dist/languages/cli.js add vi") for call in self.calls()), self.calls())
        self.assertEqual(self.stdin.read_bytes(), self.pack.read_bytes())

    def test_a_wrong_call_is_refused_before_docker(self) -> None:
        for args in ((), ("add",), ("add", "vi"), ("remove", "vi", str(self.pack)), ("add", "--all", str(self.pack))):
            done = self.run_flux(*args)
            self.assertNotEqual(done.returncode, 0, args)
            self.assertIn("usage: ./flux ocr-language add <language> <file>", done.stderr, args)
        done = self.run_flux("add", "vi", str(self.base / "missing.traineddata"))
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("No readable file", done.stderr)
        self.assertEqual(self.calls(), [], "nothing reached Docker")

    def test_it_says_when_flux_is_not_running(self) -> None:
        done = self.run_flux("add", "vi", str(self.pack), running=False)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("Flux is not running. Start it with ./flux up, then run ./flux ocr-language again.", done.stderr)
        self.assertFalse(self.stdin.exists())


if __name__ == "__main__":
    unittest.main()
