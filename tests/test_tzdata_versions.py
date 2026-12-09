"""Node and PostgreSQL read the same IANA time-zone release in every image Flux ships (#1338).

`docker/Dockerfile`'s stage `tz-icu` gives Node's ICU the files of one release (`ICU_TIMEZONE_FILES_DIR`), and `docker/database/Dockerfile` holds
PostgreSQL's tzdata at the release its base image has. Each states the release as `ARG TZDATA_VERSION`; the two must name the same one, the files
must be the ones of that release, and every image that runs Node (the build and test image, the application image, the agent runtime's) must read
them. The wall clock the two really give is compared in `app/tests/app/time-zone-data.test.ts`, which needs the database.

When a Node release has the time-zone data itself, the build of the `tz-icu` stage fails and the stage is deleted: the checks of the stage then
give way to one that nothing of it is left, and the database's check stays.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP = (ROOT / "docker" / "Dockerfile").read_text(encoding="utf-8")
DATABASE = (ROOT / "docker" / "database" / "Dockerfile").read_text(encoding="utf-8")

HAS_STAGE = re.search(r"^FROM .* AS tz-icu$", APP, re.M) is not None
ARG = re.compile(r"^ARG TZDATA_VERSION=(\d{4}[a-z])$", re.M)
FILES = {"zoneinfo64", "metaZones", "timezoneTypes", "windowsZones"}
ADD = re.compile(
    r"^ADD --chmod=0644 --checksum=sha256:([0-9a-f]{64}) https://raw\.githubusercontent\.com/unicode-org/icu-data/([0-9a-f]{40})"
    r"/tzdata/icunew/\$\{TZDATA_VERSION\}/44/le/(\w+)\.res /usr/local/share/icu-tzdata/(\w+)\.res$",
    re.M,
)


def stage(text: str, name: str) -> str:
    """The lines of one build stage: from its `FROM ... AS name` to the next FROM."""
    found = re.search(rf"^FROM .* AS {re.escape(name)}$(.*?)(?=^FROM |\Z)", text, re.M | re.S)
    assert found, f"no stage {name}"
    return found.group(0)


class TzdataVersionsTest(unittest.TestCase):
    @unittest.skipUnless(HAS_STAGE, "Node has the release itself: the tz-icu stage is gone")
    def test_both_images_name_the_same_release(self) -> None:
        app, database = ARG.findall(APP), ARG.findall(DATABASE)
        self.assertEqual(len(app), 1, "docker/Dockerfile states the release once")
        self.assertEqual(len(database), 1, "docker/database/Dockerfile states the release once")
        self.assertEqual(app, database)

    @unittest.skipUnless(HAS_STAGE, "Node has the release itself: the tz-icu stage is gone")
    def test_nodes_files_are_the_four_of_that_release_each_checked_by_hash(self) -> None:
        adds = ADD.findall(stage(APP, "tz-icu"))
        self.assertEqual({name for _sha, _commit, name, _target in adds}, FILES)
        self.assertEqual(len(adds), len(FILES), "each file once")
        for _sha, _commit, name, target in adds:
            self.assertEqual(name, target, f"{name} keeps its name")
        self.assertEqual(len({commit for _sha, commit, _name, _target in adds}), 1, "all four come from one commit of icu-data")

    @unittest.skipUnless(HAS_STAGE, "Node has the release itself: the tz-icu stage is gone")
    def test_every_node_image_reads_them(self) -> None:
        for name in ("toolchain", "node-slim"):
            block = stage(APP, name)
            self.assertIn("COPY --from=tz-icu /usr/local/share/icu-tzdata /usr/local/share/icu-tzdata", block, name)
            self.assertIn("ICU_TIMEZONE_FILES_DIR=/usr/local/share/icu-tzdata", block, name)

    @unittest.skipUnless(HAS_STAGE, "Node has the release itself: the tz-icu stage is gone")
    def test_the_build_checks_what_node_reads_and_that_nodes_own_data_is_older(self) -> None:
        block = stage(APP, "tz-icu")
        self.assertIn('test "$(node -p process.versions.tz)" = "$TZDATA_VERSION"', block)
        self.assertIn("env -u ICU_TIMEZONE_FILES_DIR node -p process.versions.tz", block)
        self.assertRegex(block, r"(?m)^USER node$")

    @unittest.skipIf(HAS_STAGE, "the tz-icu stage is there: its checks run")
    def test_nothing_of_a_deleted_stage_is_left(self) -> None:
        for left in ("--from=tz-icu", "ENV ICU_TIMEZONE_FILES_DIR", "ARG TZDATA_VERSION"):
            self.assertNotIn(left, APP, "Node has the release itself: delete everything of #1338 in docker/Dockerfile")

    def test_the_database_holds_its_tzdata_and_checks_it(self) -> None:
        self.assertRegex(DATABASE, r"apt-mark hold tzdata ")
        self.assertIn("/usr/share/zoneinfo/tzdata.zi", DATABASE)
        self.assertIn('= "$TZDATA_VERSION"', DATABASE)


if __name__ == "__main__":
    unittest.main()
