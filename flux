#!/bin/sh
# Flux launcher (issue #72): one command from a fresh clone to a running Flux, all in Docker.
# Flux needs POSIX sh and Docker Compose; cowork also uses the installed native Codex.
# Run `./flux help` for the commands.
set -eu

# --- Layout. Every repository path the launcher uses is defined here, relative to this
# file, so it works from any directory. The #76 move to app/ + docker/ changes only these.
FLUX_ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
# Where the images come from (#1471, founder decision 5; F-043): see "Images" below. A release folder (flux.tar.gz of a GitHub
# Release) runs docker/compose.yaml with the release's published images; a source checkout, the developer's path, builds
# docker/compose.source.yaml. select_image_source sets these two before any command runs.
RELEASE_FILE="$FLUX_ROOT/docker/release.env"
COMPOSE_MAIN="$FLUX_ROOT/docker/compose.source.yaml"
COMPOSE_DEV="$FLUX_ROOT/docker/compose.dev.yaml"
# The API and worker's agent-runtime networks (#744) and, in a release, the runtime's services; added only while FLUX_AGENT_RUNTIME is set.
COMPOSE_RUNTIME="$FLUX_ROOT/docker/compose.source.runtime.yaml"
# The optional local embedding container (F-042, #1294); added only while FLUX_EMBEDDINGS=on.
COMPOSE_EMBEDDINGS="$FLUX_ROOT/docker/compose.embeddings.yaml"
# Built-in HTTPS (#1471): the bundled Caddy; added only while the origin is https and FLUX_TRUSTED_PROXIES is empty.
COMPOSE_HTTPS="$FLUX_ROOT/docker/compose.https.yaml"
# Calls and screen sharing (#1471): the LiveKit media server; added only while FLUX_CALLS=on.
COMPOSE_LIVE="$FLUX_ROOT/docker/compose.live.yaml"
# The operator's own override; used when it exists.
COMPOSE_OVERRIDE="$FLUX_ROOT/docker/compose.override.yaml"
ENV_EXAMPLE="$FLUX_ROOT/docker/.env.example"
ENV_FILE="$FLUX_ROOT/docker/.env"
DEMO_SEED="$FLUX_ROOT/scripts/flux-demo.mjs"
MIGRATIONS_DIR="$FLUX_ROOT/app/packages/db/migrations"
APP_PACKAGE="$FLUX_ROOT/app/apps/server/package.json"
# Default output of ./flux backup and ./flux export (both ignored by git); FLUX_BACKUP_DIR overrides.
BACKUP_DIR="${FLUX_BACKUP_DIR:-$FLUX_ROOT/backups}"
EXPORT_DIR="$FLUX_ROOT/exports"
# One backup at a time per project: <prefix>-<project> is a lock directory (ignored by git).
BACKUP_LOCK_PREFIX="$FLUX_ROOT/.flux-backup-lock"
# Inside the Flux image (paths relative to its working directory).
IMAGE_EXPORT_CLI=apps/server/dist/export/cli.js
IMAGE_OPERATIONS=tooling/dist/operations.js

WAIT_TIMEOUT="${FLUX_WAIT_TIMEOUT:-300}"
OWNER_LABEL=com.flux.checkout

say() { printf '%s\n' "$*"; }
warn() { printf 'flux: %s\n' "$*" >&2; }
die() { warn "$*"; exit 1; }

# Docker Engine 25 is the oldest that accepts the health checks' `start_interval`; an older engine makes `docker compose up`
# refuse ("can't set healthcheck.start_interval as feature require Docker Engine v25 or later"). Docker numbers its releases
# by year since 17.03, so a smaller number (Podman's 5.x) is not Docker Engine and is left to Compose.
MIN_ENGINE_MAJOR=25
need_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is required: https://docs.docker.com/get-docker/"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (docker compose)."
  docker info >/dev/null 2>&1 || die "The Docker daemon is not reachable. Start Docker and retry."
  engine=$(docker version --format '{{.Server.Version}}' 2>/dev/null) || engine=
  engine_major=${engine%%.*}
  case "$engine_major" in
    ''|*[!0-9]*) ;;
    *) if [ "$engine_major" -ge 17 ] && [ "$engine_major" -lt "$MIN_ENGINE_MAJOR" ]; then
         die "Docker Engine $MIN_ENGINE_MAJOR or newer is required; this one is $engine. Update it: https://docs.docker.com/engine/install/"
       fi ;;
  esac
}

# Compose for the production-mode stack (`up`, `demo`) or the hot-reload stack (`dev`).
# The image tag follows the project so parallel checkouts and `clean` stay scoped.
# With the agent runtime off the API and worker join two networks, not four: each network takes one of Docker's
# address pools, and a shared host runs out of them (#744).
# `docker --log-level error compose` (the Docker CLI's own flag, which the Compose plugin follows): Compose 5 warns
# "mount of type `volume` should not define `bind` option" once per service for `files:/data/files:z` (#1174). The option has
# to stay: without it a Fedora (SELinux enforcing) host denied the backup helper access to the volume the API had used
# (docs/development/containers.md). Compose's errors still print.
compose_main() {
  if [ -f "$COMPOSE_OVERRIDE" ]; then set -- -f "$COMPOSE_OVERRIDE" "$@"; fi
  # A release defines the runtime's services in its own file (the source Compose file holds them with the `runtime` profile): a
  # command that names that profile (stop, purge, down, clean, reset) needs the file even while the runtime is off.
  if runtime_on || { from_release && runtime_profile_named "$@"; }; then set -- -f "$COMPOSE_RUNTIME" "$@"; fi
  if embeddings_on; then set -- -f "$COMPOSE_EMBEDDINGS" "$@"; fi
  if https_on; then
    FLUX_HTTPS_HOST=$(origin_host) FLUX_HTTPS_PORT=$(origin_port); export FLUX_HTTPS_HOST FLUX_HTTPS_PORT
    set -- -f "$COMPOSE_HTTPS" "$@"
  fi
  if calls_on; then calls_env; set -- -f "$COMPOSE_LIVE" "$@"; fi
  ocr_worker_memory
  release_images_env
  FLUX_IMAGE_TAG="$PROJECT" docker --log-level error compose --project-directory "$FLUX_ROOT/docker" \
    --env-file "$ENV_FILE" -p "$PROJECT" -f "$COMPOSE_MAIN" "$@"
}
runtime_profile_named() {
  while [ $# -gt 1 ]; do [ "$1 $2" != "--profile runtime" ] || return 0; shift; done
  return 1
}
# `clean` and `reset`: with every optional overlay too, so that their containers, networks and volumes (the embedding model, the
# proxy's certificates) go even after their switch went back to off (Compose removes only what the files it is given define). The
# media overlay needs its four values to load at all; while calls are off, placeholders do, since nothing is started.
compose_main_all() (
  embeddings_on || set -- -f "$COMPOSE_EMBEDDINGS" "$@"
  https_on || set -- -f "$COMPOSE_HTTPS" "$@"
  if ! calls_on; then
    export FLUX_LIVEKIT_API_KEY=unused FLUX_LIVEKIT_API_SECRET=unused FLUX_LIVEKIT_PUBLIC_IP=127.0.0.1 FLUX_LIVEKIT_DOMAIN=localhost
    set -- -f "$COMPOSE_LIVE" "$@"
  fi
  compose_main "$@"
)
# A release has no development stack (its files are not shipped): down, reset and clean have nothing to do for it there.
compose_dev() {
  if from_release; then return 0; fi
  ocr_worker_memory
  FLUX_IMAGE_TAG="$DEV_PROJECT" FLUX_PUBLIC_ORIGIN="$(dev_origin)" \
    FLUX_SMTP_URL="${FLUX_SMTP_URL:-smtp://mailpit:1025}" FLUX_MAIL_FROM="${FLUX_MAIL_FROM:-Flux dev <flux-dev@localhost>}" \
    docker --log-level error compose --project-directory "$FLUX_ROOT/docker" --env-file "$ENV_FILE" -p "$DEV_PROJECT" \
    -f "$COMPOSE_MAIN" -f "$COMPOSE_DEV" --profile dev "$@"
}

# Reads KEY from an env file (default: docker/.env) without executing it, as Compose reads it: one matching pair of quotes around
# the value is dropped, so "'x'" reads 'x' (#1541: a file written by configuration management quotes every value). The shell is not asked.
env_file_value() {
  [ -f "${2:-$ENV_FILE}" ] || return 0
  sed -n "s/^$1=//p" "${2:-$ENV_FILE}" | tail -n 1 | sed "s/^\([\"']\)\(.*\)\1\$/\2/"
}
# KEY from docker/.env, where a shell export of the same name wins, matching Compose precedence.
env_value() {
  eval "shell_value=\${$1-}"
  if [ -n "$shell_value" ]; then printf '%s' "$shell_value"; return; fi
  env_file_value "$1"
}
env_file_has() { [ -f "$ENV_FILE" ] && grep -q "^$1=." "$ENV_FILE"; }
embeddings_on() { [ "$(env_value FLUX_EMBEDDINGS)" = on ]; }
# OCR (C-70) reads each picture in a child of the worker that may hold 384 MiB (FILE_TEXT_LIMITS.ocr in packages/core), and the video
# converter (C-96) runs ffmpeg in a child of up to 320 MiB beside the file reader's, besides the worker's own memory (measured peak 111 MB):
# the worker has at least 1 GiB, and a smaller FLUX_WORKER_MEMORY (the settings file's 512m) is raised to 1g. A size Compose reads otherwise (a fraction, bytes) is left to it. OCR_WORKER_MEMORY_FROM keeps
# the operator's value for the one line `up` and `upgrade` print about it (say_ocr_worker_memory).
ocr_worker_memory() {
  size=$(env_value FLUX_WORKER_MEMORY | tr 'A-Z' 'a-z'); size=${size%b}
  case "$size" in
    '') mib=512 ;;
    *[!0-9]*[mg]|*[!0-9mg]*|[mg]) return 0 ;;
    *g) mib=$((${size%g} * 1024)) ;;
    *m) mib=${size%m} ;;
    *) return 0 ;;
  esac
  [ "$mib" -lt 1024 ] || return 0
  OCR_WORKER_MEMORY_FROM=$(env_value FLUX_WORKER_MEMORY)
  export FLUX_WORKER_MEMORY=1g
}
say_ocr_worker_memory() {
  ocr_worker_memory
  [ -n "${OCR_WORKER_MEMORY_FROM+x}" ] || return 0
  say "The worker gets 1g of memory instead of FLUX_WORKER_MEMORY=${OCR_WORKER_MEMORY_FROM:-512m} (its file reader and video converter may hold 384 and 320 MiB)."
}

# --- The origin's parts (#1471). FLUX_PUBLIC_ORIGIN is scheme://host[:port], without a path; an IPv6 host is in brackets.
origin_hostport() { o=$(public_origin); o=${o#*://}; printf '%s' "${o%%/*}"; }
origin_host() {
  o=$(origin_hostport)
  case "$o" in \[*) o=${o%%]*}; printf '%s' "${o#\[}" ;; *) printf '%s' "${o%%:*}" ;; esac
}
origin_port() {
  o=$(origin_hostport)
  case "$o" in \[*\]:*) o=${o##*]:} ;; \[*) o='' ;; *:*) o=${o##*:} ;; *) o='' ;; esac
  if [ -n "$o" ]; then printf '%s' "$o"; else case "$(public_origin)" in https://*) printf 443 ;; *) printf 80 ;; esac; fi
}

# --- Built-in HTTPS (#1471, founder decision 3; docs/operations/reverse-proxy.md). An https origin starts the bundled Caddy
# (docker/compose.https.yaml) on 80 and the origin's port, with automatic certificates, and the API trusts exactly Caddy's address.
# FLUX_TRUSTED_PROXIES names the owner's own proxy instead: then nothing is bundled, and that proxy owns 80/443.
https_on() {
  case "$(public_origin)" in https://*) [ -z "$(env_value FLUX_TRUSTED_PROXIES | tr -d '[:space:]')" ] ;; *) return 1 ;; esac
}
# Names Caddy certifies from its own CA instead of ACME (checked with Caddy 2.11.9): local names and IP addresses.
https_internal_name() {
  case "$1" in localhost|*.localhost|*.local|*.internal|*.home.arpa|*:*) return 0 ;; esac
  is_ipv4 "$1"
}
# What the running API trusts, read from its own process: with the bundled Caddy, that is Caddy's address.
api_trusted_proxies() {
  compose_main exec -T api sh -c 'tr "\000" "\n" < /proc/1/environ | sed -n "s/^FLUX_TRUSTED_PROXIES=//p"' 2>/dev/null || true
}

# --- Calls (#1471, founder decision 4; docs/operations/calls.md). FLUX_CALLS=on layers docker/compose.live.yaml. The launcher makes the
# LiveKit key and secret once, and takes the media name and public IPv4 address from the origin: the name is the origin's host, the
# address is what that name resolves to (refreshed by every `up`, kept in docker/.env so that every command renders the same media
# server). The owner only opens the media ports. An owner whose DNS answers differently on the server than to browsers (split-horizon DNS,
# a proxy on another machine) sets FLUX_LIVEKIT_DOMAIN and FLUX_CALLS_PUBLIC_IP in docker/.env (#1542): a set value is kept, only checked,
# and detection runs only while it is empty. The address has its own name because the launcher itself writes FLUX_LIVEKIT_PUBLIC_IP.
calls_on() { [ "$(env_value FLUX_CALLS)" = on ]; }
is_ipv4() {
  case "$1" in *[!0-9.]*|.*|*.|*..*|'') return 1 ;; esac
  [ "$(printf '%s' "$1" | tr -cd . | wc -c | tr -d ' ')" = 3 ]
}
# The IPv4 address the origin's host names: the host itself when it is an address, 127.0.0.1 for localhost, else its A record.
calls_resolve() {
  if is_ipv4 "$1"; then printf '%s' "$1"; return 0; fi
  [ "$1" != localhost ] || { printf 127.0.0.1; return 0; }
  if command -v getent >/dev/null 2>&1; then
    getent ahostsv4 "$1" 2>/dev/null | awk 'NR == 1 { print $1 }'
  elif command -v dscacheutil >/dev/null 2>&1; then
    dscacheutil -q host -a name "$1" 2>/dev/null | awk '/^ip_address:/ { print $2; exit }'
  fi
}
calls_private() {
  case "$1" in 10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*|169.254.*) return 0 ;; esac
  return 1
}
# The media name: FLUX_LIVEKIT_DOMAIN when the owner set it, else the origin's host.
calls_domain() { v=$(env_value FLUX_LIVEKIT_DOMAIN); printf '%s' "${v:-$(origin_host)}"; }
# Writes the key, the secret and the current address into docker/.env when they are missing or the address changed. CALLS_IP is the address:
# FLUX_CALLS_PUBLIC_IP when the owner set it (checked, never looked up), else what the media name resolves to.
calls_settings() {
  [ -n "$(env_value FLUX_LIVEKIT_API_KEY)" ] || set_env_line "$ENV_FILE" FLUX_LIVEKIT_API_KEY "flux$(random_hex 8)"
  [ -n "$(env_value FLUX_LIVEKIT_API_SECRET)" ] || set_env_line "$ENV_FILE" FLUX_LIVEKIT_API_SECRET "$(random_hex 32)"
  calls_host=$(calls_domain)
  CALLS_IP=$(env_value FLUX_CALLS_PUBLIC_IP)
  if [ -n "$CALLS_IP" ]; then
    is_ipv4 "$CALLS_IP" || die "FLUX_CALLS_PUBLIC_IP is '$CALLS_IP' in ${ENV_FILE#"$FLUX_ROOT"/}, which is not an IPv4 address. Set this server's public IPv4 address there, or remove the line to take the address from DNS, then run ./flux up again."
  else
    CALLS_IP=$(calls_resolve "$calls_host")
    is_ipv4 "$CALLS_IP" || die "FLUX_CALLS=on: $calls_host (FLUX_LIVEKIT_DOMAIN, or the host of FLUX_PUBLIC_ORIGIN) has no IPv4 address. Point its DNS A record at this server, or set FLUX_CALLS_PUBLIC_IP in ${ENV_FILE#"$FLUX_ROOT"/} to this server's public IPv4 address, then run ./flux up again."
    case "$CALLS_IP" in
      127.*) is_loopback_origin "$(public_origin)" ||
        die "FLUX_CALLS=on: $calls_host resolves to $CALLS_IP on this server (often a line in /etc/hosts), not to its public address. Calls need the address browsers reach: make $calls_host resolve to this server's public IPv4 address here too, or set FLUX_CALLS_PUBLIC_IP in ${ENV_FILE#"$FLUX_ROOT"/} to it, then run ./flux up again." ;;
    esac
  fi
  [ "$(env_value FLUX_LIVEKIT_PUBLIC_IP)" = "$CALLS_IP" ] || set_env_line "$ENV_FILE" FLUX_LIVEKIT_PUBLIC_IP "$CALLS_IP"
}
# Every Compose command with calls on: the media name follows the origin, and the settings exist. Only the commands that start Flux (`up`,
# `demo`, `restore`, `upgrade`) make missing ones, with the DNS check; `down`, `logs`, `clean` and the others never stop at that check
# while no DNS record exists yet: they render the media server with placeholders for what is missing, and start nothing with them.
calls_env() {
  FLUX_LIVEKIT_DOMAIN=$(calls_domain); export FLUX_LIVEKIT_DOMAIN
  if [ -z "$(env_value FLUX_LIVEKIT_PUBLIC_IP)" ] || [ -z "$(env_value FLUX_LIVEKIT_API_KEY)" ] || [ -z "$(env_value FLUX_LIVEKIT_API_SECRET)" ]; then
    case "${COMMAND:-}" in
      up|demo|restore|upgrade|_upgrade-apply) calls_settings ;;
      *) [ -n "$(env_value FLUX_LIVEKIT_PUBLIC_IP)" ] || { FLUX_LIVEKIT_PUBLIC_IP=127.0.0.1; export FLUX_LIVEKIT_PUBLIC_IP; }
         [ -n "$(env_value FLUX_LIVEKIT_API_KEY)" ] || { FLUX_LIVEKIT_API_KEY=unused; export FLUX_LIVEKIT_API_KEY; }
         [ -n "$(env_value FLUX_LIVEKIT_API_SECRET)" ] || { FLUX_LIVEKIT_API_SECRET=unused; export FLUX_LIVEKIT_API_SECRET; } ;;
    esac
  fi
}
# The media ports to open; an unset one is its default (`sed 's/^$/…/'` would print nothing for an empty value, which has no line).
calls_ports() {
  tcp=$(env_value FLUX_LIVEKIT_ICE_TCP_PORT) udp=$(env_value FLUX_LIVEKIT_ICE_UDP_PORT) turn=$(env_value FLUX_LIVEKIT_TURN_UDP_PORT)
  printf '%s/tcp, %s/udp and %s/udp' "${tcp:-7881}" "${udp:-7882}" "${turn:-3478}"
}

# --- Compose project names. Each checkout gets its own stable default, derived from its
# absolute path and stored in the env file as FLUX_PROJECT on first use, so two clones never
# share containers, volumes or image tags. `./flux dev` uses <project>-dev, so hot-reload work
# never touches the `up` data. A shell FLUX_PROJECT overrides it and is announced.
path_hash() {
  if command -v sha256sum >/dev/null 2>&1; then printf '%s' "$FLUX_ROOT" | sha256sum | cut -c1-8
  elif command -v shasum >/dev/null 2>&1; then printf '%s' "$FLUX_ROOT" | shasum -a 256 | cut -c1-8
  else printf '%s' "$FLUX_ROOT" | cksum | cut -d' ' -f1
  fi
}
default_project() {
  base=$(basename -- "$FLUX_ROOT" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9\n' '-' | tr -d '\n' | cut -c1-24 | sed 's/^-*//; s/-*$//')
  if [ -z "$base" ] || [ "$base" = flux ]; then printf 'flux-%s' "$(path_hash)"; else printf 'flux-%s-%s' "$base" "$(path_hash)"; fi
}

resolve_project() {
  stored=$(env_file_value FLUX_PROJECT)
  own=${stored:-$(default_project)}
  if [ -n "${FLUX_PROJECT:-}" ]; then
    PROJECT=$FLUX_PROJECT
    [ "$PROJECT" = "$own" ] || warn "NOTE: FLUX_PROJECT=$PROJECT from the environment overrides this checkout's project ($own)."
  else
    PROJECT=$own
  fi
  case "$PROJECT" in
    [a-z0-9]*) ;;
    *) die "invalid Compose project name: $PROJECT" ;;
  esac
  case "$PROJECT" in *[!a-z0-9_-]*) die "invalid Compose project name: $PROJECT (use a-z, 0-9, - and _)" ;; esac
  DEV_PROJECT="${PROJECT}-dev"
}

# --- Ownership. A small marker volume records which checkout created a project. Commands
# that start, stop or delete a project refuse one that belongs to another checkout (for
# example a copied .env), or one whose data exists without a marker, unless --force-project.
marker() { printf '%s_flux-checkout' "$1"; }
project_owner() { docker volume inspect -f "{{ index .Labels \"$OWNER_LABEL\" }}" "$(marker "$1")" 2>/dev/null || true; }
project_has_resources() {
  [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$1")" ] ||
    [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$1")" ]
}
# Owner labels are written with FLUX_ROOT (pwd -P), but compare canonically anyway: a recorded
# path that reaches this checkout through a symlink (macOS /var -> /private/var) is the same
# checkout. A different checkout still resolves to a different path, and a recorded path that
# no longer exists only matches literally.
same_checkout() {
  [ -n "$1" ] || return 1
  [ "$1" = "$FLUX_ROOT" ] && return 0
  [ "$(CDPATH='' cd -- "$1" 2>/dev/null && pwd -P)" = "$FLUX_ROOT" ]
}
check_owner() {
  owner=$(project_owner "$1")
  [ -z "$owner" ] || same_checkout "$owner" || [ "${FORCE_PROJECT:-0}" = 1 ] ||
    die "Compose project $1 belongs to another checkout ($owner). Refusing to touch it. Set a different FLUX_PROJECT in ${ENV_FILE#"$FLUX_ROOT"/}, or pass --force-project if you really mean that project."
  if [ -z "$owner" ] && [ "${FORCE_PROJECT:-0}" != 1 ] && project_has_resources "$1"; then
    die "Compose project $1 has containers or volumes but no owner record, so it may belong to another checkout or a manual setup. Refusing to touch it; pass --force-project if it is yours."
  fi
  [ "${FORCE_PROJECT:-0}" != 1 ] || [ -z "$owner" ] || same_checkout "$owner" ||
    warn "WARNING: --force-project: acting on $1, which belongs to $owner."
  return 0
}
claim_project() {
  check_owner "$1"
  same_checkout "$(project_owner "$1")" && return 0
  docker volume rm "$(marker "$1")" >/dev/null 2>&1 || true
  docker volume create --label "$OWNER_LABEL=$FLUX_ROOT" --label "com.flux.project=$1" "$(marker "$1")" >/dev/null
}
release_project() { docker volume rm "$(marker "$1")" >/dev/null 2>&1 || true; }

port() { v=$(env_value FLUX_PORT); printf '%s' "${v:-8081}"; }
dev_port() { v=$(env_value FLUX_DEV_PORT); printf '%s' "${v:-5173}"; }
dev_origin() { printf 'http://127.0.0.1:%s' "$(dev_port)"; }
public_origin() { v=$(env_value FLUX_PUBLIC_ORIGIN); printf '%s' "${v:-http://127.0.0.1:$(port)}"; }

# 64 hex characters from the kernel CSPRNG: URL-safe for DATABASE_URL, no openssl needed.
random_hex() { od -An -N"${1:-32}" -tx1 /dev/urandom | tr -d ' \n'; }

# 32 random bytes as base64url (43 characters): the keyring token of encrypted workspaces (F-030).
random_b64url() { head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'; }

# The private configuration must be a readable regular file (or a link to one) when it exists.
check_env_file() {
  if [ -e "$ENV_FILE" ] || [ -L "$ENV_FILE" ]; then
    [ -f "$ENV_FILE" ] && [ -r "$ENV_FILE" ] || die "docker/.env exists but is not a readable regular file or a symlink to one; it was left unchanged. Resolve its configuration before continuing."
  fi
  return 0
}

# Writes KEY=value into an env file (replacing the line or appending it), via a temp file.
set_env_line() {
  file=$1 key=$2 value=$3
  # The temporary copy holds every secret of the file: create it private (0600), whatever the umask (#331 nit).
  (
    umask 077
    awk -v k="$key" -v v="$value" 'BEGIN { done = 0 }
      index($0, k "=") == 1 { if (!done) print k "=" v; done = 1; next }
      { print } END { if (!done) print k "=" v }' "$file" > "$file.flux-tmp"
  )
  cat "$file.flux-tmp" > "$file" && rm -f "$file.flux-tmp"
}

# Where `./flux up` keeps this project's AI key file (#1438): outside the checkout and the backups, per user.
background_key_dir() { printf '%s/flux/%s' "${XDG_STATE_HOME:-${HOME:?Set HOME or XDG_STATE_HOME}/.local/state}" "$PROJECT"; }

# Whether the Docker engine runs rootless: there the containers' user 1000 is not this host user.
docker_rootless() { docker info --format '{{json .SecurityOptions}}' 2>/dev/null | grep -q rootless; }

# AI works right after install (founder decision, 2026-11-13, #1438). While the settings name no key file and the operator has not
# set FLUX_PERSONAL_RUNS, this makes the 32-byte file that seals people's API keys, once, records its path and turns agents on
# API keys on (FLUX_PERSONAL_RUNS=on); people then connect AI in the app. `off`, or a key file of the operator's own, is left as
# it is, and an existing file is never replaced. The directory is private to this user (0700). The file is readable only by the
# user the containers run as (1000) where that is this user or root makes it theirs; otherwise (another host uid, a rootless
# engine) it is readable inside that private directory, so the container can open it. Its bytes are never printed.
ensure_background_key() {
  if [ -n "$(env_value FLUX_BACKGROUND_KEY_HOST_FILE)" ]; then check_background_key_file; return 0; fi
  [ -z "$(env_value FLUX_PERSONAL_RUNS | tr -d '[:space:]')" ] || return 0
  dir=$(background_key_dir)
  key="$dir/background.key"
  [ ! -L "$dir" ] && [ ! -L "$key" ] || die "$dir or its background.key is a symlink; remove it, or set FLUX_BACKGROUND_KEY_HOST_FILE yourself."
  old_umask=$(umask); umask 077
  mkdir -p "$dir" || die "Could not create $dir for the AI key file."
  # Only a directory of this user's own: another user could swap the file under it.
  [ -d "$dir" ] && [ ! -L "$dir" ] && [ -O "$dir" ] || die "$dir is not a directory of this user; remove it, or set FLUX_BACKGROUND_KEY_HOST_FILE yourself."
  chmod 700 "$dir"
  if [ ! -e "$key" ]; then
    rm -f "$key.flux-new"
    { (set -C; head -c 32 /dev/urandom > "$key.flux-new") && mv "$key.flux-new" "$key"; } || { rm -f "$key.flux-new"; die "Could not write the AI key file in $dir."; }
    say "Created the AI key file $key. It seals people's API keys: back it up with docker/.env, not with the database."
  fi
  umask "$old_umask"
  [ -f "$key" ] && [ "$(wc -c < "$key" | tr -d ' ')" = 32 ] || die "$key is not a 32-byte key file; move it aside, or set FLUX_BACKGROUND_KEY_HOST_FILE to the right one."
  uid=$(id -u)
  if [ "$uid" = 0 ]; then chown 1000:1000 "$key" && chmod 400 "$key"
  elif [ "$uid" = 1000 ] && ! docker_rootless; then chmod 400 "$key"
  else chmod 444 "$key"
  fi
  set_env_line "$ENV_FILE" FLUX_BACKGROUND_KEY_HOST_FILE "$key"
  set_env_line "$ENV_FILE" FLUX_PERSONAL_RUNS on
  say "Agents can run on people's own API keys: each person connects AI in Settings > AI. Set FLUX_PERSONAL_RUNS=off in docker/.env to turn that off."
}

# A key file named in the settings must be a file on this host before Compose mounts it: Docker would make a missing path a
# directory, and the API and worker would not start. A copied docker/.env or a restore on another machine names the old one.
check_background_key_file() {
  path=$(env_value FLUX_BACKGROUND_KEY_HOST_FILE)
  case "$path" in /*) ;; *) return 0 ;; esac
  [ -f "$path" ] || die "FLUX_BACKGROUND_KEY_HOST_FILE names $path, which is not a file on this machine. It seals people's API keys and no backup holds it: copy it here from the machine that made it, or empty FLUX_BACKGROUND_KEY_HOST_FILE and FLUX_PERSONAL_RUNS in ${ENV_FILE#"$FLUX_ROOT"/} so ./flux up makes a new one (people then connect their API keys again)."
}

# Creates the env file once, from the example, with fresh secrets. Never overwrites it.
ensure_env() {
  if [ -f "$ENV_FILE" ]; then
    say "Using existing ${ENV_FILE#"$FLUX_ROOT"/} (never overwritten)."
    ensure_background_key
    return 0
  fi
  [ -f "$ENV_EXAMPLE" ] || die "Missing $ENV_EXAMPLE"
  say "Creating ${ENV_FILE#"$FLUX_ROOT"/} with new random secrets..."
  draft="$ENV_FILE.flux-new"
  old_umask=$(umask); umask 077
  cp "$ENV_EXAMPLE" "$draft"
  umask "$old_umask"
  trap 'rm -f "$draft" "$draft.flux-tmp"' EXIT HUP INT TERM
  p="${FLUX_PORT:-8081}"
  set_env_line "$draft" FLUX_PROJECT "$PROJECT"
  set_env_line "$draft" FLUX_PORT "$p"
  set_env_line "$draft" FLUX_PUBLIC_ORIGIN "http://127.0.0.1:$p"
  set_env_line "$draft" POSTGRES_PASSWORD "$(random_hex 32)"
  # The integration-fixture endpoints are for the checks of a source checkout; a release leaves them off.
  from_release || set_env_line "$draft" FLUX_FIXTURE_TOKEN "$(random_hex 32)"
  set_env_line "$draft" FLUX_AUTH_SECRET "$(random_hex 32)"
  # The setup link's token (#1471): the first account, the owner, is made only from <origin>/setup#<token>.
  set_env_line "$draft" FLUX_SETUP_TOKEN "$(random_hex 32)"
  set_env_line "$draft" FLUX_KEYRING_TOKEN "$(random_b64url)"
  set_env_line "$draft" FLUX_KEY_PIN_SECRET "$(random_b64url)"
  set_env_line "$draft" FLUX_DEMO_OWNER_PASSWORD "demo-$(random_hex 8)"
  set_env_line "$draft" FLUX_DEMO_PARTNER_PASSWORD "demo-$(random_hex 8)"
  # Agent runtime secrets (F-022 T3): the service secret and the runtime's own. Generated now so
  # switching FLUX_AGENT_RUNTIME on needs nothing else; unused while it is off.
  set_env_line "$draft" FLUX_RUNTIME_MANAGER_SECRET "$(random_hex 32)"
  set_env_line "$draft" FLUX_RUNTIME_SECRET_1 "$(random_hex 32)"
  [ -z "${FLUX_MAILPIT_PORT:-}" ] || set_env_line "$draft" FLUX_MAILPIT_PORT "$FLUX_MAILPIT_PORT"
  [ -z "${FLUX_DEV_PORT:-}" ] || set_env_line "$draft" FLUX_DEV_PORT "$FLUX_DEV_PORT"
  # F-027 AST-1: only `./flux up` asks, only while it creates the file, and before the build.
  if [ "${ASK_RUNTIME:-0}" = 1 ]; then first_run_runtime_question "$draft"; fi

  # VAPID keys come from the pinned web-push package inside the application image (pulled or built).
  # Get the images and generate against the draft; the real env file appears only when complete.
  final_env=$ENV_FILE
  ENV_FILE=$draft
  get_images || { ENV_FILE=$final_env; die "Flux could not get its images; ${final_env#"$FLUX_ROOT"/} was not written."; }
  keys=$(compose_main run --rm --no-deps -T migrate \
    apps/worker/node_modules/.bin/web-push generate-vapid-keys --json 2>/dev/null) || keys=''
  ENV_FILE=$final_env
  public_key=$(printf '%s' "$keys" | sed -n 's/.*"publicKey":"\([^"]*\)".*/\1/p')
  private_key=$(printf '%s' "$keys" | sed -n 's/.*"privateKey":"\([^"]*\)".*/\1/p')
  if [ -n "$public_key" ] && [ -n "$private_key" ]; then
    set_env_line "$draft" FLUX_VAPID_PUBLIC_KEY "$public_key"
    set_env_line "$draft" FLUX_VAPID_PRIVATE_KEY "$private_key"
    # No contact is written (#1471): empty, the worker uses the https public address (FLUX_PUBLIC_ORIGIN), which Apple accepts. The
    # placeholder this wrote before is refused by Apple's push service, so iPhone and iPad got nothing.
  else
    warn "VAPID key generation failed; Web Push stays unavailable until you set FLUX_VAPID_PUBLIC_KEY and FLUX_VAPID_PRIVATE_KEY."
  fi
  # The AI key goes into the draft too, so docker/.env appears complete in one step, right before Flux starts (#1438).
  ENV_FILE=$draft
  ensure_background_key
  ENV_FILE=$final_env
  mv "$draft" "$ENV_FILE"
  trap - EXIT HUP INT TERM
  BUILT=1
  say "Wrote ${ENV_FILE#"$FLUX_ROOT"/}. Keep it private; it holds the database password and signing secret."
}

# --- Images (#1471, founder decision 5; F-043; docs/operations/install.md). One owner path: the folder unpacked from a release's
# flux.tar.gz holds docker/release.env (written by the release workflow: the version, its source commit, its schema and the three images
# pinned by digest), and every command runs docker/compose.yaml with exactly those images. `up` pulls only the ones this Docker does not
# have yet, so a host whose images were loaded beforehand (docker load) needs no registry. A source checkout has no docker/release.env:
# that is the developer's path (docs/development/containers.md), and the launcher builds the images from the checkout.
from_release() { [ -f "$RELEASE_FILE" ]; }
release_value() { sed -n "s/^$1=//p" "${2:-$RELEASE_FILE}" | tail -n 1; }
RELEASE_IMAGE_KEYS='FLUX_RELEASE_IMAGE FLUX_RELEASE_DATABASE_IMAGE FLUX_RELEASE_RUNTIME_IMAGE'
# Prints what is wrong with the release file $1, or nothing: a version, a schema, and each image named by a sha256 digest.
release_file_problem() {
  case "$(release_value FLUX_RELEASE_VERSION "$1")" in v[0-9]*.[0-9]*.[0-9]*) ;; *) say "it names no version"; return 0 ;; esac
  case "$(release_value FLUX_RELEASE_SCHEMA "$1")" in ''|*[!0-9]*) say "it names no schema"; return 0 ;; esac
  for key in $RELEASE_IMAGE_KEYS; do
    digest=$(release_value "$key" "$1"); digest=${digest#*@sha256:}
    case "$(release_value "$key" "$1")" in *@sha256:*) ;; *) say "$key is not an image pinned by digest"; return 0 ;; esac
    case "$digest" in *[!0-9a-f]*) say "$key is not an image pinned by digest"; return 0 ;; esac
    [ "${#digest}" = 64 ] || { say "$key is not an image pinned by digest"; return 0; }
  done
}
select_image_source() {
  from_release || return 0
  problem=$(release_file_problem "$RELEASE_FILE")
  [ -z "$problem" ] || die "docker/release.env is damaged: $problem. Unpack this release's flux.tar.gz again (docs/operations/install.md)."
  COMPOSE_MAIN="$FLUX_ROOT/docker/compose.yaml"
  COMPOSE_RUNTIME="$FLUX_ROOT/docker/compose.runtime.yaml"
}
# The release's images, for docker/compose.yaml and compose.runtime.yaml. Exported, so they win over anything in docker/.env.
release_images_env() {
  from_release || return 0
  for key in $RELEASE_IMAGE_KEYS; do
    eval "$key=\$(release_value $key)"
    export "${key?}"
  done
}
# The application and database images: pulled for a release, built in a source checkout.
get_images() {
  if from_release; then pull_images; else build_main; fi
}
get_runtime_images() {
  if from_release; then pull_images --profile runtime; return; fi
  say "Building the agent runtime ($(runtime_value))..."
  compose_main --profile runtime build runtime-install runtime-1
}
# Every image the services would run (the optional overlays' too) that this Docker does not have. Each is pinned by digest, so one that
# is present is the same image: nothing is downloaded twice, and an offline host needs nothing but loaded images.
pull_images() {
  images=$(compose_main "$@" config --images) || die "Docker Compose could not read this release's files (see above)."
  missing=''
  for image in $(printf '%s\n' "$images" | sort -u); do
    docker image inspect "$image" >/dev/null 2>&1 || missing="$missing $image"
  done
  [ -n "$missing" ] || return 0
  say "Downloading Flux $(release_value FLUX_RELEASE_VERSION) (images pinned by digest; the first time takes a few minutes)..."
  for image in $missing; do
    docker pull --quiet "$image" >/dev/null || { warn "Could not download $image. Check this server's network and that it reaches the registry, then run the command again."; return 1; }
  done
}

build_main() {
  say "Building Flux from this checkout (the developer's path; the first build takes a few minutes)..."
  # The application image and Flux's database image (F-042, docker/database).
  if [ "${FLUX_NO_CACHE:-}" = 1 ]; then compose_main build --no-cache migrate db; else compose_main build migrate db; fi
}

# --- Agent runtime (F-022 AIM-3, T3 #278; docs/operations/agent-runtime.md). FLUX_AGENT_RUNTIME empty,
# the default, is off: no runtime service runs. On, `up` starts the `runtime` profile. No service ever
# gets a Docker socket; one runtime in compose.source.yaml serves everyone (#860).
runtime_value() { env_value FLUX_AGENT_RUNTIME | tr -d ' '; }
runtime_on() { [ -n "$(runtime_value)" ]; }
check_runtime_switch() {
  value=$(runtime_value)
  # Any of claude_code, codex, antigravity (C-82) and pi (#1441: API-key agents in pi), comma-separated, each at most once.
  seen=,
  for part in $(printf '%s' "$value" | tr ',' ' '); do
    case "$part" in claude_code|codex|antigravity|pi) ;; *) seen=bad ;; esac
    case "$seen" in *",$part,"*|bad) die "FLUX_AGENT_RUNTIME must be empty (off) or a comma-separated list of claude_code, codex, antigravity and pi, each once; it is '$value'." ;; esac
    seen="$seen$part,"
  done
  case "$value" in ,*|*,|*,,*) die "FLUX_AGENT_RUNTIME must be empty (off) or a comma-separated list of claude_code, codex, antigravity and pi, each once; it is '$value'." ;; esac
  case ",$value," in
    *,claude_code,*)
      [ -n "$(env_value FLUX_AGENT_RUNTIME_COMMERCIAL_TERMS)" ] || die "FLUX_AGENT_RUNTIME includes claude_code. Running Claude Code for others needs Anthropic's Commercial Terms: agree to them with Anthropic first, then set FLUX_AGENT_RUNTIME_COMMERCIAL_TERMS=<YYYY-MM-DD> (the date you agreed) in ${ENV_FILE#"$FLUX_ROOT"/}. Flux records that statement; it does not verify it. See docs/operations/agent-runtime.md." ;;
  esac
  return 0
}
# --- Subscription sign-in question (F-027 AST-1, #410; docs/operations/agent-runtime.md). The first
# interactive `./flux up` and `./flux ai on` ask whether people may sign in with their own ChatGPT and
# Claude subscriptions. Enter means yes and enables Codex; Claude Code needs a typed `y`, because it is
# the operator's Commercial Terms statement and a default answer must not make a legal statement. The
# host is checked first: the questions are not shown on a host whose engine cannot run the runtime.
interactive() { [ -t 0 ] && [ -t 1 ]; }

# The image of the one throwaway check container: a release's application image, which `up` pulls anyway; in a source checkout the
# first Dockerfile base image (pinned by digest), which the build pulls. Either way the check costs nothing extra.
runtime_probe_image() {
  if from_release; then release_value FLUX_RELEASE_IMAGE; return; fi
  sed -n 's/^FROM \(node@sha256:[0-9a-f]\{64\}\) AS .*/\1/p' "$FLUX_ROOT/docker/Dockerfile" 2>/dev/null | head -n 1
}

# Prints one line saying why the Docker engine cannot run the agent runtime, or nothing when it can
# (AIM-3: Linux 6.7 or later for Landlock ABI 4 with Landlock active, Yama ptrace_scope of 1 or higher, `internal` networks, memory, CPU and process limits). It asks
# the engine, not this machine: the runtime runs in the engine's kernel. Flux AI needs it (#1441, RT-1): a Linux host.
runtime_host_problem() {
  info=$(docker info --format '{{json .}}' 2>/dev/null) || { say "the Docker engine did not report its settings"; return 0; }
  case "$info" in *'"OSType":"linux"'*) ;; *) say "the Docker engine is not a Linux engine"; return 0 ;; esac
  # The runtime needs Landlock ABI 4, which came with Linux 6.7 (founder decision 2026-11-13, #1441): on an older kernel it does not
  # start, so Flux AI is off. The engine's kernel version stands for it here; the runtime's own start check probes Landlock itself.
  kernel=$(printf '%s' "$info" | sed -n 's/.*"KernelVersion":"\([0-9][0-9]*\)\.\([0-9][0-9]*\)[^"]*".*/\1 \2/p')
  major=${kernel% *} minor=${kernel#* }
  if [ -z "$kernel" ] || [ "$major" -lt 6 ] || { [ "$major" -eq 6 ] && [ "$minor" -lt 7 ]; }; then
    say "Flux AI needs a newer Linux (kernel 6.7 or later, e.g. Ubuntu 24.04 or Debian 13)."; return 0
  fi
  for limit in MemoryLimit CpuCfsQuota PidsLimit; do
    case "$info" in *"\"$limit\":true"*) ;; *) say "the Docker engine cannot set the memory, CPU and process limits the runtime has ($limit is off)"; return 0 ;; esac
  done
  net="flux-ai-check-$$"
  if docker network create --internal "$net" >/dev/null 2>&1; then
    docker network rm "$net" >/dev/null 2>&1 || say "Could not remove the temporary Docker network $net; remove it with: docker network rm $net" >&2
  else
    say "the Docker engine cannot create an internal network, which the runtime needs"; return 0
  fi
  image=$(runtime_probe_image)
  [ -n "$image" ] || { say "the check image was not found in docker/Dockerfile"; return 0; }
  code=0
  scope=$(docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint cat "$image" /proc/sys/kernel/yama/ptrace_scope 2>/dev/null) || code=$?
  if [ "$code" -ge 125 ]; then say "a check container could not be run on the Docker engine (is Docker Hub reachable?)"; return 0; fi
  case "$scope" in
    1|2|3) ;;
    '') say "the engine's kernel has no Yama ptrace_scope of 1 or higher: run Flux on a Linux host whose kernel has Yama."; return 0 ;;
    *) say "the host has no Yama ptrace_scope of 1 or higher (kernel.yama.ptrace_scope=$scope). Fix it now: \`sudo sysctl -w kernel.yama.ptrace_scope=1\`. Keep it after a restart: \`echo 'kernel.yama.ptrace_scope = 1' | sudo tee /etc/sysctl.d/90-flux.conf\`."; return 0 ;;
  esac
  # Landlock has to be active, not only built in (#1543): a kernel of 6.7 or later can leave it out of its active security modules (Proxmox VE
  # builds it but starts it only with `lsm=landlock,...`), and the runtime then refuses to start. The engine's own list is mounted read-only
  # into one more throwaway container, which cannot see it otherwise; `label=disable` because SELinux keeps a confined container from
  # reading securityfs. The list is cut to the characters a module name has before it is written anywhere.
  code=0
  lsm=$(docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --security-opt label=disable \
    --mount type=bind,source=/sys/kernel/security/lsm,target=/flux-host-lsm,readonly --entrypoint cat "$image" /flux-host-lsm 2>/dev/null) || code=$?
  if [ "$code" -ne 0 ]; then say "the engine does not show its active security modules (/sys/kernel/security/lsm), so Landlock, which Flux AI needs, could not be checked."; return 0; fi
  lsm=$(printf '%s' "$lsm" | tr -cd 'a-z0-9_,')
  case ",$lsm," in
    *,landlock,*) ;;
    *) say "Landlock is not active in the engine's kernel (active: ${lsm:-none}). Add landlock first to its lsm= boot parameter, keeping the others, e.g. lsm=landlock,lockdown,yama,integrity,apparmor, then reboot."; return 0 ;;
  esac
  return 0
}

# Prints a prompt and reads the answer into ANSWER. False at the end of input (Ctrl-D): nothing is decided.
ask_line() {
  printf '%s ' "$1"
  if read -r ANSWER; then return 0; fi
  printf '\n'
  return 1
}
# Enter or y: yes. n or no: no. Anything else is asked again, then counts as no.
ask_subscriptions() {
  say "Let people on this Flux sign in with their own ChatGPT and Claude"
  say "subscriptions? Flux runs the official Codex and Claude Code for each"
  prompt="person, each isolated from the others.  [Y/n]"
  tries=0
  while [ "$tries" -lt 3 ]; do
    ask_line "$prompt" || return 1
    case "$ANSWER" in ''|y|Y|yes|Yes|YES) return 0 ;; n|N|no|No|NO) return 1 ;; esac
    say "Please answer y or n."
    prompt="[Y/n]"
    tries=$((tries + 1))
  done
  return 1
}
# Only a typed y (or yes) says it. Enter, n and anything else do not make the statement.
ask_commercial_terms() {
  say "Claude Code also needs the person who runs this Flux to accept"
  say "Anthropic's Commercial Terms (for example by creating a Console"
  ask_line "organization). Have you accepted them?  [y/N]" || return 1
  case "$ANSWER" in y|Y|yes|Yes|YES) return 0 ;; *) return 1 ;; esac
}
# The plan CLIs of a FLUX_AGENT_RUNTIME value: everything but pi, which runs agents on API keys (#1441).
plan_clients() { printf '%s' ",$1," | sed -e 's/,pi,/,/g' -e 's/^,*//' -e 's/,*$//'; }
# $1 is the current FLUX_AGENT_RUNTIME. Sets AI_RUNTIME (the value to write) and AI_TERMS (the date of the
# Commercial Terms statement, or empty). False when nothing is to be written; an existing client is never
# removed, so `./flux ai on` on a configured instance can only add Claude Code.
ask_runtime_questions() {
  AI_RUNTIME=$1 AI_TERMS=''
  if [ -z "$(plan_clients "$AI_RUNTIME")" ]; then
    if ask_subscriptions; then
      AI_RUNTIME=${AI_RUNTIME:+$AI_RUNTIME,}codex
      say ""
      case ",$AI_RUNTIME," in
        *,claude_code,*) ;;
        *) if ask_commercial_terms; then AI_RUNTIME="$AI_RUNTIME,claude_code" AI_TERMS=$(date +%Y-%m-%d); fi ;;
      esac
    fi
  else
    case ",$AI_RUNTIME," in
      *,claude_code,*) ;;
      *) if ask_commercial_terms; then AI_RUNTIME="$AI_RUNTIME,claude_code" AI_TERMS=$(date +%Y-%m-%d); fi ;;
    esac
  fi
  # Every agent runs in the runtime (#1441, RT-1): API keys in pi, whatever the answers about subscriptions.
  case ",$AI_RUNTIME," in *,pi,*) ;; *) AI_RUNTIME="${AI_RUNTIME:+$AI_RUNTIME,}pi" ;; esac
  [ "$AI_RUNTIME" != "$1" ]
}
# Writes the answer (AI_RUNTIME, AI_TERMS) into the env file $1 and says what it means. The runtime that runs a plan also runs
# agents on API keys in pi (founder decision 2026-11-13, #1441: every API key runs in pi), so pi comes with every answer.
write_runtime_answer() {
  case ",$AI_RUNTIME," in *,pi,*) ;; *) AI_RUNTIME="$AI_RUNTIME,pi" ;; esac
  set_env_line "$1" FLUX_AGENT_RUNTIME "$AI_RUNTIME"
  ! grep -q '^FLUX_AGENT_RUNTIME_OFF_REASON=.' "$1" || set_env_line "$1" FLUX_AGENT_RUNTIME_OFF_REASON ""
  [ -z "$AI_TERMS" ] || set_env_line "$1" FLUX_AGENT_RUNTIME_COMMERCIAL_TERMS "$AI_TERMS"
  say ""
  if [ -z "$(plan_clients "$AI_RUNTIME")" ]; then
    say "Subscription sign-in stays off; agents on API keys run in pi in the agent runtime. ./flux ai on turns sign-in on later."
    return 0
  fi
  say "Subscription sign-in is on for: $(plan_clients "$AI_RUNTIME"). Agents on API keys run in pi in the same runtime."
  case ",$AI_RUNTIME," in
    *,claude_code,*) [ -z "$AI_TERMS" ] || say "Your statement that you accepted Anthropic's Commercial Terms on $AI_TERMS is saved in ${ENV_FILE#"$FLUX_ROOT"/}; Flux records it when it starts and does not check it." ;;
    *) say "Claude Code stays off until you accept Anthropic's Commercial Terms: ./flux ai on asks again." ;;
  esac
}
# The first `./flux up`, while it creates the env file $1. The agent runtime is on by default where the host can run it
# (founder decisions 2026-11-13, #1441 and #1438: AI works right after install): without a terminal the default answer applies
# (Codex on; Claude Code never without a typed yes, as it is the operator's Commercial Terms statement), and with one the question
# is asked with that default. On a host that cannot run it, it stays off and the reason is kept for Settings > AI
# (FLUX_AGENT_RUNTIME_OFF_REASON). Nothing is asked or checked when FLUX_AGENT_RUNTIME is set in the environment (even empty).
first_run_runtime_question() {
  [ -z "${FLUX_AGENT_RUNTIME+x}" ] || return 0
  problem=$(runtime_host_problem)
  if [ -n "$problem" ]; then
    say "AI agents stay off, as the agent runtime cannot run here: ${problem%.}. See docs/operations/agent-runtime.md."
    set_env_line "$1" FLUX_AGENT_RUNTIME_OFF_REASON "$problem"
    return 0
  fi
  if ! interactive; then
    AI_RUNTIME=codex,pi AI_TERMS=''
    write_runtime_answer "$1"
    return 0
  fi
  ask_runtime_questions '' && write_runtime_answer "$1"
}

runtime_services() { printf 'runtime-manager runtime-egress runtime-install runtime-1'; }
# Adds any missing runtime secret (a hand-written docker/.env). Existing values are never changed.
ensure_runtime_secrets() {
  [ -n "$(env_value FLUX_RUNTIME_MANAGER_SECRET)" ] || set_env_line "$ENV_FILE" FLUX_RUNTIME_MANAGER_SECRET "$(random_hex 32)"
  [ -n "$(env_value FLUX_RUNTIME_SECRET_1)" ] || { set_env_line "$ENV_FILE" FLUX_RUNTIME_SECRET_1 "$(random_hex 32)"; say "Added FLUX_RUNTIME_SECRET_1 to ${ENV_FILE#"$FLUX_ROOT"/}."; }
}
# What the runtime may use, from what the server has (#860): its memory less 1.25 GiB for Flux itself, and all its CPUs but one.
# How many agents run at once follows from the memory (about 2 on 4 GB). docker/.env wins when it sets them.
runtime_limits() {
  if [ -z "$(env_value FLUX_RUNTIME_MEMORY)" ]; then
    bytes=$(docker info --format '{{.MemTotal}}' 2>/dev/null || true)
    case "$bytes" in ''|*[!0-9]*) bytes=0 ;; esac
    megabytes=$((bytes / 1048576 - 1280))
    [ "$megabytes" -ge 1280 ] || megabytes=1280
    export FLUX_RUNTIME_MEMORY="${megabytes}m"
  fi
  if [ -z "$(env_value FLUX_RUNTIME_CPUS)" ]; then
    cpus=$(docker info --format '{{.NCPU}}' 2>/dev/null || true)
    case "$cpus" in ''|*[!0-9]*) cpus=2 ;; esac
    if [ "$cpus" -gt 1 ]; then cpus=$((cpus - 1)); else cpus=1; fi
    export FLUX_RUNTIME_CPUS="$cpus"
  fi
}
# The one line a runtime that refused to start wrote, with the fix; nothing when it did not refuse.
# A runtime that started again after the fix logs `ready` after the old refusal in the same container's log: only a refusal that is
# the last of the two is one.
runtime_refusal() {
  compose_main --profile runtime logs --no-color --no-log-prefix runtime-1 2>/dev/null \
    | sed -n -e 's/^{"event":"runtime_refused","message":"\(.*\)"}$/\1/p' -e 's/^{"event":"ready",.*$/READY/p' | tail -n 1 | grep -v '^READY$' || true
}
runtime_volumes() {
  docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" | grep -E "^${PROJECT}_runtime-([1-9][0-9]*-data|tools)\$" || true
}
# Runtime networks no container uses any more (the runtime was switched off, or the project started before #744
# attached the API to them) still hold address pools; remove them. A network in use is left alone.
remove_idle_runtime_networks() {
  for network in $(docker network ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Name}}' | grep -E "^${PROJECT}_runtime-" || true); do
    docker network rm "$network" >/dev/null 2>&1 || true
  done
}
# Docker reports a full address pool as one line in the middle of the Compose output; say what it means (#744).
explain_address_pools() {
  probe="flux-pool-probe-$$"
  if probe_error=$(docker network create "$probe" 2>&1 >/dev/null); then
    docker network rm "$probe" >/dev/null 2>&1 || true
    return 0
  fi
  case "$probe_error" in
    *"address pools have been fully subnetted"*|*"could not find an available, non-overlapping"*)
      warn "Docker has no free network address pool left: every Compose project takes one per network (a Flux project"
      warn "takes 2, or 10 with the agent runtime on), and a stock Docker daemon has about 30. Stop projects you do not"
      warn "need with 'docker compose -p <project> down' (see 'docker network ls'), or give the daemon smaller pools"
      warn "(default-address-pools in /etc/docker/daemon.json); see docs/operations/troubleshooting.md#docker-address-pools." ;;
  esac
}
# Stops and removes the runtime containers; its volumes (and so people's logins) stay.
stop_runtime() {
  [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=runtime-manager")" ] || return 0
  say "FLUX_AGENT_RUNTIME is empty: stopping the agent runtime. Its volumes and logins are kept (./flux runtime purge removes them)."
  # shellcheck disable=SC2046
  compose_main --profile runtime rm -sf $(runtime_services) >/dev/null 2>&1 || warn "Could not remove every agent runtime container."
}
# Stop HTTP/worker admission before destructive cleanup, even if the database cannot answer.
# Keep the durable block after any failure; a retry reuses its server-generated purge ID.
runtime_prepare_cleanup() {
  compose_main stop api worker >/dev/null || die "Could not stop runtime admission; cleanup was not started."
  runtime_purge_id=
  if docker volume inspect "${PROJECT}_pgdata" >/dev/null 2>&1; then
    runtime_purge_reply=$(image_op runtime-begin-purge) || die "Runtime cleanup admission could not be fenced. API and worker remain stopped; repair the database and retry."
    # A database that never ran the migration has no admission table to fence:
    # the operation answers FLUX_RUNTIME_PURGE none and cleanup proceeds unfenced.
    case "$runtime_purge_reply" in
      'FLUX_RUNTIME_PURGE none') runtime_purge_id= ;;
      *)
        runtime_purge_id=$(printf '%s\n' "$runtime_purge_reply" | sed -n 's/^FLUX_RUNTIME_PURGE //p')
        printf '%s\n' "$runtime_purge_id" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' \
          || die "Runtime cleanup fence was not confirmed. API and worker remain stopped."
        ;;
    esac
  fi
}
# Best effort before the runtime's volumes are deleted: each CLI signs out (the vendor ends the session where it
# can), each binding directory is deleted and each supervisor confirms an empty /data.
runtime_sign_out() {
  runtime_sign_out_result=unconfirmed
  runtime_not_installed=
  [ -n "$(runtime_volumes | grep -- '-data$' || true)" ] || return 0
  say "Signing out the agent runtime logins first (best effort)..."
  if ! docker image inspect "$(runtime_image_ref)" >/dev/null 2>&1 || ! docker image inspect "$(image_ref)" >/dev/null 2>&1; then
    warn "The runtime images are not on this Docker, so the logins cannot be signed out; they are deleted with the volumes. Owners should end those sessions in their Claude or ChatGPT account settings."
    return 0
  fi
  ensure_runtime_secrets
  runtime_limits
  if ! compose_main --profile runtime up -d --no-deps runtime-manager runtime-egress runtime-1 >/dev/null 2>&1; then
    warn "Could not start the agent runtime to sign out; the logins are deleted with the volumes. Owners should end those sessions in their Claude or ChatGPT account settings."
    return 0
  fi
  tries=0
  until runtime_sign_out_report=$(compose_main exec -T runtime-manager node apps/runtime/dist/manager/cli.js sign-out-all); do
    printf '%s\n' "$runtime_sign_out_report"
    tries=$((tries + 1))
    if [ "$tries" -ge 10 ]; then
      warn "Not every agent runtime login could be signed out; the files are deleted anyway. Owners should end those sessions in their Claude or ChatGPT account settings."
      return 0
    fi
    sleep 2
  done
  printf '%s\n' "$runtime_sign_out_report"
  # A failed attempt may already have deleted a binding directory. A later empty retry
  # cannot prove that its vendor session ended, so keep that failure in owner history.
  if [ "$tries" -eq 0 ]; then
    runtime_sign_out_result=confirmed
    # A runtime that found no CLI and no files for a client confirms nothing by itself: the database accepts such a
    # client only while its durable history shows no login was started for it (#480).
    runtime_not_installed=$(printf '%s\n' "$runtime_sign_out_report" | sed -n 's/^FLUX_RUNTIME_NOT_INSTALLED \([0-9a-f-][0-9a-f-]*\) \([a-z_][a-z_]*\)$/\1:\2/p' | tr '\n' ' ')
  fi
}

# The migrator (app/tooling/migrate.ts) refused a database that Flux v0.1 wrote (#1176): its message is in the migrate log. Compose has already
# replaced the old API and worker by then, so say so, and that the data is untouched.
die_if_v01_refused() {
  compose_main logs --no-color migrate 2>/dev/null | grep -q 'FLUX_V01_DATABASE' || return 0
  die "Flux v0.2 does not upgrade this database (see the message above). Its data is untouched, but v0.1's API and worker are stopped now. To go on with v0.1, check out its v0.1.0 files again and run ./flux up; to start v0.2, install it fresh as the message says."
}

# A keyring that refused to start, or locked itself because its swap limit was reset while it ran (#1559, `systemctl daemon-reload`), says why
# in its log: its last such line, when no "ready" came after it. Encrypted spaces stay locked then; everything else works, so this only warns.
keyring_notice() {
  keyring_line=$(compose_main logs --no-color --no-log-prefix keyring 2>/dev/null | grep -E '^Flux keyring (ready|refuses to start|locked itself)' | tail -n 1) || true
  case "$keyring_line" in 'Flux keyring refuses'*|'Flux keyring locked'*) warn "$keyring_line" ;; esac
  return 0
}

start_main() {
  check_runtime_switch
  if calls_on; then calls_settings; fi
  if runtime_on; then ensure_runtime_secrets; runtime_limits; fi
  [ "${BUILT:-0}" = 1 ] || get_images || die "Flux could not get its images."
  if runtime_on; then get_runtime_images || die "Flux could not get the agent runtime's images."; fi
  # Compose leaves a running container alone: a runtime that refused starts again, so it looks at the host again (#860).
  if runtime_on && [ -n "$(runtime_refusal)" ]; then compose_main --profile runtime rm -fs runtime-1 >/dev/null 2>&1 || true; fi
  say "Migrating and starting..."
  say_ocr_worker_memory
  # files-init gives the non-root API and worker their files volume; `up` then waits for
  # PostgreSQL, runs the one-shot migration and starts API and worker only if it succeeded.
  compose_main --profile setup run --rm files-init >/dev/null
  if runtime_on; then
    # runtime-install runs first (a no-op unless claude_code is on); the runtime then starts. One that refuses (an unmet
    # host requirement, #860) stays red: this fails with its one message and the fix, and Flux is not reported healthy.
    compose_main --profile runtime up -d --wait --wait-timeout "$WAIT_TIMEOUT" api worker runtime-manager runtime-egress runtime-1 \
      || { refused=$(runtime_refusal); [ -z "$refused" ] || die "$refused"
        compose_main --profile runtime logs --no-color --tail 60 migrate api worker runtime-install runtime-manager runtime-egress runtime-1 >&2 || true; die_if_v01_refused; keyring_notice; explain_address_pools; die "Flux did not become healthy. See the logs above."; }
  else
    compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" api worker \
      || { compose_main logs --no-color --tail 60 migrate api worker >&2 || true; die_if_v01_refused; keyring_notice; explain_address_pools; die "Flux did not become healthy. See the logs above."; }
    stop_runtime
    remove_idle_runtime_networks
  fi
  keyring_notice
  embeddings_on || remove_when_off embeddings "Local embeddings are off: removing their container (the downloaded model stays in its volume)."
  https_on || remove_when_off proxy "The bundled HTTPS proxy is off (the origin is not https, or FLUX_TRUSTED_PROXIES names your own proxy): removing it (its certificates stay in its volume)."
  calls_on || remove_when_off livekit "Calls are off: removing the media server."
}

# A switch back to off (FLUX_EMBEDDINGS, an https origin, FLUX_CALLS): Compose no longer knows the overlay's service, so `up` would leave
# its container running as an orphan (the embedding server holding about 3 GiB, Caddy holding ports 80 and 443, LiveKit its media
# ports). Remove it, and the overlay's networks once nothing uses them; volumes stay until ./flux clean.
remove_when_off() { # service message
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1")
  [ -n "$ids" ] || return 0
  # A service of that name that docker/compose.override.yaml defines is the operator's own: Compose knows it, so it is no orphan.
  ! compose_main config --services 2>/dev/null | grep -qx "$1" || return 0
  say "$2"
  # shellcheck disable=SC2086 # one id per word
  docker rm -f $ids >/dev/null || warn "Could not remove the $1 container; remove it with: docker rm -f $ids"
  for network in $(docker network ls --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Name}}' | grep -E "^${PROJECT}_(edge|livekit-signal|livekit-media)\$" || true); do
    docker network rm "$network" >/dev/null 2>&1 || true   # Docker refuses a network that is in use: an overlay that is on keeps its own.
  done
}

# Development demo only. True only for an origin that is exactly scheme://host[:port] with
# scheme http or https, host localhost, [::1] or a valid 127.0.0.0/8 dotted quad, and a
# numeric port: no userinfo, path, query or fragment. Anything else looks like a deployment.
is_loopback_origin() {
  case "$1" in
    http://*) rest=${1#http://} ;;
    https://*) rest=${1#https://} ;;
    *) return 1 ;;
  esac
  case "$rest" in ''|*[/?#@\\%\ ]*) return 1 ;; esac
  case "$rest" in
    '[::1]') return 0 ;;
    '[::1]:'*) valid_port "${rest#\[::1\]:}"; return ;;
    *'['*|*']'*) return 1 ;;
  esac
  host=${rest%%:*}
  if [ "$host" != "$rest" ]; then valid_port "${rest#*:}" || return 1; fi
  [ "$host" = localhost ] && return 0
  loopback_ipv4 "$host"
}
valid_port() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  [ "${#1}" -le 5 ] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}
loopback_ipv4() {
  case "$1" in *[!0-9.]*|.*|*.|*..*) return 1 ;; esac
  old_ifs=$IFS; IFS=.
  # shellcheck disable=SC2086
  set -- $1
  IFS=$old_ifs
  [ $# -eq 4 ] && [ "$1" = 127 ] || return 1
  for octet in "$2" "$3" "$4"; do
    case "$octet" in 0?*) return 1 ;; esac  # no leading zeros (octal in some parsers)
    [ "${#octet}" -le 3 ] && [ "$octet" -le 255 ] || return 1
  done
}

ensure_demo_passwords() {
  for key in FLUX_DEMO_OWNER_PASSWORD FLUX_DEMO_PARTNER_PASSWORD; do
    if ! env_file_has "$key"; then
      # Adds a missing key only; existing lines are left exactly as they are.
      printf '# Added by ./flux demo: password for a development demo account.\n%s=demo-%s\n' "$key" "$(random_hex 8)" >> "$ENV_FILE"
    fi
  done
}

print_logins() {
  url=$1
  say ""
  say "Flux demo is ready:  $url"
  say ""
  say "  Ada Kowalska (company owner)    ada@demo.flux.test    $(env_value FLUX_DEMO_OWNER_PASSWORD)"
  say "  Jonas Berg   (member)           jonas@demo.flux.test  $(env_value FLUX_DEMO_PARTNER_PASSWORD)"
  say ""
  say "Passwords are stored in ${ENV_FILE#"$FLUX_ROOT"/}. Demo data is for local development only."
}

# What the sign-in plans are, in a few words, from FLUX_AGENT_RUNTIME (F-027).
ai_status() {
  st_chatgpt=off st_claude=off
  case ",$(runtime_value)," in *,codex,*) st_chatgpt=on ;; esac
  case ",$(runtime_value)," in *,claude_code,*) st_claude=on ;; esac
  # Google AI plans (Antigravity, C-82) only when the operator added antigravity to FLUX_AGENT_RUNTIME.
  st_google=''
  case ",$(runtime_value)," in *,antigravity,*) st_google='; Google AI plans on' ;; esac
  if [ "$st_chatgpt" = on ] && [ "$st_claude" = on ]; then say "ChatGPT and Claude plans on$st_google"
  elif [ "$st_chatgpt" = on ]; then say "ChatGPT plans on, Claude plans off (./flux ai on turns them on)$st_google"
  elif [ "$st_claude" = on ]; then say "Claude plans on, ChatGPT plans off$st_google"
  elif [ -n "$st_google" ]; then say "Google AI plans on; ChatGPT and Claude plans off"
  else say "plans off (./flux ai on lets people sign in with their ChatGPT or Claude plan)"
  fi
}

# The newest archive of this project in the backup folder, as its date, or nothing.
last_backup_date() {
  newest=$(ls -t "$BACKUP_DIR" 2>/dev/null | grep "^flux-backup-$PROJECT-[0-9]\{8\}T[0-9]\{6\}Z-[0-9a-f]*\.tar\$" | head -n 1) || true
  printf '%s' "$newest" | sed -n 's/^.*-\([0-9]\{4\}\)\([0-9]\{2\}\)\([0-9]\{2\}\)T.*$/\1-\2-\3/p'
}

# The end of `./flux up` (#1471): what is on and what is still to do, one plain line each, read from docker/.env and the backup folder.
# It starts nothing and asks nothing.
up_status() {
  say ""
  say "Status"
  if [ -n "$(env_value FLUX_SMTP_URL)" ]; then st_email="on"
  else st_email="off (set FLUX_SMTP_URL and FLUX_MAIL_FROM in ${ENV_FILE#"$FLUX_ROOT"/} to send email)"; fi
  if [ -z "$(env_value FLUX_VAPID_PUBLIC_KEY)" ]; then st_push="off (no VAPID keys in ${ENV_FILE#"$FLUX_ROOT"/})"
  else
    case "$(public_origin)" in
      https://*) st_push="on" ;;
      *) st_push="on for this computer; iPhone and iPad need an https address (FLUX_PUBLIC_ORIGIN)" ;;
    esac
  fi
  # Built-in HTTPS and calls (#1471, decisions 3 and 4): the switches themselves; the lines above say what is left to do.
  if https_on; then st_address="$(public_origin) (HTTPS by the bundled Caddy)"
  else case "$(public_origin)" in https://*) st_address="$(public_origin) (HTTPS by your own proxy)" ;; *) st_address=$(public_origin) ;; esac; fi
  if calls_on; then st_calls="on (open $(calls_ports) to this server)"
  else st_calls="off (FLUX_CALLS=on in ${ENV_FILE#"$FLUX_ROOT"/} turns them on)"; fi
  st_last=$(last_backup_date)
  if [ -n "$st_last" ]; then st_backups="last one $st_last, in ${BACKUP_DIR#"$FLUX_ROOT"/}"
  else st_backups="none yet (run ./flux backup, and add it to cron: docs/operations/backup-restore.md)"; fi
  say "  Address   $st_address"
  say "  Email     $st_email"
  say "  Push      $st_push"
  say "  AI        $(ai_status)"
  say "  Calls     $st_calls"
  say "  Backups   $st_backups"
}

cmd_up() {
  [ "$#" -eq 0 ] || die "up: unknown option $1 (up takes no options; use ./flux dev for hot reload)"
  need_docker
  claim_project "$PROJECT"
  ASK_RUNTIME=1
  ensure_env
  ensure_setup_token
  start_main
  say ""
  say "Flux is running:  $(public_origin)"
  say_https_and_calls
  # `./flux demo` seeds the company itself, so the setup link and the offer of the demo do not apply to its first `up`.
  [ -n "${UP_FOR_DEMO:-}" ] || print_setup_link
  up_status
}

# What the owner still does for HTTPS and calls (#1471): the DNS name and the ports to open, and what the launcher found.
say_https_and_calls() {
  if https_on; then
    if https_internal_name "$(origin_host)"; then
      say "HTTPS: the bundled Caddy answers on ports 80 and $(origin_port) with a certificate for $(origin_host) from its own CA; trust that CA's root on each device (docs/operations/reverse-proxy.md#built-in-https)."
    else
      say "HTTPS: the bundled Caddy answers on ports 80 and $(origin_port) and gets the certificate for $(origin_host) itself once its DNS points at this server; open 80/tcp and $(origin_port)/tcp."
    fi
    say "       The API trusts only Caddy's address: FLUX_TRUSTED_PROXIES=$(api_trusted_proxies)."
  else
    case "$(public_origin)" in https://*) say "HTTPS: your own proxy, trusted at FLUX_TRUSTED_PROXIES=$(env_value FLUX_TRUSTED_PROXIES)." ;; esac
  fi
  if calls_on; then
    calls_hint=''
    if [ -n "$(env_value FLUX_CALLS_PUBLIC_IP)" ]; then calls_found=" (FLUX_CALLS_PUBLIC_IP in ${ENV_FILE#"$FLUX_ROOT"/})"
    elif is_ipv4 "$(calls_domain)"; then calls_found=''
    else
      calls_found=" (what $(calls_domain) resolves to)"
      calls_hint=" If browsers reach this server at another address, set FLUX_CALLS_PUBLIC_IP in ${ENV_FILE#"$FLUX_ROOT"/}."
    fi
    say "Calls: on. Media server $(calls_domain) at $CALLS_IP$calls_found; open $(calls_ports) to this server."
    calls_private "$CALLS_IP" && say "       $CALLS_IP is a private address: calls reach only devices on the same network.$calls_hint"
  fi
  return 0
}

# A docker/.env from before #1471 has no setup token: one is added (only the missing line; nothing else changes). It matters only while no
# company exists.
ensure_setup_token() {
  env_file_has FLUX_SETUP_TOKEN && return 0
  printf '# Added by ./flux up (#1471): the setup link'"'"'s token; the first account, the owner, is made from <origin>/setup#<token>.\nFLUX_SETUP_TOKEN=%s\n' "$(random_hex 32)" >> "$ENV_FILE"
}

# While no company exists, the first account, the company's owner, is made from the setup link (#1471): print it, so the person at this
# terminal is the one who sets Flux up. With single sign-on as the only way in, the provider's first person sets it up instead (F-037).
sso_only() {
  [ -n "$(env_value FLUX_OIDC_ISSUER)" ] && [ "$(env_value FLUX_SSO_MODE | tr 'A-Z' 'a-z')" != prepare ]
}
print_setup_link() {
  # A database that does not answer here never stops `up`: the line is left out. `--if-new` (a refused demo) says nothing once the company exists.
  companies=$(db_query "SELECT count(*) FROM workspaces WHERE company" 2>/dev/null | tr -d '[:space:]') || companies=''
  case "$companies" in ''|*[!0-9]*) return 0 ;; esac
  if [ "$companies" != 0 ]; then
    [ "${1:-}" != --if-new ] || return 0
    say "Sign in there. People join from the invite links you make in Settings › Company; ./flux reset-link <email> makes a password reset link."
    return 0
  fi
  if sso_only; then
    say "Sign in there with single sign-on: the first person your identity provider lets in becomes the company's owner."
    return 0
  fi
  say ""
  say "Set up Flux: open this link and create the owner's account (it works until the company exists; keep it private):"
  say ""
  say "  $(public_origin)/setup#$(env_value FLUX_SETUP_TOKEN)"
  say ""
  # ./flux demo refuses a production-looking address, so it is offered only on a local one (#1471).
  ! is_loopback_origin "$(public_origin)" || say "Or run ./flux demo for sample data and two logins."
}

cmd_demo() {
  target=main force=0
  for arg in "$@"; do
    case "$arg" in
      --force) force=1 ;;
      --dev) target=dev ;;
      *) die "demo: unknown option $arg (use --dev or --force)" ;;
    esac
  done
  need_docker
  [ -f "$ENV_FILE" ] || { UP_FOR_DEMO=1; cmd_up; }
  if [ "$target" = dev ]; then check_owner "$DEV_PROJECT"; else claim_project "$PROJECT"; fi
  if [ "$target" = dev ]; then origin=$(dev_origin); else origin=$(public_origin); fi
  if ! is_loopback_origin "$origin" && [ "$force" != 1 ]; then
    # A refusal is not a dead end: while no company exists the setup link is how its owner is made (the `up` a demo starts leaves it out, B-10), so it is printed here.
    warn "demo refuses to seed $origin: it looks like a production deployment. Demo data and known passwords belong on a local development instance (use --force only if this really is a throwaway instance)."
    [ "$target" != main ] || print_setup_link --if-new
    exit 1
  fi
  ensure_demo_passwords
  ensure_setup_token
  if [ "$target" = dev ]; then
    compose_dev ps --status running --services 2>/dev/null | grep -qx api || die "The dev stack is not running. Start it with ./flux dev."
    run_compose=compose_dev
  else
    compose_main ps --status running --services 2>/dev/null | grep -qx api || start_main
    run_compose=compose_main
  fi
  say "Seeding demo data through the public API..."
  $run_compose exec -T \
    -e FLUX_PUBLIC_ORIGIN="$origin" -e FLUX_DEMO_JSON="${FLUX_DEMO_JSON:-}" -e FLUX_SETUP_TOKEN="$(env_value FLUX_SETUP_TOKEN)" \
    -e FLUX_DEMO_OWNER_PASSWORD="$(env_value FLUX_DEMO_OWNER_PASSWORD)" \
    -e FLUX_DEMO_PARTNER_PASSWORD="$(env_value FLUX_DEMO_PARTNER_PASSWORD)" \
    api node --input-type=module - < "$DEMO_SEED"
  print_logins "$origin"
}

cmd_dev() {
  from_release && die "./flux dev runs Flux from its source code, for Flux developers: it needs a source checkout (git clone https://github.com/ColdPhase/flux.git; docs/development/containers.md). This folder is a release: ./flux up runs it."
  build=0 follow=0
  for arg in "$@"; do
    case "$arg" in
      --build) build=1 ;;
      -f|--follow) follow=1 ;;
      *) die "dev: unknown option $arg (use --build or --follow)" ;;
    esac
  done
  need_docker
  claim_project "$PROJECT"
  claim_project "$DEV_PROJECT"
  ensure_env
  # The dev image holds dependencies and tools; source is bind-mounted, so code edits need
  # no rebuild. Rebuild after dependency or Dockerfile changes with --build.
  if [ "$build" = 1 ] || ! docker image inspect "flux-dev:$DEV_PROJECT" >/dev/null 2>&1; then
    say "Building the development image (dependencies and tools)..."
    compose_dev build migrate
  fi
  say "Starting hot-reload development stack ($DEV_PROJECT)..."
  compose_dev up -d --wait --wait-timeout "$WAIT_TIMEOUT" api worker web mailpit \
    || { compose_dev logs --no-color --tail 60 migrate api worker web >&2 || true; explain_address_pools; die "The dev stack did not become healthy. See the logs above."; }
  say ""
  say "Flux dev is running:  $(dev_origin)   (Vite hot reload; /api proxied to tsx watch)"
  say "Mail catcher:         http://127.0.0.1:$(env_value FLUX_MAILPIT_PORT | sed 's/^$/8025/')"
  say "Logs: ./flux logs --dev [service]   Demo data: ./flux demo --dev   Stop: ./flux down"
  if [ "$follow" = 1 ]; then compose_dev logs -f api worker web; fi
}

cmd_down() {
  [ "$#" -eq 0 ] || die "down: unknown option $1 (down takes no options and stops both stacks)"
  need_docker
  [ -f "$ENV_FILE" ] || { say "No ${ENV_FILE#"$FLUX_ROOT"/}; nothing to stop."; return 0; }
  check_owner "$PROJECT"
  check_owner "$DEV_PROJECT"
  compose_main --profile dev --profile runtime down --remove-orphans
  compose_dev down --remove-orphans
  say "Stopped $PROJECT and $DEV_PROJECT. Data volumes are kept (./flux reset removes them)."
}

cmd_logs() {
  need_docker
  if [ "${1:-}" = --dev ]; then shift; compose_dev logs -f --tail 100 "$@"; else compose_main logs -f --tail 100 "$@"; fi
}

confirm() {
  [ "${ASSUME_YES:-0}" = 1 ] && return 0
  printf '%s [y/N] ' "$1"
  read -r answer || answer=''
  case "$answer" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

parse_yes() {
  ASSUME_YES=0
  for arg in "$@"; do
    case "$arg" in
      -y|--yes) ASSUME_YES=1 ;;
      *) die "unknown option $arg (use -y)" ;;
    esac
  done
}

# One-off `run` containers left by an interrupted command (for example a first up stopped while
# files-init was starting) are never started, and `compose down` does not remove them. Their
# volume then stays in use, so clean and reset remove them first, within this project only.
remove_leftover_runs() {
  leftover_ids=$(docker ps -aq --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.oneoff=True")
  [ -n "$leftover_ids" ] || return 0
  # shellcheck disable=SC2086
  docker rm -f $leftover_ids >/dev/null 2>&1 || warn "Could not remove leftover one-off containers of $1; its volumes may stay."
}

cmd_reset() {
  parse_yes "$@"
  need_docker
  [ -f "$ENV_FILE" ] || { say "No ${ENV_FILE#"$FLUX_ROOT"/}; nothing to reset."; return 0; }
  check_owner "$PROJECT"
  check_owner "$DEV_PROJECT"
  confirm "Delete ALL data (database, files, agent runtime logins) of Compose projects $PROJECT and $DEV_PROJECT?" \
    || { say "Cancelled; nothing was deleted."; return 1; }
  runtime_prepare_cleanup
  runtime_sign_out
  remove_leftover_runs "$PROJECT"
  remove_leftover_runs "$DEV_PROJECT"
  compose_main_all --profile dev --profile test --profile ui --profile runtime down -v --remove-orphans
  compose_dev down -v --remove-orphans
  release_project "$PROJECT"
  release_project "$DEV_PROJECT"
  say "Removed the containers and volumes of $PROJECT and $DEV_PROJECT. ${ENV_FILE#"$FLUX_ROOT"/} is kept; ./flux up starts empty."
}

# Images this checkout built: flux-* repositories tagged with one of its project names. A release built none: its images, pinned by
# digest, may serve another installation on this Docker, so they stay.
remove_own_images() {
  if from_release; then
    say "The release's images stay (another installation may use them). To remove them: docker image rm $(release_value FLUX_RELEASE_IMAGE) $(release_value FLUX_RELEASE_DATABASE_IMAGE) $(release_value FLUX_RELEASE_RUNTIME_IMAGE)"
    return 0
  fi
  removed=0
  for image in $( { compose_main --profile test --profile ui --profile runtime config --images; compose_dev config --images; } 2>/dev/null | sort -u); do
    case "$image" in
      flux-*:"$PROJECT"|flux-*:"$DEV_PROJECT") ;;
      *) continue ;;
    esac
    if docker image inspect "$image" >/dev/null 2>&1 && docker image rm -f "$image" >/dev/null 2>&1; then
      removed=$((removed + 1))
    fi
  done
  say "Removed $removed image(s) tagged :$PROJECT or :$DEV_PROJECT."
}

cmd_clean() {
  parse_yes "$@"
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; there is no project to clean."
  check_owner "$PROJECT"
  check_owner "$DEV_PROJECT"
  confirm "Remove the containers, volumes (ALL data, agent runtime logins included) and built images of $PROJECT and $DEV_PROJECT?" \
    || { say "Cancelled; nothing was removed."; return 1; }
  runtime_prepare_cleanup
  runtime_sign_out
  remove_leftover_runs "$PROJECT"
  remove_leftover_runs "$DEV_PROJECT"
  compose_main_all --profile dev --profile test --profile ui --profile runtime down -v --remove-orphans
  compose_dev down -v --remove-orphans
  remove_own_images
  release_project "$PROJECT"
  release_project "$DEV_PROJECT"
  from_release && return 0
  # The BuildKit cache is shared by every checkout and project on this Docker host and cannot
  # be attributed to one project, so clean never prunes it; it only prints how.
  say "Base images, other projects and the shared build cache were not touched."
  say "The build cache is shared by all projects on this machine; to reclaim it yourself:"
  say "  docker system df"
  say "  docker builder prune --filter until=72h"
}

# --- Operations (issue #123): backup, restore, project export and upgrade. Everything runs in
# Docker: pg_dump/pg_restore in the pinned PostgreSQL container, the files volume through the
# `files-archive` helper (the same image, no network), and the export through the API image.
# Documented in docs/operations/.

pg_user() { v=$(env_value POSTGRES_USER); printf '%s' "${v:-flux}"; }
pg_db() { v=$(env_value POSTGRES_DB); printf '%s' "${v:-flux}"; }
db_query() { compose_main exec -T db psql -X -v ON_ERROR_STOP=1 -U "$(pg_user)" -d "$(pg_db)" -tAc "$1"; }
running_services() { compose_main ps --status running --services 2>/dev/null || true; }
is_running() { running_services | grep -qx "$1"; }
# The running writers (api, worker) separated by spaces, or failure when Compose cannot say:
# an unanswered question is never read as "nothing is running".
running_writers() {
  listed=$(compose_main ps --status running --services 2>/dev/null) || return 1
  printf '%s\n' "$listed" | grep -xE 'api|worker' | paste -sd' ' - || true
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else compose_main --profile ops run --rm --no-deps -T files-archive sha256sum < "$1" | cut -d' ' -f1
  fi
}
file_bytes() { wc -c < "$1" | tr -d ' '; }

# The first migration of v0.2 (0003: one company and spaces). A database or backup that stops before it was written by v0.1 (#1176).
FIRST_V02_SCHEMA=3
# Highest numbered migration of this checkout: the schema its code expects.
code_schema() {
  if from_release; then release_value FLUX_RELEASE_SCHEMA; return; fi
  ls "$MIGRATIONS_DIR" | sed -n 's/^\([0-9][0-9][0-9][0-9]\)_[a-z0-9_]*\.sql$/\1/p' | sort | tail -n 1 | sed 's/^0*//'
}
app_version() {
  if from_release; then release_value FLUX_RELEASE_VERSION | sed 's/^v//'; return; fi
  sed -n 's/^.*"version" *: *"\([^"]*\)".*$/\1/p' "$APP_PACKAGE" | head -n 1
}
# The commit of this checkout (a release: the commit it was built from), or "unknown" outside a git work tree of its own (e.g. a copy).
git_commit() {
  if from_release; then release_value FLUX_RELEASE_COMMIT | sed 's/^$/unknown/'; return 0; fi
  top=$(git -C "$FLUX_ROOT" rev-parse --show-toplevel 2>/dev/null) || { printf unknown; return 0; }
  [ "$(CDPATH='' cd -- "$top" && pwd -P)" = "$FLUX_ROOT" ] || { printf unknown; return 0; }
  git -C "$FLUX_ROOT" rev-parse HEAD 2>/dev/null || printf unknown
}
# The application image and the agent runtime's: the release's, by digest, or the ones this checkout built.
image_ref() { if from_release; then release_value FLUX_RELEASE_IMAGE; else printf 'flux-foundation:%s' "$PROJECT"; fi; }
runtime_image_ref() { if from_release; then release_value FLUX_RELEASE_RUNTIME_IMAGE; else printf 'flux-agent-runtime:%s' "$PROJECT"; fi; }
# The commit label of the built image (what is running), else this checkout's commit; a release's images are its commit.
image_commit() {
  if from_release; then git_commit; return 0; fi
  label=$(docker image inspect -f '{{ index .Config.Labels "com.flux.commit" }}' "$(image_ref)" 2>/dev/null || true)
  case "$label" in ''|'<no value>'|unknown) git_commit ;; *) printf '%s' "$label" ;; esac
}

api_health() {
  compose_main exec -T api node -e "fetch('http://127.0.0.1:8080/api/v1/health',{signal:AbortSignal.timeout(5000)}).then(async r=>{process.stdout.write(await r.text());process.exit(r.ok?0:1)}).catch(e=>{console.error(e.message);process.exit(1)})"
}
# Health plus the schema the database reports; both must match this checkout.
verify_running() {
  health=$(api_health) || { warn "API health check failed: $health"; return 1; }
  expected=$(code_schema)
  printf '%s' "$health" | grep -q "\"schemaVersion\":${expected}[,}]" || { warn "API reports $health, expected schema $expected"; return 1; }
  ledger=$(image_op migration-ledger | sed -n 's/^FLUX_MIGRATIONS //p') || return 1
  files=$(image_op migration-files | sed -n 's/^FLUX_MIGRATIONS //p') || return 1
  [ -n "$files" ] && [ "$ledger" = "$files" ] || { warn "database migration ledger {$ledger} is not exactly this image's migrations {$files}"; return 1; }
  say "Health: $health (migration ledger matches this image: $ledger)"
}

# Runs app/tooling/operations.ts in this project's image (the migrate service).
image_op() { compose_main run --rm -T migrate node "$IMAGE_OPERATIONS" "$@"; }
image_op_nodb() { compose_main run --rm --no-deps -T migrate node "$IMAGE_OPERATIONS" "$@"; }
# The migration ledger stored in a pg_dump custom archive (read from the dump, not the manifest).
dump_ledger() {
  compose_main --profile ops run --rm --no-deps -T files-archive pg_restore --data-only --table=flux_schema_version -f - < "$1" |
    awk '/^COPY .*flux_schema_version/ { copy = 1; next } copy && /^\\\.$/ { copy = 0 } copy { print $1 }' | sort -n | paste -sd, -
}
manifest_ledger() { sed -n 's/^  "appliedMigrations": \[\([0-9,]*\)\],$/\1/p' "$1" | head -n 1; }

# Reads "key": value from a manifest written by write_manifest (one key per line).
manifest_value() { sed -n "s/^  \"$2\": \"\{0,1\}\([^\",]*\)\"\{0,1\},\{0,1\}\$/\1/p" "$1" | head -n 1; }
manifest_part() { sed -n "s/^    {\"name\": \"$2\", \"bytes\": \([0-9]*\), \"sha256\": \"\([0-9a-f]*\)\"}.*\$/\1 \2/p" "$1" | head -n 1; }

# Restarts what a backup stopped; used by its trap so a failed backup never leaves Flux down.
backup_cleanup() {
  [ -z "${BACKUP_STAGING:-}" ] || rm -rf "${BACKUP_STAGING:?}"
  [ -z "${BACKUP_LOCK:-}" ] || rmdir "${BACKUP_LOCK:?}" 2>/dev/null || true
  if [ -n "${BACKUP_RESTART:-}" ]; then
    # shellcheck disable=SC2086
    compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" $BACKUP_RESTART >/dev/null 2>&1 || true
  fi
}

# backup_to DIR [keep-stopped]: writes DIR/flux-backup-<project>-<UTC>.tar and sets BACKUP_ARCHIVE.
# API and worker are stopped while the database is dumped and the files volume is archived, so
# both show one point in time; they are restarted afterwards unless keep-stopped is given.
backup_to() {
  mkdir -p "$1"
  out=$(CDPATH='' cd -- "$1" && pwd -P)
  BACKUP_LOCK="$BACKUP_LOCK_PREFIX-$PROJECT"
  mkdir "$BACKUP_LOCK" 2>/dev/null \
    || die "Another backup or upgrade of $PROJECT is running (lock ${BACKUP_LOCK#"$FLUX_ROOT"/}). If none is, remove that directory and retry."
  BACKUP_STAGING='' BACKUP_RESTART=''
  trap 'status=$?; backup_cleanup; exit $status' EXIT HUP INT TERM
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  # A random suffix keeps two backups of the same second apart; nothing is ever overwritten.
  name="flux-backup-$PROJECT-$stamp-$(random_hex 4)"
  [ ! -e "$out/$name.tar" ] || die "$out/$name.tar already exists; nothing was written."
  BACKUP_STAGING="$out/.$name.partial"
  old_umask=$(umask); umask 077; mkdir "$BACKUP_STAGING" || die "Could not create $BACKUP_STAGING."; umask "$old_umask"
  # One answered question about what runs, before anything is stopped: an unanswered one is
  # never read as "nothing runs", or the writers would stay down after the backup.
  listed=$(compose_main ps --status running --services 2>/dev/null) \
    || die "Could not check which Flux services are running (docker compose ps failed). Nothing was stopped or written."
  writers=''
  for service in api worker; do if printf '%s\n' "$listed" | grep -qx "$service"; then writers="$writers $service"; fi; done
  db_was_running=0; if printf '%s\n' "$listed" | grep -qx db; then db_was_running=1; fi
  if [ -n "$writers" ]; then say "Stopping$writers so the database and files are captured at one point in time..."; fi
  stop_ok=1
  stop_error=$(compose_main stop api worker 2>&1 >/dev/null) || stop_ok=0
  still='' inspected=1
  still=$(running_writers) || inspected=0
  # Restart exactly what was running before and is stopped now; never start anything else. When
  # the state after the stop is unknown, bring back what was running before (starting a running
  # service is a no-op).
  if [ "$inspected" = 1 ]; then
    for service in $writers; do case " $still " in *" $service "*) ;; *) BACKUP_RESTART="$BACKUP_RESTART $service" ;; esac; done
  else
    BACKUP_RESTART=$writers
    die "Could not check whether API and worker stopped (docker compose ps failed). No backup was written; restarting what was running before."
  fi
  if [ "$stop_ok" != 1 ] || [ -n "$still" ]; then
    die "Could not confirm that API and worker are stopped (still running: ${still:-none}; stop $( [ "$stop_ok" = 1 ] && echo succeeded || echo failed)). No backup was written.${stop_error:+ ($(printf '%s' "$stop_error" | tail -n 1))}"
  fi
  compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" db >/dev/null 2>&1 || die "The database of $PROJECT did not start."
  schema=$(db_query 'SELECT max(version) FROM flux_schema_version') || die "Could not read the schema version of $PROJECT."
  applied=$(db_query "SELECT coalesce(string_agg(version::text, ',' ORDER BY version), '') FROM flux_schema_version") \
    || die "Could not read the migration ledger of $PROJECT."
  pg_version=$(compose_main exec -T db pg_dump --version | sed 's/^pg_dump (PostgreSQL) //')
  # The identity provider's offline refresh tokens (auth_idp_standing, F-024 S4) stay out of every backup: a restored
  # instance has none, so each person who signs in through the provider signs in again.
  say "Dumping the database (schema $schema, PostgreSQL $pg_version)..."
  compose_main exec -T db pg_dump -U "$(pg_user)" -d "$(pg_db)" --format=custom --compress=6 \
    --exclude-table-data=auth_idp_standing > "$BACKUP_STAGING/database.dump" \
    || die "pg_dump failed; no backup was written."
  say "Archiving the files volume..."
  compose_main --profile ops run --rm --no-deps -T files-archive tar -C /data/files -czf - . > "$BACKUP_STAGING/files.tar.gz" \
    || die "Archiving the files volume failed; no backup was written."
  cp "$ENV_FILE" "$BACKUP_STAGING/flux.env"
  if [ -n "$writers" ] && [ "${2:-}" != keep-stopped ]; then
    say "Restarting$writers..."
    # shellcheck disable=SC2086
    compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" $writers >/dev/null || die "Flux did not become healthy after the backup."
  elif [ -z "$writers" ] && [ "$db_was_running" = 0 ]; then
    compose_main stop db >/dev/null 2>&1 || true
  fi
  BACKUP_RESTART=''
  write_manifest "$BACKUP_STAGING" "$stamp" "$schema" "$pg_version" "$applied" > "$BACKUP_STAGING/manifest.json"
  (cd "$BACKUP_STAGING" && tar -cf archive.tar manifest.json database.dump files.tar.gz flux.env)
  chmod 600 "$BACKUP_STAGING/archive.tar"
  # ln refuses an existing name, so an archive is never replaced.
  ln "$BACKUP_STAGING/archive.tar" "$out/$name.tar" || die "$out/$name.tar already exists; nothing was written."
  printf '%s  %s\n' "$(sha256_of "$out/$name.tar")" "$name.tar" > "$out/$name.tar.sha256"
  rm -rf "${BACKUP_STAGING:?}"
  BACKUP_STAGING=''
  rmdir "$BACKUP_LOCK" 2>/dev/null || true
  BACKUP_LOCK=''
  trap - EXIT HUP INT TERM
  BACKUP_ARCHIVE="$out/$name.tar"
  say "Backup written: $BACKUP_ARCHIVE ($(file_bytes "$BACKUP_ARCHIVE") bytes, schema $schema)"
  say "It holds all data and the secrets of ${ENV_FILE#"$FLUX_ROOT"/}: keep it private and copy it off this machine."
  # The key that seals people's AI keys is kept outside the database and the backup on purpose (#1471).
  ai_key_file=$(env_value FLUX_BACKGROUND_KEY_HOST_FILE)
  [ -z "$ai_key_file" ] || say "Not in it: the AI key file $ai_key_file. Copy that file to the same safe place; without it people connect their AI keys again."
}

write_manifest() {
  dir=$1
  image_id=$(docker image inspect -f '{{.Id}}' "$(image_ref)" 2>/dev/null || printf unknown)
  dirty=false
  if ! from_release && [ "$(git_commit)" != unknown ] && ! git -C "$FLUX_ROOT" diff --quiet HEAD 2>/dev/null; then dirty=true; fi
  pg_image=$(compose_main config --images 2>/dev/null | grep -E '^(postgres@|flux-database:|.*/flux-database@)' | head -n 1)
  # A checkout builds Flux's database image (F-042) under a local tag: record the image it is, by its id.
  case "$pg_image" in
    *@sha256:*|'') ;;
    *) pg_id=$(docker image inspect -f '{{.Id}}' "$pg_image" 2>/dev/null) && pg_image="${pg_image%%:*}@$pg_id" ;;
  esac
  cat <<EOF
{
  "format": "flux-backup",
  "formatVersion": 1,
  "createdAt": "$(printf '%s' "$2" | sed 's/^\(....\)\(..\)\(..\)T\(..\)\(..\)\(..\)Z$/\1-\2-\3T\4:\5:\6Z/')",
  "project": "$PROJECT",
  "schemaVersion": $3,
  "appliedMigrations": [$5],
  "appVersion": "$(app_version)",
  "appCommit": "$(image_commit)",
  "checkoutDirty": $dirty,
  "image": "$image_id",
  "postgresImage": "$pg_image",
  "postgresVersion": "$4",
  "consistency": "api and worker stopped during dump and files archive",
  "parts": [
    {"name": "database.dump", "bytes": $(file_bytes "$dir/database.dump"), "sha256": "$(sha256_of "$dir/database.dump")"},
    {"name": "files.tar.gz", "bytes": $(file_bytes "$dir/files.tar.gz"), "sha256": "$(sha256_of "$dir/files.tar.gz")"},
    {"name": "flux.env", "bytes": $(file_bytes "$dir/flux.env"), "sha256": "$(sha256_of "$dir/flux.env")"}
  ]
}
EOF
}

# Keeps the newest N archives of this project in DIR (by modification time; archives are
# never modified after they are written).
prune_backups() {
  dir=$1 keep=$2
  pattern="^flux-backup-$PROJECT-[0-9]\{8\}T[0-9]\{6\}Z-[0-9a-f]*\.tar\$"
  # shellcheck disable=SC2012
  ls -t "$dir" 2>/dev/null | grep "$pattern" | tail -n +$((keep + 1)) | while read -r old; do
    rm -f "${dir:?}/${old:?}" "${dir:?}/${old:?}.sha256"
    say "Removed old backup $dir/$old"
  done
}

positive_int() { case "$1" in ''|*[!0-9]*|0) return 1 ;; esac; }

cmd_backup() {
  out_dir=$BACKUP_DIR keep=''
  while [ $# -gt 0 ]; do
    case "$1" in
      -o|--output) [ $# -ge 2 ] || die "backup: $1 needs a directory"; out_dir=$2; shift 2 ;;
      --keep) { [ $# -ge 2 ] && positive_int "$2"; } || die "backup: --keep needs a positive number"; keep=$2; shift 2 ;;
      *) die "backup: unknown option $1 (use --output DIR, --keep N)" ;;
    esac
  done
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; there is nothing to back up."
  check_owner "$PROJECT"
  docker volume inspect "${PROJECT}_pgdata" >/dev/null 2>&1 || die "Compose project $PROJECT has no database volume; there is nothing to back up."
  backup_to "$out_dir"
  [ -z "$keep" ] || prune_backups "$(dirname -- "$BACKUP_ARCHIVE")" "$keep"
}

# Unpacks and checks an archive into $RESTORE_DIR: format, part sizes and SHA-256 checksums.
open_archive() {
  [ -f "$1" ] || die "restore: no such archive: $1"
  RESTORE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/flux-restore.XXXXXX")
  trap 'rm -rf "${RESTORE_DIR:?}"' EXIT HUP INT TERM
  tar -xf "$1" -C "$RESTORE_DIR" manifest.json database.dump files.tar.gz flux.env 2>/dev/null \
    || die "restore: $1 is not a Flux backup (expected manifest.json, database.dump, files.tar.gz and flux.env)."
  manifest="$RESTORE_DIR/manifest.json"
  { [ "$(manifest_value "$manifest" format)" = flux-backup ] && [ "$(manifest_value "$manifest" formatVersion)" = 1 ]; } \
    || die "restore: $1 has an unknown manifest format."
  for part in database.dump files.tar.gz flux.env; do
    expected=$(manifest_part "$manifest" "$part")
    [ -n "$expected" ] || die "restore: the manifest does not list $part."
    actual="$(file_bytes "$RESTORE_DIR/$part") $(sha256_of "$RESTORE_DIR/$part")"
    [ "$actual" = "$expected" ] || die "restore: $part does not match its checksum in the manifest; the archive is damaged or was changed. Nothing was restored."
  done
  case "$(manifest_value "$manifest" schemaVersion)" in ''|*[!0-9]*) die "restore: the manifest has no valid schemaVersion." ;; esac
  grep -q '^  "appliedMigrations": \[' "$manifest" || die "restore: the manifest has no appliedMigrations. Nothing was restored."
}

# Writes a missing .env from the archive's copy, as this checkout's project. FLUX_PORT,
# FLUX_PUBLIC_ORIGIN, FLUX_DEV_PORT and FLUX_MAILPIT_PORT from the shell replace the archived ones.
env_from_archive() {
  draft="$ENV_FILE.flux-new"
  old_umask=$(umask); umask 077; cp "$1" "$draft"; umask "$old_umask"
  set_env_line "$draft" FLUX_PROJECT "$PROJECT"
  for key in FLUX_PORT FLUX_PUBLIC_ORIGIN FLUX_DEV_PORT FLUX_MAILPIT_PORT; do
    eval "value=\${$key-}"
    [ -z "$value" ] || set_env_line "$draft" "$key" "$value"
  done
  mv "$draft" "$ENV_FILE"
  say "Wrote ${ENV_FILE#"$FLUX_ROOT"/} from the backup (same secrets, so sessions and push subscriptions stay valid)."
}

archived_env_value() { env_file_value "$2" "$1"; }
# Takes FLUX_KEY_PIN_SECRET from a backup's flux.env into the current env file when they differ (F-030 S2c). A backup
# from before S2c has none: the current secret stays, and no restored space is encrypted with pins anyway.
restore_key_pin_secret() {
  archived=$(archived_env_value "$1" FLUX_KEY_PIN_SECRET)
  [ -n "$archived" ] || return 0
  [ "$archived" = "$(env_file_value FLUX_KEY_PIN_SECRET)" ] && return 0
  set_env_line "$ENV_FILE" FLUX_KEY_PIN_SECRET "$archived"
  warn "NOTE: FLUX_KEY_PIN_SECRET differs from the backup; the backup's value now replaces it in ${ENV_FILE#"$FLUX_ROOT"/} (encrypted spaces are pinned with it)."
}

cmd_restore() {
  archive='' migrate=0 revoke_agents=0 ASSUME_YES=0
  for arg in "$@"; do
    case "$arg" in
      --migrate) migrate=1 ;;
      --revoke-agent-connections) revoke_agents=1 ;;
      -y|--yes) ASSUME_YES=1 ;;
      -*) die "restore: unknown option $arg (use --migrate, --revoke-agent-connections, -y)" ;;
      *) [ -z "$archive" ] || die "restore: only one archive"; archive=$arg ;;
    esac
  done
  [ -n "$archive" ] || die "usage: ./flux restore <archive.tar> [--migrate] [--revoke-agent-connections] [-y]"
  need_docker
  open_archive "$archive"
  manifest="$RESTORE_DIR/manifest.json"
  from_schema=$(manifest_value "$manifest" schemaVersion)
  from_version=$(manifest_value "$manifest" appVersion)
  from_commit=$(manifest_value "$manifest" appCommit)
  to_schema=$(code_schema) to_version=$(app_version) to_commit=$(git_commit)
  say "Backup of $(manifest_value "$manifest" project) taken $(manifest_value "$manifest" createdAt): schema $from_schema, Flux $from_version ($from_commit)."
  say "This checkout: schema $to_schema, Flux $to_version ($to_commit)."
  # v0.1 had no users and v0.2 converts nothing (#1176): its backup is refused here, before any other check and with or without --migrate.
  if [ "$from_schema" -lt "$FIRST_V02_SCHEMA" ]; then
    die "restore: the backup was written by Flux v0.1 (schema $from_schema). Flux v0.2 does not restore or upgrade v0.1 data: v0.1 had no users, so nothing is converted. Restore it with a v0.1 checkout, or start v0.2 fresh. Nothing was restored."
  fi
  if [ "$from_schema" -gt "$to_schema" ]; then
    die "restore: the backup has schema $from_schema, newer than this checkout's $to_schema. Check out the Flux version that wrote it (commit $from_commit) and restore there."
  fi
  mismatch=''
  [ "$from_version" = "$to_version" ] || mismatch="${mismatch:+$mismatch, }version $from_version -> $to_version"
  if [ "$from_commit" != unknown ] && [ "$to_commit" != unknown ] && [ "$from_commit" != "$to_commit" ]; then
    mismatch="${mismatch:+$mismatch, }commit $from_commit -> $to_commit"
  fi
  if [ -n "$mismatch" ] && [ "$migrate" != 1 ]; then
    die "restore: the backup was written by another Flux version ($mismatch). Restore it with the matching checkout, or pass --migrate to restore here and migrate it forward."
  fi
  check_owner "$PROJECT"
  had_data=0; if project_has_resources "$PROJECT"; then had_data=1; fi
  claim_project "$PROJECT"
  if [ -f "$ENV_FILE" ]; then
    say "Keeping the existing ${ENV_FILE#"$FLUX_ROOT"/}."
    if [ "$(archived_env_value "$RESTORE_DIR/flux.env" FLUX_AUTH_SECRET)" != "$(env_value FLUX_AUTH_SECRET)" ]; then
      warn "NOTE: FLUX_AUTH_SECRET differs from the backup: everyone must sign in again. The backup's .env is in the archive (flux.env)."
    fi
    if [ "$(archived_env_value "$RESTORE_DIR/flux.env" FLUX_VAPID_PUBLIC_KEY)" != "$(env_value FLUX_VAPID_PUBLIC_KEY)" ]; then
      warn "NOTE: the VAPID keys differ from the backup: devices must turn push notifications on again."
    fi
  else
    env_from_archive "$RESTORE_DIR/flux.env"
  fi
  # The AI key file is not in the archive (O-007): the settings name the original machine's file (#1438).
  check_background_key_file
  get_images || die "Flux could not get its images; nothing was restored."
  # The exact migration ledger (#118) of the dump, checked against the manifest and this image
  # before anything is replaced.
  from_ledger=$(dump_ledger "$RESTORE_DIR/database.dump") || die "restore: could not read the migration ledger from the dump. Nothing was restored."
  [ "$from_ledger" = "$(manifest_ledger "$manifest")" ] \
    || die "restore: the dump's migration ledger {$from_ledger} differs from the manifest's {$(manifest_ledger "$manifest")}. Nothing was restored."
  [ "${from_ledger##*,}" = "$from_schema" ] \
    || die "restore: the manifest's schemaVersion $from_schema is not the highest version of its migration ledger {$from_ledger}. Nothing was restored."
  if [ "$migrate" = 1 ]; then gate=$(image_op_nodb migration-gate "$from_ledger" --migrate); else gate=$(image_op_nodb migration-gate "$from_ledger"); fi \
    || die "restore: refused before replacing any data: $(printf '%s' "$gate" | sed -n 's/^FLUX_MIGRATION_GATE refused //p')"
  say "Migrations: $(printf '%s' "$gate" | sed -n 's/^FLUX_MIGRATION_GATE ok //p')."
  if [ "$had_data" = 1 ]; then
    confirm "Replace ALL data (database and files) of Compose project $PROJECT with this backup? The current data is deleted." \
      || { say "Cancelled; nothing was changed."; return 1; }
  fi
  say "Replacing the data of $PROJECT..."
  compose_main --profile ops --profile setup down -v --remove-orphans >/dev/null 2>&1
  compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" db >/dev/null || die "The new database did not start."
  # pg_dump pins an empty search_path; functions written before 0022 that call others
  # unqualified (search_keys, #114) then fail while COPY fills generated columns. The dump is
  # our own, checksummed archive, so it is replayed with the public schema on the path.
  compose_main exec -T db pg_restore --no-owner --no-privileges -f - < "$RESTORE_DIR/database.dump" > "$RESTORE_DIR/database.sql" \
    || die "pg_restore could not read the dump. Nothing was restored into the new database."
  sed "s/pg_catalog\.set_config('search_path', '', false)/pg_catalog.set_config('search_path', 'public, pg_catalog', false)/g" "$RESTORE_DIR/database.sql" |
    compose_main exec -T db psql -X -q -v ON_ERROR_STOP=1 --single-transaction -U "$(pg_user)" -d "$(pg_db)" >/dev/null \
    || die "Restoring the database failed. The archive is unchanged; fix the cause and run ./flux restore again."
  compose_main --profile ops run --rm --no-deps -T files-archive tar -C /data/files -xzf - < "$RESTORE_DIR/files.tar.gz" \
    || die "Restoring the files volume failed; run ./flux restore again."
  compose_main --profile setup run --rm files-init >/dev/null
  # F-030 S2c: the key pin belongs to the restored data (every encrypted space's holders and key versions are pinned
  # with it). An existing .env with another secret would make every restored encrypted space refuse to unlock as
  # "changed outside Flux", so the backup's secret replaces it, before api and worker start.
  restore_key_pin_secret "$RESTORE_DIR/flux.env"
  if [ "$from_schema" != "$to_schema" ] || [ "$migrate" = 1 ]; then say "Migrating from ledger {$from_ledger}..."; fi
  compose_main run --rm migrate || die "The migration after restore failed. See the output above; the archive is unchanged."
  # F-030: a restored encrypted space is locked. Its unlock rows were sealed to the keyring boot of the backup's server;
  # they are removed, so it opens only with an unlock password (or recovery code) valid when the backup was taken.
  compose_main exec -T db psql -X -q -v ON_ERROR_STOP=1 -U "$(pg_user)" -d "$(pg_db)" \
    -c "DO \$\$ BEGIN IF to_regclass('public.workspace_unlocks') IS NOT NULL THEN TRUNCATE workspace_unlocks; END IF; END \$\$;" >/dev/null \
    || die "Locking the restored encrypted spaces failed; API and worker were not started."
  # A restored GitHub token/binding cannot resurrect provider authority or queued work.
  image_op revoke-github-access || die "Revoking restored GitHub authorization failed; API and worker were not started."
  # Agent connections and OAuth tokens come back as they were at backup time: one revoked
  # after the backup is live again. --revoke-agent-connections ends all of them.
  if [ "$revoke_agents" = 1 ]; then
    image_op revoke-agent-access || die "Revoking agent connections failed; API and worker were not started."
  else
    access=$(image_op agent-access | sed -n 's/^FLUX_AGENT_ACCESS //p')
    if [ -n "$access" ] && [ "${access%% *}" != 0 ]; then
      warn "NOTE: ${access%% *} agent connection(s) are active as of the backup. A connection or token revoked after the backup was taken is active again."
      warn "      Review them on /connect-agent (GET /api/v1/agent-connections), or run ./flux restore again with --revoke-agent-connections to end them all."
    fi
  fi
  compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" api worker \
    || { compose_main logs --no-color --tail 60 api worker >&2 || true; die "Flux did not become healthy after the restore."; }
  # The runtime's volumes are not in the backup and were not replaced; the worker reconciles the restored
  # bindings with them at its start (F-022: Sign in again, or sign out and delete an unbound directory).
  if runtime_on; then
    # shellcheck disable=SC2046
    runtime_limits
    compose_main --profile runtime up -d runtime-manager runtime-egress runtime-1 >/dev/null || warn "The agent runtime did not start after the restore; run ./flux up."
  fi
  verify_running || die "The restored instance failed its health or schema check."
  say "Restored $archive into $PROJECT: $(public_origin)"
}

cmd_export() {
  target='' as='' output=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --as) [ $# -ge 2 ] || die "export: --as needs an e-mail address"; as=$2; shift 2 ;;
      -o|--output) [ $# -ge 2 ] || die "export: $1 needs a file name"; output=$2; shift 2 ;;
      -*) die "export: unknown option $1 (use --as EMAIL, --output FILE)" ;;
      *) [ -z "$target" ] || die "export: only one space"; target=$1; shift ;;
    esac
  done
  [ -n "$target" ] || die "usage: ./flux export <space id or exact name> [--as EMAIL] [--output FILE]"
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; start Flux with ./flux up first."
  check_owner "$PROJECT"
  is_running api || die "Flux is not running; start it with ./flux up."
  if [ -n "$output" ]; then dir=$(dirname -- "$output"); else dir=$EXPORT_DIR; fi
  mkdir -p "$dir"
  EXPORT_PARTIAL="$dir/.flux-export-$$.partial"
  EXPORT_LOG="$dir/.flux-export-$$.log"
  trap 'rm -f "${EXPORT_PARTIAL:?}" "${EXPORT_LOG:?}"' EXIT HUP INT TERM
  if [ -n "$as" ]; then set -- "$target" --as "$as"; else set -- "$target"; fi
  if ! compose_main exec -T api node "$IMAGE_EXPORT_CLI" "$@" > "$EXPORT_PARTIAL" 2> "$EXPORT_LOG"; then
    grep -v '^FLUX_EXPORT_FILE ' "$EXPORT_LOG" >&2 || true
    die "export failed; nothing was written."
  fi
  grep -v '^FLUX_EXPORT_FILE ' "$EXPORT_LOG" || true
  [ -n "$output" ] || output="$dir/$(sed -n 's/^FLUX_EXPORT_FILE //p' "$EXPORT_LOG")"
  mv "$EXPORT_PARTIAL" "$output"
  say "Export written: $output ($(file_bytes "$output") bytes, sha256 $(sha256_of "$output"))"
}

# Flux v0.1 had no users, so v0.2 converts nothing and keeps no compatibility with its data (#1176). A database is v0.1's when
# its migration ledger stops before 0003 (one company and spaces) and it holds an account or a workspace. A ledger that stopped half
# way through a first install, before anybody signed up, is not: it goes on to migrate. app/tooling/migrate.ts (the migrator) and
# the restore gate in app/tooling/operations.ts refuse the same databases (restore also checks the manifest's schema first); this check comes first so that nothing is stopped or backed up.
v01_database() {
  V01_SCHEMA=$(db_query 'SELECT max(version) FROM flux_schema_version' 2>/dev/null) || return 1
  case "$V01_SCHEMA" in ''|*[!0-9]*) return 1 ;; esac
  [ "$V01_SCHEMA" -lt "$FIRST_V02_SCHEMA" ] || return 1
  [ "$(db_query 'SELECT (EXISTS (SELECT 1 FROM auth_users) OR EXISTS (SELECT 1 FROM workspaces))' 2>/dev/null)" = t ]
}
v01_explain() {
  warn "This database was written by Flux v0.1 (schema $V01_SCHEMA). Flux v0.2 does not upgrade it: v0.1 had no users, so v0.2 converts no data,"
  warn "and an upgraded v0.1 instance would have no company."
  warn "Install v0.2 fresh instead: in a new folder, or here after ./flux reset (it deletes this instance's data after you confirm), and create the"
  warn "company and its spaces again. Flux has no import for v0.1 data; ./flux export of a v0.1 project, run with v0.1, gives files you can keep."
}

upgrade_failed() {
  warn ""
  warn "UPGRADE FAILED: $1"
  # Whatever failed, stop the writers and confirm it before recommending a restore: a restore
  # replaces the data, so anything the new version accepted since it started would be lost.
  stop_error=$(compose_main stop api worker 2>&1 >/dev/null) || true
  still='' inspected=1
  still=$(running_writers) || inspected=0
  warn "Your data from before the upgrade is in $UPGRADE_ARCHIVE (schema $UPGRADE_FROM_SCHEMA, commit $UPGRADE_FROM_COMMIT)."
  if [ "$inspected" != 1 ]; then
    warn "Could not check whether API and worker stopped (docker compose ps failed${stop_error:+; stop: $(printf '%s' "$stop_error" | tail -n 1)}). Treat them as running: they may still accept work that is NOT in that backup."
    warn "Stop them (docker compose -p $PROJECT stop api worker), confirm with docker compose -p $PROJECT ps, and check what they accepted before you restore."
  elif [ -n "$still" ]; then
    warn "Could not stop $still${stop_error:+ ($(printf '%s' "$stop_error" | tail -n 1))}. It may still accept work that is NOT in that backup."
    warn "Stop it first (docker compose -p $PROJECT stop api worker) and check what it accepted before you restore."
  elif [ -n "${UPGRADE_STARTED_AT:-}" ]; then
    warn "API and worker of the new version ran from $UPGRADE_STARTED_AT until this failure and are stopped now."
    warn "Anything people saved in that time is NOT in that backup; restoring it discards that work. Back it up first if you need it:"
    warn "  ./flux backup --output '$(dirname -- "$UPGRADE_ARCHIVE")'"
  else
    warn "API and worker stayed stopped since that backup, so nothing was written after it."
  fi
  warn "To go back:"
  warn "  cd '$FLUX_ROOT'"
  if [ -n "${FLUX_UPGRADE_PREVIOUS_FILES:-}" ]; then
    warn "  tar -xzf '$FLUX_UPGRADE_PREVIOUS_FILES' -C '$FLUX_ROOT'    # the release files you ran before"
  elif [ "$UPGRADE_FROM_COMMIT" != unknown ]; then
    warn "  git -C '$FLUX_ROOT' checkout $UPGRADE_FROM_COMMIT"
  else
    warn "  check out the Flux version you ran before (its commit was not recorded)"
  fi
  warn "  ./flux restore '$UPGRADE_ARCHIVE'"
  # A v0.1 database is never upgraded (#1176), so a retry with --migrate would be refused too.
  [ "${UPGRADE_NO_RETRY:-}" = 1 ] || warn "Or fix the cause in this checkout and run ./flux restore '$UPGRADE_ARCHIVE' --migrate to retry the upgrade."
  exit 1
}

# The second half of an upgrade, after the backup (and, with --pull, in the pulled launcher).
# Removes the KEY= lines from an env file, via a private temporary copy (see set_env_line).
drop_env_line() {
  file=$1 key=$2
  (
    umask 077
    awk -v k="$key" 'index($0, k "=") != 1 { print }' "$file" > "$file.flux-tmp"
  )
  cat "$file.flux-tmp" > "$file" && rm -f "$file.flux-tmp"
}

# Settings that a release renamed or removed are listed in docker/env-changes.txt (#1241): `rename OLD NEW` and `remove NAME reason...`, `#` for a
# comment. An upgrade carries a renamed setting over to its new name with its value and says so, and names a removed one with the reason: it
# never ignores one silently, and a new setting needs no line, because it has a default. The backup taken first holds the old docker/.env.
apply_env_changes() {
  changes="$FLUX_ROOT/docker/env-changes.txt"
  [ -f "$changes" ] && [ -f "$ENV_FILE" ] || return 0
  while read -r action name other; do
    case "$action" in ''|'#'*) continue ;; esac
    case "$action" in
      rename)
        grep -q "^$name=" "$ENV_FILE" || continue
        if grep -q "^$other=" "$ENV_FILE"; then
          say "NOTE: $name in ${ENV_FILE#"$FLUX_ROOT"/} is the old name of $other, which is set too, so $other is used. Remove $name."
        else
          set_env_line "$ENV_FILE" "$other" "$(sed -n "s/^$name=//p" "$ENV_FILE" | tail -n 1)"
          drop_env_line "$ENV_FILE" "$name"
          say "NOTE: renamed $name to $other in ${ENV_FILE#"$FLUX_ROOT"/}; the value is kept. The old file is in the backup."
        fi ;;
      remove)
        if grep -q "^$name=" "$ENV_FILE"; then say "NOTE: $name in ${ENV_FILE#"$FLUX_ROOT"/} is no longer used: $other. Remove it."; fi ;;
      *) warn "docker/env-changes.txt: unknown action '$action' (use rename or remove)"; return 1 ;;
    esac
  done < "$changes"
}

upgrade_apply() {
  UPGRADE_ARCHIVE=$1 UPGRADE_FROM_SCHEMA=$2 UPGRADE_FROM_COMMIT=$3
  # The pulled launcher may require more of Docker than the one that started the upgrade (v0.1.0 did not check the engine).
  (need_docker) || upgrade_failed "this version cannot run on this Docker (see above)"
  # `./flux upgrade --pull` run by a v0.1 launcher backs up and stops the writers, then comes here (#1176): stop before the build.
  if v01_database; then v01_explain >&2; UPGRADE_NO_RETRY=1; upgrade_failed "the database was written by Flux v0.1, which v0.2 does not upgrade"; fi
  # After the backup, so a file of changes that this launcher cannot read fails like any other step: the writers are stopped, the backup is named.
  apply_env_changes || upgrade_failed "docker/env-changes.txt could not be applied (see above)"
  to_schema=$(code_schema)
  if from_release; then say "Starting Flux $(release_value FLUX_RELEASE_VERSION) (schema $to_schema, commit $(git_commit))..."
  else say "Building the new version (schema $to_schema, commit $(git_commit))..."; fi
  get_images || upgrade_failed "the new version's images could not be pulled or built"
  # The database restarts on the new image when it changed (v0.2.1 moves it to Flux's own image, docs/operations/upgrade.md).
  compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" db >/dev/null || upgrade_failed "the database did not start on the new image"
  compose_main --profile setup run --rm files-init >/dev/null || upgrade_failed "preparing the files volume failed"
  say "Migrating from schema $UPGRADE_FROM_SCHEMA to $to_schema..."
  compose_main run --rm migrate || upgrade_failed "the migration failed"
  say_ocr_worker_memory
  # From here the new version may accept work, even if a later check fails.
  UPGRADE_STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" api worker \
    || { compose_main logs --no-color --tail 60 api worker >&2 || true; upgrade_failed "Flux did not become healthy"; }
  verify_running || upgrade_failed "the health or schema check failed"
  # The agent runtime moves with the API: its services run the new version's images too.
  if runtime_on; then
    ensure_runtime_secrets; runtime_limits
    { get_runtime_images && compose_main --profile runtime up -d --wait --wait-timeout "$WAIT_TIMEOUT" runtime-manager runtime-egress runtime-1; } ||
      warn "Flux is upgraded, but the agent runtime did not start on the new version; run ./flux up to see why."
  fi
  say ""
  say "Upgraded $PROJECT from schema $UPGRADE_FROM_SCHEMA to $to_schema: $(public_origin)"
  say "The backup from before the upgrade stays in $UPGRADE_ARCHIVE."
}

# `./flux upgrade --check` (#1552, C-68): the plan, and nothing changed. From which schema to which, the migrations by name, what they
# remove (their DROP statements), and the size of the backup the upgrade will take with a rough time for it. The instance keeps running.
# $1: the directory of the new version's migrations; $2: the schema it ends at.
upgrade_plan() {
  from_schema=$(db_query 'SELECT max(version) FROM flux_schema_version') || die "Could not read the schema version of $PROJECT."
  say "From schema $from_schema to schema $2."
  pending=$(ls "$1" | sed -n 's/^\([0-9][0-9][0-9][0-9]\)_[a-z0-9_]*\.sql$/\1 &/p' | while read -r number name; do
    [ "$(printf '%s' "$number" | sed 's/^0*//')" -gt "$from_schema" ] && printf '%s\n' "$name"; done)
  if [ -z "$pending" ]; then say "Migrations: none; the database is already at schema $from_schema."
  else
    say "Migrations ($(printf '%s\n' "$pending" | grep -c .)), each in its own transaction, in this order:"
    for name in $pending; do
      say "  ${name%.sql}"
      # What it removes, as written in it: tables, columns, sequences, functions, triggers, types, views and indexes.
      grep -oiE 'DROP +(TABLE|COLUMN|SEQUENCE|FUNCTION|TRIGGER|TYPE|VIEW|INDEX)( +IF +EXISTS)? +[A-Za-z0-9_."]+' "$1/$name" | sed 's/^/      removes: /' || true
    done
  fi
  database=$(db_query 'SELECT pg_database_size(current_database())') || database=0
  files=$(compose_main --profile ops run --rm --no-deps -T files-archive du -sk /data/files 2>/dev/null | awk '{ print $1 * 1024 }') || files=0
  total=$(( ${database:-0} + ${files:-0} ))
  # A rough figure: a backup dumps and compresses at about 20 MB/s on a small server; the migrations themselves are usually seconds.
  minutes=$(( total / (20 * 1024 * 1024) / 60 + 1 ))
  say "Backup first: database $(( ${database:-0} / 1024 / 1024 )) MB and files $(( ${files:-0} / 1024 / 1024 )) MB before compression, into $out_dir; about $minutes min with API and worker stopped."
  say "Nothing was changed. Run ./flux upgrade${target:+ $target} to do it."
}

cmd_upgrade() {
  pull=0 ASSUME_YES=0 out_dir=$BACKUP_DIR target='' bundle='' check=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --check) check=1; shift ;;
      --pull) pull=1; shift ;;
      --file) [ $# -ge 2 ] || die "upgrade: --file needs the flux.tar.gz you downloaded"; bundle=$2; shift 2 ;;
      -y|--yes) ASSUME_YES=1; shift ;;
      -o|--output) [ $# -ge 2 ] || die "upgrade: $1 needs a directory"; out_dir=$2; shift 2 ;;
      v[0-9]*) [ -z "$target" ] || die "upgrade: name one version"; target=$1; shift ;;
      *) die "upgrade: unknown option $1 (use [VERSION], --file FILE, --output DIR, --check, -y)" ;;
    esac
  done
  if from_release; then
    [ "$pull" = 0 ] || die "upgrade: --pull is for a source checkout. A release upgrades with ./flux upgrade [VERSION]."
    [ -z "$target" ] || [ -z "$bundle" ] || die "upgrade: give a VERSION or --file, not both"
  else
    [ -z "$target$bundle" ] || die "upgrade: a source checkout upgrades to its own code (git pull, then ./flux upgrade, or ./flux upgrade --pull); a VERSION or --file is for a release folder."
  fi
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; for a first installation use ./flux up."
  check_owner "$PROJECT"
  docker volume inspect "${PROJECT}_pgdata" >/dev/null 2>&1 || die "Compose project $PROJECT has no data yet; use ./flux up."
  if [ "$pull" = 1 ] && [ "$(git_commit)" = unknown ]; then die "upgrade --pull needs a git checkout; update the files yourself and run ./flux upgrade."; fi
  # A release first gets the new release and checks it, while Flux keeps running: nothing is stopped for a download that fails.
  if [ "$check" = 1 ] && [ "$pull" = 1 ]; then die "upgrade: --check shows the plan for the files in this folder; run git pull first, then ./flux upgrade --check."; fi
  if from_release; then release_fetch "$target" "$bundle"; fi
  compose_main up -d --wait --wait-timeout "$WAIT_TIMEOUT" db >/dev/null || die "The database of $PROJECT did not start."
  if [ "$check" = 1 ]; then
    if from_release; then
      # The new release's migrations are in its application image: read from it, which is downloaded but not started.
      mkdir -p "$UPGRADE_STAGE/plan"
      new_image=$(release_value FLUX_RELEASE_IMAGE "$NEW_ROOT/docker/release.env")
      docker run --rm --network none --entrypoint tar "$new_image" -C /app/packages/db -cf - migrations 2>/dev/null | tar -xf - -C "$UPGRADE_STAGE/plan" \
        || refuse "upgrade: the migrations of Flux $NEW_VERSION could not be read from its image; nothing was changed."
      say "Flux $NEW_VERSION (checked against its signed SHA256SUMS):"
      upgrade_plan "$UPGRADE_STAGE/plan/migrations" "$NEW_SCHEMA"
      rm -rf "$UPGRADE_STAGE"
    else
      say "This checkout's code (commit $(git_commit)):"
      upgrade_plan "$MIGRATIONS_DIR" "$(code_schema)"
    fi
    return 0
  fi
  from_schema=$(db_query 'SELECT max(version) FROM flux_schema_version') || die "Could not read the schema version of $PROJECT."
  # Before the confirmation, the backup and the stop of API and worker: v0.2 does not upgrade a v0.1 database (#1176).
  if v01_database; then rm -rf "$UPGRADE_STAGE"; v01_explain; warn "Your data is as it was: no backup was taken and API and worker were not stopped."; exit 1; fi
  from_commit=$(image_commit)
  if from_release; then
    [ "$NEW_SCHEMA" -ge "$from_schema" ] ||
      refuse "Flux $NEW_VERSION has schema $NEW_SCHEMA, older than this instance's data (schema $from_schema). A downgrade is not supported (docs/operations/upgrade.md); nothing was changed."
    release_pull_new || refuse "Flux $NEW_VERSION's images could not be downloaded; nothing was changed and Flux keeps running."
    plan="move to Flux $NEW_VERSION (schema $NEW_SCHEMA)"
  elif [ "$pull" = 1 ]; then plan="pull the new version with git"; else plan="build this checkout (schema $(code_schema))"; fi
  confirm "Upgrade $PROJECT (schema $from_schema): back up, $plan, migrate and restart? API and worker stay stopped from the backup until the new version runs." \
    || { from_release && rm -rf "$UPGRADE_STAGE"; say "Cancelled; nothing was changed."; return 1; }
  backup_to "$out_dir" keep-stopped
  if from_release; then
    UPGRADE_ARCHIVE=$BACKUP_ARCHIVE UPGRADE_FROM_SCHEMA=$from_schema UPGRADE_FROM_COMMIT=$from_commit
    release_replace_files "$(dirname -- "$BACKUP_ARCHIVE")"
    say "Flux $NEW_VERSION's files are in place; the previous ones are in $FLUX_UPGRADE_PREVIOUS_FILES."
    export FLUX_UPGRADE_PREVIOUS_FILES
    # The new launcher continues: it knows the new release's services.
    if [ "$FORCE_PROJECT" = 1 ]; then exec "$FLUX_ROOT/flux" --force-project _upgrade-apply "$BACKUP_ARCHIVE" "$from_schema" "$from_commit"; fi
    exec "$FLUX_ROOT/flux" _upgrade-apply "$BACKUP_ARCHIVE" "$from_schema" "$from_commit"
  fi
  if [ "$pull" = 1 ]; then
    UPGRADE_ARCHIVE=$BACKUP_ARCHIVE UPGRADE_FROM_SCHEMA=$from_schema UPGRADE_FROM_COMMIT=$from_commit
    say "Pulling the new version..."
    git -C "$FLUX_ROOT" pull --ff-only || upgrade_failed "git pull --ff-only failed"
    # The pull may have replaced this script: continue in the new launcher.
    if [ "$FORCE_PROJECT" = 1 ]; then exec "$FLUX_ROOT/flux" --force-project _upgrade-apply "$BACKUP_ARCHIVE" "$from_schema" "$from_commit"; fi
    exec "$FLUX_ROOT/flux" _upgrade-apply "$BACKUP_ARCHIVE" "$from_schema" "$from_commit"
  fi
  upgrade_apply "$BACKUP_ARCHIVE" "$from_schema" "$from_commit"
}

# --- Upgrading a release (#1471 decision 5; docs/operations/upgrade.md). The new release's flux.tar.gz and SHA256SUMS come from GitHub
# (FLUX_RELEASE_URL names another place that has the same layout, such as a mirror), or from files the owner downloaded (--file). The
# archive must match its line in SHA256SUMS, and SHA256SUMS must carry the release workflow's keyless signature (SHA256SUMS.sigstore.json),
# always (founder decision, 2026-11-13). The images are pinned by digest in the checked archive's docker/release.env, so what runs is
# what was signed.
RELEASE_URL=${FLUX_RELEASE_URL:-https://github.com/ColdPhase/flux/releases}
# Who signs a release: Flux's release workflow on main, through GitHub's OIDC issuer. Pinned; nothing configures another.
RELEASE_IDENTITY=https://github.com/ColdPhase/flux/.github/workflows/final-release.yml@refs/heads/main
RELEASE_ISSUER=https://token.actions.githubusercontent.com
# The official cosign v3.0.6 image, by the digest of its index (checked 2026-11-13; scripts/release/check_signing.sh uses the same). Used
# when this machine has no cosign of its own.
COSIGN_IMAGE=ghcr.io/sigstore/cosign/cosign:v3.0.6@sha256:de9c65609e6bde17e6b48de485ee788407c9502fa08b8f4459f595b21f56cd00
UPGRADE_STAGE="$FLUX_ROOT/.flux-upgrade"
# Stops the upgrade before anything outside the staging folder changed, and removes that folder.
refuse() { rm -rf "$UPGRADE_STAGE"; die "$@"; }
download() { # url file
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else die "upgrade needs curl or wget to download the release; or download flux.tar.gz and SHA256SUMS yourself and run ./flux upgrade --file flux.tar.gz"
  fi
}
# Gets the release ($1 a version or empty for the latest; $2 a downloaded flux.tar.gz) into $UPGRADE_STAGE, checks it and unpacks it.
# Sets NEW_VERSION, NEW_SCHEMA and NEW_ROOT (the unpacked folder). Nothing outside $UPGRADE_STAGE changes.
release_fetch() {
  rm -rf "$UPGRADE_STAGE"
  (umask 077; mkdir -p "$UPGRADE_STAGE/new")
  if [ -n "$2" ]; then
    [ -f "$2" ] || refuse "upgrade: $2 does not exist."
    sums="$(dirname -- "$2")/SHA256SUMS"
    [ -f "$sums" ] || refuse "upgrade: SHA256SUMS is not next to $2. Download it from the same release; Flux checks the archive against it."
    cp "$2" "$UPGRADE_STAGE/flux.tar.gz"; cp "$sums" "$UPGRADE_STAGE/SHA256SUMS"
    [ ! -f "$sums.sigstore.json" ] || cp "$sums.sigstore.json" "$UPGRADE_STAGE/SHA256SUMS.sigstore.json"
  else
    if [ -n "$1" ]; then base="$RELEASE_URL/download/$1"; else base="$RELEASE_URL/latest/download"; fi
    say "Downloading ${1:-the latest release} from $base..."
    download "$base/flux.tar.gz" "$UPGRADE_STAGE/flux.tar.gz" || refuse "upgrade: could not download $base/flux.tar.gz; nothing was changed."
    download "$base/SHA256SUMS" "$UPGRADE_STAGE/SHA256SUMS" || refuse "upgrade: could not download $base/SHA256SUMS; nothing was changed."
    download "$base/SHA256SUMS.sigstore.json" "$UPGRADE_STAGE/SHA256SUMS.sigstore.json" 2>/dev/null || rm -f "$UPGRADE_STAGE/SHA256SUMS.sigstore.json"
  fi
  release_verify "$UPGRADE_STAGE"
  tar -xzf "$UPGRADE_STAGE/flux.tar.gz" -C "$UPGRADE_STAGE/new" || refuse "upgrade: flux.tar.gz could not be unpacked; nothing was changed."
  NEW_ROOT="$UPGRADE_STAGE/new/flux"
  [ -f "$NEW_ROOT/flux" ] && [ -f "$NEW_ROOT/docker/release.env" ] || refuse "upgrade: flux.tar.gz is not a Flux release (no flux/flux and flux/docker/release.env); nothing was changed."
  problem=$(release_file_problem "$NEW_ROOT/docker/release.env")
  [ -z "$problem" ] || refuse "upgrade: the new release's docker/release.env is damaged: $problem. Nothing was changed."
  NEW_VERSION=$(release_value FLUX_RELEASE_VERSION "$NEW_ROOT/docker/release.env")
  NEW_SCHEMA=$(release_value FLUX_RELEASE_SCHEMA "$NEW_ROOT/docker/release.env")
  current=$(release_value FLUX_RELEASE_VERSION)
  if [ "$NEW_VERSION" = "$current" ] && [ "$(release_value FLUX_RELEASE_COMMIT "$NEW_ROOT/docker/release.env")" = "$(release_value FLUX_RELEASE_COMMIT)" ]; then
    rm -rf "$UPGRADE_STAGE"
    say "This folder already runs Flux $current; nothing to upgrade."
    exit 0
  fi
  # An older release is a downgrade even when its schema is the same: it may lack fixes the running one has (a stale mirror, or an old
  # release served as the latest). The schema check in cmd_upgrade refuses the rest.
  ! release_older "$NEW_VERSION" "$current" ||
    refuse "upgrade: Flux $NEW_VERSION is older than this folder's Flux $current. A downgrade is not supported (docs/operations/upgrade.md); nothing was changed."
  say "Checked Flux $NEW_VERSION (schema $NEW_SCHEMA) against SHA256SUMS."
}
# True when version $1 is lower than $2 by major.minor.patch (a pre-release suffix is not compared: v1.0.0-rc.1 to v1.0.0 is not lower).
release_older() {
  a=${1#v}; a=${a%%-*}; b=${2#v}; b=${b%%-*}
  [ "$a" != "$b" ] && [ "$(printf '%s\n%s\n' "$a" "$b" | sort -t. -k1,1n -k2,2n -k3,3n | head -n 1)" = "$a" ]
}
# The archive must be named in SHA256SUMS with its exact hash, and SHA256SUMS must verify as signed by the release workflow.
release_verify() {
  expected=$(awk '$2 == "flux.tar.gz" || $2 == "*flux.tar.gz" { print $1 }' "$1/SHA256SUMS" | head -n 1)
  [ -n "$expected" ] || refuse "upgrade: SHA256SUMS names no flux.tar.gz; refusing the download. Nothing was changed."
  actual=$(sha256_of "$1/flux.tar.gz")
  [ "$actual" = "$expected" ] || refuse "upgrade: flux.tar.gz does not match SHA256SUMS (sha256 $actual, expected $expected); refusing it. Download it again; nothing was changed."
  [ -f "$1/SHA256SUMS.sigstore.json" ] || refuse "upgrade: the release has no signature (SHA256SUMS.sigstore.json); download it with the release (next to SHA256SUMS for --file) and retry. Nothing was changed."
  if command -v cosign >/dev/null 2>&1; then
    signature_ok "$1" cosign; how="cosign"
  elif docker image inspect "$COSIGN_IMAGE" >/dev/null 2>&1 || docker pull --quiet "$COSIGN_IMAGE" >/dev/null 2>&1; then
    signature_ok "$1" docker; how="the cosign image"
  else
    refuse "upgrade: the signature cannot be checked, because this machine has neither cosign nor the cosign image; without internet access, run docker pull $COSIGN_IMAGE on a connected machine, carry it over with docker save and docker load, and retry. Nothing was changed."
  fi
  say "Verified the release's signature ($how): SHA256SUMS was signed by Flux's release workflow."
}
# Runs `cosign verify-blob` on $1/SHA256SUMS with its bundle: with the host's cosign ($2 = cosign), or with the official image ($2 = docker),
# which sees only the files it checks, read-only, and nothing else of this machine; it reaches the network for Sigstore's trust root.
# FLUX_TEST_COSIGN_KEY (a public key file) is for scripts/release/smoke_launcher.sh only: it swaps the release identity for a test key.
signature_ok() {
  dir=$1 runner=$2
  if [ "$runner" = cosign ]; then bundle=$dir/SHA256SUMS.sigstore.json sums=$dir/SHA256SUMS key=${FLUX_TEST_COSIGN_KEY:-}
  else bundle=/verify/SHA256SUMS.sigstore.json sums=/verify/SHA256SUMS key=/verify/key.pub; fi
  if [ -n "${FLUX_TEST_COSIGN_KEY:-}" ]; then set -- verify-blob --bundle "$bundle" --key "$key" --insecure-ignore-tlog=true "$sums"
  else set -- verify-blob --bundle "$bundle" --certificate-identity "$RELEASE_IDENTITY" --certificate-oidc-issuer "$RELEASE_ISSUER" "$sums"; fi
  if [ "$runner" = cosign ]; then
    cosign "$@" >/dev/null 2>&1 && return 0
  else
    set -- "$COSIGN_IMAGE" "$@"
    if [ -n "${FLUX_TEST_COSIGN_KEY:-}" ]; then set -- -v "$FLUX_TEST_COSIGN_KEY:/verify/key.pub:ro,z" "$@"; fi
    docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" -e HOME=/tmp --tmpfs /tmp \
      -v "$dir/SHA256SUMS:/verify/SHA256SUMS:ro,z" -v "$dir/SHA256SUMS.sigstore.json:/verify/SHA256SUMS.sigstore.json:ro,z" \
      "$@" >/dev/null 2>&1 && return 0
  fi
  refuse "upgrade: SHA256SUMS does not verify as signed by Flux's release workflow (or Sigstore's trust root could not be reached); refusing it. Nothing was changed."
}
# Pulls the images of the new release that this Docker does not have, while the old version keeps running: the runtime's only when it is on.
release_pull_new() {
  keys='FLUX_RELEASE_IMAGE FLUX_RELEASE_DATABASE_IMAGE'
  if runtime_on; then keys="$keys FLUX_RELEASE_RUNTIME_IMAGE"; fi
  say "Downloading Flux $NEW_VERSION's images (Flux keeps running)..."
  for key in $keys; do
    image=$(release_value "$key" "$NEW_ROOT/docker/release.env")
    docker image inspect "$image" >/dev/null 2>&1 || docker pull --quiet "$image" >/dev/null || return 1
  done
}
# Keeps the current release's copies of the files the new one replaces (FLUX_UPGRADE_PREVIOUS_FILES, next to the backup), then puts the
# new release's files in place. docker/.env, docker/compose.override.yaml and backups are not release files and stay as they are.
release_replace_files() {
  FLUX_UPGRADE_PREVIOUS_FILES="$1/flux-files-$(release_value FLUX_RELEASE_VERSION)-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  list="$UPGRADE_STAGE/files"
  (cd "$NEW_ROOT" && find . \( -type f -o -type l \) -print) | sed 's#^\./##' | while IFS= read -r file; do
    if [ -e "$FLUX_ROOT/$file" ]; then printf '%s\n' "$file"; fi
  done > "$list"
  (cd "$FLUX_ROOT" && tar -czf "$FLUX_UPGRADE_PREVIOUS_FILES" -T "$list") ||
    upgrade_failed "the current release's files could not be saved; nothing was replaced"
  (cd "$NEW_ROOT" && tar -cf - .) | (cd "$FLUX_ROOT" && tar -xf -) ||
    upgrade_failed "the new release's files could not be put in place (the previous ones are in $FLUX_UPGRADE_PREVIOUS_FILES)"
  rm -rf "$UPGRADE_STAGE"
}

# ./flux runtime status | release <email> | purge [-y]  (F-022 T3; docs/operations/agent-runtime.md)
cmd_identity() {
  sub=${1:-}
  [ $# -gt 0 ] && shift
  case "$sub" in
    link|unlink) ;;
    *) die "usage: ./flux identity link <userId> --subject <sub> --reason \"<why>\" [--old-issuer <URL>] [--allow-sso] | ./flux identity unlink <userId> --reason \"<why>\"" ;;
  esac
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; start Flux with ./flux up first."
  check_owner "$PROJECT"
  # Operator re-key (#315): issuer changes require the explicit old issuer; SSO mode requires --allow-sso.
  # Operator unlink (#315): removes the provider sign-in; refused as the account's last way in.
  compose_main exec -T api node apps/server/dist/identity/cli.js "$sub" "$@"
}

# A one-time password reset link for any password account, the owner's too (#1471). It is printed here, never logged, recorded as made by
# this command, and it stops working when used, when a newer link is made, or after
# FLUX_PASSWORD_RESET_TTL_SECONDS (1 hour by default).
cmd_reset_link() {
  [ "$#" -eq 1 ] || die "usage: ./flux reset-link <email>"
  case "$1" in -*|'') die "usage: ./flux reset-link <email>" ;; esac
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; start Flux with ./flux up first."
  check_owner "$PROJECT"
  is_running api || die "Flux is not running. Start it with ./flux up, then run ./flux reset-link again."
  compose_main exec -T api node apps/server/dist/identity/cli.js reset-link "$1"
}

# An OCR language pack for a server without internet (C-84, #1586): the file (Tesseract's "fast" pack, the address Settings shows) is checked
# against this release's manifest (size and sha256) and kept in the files volume; the worker then reads scans in that language if the
# owner chose it in Settings › Company › Languages.
cmd_ocr_language() {
  ocr_usage="usage: ./flux ocr-language add <language> <file>   (language: a code such as vi, or a pack such as vie)"
  [ "$#" -eq 3 ] && [ "$1" = add ] || die "$ocr_usage"
  case "$2" in -*|'') die "$ocr_usage" ;; esac
  [ -f "$3" ] && [ -r "$3" ] || die "No readable file $3"
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; start Flux with ./flux up first."
  check_owner "$PROJECT"
  is_running api || die "Flux is not running. Start it with ./flux up, then run ./flux ocr-language again."
  compose_main exec -T api node apps/server/dist/languages/cli.js add "$2" < "$3"
}

cmd_runtime() {
  sub=${1:-status}
  [ $# -gt 0 ] && shift
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; start Flux with ./flux up first."
  check_owner "$PROJECT"
  case "$sub" in
    status)
      [ $# -eq 0 ] || die "runtime status takes no options"
      say "FLUX_AGENT_RUNTIME: '$(runtime_value)'$(runtime_on || printf ' (off)')"
      image_op runtime-status
      if compose_main --profile runtime ps --status running --services 2>/dev/null | grep -qx runtime-manager; then
        say "The runtime as runtime-manager sees it:"
        compose_main exec -T runtime-manager node apps/runtime/dist/manager/cli.js slots
      else
        say "runtime-manager is not running."
      fi ;;
    release)
      [ $# -eq 1 ] || die "usage: ./flux runtime release <email>"
      case "$1" in *@*) ;; *) die "usage: ./flux runtime release <email>" ;; esac
      image_op runtime-release "$1" ;;
    purge)
      parse_yes "$@"
      confirm "Sign out and delete EVERY agent runtime login of $PROJECT (the runtime's volumes and the Claude Code tools volume)?" \
        || { say "Cancelled; nothing was changed."; return 1; }
      runtime_prepare_cleanup
      runtime_sign_out
      # shellcheck disable=SC2046
      compose_main --profile runtime rm -sf $(runtime_services) >/dev/null 2>&1 || die "Runtime containers could not all be removed; admission remains blocked. Repair and retry purge."
      for volume in $(runtime_volumes); do docker volume rm "$volume" >/dev/null || die "Could not remove $volume; is a runtime container still using it?"; done
      # shellcheck disable=SC2086
      if [ -n "$runtime_purge_id" ]; then image_op runtime-forget "$runtime_purge_id" "$runtime_sign_out_result" $runtime_not_installed; fi
      say "The agent runtime of $PROJECT is purged. Set FLUX_AGENT_RUNTIME= (empty) in ${ENV_FILE#"$FLUX_ROOT"/} so ./flux up keeps it off." ;;
    *) die "usage: ./flux runtime status | release <email> | purge [-y]" ;;
  esac
}

# ./flux ai on  (F-027 AST-1; docs/operations/agent-runtime.md): the same two questions as the first
# `./flux up`, for an instance that already exists. It then applies the answer like `./flux up`.
cmd_ai() {
  sub=${1:-}
  [ $# -gt 0 ] && shift
  case "$sub" in
    on) [ $# -eq 0 ] || die "ai on takes no options" ;;
    *) die "usage: ./flux ai on" ;;
  esac
  interactive || die "ai on asks two questions and needs a terminal. Without one, set FLUX_AGENT_RUNTIME (and, for Claude Code, FLUX_AGENT_RUNTIME_COMMERCIAL_TERMS=<YYYY-MM-DD>) in ${ENV_FILE#"$FLUX_ROOT"/} and run ./flux up; see docs/operations/agent-runtime.md."
  need_docker
  [ -f "$ENV_FILE" ] || die "No ${ENV_FILE#"$FLUX_ROOT"/}; start Flux with ./flux up first."
  check_owner "$PROJECT"
  current=$(runtime_value)
  case ",$current," in
    *,claude_code,*) say "Subscription sign-in is already on for: $(plan_clients "$current")."; return 0 ;;
  esac
  [ -z "$(plan_clients "$current")" ] || say "Subscription sign-in is on for: $(plan_clients "$current")."
  problem=$(runtime_host_problem)
  [ -z "$problem" ] || die "AI agents cannot be turned on here, as the agent runtime cannot run here: ${problem%.}. See docs/operations/agent-runtime.md."
  if ! ask_runtime_questions "$current"; then
    say "Nothing changed."
    return 0
  fi
  write_runtime_answer "$ENV_FILE"
  # The answer is this invocation's configuration: an exported value would otherwise beat the file just written.
  FLUX_AGENT_RUNTIME=$AI_RUNTIME
  export FLUX_AGENT_RUNTIME
  if [ -n "$AI_TERMS" ]; then FLUX_AGENT_RUNTIME_COMMERCIAL_TERMS=$AI_TERMS; export FLUX_AGENT_RUNTIME_COMMERCIAL_TERMS; fi
  claim_project "$PROJECT"
  start_main
  say ""
  say "Flux is running:  $(public_origin)"
}

# The supplied host action uses the already installed native CLI; only metadata parsing runs in Docker.
cowork_helper() {
  compose_main run --rm --no-deps -T --user "$(id -u):$(id -g)" \
    -v "$COWORK_STATE:/cowork-state:Z" migrate node tooling/dist/cowork.js "$@"
}
cmd_cowork() (
  action=${1:-}; [ $# -eq 0 ] || shift
  case "$action" in start|resume) ;; *) die "Use ./flux cowork start|resume --client codex --origin URL --connection ID --project ID" ;; esac
  # The native run is stopped after this many seconds (default 300, a positive whole number).
  watchdog=${FLUX_COWORK_WATCHDOG_SECONDS:-300}
  case "$watchdog" in ''|*[!0-9]*|0*) die "FLUX_COWORK_WATCHDOG_SECONDS must be a positive whole number of seconds, such as 300." ;; esac
  client='' connection='' project='' origin=''
  while [ $# -gt 0 ]; do
    [ $# -ge 2 ] || die "Missing host-action option value."
    case "$1" in
      --client) client=$2 ;; --connection) connection=$2 ;; --project) project=$2 ;; --origin) origin=$2 ;;
      *) die "Unknown host-action option: $1" ;;
    esac
    shift 2
  done
  [ "$client" = codex ] || die "The supplied host adapter currently supports Codex only; Claude workflow verification is pending."
  [ -n "$connection" ] && [ -n "$project" ] && [ -n "$origin" ] || die "Use the bound Start/Resume command shown in Connect or Agents."
  [ -f "$ENV_FILE" ] || die "This checkout needs its built Flux Docker image and docker/.env first (./flux up)."
  command -v codex >/dev/null 2>&1 || die "Install the official Codex CLI separately; tested adapter version: 0.160.1."
  [ "$(codex --version)" = 'codex-cli 0.160.1' ] || die "This host adapter is tested with Codex 0.160.1 only."
  [ -z "${CODEX_API_KEY:-}${OPENAI_API_KEY:-}${OPENAI_BASE_URL:-}" ] || die "This adapter only supports the native ChatGPT account path; remove account/provider overrides before using it."
  need_docker
  umask 077
  workdir=$(pwd -P)
  state_root=${XDG_STATE_HOME:-${HOME:?}/.local/state}/flux/cowork
  mkdir -p "$state_root"
  # Hashes select private metadata only. The helper also checks every immutable field, including cwd.
  scope=$(printf '%s\n' "$origin" "$connection" "$project" "$client" "$workdir" | cksum | cut -d' ' -f1)
  COWORK_STATE="$state_root/$scope"
  [ ! -L "$COWORK_STATE" ] || die "Private host-action state must not be a symlink."
  mkdir -p "$COWORK_STATE"; chmod 700 "$COWORK_STATE"
  mkdir "$COWORK_STATE/lock" 2>/dev/null || die "This bound host action is already open; finish it before Resume."
  native_pid='' timer_pid=''
  cleanup_cowork() {
    [ -z "$native_pid" ] || kill -TERM "$native_pid" 2>/dev/null || true
    [ -z "$timer_pid" ] || kill -TERM "$timer_pid" 2>/dev/null || true
    rm -f "$COWORK_STATE/events.jsonl" "$COWORK_STATE/login-status"
    rmdir "$COWORK_STATE/lock" 2>/dev/null || true
  }
  trap cleanup_cowork EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  cowork_helper prepare "$action" "$origin" "$connection" "$project" "$client" "$workdir"
  # Never change the native account or switch payer. Do not display possible account/key details.
  if ! codex login status >"$COWORK_STATE/login-status" 2>&1 || ! grep -q 'Logged in using ChatGPT' "$COWORK_STATE/login-status"; then
    die "This adapter needs an already signed-in Codex ChatGPT account. No account or payer was changed."
  fi
  rm -f "$COWORK_STATE/login-status"
  url_config=$(cowork_helper url-config)
  instructions=$(cowork_helper instructions "$action")
  # Inline configuration does not write the person's global config or instruction files. Flux's own tools run without a
  # second local prompt (exec has no one to answer it): the server's standing grants are the authority, never the client.
  if [ ! -f "$COWORK_STATE/oauth-authorized" ]; then
    codex -c "$url_config" -c 'mcp_servers.flux.required=true' mcp login flux || die "Flux authorization did not complete."
    : >"$COWORK_STATE/oauth-authorized"
  fi
  set -- exec --ignore-user-config --json --skip-git-repo-check --sandbox workspace-write \
    -c "$url_config" -c 'mcp_servers.flux.required=true' -c 'mcp_servers.flux.default_tools_approval_mode="approve"' -c "$instructions" \
    -c 'features.apps=false' -c 'features.plugins=false' -c 'features.remote_plugin=false'
  if [ "$action" = resume ]; then set -- "$@" resume "$(cowork_helper thread)"; fi
  # A finite owned child invocation, with no idle model polling or unrelated process termination.
  codex "$@" 'Follow the current Flux server playbook for this bound host action.' >"$COWORK_STATE/events.jsonl" &
  native_pid=$!
  (
    sleeper=''
    trap '[ -z "$sleeper" ] || kill -TERM "$sleeper" 2>/dev/null || true; [ -z "$sleeper" ] || wait "$sleeper" 2>/dev/null || true; exit 0' TERM INT
    sleep "$watchdog" & sleeper=$!
    wait "$sleeper" || exit 0
    kill -TERM "$native_pid" 2>/dev/null || true
  ) >/dev/null 2>&1 &
  timer_pid=$!
  native_status=0
  wait "$native_pid" || native_status=$?
  native_pid=''
  kill -TERM "$timer_pid" 2>/dev/null || true; wait "$timer_pid" 2>/dev/null || true; timer_pid=''
  cowork_helper record "$native_status"
)

cmd_help() {
  cat <<EOF
Flux launcher. Flux runs in Docker; the external cowork action also needs the native Codex CLI.

  ./flux up              Create docker/.env with new secrets if it is missing (never overwrites it),
                         get the images (a release pulls its own, pinned by digest; a source
                         checkout builds them), migrate, start and print the URL; while no
                         company exists, the setup link that makes the owner's account.
  ./flux demo [--dev]    Seed demo data through the public API and print two logins.
                         Refuses non-loopback (production-looking) origins unless --force.
  ./flux dev [--build]   Hot-reload development in Docker: Vite for the web app, tsx watch
            [--follow]   for API and worker, PostgreSQL and Mailpit; separate data.
  ./flux down            Stop both stacks; keep data.
  ./flux logs [--dev] [service]   Follow logs (api, worker, web, db, migrate, mailpit).
  ./flux reset [-y]      Delete this checkout's data volumes after confirmation.
  ./flux clean [-y]      reset, plus remove the images this checkout built.
  ./flux backup [--output DIR] [--keep N]
                         Stop API and worker, write a timestamped archive (database dump, files
                         volume, .env, manifest with checksums) to backups/, restart them.
  ./flux restore <archive> [--migrate] [--revoke-agent-connections] [-y]
                         Check the archive, confirm, replace this project's data with it, migrate
                         and run health and schema checks. Refuses another Flux version unless
                         --migrate. --revoke-agent-connections ends every agent connection and
                         OAuth token from the backup (they need connecting again).
  ./flux export <space> [--as EMAIL] [--output FILE]
                         Write a space's JSON-plus-files bundle to exports/ (as the company
                         owner by default; the account needs project.manage).
  ./flux reset-link <email>
                         Print a one-time password reset link for that account, the owner's too
                         (works once, for FLUX_PASSWORD_RESET_TTL_SECONDS; a newer link stops it).
  ./flux ocr-language add <language> <file>
                         Without internet: add a language's OCR pack (the file at the address
                         Settings › Company › Languages shows), checked against this release.
  ./flux identity link <userId> --subject <sub> --reason "<why>" [--old-issuer <URL>] [--allow-sso]
                         Audited operator recovery by Flux account id; requires the running API.
  ./flux identity unlink <userId> --reason "<why>"
                         Audited operator removal of the provider sign-in; refused as the last way in.
  ./flux upgrade [VERSION | --file flux.tar.gz] [--output DIR] [-y]
                         A release: download the latest release (or VERSION), check it against
                         SHA256SUMS and its signature (cosign, or its image), pull its images, back up,
                         put its files in place, migrate and check health; on failure print the
                         way back. A source checkout: ./flux upgrade [--pull] builds its own code.
  ./flux upgrade --check [VERSION | --file flux.tar.gz]
                         The plan, changing nothing: from which schema to which, the migrations by
                         name, what they remove, and the size and time of the backup it will take.
  ./flux runtime status | release <email> | purge [-y]
                         Agent runtime (FLUX_AGENT_RUNTIME): show who is in it, release one person's
                         place (they are signed out and told), or sign out and delete every login.
  ./flux ai on           Ask whether people may sign in with their own ChatGPT and Claude subscriptions
                         (Enter = yes for Codex; Claude Code needs a typed y to Anthropic's Commercial
                         Terms), write FLUX_AGENT_RUNTIME into docker/.env and apply it. The first
                         interactive ./flux up asks the same once. Needs a terminal.
  ./flux cowork start|resume --client codex --origin URL --connection ID --project ID
                         Supplied native host action from Connect/Agents. Requires this built checkout,
                         Docker and Codex 0.160.1 signed in with ChatGPT. Resume uses its exact saved thread
                         (unverified with a real account). A native run is stopped after
                         FLUX_COWORK_WATCHDOG_SECONDS (default 300).
  ./flux help            This text.

Commands that start, stop, back up, restore or delete refuse a Compose project that belongs to another
checkout; --force-project overrides that check.

Environment: FLUX_PROJECT (Compose project; default flux-<dir>-<hash of this checkout's path>,
stored in docker/.env on first use; dev uses <project>-dev),
FLUX_PORT (8081, used when creating .env), FLUX_DEV_PORT (5173), FLUX_MAILPIT_PORT (8025),
FLUX_NO_CACHE=1 (a source checkout: build without the Docker cache), FLUX_BACKUP_DIR (default backups/),
FLUX_RELEASE_URL (where ./flux upgrade downloads releases; default the GitHub Releases of Flux).
Operations guide: docs/operations/README.md.
EOF
}

FORCE_PROJECT=0
for arg in "$@"; do
  shift
  if [ "$arg" = --force-project ]; then FORCE_PROJECT=1; else set -- "$@" "$arg"; fi
done
command=${1:-help}
[ $# -gt 0 ] && shift
COMMAND=$command
case "$command" in
  _is-loopback-origin) is_loopback_origin "${1:-}"; exit ;;  # used by scripts/check_flux_cli.sh
  help|-h|--help) ;;
  *) check_env_file
     select_image_source
     resolve_project
     # Recorded as an image label and in backup manifests (issue #123).
     FLUX_GIT_COMMIT=${FLUX_GIT_COMMIT:-$(git_commit)}; export FLUX_GIT_COMMIT ;;
esac
case "$command" in
  up) cmd_up "$@" ;;
  demo) cmd_demo "$@" ;;
  dev) cmd_dev "$@" ;;
  down|stop) cmd_down "$@" ;;
  logs) cmd_logs "$@" ;;
  reset) cmd_reset "$@" ;;
  clean) cmd_clean "$@" ;;
  backup) cmd_backup "$@" ;;
  restore) cmd_restore "$@" ;;
  export) cmd_export "$@" ;;
  upgrade) cmd_upgrade "$@" ;;
  runtime) cmd_runtime "$@" ;;
  identity) cmd_identity "$@" ;;
  reset-link) cmd_reset_link "$@" ;;
  ocr-language) cmd_ocr_language "$@" ;;
  ai) cmd_ai "$@" ;;
  cowork) cmd_cowork "$@" ;;
  _upgrade-apply) upgrade_apply "$@" ;;  # continues ./flux upgrade --pull in the pulled launcher
  help|-h|--help) cmd_help ;;
  *) warn "unknown command: $command"; cmd_help >&2; exit 2 ;;
esac
