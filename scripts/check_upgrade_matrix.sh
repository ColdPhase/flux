#!/usr/bin/env bash
# Upgrade matrix (#1241): an instance installed from ANY release from v0.2.0 on upgrades to this candidate, and every release proves it.
# In Docker, on throwaway Compose projects, volumes and ports; it publishes nothing and never touches another project.
#
#   scripts/check_upgrade_matrix.sh
#
# 1. The released migrations are byte-identical to their tags (scripts/release/check_released_migrations.py).
# 2. For every published release from v0.2.0 on (gh release list; v0.1 is not upgraded, #1176) before the candidate:
#      a. RELEASE INSTALLATION: the release's own assets are downloaded and checked against SHA256SUMS, the release is installed
#         from them (its Compose file and settings template, from flux.tar.gz from v0.2.1 on; its images by digest), seeded through its API (scripts/release/smoke_data.py:
#         people and a guest, spaces with an encrypted one, threads, direct messages, files, wiki history, a map, tasks with due dates
#         and waits, notification settings, a second device, an AI connection with an API key, an agent with memory and schedules and a
#         completed run, on a provider mock), backed up, and upgraded to the candidate by the release guide's steps. Then everything
#         is read back, the second device's session still works, the encrypted space unlocks, a schedule's next times lie ahead and
#         the instance accepts new work, including a new agent run on the mock: the candidate runs it in pi in its agent runtime, the
#         only place an agent on an API key runs from v0.2.1 on (#1441), through the worker's model gateway to the mock. The upgraded instance and the pre-upgrade backup are
#         restored into fresh volumes (scripts/release/smoke_artifacts.sh, leg 2).
#      b. SOURCE CHECKOUT: the release's source tree is started with ./flux up (an exact apk pin of that tree that Alpine no longer serves is
#         first moved to the version it serves now, printed as OLD TREE EDITED and named in the result), seeded the same way, replaced by the candidate's tree,
#         and moved with ./flux upgrade -y (FLUX_AGENT_RUNTIME=pi, so the candidate's runtime starts); everything is read back and written to
#         again, a new agent run included.
#    In both legs, from v0.2.1 on, the post-upgrade journeys then use every feature on the OLD rows the release wrote, through the API and a
#    browser pass over the main screens (scripts/release/smoke_journeys.py, journeys_browser.sh; their reports and screenshots go to
#    FLUX_MATRIX_JOURNEYS_DIR/<tag>/ when it is set).
#    Each release goes straight to the candidate, so every release but the newest also proves that versions can be skipped.
# 3. A migration that breaks old data is added to the candidate: against the oldest release the upgrade must stop, API and worker must
#    not start, and the paired backup taken with the old files must restore into fresh volumes and read back (smoke_artifacts.sh leg 3).
#
# The candidate is the working tree (committed or not), built into its application, database and agent-runtime images and pushed by digest to
# a throwaway registry on 127.0.0.1 and rendered into release assets by prepare_assets.py, as dry_run.sh does, or the assets that
# FLUX_MATRIX_CANDIDATE_ASSETS names (the release workflow's own `release-assets`, whose images are on ghcr.io). The agent runtime needs a
# host with kernel.yama.ptrace_scope >= 1 (smoke_artifacts.sh says so when it is missing).
#
# Negative controls (each makes the check fail; run with FLUX_MATRIX_CONTROL=<name>, the run succeeds only when the check refuses):
#   edited-migration   a released migration file is changed in a copy of the tree: check_released_migrations.py must refuse it.
#   old-data           a migration that works on an empty database and fails on the data of a release is added to the candidate:
#                      the upgrade must fail at the migration (smoke_artifacts.sh with FLUX_SMOKE_INJECT=old-data).
#
# Environment:
#   FLUX_MATRIX_PORT=25800          registry on +9; installations +1 and +2 (one after another); source checkouts +3 to +5
#   FLUX_MATRIX_PROJECT=fluxupg<pid>  prefix of the Compose projects, the registry container and the images of the source checkouts
#   FLUX_MATRIX_ONLY="v0.2.0 ..."   only these releases (default every published release from v0.2.0 on before the candidate)
#   FLUX_MATRIX_RELEASES_DIR=DIR    DIR/<tag>/ holds the release's downloaded assets (default: gh release download)
#   FLUX_MATRIX_CANDIDATE_ASSETS=DIR, FLUX_MATRIX_VERSION=vX.Y.Z   the candidate's assets, and its version when it is built here
#   FLUX_MATRIX_SOURCE=0            skip the source-checkout legs; FLUX_MATRIX_RELEASE_INSTALL=0 skips the release-installation legs.
#                                   A skipped leg is listed as SKIPPED in the result and the run says it is not the full matrix; it never
#                                   writes FLUX_MATRIX_TESTED_FILE, so a release cannot claim an upgrade that was not tested.
#   FLUX_MATRIX_TESTED_FILE=FILE    on success, the releases that were tested, space separated (the release notes say them)
#   FLUX_MATRIX_DUMP_DIR=DIR        also writes each release's seeded database as DIR/<tag>.sql.gz (the fixtures of
#                                   app/tests/app/released-databases.test.ts)
# Run it alone (concurrent Docker suites time out), through the slot limiter on a shared host. Needs docker with Compose, python3, git, gh.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
base=${FLUX_MATRIX_PORT:-25800}
run_id=${FLUX_MATRIX_PROJECT:-fluxupg$$}
control=${FLUX_MATRIX_CONTROL:-}
only=${FLUX_MATRIX_ONLY:-}
registry_port=$((base + 9))
registry="$run_id-registry"
step() { printf '\n== %s\n' "$*"; }
fail() { echo "check_upgrade_matrix: $*" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
case "$control" in ''|edited-migration|old-data) ;; *) fail "FLUX_MATRIX_CONTROL is 'edited-migration' or 'old-data', not '$control'" ;; esac
work=$(mktemp -d "${TMPDIR:-/tmp}/flux-upgrade-matrix.XXXXXX")
# The AI key files ./flux up makes (#1438) stay in this run's own state directory, removed with it.
export XDG_STATE_HOME="$work/state"
work=$(cd "$work" && pwd -P)
results="$work/results"
: > "$results"
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    # A failed run says what its API and worker last logged (the busy notification jobs left out), whichever leg it was in.
    for container in $(docker ps -aq --filter "name=$run_id-" --filter label=com.docker.compose.service=worker 2>/dev/null); do
      echo "-- worker log of $(docker inspect --format '{{.Name}}' "$container") (last 60 lines)" >&2
      docker logs --timestamps --tail 400 "$container" 2>&1 | grep -v 'notification.generate' | tail -60 | cut -c1-400 >&2 || true
    done
  fi
  for checkout in "$work"/src-*; do
    [ -x "$checkout/flux" ] && [ -f "$checkout/docker/.env" ] && "$checkout/flux" clean -y >/dev/null 2>&1 || true
  done
  docker ps -aq --filter "name=$run_id-" | xargs -r docker rm -fv >/dev/null 2>&1 || true
  # Every project of this run that still has a container, a volume or a network (a project whose containers are gone can keep the others).
  # Each is named "$run_id-<part>": the dash keeps the run `fluxupg12` from taking the projects of a concurrent run `fluxupg123` (#1638).
  for project in $( { docker ps -a --format '{{.Label "com.docker.compose.project"}}'; docker volume ls --format '{{.Label "com.docker.compose.project"}}'
      docker network ls --format '{{.Label "com.docker.compose.project"}}'; } | grep "^$run_id-" | sort -u); do
    docker ps -aq --filter "label=com.docker.compose.project=$project" | xargs -r docker rm -fv >/dev/null 2>&1 || true
    docker volume ls -q --filter "label=com.docker.compose.project=$project" | xargs -r docker volume rm -f >/dev/null 2>&1 || true
    docker network ls -q --filter "label=com.docker.compose.project=$project" | xargs -r docker network rm >/dev/null 2>&1 || true
  done
  docker rm -f "$registry" >/dev/null 2>&1 || true
  docker image rm -f "127.0.0.1:$registry_port/flux:matrix" "127.0.0.1:$registry_port/flux-database:matrix" "127.0.0.1:$registry_port/flux-agent-runtime:matrix" >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT HUP INT TERM

step "Preflight"
docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable (this check never restarts it)"
docker compose version >/dev/null
echo "Docker $(docker info --format '{{.ServerVersion}}'); candidate: $(git -C "$root" rev-parse --short HEAD)$([ -z "$(git -C "$root" status --porcelain)" ] || echo ' + uncommitted changes (the working tree is the candidate)')"

step "1. Released migrations are byte-identical to their release tags"
if [ "$control" = edited-migration ]; then
  mkdir "$work/edited"
  cp "$root"/app/packages/db/migrations/*.sql "$work/edited/"
  first=$(ls "$work/edited" | head -n 1)
  printf -- '-- edited after release\n' >> "$work/edited/$first"
  if python3 "$root/scripts/release/check_released_migrations.py" --tree "$work/edited" > "$work/control.out" 2>&1; then
    cat "$work/control.out"; fail "NEGATIVE CONTROL FAILED: an edited released migration ($first) was accepted"
  fi
  cat "$work/control.out"
  grep -q "$first differs from the file of" "$work/control.out" || fail "the refusal does not name the edited file"
  echo "NEGATIVE CONTROL PASSED: the edited released migration $first was refused"
  exit 0
fi
python3 "$root/scripts/release/check_released_migrations.py"

step "2. The releases to upgrade from"
mkdir -p "$work/releases"
if [ -n "${FLUX_MATRIX_CANDIDATE_ASSETS:-}" ]; then
  candidate_assets=$(cd "$FLUX_MATRIX_CANDIDATE_ASSETS" && pwd -P)
  candidate_version=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$candidate_assets/release.json")
else
  candidate_assets=""
  candidate_version=${FLUX_MATRIX_VERSION:-}
fi
if [ -n "${FLUX_MATRIX_RELEASES_DIR:-}" ]; then
  published=$(ls "$FLUX_MATRIX_RELEASES_DIR" | python3 -c 'import json,sys; print(json.dumps([{"tagName": l.strip(), "isDraft": False} for l in sys.stdin if l.strip()]))')
else
  published=$(gh release list --limit 200 --json tagName,isDraft)
fi
printf '%s' "$published" > "$work/published.json"
[ -n "$candidate_version" ] || candidate_version=$(python3 "$root/scripts/release/release_versions.py" next --releases "$work/published.json")
releases=$(python3 "$root/scripts/release/release_versions.py" from --candidate "$candidate_version" --releases "$work/published.json")
if [ -n "$only" ]; then
  filtered=""
  for tag in $releases; do case " $only " in *" $tag "*) filtered="$filtered $tag" ;; esac; done
  releases=$filtered
fi
releases=$(printf '%s\n' $releases)
[ -n "$releases" ] || { echo "No release from v0.2.0 on comes before $candidate_version: nothing to upgrade from."; exit 0; }
oldest=$(printf '%s\n' "$releases" | head -n 1)
echo "candidate $candidate_version upgrades from: $(printf '%s ' $releases)(oldest: $oldest; every one goes straight to the candidate)"

for tag in $releases; do
  dir="$work/releases/$tag"
  if [ -n "${FLUX_MATRIX_RELEASES_DIR:-}" ]; then cp -r "$FLUX_MATRIX_RELEASES_DIR/$tag" "$dir"; else mkdir "$dir"; gh release download "$tag" --dir "$dir" >/dev/null; fi
  ( cd "$dir" && sha256 -c SHA256SUMS >/dev/null ) || fail "$tag's assets do not match its SHA256SUMS"
  echo "$tag: $(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["source_sha"][:9], d["image"].split("@")[1][:19])' "$dir/release.json")"
done

if [ -z "$candidate_assets" ]; then
  step "The candidate: the image built from this tree, pushed by digest to a throwaway registry, rendered into release assets"
  docker run -d --name "$registry" -p "127.0.0.1:$registry_port:5000" registry:2 >/dev/null
  for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:$registry_port/v2/" >/dev/null 2>&1 && break; sleep 1; done
  mkdir "$work/candidate-src"
  (cd "$root" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf -) | (cd "$work/candidate-src" && tar -xf -)
  sha=$(git -C "$root" rev-parse HEAD)
  platform="linux/$(docker version --format '{{.Server.Arch}}')"
  ( cd "$work/candidate-src" && docker buildx build --platform "$platform" --target runtime -f docker/Dockerfile \
      --label "org.opencontainers.image.revision=$sha" --label "org.opencontainers.image.version=$candidate_version" \
      -t "127.0.0.1:$registry_port/flux:matrix" --load --progress plain app ) > "$work/build.log" 2>&1 || { tail -n 40 "$work/build.log"; fail "the candidate image did not build"; }
  docker push "127.0.0.1:$registry_port/flux:matrix" > "$work/push.log" 2>&1 || { cat "$work/push.log"; fail "push to the throwaway registry failed"; }
  digest=$(curl -fsSI -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "http://127.0.0.1:$registry_port/v2/flux/manifests/matrix" | tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: *//p')
  [ -n "$digest" ] || fail "the registry did not report the candidate's digest"
  # The candidate's database image (F-042), built from this tree like the release builds it: an upgrade from a release before v0.2.1
  # also switches the database from the official Alpine image to it.
  ( cd "$work/candidate-src" && docker buildx build --platform "$platform" -f docker/database/Dockerfile \
      --label "org.opencontainers.image.revision=$sha" --label "org.opencontainers.image.version=$candidate_version" \
      -t "127.0.0.1:$registry_port/flux-database:matrix" --load --progress plain docker/database ) > "$work/build-database.log" 2>&1 \
    || { tail -n 40 "$work/build-database.log"; fail "the candidate's database image did not build"; }
  docker push "127.0.0.1:$registry_port/flux-database:matrix" > "$work/push-database.log" 2>&1 || { cat "$work/push-database.log"; fail "push of the database image failed"; }
  database_digest=$(curl -fsSI -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "http://127.0.0.1:$registry_port/v2/flux-database/manifests/matrix" | tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: *//p')
  [ -n "$database_digest" ] || fail "the registry did not report the database image's digest"
  # The candidate's agent-runtime image, built from this tree like the release builds it (target agent-runtime-release): every agent on an API
  # key runs in pi in it (#1441), so the new agent run after each upgrade goes through the runtime of the candidate, not a release's.
  ( cd "$work/candidate-src" && docker buildx build --platform "$platform" --target agent-runtime-release -f docker/Dockerfile \
      --label "org.opencontainers.image.revision=$sha" --label "org.opencontainers.image.version=$candidate_version" \
      -t "127.0.0.1:$registry_port/flux-agent-runtime:matrix" --load --progress plain app ) > "$work/build-runtime.log" 2>&1 \
    || { tail -n 40 "$work/build-runtime.log"; fail "the candidate's agent-runtime image did not build"; }
  docker push "127.0.0.1:$registry_port/flux-agent-runtime:matrix" > "$work/push-runtime.log" 2>&1 || { cat "$work/push-runtime.log"; fail "push of the agent-runtime image failed"; }
  runtime_digest=$(curl -fsSI -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "http://127.0.0.1:$registry_port/v2/flux-agent-runtime/manifests/matrix" | tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: *//p')
  [ -n "$runtime_digest" ] || fail "the registry did not report the agent-runtime image's digest"
  # The SBOMs are not under test: the newest release's stand in, so that the asset set renders
  # (a release before v0.2.1 has no database SBOM: its application SBOM stands in).
  newest=$(printf '%s\n' "$releases" | tail -n 1)
  database_sbom="$work/releases/$newest/sbom-database.spdx.json"
  [ -f "$database_sbom" ] || database_sbom="$work/releases/$newest/sbom.spdx.json"
  ( cd "$work/candidate-src" && python3 scripts/release/prepare_assets.py --version "$candidate_version" --source-sha "$sha" --digest "$digest" \
      --sbom "$work/releases/$newest/sbom.spdx.json" --runtime-digest "$runtime_digest" \
      --runtime-sbom "$work/releases/$newest/sbom-agent-runtime.spdx.json" --database-digest "$database_digest" --database-sbom "$database_sbom" \
      --source . --registry "127.0.0.1:$registry_port" --destination "$work/candidate-assets" ) > "$work/prepare.log" 2>&1 ||
    { cat "$work/prepare.log"; fail "the candidate's release assets did not render"; }
  candidate_assets="$work/candidate-assets"
  echo "candidate image $digest, database image $database_digest, agent-runtime image $runtime_digest"
fi

record() { echo "$1" >> "$results"; }

if [ "$control" = old-data ]; then
  step "NEGATIVE CONTROL: a migration that breaks old data is part of the candidate; the upgrade from $oldest must fail"
  mkdir -p "$work/state-control"
  if FLUX_SMOKE_LEGS=upgrade FLUX_SMOKE_INJECT=old-data FLUX_SMOKE_PREVIOUS_ASSETS="$work/releases/$oldest" FLUX_SMOKE_PORT=$((base + 1)) FLUX_SMOKE_RESTORE_PORT=$((base + 2)) \
      bash "$root/scripts/release/smoke_artifacts.sh" "$candidate_assets" "$work/state-control" "$run_id-ctl" "$run_id-ctr" > "$work/control.out" 2>&1; then
    tail -n 20 "$work/control.out"; fail "NEGATIVE CONTROL FAILED: the upgrade with a migration that breaks the old data succeeded"
  fi
  grep -q 'the upgrade stopped at the injected migration' "$work/control.out" || { tail -n 40 "$work/control.out"; fail "the control failed for another reason than the injected migration"; }
  grep -B3 -A1 'upgrade_check_no_messages' "$work/control.out" | head -n 12
  echo "NEGATIVE CONTROL PASSED: the migration that breaks old data stopped the upgrade from $oldest"
  exit 0
fi

n=0
skipped=""
for tag in $releases; do
  n=$((n + 1))
  if [ "${FLUX_MATRIX_RELEASE_INSTALL:-1}" != 0 ]; then
    step "$tag -> $candidate_version: release installation (own assets, image by digest), seed, upgrade, read back, write, backup and restore"
    mkdir -p "$work/state-$tag"
    recovery=""
    [ "$tag" != "$oldest" ] || recovery=1
    if [ -n "${FLUX_MATRIX_DUMP_DIR:-}" ]; then
      mkdir -p "$FLUX_MATRIX_DUMP_DIR"
      dump_dir=$(cd "$FLUX_MATRIX_DUMP_DIR" && pwd -P)
      export FLUX_SMOKE_DUMP="$dump_dir/$tag.sql.gz"
    fi
    started=$(date +%s)
    [ -z "${FLUX_MATRIX_JOURNEYS_DIR:-}" ] || export FLUX_SMOKE_JOURNEYS_DIR="$FLUX_MATRIX_JOURNEYS_DIR/$tag"
    FLUX_SMOKE_LEGS=upgrade FLUX_SMOKE_RECOVERY=$recovery FLUX_SMOKE_PREVIOUS_ASSETS="$work/releases/$tag" \
      FLUX_SMOKE_PORT=$((base + 1)) FLUX_SMOKE_RESTORE_PORT=$((base + 2)) \
      bash "$root/scripts/release/smoke_artifacts.sh" "$candidate_assets" "$work/state-$tag" "$run_id-i$n" "$run_id-r$n" | tee "$work/install-$tag.out"
    unset FLUX_SMOKE_DUMP FLUX_SMOKE_JOURNEYS_DIR
    record "$tag -> $candidate_version  release installation  PASS  $(( $(date +%s) - started )) s$([ -z "$recovery" ] || echo '  (+ a migration that breaks old data stops it, the backup restores)')"
  else
    record "$tag -> $candidate_version  release installation  SKIPPED  (FLUX_MATRIX_RELEASE_INSTALL=0: not tested)"
    skipped="$skipped release-installation"
  fi
  if [ "${FLUX_MATRIX_SOURCE:-1}" != 0 ]; then
    step "$tag -> $candidate_version: source checkout (./flux up on the tag's tree, seed, replace by the candidate's tree, ./flux upgrade -y, read back, write)"
    started=$(date +%s)
    checkout="$work/src-$tag"
    project="$run_id-s$n"
    port=$((base + 3))
    mkdir "$checkout"
    git -C "$root" archive "$tag" | tar -xf - -C "$checkout"
    # Its owner built this tree's images back then; ./flux up always rebuilds them, and Alpine keeps one revision of each package, so an exact
    # apk or apt pin of an old tree can stop resolving (v0.2.1's py3-pip=26.1.2-r0, v0.2.2's pgvector build). Only such pins move to the version served now (an apt pin only to a build of the same upstream version), each
    # printed as OLD TREE EDITED and named in the result line; nothing else in the old tree changes (scripts/release/old_tree_pins.py).
    # When every served build of such a pin needs a newer PostgreSQL server than its stage's postgres base has (v0.2.1: pgvector 0.8.7 now
    # needs postgresql-18 >> 18.7, its base is 18.6), that FROM moves to the candidate's digest-pinned base of the same major and suite, never
    # another major; PG_VERSION, which the tree's server check compares with, comes from the base and moves with it. Printed and named the same way.
    python3 "$root/scripts/release/old_tree_pins.py" "$checkout" | tee "$work/pins-$tag.out"
    repinned=$(sed -n 's/^OLD TREE EDITED: [^:]*: \([^ ]*\) -> \([^ ]*\) .*/\1 -> \2/p' "$work/pins-$tag.out" | paste -sd, - | sed 's/,/, /g')
    ( cd "$checkout" && FLUX_PROJECT="$project" FLUX_PORT=$port FLUX_DEV_PORT=$((port + 1)) FLUX_MAILPIT_PORT=$((port + 2)) ./flux up >/dev/null )
    env_file="$checkout/docker/.env"
    head -c 32 /dev/urandom > "$work/background.key"; chmod 644 "$work/background.key"
    for pair in "FLUX_PERSONAL_RUNS=on" "FLUX_AI_PRIVATE_TARGETS=provider-mock" "FLUX_BACKGROUND_KEY_HOST_FILE=$work/background.key" "FLUX_FILE_OCR=on"; do
      key=${pair%%=*}
      if grep -q "^$key=" "$env_file"; then sed "s#^$key=.*#$pair#" "$env_file" > "$env_file.edit" && mv "$env_file.edit" "$env_file"; else echo "$pair" >> "$env_file"; fi
    done
    chmod 600 "$env_file"
    node_image=$(sed -n 's/^FROM \(node@sha256:[0-9a-f]\{64\}\) AS toolchain$/\1/p' "$root/docker/Dockerfile")
    ( cd "$checkout" && FLUX_PROJECT="$project" FLUX_PORT=$port FLUX_DEV_PORT=$((port + 1)) FLUX_MAILPIT_PORT=$((port + 2)) ./flux up >/dev/null )
    docker run -d --name "$run_id-s$n-provider-mock" --network "${project}_default" --network-alias provider-mock \
      -v "$root/scripts/release/provider_mock.mjs:/mock/provider_mock.mjs:ro,z" --entrypoint node "$node_image" /mock/provider_mock.mjs >/dev/null
    for _ in $(seq 1 30); do docker exec "$run_id-s$n-provider-mock" node -e "fetch('http://127.0.0.1:8091/__health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" && break; sleep 1; done
    FLUX_SETUP_TOKEN=$(sed -n 's/^FLUX_SETUP_TOKEN=//p' "$env_file") python3 "$root/scripts/release/smoke_data.py" seed --origin "http://127.0.0.1:$port" --state "$work/source-$tag.json" --provider-url http://provider-mock:8091/v1
    journeys_state="$work/journeys-$tag"
    mkdir -p "$journeys_state"; cp "$work/source-$tag.json" "$journeys_state/account.json"
    if [ "$(curl -fsS "http://127.0.0.1:$port/api/v1/health" | sed -n 's/.*"schemaVersion":\([0-9]*\).*/\1/p')" -ge 95 ]; then
      python3 "$root/scripts/release/smoke_journeys.py" seed --origin "http://127.0.0.1:$port" --account "$journeys_state/account.json" --state "$journeys_state/journeys.json"
    fi
    # `git pull`: the files of the checkout change, its .env and the data stay.
    cp "$env_file" "$work/source-$tag.env"
    find "$checkout" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
    (cd "$root" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf -) | (cd "$checkout" && tar -xf -)
    mkdir -p "$checkout/docker"; cp "$work/source-$tag.env" "$env_file"; chmod 600 "$env_file"
    # The candidate runs every agent on an API key in pi in its agent runtime (#1441), as its own ./flux up writes it on a first start. The
    # release's launcher refuses `pi`, so the setting is made only now, for the upgrade (the runtime secrets are the release's own).
    if grep -q '^FLUX_AGENT_RUNTIME=' "$env_file"; then sed 's#^FLUX_AGENT_RUNTIME=.*#FLUX_AGENT_RUNTIME=pi#' "$env_file" > "$env_file.edit" && mv "$env_file.edit" "$env_file"; else echo "FLUX_AGENT_RUNTIME=pi" >> "$env_file"; fi
    chmod 600 "$env_file"
    ( cd "$checkout" && FLUX_PORT=$port FLUX_DEV_PORT=$((port + 1)) FLUX_MAILPIT_PORT=$((port + 2)) ./flux upgrade -y ) > "$work/upgrade-$tag.out" 2>&1 || { cat "$work/upgrade-$tag.out"; fail "./flux upgrade from $tag failed"; }
    tail -n 4 "$work/upgrade-$tag.out"
    grep -q "Upgraded $project from schema [0-9]* to [0-9]*" "$work/upgrade-$tag.out" || fail "./flux upgrade did not report the schemas"
    # ./flux upgrade only warns when the agent runtime does not start on the new version; the new agent run below needs it, so it is read here.
    ! grep -q 'the agent runtime did not start' "$work/upgrade-$tag.out" || fail "the agent runtime did not start on the candidate after ./flux upgrade from $tag"
    [ "$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=runtime-1 --filter health=healthy | wc -l)" = 1 ] ||
      fail "the candidate's agent runtime (runtime-1, pi) is not healthy after ./flux upgrade from $tag"
    python3 "$root/scripts/release/smoke_data.py" verify --origin "http://127.0.0.1:$port" --state "$work/source-$tag.json" --write
    if [ -f "$journeys_state/journeys.json" ]; then
      journeys_out=${FLUX_MATRIX_JOURNEYS_DIR:+$FLUX_MATRIX_JOURNEYS_DIR/$tag}
      journeys_out=${journeys_out:-$journeys_state}
      mkdir -p "$journeys_out"
      python3 "$root/scripts/release/smoke_journeys.py" exercise --ocr --origin "http://127.0.0.1:$port" --account "$journeys_state/account.json" \
        --state "$journeys_state/journeys.json" --report "$journeys_out/source-checkout.json" || fail "a feature does not work on the data $tag wrote (journeys above)"
      bash "$root/scripts/release/journeys_browser.sh" "http://127.0.0.1:$port" "$journeys_state" "$journeys_out/source-checkout-shots" ||
        fail "a main screen does not open on the data $tag wrote (browser pass above)"
    fi
    record "$tag -> $candidate_version  source checkout        PASS  $(( $(date +%s) - started )) s${repinned:+  (pins of the old tree its package index no longer serves, moved: $repinned)}"
    # The provider mock goes first: while it is attached, ./flux clean cannot remove the project's network.
    docker rm -fv "$run_id-s$n-provider-mock" >/dev/null 2>&1 || true
    ( cd "$checkout" && FLUX_PORT=$port FLUX_DEV_PORT=$((port + 1)) FLUX_MAILPIT_PORT=$((port + 2)) ./flux clean -y >/dev/null 2>&1 ) || true
    rm -rf "$checkout"
  else
    record "$tag -> $candidate_version  source checkout        SKIPPED  (FLUX_MATRIX_SOURCE=0: not tested)"
    skipped="$skipped source-checkout"
  fi
done

step "Upgrade matrix"
cat "$results"
if [ -n "$skipped" ]; then
  legs_off=$(printf '%s\n' $skipped | sort -u | tr '\n' ' ' | sed 's/ $//')
  echo "NOT THE FULL MATRIX: switched off: $legs_off. The legs that ran passed, the others were not tested, and no tested-releases file is written."
  if [ "$(printf '%s\n' $skipped | sort -u | wc -l)" -ge 2 ]; then
    echo "NOTHING WAS UPGRADED: every leg is switched off."
  else
    echo "PARTIAL: $candidate_version upgrades from $(printf '%s ' $releases)by the leg that ran, with the data read back and new work accepted."
  fi
  exit 0
fi
[ -z "${FLUX_MATRIX_TESTED_FILE:-}" ] || printf '%s' "$(printf '%s ' $releases | sed 's/ $//')" > "$FLUX_MATRIX_TESTED_FILE"
echo "PASS: $candidate_version upgrades from $(printf '%s ' $releases)by release installation and source checkout, with the data read back and new work accepted."
