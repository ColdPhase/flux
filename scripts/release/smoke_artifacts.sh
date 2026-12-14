#!/usr/bin/env bash
# Exercise a downloaded, digest-pinned Compose package in isolated projects (#77 AC-3).
#
#   smoke_artifacts.sh <assets> <state dir> <install project> <restore project>
#   FLUX_SMOKE_PREVIOUS_ASSETS=<previous release's assets> smoke_artifacts.sh ...   (adds the upgrade leg)
#
# A release from v0.2.1 on is one archive, flux.tar.gz (#1471 decision 5): the owner runs it with ./flux, which smoke_launcher.sh
# tests. This script runs the same Compose files directly (docker/compose.yaml of the unpacked archive, with the images of its
# docker/release.env), so that it can compare tables and ledgers across an upgrade; an earlier release (v0.2.0) has compose.yaml and
# env.example as assets of their own, and is run from them.
#
# Leg 1 (unless FLUX_SMOKE_LEGS=upgrade): a clean install of the candidate's Compose files with their default settings
# and no overlay: an account, workspace and content created through the API (smoke_data.py seed: people, a guest, spaces, an encrypted
# space with the keyring secrets of INSTALL.md, conversations, a wiki, a map, tasks, notification settings, a second device), a paired
# PostgreSQL + files backup and its restore into fresh volumes. The agents' settings and the provider mock are not part of it.
#
# Leg 2, only when FLUX_SMOKE_PREVIOUS_ASSETS names the downloaded assets of the PREVIOUS release (its
# release.json and SHA256SUMS, with flux.tar.gz or compose.yaml and env.example): its upgrade. The previous release is ANY published
# release from v0.2.0 on, not only the last one: check_upgrade_matrix.sh runs this leg for each of them (#1241). It is the leg that
# seeds the agents' data: its environment file also sets the three switches of "Agents on your own AI key" and its projects carry the
# provider mock overlay (an AI connection on an API key, an agent with memory and schedules, a run).
#   1. Install the previous release, create the same content through its API and a file in the files volume.
#   2. Take a paired backup with the previous release's files, then stop the writers with them.
#   3. Pull and start the candidate's compose.yaml with the SAME environment file and project (same volumes).
#   4. Check that the data and the migrations survived: the migrate service exited 0; /api/v1/health reports a
#      schemaVersion that did not go down; the migration ledger equals the candidate's migration files and
#      contains every earlier row; its schema equals a fresh install of the candidate object by object (#1552); the rows of the content
#      tables are unchanged (count and md5 over the
#      previous columns); the volumes were not recreated; the account signs in and every created item reads back;
#      the instance accepts new work (smoke_data.py verify --write: messages of each kind, a task, a new agent run on the provider
#      mock, a message in the unlocked encrypted space) and the second device's session still works.
#      Then the post-upgrade journeys (scripts/release/smoke_journeys.py, from a previous release of schema 95, v0.2.1, on): every feature
#      is used ON THE OLD ROWS the previous release wrote (a thread with mentions, files of every kind, direct and group messages, a map,
#      tasks in every status, a Wiki page, a saved source, decisions, Inbox items, a schedule, a sealed file, a guest and a removed member):
#      read, reply, edit, delete, download byte for byte, search (and OCR: FLUX_FILE_OCR=on), move, accept, resolve, fire, unlock; and a
#      browser pass over the main screens (scripts/release/journeys_browser.sh). FLUX_SMOKE_JOURNEYS_DIR keeps their report and screenshots.
#   5. Back up the upgraded installation and restore it into fresh volumes with the candidate's files.
#   6. Recovery path: restore the PRE-upgrade backup into fresh volumes with the PREVIOUS release's files,
#      check it there, then upgrade that restored installation to the candidate and check it again.
# Leg 3, with Leg 2 and FLUX_SMOKE_RECOVERY=1: a migration that breaks the old data (it passes on an empty database; see
# check_upgrade_matrix.sh) is added to the candidate. The upgrade stops with the failing migration, API and worker do not start,
# and the paired backup taken with the previous release's files restores into fresh volumes with those files and reads back.
# FLUX_SMOKE_INJECT=old-data adds that migration to Leg 2's upgrade itself: the leg must fail (the negative control).
#
# final-release.yml runs Leg 2 from the previous release in its `package` job and the matrix of every earlier release in its
# `upgrade` job; the draft needs both. The agents' data is on a provider mock (provider-mock.compose.yaml, provider_mock.mjs), in Leg 2 and after only.
#
# Every agent on an API key runs in pi in the agent runtime from v0.2.1 on (#1441): the candidate of Leg 2 runs with the runtime overlay of its
# own archive (docker/compose.runtime.yaml, the `runtime` profile, FLUX_AGENT_RUNTIME=pi, its own images by digest), and pi's model requests go
# through the worker's model gateway to the provider mock, so the "new agent run" is the real path. A release before v0.2.1 ran its agents in the
# worker and is not given the runtime, though v0.2.0 ships a runtime file (for claude_code and codex, which refuses pi): which releases run pi is
# read from the version in their release.json. The runtime's supervisor needs a host with kernel.yama.ptrace_scope >= 1 (docs/operations/agent-runtime.md): Leg 2
# stops at its start and says so on a host without it.
#
# Ports default to 18081 (installation) and 18082 (restore); set FLUX_SMOKE_PORT and FLUX_SMOKE_RESTORE_PORT for
# a machine where those are taken. Both legs use them one after the other. Runs on GNU/Linux and macOS (bash 3.2).
set -euo pipefail

assets=${1:?release asset directory required}
state_dir=${2:?temporary state directory required}
source_project=${3:?source project name required}
restore_project=${4:?restore project name required}
previous_assets=${FLUX_SMOKE_PREVIOUS_ASSETS:-}
previous_runs_pi="" # 1 when the previous release runs pi in its agent runtime (read from its release.json below)
legs=${FLUX_SMOKE_LEGS:-all}
recovery=${FLUX_SMOKE_RECOVERY:-}
inject=${FLUX_SMOKE_INJECT:-}
source_port=${FLUX_SMOKE_PORT:-18081}
restore_port=${FLUX_SMOKE_RESTORE_PORT:-18082}
root=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$state_dir"
assets=$(realpath "$assets")
state_dir=$(realpath "$state_dir")
source_env="$state_dir/source.env"
restore_env="$state_dir/restore.env"
up_dir="$state_dir/upgrade"
up_env="$up_dir/source.env"
up_restore_env="$up_dir/restore.env"

fail() { echo "smoke_artifacts: $*" >&2; exit 1; }
case "$legs" in all|upgrade) ;; *) fail "FLUX_SMOKE_LEGS is 'all' or 'upgrade', not '$legs'" ;; esac
[ "$legs" = all ] || [ -n "$previous_assets" ] || fail "FLUX_SMOKE_LEGS=upgrade needs FLUX_SMOKE_PREVIOUS_ASSETS"
case "$inject" in ''|old-data) ;; *) fail "FLUX_SMOKE_INJECT is 'old-data' or empty, not '$inject'" ;; esac
# FLUX_SMOKE_WAIT: seconds `up --wait` allows (default 300; an emulated platform needs more).
wait_timeout=${FLUX_SMOKE_WAIT:-300}
step() { printf '\n== %s\n' "$*"; }
json_field() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2"; }
candidate_image=$(json_field "$assets/release.json" image)
# The database image a release pins: the official PostgreSQL image before v0.2.1, Flux's own database image from it on (F-042).
# The install folder of a release that ships flux.tar.gz, unpacked once into the state directory (scripts/release/unpack_release.sh).
unpacked() {
  local key
  key=$(printf '%s' "$1" | cksum | cut -d' ' -f1)
  [ -d "$state_dir/unpacked-$key" ] || sh "$root/scripts/release/unpack_release.sh" "$1" "$state_dir/unpacked-$key" >/dev/null
  printf '%s/flux' "$state_dir/unpacked-$key"
}
compose_file() { if [ -f "$1/compose.yaml" ]; then printf '%s' "$1/compose.yaml"; else printf '%s' "$(unpacked "$1")/docker/compose.yaml"; fi; }
runtime_file() { if [ -f "$1/compose.runtime.yaml" ]; then printf '%s' "$1/compose.runtime.yaml"; else printf '%s' "$(unpacked "$1")/docker/compose.runtime.yaml"; fi; }
env_template() { if [ -f "$1/env.example" ]; then printf '%s' "$1/env.example"; else printf '%s' "$(unpacked "$1")/docker/.env.example"; fi; }
db_image() {
  if [ -f "$1/compose.yaml" ]; then sed -n 's/^ *image: *\(\(postgres\|[^ ]*\/flux-database\)@sha256:[0-9a-f]*\).*/\1/p' "$1/compose.yaml"
  else sed -n 's/^FLUX_RELEASE_DATABASE_IMAGE=//p' "$(unpacked "$1")/docker/release.env"; fi
}
check_sums() { # in the current directory
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -c SHA256SUMS >/dev/null; else shasum -a 256 -c SHA256SUMS >/dev/null; fi
}

# The previous release is checked before anything starts: a refusal costs no image pull.
if [ -n "$previous_assets" ]; then
  [ -d "$previous_assets" ] || fail "FLUX_SMOKE_PREVIOUS_ASSETS is not a directory: $previous_assets"
  previous_assets=$(realpath "$previous_assets")
  for name in release.json SHA256SUMS; do
    [ -f "$previous_assets/$name" ] || fail "the previous release has no $name"
  done
  [ -f "$previous_assets/flux.tar.gz" ] || [ -f "$previous_assets/compose.yaml" ] || fail "the previous release has neither flux.tar.gz nor compose.yaml"
  ( cd "$previous_assets" && check_sums ) || fail "the previous release's assets do not match its SHA256SUMS"
  previous_image=$(json_field "$previous_assets/release.json" image)
  [ "$previous_image" != "$candidate_image" ] || fail "the previous release and the candidate pin the same image ($candidate_image); nothing would be upgraded"
  # Whether the previous release runs its agents in pi in its agent runtime: every release from v0.2.1 on (#1441), by the version its release.json
  # names. v0.2.0 also ships a compose.runtime.yaml, but its runtime runs only claude_code and codex and refuses FLUX_AGENT_RUNTIME=pi.
  previous_runs_pi=$(python3 -c 'import json, sys; sys.path.insert(0, sys.argv[1]); from release_versions import parse
key = parse(json.load(open(sys.argv[2]))["version"]); print("" if key is None else ("1" if key[:3] >= (0, 2, 1) else "0"))' "$root/scripts/release" "$previous_assets/release.json")
  [ -n "$previous_runs_pi" ] || fail "the previous release's release.json names no release version"
  [ -n "$(db_image "$previous_assets")" ] && [ -n "$(db_image "$assets")" ] || fail "a release pins no database image"
  # The database image may change between releases (v0.2.1 moves from the official Alpine image to Flux's own); its PostgreSQL major may
  # not, which INSTALL.md answers with a restore into a fresh installation. The data directory is checked on the new image below.
  [ "$(db_image "$previous_assets")" = "$(db_image "$assets")" ] ||
    echo "the database image changes: $(db_image "$previous_assets") -> $(db_image "$assets") (the PostgreSQL major must stay; checked after the upgrade)"
  # The candidate runs its agent runtime with pi (see the header), which needs the engine's kernel to have Yama ptrace_scope >= 1: read with the
  # candidate's own image, as smoke_runtime.sh does, so that a host without it is told so here and not by a runtime that never gets ready.
  scope=$(docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint cat "$candidate_image" /proc/sys/kernel/yama/ptrace_scope 2>/dev/null || true)
  case "$scope" in
    1|2|3) ;;
    *) echo "smoke_artifacts: this engine's kernel has no Yama ptrace_scope of 1 or higher (got '${scope:-none}'); the candidate's agent runtime would refuse to start. Use a Linux host with kernel.yama.ptrace_scope=1." >&2; exit 3 ;;
  esac
fi

# The agents' provider is a mock on the project's network (provider-mock.compose.yaml): the AI connection of the seeded data
# is an owner API key whose base URL is that service. Its image is the candidate's own Node, so no other image is pulled.
export FLUX_SMOKE_MOCK_IMAGE=$candidate_image FLUX_SMOKE_MOCK_FILE="$root/scripts/release/provider_mock.mjs"
provider_overlay="$root/scripts/release/provider-mock.compose.yaml"
provider_url=http://provider-mock:8091/v1
background_key="$state_dir/background.key"
inject_overlay="" # set while the candidate runs with the injected migration (Leg 3, FLUX_SMOKE_INJECT)
# A project has the provider mock exactly when its environment file names the background key file (make_env ... agents): the default
# install of Leg 1 has neither the settings nor the overlay.
agents_on() { [ -f "$1" ] && grep -q '^FLUX_BACKGROUND_KEY_HOST_FILE=.' "$1"; }
# The agent runtime's secrets of this run: its manager's and its one slot's (./flux makes them for an owner), passed in the environment of the
# candidate's Compose commands only.
runtime_manager_secret=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
runtime_slot_secret=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
dc() { # project, environment file, assets directory, then Compose arguments
  local project=$1 env_file=$2 dir=$3 files env_files=() runtime_env=() profiles=()
  files=(-f "$(compose_file "$3")")
  # The images of a release archive come from its docker/release.env, as ./flux exports them; the environment file comes second.
  if [ ! -f "$3/compose.yaml" ]; then env_files=(--env-file "$(unpacked "$3")/docker/release.env"); fi
  shift 3
  if agents_on "$env_file"; then files+=(-f "$provider_overlay"); fi
  if [ -n "$inject_overlay" ] && [ "$dir" = "$assets" ]; then files+=(-f "$inject_overlay"); fi
  # The candidate with agents runs its agent runtime with pi, as `./flux up` does (FLUX_AGENT_RUNTIME=pi, the `runtime` profile, the
  # archive's compose.runtime.yaml), and so does a previous release from v0.2.1 on, whose agents run only there (#1441, "Connect AI first"
  # otherwise). v0.2.0 ran its agents in the worker; its own runtime file runs claude_code and codex only and refuses pi, so it is not given it.
  if agents_on "$env_file" && { [ "$dir" = "$assets" ] || { [ "$dir" = "$previous_assets" ] && [ "$previous_runs_pi" = 1 ]; }; }; then
    files+=(-f "$(runtime_file "$dir")"); profiles=(--profile runtime)
    runtime_env=("FLUX_AGENT_RUNTIME=pi" "FLUX_RUNTIME_MANAGER_SECRET=$runtime_manager_secret" "FLUX_RUNTIME_SECRET_1=$runtime_slot_secret")
  fi
  env ${runtime_env[@]+"${runtime_env[@]}"} docker compose ${env_files[@]+"${env_files[@]}"} --env-file "$env_file" -p "$project" ${profiles[@]+"${profiles[@]}"} "${files[@]}" "$@"
}
down() { # project, environment file (the candidate's compose file names the same services as the previous one)
  if [ -f "$2" ]; then dc "$1" "$2" "$assets" down -v --remove-orphans >/dev/null 2>&1 || true; fi
}
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    for pair in "$source_project|$source_env" "$source_project|$up_env" "$restore_project|$restore_env" "$restore_project|$up_restore_env"; do
      if [ -f "${pair#*|}" ]; then
        echo "-- logs of ${pair%%|*} (${pair#*|})" >&2
        dc "${pair%%|*}" "${pair#*|}" "$assets" logs --no-color --tail 30 db migrate api worker >&2 2>&1 || true
        dc "${pair%%|*}" "${pair#*|}" "$assets" logs --no-color --tail 30 runtime-egress runtime-manager runtime-1 >&2 2>&1 || true
      fi
    done
  fi
  down "$restore_project" "$restore_env"; down "$restore_project" "$up_restore_env"
  down "$source_project" "$source_env"; down "$source_project" "$up_env"
  exit "$status"
}
trap cleanup EXIT

health() { curl --fail --show-error --silent "http://127.0.0.1:$1/api/v1/health"; }
schema_version() { health "$1" | sed -n 's/.*"schemaVersion":\([0-9][0-9]*\).*/\1/p'; }
sql() { # project, environment file, assets directory, statement
  dc "$1" "$2" "$3" exec -T db sh -c 'psql -X -tA -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"' sh "$4" </dev/null
}
ledger() { sql "$1" "$2" "$3" "SELECT string_agg(version::text, ',' ORDER BY version) FROM flux_schema_version"; }
# The database runs the candidate's database image (F-042: Debian with pg_search, also when the previous release ran the official
# Alpine image), and every B-tree index of the data it kept is intact under that image's collation (amcheck, in a transaction that
# is rolled back, so nothing is left behind).
database_check() { # project, environment file, assets directory
  sql "$1" "$2" "$3" "SELECT version()" | grep -q 'Debian' || fail "the database does not run the candidate's database image"
  [ "$(sql "$1" "$2" "$3" "SELECT current_setting('server_version_num')::int / 10000")" = "$(cat "$up_dir/major.before")" ] ||
    fail "the PostgreSQL major changed across the upgrade"
  [ "$(sql "$1" "$2" "$3" "SHOW shared_preload_libraries" | tr ',' '\n' | grep -cx 'pg_search')" = 1 ] || fail "pg_search is not preloaded"
  checked=$(sql "$1" "$2" "$3" "BEGIN; CREATE EXTENSION IF NOT EXISTS amcheck; SELECT count(bt_index_check(c.oid, true)) FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am a ON a.oid = c.relam JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE a.amname = 'btree' AND c.relkind = 'i' AND i.indisvalid AND c.relpersistence = 'p' AND n.nspname NOT IN ('pg_catalog', 'pg_toast'); ROLLBACK;" | grep -E '^[0-9]+$') \
    || fail "a B-tree index does not pass amcheck on the candidate's database image"
  echo "database: $(sql "$1" "$2" "$3" "SELECT version()" | cut -d, -f1); $checked B-tree indexes pass amcheck (heap included; partitioned parents are checked through their partitions)"
}
# #1552 (C-68): an upgraded database equals a fresh one. The candidate's own migrator builds a fresh database beside the upgraded one, in the
# same PostgreSQL, and app/packages/db/schema/snapshot.sql (tables, columns, constraints, indexes, functions, triggers, types, policies and
# extensions, one line each) must print the same lines for both. The scratch database is dropped again.
schema_compare() { # project, environment file, assets directory
  local fresh=flux_fresh_schema
  dc "$1" "$2" "$3" exec -T db sh -c 'psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DROP DATABASE IF EXISTS $1 WITH (FORCE)" -c "CREATE DATABASE $1"' sh "$fresh" </dev/null >/dev/null
  POSTGRES_DB=$fresh dc "$1" "$2" "$3" run --rm --no-deps migrate > "$up_dir/fresh-migrate.log" 2>&1 || { tail -n 20 "$up_dir/fresh-migrate.log" >&2; fail "the candidate's migrator did not build a fresh database"; }
  for database in "$fresh" upgraded; do
    dc "$1" "$2" "$3" exec -T db sh -c 'psql -X -tA -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$([ "$1" = upgraded ] && echo "$POSTGRES_DB" || echo "$1")"' sh "$database" \
      < "$root/app/packages/db/schema/snapshot.sql" > "$up_dir/schema.$database" || fail "the schema of the $database database could not be read"
  done
  dc "$1" "$2" "$3" exec -T db sh -c 'psql -X -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "DROP DATABASE IF EXISTS $1 WITH (FORCE)"' sh "$fresh" </dev/null >/dev/null || true
  if ! cmp -s "$up_dir/schema.$fresh" "$up_dir/schema.upgraded"; then
    diff "$up_dir/schema.$fresh" "$up_dir/schema.upgraded" | head -n 40 >&2 || true
    fail "the upgraded database's schema is not a fresh install's (< fresh, > upgraded)"
  fi
  echo "schema: the upgraded database equals a fresh install of the candidate, $(grep -c . "$up_dir/schema.upgraded") objects"
}
expected_ledger() { # the candidate's migration files, as the migrator numbers them
  ls "$root/app/packages/db/migrations" | sed -n 's/^\([0-9][0-9][0-9][0-9]\)_.*\.sql$/\1/p' | sort -n | sed 's/^0*//' | paste -sd, -
}
# Content tables compared across the upgrade: rows keep their previous columns (a migration may add a column or a
# constraint but must not change or drop a recorded value). Tables the previous release lacks are skipped. A column that a migration
# removes on purpose is listed in removed-columns.txt and left out (#1605); any other column that is gone after the upgrade fails by name.
content_tables="workspaces workspace_members projects project_grants project_materials project_material_versions project_conversations project_messages project_work_items project_decisions agents"
removed_columns() { # table: the quoted names of the columns of it that removed-columns.txt lists, comma separated (empty for none)
  sed -e 's/#.*//' "$root/scripts/release/removed-columns.txt" | awk -v t="$1" -v q="'" '$1 == t { printf "%s%s%s%s", (n++ ? "," : ""), q, $2, q }'
}
listed_removed() { sed -e 's/#.*//' "$root/scripts/release/removed-columns.txt" | awk 'NF'; }
# Each entry names a content table, a column, the candidate's migration that drops it, and why; a column cannot be listed in passing.
while read -r table column migration why; do
  case " $content_tables " in *" $table "*) ;; *) fail "removed-columns.txt lists $table.$column, but $table is not a compared content table" ;; esac
  [ -n "$why" ] && [[ $migration =~ ^[0-9]{4}$ ]] || fail "removed-columns.txt: '$table $column $migration' needs a four-digit migration and a reason"
  migration_file=$(ls "$root/app/packages/db/migrations/${migration}_"*.sql 2>/dev/null | head -n 1)
  [ -n "$migration_file" ] && grep -qiE "drop column( if exists)? \"?$column\"?([^a-z0-9_]|$)" "$migration_file" ||
    fail "removed-columns.txt lists $table.$column under migration $migration, which does not drop it"
done < <(listed_removed)
table_columns() { # project, environment file, assets directory, [tables: the content tables]
  local table columns removed
  for table in ${4:-$content_tables}; do
    removed=$(removed_columns "$table")
    columns=$(sql "$1" "$2" "$3" "SELECT string_agg(quote_literal(column_name), ',' ORDER BY column_name) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '$table'${removed:+ AND column_name NOT IN ($removed)}")
    if [ -n "$columns" ]; then printf '%s %s\n' "$table" "$columns"; fi
  done
}
# C-76 (#1669, migration 0121): a task's owners moved to project_work_owners, so the keys ownerUserId and ownerAgentId go out of a task's
# creation baseline (a recorded copy of what the task was made as); both sides of the comparison read a baseline without them.
table_snapshot() { # project, environment file, assets directory, file of "table columns" lines
  local table columns
  while read -r table columns; do
    sql "$1" "$2" "$3" "SELECT '$table:' || count(*) || ':' || md5(coalesce(string_agg(r::text, '|' ORDER BY r::text), '')) FROM (SELECT (SELECT jsonb_object_agg(key, CASE WHEN '$table' = 'project_work_items' AND key = 'creation_baseline' AND jsonb_typeof(value) = 'object' THEN value - 'ownerUserId' - 'ownerAgentId' ELSE value END) FROM jsonb_each(to_jsonb(t)) WHERE key IN ($columns)) AS r FROM $table t) s"
  done < "$4"
}
# C-75 (#1688, #1841): the map was removed after v0.2.2, and the candidate's upgrade (migration 0129) deletes what it held for good: the previous
# release's maps, thoughts, links between thoughts and citations are counted before it, and after it their tables are gone and no link from a
# task, page or decision points at a thought or a map. The counts are printed.
map_tables="sketches sketch_thoughts sketch_links message_references"
map_links() { sql "$1" "$2" "$3" "SELECT count(*) FROM project_object_links WHERE from_type IN ('thought', 'sketch') OR to_type IN ('thought', 'sketch')"; }
map_tables_left() { # the number of the map's tables a database still has
  sql "$1" "$2" "$3" "SELECT count(*) FROM information_schema.tables WHERE table_schema = current_schema() AND (table_name IN ('sketches', 'sketch_thoughts', 'sketch_links', 'message_references') OR left(table_name, 9) = 'map_live_')"
}
map_rows_line() { # the file of the map tables' "table:count:hash" lines
  awk -F: '{ n[$1] = $2 } END { printf "%d maps, %d thoughts, %d links between thoughts, %d citations of thoughts", n["sketches"], n["sketch_thoughts"], n["sketch_links"], n["message_references"] }' "$1"
}
volume_stamps() { docker volume inspect -f '{{.Name}} {{.CreatedAt}}' "$1_pgdata" "$1_files"; }
write_probe() { # project, environment file, assets directory, value: a file in the files volume
  dc "$1" "$2" "$3" run -T --rm --no-deps --entrypoint sh api -c 'printf %s "$1" > /data/files/restore-probe.txt' probe "$4"
}
check_probe() { # project, environment file, assets directory, value
  test "$(dc "$1" "$2" "$3" run -T --rm --no-deps --entrypoint cat api /data/files/restore-probe.txt)" = "$4"
  test "$(dc "$1" "$2" "$3" run -T --rm --no-deps --entrypoint stat api -c %u /data/files/restore-probe.txt)" != 0
}
paired_backup() { # project, environment file, assets directory, output directory: INSTALL.md's "Consistent backup"
  mkdir -p "$4"
  dc "$1" "$2" "$3" stop api worker
  dc "$1" "$2" "$3" exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > "$4/database.dump"
  dc "$1" "$2" "$3" run -T --rm --no-deps --entrypoint tar api -C /data/files -cf - . > "$4/files.tar"
  test -s "$4/database.dump"
  test -s "$4/files.tar"
  tar -tf "$4/files.tar" > "$4/files.list"
  grep -q 'restore-probe\.txt$' "$4/files.list"
}
restore_backup() { # project, environment file, assets directory, backup directory, port: INSTALL.md's restore
  dc "$1" "$2" "$3" config --quiet
  dc "$1" "$2" "$3" up -d --wait --wait-timeout "$wait_timeout" db
  dc "$1" "$2" "$3" exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --exit-on-error' < "$4/database.dump"
  dc "$1" "$2" "$3" run -T --rm --no-deps --entrypoint tar api -C /data/files -xf - < "$4/files.tar"
  dc "$1" "$2" "$3" up -d --wait --wait-timeout "$wait_timeout"
  health "$5" >/dev/null
}
# A migration that breaks the old data: it passes on an empty database (no message rows) and fails on a database that holds
# what a release wrote (#1241). It is mounted into the candidate's migrate service (the migrator reads its image's migrations
# directory), so no image is rebuilt. The migrator expects the highest file to be its image's FLUX_SCHEMA_VERSION, so the file takes
# the next number and the one compiled file that holds the constant is mounted as a copy of itself with the constant one higher.
make_injection() { # directory
  mkdir -p "$1"
  injected_number=$(( $(expected_ledger | tr ',' '\n' | tail -n 1) + 1 ))
  injected_file=$(printf '%04d_upgrade_check.sql' "$injected_number")
  printf -- '-- smoke_artifacts.sh: a migration that works on an empty database and breaks the data of a release.\nALTER TABLE project_messages ADD CONSTRAINT upgrade_check_no_messages CHECK (false);\n' > "$1/$injected_file"
  docker run --rm --entrypoint cat "$candidate_image" /app/packages/db/dist/index.js |
    sed "s/^export const FLUX_SCHEMA_VERSION = [0-9]*;/export const FLUX_SCHEMA_VERSION = $injected_number;/" > "$1/index.js"
  grep -q "^export const FLUX_SCHEMA_VERSION = $injected_number;" "$1/index.js" || fail "could not set the schema version of the injected migration"
  chmod 644 "$1/$injected_file" "$1/index.js"
  printf 'services:\n  migrate:\n    volumes:\n      - %s:/app/packages/db/migrations/%s:ro,z\n      - %s:/app/packages/db/dist/index.js:ro,z\n' "$1/$injected_file" "$injected_file" "$1/index.js" > "$1/compose.inject.yaml"
}
set_env() { # file, key, value: replaces the key's line or appends it (a value with no `#`)
  if grep -q "^$2=" "$1"; then sed "s#^$2=.*#$2=$3#" "$1" > "$1.edit" && mv "$1.edit" "$1"; else printf '%s=%s\n' "$2" "$3" >> "$1"; fi
  chmod 600 "$1"
}
make_env() { # template, destination, port, [agents]: INSTALL.md's values; with `agents` also the three switches of "Agents on your own AI key", on the provider mock
  python3 "$root/scripts/release/write_test_env.py" --source "$1" --destination "$2" --port "$3"
  if [ "${4:-}" = agents ]; then
    [ -f "$background_key" ] || { head -c 32 /dev/urandom > "$background_key"; chmod 644 "$background_key"; }
    set_env "$2" FLUX_PERSONAL_RUNS on
    set_env "$2" FLUX_AI_PRIVATE_TARGETS provider-mock
    set_env "$2" FLUX_BACKGROUND_KEY_HOST_FILE "$background_key"
    # The journeys search the old scan and picture by OCR (C-70); a release before it does not pass the setting to its services.
    set_env "$2" FLUX_FILE_OCR on
  fi
}
restore_env_from() { # source environment file, destination, port
  sed -e "s/^FLUX_PORT=.*/FLUX_PORT=$3/" -e "s#^FLUX_PUBLIC_ORIGIN=.*#FLUX_PUBLIC_ORIGIN=http://127.0.0.1:$3#" "$1" > "$2"
  chmod 600 "$2"
}

# ---------------------------------------------------------------------------------------------------------
if [ "$legs" = all ]; then
  step "Leg 1: clean install of the candidate, paired backup and restore"
  # The environment template is the release's own, filled in with the required values.
  make_env "$(env_template "$assets")" "$source_env" "$source_port"
  restore_env_from "$source_env" "$restore_env" "$restore_port"

  dc "$source_project" "$source_env" "$assets" config --quiet
  dc "$source_project" "$source_env" "$assets" pull
  dc "$source_project" "$source_env" "$assets" up -d --wait --wait-timeout "$wait_timeout"
  health "$source_port" >/dev/null
  echo "running: api $(dc "$source_project" "$source_env" "$assets" exec -T api uname -m), db $(dc "$source_project" "$source_env" "$assets" exec -T db uname -m)"
  FLUX_SETUP_TOKEN=$(sed -n 's/^FLUX_SETUP_TOKEN=//p' "$source_env") python3 "$root/scripts/release/smoke_data.py" seed --origin "http://127.0.0.1:$source_port" --state "$state_dir/account.json"
  # The database holds the account; this file in the files volume proves the paired archive too.
  probe=$(python3 -c 'import secrets; print(secrets.token_hex(16))')
  write_probe "$source_project" "$source_env" "$assets" "$probe"
  paired_backup "$source_project" "$source_env" "$assets" "$state_dir"
  restore_backup "$restore_project" "$restore_env" "$assets" "$state_dir" "$restore_port"
  python3 "$root/scripts/release/smoke_data.py" verify --origin "http://127.0.0.1:$restore_port" --state "$state_dir/account.json" --write
  check_probe "$restore_project" "$restore_env" "$assets" "$probe"
  echo 'Packaged clean install, backup and restore passed.'
fi

if [ -z "$previous_assets" ]; then
  echo 'Upgrade leg not run: FLUX_SMOKE_PREVIOUS_ASSETS is not set (the first release has no previous release).'
  exit 0
fi

# ---------------------------------------------------------------------------------------------------------
down "$restore_project" "$restore_env"
down "$source_project" "$source_env"
previous_version=$(json_field "$previous_assets/release.json" version)
candidate_version=$(json_field "$assets/release.json" version)
previous_digest=${previous_image##*@}
candidate_digest=${candidate_image##*@}
step "Leg 2: upgrade $previous_version ($previous_digest) to $candidate_version ($candidate_digest), then backup and restore"
mkdir -p "$up_dir"
make_env "$(env_template "$previous_assets")" "$up_env" "$source_port" agents
restore_env_from "$up_env" "$up_restore_env" "$restore_port"
candidate_ledger=$(expected_ledger)
[ -n "$candidate_ledger" ] || fail "no migration files found under app/packages/db/migrations"

echo "-- 1. the previous release, installed from its own assets"
dc "$source_project" "$up_env" "$previous_assets" config --quiet
dc "$source_project" "$up_env" "$previous_assets" pull
dc "$source_project" "$up_env" "$previous_assets" up -d --wait --wait-timeout "$wait_timeout"
health "$source_port" >/dev/null
FLUX_SETUP_TOKEN=$(sed -n 's/^FLUX_SETUP_TOKEN=//p' "$up_env") python3 "$root/scripts/release/smoke_data.py" seed --origin "http://127.0.0.1:$source_port" --state "$up_dir/account.json" --provider-url "$provider_url"
up_probe=$(python3 -c 'import secrets; print(secrets.token_hex(16))')
write_probe "$source_project" "$up_env" "$previous_assets" "$up_probe"
if [ -n "${FLUX_SMOKE_DUMP:-}" ]; then
  # The seeded database as the previous release wrote it (plain INSERTs, no owners): a fixture of app/tests/app/released-databases.test.ts.
  mkdir -p "$(dirname "$FLUX_SMOKE_DUMP")"
  dc "$source_project" "$up_env" "$previous_assets" exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges --inserts' |
    grep -v '^\\' | gzip -9n > "$FLUX_SMOKE_DUMP"
  echo "dumped the seeded database of $previous_version to $FLUX_SMOKE_DUMP ($(wc -c < "$FLUX_SMOKE_DUMP") bytes)"
fi
# The post-upgrade journeys seed what v0.2.1's API writes; an older release (v0.2.0) is upgraded and read back by smoke_data.py only.
journeys=""
if [ "$(schema_version "$source_port")" -ge 95 ]; then
  python3 "$root/scripts/release/smoke_journeys.py" seed --origin "http://127.0.0.1:$source_port" --account "$up_dir/account.json" --state "$up_dir/journeys.json"
  journeys=1
else
  echo "post-upgrade journeys not seeded: $(json_field "$previous_assets/release.json" version) is older than v0.2.1 (schema 95)"
fi
schema_before=$(schema_version "$source_port")
ledger "$source_project" "$up_env" "$previous_assets" | tr ',' '\n' > "$up_dir/ledger.before"
table_columns "$source_project" "$up_env" "$previous_assets" > "$up_dir/columns"
[ "$(grep -c . "$up_dir/columns")" -ge 5 ] || fail "fewer than five content tables found in the previous release"
echo "previous release: schemaVersion $schema_before, $(grep -c . "$up_dir/ledger.before") ledger rows, $(grep -c . "$up_dir/columns") content tables compared"

echo "-- 2. paired backup with the previous release's files, then stop its writers"
paired_backup "$source_project" "$up_env" "$previous_assets" "$up_dir/backup-previous"
dc "$source_project" "$up_env" "$previous_assets" up -d --wait --wait-timeout "$wait_timeout"
dc "$source_project" "$up_env" "$previous_assets" stop api worker
table_snapshot "$source_project" "$up_env" "$previous_assets" "$up_dir/columns" > "$up_dir/tables.before"
table_columns "$source_project" "$up_env" "$previous_assets" "$map_tables" > "$up_dir/map-columns"
table_snapshot "$source_project" "$up_env" "$previous_assets" "$up_dir/map-columns" > "$up_dir/map.before"
map_links "$source_project" "$up_env" "$previous_assets" > "$up_dir/map-links.before"
volume_stamps "$source_project" > "$up_dir/volumes.before"
sql "$source_project" "$up_env" "$previous_assets" "SELECT current_setting('server_version_num')::int / 10000" > "$up_dir/major.before"

echo "-- 3. pull and start the candidate with the same environment file and project"
if [ -n "$inject" ]; then
  echo "NEGATIVE CONTROL: the candidate carries a migration that breaks the old data; this leg must fail"
  make_injection "$up_dir/injected"; inject_overlay="$up_dir/injected/compose.inject.yaml"
fi
started=$(date +%s)
dc "$source_project" "$up_env" "$assets" config --quiet
dc "$source_project" "$up_env" "$assets" pull
if [ -n "$inject" ]; then
  # The negative control: this upgrade must stop at the injected migration, and the leg ends here, failed, saying why.
  if dc "$source_project" "$up_env" "$assets" up -d --wait --wait-timeout "$wait_timeout" > "$up_dir/inject.out" 2>&1; then
    fail "NEGATIVE CONTROL FAILED: the upgrade with a migration that breaks the old data succeeded"
  fi
  tail -n 4 "$up_dir/inject.out"
  migrate_log=$(docker logs "$(docker ps -aq --filter "label=com.docker.compose.project=$source_project" --filter "label=com.docker.compose.service=migrate" | head -n 1)" 2>&1 || true)
  printf '%s\n' "$migrate_log" | tail -n 6
  printf '%s' "$migrate_log" | grep -q 'upgrade_check_no_messages' || fail "the upgrade stopped, but not at the injected migration"
  fail "the upgrade stopped at the injected migration $injected_file (the negative control: this leg is meant to fail)"
fi
dc "$source_project" "$up_env" "$assets" up -d --wait --wait-timeout "$wait_timeout"
downtime=$(( $(date +%s) - started ))
dc "$source_project" "$up_env" "$assets" ps

echo "-- 4. data and migrations survived"
[ "$(docker inspect -f '{{.State.ExitCode}}' "$(dc "$source_project" "$up_env" "$assets" ps -aq migrate)")" = 0 ] || fail "the migrate service did not exit 0"
schema_after=$(schema_version "$source_port")
[ -n "$schema_after" ] && [ "$schema_after" -ge "$schema_before" ] || fail "schemaVersion went from $schema_before to '${schema_after:-none}'"
dc "$source_project" "$up_env" "$assets" stop api worker
ledger_after=$(ledger "$source_project" "$up_env" "$assets")
[ "$ledger_after" = "$candidate_ledger" ] || fail "the ledger after the upgrade ($ledger_after) is not the candidate's migration files ($candidate_ledger)"
printf '%s\n' "$ledger_after" | tr ',' '\n' > "$up_dir/ledger.after"
[ -z "$(comm -23 <(sort "$up_dir/ledger.before") <(sort "$up_dir/ledger.after"))" ] || fail "a ledger row of the previous release is gone"
while read -r table columns; do
  gone=$(sql "$source_project" "$up_env" "$assets" "SELECT string_agg(c, ', ') FROM unnest(ARRAY[$columns]) c WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = '$table' AND column_name = c)")
  [ -z "$gone" ] || fail "the upgrade dropped $table.{$gone}: a column removed on purpose is listed in scripts/release/removed-columns.txt (#1605)"
done < "$up_dir/columns"
# A listed column is left out of the comparison only because the upgrade drops it: one still there would change unseen.
while read -r table column _; do
  [ "$(sql "$source_project" "$up_env" "$assets" "SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '$table' AND column_name = '$column'")" = 0 ] ||
    fail "$table.$column is listed in scripts/release/removed-columns.txt but is still there after the upgrade"
done < <(listed_removed)
table_snapshot "$source_project" "$up_env" "$assets" "$up_dir/columns" > "$up_dir/tables.after"
cmp "$up_dir/tables.before" "$up_dir/tables.after" || { diff "$up_dir/tables.before" "$up_dir/tables.after" >&2 || true; fail "content rows changed across the upgrade"; }
[ "$(map_tables_left "$source_project" "$up_env" "$assets")" = 0 ] || fail "the upgrade left a table of the removed map (C-75, #1841): it deletes them"
[ "$(map_links "$source_project" "$up_env" "$assets")" = 0 ] || fail "a link from a task, page or decision to a thought or a map is left after the upgrade (C-75, #1841)"
echo "map deleted by the upgrade (C-75, #1841): its tables are gone with $(map_rows_line "$up_dir/map.before") and $(cat "$up_dir/map-links.before") links from tasks, pages and decisions to thoughts"
[ "$(volume_stamps "$source_project")" = "$(cat "$up_dir/volumes.before")" ] || fail "a volume was recreated by the upgrade"
database_check "$source_project" "$up_env" "$assets"
schema_compare "$source_project" "$up_env" "$assets"
dc "$source_project" "$up_env" "$assets" up -d --wait --wait-timeout "$wait_timeout"
health "$source_port" >/dev/null
python3 "$root/scripts/release/smoke_data.py" verify --origin "http://127.0.0.1:$source_port" --state "$up_dir/account.json" --write
check_probe "$source_project" "$up_env" "$assets" "$up_probe"
if [ -n "$journeys" ]; then
  journeys_dir=${FLUX_SMOKE_JOURNEYS_DIR:-$up_dir/journeys}
  mkdir -p "$journeys_dir"
  python3 "$root/scripts/release/smoke_journeys.py" exercise --ocr --origin "http://127.0.0.1:$source_port" --account "$up_dir/account.json" \
    --state "$up_dir/journeys.json" --report "$journeys_dir/release-install.json" || fail "a feature does not work on the upgraded data (journeys above)"
  bash "$root/scripts/release/journeys_browser.sh" "http://127.0.0.1:$source_port" "$up_dir" "$journeys_dir/release-install-shots" ||
    fail "a main screen does not open on the upgraded data (browser pass above)"
fi
echo "upgrade: schemaVersion $schema_before -> $schema_after; ledger $(grep -c . "$up_dir/ledger.before") -> $(grep -c . "$up_dir/ledger.after") rows (+$(( $(grep -c . "$up_dir/ledger.after") - $(grep -c . "$up_dir/ledger.before") ))); $(grep -c . "$up_dir/tables.after") content tables identical; downtime from stopping the writers to healthy $downtime s"

echo "-- 5. paired backup of the upgraded installation, restored with the candidate's files"
paired_backup "$source_project" "$up_env" "$assets" "$up_dir/backup-upgraded"
down "$source_project" "$up_env"
restore_backup "$restore_project" "$up_restore_env" "$assets" "$up_dir/backup-upgraded" "$restore_port"
python3 "$root/scripts/release/smoke_data.py" verify --origin "http://127.0.0.1:$restore_port" --state "$up_dir/account.json"
check_probe "$restore_project" "$up_restore_env" "$assets" "$up_probe"
[ "$(ledger "$restore_project" "$up_restore_env" "$assets")" = "$candidate_ledger" ] || fail "the restored upgraded installation has another ledger"
down "$restore_project" "$up_restore_env"

echo "-- 6. recovery path: the pre-upgrade backup with the previous release's files, then the upgrade"
restore_backup "$restore_project" "$up_restore_env" "$previous_assets" "$up_dir/backup-previous" "$restore_port"
python3 "$root/scripts/release/smoke_data.py" verify --origin "http://127.0.0.1:$restore_port" --state "$up_dir/account.json"
check_probe "$restore_project" "$up_restore_env" "$previous_assets" "$up_probe"
[ "$(schema_version "$restore_port")" = "$schema_before" ] || fail "the restored previous release reports another schemaVersion"
dc "$restore_project" "$up_restore_env" "$previous_assets" stop api worker
dc "$restore_project" "$up_restore_env" "$assets" config --quiet
dc "$restore_project" "$up_restore_env" "$assets" up -d --wait --wait-timeout "$wait_timeout"
[ "$(schema_version "$restore_port")" = "$schema_after" ] || fail "the restored installation did not reach schemaVersion $schema_after"
[ "$(ledger "$restore_project" "$up_restore_env" "$assets")" = "$candidate_ledger" ] || fail "the restored and upgraded installation has another ledger"
python3 "$root/scripts/release/smoke_data.py" verify --origin "http://127.0.0.1:$restore_port" --state "$up_dir/account.json" --write
check_probe "$restore_project" "$up_restore_env" "$assets" "$up_probe"

if [ -n "$recovery" ]; then
  echo "-- 7. a migration that breaks the old data: the upgrade stops, and the paired backup of the previous release restores"
  make_injection "$up_dir/broken"
  down "$restore_project" "$up_restore_env"
  restore_backup "$restore_project" "$up_restore_env" "$previous_assets" "$up_dir/backup-previous" "$restore_port"
  python3 "$root/scripts/release/smoke_data.py" verify --origin "http://127.0.0.1:$restore_port" --state "$up_dir/account.json"
  paired_backup "$restore_project" "$up_restore_env" "$previous_assets" "$up_dir/backup-before-break"
  inject_overlay="$up_dir/broken/compose.inject.yaml"
  dc "$restore_project" "$up_restore_env" "$assets" config --quiet
  if dc "$restore_project" "$up_restore_env" "$assets" up -d --wait --wait-timeout "$wait_timeout" > "$up_dir/break.out" 2>&1; then
    fail "the upgrade with a migration that breaks the old data succeeded"
  fi
  tail -n 3 "$up_dir/break.out"
  [ "$(docker inspect -f '{{.State.ExitCode}}' "$(dc "$restore_project" "$up_restore_env" "$assets" ps -aq migrate)")" != 0 ] || fail "the migrate service exited 0 with a broken migration"
  # The log is read into a variable before grep -q: under pipefail grep's early exit would make the writer's SIGPIPE fail the pipeline, whatever it says.
  migrate_log=$(dc "$restore_project" "$up_restore_env" "$assets" logs --no-color migrate 2>&1) || fail "the migrate service's log could not be read"
  printf '%s\n' "$migrate_log" | grep -q 'upgrade_check_no_messages' || { printf '%s\n' "$migrate_log" | tail -n 20 >&2; fail "the migrate service did not name the failing migration"; }
  [ -z "$(dc "$restore_project" "$up_restore_env" "$assets" ps -q --status running api worker)" ] || fail "API or worker run after a failed migration"
  if health "$restore_port" >/dev/null 2>&1; then fail "the instance answers after a failed migration"; fi
  case ",$(ledger "$restore_project" "$up_restore_env" "$assets")," in *,"$injected_number",*) fail "the failed migration is in the ledger" ;; esac
  echo "the broken migration $injected_file stopped the upgrade: migrate failed naming it, API and worker did not start, the ledger lacks $injected_number"
  inject_overlay=""
  down "$restore_project" "$up_restore_env"
  restore_backup "$restore_project" "$up_restore_env" "$previous_assets" "$up_dir/backup-before-break" "$restore_port"
  [ "$(schema_version "$restore_port")" = "$schema_before" ] || fail "the restored previous release reports another schemaVersion"
  python3 "$root/scripts/release/smoke_data.py" verify --origin "http://127.0.0.1:$restore_port" --state "$up_dir/account.json" --write
  check_probe "$restore_project" "$up_restore_env" "$previous_assets" "$up_probe"
  echo "restored from the backup taken before the failed upgrade: $previous_version reads back and accepts new work"
fi

echo "Packaged upgrade $previous_version ($previous_digest) to $candidate_version ($candidate_digest), backup and restore passed."
