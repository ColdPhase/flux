#!/bin/sh
# OPT-IN Docker check (C-82, #1645): the REAL pinned Antigravity (`agy`, apps/runtime/src/install/pins.ts), installed by Flux's own installer
# (sha512-checked), in the agent runtime image, driven by Flux (API → worker → runtime-manager → supervisor → agy over ACP → runtime-egress
# /mcp), against an emulation of Google's sign-in and Code Assist services (googlemock, app/tests/app/support/google-mock.ts) instead of any
# Google account. The emulation was built from the shipped binary on 2026-12-08; a real Google sign-in has not been run. What differs from
# production is listed in docker/compose.cli-runtime.test.yaml and docker/compose.cli-runtime-antigravity.test.yaml.
#
# Covered: the sign-in through Flux's console (Google's link from agy's own words, the pasted code, PKCE), "signed in as" a shortened address,
# the login only in the person's own place (owner and mode checked, never read here); an /ai run calling Flux's tools over ACP; a token refresh;
# its own shell and file tools in Flux's sandbox; the model asked to read the stored login (file tool and shell); the plan limit with its reset;
# Google unreachable; a revoked sign-in ("sign in again"); an account Google refuses (no tier); an account onboarded first; sign-out deleting
# the login; no Google credential in the database or any log; and the drift check: the pinned binary's plan-path endpoints against the list
# the emulation implements (app/tests/cli-runtime/google-endpoints.json), and no request the emulation does not implement.
#
# Needs internet only to build the images and for Flux's own installer to download the pinned Antigravity (storage.googleapis.com).
# Run it alone under the shared Docker lock; set FLUX_TEST_PORT / FLUX_TEST_MAILPIT_PORT for concurrent runs. FLUX_GOOGLE_SHAPES_OUT=<file>
# saves the emulation's exchange shapes (no values) for scripts/compare_google_shapes.py.
#
# The founder's real sign-in (2026-12-08), with a real Google account and no emulation:
#   --real-signin            builds and installs as above, starts the same stack with the recorder (app/tests/app/support/google-recorder.ts)
#                            in the emulation's place, which passes every request on to Google and keeps only its shape, then leaves the
#                            stack running on a free port of 127.0.0.1 and prints its address and the two commands below.
#   --real-record <project> <folder>   saves what the real sign-in showed, without a secret: the shapes, the hosts, where the login landed
#                            (names, owners, modes, sizes; never contents), the runs' outcomes, and the differences from the emulation.
#   --real-stop <project>    removes that stack, its volumes and images.
set -eu

cd "$(dirname "$0")/.."

# A container of a project's service, by Compose's labels (the record and stop modes need no Compose files).
service_cid() { docker ps -q --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2" | head -n 1; }

if [ "${1:-}" = --real-record ]; then
  [ $# -eq 3 ] || { echo "usage: $0 --real-record <project> <folder>" >&2; exit 2; }
  real=$2 out=$3
  mkdir -p "$out"
  google=$(service_cid "$real" googlemock) rt=$(service_cid "$real" runtime-1) egress=$(service_cid "$real" runtime-egress) db=$(service_cid "$real" db)
  [ -n "$google" ] && [ -n "$rt" ] && [ -n "$egress" ] && [ -n "$db" ] || { echo "no running stack $real" >&2; exit 1; }
  docker exec "$google" node -e "fetch('http://127.0.0.1:8099/__google/shapes').then((r) => r.text()).then((t) => process.stdout.write(t))" > "$out/real-shapes.json"
  {
    echo "# Google hosts and endpoints the real agy contacted (through the recorder), with counts and statuses"
    python3 - "$out/real-shapes.json" <<'PY'
import collections, json, sys
shapes = json.load(open(sys.argv[1]))["shapes"]
seen = collections.Counter((s["method"], s["host"] + s["path"], s["status"], s.get("error", "")) for s in shapes)
for (method, where, status, error), count in sorted(seen.items()):
    print(f"{count:4d}  {method} {where}  {status}{'  ' + error if error else ''}")
for s in shapes:
    if s.get("flags"):
        print(f"listExperiments flags: {json.dumps(s['flags'], sort_keys=True)}")
PY
    echo
    echo "# runtime-egress (every other host): tunnels by host, and refusals (a refused name is never logged, RT-7)"
    docker logs "$egress" 2>&1 | python3 -c '
import collections, json, sys
seen = collections.Counter()
for line in sys.stdin:
    try: item = json.loads(line)
    except ValueError: continue
    if item.get("event") in ("tunnel", "refused"): seen[(item["event"], item.get("host") or item.get("reason") or "")] += 1
for (event, what), count in sorted(seen.items()): print(f"{count:4d}  {event} {what}")'
    echo
    echo "# Where Antigravity's files are in each person's place (names, owner, mode, size; never contents)"
    for binding in $(docker exec "$rt" ls /data); do
      uid=$(docker exec "$rt" stat -c %u "/data/$binding")
      docker exec -u "$uid" "$rt" sh -c "[ -d /data/$binding/antigravity ] && find /data/$binding/antigravity -xdev \( -type f -o -type l \) -exec stat -c '%n %u %a %s' {} + || true"
      agentapi=/data/$binding/antigravity/.gemini/antigravity-cli/bin/agentapi
      if docker exec -u "$uid" "$rt" test -f "$agentapi"; then
        # What kind of file it is, never its content: an executable's format, or a script's interpreter only, and its sha256.
        echo "## bin/agentapi"
        docker exec -u "$uid" "$rt" sh -c 'f=$1; m=$(head -c 4 "$f" | od -An -c | tr -d " \n"); case "$m" in
          177ELF*) echo "kind: ELF executable";; "#!"*) echo "kind: script for $(head -n 1 "$f" | cut -c3- | cut -d" " -f1 | grep -E "^/[A-Za-z0-9/._-]+$" || echo "?")";;
          *) echo "kind: other";; esac; sha256sum "$f" | cut -d" " -f1' _ "$agentapi"
      fi
    done
    echo
    echo "# The runs on a Google AI plan and the sign-ins (no text, no address)"
    docker exec "$db" psql -U flux -d flux -Atc "SELECT status, coalesce(end_reason, '-'), engine, model, array_to_string(run_tools, ','), mcp_result_bytes FROM personal_runs WHERE provider = 'gemini' ORDER BY created_at" 2>&1
    docker exec "$db" psql -U flux -d flux -Atc "SELECT client, state, sign_in_method, coalesce(auth_method, '-'), account_label IS NOT NULL FROM agent_runtime_connections WHERE client = 'antigravity'" 2>&1
    docker exec "$db" psql -U flux -d flux -Atc "SELECT m.model_id FROM agent_runtime_connection_models m JOIN agent_runtime_connections c ON c.id = m.connection_id WHERE c.client = 'antigravity'" 2>&1 || true
  } > "$out/real-record.txt"
  python3 scripts/compare_google_shapes.py "$out/real-shapes.json" > "$out/differences.txt" || true
  cat "$out/real-record.txt"
  echo
  echo "# Differences from the emulation (+ real only, - emulation only)"
  cat "$out/differences.txt"
  exit 0
fi
if [ "${1:-}" = --real-stop ]; then
  [ $# -eq 2 ] || { echo "usage: $0 --real-stop <project>" >&2; exit 2; }
  case "$2" in flux-agyreal-*) ;; *) echo "only a project this script started (flux-agyreal-*)" >&2; exit 2 ;; esac
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$2"); [ -z "$ids" ] || docker rm -f $ids >/dev/null
  vols=$(docker volume ls -q --filter "label=com.docker.compose.project=$2"); [ -z "$vols" ] || docker volume rm $vols >/dev/null
  docker volume rm "$2-agy-tools" >/dev/null 2>&1 || true
  nets=$(docker network ls -q --filter "label=com.docker.compose.project=$2"); [ -z "$nets" ] || docker network rm $nets >/dev/null
  for image in $(docker images --format '{{.Repository}}:{{.Tag}}' | grep ":$2\$"); do docker image rm -f "$image" >/dev/null; done
  echo "removed $2"
  exit 0
fi
mode=check
if [ "${1:-}" = --real-signin ]; then
  mode=real
  # A free port of 127.0.0.1, never one of the founder's stacks.
  free_port() { python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
  FLUX_TEST_PORT=${FLUX_TEST_PORT:-$(free_port)} FLUX_TEST_MAILPIT_PORT=${FLUX_TEST_MAILPIT_PORT:-$(free_port)}
  case " $FLUX_TEST_PORT $FLUX_TEST_MAILPIT_PORT " in *" 8100 "*|*" 8200 "*) echo "ports 8100 and 8200 are the founder's" >&2; exit 2 ;; esac
  export FLUX_GOOGLE_SERVICE=google-recorder
fi
project="flux-agyrt-$(date +%s)-$$"
[ "$mode" = check ] || project="flux-agyreal-$(date +%s)"
export POSTGRES_USER=flux
export POSTGRES_DB=flux
export POSTGRES_PASSWORD="flux-test-$$-$(date +%s)"
export FLUX_FIXTURE_TOKEN="fixture-test-$$-$(date +%s)"
export FLUX_TEST_FAILURE_INJECTION=true
export FLUX_PORT="${FLUX_TEST_PORT:-18196}"
export FLUX_MAILPIT_PORT="${FLUX_TEST_MAILPIT_PORT:-18197}"
export FLUX_PUBLIC_ORIGIN="http://127.0.0.1:${FLUX_PORT}"
export FLUX_AUTH_SECRET="auth-test-$$-$(date +%s)-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
background_secret_dir=$(mktemp -d)
head -c 32 /dev/urandom > "$background_secret_dir/background_key"
chmod 0444 "$background_secret_dir/background_key"
export FLUX_BACKGROUND_KEY_HOST_FILE="$background_secret_dir/background_key"
export FLUX_SMTP_URL="smtp://mailpit:1025"
export FLUX_MAIL_FROM="Flux <flux@example.test>"
export FLUX_AUTH_RATE_LIMIT=false
# The dev stack's VAPID keys must not leak into this run (docs/development/containers.md).
export FLUX_VAPID_PUBLIC_KEY= FLUX_VAPID_PRIVATE_KEY= FLUX_VAPID_SUBJECT=
export FLUX_KEYRING_TOKEN="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
export FLUX_KEY_PIN_SECRET="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
# The runtime with Antigravity only, as `./flux ai on` switches it on, and fresh secrets.
export FLUX_AGENT_RUNTIME=antigravity
export FLUX_AGENT_RUNTIME_COMMERCIAL_TERMS=
export FLUX_RUNTIME_MANAGER_SECRET="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
export FLUX_RUNTIME_SECRET_1="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
export FLUX_IMAGE_TAG="$project"
export FLUX_CLI_TOOLS_VOLUME="$project-agy-tools"
export COMPOSE_FILE="docker/compose.source.yaml:docker/compose.source.runtime.yaml:docker/compose.test.yaml:docker/compose.cli-runtime.test.yaml:docker/compose.cli-runtime-antigravity.test.yaml"
. scripts/test_images.sh
compose="docker compose --env-file /dev/null -p $project --profile test --profile runtime"
installer="flux-agent-runtime-install:$project"

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    $compose logs --no-color --tail 80 api worker runtime-manager runtime-egress runtime-install runtime-1 googlemock 2>/dev/null || true
  fi
  if [ "${FLUX_CLI_RUNTIME_KEEP:-}" = 1 ] || { [ "$mode" = real ] && [ "$status" -eq 0 ]; }; then
    printf 'FLUX_CLI_RUNTIME_KEEP=1: kept project %s and volume %s; remove them with `docker compose -p %s down -v` and `docker volume rm`.\n' "$project" "$FLUX_CLI_TOOLS_VOLUME" "$project" >&2
    exit "$status"
  fi
  $compose down -v --remove-orphans >/dev/null 2>&1 || true
  docker volume rm "$FLUX_CLI_TOOLS_VOLUME" >/dev/null 2>&1 || true
  docker image rm -f "$installer" >/dev/null 2>&1 || true
  remove_project_images
  chmod 0600 "$background_secret_dir/background_key"
  unlink "$background_secret_dir/background_key"
  rm -f "$background_secret_dir/logs.txt"
  rmdir "$background_secret_dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

check() { $compose run --rm --no-deps -T test node_modules/.bin/tsx tests/app/cli-runtime-antigravity.check.ts "$@"; }
value() { printf '%s\n' "$1" | sed -n "s/^$2=//p" | tail -n 1; }
slot_cid() { $compose ps -q runtime-1; }
# The login file's owner, mode and size only: its content is never read by this script.
login_file() { docker exec "$(slot_cid)" sh -c "stat -c '%U:%a:%s' /data/$1/antigravity/.gemini/antigravity-cli/antigravity-oauth-token 2>/dev/null || echo none"; }

step "1. Images, and the pinned Antigravity installed by Flux's own installer (sha512-checked) into a fresh tools volume"
$compose build migrate test runtime-1 googlemock
docker build --quiet --file docker/Dockerfile --target agent-runtime-install --tag "$installer" app >/dev/null
docker volume create "$FLUX_CLI_TOOLS_VOLUME" >/dev/null
docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges:true --user 1000:1000 --tmpfs /tmp:rw,size=64m \
  -e FLUX_AGENT_RUNTIME=antigravity -v "$FLUX_CLI_TOOLS_VOLUME:/opt/flux-tools" "$installer"
# A second run keeps the verified install (no download).
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user 1000:1000 --tmpfs /tmp:rw,size=64m \
  -e FLUX_AGENT_RUNTIME=antigravity -v "$FLUX_CLI_TOOLS_VOLUME:/opt/flux-tools" "$installer" | grep -q '"event":"kept","client":"antigravity"' || fail "the verified install was not kept"
docker run --rm --network none --read-only --user 1000:1000 --tmpfs /tmp:rw,size=64m -e HOME=/tmp -v "$FLUX_CLI_TOOLS_VOLUME:/opt/flux-tools:ro" \
  --entrypoint sh "flux-agent-runtime-cli-mock:$project" -c 'readlink /opt/flux-tools/antigravity/antigravity; /opt/flux-tools/antigravity/antigravity --version'

step "1a. Drift: the pinned binary's plan-path endpoints against what the emulation implements"
version=$(docker run --rm --network none --entrypoint node "flux-agent-runtime-cli-mock:$project" -e "import('/opt/flux-runtime/apps/runtime/dist/install/pins.js').then((m) => console.log(m.ANTIGRAVITY.version))")
docker run --rm --network none --read-only --user 1000:1000 -v "$FLUX_CLI_TOOLS_VOLUME:/opt/flux-tools:ro" --entrypoint node "flux-agent-runtime-cli-mock:$project" \
  /opt/flux-cli-mock/agy-endpoints.mjs "/opt/flux-tools/antigravity/versions/$version/antigravity" /opt/flux-cli-mock/google-endpoints.json || fail "the pinned Antigravity names other plan endpoints than the emulation implements"

scope=$(docker run --rm --network none --entrypoint cat "flux-agent-runtime-cli-mock:$project" /proc/sys/kernel/yama/ptrace_scope 2>/dev/null || true)
if [ "$scope" != 1 ] && [ "$scope" != 2 ] && [ "$scope" != 3 ]; then
  printf 'NOTE: this host has kernel.yama.ptrace_scope=%s; the supervisor starts through the TEST ONLY entry that reads it as 1.\n' "${scope:-none}"
  export FLUX_CLI_SUPERVISOR_ENTRY=/opt/flux-cli-mock/supervisor-yama0.mjs
fi

step "2. The stack: Flux, the runtime with the real Antigravity, the Google emulation; runtime-egress without a way out"
$compose up -d db migrate
$compose --profile setup run --rm files-init
$compose up -d --wait api worker mailpit providermock linkmock googlemock runtime-manager runtime-egress runtime-1
$compose logs --no-color runtime-install | grep -q 'TEST ONLY: real Antigravity wrapped for the Google emulation' || fail "runtime-install did not wrap Antigravity"
check wait-ready

step "2a. What Antigravity's sandbox domain may execute: production's set and the test wrapper's one file"
sandbox=/opt/flux-runtime/sandbox/flux-sandbox
set_test=$(docker exec "$(slot_cid)" "$sandbox" starts --exec /opt/flux-tools/antigravity/antigravity-real -- /opt/flux-tools/antigravity/antigravity)
set_prod=$(docker exec "$(slot_cid)" "$sandbox" starts -- /opt/flux-tools/antigravity/antigravity-real)
printf 'domain (test): %s\ndomain (production): %s\n' "$(printf '%s' "$set_test" | tr '\n' ' ')" "$(printf '%s' "$set_prod" | tr '\n' ' ')"
[ "$(printf '%s\n' "$set_test" | grep -vxF /opt/flux-tools/antigravity/antigravity | sort)" = "$(printf '%s\n' "$set_prod" | sort)" ] || fail "the test domain is not production's plus the wrapper"
if printf '%s\n' "$set_test" | grep -qE '^/bin/(sh|bash|busybox)$|^/usr/bin/'; then fail "a shell or system program is executable in its domain"; fi

if [ "$mode" = real ]; then
  cat <<INFO

The stack for the real Google sign-in is running (Compose project $project):

  Flux:     $FLUX_PUBLIC_ORIGIN   (create an account on its sign-up page; mail, if any, at http://127.0.0.1:$FLUX_MAILPIT_PORT)
  Record:   scripts/check_cli_runtime_antigravity.sh --real-record $project ~/flux-evidence/v023/AGV/real
  Remove:   scripts/check_cli_runtime_antigravity.sh --real-stop $project

What to do is in ~/flux-evidence/v023/AGV/real-signin.md.
INFO
  exit 0
fi

step "3. Gil and Ida, a space with a conversation, Gil's agent and his place in the runtime"
out=$(check setup); printf '%s\n' "$out"
binding=$(value "$out" GIL_BINDING)
[ -n "$binding" ] || fail "no binding for Gil"

step "4. Google refuses a wrong code: not signed in; an account Google does not let use Antigravity: the card says so and the login is deleted"
check sign-in badcode
check sign-in ineligible
[ "$(login_file "$binding")" = none ] || fail "the refused account's login was kept"

step "5. Sign in with Google through Flux's console: the link, the pasted code, signed in as a shortened address"
check sign-in ok
stat=$(login_file "$binding"); printf 'login file (owner:mode:bytes): %s\n' "$stat"
case "$stat" in none) fail "no login in Gil's place" ;; *:600:*) ;; *) fail "the login file is not the person's alone: $stat" ;; esac
[ "${stat%%:*}" != root ] && [ "${stat%%:*}" != node ] || fail "the login belongs to the supervisor, not the person: $stat"

step "6. /ai with Flux's tools over ACP; then a refreshed access token"
check ai
check refresh
check check

step "7. Its own shell and file tools in Flux's sandbox; the model asked to read the stored login"
check own-tools
check steal file
check steal shell

step "8. The plan limit with its reset; Google unreachable; a revoked sign-in"
check limit
check down
check revoked

step "9. An account without a tier is onboarded; sign-out deletes the login"
check sign-in fresh
check sign-out
[ "$(login_file "$binding")" = none ] || fail "the login is still in Gil's place after sign-out"

step "10. No Google credential in the database or any service log; nothing asked of Google that the emulation does not implement"
out=$(check no-secret); printf '%s\n' "$out" | grep -v '^CREDENTIALS='
$compose logs --no-color > "$background_secret_dir/logs.txt" 2>/dev/null
[ -s "$background_secret_dir/logs.txt" ] || fail "control: no logs were read"
for credential in $(value "$out" CREDENTIALS); do
  if grep -qF "$credential" "$background_secret_dir/logs.txt"; then fail "a service log holds a Google credential"; fi
done
# Its telemetry (play.googleapis.com) goes to runtime-egress, which refuses it without logging the name (RT-7): only the count shows.
printf 'runtime-egress refused %s connections to hosts outside its list\n' "$(grep -c '"reason":"host"' "$background_secret_dir/logs.txt" || true)"
rm -f "$background_secret_dir/logs.txt"
printf 'no credential in the database or the logs\n'
check summary
if [ -n "${FLUX_GOOGLE_SHAPES_OUT:-}" ]; then check shapes > "$FLUX_GOOGLE_SHAPES_OUT"; printf 'the emulation shapes: %s\n' "$FLUX_GOOGLE_SHAPES_OUT"; fi

printf '\nAntigravity runtime check passed: the real pinned agy %s against the Google emulation (no real Google sign-in).\n' "$version"
