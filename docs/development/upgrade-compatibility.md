# Upgrade compatibility

Founder direction, 2026-11-10 ([#1241](https://github.com/ColdPhase/flux/issues/1241)): an instance installed from **any release
from v0.2.0 on** upgrades to **any later release** without problems. Its data, files, settings, agents, encrypted spaces and sessions
stay, by `./flux upgrade` (a source checkout) or by the release's upgrade steps (a release installation). v0.1 is excluded: it
had no users, and v0.2 refuses it ([#1176](https://github.com/ColdPhase/flux/issues/1176)). The operator's side, including the
list of versions that upgrade to which, is [Upgrade](../operations/upgrade.md); this page is for the people who change Flux.

## What you must do when you change the schema

1. **Add a migration, never edit one that a release holds.** `app/packages/db/migrations/NNNN_*.sql` that is in a release tag is
   frozen: its bytes, its name and its number. Take the next free number above the highest released one (check `origin/main` and the
   open pull requests). A fix of a released migration is a new migration. `scripts/release/check_released_migrations.py` fails the
   pull request that edits, renames or deletes a released file, or numbers a new one at or below the highest released number.
2. **Write it for every earlier release's data.** Test the migration on the data of v0.2.0 (the oldest release that is upgraded) and
   of the newest one, not on an empty database: a constraint, a `NOT NULL` column without a default, a `UNIQUE` index, a foreign key
   or a changed type must hold for rows that earlier releases wrote, so the migration backfills or repairs them first. A column the
   old data lacks needs a value for every old row. A migration that passes on an empty database and fails on a release's data is
   exactly what the matrix finds (below).
3. **Keep it plain SQL.** A migration does not call, import or assume application code (a TypeScript function, a constant, a table that
   only the application creates, an extension the image may stop shipping), because the release that runs it may be several releases
   after the code it was written beside. Whatever a backfill needs, it computes in SQL from the rows.
4. **Do not rename or remove a setting silently.** Add a line to `docker/env-changes.txt` in the release that does it
   (`rename OLD NEW` or `remove NAME reason`), and name it in the release notes. A new setting has a
   default that keeps the old behaviour, and a new variable of `compose.yaml` is written `${NAME:-default}` unless it is required
   on purpose.
5. **Skipping and downgrading.** Migrations are applied in numeric order, each in its own transaction, from whatever the instance's
   ledger says, so a release that is two versions later gets the same history as one that took the steps. A downgrade is not
   supported and has no tests; the way back is the backup the upgrade took. The migrator checks deferred keys at the end of each
   statement of a migration, not at its commit (`SET CONSTRAINTS ALL IMMEDIATE`, [#1839](https://github.com/ColdPhase/flux/issues/1839)):
   a file may write a row twice and then alter its table. Under deferred checks PostgreSQL refuses that ALTER TABLE ("pending trigger
   events"), which stopped v0.2.3's 0122 on an installation holding a task whose creation was undone.
6. **A release adds its fixtures.** After a release is published, add the database it was dumped from (below) and the row of
   [Upgrade](../operations/upgrade.md#which-versions-upgrade-to-which).
7. **An upgraded database equals a fresh one** (C-68, [#1552](https://github.com/ColdPhase/flux/issues/1552)). After every migration of
   this tree, a released database has exactly the schema a fresh install has: the same tables, columns (type, nullability, default),
   constraints, indexes, functions, triggers, types and extensions (`app/packages/db/schema/snapshot.sql`). A migration that only works on
   an empty database, or a `CREATE ... IF NOT EXISTS` that leaves an older shape where the object already existed, shows as a difference.
8. **Nothing unused stays.** A redesign removes its old tables, columns, functions, triggers, sequences and check values, **and their
   rows**, in the same pull request, in a migration that keeps the data that moves on (`app/tests/app/schema-in-use.test.ts` finds what the
   code no longer names; an object kept on purpose goes into its `KEPT` list with the reason).
9. **Data moves, not only shape.** A migration that changes what stored rows mean converts them (backfill) in SQL, and the pull request
   says how v0.2.1 data moves. If it changes a value that `KEPT_VALUES` of `released-databases.test.ts` compares (messages, tasks,
   decisions, files, people, agents, Wiki versions), the same pull request changes that list and says why.
10. **Long migrations do not hold the tables.** API and worker are stopped during an upgrade, but a migration that rewrites or scans a
    large table (a backfill, a new index on `project_messages` or `search_documents`) works in batches and sets `SET LOCAL lock_timeout`
    (for example `'5s'`), so it fails clearly instead of waiting on a lock: that file is rolled back, the migrator names it and the lock,
    and `./flux upgrade` stops with the backup's restore and retry instructions ([when it fails](../operations/upgrade.md#when-it-fails)).
    Name in the pull request how long it took on the largest fixture. A backfill of search rows is one `INSERT … SELECT` (or one `UPDATE`), never a `search_put` per
    row: the BM25 index writes a segment for each statement (`mutable_segment_rows = 0`, 0093), 100 to 190 kB each, and the space stays
    in the index after the merge (0109 on 20,000 files, 2026-11-20: a call per file grew it from 56 MB to 3.7 GB in 27 s; one statement,
    no growth in 3.5 s).
11. **The chain stays whole.** No baseline is cut at a minor release: any release from v0.2.0 on upgrades (#1241), and a baseline would
    remove the files an older release needs. A baseline is cut only in the release that drops the oldest supported release.

## The checks

| Check | Where | What it proves |
| --- | --- | --- |
| `scripts/release/check_released_migrations.py` and `tests/test_released_migrations.py` | Repository checks (every pull request; the checkout fetches the release tags) and the first step of the matrix | Every migration file of every release from v0.2.0 on is byte-identical to the file of its tag; a new migration is numbered after the last released one. A clone without the tags fails in Actions rather than passing unchecked. |
| `app/tests/app/released-databases.test.ts` | `./scripts/check_application.sh`, and the `Database checks` workflow on every pull request that touches `app/packages/db/**`, the migrator or the fixtures | The real migrator (`node tooling/dist/migrate.js`, as the `migrate` service runs it) runs on a database dumped from each release (`app/tests/app/fixtures/released-databases/<tag>.sql.gz`), applies every later migration, ends on the exact ledger of the files, loses no row of a content table and is a no-op the second time; the upgraded schema equals a fresh install's line by line, and messages, tasks, decisions, files, people, agents and Wiki versions keep their values by id (C-68). A table and a column added after the upgrade are found (negative control). |
| `app/tests/app/schema-in-use.test.ts` | The same | Every table, view, sequence, column and function of a fresh install is used by the application's code or kept in `KEPT` with its reason (C-68); a table and a column nothing names are found (negative control). |
| `./scripts/check_upgrade_matrix.sh` | Release acceptance ([evaluation](../agents/evaluation.md#at-release-acceptance)) and the `upgrade` job of `final-release.yml` | Every published release from v0.2.0 on upgrades to the candidate, by release installation and by source checkout, with the data below read back and new work accepted. |
| `scripts/release/smoke_artifacts.sh` | The `package` job of `final-release.yml`, and each release of the matrix | Leg 1: a clean install of the packaged Compose files (`flux.tar.gz`'s `docker/compose.yaml` with the images of its `docker/release.env`), with its default settings and no overlay (the owner's `./flux` path is `scripts/release/smoke_launcher.sh`), with a backup and restore. Leg 2: the upgrade from the **previous** release to the candidate's own assets and image digest, with a backup and restore of both sides; the upgraded database's schema must equal a fresh database that the candidate's migrator builds beside it in the same PostgreSQL (C-68). Only leg 2 (and 3) sets the agents' switches, adds the provider mock and runs the candidate's agent runtime with pi. |
| `./scripts/check_backup.sh` | Backup and restore acceptance | `./flux upgrade` from the previous source version, the failing migration's restore instructions, and the v0.1 refusal. |

## The upgrade matrix

`./scripts/check_upgrade_matrix.sh` runs in Docker on throwaway projects (`FLUX_MATRIX_PORT`, `FLUX_MATRIX_PROJECT`) through the shared
slot limiter and publishes nothing. It builds the working tree into the candidate's application, database and agent-runtime images, pushes them
by digest to a throwaway registry on 127.0.0.1 and renders them into release assets with `scripts/release/prepare_assets.py`, as
`scripts/release/dry_run.sh` does; or it takes the workflow's `release-assets` (`FLUX_MATRIX_CANDIDATE_ASSETS`). Every agent on an API key runs in
pi in the agent runtime from v0.2.1 on ([#1441](https://github.com/ColdPhase/flux/issues/1441)), so the candidate of both legs runs with its runtime
(`FLUX_AGENT_RUNTIME=pi`, the `runtime` profile) and the new agent run goes through pi and the worker's model gateway to the provider mock, which
answers a stream too; the host needs `kernel.yama.ptrace_scope` of 1 or higher, and the check says so when it is missing. For each published release
before the candidate:

- **Release installation.** `gh release download` fetches the release's own assets (`FLUX_MATRIX_RELEASES_DIR` supplies them offline), checked
  against `SHA256SUMS`; the release is installed from its `compose.yaml` and `env.example`, its image by digest. `scripts/release/smoke_data.py seed`
  fills it through the public API with: the company; a member and a guest who joined by invite links; a restricted space that holds both and
  a thread of three people with a file attached; a direct message with a thread reply and a group conversation; a wiki page of three versions by
  two people; a map with three thoughts and two links, on a release that has the map (C-75 removed it after v0.2.2 and v0.2.5's upgrade deletes
  what it held, #1841: no route reads the rows, so `verify` reads none, and the journeys seed adds a second map of seventeen thoughts and three
  tasks made from thoughts, so that the upgrade has twenty thoughts and three task-thought links to delete: `smoke_artifacts.sh` prints their counts
  before and checks after the upgrade that the map's tables are gone and no link points at a thought or a map); three tasks with due dates, one waiting for another and one for a person; notification
  settings with a muted space; a second signed-in device; an encrypted space with a message, locked; an owner AI connection with an API key, an
  agent with instructions, two remembered things, a weekly schedule and a switched-off one, and one agent run that completed. The agents run on
  `scripts/release/provider_mock.mjs`, an OpenAI-compatible service that `scripts/release/provider-mock.compose.yaml` adds to the release's own
  Compose file, as the release guide's "Agents on your own AI key" file adds the key; it calls the `ping` tool of the check that admits a model
  as an agent from v0.2.1 on (RT-1 rule 2), so a v0.2.1 instance can be seeded with its key. `smoke_data.py` uses only routes that v0.2.0 has, because it
  seeds the previous release; when v0.2.0 is no longer a "from" release, that is relaxed in the same change.
- The release is backed up (paired, writers stopped) and upgraded with the release guide's steps. `smoke_data.py verify --write` then reads
  every recorded item back (explicit fields, never whole responses), checks that the second device's session cookie still works, that the
  encrypted space unlocks with its password and reads, that the weekly schedule has three next times a week apart and ahead of now and the
  switched-off one none, and writes new work: a message of each kind, a wiki version, a task, a message in the encrypted space and a new
  agent run answered by the mock. The ledger must equal the candidate's files, every content table's rows must be unchanged, and no volume may
  be recreated. A column that a migration removes on purpose (0107's saved-source kind and retry keys) is listed with its migration and reason
  in `scripts/release/removed-columns.txt`, in the same change as the migration, and left out of that comparison; any other column that is gone
  fails the check by name (#1605). An entry whose migration does not drop that column, or a listed column still there after the upgrade, fails
  too. The upgraded instance and the pre-upgrade backup are restored into fresh volumes and read back.
- From v0.2.1 on, the **post-upgrade journeys** (`scripts/release/smoke_journeys.py`, `journeys_browser.sh`) then use every feature on the
  rows the release wrote, through the API and a browser pass over the main screens ([upgrade](../operations/upgrade.md#tested-with)).
- **Source checkout.** The release's tree (`git archive <tag>`) is started with `./flux up`, seeded, replaced by the candidate's tree (as `git pull` would,
  keeping `docker/.env`, with `FLUX_AGENT_RUNTIME=pi` added, as the candidate's `./flux up` writes it), moved with `./flux upgrade -y`, read back and
  written to, a new agent run in pi included. The owner built the release's images back then, while its exact package pins existed; `./flux up`
  always rebuilds them, and Alpine keeps one revision of each package (so does the PostgreSQL project's apt repository for a Debian build), so an
  exact pin of the old tree that its distribution no longer serves is first moved (`scripts/release/old_tree_pins.py`): an `apk add name=version`
  pin to the version Alpine serves now (v0.2.1's `py3-pip=26.1.2-r0`, a pip used only to install one hash-pinned wheel and removed in the same
  layer); an `apt-get install name=version` pin, also when written through an `ARG`, only to the newest served build of the same upstream
  version (v0.2.2's `postgresql-18-pgvector=0.8.7-1.pgdg13+1` to `0.8.7-2.pgdg13+1`, read with `apt-get update` and `apt-cache madison` in the
  stage's own image), never to another upstream version, which would change the extension on old data. Each such edit is printed as
  `OLD TREE EDITED` and named in the result line; nothing else in the old tree changes, and a pinned package its distribution no longer has at
  all, or has only in another upstream version, fails the leg. A stage on the official PostgreSQL image takes the newest served build of the
  same upstream version that `apt-get install -s` in its base installs without upgrading the server; when no build can (on 2026-12-11 every
  pgvector build apt.postgresql.org serves `Depends: postgresql-18 (>> 18.7)`, and v0.2.1 is built on `postgres:18.6-trixie`), the stage's `FROM`
  moves to the candidate tree's own digest-pinned base of the same major and Debian suite (`postgres:18.7-trixie@sha256:…`), printed as
  `OLD TREE EDITED` too. A minor PostgreSQL release keeps the on-disk format, so the old release's data is still written by its own schema
  and code, and the release-installation leg runs the release's real image by digest. The tree's server check compares with `PG_VERSION`,
  which the base sets, so it moves with the base. Another major, a candidate base that would still need a newer server or is not newer, a
  base named through an `ARG`, or a tree that sets `PG_VERSION` itself fails the leg.
- Every release goes straight to the candidate: with two or more earlier releases the older ones are the skip-version case.
- A leg that is switched off (`FLUX_MATRIX_SOURCE=0`, `FLUX_MATRIX_RELEASE_INSTALL=0`) is listed as `SKIPPED` in the result, the run says
  `NOT THE FULL MATRIX`, and it writes no list of tested releases, so the release workflow, which needs that list, fails instead of claiming an
  upgrade that did not run.

Once, against the oldest release: a migration that works on an empty database and fails on the data of a release
(`ALTER TABLE project_messages ADD CONSTRAINT … CHECK (false)`) is mounted into the candidate's `migrate` service. The upgrade must stop, `migrate` must
fail naming it, API and worker must not start, the ledger must lack it, and the paired backup taken with the old release's files must restore into fresh
volumes and read back and accept new work.

### Negative controls

Each failure the checks exist for makes them fail. `FLUX_MATRIX_CONTROL=edited-migration ./scripts/check_upgrade_matrix.sh` changes a released
migration in a copy of the tree and succeeds only when `check_released_migrations.py` refuses it; `FLUX_MATRIX_CONTROL=old-data` adds the
migration above to the upgrade of the oldest release and succeeds only when that upgrade fails at it. `tests/test_released_migrations.py` edits, deletes,
renumbers and lets two releases differ in a throwaway repository, and `tests/test_release_smoke_artifacts.py` loses each kind of content in turn.
`app/tests/app/released-databases.test.ts` runs a migration that fails on a release's data against the same dumps.

## Adding a release's fixture

After a release is published: `FLUX_MATRIX_DUMP_DIR=app/tests/app/fixtures/released-databases FLUX_MATRIX_ONLY=<tag> ./scripts/check_upgrade_matrix.sh` writes that release's
seeded database (`pg_dump --inserts`, without owners; about 75 KB compressed) beside the others; commit it with the row in
[Upgrade](../operations/upgrade.md#which-versions-upgrade-to-which). Nothing in a dump is secret: it holds a throwaway account and random passwords.
