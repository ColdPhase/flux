#!/usr/bin/env python3
"""The exact Alpine and Debian package pins of an OLD release's tree that the distribution no longer serves, moved to the build it serves now.

The upgrade matrix's source-checkout leg (scripts/check_upgrade_matrix.sh, step b) starts a published release from its own tree with
`./flux up`, which builds that tree's images. An owner who installed that checkout back then built them while the pins existed, and
`./flux upgrade` builds only the new tree; a fresh host has no such images and no BuildKit cache holding them (`./flux up` always runs
`docker compose build`, so images loaded under its tags would be rebuilt, and no release exported a build cache). Alpine keeps one
revision of each package per branch, so an old `apk add name=version-rN` stops resolving once Alpine rebuilds or updates that package
(v0.2.1's `py3-pip=26.1.2-r0`, replaced by -r1 on 2026-11-21, #1626). The PostgreSQL project's apt repository does the same to a Debian
build: v0.2.2's `postgresql-18-pgvector=0.8.7-1.pgdg13+1` became `0.8.7-2.pgdg13+1` (#1765).

One rule: every exact pin of the Dockerfiles `./flux up` builds (`BUILT_BY_UP`; the test-only images are not built by it) (`name=version` in an `apk add`, `name=version` or `name=${ARG}` in an `apt-get install`)
is checked against the package index of the image its stage is built on (Alpine's APKINDEX; `apt-get update` and `apt-cache madison`). A pin
that index no longer has is rewritten in the tree (the `ARG NAME=version` line when the pin names an ARG) and each rewrite is printed on a
line of its own. An apk pin moves to the version the index has now. An apt pin moves only to the newest served build of the SAME upstream
version (`0.8.7-1.pgdg13+1` to `0.8.7-2.pgdg13+1`), never to another upstream such as 1.0.0, which would change the extension's version on
old data. A pinned package the index does not have at all, or has only in another upstream version, fails. Nothing else in the tree changes: a rewrite touches only the pins
inside an `apk add` or `apt-get install` of a `RUN` (an apt pin written through an ARG: that ARG's line), never the same words in an `echo`
or another command.

A PostgreSQL base too old for every build its pin can move to. A stage built on the official image (`FROM postgres:<major>.<minor>-<suite>@sha256:…`)
takes, of the served builds of its pin's upstream version, the newest that `apt-get install -s` in that base installs without upgrading the
base's server `postgresql-<major>`. When none can (every pgvector 0.8.7 build apt.postgresql.org serves now `Depends: postgresql-18 (>> 18.7)`,
and v0.2.1 is built on 18.6), the pin takes its newest such build and the stage's `FROM` moves to the newest base of the same major and
suite that the candidate tree (this script's own repository) builds on, by its digest: a minor PostgreSQL release keeps the on-disk format,
so the old release's data is still written by its own schema and code (the release-installation leg runs the release's real image by digest).
The check a tree makes of the installed server compares it with `PG_VERSION`, which the base image sets, so it moves with the base. The move is
printed as `OLD TREE EDITED: <file>: <old base> -> <candidate base> (…)`. It fails when the candidate has no such base, or the pins need a
server upgrade there too, or its server is not newer, or the old base is written through an ARG, or the tree sets `PG_VERSION` itself.

    old_tree_pins.py <tree>            rewrites in place; prints every change, or that none was needed; exit 1 on a pin that cannot move
"""

from __future__ import annotations

import re
import subprocess
import sys
from dataclasses import dataclass
from functools import cmp_to_key
from pathlib import Path

# name=version-rN: Alpine's exact pin (pip's `name==version` and `name~version` are not matched).
PIN = re.compile(r"(?<![\w.+=~<>-])([a-z0-9][a-z0-9_.+-]*)=(\d[\w.+~]*-r\d+)(?=$|[\s;&|)\\])")
# apt-get install ... name=version: Debian's [epoch:]upstream[-revision]; the value may be an ARG (`${NAME}`) given in the Dockerfile.
APT_INSTALL = re.compile(r"\bapt(?:-get)?\s+(?:-\S+\s+)*install\b")
APT_TOKEN = re.compile(r"^([a-z0-9][a-z0-9+.-]*)=(.+)$")
APK_ADD = re.compile(r"apk add")
APT_LITERAL = re.compile(r"(?<![\w.+=~<>-])([a-z0-9][a-z0-9+.-]*)=[\"']?((?:\d+:)?\d[\w.+~-]*)")
APT_VERSION = re.compile(r"^(?:\d+:)?\d[\w.+~-]*$")
FROM = re.compile(r"^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$", re.IGNORECASE)
COPY_FROM = re.compile(r"^COPY\s+(?:--\S+\s+)*?--from=(\S+)", re.IGNORECASE)
ARG = re.compile(r"^ARG\s+([A-Za-z_][A-Za-z0-9_]*)=(\S+)\s*$", re.IGNORECASE)
# The official PostgreSQL image: major, minor, Debian suite, digest.
POSTGRES = re.compile(r"^(?:docker\.io/(?:library/)?)?postgres:(\d+)(?:\.(\d+))?(-[a-z]+)?(@sha256:[0-9a-f]{64})?$")
SETS_PG_VERSION = re.compile(r"^\s*(?:ARG|ENV)\s+PG_VERSION\b", re.IGNORECASE | re.MULTILINE)
# The candidate tree: the repository this script belongs to.
CANDIDATE_TREE = Path(__file__).resolve().parents[2]


# The Dockerfiles `./flux up` builds in a source checkout (docker/compose.source.yaml: the application image with its targets, and the database
# image). The others under docker/ (the UI and live test images, the editing calibration, the public simulation) are test-only: `./flux up` never
# builds them, so an Alpine pin there cannot stop an old tree from starting (#1638).
BUILT_BY_UP = ("docker/Dockerfile", "docker/database/Dockerfile")


def dockerfiles(tree: Path) -> list[Path]:
    """The Dockerfiles of `tree` that `./flux up` builds (an old tree may have fewer)."""
    return [tree / name for name in BUILT_BY_UP if (tree / name).is_file()]


@dataclass(frozen=True)
class Pin:
    image: str  # the external image the stage is built on
    name: str
    version: str
    manager: str = "apk"  # "apk" or "apt"
    arg: str | None = None  # the ARG whose default holds the version of an apt pin written `name=${ARG}`


def instructions(text: str) -> list[str]:
    """Dockerfile instructions with their continuation lines joined (comment lines inside one are skipped, as Docker does)."""
    joined: list[str] = []
    current = ""
    for line in text.splitlines():
        stripped = line.strip()
        if current and stripped.startswith("#"):
            continue
        if not current and (not stripped or stripped.startswith("#")):
            continue
        if stripped.endswith("\\"):
            current += stripped[:-1] + " "
            continue
        joined.append(current + stripped)
        current = ""
    if current:
        joined.append(current)
    return joined


def substitute(value: str, args: dict[str, str]) -> str:
    return re.sub(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", lambda m: args.get(m.group(1), m.group(0)), value)


def apt_pins(instruction: str, image: str, args: dict[str, str]) -> list[Pin]:
    """The exact `name=version` pins of every `apt-get install` of one RUN instruction."""
    found: list[Pin] = []
    for segment in APT_INSTALL.split(instruction)[1:]:
        for token in re.split(r"&&|;|\|\|", segment)[0].split():
            m = APT_TOKEN.match(token.replace('"', "").replace("'", ""))
            if not m:
                continue
            variable = re.fullmatch(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?", m.group(2))
            version = substitute(m.group(2), args)
            if APT_VERSION.match(version):
                found.append(Pin(image, m.group(1), version, "apt", variable.group(1) if variable else None))
    return found


def pins(text: str, arch: str) -> list[Pin]:
    """Every exact apk and apt pin of the Dockerfile `text`, with the external image its stage resolves to (through stage names, and through a
    `FROM scratch` stage's first `COPY --from=`)."""
    args = {"TARGETARCH": arch}
    roots: dict[str, str | None] = {}
    stage_root: str | None = None
    scratch_pending = False
    current_name: str | None = None
    found: list[Pin] = []
    for instruction in instructions(text):
        if m := ARG.match(instruction):
            args.setdefault(m.group(1), m.group(2))
            continue
        if m := FROM.match(instruction):
            image = substitute(m.group(1), args)
            scratch_pending = image == "scratch"
            stage_root = None if scratch_pending else roots.get(image, image)
            if m.group(2):
                roots[m.group(2)] = stage_root
            current_name = m.group(2)
            continue
        if scratch_pending and (m := COPY_FROM.match(instruction)):
            source = substitute(m.group(1), args)
            stage_root = roots.get(source, source)
            scratch_pending = False
            if current_name:
                roots[current_name] = stage_root
            continue
        if instruction.upper().startswith("RUN ") and "apk add" in instruction:
            if stage_root is None:
                raise ValueError(f"an apk pin in a stage whose base image is not known: {instruction[:120]}")
            for segment in instruction.split("apk add")[1:]:
                segment = re.split(r"&&|;|\|\|", segment)[0]
                found += [Pin(stage_root, n, v) for n, v in PIN.findall(segment)]
        if instruction.upper().startswith("RUN ") and APT_INSTALL.search(instruction):
            stage_pins = apt_pins(instruction, stage_root or "", args)
            if stage_pins and stage_root is None:
                raise ValueError(f"an apt pin in a stage whose base image is not known: {instruction[:120]}")
            found += stage_pins
    return found


def rewrite_in_run(text: str, opener: re.Pattern[str], pin: re.Pattern[str], changes: dict[tuple[str, str], str]) -> str:
    """`name=old` becomes `name=new` for each change, only where it is a whole pin inside an `opener` command (`apk add`, `apt-get install`) of a
    RUN instruction: the same words in an `echo`, an `ARG`, a `pip install` or another instruction stay as they are. Everything else of the
    text, comments and line breaks included, is kept byte for byte."""
    def repl(m: re.Match[str]) -> str:
        new = changes.get((m.group(1), m.group(2)))
        return m.group(0) if new is None else m.group(0)[:m.start(2) - m.start()] + new  # the version ends the match; a quote before it stays

    # The words that open or close the command inside a RUN: the arguments between them are the packages (as `pins` reads them).
    edges = re.compile(f"(?:{opener.pattern})|&&|;|\\|\\|")
    out: list[str] = []
    continuing = False  # the previous line ended with a backslash: this line goes on with the same instruction
    in_run = False
    in_add = False
    for line in text.splitlines(keepends=True):
        stripped = line.strip()
        if continuing and stripped.startswith("#"):  # a comment inside an instruction is no part of it (Docker skips it)
            out.append(line)
            continue
        if not continuing:
            if not stripped or stripped.startswith("#"):  # between instructions
                out.append(line)
                continue
            in_run = stripped[:4].upper() == "RUN "
            in_add = False
        continuing = stripped.endswith("\\")
        if not in_run:
            out.append(line)
            continue
        pieces: list[str] = []
        position = 0
        for edge in edges.finditer(line):
            pieces.append(pin.sub(repl, line[position:edge.start()]) if in_add else line[position:edge.start()])
            pieces.append(edge.group(0))
            in_add = opener.fullmatch(edge.group(0)) is not None
            position = edge.end()
        pieces.append(pin.sub(repl, line[position:]) if in_add else line[position:])
        out.append("".join(pieces))
    return "".join(out)


def rewrite(text: str, changes: dict[tuple[str, str], str]) -> str:
    """The apk pins `name=old` of an `apk add` become `name=new`."""
    return rewrite_in_run(text, APK_ADD, PIN, changes)


def rewrite_apt(text: str, changes: dict[tuple[str, str, str | None], str]) -> str:
    """For each change `(name, old, arg)`: the `ARG arg=old` line becomes `ARG arg=new`, or, for a pin written in place, `name=old` becomes
    `name=new` inside an `apt-get install`."""
    for (_, old, arg), new in changes.items():
        if arg:
            text = re.sub(rf"^(ARG\s+{re.escape(arg)}=){re.escape(old)}(\s*)$", lambda m: f"{m.group(1)}{new}{m.group(2)}", text,
                          flags=re.IGNORECASE | re.MULTILINE)
    return rewrite_in_run(text, APT_INSTALL, APT_LITERAL, {(name, old): new for (name, old, arg), new in changes.items() if not arg})


def served(image: str, names: list[str]) -> dict[str, tuple[set[str], str | None]]:
    """For each package: every version the image's Alpine repositories serve now, and the newest (None when there is no such package)."""
    script = 'apk update -q >/dev/null || exit 3; for p in "$@"; do echo "PKG $p"; apk policy "$p" | sed -n "s/^  \\([^ ].*\\):\\$/V \\1/p"; ' \
             'apk search -x "$p" | sed -n "s/^$p-/NEWEST /p"; done'
    result = subprocess.run(["docker", "run", "--rm", "--entrypoint", "sh", image, "-c", script, "sh", *names],
                            capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"could not read the Alpine package index of {image} (exit {result.returncode}): {result.stderr.strip()}")
    out: dict[str, tuple[set[str], str | None]] = {}
    name = ""
    for line in result.stdout.splitlines():
        kind, _, value = line.partition(" ")
        if kind == "PKG":
            name = value
            out[name] = (set(), None)
        elif kind == "V":
            out[name][0].add(value)
        elif kind == "NEWEST":
            out[name] = (out[name][0], value)
    return out


def served_apt(image: str, names: list[str]) -> dict[str, tuple[set[str], str | None]]:
    """For each package: every version the image's own apt repositories serve now (`apt-cache madison`); the second value is unused."""
    script = 'apt-get update -qq >/dev/null || exit 3; for p in "$@"; do echo "PKG $p"; apt-cache madison "$p" | awk -F"|" \'{gsub(/ /, "", $2); print "V " $2}\'; done'
    result = subprocess.run(["docker", "run", "--rm", "--entrypoint", "sh", image, "-c", script, "sh", *names],
                            capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"could not read the apt package index of {image} (exit {result.returncode}): {result.stderr.strip()}")
    out: dict[str, tuple[set[str], str | None]] = {}
    name = ""
    for line in result.stdout.splitlines():
        kind, _, value = line.partition(" ")
        if kind == "PKG":
            name = value
            out[name] = (set(), None)
        elif kind == "V":
            out[name][0].add(value)
    return out


def _order(c: str) -> int:
    """dpkg's character order inside a version: `~` before everything (even the end), then the end, letters, and the other signs."""
    if c.isdigit():
        return 0
    return ord(c) if c.isalpha() else -1 if c == "~" else ord(c) + 256


def _compare_part(a: str, b: str) -> int:
    """dpkg's comparison of an upstream version or a revision (alternating non-digit and digit runs)."""
    i = j = 0
    while i < len(a) or j < len(b):
        while (i < len(a) and not a[i].isdigit()) or (j < len(b) and not b[j].isdigit()):
            ac = _order(a[i]) if i < len(a) else 0
            bc = _order(b[j]) if j < len(b) else 0
            if ac != bc:
                return ac - bc
            i += 1
            j += 1
        di, dj = i, j
        while i < len(a) and a[i].isdigit():
            i += 1
        while j < len(b) and b[j].isdigit():
            j += 1
        left, right = int(a[di:i] or 0), int(b[dj:j] or 0)
        if left != right:
            return left - right
    return 0


def split_version(version: str) -> tuple[int, str, str]:
    """A Debian version as (epoch, upstream, revision); a version without a hyphen has no revision."""
    epoch, colon, rest = version.partition(":")
    if not colon:
        epoch, rest = "0", version
    upstream, hyphen, revision = rest.rpartition("-")
    return (int(epoch), upstream, revision) if hyphen else (int(epoch), rest, "")


def compare_versions(a: str, b: str) -> int:
    (ea, ua, ra), (eb, ub, rb) = split_version(a), split_version(b)
    return (ea - eb) or _compare_part(ua, ub) or _compare_part(ra, rb)


def same_upstream(a: str, b: str) -> bool:
    return split_version(a)[:2] == split_version(b)[:2]


def newest_build(pin: Pin, versions: set[str], newest: str | None) -> str | None:
    """The version a pin that is no longer served moves to: an apk pin, the newest the index has; an apt pin, the newest build of the same
    upstream version (None when the index has none)."""
    if pin.manager == "apk":
        return newest
    same = [v for v in versions if same_upstream(v, pin.version)]
    return max(same, key=cmp_to_key(compare_versions)) if same else None


def gone_message(pin: Pin, versions: set[str]) -> str:
    if pin.manager == "apk":
        return f"{pin.name}={pin.version} (Alpine has no package {pin.name} any more)"
    if not versions:
        return f"{pin.name}={pin.version} (the apt index has no package {pin.name} any more)"
    return (f"{pin.name}={pin.version} (the apt index serves no build of upstream version {split_version(pin.version)[1]}, only "
            f"{', '.join(sorted(versions, key=cmp_to_key(compare_versions)))}; a pin is never moved to another upstream version)")


@dataclass(frozen=True)
class Server:
    version: str  # the postgresql-<major> package installed in the image
    pg_version: str  # the image's PG_VERSION, which a tree's check compares the installed server with
    # per request: the installed packages `apt-get install -s` would upgrade (name -> (installed, new)); None when apt cannot install it
    upgrades: tuple[dict[str, tuple[str, str]] | None, ...]


INST = re.compile(r"^Inst (\S+) \[([^\]]+)\] \((\S+)", re.MULTILINE)


def server_check(image: str, major: str, requests: list[list[str]]) -> Server:
    """In a PostgreSQL image: its installed server, its PG_VERSION, and for each request (`name=version` pins installed together) what
    `apt-get install -s` would upgrade, or that apt cannot install it."""
    script = r"""apt-get update -qq >/dev/null || exit 3; major=$1; shift
echo "SERVER $(dpkg-query -W -f='${Version}' "postgresql-$major")"; echo "PGVERSION $PG_VERSION"
for request in "$@"; do echo "REQUEST"; if out=$(apt-get install -s --no-install-recommends $request 2>&1); then printf '%s\n' "$out" | grep '^Inst ' || true; else echo "CANNOT"; fi; done"""
    result = subprocess.run(["docker", "run", "--rm", "--entrypoint", "bash", image, "-c", script, "bash", major, *(" ".join(r) for r in requests)],
                            capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"could not read the PostgreSQL server and apt index of {image} (exit {result.returncode}): {result.stderr.strip()}")
    head, *parts = result.stdout.split("REQUEST\n")
    fields = dict(line.partition(" ")[::2] for line in head.splitlines())
    upgrades = tuple(None if "CANNOT" in part.split() else {m.group(1): (m.group(2), m.group(3)) for m in INST.finditer(part)} for part in parts)
    return Server(fields.get("SERVER", ""), fields.get("PGVERSION", ""), upgrades)


def candidate_bases(root: Path, major: str, suite: str | None) -> list[str]:
    """The digest-pinned official PostgreSQL bases of `major` and `suite` that the candidate tree `root` builds on, newest minor first."""
    found: set[str] = set()
    for path in dockerfiles(root):
        for instruction in instructions(path.read_text(encoding="utf-8")):
            if (m := FROM.match(instruction)) and (p := POSTGRES.match(m.group(1))) and p.group(1) == major and p.group(3) == suite and p.group(4):
                found.add(m.group(1))
    return sorted(found, key=lambda image: int(POSTGRES.match(image).group(2) or 0), reverse=True)  # type: ignore[union-attr]


def from_line(image: str) -> re.Pattern[str]:
    """A `FROM` line that names `image` literally."""
    return re.compile(rf"^(FROM\s+(?:--platform=\S+\s+)?){re.escape(image)}(?=\s|$)", re.IGNORECASE | re.MULTILINE)


def move_bases(path: Path, text: str, found: list[Pin], edits: dict[Pin, str], index: dict, gone: list[str], tree: Path) -> dict[str, tuple[str, str]]:
    """For each official PostgreSQL base of `path` with moved apt pins: each pin takes the newest served build of its upstream version that
    installs there without upgrading the server (`edits` is updated). When a pin has none, the base moves to the candidate tree's newest base
    of the same major and suite: old base -> (new base, why). A move that cannot be made is added to `gone`."""
    moves: dict[str, tuple[str, str]] = {}
    for image in sorted({p.image for p in edits if p.manager == "apt"}):
        if not (base := POSTGRES.match(image)):
            continue
        major, server = base.group(1), f"postgresql-{base.group(1)}"
        moved = sorted({p for p in edits if p.manager == "apt" and p.image == image}, key=lambda p: (p.name, p.version))
        options = {p: sorted((v for v in index[("apt", image)][p.name][0] if same_upstream(v, p.version)), key=cmp_to_key(compare_versions),
                             reverse=True) for p in moved}
        old = server_check(image, major, [[f"{p.name}={v}"] for p in moved for v in options[p]])
        results = list(old.upgrades)
        needs_server: list[str] = []
        for p in moved:
            tried, results = results[:len(options[p])], results[len(options[p]):]
            fitting = [v for v, up in zip(options[p], tried) if up is not None and server not in up]
            if fitting:
                edits[p] = fitting[0]
                continue
            newer = sorted({up[server][1] for up in tried if up and server in up}, key=cmp_to_key(compare_versions))
            needs_server.append(f"every served build of {p.name} {split_version(p.version)[1]} needs a newer {server} than this base's {old.version}"
                                + (f" (apt would install {', '.join(newer)})" if newer else ""))
        if not needs_server:
            continue
        where = f"the PostgreSQL base cannot move: {path.relative_to(tree)}: {image}"
        candidates = candidate_bases(CANDIDATE_TREE, major, base.group(3))
        if not candidates:
            gone.append(f"{where} ({'; '.join(needs_server)}, and the candidate tree builds on no digest-pinned postgres:{major}.x{base.group(3) or ''})")
            continue
        if not from_line(image).search(text) or SETS_PG_VERSION.search(text):
            gone.append(f"{where} ({'; '.join(needs_server)}, and the tree names that base through an ARG or sets PG_VERSION itself)")
            continue
        new_image = candidates[0]
        stage = [f"{p.name}={edits.get(p, p.version)}" for p in dict.fromkeys(p for p in found if p.manager == "apt" and p.image == image)]
        new = server_check(new_image, major, [stage])
        up = new.upgrades[0] if new.upgrades else None
        if up is None or server in up or compare_versions(new.version, old.version) <= 0:
            why = "apt cannot install them" if up is None else f"they need {server} {up[server][1]}" if server in up else f"its server {new.version} is not newer"
            gone.append(f"{where} ({'; '.join(needs_server)}; the candidate's base {new_image}: {why})")
            continue
        moves[image] = (new_image, f"{'; '.join(needs_server)}; moved to the candidate tree's base of the same "
                                   f"major, with {server} {new.version}; PG_VERSION follows the base: {old.pg_version} -> {new.pg_version}")
    return moves


def main(argv: list[str]) -> int:
    if len(argv) != 2 or not Path(argv[1], "docker").is_dir():
        print("usage: old_tree_pins.py <tree with docker/>", file=sys.stderr)
        return 2
    tree = Path(argv[1])
    arch = subprocess.run(["docker", "version", "--format", "{{.Server.Arch}}"], capture_output=True, text=True, check=True).stdout.strip()
    files = dockerfiles(tree)
    by_file = {f: pins(f.read_text(encoding="utf-8"), arch) for f in files}
    by_image: dict[tuple[str, str], set[str]] = {}
    for found in by_file.values():
        for pin in found:
            by_image.setdefault((pin.manager, pin.image), set()).add(pin.name)
    index = {(manager, image): (served if manager == "apk" else served_apt)(image, sorted(names))
             for (manager, image), names in sorted(by_image.items())}
    changed = moved_bases = 0
    gone: list[str] = []
    for path, found in by_file.items():
        edits: dict[Pin, str] = {}
        for pin in found:
            versions, newest = index[(pin.manager, pin.image)][pin.name]
            if pin.version in versions:
                continue
            new = newest_build(pin, versions, newest)
            if new is None:
                gone.append(f"a pinned package cannot move: {path.relative_to(tree)}: {gone_message(pin, versions)}")
                continue
            edits[pin] = new
        if edits:
            text = path.read_text(encoding="utf-8")
            bases = move_bases(path, text, found, edits, index, gone, tree)
            text = rewrite(text, {(p.name, p.version): new for p, new in edits.items() if p.manager == "apk"})
            text = rewrite_apt(text, {(p.name, p.version, p.arg): new for p, new in edits.items() if p.manager == "apt"})
            for old, (new, _) in bases.items():
                text = from_line(old).sub(lambda m: m.group(1) + new, text)
            path.write_text(text, encoding="utf-8")
            for pin, new in sorted(edits.items(), key=lambda e: (e[0].name, e[0].version)):
                if pin.manager == "apk":
                    same = pin.version.rsplit("-r", 1)[0] == new.rsplit("-r", 1)[0]
                    why = f"Alpine no longer serves {pin.version}; {'a rebuild of the same version' if same else 'a different version'}"
                else:
                    why = (f"the apt index no longer serves {pin.version}{f' (ARG {pin.arg})' if pin.arg else ''}; "
                           f"a rebuild of the same upstream version")
                print(f"OLD TREE EDITED: {path.relative_to(tree)}: {pin.name}={pin.version} -> {pin.name}={new} ({why})")
                changed += 1
            for old, (new, why) in bases.items():
                print(f"OLD TREE EDITED: {path.relative_to(tree)}: {old} -> {new} ({why})")
                moved_bases += 1
    if gone:
        print("\n".join(f"old_tree_pins: {line}" for line in gone), file=sys.stderr)
        return 1
    total = sum(len(found) for found in by_file.values())
    print(f"apk and apt pins of the old tree: {total} checked, {changed} no longer served and moved to the current build"
          + (f", {moved_bases} PostgreSQL base moved to the candidate's of the same major" if moved_bases else "")
          + ("" if changed else " (the tree is unchanged)"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
