#!/bin/sh
# Live-session interface journeys (#62) in real Chromium against the full Flux application and
# the pinned self-hosted LiveKit SFU of the live test profile. Browsers use Chromium's fake
# camera, microphone and screen, so this is local evidence of the interface and the media path,
# not of physical devices, networks or TURN (those belong to #63). Heavy: run it locally, not
# in PR Actions; on a loaded host it can run on demand on GitHub Actions: scripts/ci_test.sh <ref> live chromium <module>.
# Screenshots go to FLUX_UI_SCREENSHOT_DIR when it is set (an absolute path). FLUX_LIVE_UI_PATTERN names the module file.
set -eu

cd "$(dirname "$0")/.."
project="flux-live-ui-$(date +%s)-$$"
export POSTGRES_USER=flux
export POSTGRES_DB=flux
export POSTGRES_PASSWORD="flux-live-ui-$$-$(date +%s)"
export FLUX_FIXTURE_TOKEN="flux-live-ui-fixture-$$-$(date +%s)"
# A test deployment: only it can create the isolated workspaces these modules start from (F-037).
export FLUX_TEST_FAILURE_INJECTION=true
export FLUX_PORT="${FLUX_LIVE_UI_PORT:-18781}"
export FLUX_MAILPIT_PORT="${FLUX_LIVE_UI_MAILPIT_PORT:-18782}"
export FLUX_PUBLIC_ORIGIN="http://127.0.0.1:${FLUX_PORT}"
export FLUX_AUTH_SECRET="auth-live-ui-$$-$(date +%s)-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
export FLUX_AUTH_RATE_LIMIT=false
export FLUX_SMTP_URL="smtp://mailpit:1025"
export FLUX_MAIL_FROM="Flux <flux@example.test>"
export FLUX_IMAGE_TAG="$project"
export FLUX_LIVEKIT_API_KEY="fluxliveuitestkey"
export FLUX_LIVEKIT_API_SECRET="fluxliveuitestsecretwithatleast32characters"
export FLUX_LIVEKIT_PUBLIC_IP="127.0.0.1"
export FLUX_LIVEKIT_DOMAIN="localhost"
export FLUX_LIVEKIT_ICE_TCP_PORT="${FLUX_LIVE_UI_ICE_TCP_PORT:-18784}"
export FLUX_LIVEKIT_ICE_UDP_PORT="${FLUX_LIVE_UI_ICE_UDP_PORT:-18785}"
export FLUX_LIVEKIT_TURN_UDP_PORT="${FLUX_LIVE_UI_TURN_UDP_PORT:-18786}"
if [ -n "${FLUX_UI_SCREENSHOT_DIR:-}" ]; then mkdir -p "$FLUX_UI_SCREENSHOT_DIR"; fi

. scripts/csp_gate.sh
compose="docker compose --env-file /dev/null -p $project -f docker/compose.source.yaml -f docker/compose.live.yaml -f docker/compose.live.test.yaml -f docker/compose.live.net.test.yaml --profile ui"
# FLUX_LIVE_UI_GPU=1 (#1742): the browsers use this host's GPU (/dev/dri) instead of software GL, for the camera-background cost harness.
if [ "${FLUX_LIVE_UI_GPU:-0}" = "1" ]; then compose="$compose -f docker/compose.live.gpu.test.yaml"; fi
# The weak-network module (#1700) also starts a participant on a network of its own (docker/compose.live.net.test.yaml).
net=""
case "${FLUX_LIVE_UI_PATTERN:-}" in test_live_network*) net=net-weak; compose="$compose --profile live-net" ;; esac
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    $compose logs --no-color --tail=120 migrate api worker livekit $net || true
  fi
  $compose down -v || true
  if [ "${FLUX_KEEP_TEST_IMAGES:-0}" != "1" ]; then
    docker image rm "flux-foundation:$project" "flux-ui-tests:$project" 2>/dev/null || true
  fi
}
trap cleanup EXIT HUP INT TERM

$compose build migrate ui-test
$compose up -d db migrate
$compose --profile setup run --rm files-init
$compose up -d --wait api worker livekit mailpit
if [ -n "$net" ]; then $compose up -d --wait "$net"; fi
# F-037: a setup account owns the company, so no test's own people take that role by being first.
$compose run --rm --no-deps -w /work/tests/ui ui-test python3 company_setup.py
status=0
$compose run --rm -e FLUX_UI_LIVE=1 -e FLUX_NET_CALIBRATE="${FLUX_NET_CALIBRATE:-}" -e FLUX_NET_ONLY="${FLUX_NET_ONLY:-}" -e FLUX_NET_REPEAT_B="${FLUX_NET_REPEAT_B:-}" ui-test python3 -m unittest discover -s tests/ui -p "${FLUX_LIVE_UI_PATTERN:-test_live_sessions.py}" -v || status=$?
# Content-Security-Policy (#979): the calls' signalling, media and sockets are judged under the policy too (scripts/csp_gate.sh).
csp_violations || { [ "$status" -ne 0 ] || status=3; }
exit "$status"
