"""The pictures of the call preview and the Camera choice (#1706, #1708): light and dark, at a computer's and a phone's window.

The same walk as `ui_audit_call` (the preview of a call, with the camera on and a background chosen, the strip, the Camera choice, Audio
settings), at 1440 and 390 only and as pictures only, so that a run's screenshots all fit in the CI artifact (60 files of at most 500 kB).
Run it on GitHub Actions with ``scripts/ci_test.sh <ref> live chromium call_preview_shots``; the artifact has the pictures.
"""
from __future__ import annotations

import unittest

import ui_audit_call as audit


class CallPreviewShots(audit.CallScreens):
    windows = {name: size for name, size in audit.WINDOWS.items() if name in ("1440", "390")}
    details = False


if __name__ == "__main__":
    unittest.main()
