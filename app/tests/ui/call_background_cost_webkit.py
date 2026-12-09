"""WebKit at an iPhone's viewport for the cost of a camera background (#1708).

The same harness as ``call_background_cost`` (read its docstring), in its own module so that a run names the engine it measures:
``scripts/ci_test.sh <ref> live chromium call_background_cost_webkit``. WebKit has no CPU throttling and no process times, so one
row is measured: the engine's mock camera as it is, None, Blur and a picture, with the frames the sender really encodes.
"""
from __future__ import annotations

import unittest

import call_background_cost as cost


class BackgroundCostWebKit(cost.BackgroundCost):
    test_cost_chromium = None  # the Chromium test is the other module's

    def test_cost_webkit_iphone(self) -> None:
        self.measure("webkit")


if __name__ == "__main__":
    unittest.main()
