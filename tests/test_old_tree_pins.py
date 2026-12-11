"""old_tree_pins.py (the upgrade matrix's source-checkout leg): which apk and apt pins of an old tree it finds, on which image each stage is
built, that a rewrite touches only the exact pins it names, and that an apt pin moves only to a newer build of the same upstream version.
Docker is not needed: the index queries are replaced by what the image would serve."""

from __future__ import annotations

import contextlib
import io
import re
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "release"))
import old_tree_pins  # noqa: E402
from old_tree_pins import BUILT_BY_UP, Pin, Server, candidate_bases, compare_versions, dockerfiles, newest_build, pins, rewrite, rewrite_apt  # noqa: E402

NODE = "node@sha256:" + "a" * 64
PG = "postgres:18@sha256:" + "b" * 64
PG_OLD = "postgres:18.6-trixie@sha256:" + "e" * 64  # v0.2.1's base
PG_NEW = "postgres:18.7-trixie@sha256:" + "f" * 64  # the candidate's
NEEDS_18_7 = {"postgresql-18": ("18.6-1.pgdg13+2", "18.7-1.pgdg13+5")}  # what `apt-get install -s` would upgrade in the 18.6 base
OLD, NEW = "0.8.7-1.pgdg13+1", "0.8.7-2.pgdg13+1"
DOCKERFILE = f"""# syntax=docker/dockerfile:1.7
ARG TARGETARCH
FROM {NODE} AS files
RUN apk add --no-cache gcc musl-dev
FROM scratch AS slim
COPY --from=files / /
FROM slim AS base
# a comment
RUN apk add --no-cache bash=5.3.9-r1 python3=3.14.10-r1 \\
    # a comment inside the instruction
    jq=1.8.2-r0 \\
  && apk add --no-cache --virtual .flux-pip py3-pip=26.1.2-r0 \\
  && printf 'python-docx==1.2.0 --hash=sha256:00\\n' > /tmp/x.txt \\
  && echo FOO=1.0-r1
FROM {PG} AS db
ARG PGVECTOR_VERSION={OLD}
RUN apt-get update; apt-get install -y --no-install-recommends "postgresql-18-pgvector=${{PGVECTOR_VERSION}}" /tmp/x.deb; \\
  apt-get -y install curl="8.14.1-2+deb13u2" gnupg && echo FOO=1.0-1
FROM base AS runtime
RUN apk add --no-cache gnupg=2.4.9-r0
"""


class PinsTest(unittest.TestCase):
    def test_every_exact_apk_pin_is_found_with_the_image_its_stage_is_built_on(self) -> None:
        found = [pin for pin in pins(DOCKERFILE, "amd64") if pin.manager == "apk"]
        self.assertEqual(found, [
            Pin(NODE, "bash", "5.3.9-r1"), Pin(NODE, "python3", "3.14.10-r1"), Pin(NODE, "jq", "1.8.2-r0"),
            Pin(NODE, "py3-pip", "26.1.2-r0"), Pin(NODE, "gnupg", "2.4.9-r0")])

    def test_every_exact_apt_pin_is_found_through_its_arg_or_in_place(self) -> None:
        found = [pin for pin in pins(DOCKERFILE, "amd64") if pin.manager == "apt"]
        self.assertEqual(found, [Pin(PG, "postgresql-18-pgvector", OLD, "apt", "PGVECTOR_VERSION"),
                                 Pin(PG, "curl", "8.14.1-2+deb13u2", "apt")])

    def test_pins_outside_apk_add_are_not_pins(self) -> None:
        names = {pin.name for pin in pins(DOCKERFILE, "amd64")}
        self.assertNotIn("python-docx", names)
        self.assertNotIn("FOO", names)
        self.assertNotIn("/tmp/x.deb", names)
        self.assertNotIn("gnupg", {pin.name for pin in pins(DOCKERFILE, "amd64") if pin.manager == "apt"})

    def test_a_stage_named_by_an_arg_resolves_through_it(self) -> None:
        text = f"FROM {NODE} AS codex-amd64\nFROM codex-${{TARGETARCH}} AS codex\nRUN apk add ripgrep=15.1.0-r0\n"
        self.assertEqual(pins(text, "amd64"), [Pin(NODE, "ripgrep", "15.1.0-r0")])

    def test_the_rewrite_changes_only_the_named_pins(self) -> None:
        text = "RUN apk add py3-pip=26.1.2-r0 py3-pip-extra=26.1.2-r0 jq=1.8.2-r0 \\\n  && echo py3-pip=26.1.2-r0x\n"
        self.assertEqual(rewrite(text, {("py3-pip", "26.1.2-r0"): "26.1.2-r1"}),
                         "RUN apk add py3-pip=26.1.2-r1 py3-pip-extra=26.1.2-r0 jq=1.8.2-r0 \\\n  && echo py3-pip=26.1.2-r0x\n")

    def test_the_rewrite_leaves_the_same_words_outside_an_apk_add_alone(self) -> None:
        """#1638: `name=old` in an echo, an ARG, a second command or another instruction is not a pin of an apk add, whatever its words."""
        text = (
            "ARG PIP=py3-pip=26.1.2-r0\n"
            "RUN echo py3-pip=26.1.2-r0 && apk add --no-cache py3-pip=26.1.2-r0 jq=1.8.2-r0 \\\n"
            "    # py3-pip=26.1.2-r0 in a comment\n"
            "  && printf 'py3-pip=26.1.2-r0\\n' > /tmp/x \\\n"
            "  && apk add py3-pip=26.1.2-r0; echo py3-pip=26.1.2-r0\n"
            "ENV PIP=py3-pip=26.1.2-r0\n"
            "# RUN apk add py3-pip=26.1.2-r0\n"
        )
        rewritten = rewrite(text, {("py3-pip", "26.1.2-r0"): "26.1.2-r1"})
        self.assertEqual(rewritten, text.replace("apk add --no-cache py3-pip=26.1.2-r0", "apk add --no-cache py3-pip=26.1.2-r1")
                         .replace("&& apk add py3-pip=26.1.2-r0;", "&& apk add py3-pip=26.1.2-r1;"))
        self.assertEqual(rewritten.count("py3-pip=26.1.2-r1"), 2, "exactly the two pins of an apk add")
        self.assertEqual(rewritten.count("py3-pip=26.1.2-r0"), 7, "every other mention is untouched")

    def test_an_apt_pin_moves_in_its_arg_line_or_in_place_and_nothing_else_changes(self) -> None:
        moved = rewrite_apt(DOCKERFILE, {("postgresql-18-pgvector", OLD, "PGVECTOR_VERSION"): NEW, ("curl", "8.14.1-2+deb13u2", None): "8.14.1-2+deb13u3"})
        self.assertEqual(moved, DOCKERFILE.replace(f"ARG PGVECTOR_VERSION={OLD}", f"ARG PGVECTOR_VERSION={NEW}")
                         .replace('curl="8.14.1-2+deb13u2"', 'curl="8.14.1-2+deb13u3"'))
        outside = f"ARG V={OLD}\nRUN echo curl=8.14.1-2 && apt-get install curl=8.14.1-2 ; echo curl=8.14.1-2\n"
        self.assertEqual(rewrite_apt(outside, {("curl", "8.14.1-2", None): "8.14.1-3"}), outside.replace("install curl=8.14.1-2", "install curl=8.14.1-3"))

    def test_debian_versions_compare_as_dpkg_does(self) -> None:
        order = ["0.8.7~rc1-1", OLD, "0.8.7-1.pgdg13+2", NEW, "0.8.7-10.pgdg13+1", "0.8.10-1.pgdg13+1", "1.0.0-1.pgdg13+1", "1:0.1-1"]
        for lower, higher in zip(order, order[1:]):
            self.assertLess(compare_versions(lower, higher), 0, f"{lower} < {higher}")
            self.assertGreater(compare_versions(higher, lower), 0)
        self.assertEqual(compare_versions(OLD, OLD), 0)

    def test_an_apt_pin_moves_to_the_newest_build_of_the_same_upstream_version(self) -> None:
        pin = Pin(PG, "postgresql-18-pgvector", OLD, "apt", "PGVECTOR_VERSION")
        served = {NEW, "0.8.7-10.pgdg13+1", "0.8.6-1.pgdg13+1", "1.0.0-1.pgdg13+1"}
        self.assertEqual(newest_build(pin, served, None), "0.8.7-10.pgdg13+1")

    def test_an_apt_pin_is_not_moved_to_another_upstream_version(self) -> None:
        pin = Pin(PG, "postgresql-18-pgvector", OLD, "apt", "PGVECTOR_VERSION")
        self.assertIsNone(newest_build(pin, {"0.8.8-1.pgdg13+1", "1.0.0-1.pgdg13+1"}, None))

    def run_main(self, served: dict[str, tuple[set[str], str | None]], base: str = PG, servers: dict[str, Server] | None = None,
                 candidate: str = f"FROM {PG}\n") -> tuple[int, str, str, str]:
        """main() on a tree holding a database Dockerfile with an apt pin on `base`, its apt index replaced by `served`, each image's server
        check by `servers` (default: nothing is upgraded) and the candidate tree's database Dockerfile by `candidate`: exit code, stdout,
        stderr, the file."""
        def check(image: str, major: str, requests: list[list[str]]) -> Server:
            server = (servers or {}).get(image, Server("18.7-1", "18.7-1", ()))
            return Server(server.version, server.pg_version, server.upgrades or tuple({} for _ in requests))

        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as candidate_tree:
            dockerfile = Path(tmp, "docker", "database", "Dockerfile")
            dockerfile.parent.mkdir(parents=True)
            dockerfile.write_text(f"# postgres base\nFROM {base}\nARG PGVECTOR_VERSION={OLD}\n"
                                  'RUN apt-get install -y "postgresql-18-pgvector=${PGVECTOR_VERSION}" && test "$PG_VERSION" = x\n', encoding="utf-8")
            Path(candidate_tree, "docker", "database").mkdir(parents=True)
            Path(candidate_tree, "docker", "database", "Dockerfile").write_text(candidate, encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with mock.patch.object(old_tree_pins.subprocess, "run", return_value=SimpleNamespace(stdout="amd64\n")), \
                    mock.patch.object(old_tree_pins, "served_apt", return_value=served), \
                    mock.patch.object(old_tree_pins, "server_check", side_effect=check), \
                    mock.patch.object(old_tree_pins, "CANDIDATE_TREE", Path(candidate_tree)), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = old_tree_pins.main(["old_tree_pins.py", tmp])
            return code, out.getvalue(), err.getvalue(), dockerfile.read_text(encoding="utf-8")

    def test_main_edits_the_arg_of_a_pin_that_is_no_longer_served_and_says_so(self) -> None:
        code, out, _, text = self.run_main({"postgresql-18-pgvector": ({NEW, "1.0.0-1.pgdg13+1"}, None)})
        self.assertEqual(code, 0)
        self.assertIn(f"ARG PGVECTOR_VERSION={NEW}\n", text)
        self.assertIn(f"OLD TREE EDITED: docker/database/Dockerfile: postgresql-18-pgvector={OLD} -> postgresql-18-pgvector={NEW} (", out)

    def test_main_leaves_a_pin_that_is_still_served_alone(self) -> None:
        code, out, _, text = self.run_main({"postgresql-18-pgvector": ({OLD, NEW}, None)})
        self.assertEqual((code, "OLD TREE EDITED" in out, f"ARG PGVECTOR_VERSION={OLD}\n" in text), (0, False, True))

    def test_main_fails_and_edits_nothing_when_only_another_upstream_version_is_served(self) -> None:
        code, out, err, text = self.run_main({"postgresql-18-pgvector": ({"1.0.0-1.pgdg13+1"}, None)})
        self.assertEqual(code, 1)
        self.assertIn("never moved to another upstream version", err)
        self.assertIn(f"ARG PGVECTOR_VERSION={OLD}\n", text)
        self.assertNotIn("OLD TREE EDITED", out)

    def test_the_base_moves_to_the_candidates_same_major_base_when_every_build_needs_a_newer_server(self) -> None:
        servers = {PG_OLD: Server("18.6-1.pgdg13+2", "18.6-1.pgdg13+2", (NEEDS_18_7,)), PG_NEW: Server("18.7-1.pgdg13+5", "18.7-1.pgdg13+5", ())}
        candidate = f"FROM postgres:17.9-trixie@sha256:{'1' * 64}\nFROM postgres:18.5-trixie@sha256:{'2' * 64}\nFROM {PG_NEW} AS db\n"
        code, out, err, text = self.run_main({"postgresql-18-pgvector": ({NEW}, None)}, PG_OLD, servers, candidate)
        self.assertEqual(code, 0, err)
        # Only the FROM line and the pin's ARG change; the comment and the check comparing with PG_VERSION stay byte for byte.
        self.assertEqual(text, f"# postgres base\nFROM {PG_NEW}\nARG PGVECTOR_VERSION={NEW}\n"
                               'RUN apt-get install -y "postgresql-18-pgvector=${PGVECTOR_VERSION}" && test "$PG_VERSION" = x\n')
        line = next(line for line in out.splitlines() if PG_OLD in line)
        self.assertTrue(line.startswith(f"OLD TREE EDITED: docker/database/Dockerfile: {PG_OLD} -> {PG_NEW} ("), line)
        self.assertIn("PG_VERSION follows the base: 18.6-1.pgdg13+2 -> 18.7-1.pgdg13+5", line)
        # The matrix names it in the result line with the same sed as the pins.
        named = re.sub(r"^OLD TREE EDITED: [^:]*: ([^ ]*) -> ([^ ]*) .*", r"\1 -> \2", line)
        self.assertEqual(named, f"{PG_OLD} -> {PG_NEW}")
        self.assertIn("1 PostgreSQL base moved", out)

    def test_an_older_build_of_the_same_upstream_that_fits_the_base_keeps_the_base(self) -> None:
        older = "0.8.7-1.pgdg13+2"
        servers = {PG_OLD: Server("18.6-1.pgdg13+2", "18.6-1.pgdg13+2", (NEEDS_18_7, {}))}  # NEW (newest first) needs 18.7, `older` does not
        code, out, _, text = self.run_main({"postgresql-18-pgvector": ({NEW, older}, None)}, PG_OLD, servers, f"FROM {PG_NEW}\n")
        self.assertEqual(code, 0)
        self.assertIn(f"FROM {PG_OLD}\nARG PGVECTOR_VERSION={older}\n", text)
        self.assertNotIn(PG_NEW, out)

    def test_the_base_never_moves_to_another_major_or_to_a_base_that_still_needs_an_upgrade(self) -> None:
        old = Server("18.6-1.pgdg13+2", "18.6-1.pgdg13+2", (NEEDS_18_7,))
        for candidate, servers, reason in (
                (f"FROM postgres:19.1-trixie@sha256:{'1' * 64}\nFROM postgres:18.7-bookworm@sha256:{'2' * 64}\nFROM postgres:18.7-trixie\n",
                 {PG_OLD: old}, "builds on no digest-pinned postgres:18.x-trixie"),
                (f"FROM {PG_NEW}\n", {PG_OLD: old, PG_NEW: Server("18.7-1", "18.7-1", ({"postgresql-18": ("18.7-1", "18.8-1")},))},
                 "they need postgresql-18 18.8-1"),
                (f"FROM {PG_NEW}\n", {PG_OLD: old, PG_NEW: Server("18.6-1.pgdg13+2", "18.6-1.pgdg13+2", ({},))}, "is not newer"),
                (f"FROM {PG_NEW}\n", {PG_OLD: old, PG_NEW: Server("18.7-1", "18.7-1", (None,))}, "apt cannot install them")):
            with self.subTest(reason):
                code, out, err, text = self.run_main({"postgresql-18-pgvector": ({NEW}, None)}, PG_OLD, servers, candidate)
                self.assertEqual(code, 1)
                self.assertIn("the PostgreSQL base cannot move", err)
                self.assertIn(reason, err)
                self.assertIn(f"FROM {PG_OLD}\n", text)
                self.assertNotIn(f"OLD TREE EDITED: docker/database/Dockerfile: {PG_OLD}", out)

    def test_the_server_check_reads_the_server_pg_version_and_each_requests_upgrades(self) -> None:
        stdout = ("SERVER 18.6-1.pgdg13+2\nPGVERSION 18.6-1.pgdg13+2\nREQUEST\n"
                  "Inst postgresql-18 [18.6-1.pgdg13+2] (18.7-1.pgdg13+5 PostgreSQL for Debian:13/trixie-pgdg [amd64])\n"
                  "Inst postgresql-18-pgvector (0.8.7-2.pgdg13+1 PostgreSQL for Debian:13/trixie-pgdg [amd64])\nREQUEST\nREQUEST\nCANNOT\n")
        with mock.patch.object(old_tree_pins.subprocess, "run", return_value=SimpleNamespace(stdout=stdout, returncode=0, stderr="")) as run:
            server = old_tree_pins.server_check(PG_OLD, "18", [[f"postgresql-18-pgvector={NEW}"], ["a=1"], ["b=2"]])
        self.assertEqual(server, Server("18.6-1.pgdg13+2", "18.6-1.pgdg13+2", (NEEDS_18_7, {}, None)))
        self.assertEqual(run.call_args.args[0][-4:], ["18", f"postgresql-18-pgvector={NEW}", "a=1", "b=2"])

    def test_this_trees_postgresql_base_is_a_digest_pinned_candidate(self) -> None:
        bases = candidate_bases(ROOT, "18", "-trixie")
        self.assertEqual(len(bases), 1)
        self.assertRegex(bases[0], r"^postgres:18\.\d+-trixie@sha256:[0-9a-f]{64}$")

    def test_a_rewrite_of_a_dockerfile_without_the_change_is_byte_identical(self) -> None:
        self.assertEqual(rewrite(DOCKERFILE, {("nothing", "1.0-r0"): "1.0-r1"}), DOCKERFILE)
        self.assertEqual(rewrite(DOCKERFILE, {("py3-pip", "26.1.2-r0"): "26.1.2-r1"}), DOCKERFILE.replace("py3-pip=26.1.2-r0", "py3-pip=26.1.2-r1"))

    def test_only_the_dockerfiles_that_flux_up_builds_are_scanned(self) -> None:
        """#1638: a test-only image's pin (the UI tests, the live tests, the public simulation) cannot stop an old tree from starting."""
        with tempfile.TemporaryDirectory() as directory:
            tree = Path(directory)
            for name in ("docker/Dockerfile", "docker/database/Dockerfile", "docker/ui-tests.Dockerfile", "docker/live-sfu-tests.Dockerfile",
                         "docker/public-sim/infra.Dockerfile"):
                (tree / name).parent.mkdir(parents=True, exist_ok=True)
                (tree / name).write_text("FROM alpine\n", encoding="utf-8")
            self.assertEqual(dockerfiles(tree), [tree / "docker" / "Dockerfile", tree / "docker" / "database" / "Dockerfile"])
            (tree / "docker" / "database" / "Dockerfile").unlink()
            self.assertEqual(dockerfiles(tree), [tree / "docker" / "Dockerfile"], "an older tree has fewer")

    def test_the_dockerfiles_this_tree_builds_are_the_listed_ones(self) -> None:
        """The list is the compose file's: a Dockerfile `./flux up` starts building must be added to BUILT_BY_UP (the ui-tests image is a test profile)."""
        for name in BUILT_BY_UP:
            self.assertTrue((ROOT / name).is_file(), name)
        compose = (ROOT / "docker" / "compose.source.yaml").read_text(encoding="utf-8")
        named = {f"docker/{name}" for name in re.findall(r"dockerfile:\s*\.\./docker/(\S+)", compose)} - {"docker/ui-tests.Dockerfile"}
        self.assertTrue(named <= set(BUILT_BY_UP), f"compose.source.yaml builds {sorted(named - set(BUILT_BY_UP))} that BUILT_BY_UP does not list")
        self.assertIn("context: database", compose, "the database image is built from docker/database/Dockerfile")

    def test_the_runtime_toolbox_pins_of_this_tree_are_found(self) -> None:
        dockerfile = ROOT / "docker" / "Dockerfile"
        found = {(pin.name, pin.version) for pin in pins(dockerfile.read_text(encoding="utf-8"), "amd64")}
        self.assertIn("py3-pip", {name for name, _ in found}, "the runtime toolbox's pins are no longer found in docker/Dockerfile")


if __name__ == "__main__":
    unittest.main()
