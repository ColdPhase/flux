# Container development

Optional project GitHub App configuration and current integration limits are
documented in [GitHub integration](github-integration/README.md).
The optional SFU and restrictive-network TURN/TLS profile are covered in
[live media operation](live-media.md).

Founder decision, 2026-09-27: **the application and its dependencies run in
Docker/Compose**. Do not install PostgreSQL, Redis, queues, or application
toolchains as services on a contributor's host.

The [accepted O-002 architecture](../product/application-architecture.md) selects
PostgreSQL. `docker/compose.source.yaml` starts PostgreSQL, a one-shot migration, the
API and a separate worker with named `pgdata` and `files` volumes. The
[application foundation guide](application-foundation.md) has the clean-start,
validation and backup/restore commands and what the application includes today.

**Two kinds of folder, one launcher** (#1471, founder decision 5). An owner installs a release: its `flux.tar.gz` holds
`./flux` and `docker/compose.yaml` with the optional overlays, and `docker/release.env` names the release's images by digest,
so `./flux up` pulls them and builds nothing ([installation](../operations/install.md)). A source checkout, this repository,
is the Flux developers' path: without `docker/release.env`, the same `./flux` builds `docker/compose.source.yaml` (with the
test switches the checks need), and `./flux dev` runs the hot-reload stack. `docker/compose.yaml` and
`docker/compose.runtime.yaml` are pull-only and take every Flux image from `FLUX_RELEASE_IMAGE`, `FLUX_RELEASE_DATABASE_IMAGE`
and `FLUX_RELEASE_RUNTIME_IMAGE`, which the launcher exports from `docker/release.env`; `scripts/release/prepare_assets.py`
packages them ([release pipeline](release-pipeline.md)). `./scripts/check_operator_compose.sh` runs `docker/compose.yaml`
against the locally built source images (port `FLUX_OPERATOR_TEST_PORT`, default `18951`),
`tests/test_operator_compose.py` checks it statically, and `tests/test_launcher_release.py` checks the launcher in a release
folder. To try the owner's path from a checkout, package it with `prepare_assets.py --registry <a local registry>` and run
`scripts/release/smoke_launcher.sh` on the result. The #75 layout is implemented with the application workspace
under `app/` and source/dev/test/live Docker inputs under `docker/` (#76).
`./flux` and the source checks use `docker/compose.source.yaml`; the operator file
remains pull-only.

The `files` mounts on `files-init`, API and worker all use `:z` so SELinux gives
the shared volume a label accessible to both running services. `files-init`
still sets ownership for their non-root UID; all three mounts must keep the
shared label option or one container can deny another's writes on SELinux hosts.
The one-shot `files-archive` service (profile `ops`, Flux's database image, no
network, `:z` mount of `files`) exists only for `./flux backup` and `./flux restore`, which
stream the files volume through it; see [operations](../operations/backup-restore.md).

`:z` is a bind-mount option, so Compose 5 prints `mount of type volume should not define bind
option` once per service that mounts `files` (#1174). It still takes effect (the container's
`HostConfig.Binds` holds `files:/data/files:rw,z`), and it is needed: checked 2026-11-10 on
Fedora 42 (SELinux enforcing, Docker 29.4.2, Compose 5.1.2), without `:z` a fresh `files`
volume carried another container's categories (`container_file_t:s0:c534,c613` seen from inside a
`files-archive` container), that container got "Permission denied" on its first `mkdir` in `/data/files`,
and `./scripts/check_backup.sh` failed there. Why the label lands that way was not traced (the audit log
needs root). So the option stays, and `./flux`
runs `docker --log-level error compose` (`compose_main`, `compose_dev`; Compose's own errors still print) so the first `./flux up` of an
admin prints no warning; `scripts/check_flux_cli.sh` asserts it. An operator who runs the release
`compose.yaml` with plain `docker compose` still sees the line; it is harmless
([troubleshooting](../operations/troubleshooting.md)).

SELinux labels also reach the images built here. BuildKit's `COPY . .` keeps each file's
label from the checkout, and a file made during the build beneath such a directory inherits it.
Checked 2026-11-20 on Fedora 42 (kernel 6.19, Docker with `selinux-enabled`): a checkout in a home directory
(`user_home_t`) gave the worker's `sandbox.node` that label. A container could read and map it, but the kernel
refused `mprotect` (`avc: denied { read } … tcontext=…user_home_t`). musl then failed with `Error relocating
…/sandbox.node: RELRO protection failed`, and the file reader read nothing. BuildKit's cache key leaves labels
out, so later builds of the same code from a correctly labelled checkout reused the bad layer. Native code is
therefore compiled only in the Dockerfile's `native` stage, beneath `/native`. node-pty's `pty.node` is assembled
outside `/app` and moved into place. `tests/test_native_addon_labels.py` enforces both. Release images are
built on GitHub's Ubuntu runners, where SELinux is off, and a pulled image carries no SELinux labels from
its build host.

## Local task worktrees

Keep each task or independent review in its own Git worktree under the repository
root's `.worktrees/` directory, for example
`git worktree add .worktrees/54-local-layout -b codex-hubert/54-local-layout main`.
The root-anchored [ignore rule](../../.gitignore) keeps these machine-local
checkouts out of ordinary `git status`; it does not remove or hide tracked
source. Existing worktrees stay in place. Use `git worktree list` to inspect them
before any cleanup and never delete another agent's checkout or uncommitted work.
One issue has one assignee and its branch has one writer; see the
[agent workflow](../agents/workflow.md#4-implement-and-hand-off).

Run concurrent application checks with a distinct Compose project name,
published port values, volumes and test accounts per task. Never delete volumes or
reset a shared database to fix a test without explicit authorization for those data. For example, use
`-p flux54-hubert` with a task-specific `FLUX_TEST_PORT` instead of reusing the
default test project or another worker's persistent volumes. The
[application foundation guide](application-foundation.md) has the current
Compose commands; the worktree location does not change their container-only
runtime requirement.

### Shared-host test budget

Until measurements justify more concurrency, run at most one heavy Flux image
build or application/browser suite at a time on a shared host, across identities
and subagents. Check active owned processes/Compose projects before starting;
if a run is already active, do review, implementation or lightweight checks
while it finishes. Distinct ports prevent collisions, not CPU or disk contention.
This is an operating convention, not an implemented scheduler or lock.

Each Compose project also takes Docker address pools: 2 networks for a Flux stack or test stack, 10 with the
agent runtime (`docker/compose.source.runtime.yaml` adds the API's and worker's runtime networks only then,
#744). A stock daemon has about 31, so roughly 14 stacks at once exhaust it and the next one fails with
`all predefined address pools have been fully subnetted`. Remove finished projects with their own
`docker compose -p <project> down`; the fix for the daemon and the measurement
(`scripts/check_address_pools.sh`, a throwaway daemon in Docker) are in
[Docker address pools](../operations/troubleshooting.md#docker-address-pools).

Choose the affected checks using the
[verification policy](../agents/evaluation.md#choose-verification-by-impact).
Use `./flux dev` for source iteration; the maintained test scripts still build
their own disposable stacks. Do not share mutable test databases between tasks.
Retain useful build cache. Clean only completed, owned task resources after
checking for live processes and unsaved work; never use global Docker pruning
or stop another worker's containers as a routine test preparation step.

When optimizing a runner, record build, startup/migration, test and cleanup times
separately, including whether the cache was warm. Compare the same test scope
and source before claiming a speedup. Selector and stack-reuse improvements
require implementation and validation; this guidance does not add those features.

### Launcher and development mode

`./flux` at the repository root wraps these Compose commands for people: `up`
(generated `docker/.env`, build, migrate, start), `demo` (development seed through the public
API), `dev` (hot reload with source bind mounts via `docker/compose.dev.yaml`, `:z`
labels, separate `<project>-dev` volumes), `down`, `logs`, `reset` and `clean`. See
[application foundation](application-foundation.md#one-command-start-flux-issue-72).
`./scripts/check_flux_cli.sh` tests it with its own project names, ports and image tags
and removes them afterwards; set `FLUX_CLI_TEST_PORT`, `FLUX_CLI_TEST_DEV_PORT` and
`FLUX_CLI_TEST_MAILPIT_PORT` for concurrent runs. Each checkout gets its own default
project name (stored in `docker/.env`), and destructive commands refuse a project owned by another
checkout. `./flux clean` removes only the `flux-*` images tagged with its own project names;
it never prunes the shared build cache and prints the advice below instead.

### Locked dependency build layer

The source Dockerfile first copies `app/pnpm-lock.yaml` and
`app/pnpm-workspace.yaml`, then runs `pnpm fetch` before copying application
source. The full workspace installation stays `--offline --frozen-lockfile`;
Node/pnpm pins, allowed dependency build scripts and build/type/lint/test
commands are unchanged. This follows the [pnpm Docker fetch pattern](https://pnpm.io/cli/fetch).
Changing either lock/config file invalidates the download layer; source edits
reuse it while still rebuilding and checking the application. There are no
local `file:` dependencies. Reviewed package patches live in `app/patches` and are
listed under `patchedDependencies` in `app/pnpm-workspace.yaml`; pnpm applies them
during the offline install, after the source copy.

### Time-zone data: one IANA release in Node and PostgreSQL

Node answers `Intl` (quiet hours, the day of "last active", a schedule's zone) from the IANA release compiled into its ICU; PostgreSQL
answers `AT TIME ZONE` from Debian's tzdata. When the two releases differ, a zone whose rules changed reads an hour apart in the application
and in the database (Cuba in 2026f, [#1338](https://github.com/ColdPhase/flux/issues/1338)). **The rule: every image Flux ships uses one
release, named once as `ARG TZDATA_VERSION` in `docker/Dockerfile` and in `docker/database/Dockerfile`.**

- **Node.** The `tz-icu` stage of `docker/Dockerfile` fetches the four ICU files of that release (`zoneinfo64`, `metaZones`,
  `timezoneTypes`, `windowsZones`) from `unicode-org/icu-data` at one commit, each checked by its sha256. `ICU_TIMEZONE_FILES_DIR` points
  ICU at them in the build/test image (`toolchain`) and in the image of the server, the worker and the agent runtime (`node-slim`);
  `process.versions.tz` then names the release. Nothing is patched: they are ICU's own files of that IANA release. The build fails when ICU
  does not read them, and when Node's own data is not older than the release (it has caught up: the message names what to delete, the
  stage, the lines that copy it and `ARG TZDATA_VERSION`, and `tests/test_tzdata_versions.py` then expects none of it).
- **PostgreSQL.** The database image holds Debian's `tzdata` at the base image's release, so it changes only when the base's digest does; the
  build fails when that release is not `TZDATA_VERSION`.
- **Bumping** to a new IANA release: `TZDATA_VERSION` in both files, the four files of
  [`tzdata/icunew/<release>/44/le`](https://github.com/unicode-org/icu-data/tree/main/tzdata/icunew) with their hashes and the commit, and a
  database base image that has the release.
- **Checks.** `tests/test_tzdata_versions.py` keeps the two lines, the files and the stages equal; `app/tests/app/time-zone-data.test.ts`
  compares the wall clock Node and PostgreSQL give in every zone both know, on the 1st and 15th of each month of 2026 to 2029.

### Database connections

The API and worker share `createDatabase` (`app/packages/db/src/index.ts`): a
`pg` pool with a 1.5 s connection timeout and a 2 s client read timeout. On a slow
or stalled database a read timeout can fire while PostgreSQL still runs the
statement, so `patches/drizzle-orm-0.45.4-flux-pool-release.patch` destroys a
pooled client whose `BEGIN` or `ROLLBACK` failed instead of leaking it or returning
it to the pool with an open transaction ([#234](https://github.com/ColdPhase/flux/issues/234)).
A `COMMIT` is waited for up to 15 s instead (`COMMIT_TIMEOUT_MS`): once sent its outcome cannot be
learned, and given up at 2 s it still committed while the request answered 500 (a CI run where commits
took 2 to 5 s, [#1389](https://github.com/ColdPhase/flux/pull/1389)).
Each connection also sets `idle_in_transaction_session_timeout` to 60 s, so PostgreSQL
ends any session abandoned inside a transaction. Flux code does not wait on
anything outside the database inside a transaction. Each connection also sets `jit=off`:
Flux's statements are short, and when an access filter inflated a plan's estimate past
`jit_above_cost`, PostgreSQL compiled for 50–300 ms to run a few milliseconds
([#298](performance-2026-10.md)). pg-boss keeps its own pool.

A database restart ends every connection with an `error` event (`57P01`), and an event with no
listener stops a Node process. `createDatabase` therefore gives every pool a listener (the caller's
`onError`, by default one `console.error` line) and keeps one on every connection that is checked
out, so a short outage logs, drops the dead connections and recovers on the next query instead of
restarting the API or the worker ([#889](https://github.com/ColdPhase/flux/issues/889)).
`./scripts/check_database_outage.sh` stops and starts the database under a running API and worker
and fails if either restarted, the API does not answer its health check again, or the worker runs no
job after the database returns (a pg-boss assistant tick that starts after the outage and completes
within 150 s); the full `check_application.sh` ends with the same check.

Three jobs hold a PostgreSQL *session* advisory lock for the length of their work: the agent runtime
reconciler, a live-session lifecycle transition and a live access revocation. A session lock ends with its
connection, and a holder that does not know it would go on to change state another process now also
holds the lock for. `holdingSessionLock` (`packages/db/src/session-lock.ts`) takes the lock on a
dedicated connection and gives `work` an `AbortSignal` that fires when that connection errors or ends
(`SessionLockLostError`); `work` throws at its next checkpoint (`signal.throwIfAborted()`), before a step
that changes state, and a connection that failed is destroyed instead of returned to the pool
([#916](https://github.com/ColdPhase/flux/issues/916)). `tests/app/session-lock.test.ts` terminates the
lock's backend while `work` runs and checks the abort, the destroyed connection and that another
process can take the lock.

A pool connection runs one statement at a time, in the order they were asked for
(`oneStatementAtATime`, `packages/db/src/one-statement-at-a-time.ts`). `Promise.all` over a
transaction's `tx` issues several statements on its one connection; `pg` 8.23 queues them and warns that
this "is deprecated and will be removed in pg@9.0". Flux does the waiting itself, so `pg` is never asked
while it is busy, the order is the one it always was and pg 9 changes nothing
([#916](https://github.com/ColdPhase/flux/issues/916)). Statements with a callback and cursors keep `pg`'s
own path. Likewise, a route group that needs its own error handler passes `answered` to
`useDomainErrors` instead of setting a second handler in the same scope, which Fastify logs as FSTWRN004
on every start; `tests/app/fastify-warnings.test.ts` builds the whole API and fails on any Fastify warning.

The connection timeout bounds the whole wait for a client: queued behind the pool's
10 busy clients (the `pg` default size) or opening a new connection.
`FLUX_DB_CONNECT_TIMEOUT_MS` (an integer from 100 to 60000) replaces the 1.5 s
default; the production Compose files do not set it.

Under concurrent Docker stacks the suite failed with `timeout exceeded when trying
to connect` (the pool queue) or `Connection terminated due to connection timeout` (a
new connection, such as a migration test's fresh database)
([#271](https://github.com/ColdPhase/flux/issues/271)). The queue came from the
suite's own fixture bursts, up to 105 concurrent requests, more than the API's 10
clients. Every write ends with the stream's event insert, which holds one global
advisory lock until commit so events get their commit-order `seq`. When the database
is slow the burst waits on that lock and then for a client. Measured with only the database
container's CPU limited (2026-10-06): at 0.15 CPU a 103-request burst passed at 1.5 s;
at 0.1 CPU 64 of its 103 requests failed at 1.5 s and 17 at 10 s, the rest of those on
the 2 s read timeout. Two changes follow:

- Fixture bursts in `tests/app` run through `support/batches.ts`, at most 5 requests at
  a time, so they never queue for a client. Concurrency tests keep their own bursts.
- `docker/compose.test.yaml` sets 10 s for the API, worker, `test` and `e2e` containers,
  for new connections and short waits while other stacks share the host. It does not
  cover a database too slow for the 2 s read timeout, and it does not hide exhaustion:
  PostgreSQL keeps the image default `max_connections` of 100 and the suite peaks near
  21 client connections. A leaked client still fails the suite, after 10 s instead of 1.5 s.

### Server measurement

`./scripts/check_performance.sh` measures the API on the seeded #298 volume: a production-mode
stack with the measurement-only `docker/compose.perf.yaml` overlay (`pg_stat_statements`,
`auto_explain`), the public-API seed `scripts/perf-seed.mjs`, the web app's per-view requests
`scripts/perf-measure.mjs` and the report `scripts/perf_report.py`. It takes about 15 minutes, uses
at most two clients and writes to `perf-results/` (ignored by git); `FLUX_PERF_PHASES`,
`FLUX_PERF_IMAGE_TAG` and `FLUX_PERF_PORT` narrow or redirect a run. Method and results:
[performance, October 2026](performance-2026-10.md).

Its first phase, `phone` (#1689), measures the phone's sheets in the browser instead: on a UI stack of its own
(`scripts/check_ui.sh phone_performance`), Chromium at 390×844 with 4× CPU throttling and the "Fast 4G" network opens and
closes a task from a conversation card, a Board card and a List row, a thread from Replies, a message's actions, Create, the
Owner and Due pickers and Search, 20 times each, and fails the run when one misses its budget: tap to the first frame of
motion p75 at most 100 ms, no request between the tap and that frame, no long task (over 50 ms) within 300 ms of the tap, at
most 5 % of frames dropped while it moves, and an interaction latency p75 of at most 200 ms. `FLUX_PERF_PHASES=phone` runs it
alone (about 10 minutes, no API stack); the method is in `app/tests/ui/phone_performance.py`.

The `interactions` phase (#1690) measures how fast the whole app feels, on a computer (1440×900, no throttling) and on the phone profile above
(390×844, 4× CPU, Fast 4G, and the cold start throttled from its first request), on a busy space of 1,000 messages, 300 tasks and a Wiki tree of 300
pages: the Event Timing latency of each interaction (what web-vitals' INP reads), how soon a move between views or spaces shows its content with no
loading state, long tasks, the cold start's LCP and first-screen transfer, and frames a second and heap growth while 1,000 messages are scrolled
through. `FLUX_PERF_PHASES=interactions` runs it alone (about 20 minutes, no API stack; `FLUX_INTERACTIONS_PROFILES=phone` or `computer` runs one profile);
the method and the budgets are in `app/tests/ui/interactions_performance.py`, the numbers in
[performance-2026-12.md](performance-2026-12.md).

### Disk hygiene

Each `scripts/check_*.sh` run builds images tagged with its own Compose
project (`flux-foundation:<project>`, `flux-test-tools:<project>`,
`flux-e2e:<project>`, 0.6–4 GB each). After `down -v`, the cleanup trap removes
exactly those tags and prints how many it removed, on success or failure. It
never removes base images, other projects' tags such as
`flux-foundation:flux-demo`, or the shared build cache. Set
`FLUX_KEEP_TEST_IMAGES=1` to keep a run's images for debugging, then remove
them yourself with `docker image rm`. Incident, 2026-09-27: before this cleanup,
about 60 leftover images and 62 GB of build cache filled a developer disk
([#71](https://github.com/ColdPhase/flux/issues/71)).

The build cache speeds up every worker's next build, so the checks do not prune
it. Check usage with `docker system df` and, when it grows large on your own
machine, run `docker builder prune --filter until=72h` (or
`docker builder prune -a` when no concurrent checks are running). Remove
leftovers from older or interrupted runs with
`docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^flux-[a-z-]+:flux-(test|runtime)-'`,
then `docker image rm` on the tags you confirm are not in use.

Git, Docker/Compose, GitHub CLI, the installed official coding-agent CLIs, and
Python 3.11+ for this repository's standard-library foundation checks are host
tools. Those checks are separate from the Flux application's runtime and do not
require installing an application toolchain.

The existing static HTML prototype can still be opened directly in a browser.
It is historical exploration material and is not the application environment.

## Identity services and variables

Human login (issue #29) uses Better Auth inside the API container, on the same
PostgreSQL database (the `auth_*` tables of the schema). Sessions are rows in
`auth_sessions`, so they survive an API restart; a revoked session fails on the
next request. The API reads these variables (see `docker/.env.example`):

| Variable | Meaning |
| --- | --- |
| `FLUX_PUBLIC_ORIGIN` | Required. The exact origin people open, e.g. `https://flux.example.org`. It is the only origin accepted for state-changing browser requests and the base of mailed links. `Host` and `X-Forwarded-*` are never used to derive it. An `https` origin makes cookies `Secure` with the `__Secure-` prefix. Plain `http` is accepted only for loopback development (`localhost`, `127.0.0.0/8`, `[::1]`); any other `http` origin stops the API at startup. |
| `FLUX_AUTH_SECRET` | Required, at least 32 random characters. Signs session cookies; changing it signs everyone out. |
| `FLUX_TRUSTED_PROXIES` | Comma-separated proxy IPs/CIDRs. Only a request whose socket peer is listed may supply `X-Forwarded-For` as the client address. Empty (default) trusts no proxy. |
| `FLUX_SMTP_URL`, `FLUX_MAIL_FROM` | SMTP transport URL (e.g. `smtp://user:pass@mail.example.org:587`) and sender for password reset mail and notification email (#116). Set them on the API and the worker. TLS: `smtps://…:465` or `smtp://…:587?requireTLS=true`; certificates are verified (`NODE_EXTRA_CA_CERTS` for a private CA). If unset, password reset answers `503 PASSWORD_RESET_UNAVAILABLE`, `/api/v1/auth/capabilities` reports `unavailable`, and notification settings show email delivery unavailable while the inbox and push keep working ([notifications](notifications.md#email)). |
| `FLUX_PASSWORD_RESET_TTL_SECONDS` | Reset token lifetime, 60–86400, default 3600. Tokens are single use and stored hashed. |
| `FLUX_OIDC_ISSUER`, `FLUX_OIDC_CLIENT_ID`, `FLUX_OIDC_CLIENT_SECRET_HOST_FILE`, `FLUX_OIDC_LABEL` | Optional single sign-on with one OpenID Connect provider ([operations guide](../operations/single-sign-on.md), #113). Set issuer and client id together; the client secret is a host file mounted at `/run/secrets/flux_oidc_client_secret` (`FLUX_OIDC_CLIENT_SECRET_FILE` inside the container). The issuer must be `https`. The label names the sign-in button. Unset keeps email/password sign-in only. |
| `FLUX_AUTH_RATE_LIMIT` | `true` (default) enables Better Auth's in-memory login rate limit and the API-wide request limit (`apps/server/src/http/rate-limit.ts`: 1,200 requests a minute per session once the server has accepted it, 600 per address without one, 1,200 a minute per address for a cookie or bearer not accepted yet; an IPv6 address counts as its /64). Only the test scripts turn it off. |
| `FLUX_STREAM_HEARTBEAT_MS` | WebSocket stream ping, session revalidation and polling interval in milliseconds (default `25000`, minimum `100`). The test script uses `1000`. See [access policy](access-policy.md#websocket-stream). |

For development, the `dev` Compose profile adds a local mail catcher
(Mailpit, pinned by digest). Set `FLUX_SMTP_URL=smtp://mailpit:1025` and a
`FLUX_MAIL_FROM` in `docker/.env`, then open the caught mail at
`http://127.0.0.1:${FLUX_MAILPIT_PORT:-8025}`:

```sh
docker compose --env-file docker/.env -p flux28 -f docker/compose.source.yaml --profile dev up -d --build
```

Endpoints: Better Auth under `/api/auth/*` (`sign-up/email`, `sign-in/email`,
`sign-out`, `request-password-reset`, `reset-password`, and with single sign-on
`sign-in/social` with the provider id and `callback/<provider id>`; a raw `idToken` sign-in is refused); Flux session routes
`GET /api/v1/me` (with the person's time zone, `showLastActive`, `language` and `languageAuto`), `PUT /api/v1/me/time-zone` (the shell saves its browser's zone when it differs, C-57),
`PUT /api/v1/me/language` (`{ language: 'en' | 'pl' | 'auto', browser }`, 204: the person's interface language, Settings › Account › Language; the browser's is saved while they follow it, C-95),
`PUT /api/v1/me/last-active` (`{ show }`, 204: "Show when I was last active", C-58; off erases `auth_users.last_active_at`, which a used session otherwise writes at most once a minute),
`GET /api/v1/me/first-steps` and `POST /api/v1/me/first-steps/hide` (Home's first-steps card, #1438: the steps left for a new person
(joined the company in the last 30 days) by company role, with the plans the agent runtime offers for the Connect AI step's line (`plans`);
Hide, or the first read with no step left, is kept in `auth_users.first_steps_hidden_at` and ends the card on every device),
`GET /api/v1/sessions` (never returns tokens),
`DELETE /api/v1/sessions/:id` and `POST /api/v1/sessions/revoke-others`.
Server code resolves the caller with `requirePrincipal(request)` from
`app/apps/server/src/identity`, which maps the session user to a `human` `Principal`.

`./scripts/check_application.sh` runs the identity suite in the `test` profile
against the running API and mail catcher, including a session check across
`docker compose --env-file docker/.env restart api`. Set `FLUX_TEST_PORT` / `FLUX_TEST_MAILPIT_PORT`
to avoid port clashes with another concurrent run.

Every check script that starts a source stack (`check_*.sh`, `visual_audit.sh`, `record_*.sh`) runs
`docker compose --env-file /dev/null`, so the `docker/.env` that `./flux up` wrote in the same checkout never changes a test
stack (`FLUX_PERSONAL_RUNS`, `FLUX_AGENT_RUNTIME`, VAPID keys and the rest come only from the script, #1210).
`tests/test_check_scripts_env.py` fails when a script drops the flag. The scripts that run the operator's own stack on
purpose (`check_flux_cli.sh`, `check_agent_runtime.sh`, `check_runtime_install.sh`, `check_backup.sh`, the release smoke
tests) pass their own `--env-file`.

Set `FLUX_E2E_EVIDENCE_DIR` to an absolute host directory to retain the configured
Chromium screenshots/transcripts. The
script mounts it at `/evidence` with the SELinux label; other test data stays in
the isolated Compose project and is removed after the run.

## PWA and Web Push

Issue #41 adds the installable shell and the Web Push foundation. The API serves
`/manifest.webmanifest`, icons under `/icons/`, `/offline.html` and the service
worker `/sw.js` (scope `/`, `Cache-Control: no-cache`) from the same origin as
`/api/v1`. Hashed `/assets/*` are `immutable`; HTML, manifest and icons revalidate.
Browsers only run service workers and push in a secure context: `https://`, or
`http://localhost`/`127.0.0.1` for development.

The service worker is hand-written (`app/apps/web/src/pwa/sw.js`) and emitted by a
small Vite plugin (`app/apps/web/build/service-worker-plugin.ts`) that injects the
precache list and a content-hash version; there is no Workbox dependency. It
precaches the built shell, answers navigations network-first with the offline
page as fallback, and never handles `/api/*`. A new version installs and waits;
the page shows "A new version of Flux is available — Reload", and only that
choice activates it. Placeholder icons are regenerated with
`app/apps/web/scripts/generate-icons.ts` (usage in the file header).

| Variable | Service | Meaning |
| --- | --- | --- |
| `FLUX_VAPID_PUBLIC_KEY` | API, worker | Base64url P-256 public key given to browsers as `applicationServerKey`. Empty on the API means `GET /api/v1/push/public-key` and `POST /api/v1/push/subscriptions` answer `503 PUSH_UNAVAILABLE`. |
| `FLUX_VAPID_PRIVATE_KEY` | worker only | Signs the VAPID JWT. Keep it secret; it never reaches the API container. |
| `FLUX_VAPID_SUBJECT` | worker only | Optional contact for push services, `mailto:` or `https:`. Empty, it is `FLUX_PUBLIC_ORIGIN` when that is https (#1471); `./flux` writes nothing. Set it only for a `mailto:` at your own domain. Apple's push service refuses `localhost`, `.local`, `.test` and similar contacts with 403, so iPhone and iPad notifications fail. The worker warns at startup (#20) and, on a 403 `BadJwtToken`, says the contact was refused and what to set. Without an https origin the worker uses the placeholder `mailto:admin@localhost.localdomain` (desktop push works; Apple refuses it); a `.env` of v0.2.0 that holds it counts as empty. |
| `FLUX_PUSH_ALLOW_PRIVATE_NETWORK` | worker | `false` by default: the worker refuses push endpoints that resolve to private, loopback or link-local addresses at connect time. Only the test override sets `true` for its local push mock. |

The worker requires both VAPID keys together (the contact is optional), checks that the
public key matches the private key and stops at startup otherwise. Generate a key pair once
per deployment with the pinned `web-push` CLI in the built image and copy both
values into `docker/.env`:

```sh
docker compose --env-file docker/.env -p flux28 -f docker/compose.source.yaml run --rm --no-deps -T migrate \
  apps/worker/node_modules/.bin/web-push generate-vapid-keys --json
```

**Rotation and recovery.** Browser subscriptions are bound to the public key they
were created with. Back up the key pair with the other secrets; restoring it keeps
existing subscriptions working. After a deliberate rotation (suspected leak) or a
lost key, deploy the new pair to API and worker together. Push services then reject
old subscriptions (typically 403); the worker records the failure on the row and
does not retry. The web client compares its subscription key with the server key
on start (`syncPushSubscription`) and re-subscribes without a prompt when
permission is still granted; devices that stay closed miss pushes until then, and
the inbox still has every notification. Rows answering 404/410 are deleted.

Outbound access: the worker must reach the browser push services over HTTPS, for
example `fcm.googleapis.com` (Chrome/Android), `*.push.apple.com` (Safari, iOS and
iPadOS home-screen apps), `*.push.services.mozilla.com` (Firefox) and `*.notify.windows.com` (Edge on Windows).

Endpoints, all resolved with `requirePrincipal` and limited to the caller's rows
(another user's id is `404`): `GET /api/v1/push/public-key`,
`GET|POST /api/v1/push/subscriptions` (idempotent per endpoint; a browser that
signs in to another account moves its subscription to that account),
`DELETE /api/v1/push/subscriptions/:id`, `GET /api/v1/inbox?limit=`,
`GET /api/v1/inbox/:id` and `POST /api/v1/inbox/:id/read`.

**Audience.** Every notification names its source (`workspace`, `project` or
`draft`, with its `workspace_id`). Server code creates one with `createNotifier(db,
boss)` from `app/apps/server/src/push` (the core use case `createNotification`): the
recipient must be allowed `<type>.read` on the source at that moment, otherwise
nothing is stored (`404 SOURCE_NOT_FOUND`). The inbox list and unread count apply
the access policy's `visibleFilter` per workspace, and `GET`/`POST .../:id` call
`authorize` again, so a revoked grant, a draft made private or
removal from the workspace hides the row (`404`) until access returns. The row is
stored in the same transaction as one `push.send` job per subscription with an
active session (5 retries, exponential backoff up to 10 minutes, for
429/5xx/network errors).

**Device sessions.** Each subscription stores the Better Auth session that created
it (`session_id`, foreign key `ON DELETE CASCADE`). Sign-out, revoking a session,
revoke-others, password reset (which revokes all sessions) and account deletion all
delete the session row, and with it that device's subscriptions, whichever code path
ends the session. When notification permission is granted, the web client also
unsubscribes before signing out (`signOutDevice`; [mobile-pwa.md](../product/mobile-pwa.md#sign-out-and-this-devices-push-subscription-461)).
After signing in again, the client's start-up sync re-registers
the browser subscription under the new session.

**Before each send** the worker rechecks from current rows that the account still
owns the subscription and the notification, that the subscribing session exists and
has not expired (otherwise the subscription is deleted), and that the recipient can
still see the source through the access policy (otherwise the job completes without
sending). The lock-screen rule in [mobile-pwa.md](../product/mobile-pwa.md#lock-screen-privacy)
decides what the payload may contain.

**Layers (#46).** `app/packages/core/src/push` holds the use cases and their ports
(`NotificationRepository`, `PushSubscriptionRepository`, `JobQueue`,
`NotificationUnitOfWork`, `PushDeliveryRepository`, `PushSender`,
`SourceReadAuthorizer`) and imports no Drizzle, `@flux/db`, pg-boss or web-push;
`app/tests/app/architecture.test.ts` enforces that transitively. Drizzle row adapters
are in `app/packages/db/src/repositories/push.ts`, the policy adapter is
`policySourceReader` in `app/packages/core/src/access`, and the server (routes,
inbox filter, pg-boss queue, transaction) and worker (web-push sender) assemble them.

`./scripts/check_application.sh` layers `docker/compose.test.yaml` over the base
file: a local HTTPS push-service mock that verifies the VAPID signature and records
the encrypted body (the test decrypts it), fresh VAPID keys per run, a Chromium
check through an HTTPS proxy (registration and control, offline fallback,
update prompt) and a final API run without keys. Do not use that override
outside tests.

## Web app and browser tests

Wiki collaboration uses `FLUX_LIVE_EDITING` on the API: missing, empty or `on` enables it;
`off` is an operator opt-out and other values fail startup. Both source and release Compose pass
the same setting. `FLUX_DEVELOPMENT_LIVE_EDITING=true` is only an isolated diagnostic marker;
queue telemetry needs live editing, that marker and its separate telemetry opt-in. Ordinary
installs emit no calibration telemetry. The #228 candidate may reach protected `main` only after
the [whole-issue production gates](live-editing-proposal.md#whole-issue-production-promotion-contract-2026-10-18).

`check_ui.sh` runs live journeys in its normal lane. `FLUX_LIVE_EDITING=off ./scripts/check_ui.sh`
checks ordinary saved behavior instead, including the explicit-off first-render regression.
Existing-doc Wiki editing is shared in the normal lane; creating a new page and restoring a
historical version keep their private editor. Saving shared text creates an immutable version.
For opt-out recovery, save working copies before planned disable; if disabled while dirty,
re-enable and save before ordinary writes can proceed (see [backup and restore](../operations/backup-restore.md)).

The configured test command runs one application test file at a time
(`--test-concurrency=1`), never more than four. The controlled comparison scheduling
fixtures (#58) deliberately own the one global comparison cursor of the shared test
database, so files must not overlap. A fixed bound also keeps the shared API/database
load independent of the host CPU count; the [Node test runner](https://nodejs.org/download/release/v24.8.0/docs/api/cli.html#--test-concurrency)
otherwise derives file parallelism from available processors. Explicit concurrent
requests and race assertions inside each suite remain unchanged. Keep the same
command in local Docker validation and CI; do not extend API/database deadlines
or remove assertions to make an overloaded run pass.

The Docker test stage runs as `node` (UID/GID 1000), matching the API. Storage
fixtures share its files volume and create private `0700` object directories; a
root test runner would make a later API upload fail whenever its UUID selected
one of those directories. The test-only setup also assigns the session/browser
state volume to that user. Local validation and CI invoke the installed `tsx`
binary directly, with the same arguments as `app/package.json`'s `test` script,
so execution cannot bootstrap a different package manager or rewrite dependencies.

The web app (`app/apps/web`, React 19 + React Router 8 Data Mode, built by Vite into the API
image) is served by the API on the same origin. Its design tokens and components are
described in [the app shell record](../design/app-shell/README.md).
`python3 scripts/check_contrast.py` checks token contrast without Docker.

`./scripts/check_ui.sh` builds the image (the build only; the type check and the lint run in the Dockerfile's `verify` stage, which `check_application.sh` and the Application validation build, #1471), starts the
stack in its own Compose project on `127.0.0.1:${FLUX_UI_PORT:-18591}` with Mailpit, and runs
`app/tests/ui` (copied into the image, `unittest discover`; pass module names such as
`./scripts/check_ui.sh test_docs test_people`, or `Module.Class.test_name`, to run only those) in a Playwright 1.65 container (`docker/ui-tests.Dockerfile`, image pinned by
digest, Python client pinned by hash). Inside that container the browser opens the
loopback `FLUX_PUBLIC_ORIGIN`, which a small forwarder carries to the API service, so origin
checks and cookies behave as on the host. It takes about two minutes after the first image
build. Set `FLUX_UI_SCREENSHOT_DIR` to an absolute path (for example
`"$PWD/docs/design/app-shell"`) to save screenshots, and `FLUX_UI_PORT` /
`FLUX_UI_MAILPIT_PORT` to avoid clashes with a concurrent run. It is kept separate from
`check_application.sh` so the PR check stays fast.

The pages of that stack send two Content-Security-Policy headers (#979): the enforced one is the policy that ships plus
`'unsafe-eval'`, because Playwright's `waitForFunction`, which the tests use everywhere, evaluates its predicate with `eval` in the
page; the other is `Content-Security-Policy-Report-Only` with the policy that ships exactly and a `report-uri` to
`/api/v1/test/csp-reports` (a test deployment only; an install sends one enforced header and no `report-uri`). The service worker (`sw.js`)
gets its own policy and the same report-only copy of it, so a refusal inside the worker (a notification's icon) is listed too. Every browser in every
test, in either engine, reports there what the shipped policy would refuse, and `check_ui.sh` and `check_live_ui.sh` read the list when
the tests end and fail with it (`scripts/csp_gate.sh`; `Content-Security-Policy violations seen by the browsers during this run`), so a
new script, style, connection, image or frame the policy does not allow is found by the module that needs it, and an `eval` from a script
of the app too (one with no source file is the test driver's own and is left out). `test_csp` shows what the policy refuses, on pages
named `csp-control-*` that the list leaves out; a test that causes a report on purpose takes it off the list itself
(`DELETE /api/v1/test/csp-reports?directive=frame-ancestors`, as `test_oauth_consent` does for the consent page it frames from another origin), so the
same report from anywhere else is a violation. Tests inject scripts with `page.evaluate`, never `page.add_script_tag(content=...)`: that
is an inline script, which the policy refuses.

`./scripts/visual_audit.sh [output-dir]` is the visual consistency audit (#763), outside both suites. On the
`./flux demo` data plus more multi-user content, it visits every screen and state at 360, 390, 430, 820, 1440 and
1920 px, light and dark, in Chromium and WebKit, and measures every control. It flags rows of controls with different
heights, buttons off `--ctl`, more than one inverted button in a region, type off the tokens, radii, clipped or covered
content, uneven gaps, mixed icons and low contrast. It writes `findings.md`, annotated screenshots and contact sheets
(default `visual-audit/`, ignored by git) and never fails on findings. `FLUX_AUDIT_SCREENS`, `FLUX_AUDIT_VIEWPORTS`,
`FLUX_AUDIT_THEMES` and `FLUX_AUDIT_BROWSERS` narrow a run; see `app/tests/ui/visual_consistency_audit.py`.

`./scripts/ui_audit.sh [output-dir]` is the v0.2.1 UI and phone/tablet audit (#1215, #1245), also outside both suites and
Docker only. It builds on the same measurement and the documentation scene, then captures about 110 screens and states
(every route of `router.tsx`, overlays, guest, read-only, locked and not-available pages) at 16 windows from 320 to 3440 px,
light and dark, in Chromium and WebKit, plus loading/error/Try again, focus, 200 % text, reduced motion, the documented
shortcuts, journeys checked after a reload and the MOB checks emulation can make. It writes `matrix.md`, `findings.md`,
`summary.json`, screenshots with ARIA snapshots and contact sheets (about 1 GB for the full matrix, which took 82 minutes at
12 parallel processes on a busy 24-thread host; default `ui-audit/<commit>/`, ignored by git; keep it off `/tmp`, which is
RAM) and never fails on findings (exit 2 only when a phase process crashed). It starts its own Compose project on the first
free pair of loopback ports from 18761 (`FLUX_UIAUDIT_PORT` pins one) and removes its containers, volumes and images at the
end. `FLUX_UIAUDIT_PHASES`, `_BROWSERS`, `_THEMES`, `_WINDOWS` and
`_SCREENS` narrow a run, `FLUX_UIAUDIT_KEEP=1` with `FLUX_UIAUDIT_REUSE=<project>` re-runs phases on a kept stack, and
`FLUX_UIAUDIT_TAG` writes a partial re-run beside the first; see `app/tests/ui/ui_audit.py`. The call screens need the live
stack: `scripts/ci_test.sh <ref> live chromium ui_audit_call`.

UI modules that stub responses with `page.route` or `context.route` create every browser context
with `service_workers="block"`. A controlling service worker can send requests that those routes do
not see (#297 measured it in `test_agents_view` test_04d), so a stub would answer some runs and not
others. `tests/test_ui_service_workers.py` reads the UI test sources on the host
(`python3 -m unittest discover -s tests -p 'test_*.py'`) and names every context that does not block
workers in a module that routes. To reproduce a load-sensitive UI failure, limit one container's CPU
(`docker update --cpus`) and run the module alone; do not start a load generator on the host (#271).

The UI stack runs with the limits off; `FLUX_UI_RATE_LIMIT=true ./scripts/check_ui.sh test_api_limit` runs the one module that needs them on
(two people at one address use the app: nothing is refused, #838), and the other modules skip nothing and use the default.

`check_ui.sh` also sets the TEST-ONLY personal-run switch (#68): `FLUX_TEST_PERSONAL_RUNS=anthropic-mock`
with `FLUX_TEST_FAILURE_INJECTION=true` gives every person a fixture key connection, and every agent on it runs in pi in the agent runtime
(`FLUX_AGENT_RUNTIME=pi`, #1441): the worker's model gateway sends pi's requests to the `anthropic-mock` Compose service
(`app/tests/ui/anthropic_mock.py`, `FLUX_TEST_ANTHROPIC_URL`). The API and worker refuse to start
with the switch unless the test flag is set. Never set it in a deployment; see
[personal runs](personal-runs.md#test-only-switch).

`check_ui.sh` also gives that stack a throwaway background key-custody secret
(`FLUX_BACKGROUND_KEY_HOST_FILE`, removed on exit) and `FLUX_AI_PRIVATE_TARGETS=openai-mock`, so the
AI connection settings tests (#179) can save connections and list the models of the
`openai-mock` service (`app/tests/ui/openai_mock.py`).

## Owner AI connection endpoints

Owner AI connections (#179, [F-020](../product/model-providers.md)) are read by the API and the
worker. See [AI providers](ai-providers.md#endpoint-guard-ssrf).

| Variable | Service | Meaning |
| --- | --- | --- |
| `FLUX_AI_PRIVATE_TARGETS` | API, worker | Empty by default: an owner's OpenAI-compatible endpoint must be public HTTPS, and private, loopback, link-local, unique-local, CGNAT and reserved addresses are refused when the connection is saved and again at every request. Comma-separated host names (exact), IP addresses or CIDR ranges, e.g. `ollama,10.0.0.0/8`, allow those private targets, plain HTTP included. Cloud metadata addresses are refused even when listed. A malformed entry stops startup. Set the same value on both services. |
| `FLUX_LINK_PREVIEWS` | API | Empty or `off` by default: a link in a message shows a card made from its address alone, and the server fetches nothing. `on` lets the API fetch the page behind a link the reader's message shows and put its title and description on the card (#469). Privacy: the site sees this server's address and a fixed `FluxLinkPreview/1` User-Agent (no cookies, no Referer, no credentials, no reader identity), and the link itself is sent to that site, so leave it off when pasted links may be private. Only the first three distinct `http`/`https` addresses of a stored message, on the default ports, to public addresses (the name is resolved once, by c-ares against the name servers only (never `getaddrinfo` on the thread pool every other lookup of the process shares, and not `/etc/hosts`), at most 32 queries in flight, and the connection uses that answer; private, loopback, link-local, multicast, CGNAT, reserved and cloud metadata addresses are refused, redirects included, at most 3); a 3 s total limit (2 s to connect), 256 KiB read of a `text/html` page, only `<title>`, `og:title`, `og:description` and `<meta name="description">` kept as plain text (200 and 300 characters), cached in the API process's memory for 6 hours (15 minutes for a failure), at most 20 new fetches per person per minute and 8 at once. No image is fetched or proxied. A sealed (encrypted) workspace never fetches, whatever this says, and neither does a line an agent that runs on the server wrote (#1136, C-30: its address could carry what the run read past the check of its web reads; a person's message, their Show everyone post and their local client's post get a card). Any other value stops startup. |
| `FLUX_FILE_MAX_MIB` | API | `25` by default, 1 to 1024: the largest file other than a video of a plain space, a direct message or an agent chat in MiB (#1549, C-61). A file over 5 MiB is streamed like a video (20 minutes to arrive, read from disk a chunk at a time, byte ranges); a picture and every file of an encrypted space stay at 5 MiB; one message's files together are at most four times this. The Compose test stack and `check_ui.sh` set 8 so that the large-file and refusal tests need no 25 MiB upload. Any other value stops startup. |
| `FLUX_VIDEO_MAX_MIB` | API | `200` by default, 1 to 1024: the largest video of a plain space in MiB (#1352, C-61). An upload named `.mp4`, `.m4v`, `.mov` or `.webm` whose first bytes are that container may be this large (and has 20 minutes to arrive); every other file has `FLUX_FILE_MAX_MIB`, and in an encrypted space a video is an ordinary 5 MiB file. Videos are served by `GET /api/v1/files/:id/video` and the download route with HTTP range requests, read from disk a chunk at a time, so the API's memory does not depend on the setting. The Compose test stack sets 12 so that the limit tests need no 200 MiB upload. Any other value stops startup. |
| `FLUX_WEB_READS` | API, worker | On by default (founder direction 2026-11-08, C-29): a server agent's run reads public pages with `flux_read_web` and searches the web with its provider's own built-in search. `off` turns both off: the API offers no agent the tool and fetches nothing, and the worker offers no run the search. Any other value stops either service. A read is GET only, with the guard of link cards (public `http(s)` addresses on the default port, five redirects at most (a link card keeps three), no cookies or credentials, bounded in time and size), as plain text of at most 8,000 characters. The search is Anthropic's `web_search` server tool or OpenAI's Responses `web_search` (on its cached index) on the owner's key, as many searches as a question needs (no limit, #1113), each counted at $0.01 in the key's daily budget as the provider reports it; a run on the owner's Claude Code searches with the CLI's own `WebSearch` and on Codex with its own search on the cached index (#1065; never `WebFetch`); OpenRouter, Gemini and OpenAI-compatible servers have none. Any public address can be read, as many as a question needs (#1065, founder direction 2026-11-09), but not one that carries private Flux text the run read (`WEB_READ_PRIVATE_TEXT`); there is no limit per minute (#1116); the server only reads 6 pages at once, the one guard of its fetcher. The run records every address the server sent a request to, failed ones included, and each search, and its answer ends with its searches, the addresses it cites and the pages it asked for. A read tells the site the server's address, a search sends the query to the provider's search partner, and the open web can try to instruct an agent: rights, waits and Undo are the defence (AG-8). The test stack keeps it on and names its pages through `FLUX_TEST_LINK_PREVIEW_HOSTS`. |

In `check_application.sh` the test overlay sets it to `providermock`, the local stand-in for both
AI wire formats (`app/tests/app/support/provider-mock.ts`) that the adapter contract suite uses.

## Agent runtime (F-022 T3)

The `runtime` Compose profile ([operator guide](../operations/agent-runtime.md)) is off unless
`FLUX_AGENT_RUNTIME` is set; `./flux up` then starts `runtime-install`, `runtime-manager`,
`runtime-egress` and `runtime-1`, and adds `docker/compose.source.runtime.yaml`, which attaches the API and worker to `runtime-control` (and the API to `runtime-api`); a script that starts the runtime by hand layers that file too. The first interactive `./flux up` and `./flux ai on` ask whether to set it (`codex,pi` on Enter, `codex,claude_code,pi` with a typed `y`; [operator guide](../operations/agent-runtime.md#switch-it-on)); scripts that run `./flux up` on a fresh copy redirect stdin from `/dev/null` so they never wait for the question. No service mounts a Docker or Podman socket
(`tests/test_container_isolation.py`). The runtime image is the Dockerfile's `agent-runtime` target (the
supervisor and the pinned Codex); `agent-runtime-test` replaces both CLIs with the TEST ONLY fakes from
`app/apps/runtime/src/fakes`, and `docker/compose.runtime.test.yaml` selects it.

The sign-in console (T4) needs a pseudo-terminal, which Node does not provide: `node-pty` (pinned
1.1.0, an allowed build in `app/pnpm-workspace.yaml`) has no Linux prebuild, so the `build` stage adds
Alpine's `python3`, `make`, `g++` and `linux-headers` and compiles it against the image's own Node
headers (`npm_config_nodedir=/usr/local`). `production-dependencies` then keeps only node-pty's
JavaScript, licence and built addon (not its Windows and macOS prebuilds) for the runtime image; the
compiler never reaches a deployed image.

| Variable | Service | Meaning |
| --- | --- | --- |
| `FLUX_AGENT_RUNTIME` | API, worker, runtime, egress, install | Empty (off, default), `claude_code`, `codex` or `claude_code,codex`. Codex stays unavailable until F-022 T6. |
| `FLUX_AGENT_RUNTIME_COMMERCIAL_TERMS` | API, worker | Required with `claude_code`: the date the operator agreed to Anthropic's Commercial Terms. Recorded, not verified. |
| `FLUX_AGENT_RUNTIME_IDLE_DAYS` | API, worker | Optional idle policy, 1–365 days; empty is off. |
| `FLUX_RUNTIME_MANAGER_SECRET`, `FLUX_RUNTIME_SECRET_1` | API, worker, manager; runtime | Generated by `./flux`. |
| `FLUX_RUNTIME_MAX_RUNS`, `FLUX_RUNTIME_MEMORY`, `FLUX_RUNTIME_CPUS` | runtime | How many agents run at once, and what they may use together; empty works them out from the server (#860). |
| `FLUX_AGENT_RUNTIME_RECONCILE_MS` | worker | Reconciliation interval (default 10000); the test overlay uses 1000. |

`./scripts/check_agent_runtime.sh` runs the whole runtime through `./flux` on an isolated copy with its own
project and ports (`FLUX_RUNTIME_TEST_PORT`, default 19571). Run it alone, like the other Docker checks.
`./scripts/check_runtime_cli_contract.sh` is the opt-in check against the pinned real CLIs; it needs
internet access and is not part of CI.
`./scripts/check_mcp_clients.sh` (#152 AC-4) is the opt-in check that the real pinned Codex (`rust-v0.160.1`,
checksummed in the `mcp-clients` image) and Claude Code (the `pins.ts` version, fetched at run time from the signed
release manifest) register Flux's MCP server with their own `mcp add`, complete Flux's OAuth as the person in Chromium,
and list and call the shared domain tools from five personal connections of two owners until an owner revokes one.
It also exercises a busy peer's addressed inbox/deferral, two bounded versioned reviews with persisted result evidence,
retry deduplication and fresh-process checkpoint recovery. The model endpoint scripts tool selection; sequential
native processes do not prove active-client interruption, idle scheduling or integrated Start/Resume. It uses no
vendor account: the clients' model traffic goes to a scripted local endpoint. It needs internet access and is not
part of CI or `check_application.sh`.
