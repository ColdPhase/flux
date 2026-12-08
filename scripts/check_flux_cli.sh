#!/bin/sh
# End-to-end check of the ./flux launcher (issue #72) in Docker, on an isolated copy of this
# checkout with its own (default, path-derived) Compose project names, ports, volumes and
# image tags: origin guard cases; up (fresh .env, never overwritten, AI key file, #1438), demo (logins work,
# idempotent, refuses production), dev (web and API hot reload through the Vite proxy),
# down/reset/clean scoped to this checkout, a second checkout with default names surviving
# the first one's clean, and a copied .env refused by ownership checks (also for the #123
# backup, export and upgrade commands; scripts/check_backup.sh tests those in depth).
# It never touches the checkout's own .env or any other Compose project.
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
tag="fluxcli$$"
unset FLUX_PROJECT
export FLUX_PORT="${FLUX_CLI_TEST_PORT:-19561}"
export FLUX_DEV_PORT="${FLUX_CLI_TEST_DEV_PORT:-19562}"
export FLUX_MAILPIT_PORT="${FLUX_CLI_TEST_MAILPIT_PORT:-19563}"
base="http://127.0.0.1:$FLUX_PORT"
base2="http://127.0.0.1:$((FLUX_PORT + 3))"
dev="http://127.0.0.1:$FLUX_DEV_PORT"
work=$(mktemp -d "${TMPDIR:-/tmp}/flux-cli-check.XXXXXX")
work=$(cd "$work" && pwd -P)   # the launcher records physical paths
# The AI key files ./flux up makes (#1438) go under this run's own state directory, removed with it.
export XDG_STATE_HOME="$work/state"
# The agent runtime, on by default where the host can run it (#1438, #1441), is the operator's choice here: off. Its default is
# tested in tests/test_flux_subscription_question.py and the runtime itself by check_agent_runtime.sh.
export FLUX_AGENT_RUNTIME=
copy="$work/a/flux"
copy2="$work/b/flux"
copy3="$work/c/flux"
copy4="$work/d/flux"
run=''
sentinel="${tag}-sentinel_keep"
# The second checkout gets its own ports; its project name comes from its own path.
flux2() { FLUX_PORT=$((FLUX_PORT + 3)) FLUX_DEV_PORT=$((FLUX_DEV_PORT + 3)) FLUX_MAILPIT_PORT=$((FLUX_MAILPIT_PORT + 3)) "$copy2/flux" "$@"; }
flux4() { FLUX_PORT=$((FLUX_PORT + 6)) FLUX_DEV_PORT=$((FLUX_DEV_PORT + 6)) FLUX_MAILPIT_PORT=$((FLUX_MAILPIT_PORT + 6)) "$copy4/flux" "$@"; }

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
# A command a new admin runs prints no Compose warning (#1174: "mount of type `volume` should not define `bind` option").
no_compose_warnings() { # command output file
  if grep -Eq 'level=warning|^WARN\[' "$2"; then
    fail "$1 printed Compose warnings: $(grep -E 'level=warning|^WARN\[' "$2" | sort | uniq -c | head -n 3)"
  fi
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ -n "$run" ] && [ -f "$copy/docker/.env" ]; then
    (cd "$copy" && docker compose --project-directory docker --env-file docker/.env -p "$run" -f docker/compose.source.yaml logs --no-color --tail 80 2>/dev/null) || true
    (cd "$copy" && docker compose --project-directory docker --env-file docker/.env -p "$run-dev" -f docker/compose.source.yaml -f docker/compose.dev.yaml --profile dev logs --no-color --tail 80 2>/dev/null) || true
  fi
  if [ -x "$copy/flux" ] && [ -f "$copy/docker/.env" ]; then "$copy/flux" clean -y >/dev/null 2>&1 || true; fi
  if [ -x "$copy2/flux" ] && [ -f "$copy2/docker/.env" ]; then flux2 clean -y >/dev/null 2>&1 || true; fi
  if [ -x "$copy4/flux" ] && [ -f "$copy4/docker/.env" ]; then flux4 clean -y >/dev/null 2>&1 || true; fi
  docker volume rm "$sentinel" >/dev/null 2>&1 || true
  # Ownership markers left by a run that failed before its .env existed.
  for checkout in "$copy" "$copy2" "$copy4"; do
    docker volume ls -q --filter "label=com.flux.checkout=$checkout" | xargs docker volume rm >/dev/null 2>&1 || true
  done
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT HUP INT TERM

# A volume labelled as another Compose project: reset and clean must leave it alone.
docker volume create --label com.docker.compose.project="${tag}other" "$sentinel" >/dev/null

step "Copy the working tree (tracked and new files, no .env) to $copy and $copy2"
for target in "$copy" "$copy2"; do
  mkdir -p "$target"
  (cd "$here" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - 2>/dev/null) | (cd "$target" && tar -xf -)
  [ ! -e "$target/docker/.env" ] || fail ".env was copied"
done
cd "$work"   # run the launcher from outside the checkout: paths resolve relative to ./flux

step "The demo origin guard accepts only exact loopback origins"
for origin in http://127.0.0.1:8081 http://127.0.0.1 https://127.0.0.1:8443 http://localhost:5173 https://localhost \
  'http://[::1]:8081' 'http://[::1]' http://127.1.2.3 http://127.255.255.255:65535; do
  "$copy/flux" _is-loopback-origin "$origin" || fail "rejected loopback origin $origin"
done
for origin in http://127.evil.example https://127.0.0.1.attacker.example http://localhost.evil.example \
  http://127.0.0.1@evil.example http://127.1.2.3.4 http://127.0.0.256 http://127.0.0.01 http://127.0.0.1:99999 \
  http://127.0.0.1: http://127.0.0.1:80/path 'http://127.0.0.1?x' 'http://[::1].evil.example' 'http://[::2]' \
  ftp://127.0.0.1 127.0.0.1:8081 http://128.0.0.1 https://flux.example.org ''; do
  if "$copy/flux" _is-loopback-origin "$origin"; then fail "accepted non-loopback origin '$origin'"; fi
done

step "./flux up on a fresh copy creates .env and starts a healthy stack"
start=$(date +%s)
"$copy/flux" up </dev/null > "$work/first-up.out" 2>&1 || { cat "$work/first-up.out"; fail "./flux up failed"; }   # no terminal: the first-run subscription question is not asked
cat "$work/first-up.out"
echo "up took $(( $(date +%s) - start ))s"
no_compose_warnings "the first ./flux up" "$work/first-up.out"
[ -f "$copy/docker/.env" ] || fail ".env not created"
run=$(sed -n 's/^FLUX_PROJECT=//p' "$copy/docker/.env")
printf '%s' "$run" | grep -Eqx 'flux-[0-9a-f]{8}' || fail "default project name '$run' is not flux-<path hash>"
[ "$(docker volume inspect -f '{{ index .Labels "com.flux.checkout" }}' "${run}_flux-checkout")" = "$copy" ] \
  || fail "no ownership marker for $run pointing at $copy"
mode=$(ls -l "$copy/docker/.env" | cut -c1-10)
[ "$mode" = "-rw-------" ] || fail ".env mode is $mode, expected -rw-------"
if grep -q 'replace-with' "$copy/docker/.env"; then fail "placeholder secrets left in .env"; fi
for key in POSTGRES_PASSWORD FLUX_FIXTURE_TOKEN FLUX_AUTH_SECRET FLUX_SETUP_TOKEN FLUX_VAPID_PUBLIC_KEY FLUX_VAPID_PRIVATE_KEY FLUX_DEMO_OWNER_PASSWORD; do
  value=$(sed -n "s/^$key=//p" "$copy/docker/.env")
  [ "${#value}" -ge 20 ] || fail "$key is missing or short in .env"
done
grep -qx "FLUX_PUBLIC_ORIGIN=$base" "$copy/docker/.env" || fail "FLUX_PUBLIC_ORIGIN is not $base"
# #1471: no placeholder contact (Apple refuses it): empty, the worker uses the https public address.
grep -qx 'FLUX_VAPID_SUBJECT=' "$copy/docker/.env" || fail "FLUX_VAPID_SUBJECT is not left empty: $(grep '^FLUX_VAPID_SUBJECT=' "$copy/docker/.env")"
curl -fsS "$base/api/v1/health" | grep -q '"status":"ok"' || fail "health not ok"
# AI works right after install (#1438): agents on API keys are on, with a 32-byte key file the API and the worker read.
grep -qx 'FLUX_PERSONAL_RUNS=on' "$copy/docker/.env" || fail "FLUX_PERSONAL_RUNS is not on after the first up"
ai_key=$(sed -n 's/^FLUX_BACKGROUND_KEY_HOST_FILE=//p' "$copy/docker/.env")
[ "$ai_key" = "$XDG_STATE_HOME/flux/$run/background.key" ] || fail "the AI key file is '$ai_key', not under the state directory"
[ "$(wc -c < "$ai_key" | tr -d ' ')" = 32 ] || fail "the AI key file is not 32 bytes"
[ "$(ls -ld "$(dirname "$ai_key")" | cut -c1-10)" = drwx------ ] || fail "the AI key directory is not private"
case "$(ls -l "$ai_key" | cut -c1-10)" in -r--------|-r--r--r--) ;; *) fail "the AI key file mode is $(ls -l "$ai_key" | cut -c1-10)" ;; esac
for service in api worker; do
  id=$(docker ps -q --filter "label=com.docker.compose.project=$run" --filter "label=com.docker.compose.service=$service" | head -n 1)
  [ "$(docker exec "$id" sh -c 'wc -c < /run/secrets/flux_background_key' | tr -d ' ')" = 32 ] || fail "$service cannot read the AI key file"
done
if grep -q "$(od -An -tx1 "$ai_key" | tr -d ' \n' | cut -c1-16)" "$work/first-up.out"; then fail "the first up printed the AI key"; fi

step "A second ./flux up keeps .env byte for byte"
before=$(cksum < "$copy/docker/.env")
second_up=$("$copy/flux" up 2> "$work/second-up.err") || { cat "$work/second-up.err" >&2; fail "the second ./flux up failed"; }
cat "$work/second-up.err" >&2
no_compose_warnings "the second ./flux up" "$work/second-up.err"
[ "$(cksum < "$copy/docker/.env")" = "$before" ] || fail ".env changed on the second up"
[ ! -e "$copy/app/.env" ] || fail "application reference became an executable env"
# #1471: while no company exists, ./flux up prints the setup link; only its token makes the first account.
setup_token=$(sed -n 's/^FLUX_SETUP_TOKEN=//p' "$copy/docker/.env")
printf '%s\n' "$second_up" | grep -qx "  $base/setup#$setup_token" || fail "./flux up did not print the setup link: $second_up"
curl -fsS "$base/api/v1/auth/capabilities" | grep -q '"setup":true' || fail "a fresh Flux does not say it needs setting up"
refused=$(curl -sS -o /dev/null -w '%{http_code}' -H "Origin: $base" -H 'Content-Type: application/json' \
  -d '{"email":"stranger@example.test","password":"a stranger without a link","name":"Stranger"}' "$base/api/auth/sign-up/email")
[ "$refused" = 403 ] || fail "a sign-up without the setup link answered $refused, not 403"
wrong=$(curl -sS -o /dev/null -w '%{http_code}' -H "Origin: $base" -H 'Content-Type: application/json' \
  -d '{"email":"stranger@example.test","password":"a stranger without a link","name":"Stranger","setupToken":"0000000000000000000000000000000000000000"}' "$base/api/auth/sign-up/email")
[ "$wrong" = 403 ] || fail "a sign-up with a wrong setup token answered $wrong, not 403"
# #1471: the end of up is a short status, one plain line each.
for line in "  Address   $base" '  Email     off (' '  Push      on for this computer; iPhone and iPad need an https address' '  AI        plans off (' '  Calls     off' '  Backups   none yet ('; do
  printf '%s\n' "$second_up" | grep -qF "$line" || fail "./flux up did not end with the status line '$line': $second_up"
done
curl -fsS "$base/api/v1/health" >/dev/null || fail "health after second up"

step "./flux demo seeds through the API and prints working logins"
out=$(FLUX_DEMO_JSON=1 "$copy/flux" demo 2> "$work/demo.err") || { cat "$work/demo.err" >&2; fail "./flux demo failed"; }
cat "$work/demo.err" >&2
no_compose_warnings "./flux demo" "$work/demo.err"
printf '%s\n' "$out" | grep -v '^FLUX_DEMO_RESULT'
owner_pw=$(printf '%s\n' "$out" | sed -n 's/.*ada@demo\.flux\.test *\(demo-[0-9a-f]*\).*/\1/p')
partner_pw=$(printf '%s\n' "$out" | sed -n 's/.*jonas@demo\.flux\.test *\(demo-[0-9a-f]*\).*/\1/p')
[ -n "$owner_pw" ] && [ -n "$partner_pw" ] || fail "demo did not print both logins"
printf '%s\n' "$out" | grep -q "Flux demo is ready:  $base" || fail "demo did not print the URL"
printf '%s\n' "$out" | grep -q 'seeded  conversation with 4 messages' || fail "conversation not seeded"
# C-75 (#1688): the map was removed, so the demo makes none and says nothing of one.
if printf '%s\n' "$out" | grep -q -E 'seeded +map|skipped map|thought'; then fail "the demo still mentions a map: $out"; fi
printf '%s\n' "$out" | grep -q 'seeded  direct message between Ada Kowalska and Jonas Berg with 4 messages' || fail "direct message not seeded"
printf '%s\n' "$out" | grep -q 'seeded  Wiki page "How the garden sensors work" with 2 versions' || fail "Wiki page with two versions not seeded"
# #1419 item 20: the source the conversation cites is a Wiki page, not a separate kind of content.
printf '%s\n' "$out" | grep -q 'seeded  Wiki page "Sensor shortlist" for a message to cite' || fail "the cited Wiki page 'Sensor shortlist' not seeded"
printf '%s\n' "$out" | grep -q 'one citing the Wiki page' || fail "no message cites the Wiki page"
# #1172: the demo says what the app says (Wiki page, source), never a v0.1 word.
if printf '%s\n' "$out" | grep -q -i -E 'sketch|material|seeded  doc |seeded  source'; then fail "the demo output still uses a v0.1 word: $out"; fi

jar="$work/jar"
sign_in() { # email password -> cookie jar $jar
  rm -f "$jar"
  code=$(curl -sS -o /dev/null -w '%{http_code}' -c "$jar" -H "Origin: $base" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$1\",\"password\":\"$2\"}" "$base/api/auth/sign-in/email")
  [ "$code" = 200 ] || fail "sign-in for $1 answered $code"
}
api() { curl -fsS -b "$jar" -H "Origin: $base" "$base$1"; }
sign_in ada@demo.flux.test "$owner_pw"
api /api/v1/push/public-key | grep -q "\"publicKey\":\"$(sed -n 's/^FLUX_VAPID_PUBLIC_KEY=//p' "$copy/docker/.env")\"" \
  || fail "API does not serve the generated VAPID public key"
workspaces=$(api /api/v1/workspaces)
printf '%s' "$workspaces" | grep -q 'Riverside Makers (demo)' || fail "owner cannot see the demo workspace"
ws=$(printf '%s' "$workspaces" | sed -n 's/.*"id":"\([^"]*\)","name":"Riverside Makers (demo)".*/\1/p')
[ -n "$ws" ] || fail "could not read the workspace id"
project=$(api "/api/v1/workspaces/$ws/projects" | sed -n 's/.*"id":"\([^"]*\)".*"name":"Community garden sensors".*/\1/p')
[ -n "$project" ] || fail "demo project missing"
conversation=$(printf '%s\n' "$out" | sed -n 's/.*"conversationId":"\([^"]*\)".*/\1/p')
thread=$(api "/api/v1/conversations/$conversation")
[ "$(printf '%s' "$thread" | grep -o '"sequence":' | wc -l | tr -d ' ')" = 4 ] || fail "conversation does not have 4 messages"
printf '%s' "$thread" | grep -q '"source":{"materialId"' || fail "no message cites the Wiki page"
sign_in jonas@demo.flux.test "$partner_pw"
api "/api/v1/conversations/$conversation" | grep -q 'Moisture first' || fail "partner cannot read the conversation"
dm=$(printf '%s\n' "$out" | sed -n 's/.*"dmId":"\([^"]*\)".*/\1/p')
[ -n "$dm" ] || fail "demo did not report the direct message"
[ "$(api "/api/v1/dms/$dm" | grep -o '"sequence":' | wc -l | tr -d ' ')" = 4 ] || fail "partner does not see the 4 direct messages"

step "A second ./flux demo seeds nothing new"
"$copy/flux" demo | grep -q 'already exists; nothing new was seeded' || fail "second demo was not idempotent"
sign_in ada@demo.flux.test "$owner_pw"
[ "$(api /api/v1/workspaces | grep -o 'Riverside Makers (demo)' | wc -l | tr -d ' ')" = 1 ] || fail "duplicate demo workspace"

step "./flux reset-link prints a one-time link that resets the owner's password (#1471)"
reset_out=$("$copy/flux" reset-link ada@demo.flux.test 2> "$work/reset-link.err") || { cat "$work/reset-link.err" >&2; fail "./flux reset-link failed"; }
link=$(printf '%s\n' "$reset_out" | sed -n "s#^  \($base/reset-password\#[A-Za-z0-9_-]\{24\}\)\$#\1#p")
[ -n "$link" ] || fail "./flux reset-link printed no link: $reset_out"
reset_token=${link##*#}
api_container=$(docker ps -q --filter "label=com.docker.compose.project=$run" --filter "label=com.docker.compose.service=api")
if docker logs "$api_container" 2>&1 | grep -qF "$reset_token"; then fail "the reset token is in the API log"; fi
reset() { curl -sS -o /dev/null -w '%{http_code}' -H "Origin: $base" -H 'Content-Type: application/json' \
  -d "{\"token\":\"$reset_token\",\"newPassword\":\"$1\"}" "$base/api/auth/reset-password"; }
[ "$(reset 'the owner chose a new passphrase')" = 200 ] || fail "the reset link did not reset the password"
sign_in ada@demo.flux.test 'the owner chose a new passphrase'
[ "$(reset 'and once more with the same link')" = 400 ] || fail "the reset link worked twice"
owner_pw='the owner chose a new passphrase'
if "$copy/flux" reset-link nobody@example.test > "$work/reset-nobody.out" 2>&1; then fail "./flux reset-link made a link for an address without an account"; fi
grep -q 'No Flux account has the address nobody@example.test' "$work/reset-nobody.out" || fail "unexpected answer: $(cat "$work/reset-nobody.out")"

step "./flux demo refuses a production-looking origin"
cp "$copy/docker/.env" "$work/env.saved"
sed 's#^FLUX_PUBLIC_ORIGIN=.*#FLUX_PUBLIC_ORIGIN=https://flux.example.org#' "$work/env.saved" > "$copy/docker/.env"
if "$copy/flux" demo > "$work/refuse.out" 2>&1; then fail "demo ran against https://flux.example.org"; fi
grep -q 'refuses to seed https://flux.example.org' "$work/refuse.out" || fail "missing refusal message"
cat "$work/env.saved" > "$copy/docker/.env"

step "./flux dev serves Vite with hot reload for web and API"
"$copy/flux" dev
curl -fsS "$dev/" | grep -q '/@vite/client' || fail "dev server is not Vite"
curl -fsS "$dev/api/v1/health" | grep -q '"status":"ok"' || fail "Vite does not proxy /api to the API"
marker="hot-reload-$run"
printf "\nexport const fluxDevMarker = '%s';\n" "$marker" >> "$copy/app/apps/web/src/app/theme.ts"
sed "s/return { status: 'ok', schemaVersion: FLUX_SCHEMA_VERSION };/return { status: 'ok', schemaVersion: FLUX_SCHEMA_VERSION, dev: '$marker' };/" \
  "$copy/app/apps/server/src/health/routes.ts" > "$work/health.ts" && cat "$work/health.ts" > "$copy/app/apps/server/src/health/routes.ts"
grep -q "$marker" "$copy/app/apps/server/src/health/routes.ts" || fail "could not edit the server health handler"
edit=$(date +%s); web_s='' api_s=''
while [ $(( $(date +%s) - edit )) -lt 60 ]; do
  [ -n "$web_s" ] || { curl -fsS "$dev/src/app/theme.ts" 2>/dev/null | grep -q "$marker" && web_s=$(( $(date +%s) - edit )); } || true
  [ -n "$api_s" ] || { curl -fsS "$dev/api/v1/health" 2>/dev/null | grep -q "$marker" && api_s=$(( $(date +%s) - edit )); } || true
  [ -n "$web_s" ] && [ -n "$api_s" ] && break
  sleep 0.5
done
[ -n "$web_s" ] || fail "web change not served by Vite within 60s"
[ -n "$api_s" ] || fail "API change not live within 60s"
echo "hot reload without rebuild: web ${web_s}s, api ${api_s}s after the edit"
dev_out=$("$copy/flux" demo --dev)
printf '%s\n' "$dev_out" | grep -q "Flux demo is ready:  $dev" || fail "demo --dev did not seed the dev stack"

step "An explicit FLUX_PROJECT override is announced"
FLUX_PROJECT="${tag}-none" "$copy/flux" down > "$work/override.out" 2>&1 || fail "down with an override failed"
grep -q "NOTE: FLUX_PROJECT=${tag}-none from the environment overrides this checkout's project ($run)" "$work/override.out" \
  || fail "override was not announced"

step "A second checkout with default names gets its own project and data"
flux2 up >/dev/null
run2=$(sed -n 's/^FLUX_PROJECT=//p' "$copy2/docker/.env")
[ -n "$run2" ] && [ "$run2" != "$run" ] || fail "second checkout reused project $run"
flux2 demo >/dev/null
owner2_pw=$(sed -n 's/^FLUX_DEMO_OWNER_PASSWORD=//p' "$copy2/docker/.env")

step "A copied .env (another checkout's project) is refused by up, down, reset, clean, backup, export and upgrade"
mkdir -p "$copy3"
(cd "$copy" && tar -cf - .) | (cd "$copy3" && tar -xf -)
for command in up down "reset -y" "clean -y" backup "export x" "upgrade -y"; do
  # shellcheck disable=SC2086
  if "$copy3/flux" $command > "$work/copy3.out" 2>&1; then fail "copied checkout ran '$command' on $run"; fi
  grep -q "belongs to another checkout ($copy)" "$work/copy3.out" || fail "no ownership refusal for '$command'"
done
curl -fsS "$base/api/v1/health" >/dev/null || fail "first checkout stopped by the copied checkout"

step "./flux down stops both stacks and keeps their data"
"$copy/flux" down
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$run")" ] || fail "containers of $run still running"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$run-dev")" ] || fail "containers of $run-dev still running"
docker volume inspect "${run}_pgdata" >/dev/null 2>&1 || fail "down removed the database volume"

step "./flux reset asks first, then removes only this checkout's volumes"
if echo n | "$copy/flux" reset; then fail "reset without confirmation returned success"; fi
docker volume inspect "${run}_pgdata" >/dev/null 2>&1 || fail "cancelled reset removed data"
"$copy/flux" reset -y
for volume in "${run}_pgdata" "${run}_files" "${run}-dev_pgdata" "${run}-dev_files"; do
  if docker volume inspect "$volume" >/dev/null 2>&1; then fail "reset left $volume"; fi
done
docker volume inspect "$sentinel" >/dev/null 2>&1 || fail "reset removed another project's volume"
[ -f "$copy/docker/.env" ] || fail "reset removed .env"
[ -n "$(docker ps -q --filter "label=com.docker.compose.project=$run2")" ] || fail "reset of $run stopped $run2"

step "./flux up after reset starts empty with the same .env; ./flux clean removes own images"
"$copy/flux" up > "$work/up-after-reset.out" 2>&1 || {
  cat "$work/up-after-reset.out"
  fail "up after reset failed"
}
no_compose_warnings "./flux up after reset" "$work/up-after-reset.out"
grep -qx "  $base/setup#$setup_token" "$work/up-after-reset.out" || fail "an empty Flux did not print its setup link again"
sign_in_code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Origin: $base" -H 'Content-Type: application/json' \
  -d "{\"email\":\"ada@demo.flux.test\",\"password\":\"$owner_pw\"}" "$base/api/auth/sign-in/email")
[ "$sign_in_code" != 200 ] || fail "demo account survived reset"
docker image inspect "flux-foundation:$run" >/dev/null 2>&1 || fail "missing flux-foundation:$run before clean"
docker image inspect "flux-dev:$run-dev" >/dev/null 2>&1 || fail "missing flux-dev:$run-dev before clean"
clean_out=$("$copy/flux" clean -y)
printf '%s\n' "$clean_out" | grep -E 'Removed [0-9]+ image|builder prune'
for image in "flux-foundation:$run" "flux-dev:$run-dev"; do
  if docker image inspect "$image" >/dev/null 2>&1; then fail "clean left $image"; fi
done
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$run")" ] || fail "clean left containers"
docker volume inspect "$sentinel" >/dev/null 2>&1 || fail "clean removed another project's volume"
printf '%s\n' "$clean_out" | grep -q 'docker builder prune' || fail "clean did not print the build cache advice"

step "The second checkout survives the first one's clean with its data"
[ -n "$(docker ps -q --filter "label=com.docker.compose.project=$run2" --filter status=running)" ] || fail "clean stopped $run2"
docker volume inspect "${run2}_pgdata" >/dev/null 2>&1 || fail "clean removed ${run2}_pgdata"
docker image inspect "flux-foundation:$run2" >/dev/null 2>&1 || fail "clean removed flux-foundation:$run2"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Origin: $base2" -H 'Content-Type: application/json' \
  -d "{\"email\":\"ada@demo.flux.test\",\"password\":\"$owner2_pw\"}" "$base2/api/auth/sign-in/email")
[ "$code" = 200 ] || fail "second checkout's demo login answered $code after the first clean"
flux2 clean -y >/dev/null
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$run2")" ] || fail "second clean left containers"

step "An interrupted first up that never migrated the database is removed by clean"
mkdir -p "$copy4"
(cd "$here" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - 2>/dev/null) | (cd "$copy4" && tar -xf -)
[ ! -e "$copy4/docker/.env" ] || fail ".env was copied"
# Its own session, so the interrupt reaches every Compose client it starts.
FLUX_PORT=$((FLUX_PORT + 6)) FLUX_DEV_PORT=$((FLUX_DEV_PORT + 6)) FLUX_MAILPIT_PORT=$((FLUX_MAILPIT_PORT + 6)) \
  setsid "$copy4/flux" up </dev/null > "$work/up-interrupted.out" 2>&1 &
up4=$!
# Stop the first up as soon as its database volume exists: migrate starts only after db is healthy.
run4=''
i=0
until run4=$(sed -n 's/^FLUX_PROJECT=//p' "$copy4/docker/.env" 2>/dev/null) && [ -n "$run4" ] \
  && docker volume inspect "${run4}_pgdata" >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -lt 900 ] || fail "the interrupted up never created the database volume"
  sleep 0.1
done
kill -INT -- "-$up4" 2>/dev/null || true
wait "$up4" 2>/dev/null || true
(cd "$copy4" && docker compose --project-directory docker --env-file docker/.env -p "$run4" -f docker/compose.source.yaml \
  --profile dev --profile test --profile ui --profile runtime up -d --wait db >/dev/null 2>&1) || fail "could not start only the database"
db4=$(docker ps -q --filter "label=com.docker.compose.project=$run4" --filter "label=com.docker.compose.service=db")
[ -n "$db4" ] || fail "database container of $run4 is not running"
migrated=$(printf "select count(*) from information_schema.tables where table_schema = 'public';\n" \
  | docker exec -i "$db4" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At')
[ "$migrated" = 0 ] || fail "the database was migrated; this case needs a never-migrated database"
if ! flux4 clean -y > "$work/clean-interrupted.out" 2>&1; then
  cat "$work/clean-interrupted.out"
  fail "clean refused a never-migrated database"
fi
for volume in "${run4}_pgdata" "${run4}_files"; do
  if docker volume inspect "$volume" >/dev/null 2>&1; then fail "clean left $volume"; fi
done
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$run4")" ] || fail "clean left containers of $run4"

step "PASS: ./flux origin guard, up, demo, dev, down, reset, clean and checkout isolation"
