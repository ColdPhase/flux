# Backup and restore

```sh
./flux backup --keep 14                      # stop API and worker, write backups/flux-backup-….tar, restart
(cd backups && sha256sum -c flux-backup-….tar.sha256)   # check an archive
./flux restore backups/flux-backup-….tar     # replace this instance's data with the archive
curl -fsS http://127.0.0.1:8081/api/v1/health
```

A backup is one archive with the database dump, the files volume, a copy of `docker/.env` and a
manifest with checksums. Keep it, its `.sha256` and your secret files together and off the machine.
Both commands run PostgreSQL's own `pg_dump`/`pg_restore` inside the pinned database container and
read or write the files volume through a one-shot helper container with no network. Nothing runs on
the host except `sh`, `tar` and a SHA-256 tool. The rest of this page is the reference.

## Backup schedule

- **Back up before every upgrade.** `./flux upgrade` does this itself and keeps the archive.
- **Daily for an instance people use**, at a quiet time: a backup stops the API and worker for
  as long as the dump and the files archive take (seconds for a small instance), and restarts
  them. For example, a cron entry on the host:

  ```cron
  30 3 * * * cd /srv/flux && ./flux backup --keep 14 >> /var/log/flux-backup.log 2>&1
  ```

- **Copy archives off the machine.** A backup on the same disk does not survive the disk. Copy
  each `backups/*.tar` together with its `.sha256` to other storage (another host, encrypted
  object storage) and check it there with `sha256sum -c`.
- **Treat archives as secrets.** An archive holds every message, note and document, password
  hashes, session and push subscription rows, and a copy of `docker/.env` with the database password,
  the signing secret and the VAPID private key. It is written with mode `600`; keep it
  encrypted at rest when it leaves the machine.
- **After restoring an older backup**, access revoked since the backup is active again,
  including agent connections: use `--revoke-agent-connections`
  ([details](backup-restore.md#agent-connections-and-oauth-tokens)).
- **Test a restore now and then** into a second checkout (see [a fresh machine](backup-restore.md#restore-on-a-fresh-machine-or-checkout)).
  `./scripts/check_backup.sh` does exactly that on disposable copies.

## Backup

```sh
./flux backup                       # backups/flux-backup-<project>-<UTC time>.tar
./flux backup --output /mnt/backup --keep 14
```

1. **One point in time.** The API and worker are the only writers. The backup stops both and
   confirms that neither is still running; if `stop` fails or one keeps running it writes no
   archive and restarts only what it did stop. It then
   starts the database if needed, dumps it (`pg_dump --format=custom`) and archives the files
   volume (`tar -czf` of `/data/files`) while nothing can write, then restarts them. If they
   were not running, they stay stopped, and a database that was stopped is stopped again. If
   the backup fails, a trap restarts what it stopped, and no archive is written.
   One backup of a project runs at a time (lock directory `.flux-backup-lock-<project>`).
2. **Archive.** `flux-backup-<project>-<UTC second>-<8 random hex>.tar`, so two backups in the
   same second never share a name; an existing file is never replaced (`ln`, not `mv`). One uncompressed `tar` with four parts (the dump and files archive are already
   compressed), written with mode `600`, plus `<archive>.sha256` for checking copies:

   | Part | Contents |
   | --- | --- |
   | `manifest.json` | Format, time, project, schema and app version, checksums (below). |
   | `database.dump` | `pg_dump` custom format of the whole database, including the pg-boss queue schema. It holds the definition of `auth_idp_standing` but none of its rows: the identity provider's offline refresh tokens never leave the instance ([single sign-on](single-sign-on.md#standing-check)). |
   | `files.tar.gz` | The files volume (uploaded files and the OCR packs downloaded for the company's languages, C-84; the API's own health probe files are transient). A pack missing after a restore is downloaded again. |
   | `flux.env` | A copy of `docker/.env`: the database password, signing secret and VAPID keys that sessions and push subscriptions depend on. |

   **Not in the archive: the AI key file** (`FLUX_BACKGROUND_KEY_HOST_FILE`), the 32 random bytes that seal people's AI keys. It stays out of the database backup on purpose, so a leaked archive does not open the keys it holds. `./flux backup` ends with one line naming the file and where it lives. Copy it to the same safe place as the archive; on a new machine, put it at the path the restored `docker/.env` names. Without it people connect their AI keys again.

3. **Manifest** (`formatVersion` 1). One key per line, so the launcher reads it without a JSON
   tool:

   ```json
   {
     "format": "flux-backup",
     "formatVersion": 1,
     "createdAt": "2026-09-28T09:15:02Z",
     "project": "flux-3f2a9c1d",
     "schemaVersion": 1,
     "appliedMigrations": [1],
     "appVersion": "0.1.0",
     "appCommit": "f1fa114…",
     "checkoutDirty": false,
     "image": "sha256:…",
     "postgresImage": "flux-database@sha256:3c1e…",
     "postgresVersion": "18.6",
     "consistency": "api and worker stopped during dump and files archive",
     "parts": [
       {"name": "database.dump", "bytes": 81234, "sha256": "…"},
       {"name": "files.tar.gz", "bytes": 512, "sha256": "…"},
       {"name": "flux.env", "bytes": 1893, "sha256": "…"}
     ]
   }
   ```

   `schemaVersion` and `appliedMigrations` (the exact ledger) are read from the
   database (`flux_schema_version`), not from the code. `schemaVersion` is the highest entry.
   `appVersion` comes from `app/apps/server/package.json`. `appCommit` is the `com.flux.commit`
   label of the running image (set from `git rev-parse HEAD` when `./flux` builds it), or the
   checkout's commit, or `unknown` for a checkout without git. `image` is the image id of
   `flux-foundation:<project>`.

## Restore

```sh
./flux restore backups/flux-backup-flux-3f2a9c1d-20261031T091502Z-8c1e04ab.tar
./flux restore <archive> --revoke-agent-connections   # also end every agent connection and OAuth token
```

In this order, stopping at the first problem:

1. **Check the archive.** It must contain the four parts; each must match the size and SHA-256
   in the manifest. A damaged or edited archive is refused before anything changes.
2. **Check the version.** The app version and (when both are known) commit must match this
   checkout unless `--migrate` is given. A backup with a *newer* highest schema is always refused,
   and so is a backup that **Flux v0.1 wrote** (schema 2 or lower), with or without `--migrate`: v0.1 had no users, so v0.2
   converts nothing ([upgrade](upgrade.md#from-v01-install-v02-fresh)). Restore such a backup with a v0.1 checkout.
3. **Check the exact migration ledger**, after building the image and before anything is
   replaced. The ledger is read from the dump itself (`pg_restore --data-only --table
   flux_schema_version`) and must equal the manifest's `appliedMigrations` and end at its
   `schemaVersion`. It is then compared with the image's migration files by
   `tooling/dist/operations.js migration-gate`, which uses the `@flux/db` ledger parser the migrator
   uses:
   - equal sets restore plainly;
   - a backup that lacks some of the image's migrations (an older version, including a gap below
     the highest version) needs `--migrate`, and the migrator applies exactly those;
   - a backup that records a version the image has no file for (another branch, or a newer build
     with the same highest number) is **always refused**: the migrator could never make it exact.
   Comparing only `max(version)` would let such a backup replace the data and fail afterwards.
4. **Ownership and confirmation.** The ownership check of `./flux up` applies. If the project
   already has containers or volumes, the restore asks `Replace ALL data (database and files)
   … ?` (`-y` answers yes). Answering no changes nothing.
5. **Settings.** Without a `docker/.env`, the restore writes one from the archive's `flux.env` with
   this checkout's `FLUX_PROJECT`; `FLUX_PORT`, `FLUX_PUBLIC_ORIGIN`, `FLUX_DEV_PORT` and
   `FLUX_MAILPIT_PORT` from the shell replace the archived values (for a new address or
   port). With the same `FLUX_AUTH_SECRET` and VAPID keys, signed-in sessions and push
   subscriptions keep working. An existing `docker/.env` is kept, and the restore warns when its
   signing secret or VAPID key differ (everyone signs in again; devices turn push on again).
   `FLUX_KEY_PIN_SECRET` is different: every encrypted space's unlock passwords and key versions are
   pinned with it, so it belongs to the data. When the archive has one that differs, the restore writes
   it into the existing `docker/.env` (with a note) before `api` and `worker` start. Keep the env file
   with the backups: losing the secret makes every encrypted space refuse to unlock.
6. **Replace the data.** It builds this checkout, removes this project's containers and
   volumes (`down -v`, never another project's), starts an empty database, converts the dump with
   `pg_restore --no-owner --no-privileges -f -` and replays it with `psql --single-transaction
   -v ON_ERROR_STOP=1`, with `public` on pg_dump's otherwise empty `search_path`, unpacks the files, runs
   `files-init` (owner `1000:1000` for the non-root API) and the migration, which applies
   forward migrations after `--migrate` and otherwise only validates the schema.
7. **Check.** It starts API and worker, waits for their health checks (which verify the exact
   ledger), and compares the API's `schemaVersion` and the database's ledger with the
   image's migration files. It prints both.

The ownership check and settings steps run before the build; the confirmation prompt comes after
the ledger check, so a refused archive never asks.

**Encrypted spaces** stay encrypted in the archive and come back **locked**. Each opens with an owner's
or admin's unlock password as it was when the backup was taken, or the recovery code valid then; a
password set later does not open it. `./flux restore` empties the unlock rows, so no space is open
after a restore. See [Encrypted spaces](encrypted-spaces.md#backups-restores-and-exports).

Restore keeps everything in the dump, including private notes, direct messages, sessions,
revoked sessions (they stay revoked), push subscriptions and notification rows. Access is
decided by the same policy rows, so permissions are exactly as they were.

### Notifications and email

Notification rows, preferences, mutes, the extra delivery address and its verification state,
the generator's cursor and the email outbox are in the dump. The worker
is stopped during the backup, so the cursor and the outbox match the events in it. After a
restore the worker continues from that cursor: events after it are notified once, and outbox
rows that were still `queued` at backup time are sent. If the original instance kept running
after the backup, an email it sent from such a queued row can be sent once more by the
restored instance; the notification id in `Message-ID` lets mail clients spot it.

### Agent connections and OAuth tokens

Personal agent connections and their OAuth clients, hashed refresh tokens, access token
rows and JWT signing keys are ordinary database rows, so a backup keeps them as stored and a
restore brings them back **as they were when the backup was taken**:

- a connection revoked *before* the backup stays revoked, and its bearer tokens stay denied;
- a connection or token revoked *after* the backup is **active again** after the restore, and
  so is anything else the owners changed since (memberships, roles, sessions).

When a restore brings back active connections, it prints `NOTE: N agent connection(s) are
active as of the backup`. After restoring an older backup, or whenever a token may have leaked,
run the restore with `--revoke-agent-connections`: after the migration and before API and
worker start, it revokes every agent connection and every OAuth access and refresh token
(`app/tooling/operations.ts`, SQL in `app/packages/db/src/repositories/operations.ts`). People then
connect their agents again from `/connect-agent`. Changing `FLUX_AUTH_SECRET` in `docker/.env` signs
everyone out of the browser as well, which is heavier; revoking the connections is the targeted
step for agents. Revoke sessions that ended after the backup through
`/api/v1/sessions` or ask people to sign out other sessions.

### The AI key file

The file that seals people's API keys (`FLUX_BACKGROUND_KEY_HOST_FILE`, O-007) is **not in the archive, on purpose**: a copy
of the archive alone never opens anyone's key. `./flux up` keeps it at `~/.local/state/flux/<project>/background.key`
(`$XDG_STATE_HOME` when set; #1438) and the archive's `flux.env` names that path. Back the file up yourself, apart from the
archives. A restore on the same machine finds it there; on another machine, copy it to the same path (mode `0400`, in a
`0700` directory) before `./flux restore`. Without it, the restore stops before replacing any data and says so; to start with
a new key instead, empty `FLUX_BACKGROUND_KEY_HOST_FILE` and `FLUX_PERSONAL_RUNS` in `docker/.env`, and `./flux up` makes
one: people then connect their API keys again.

### Agent runtime logins

When the agent runtime is on ([operator guide](agent-runtime.md), F-022 T3), its volume holds people's
Claude Code and Codex logins, written by the CLIs themselves. **`./flux backup`
never includes that volume or the tools volume, on purpose:** the archive would then carry every
owner's vendor login, and a login copied to another machine stops working anyway, because the vendors
rotate refresh tokens and two copies invalidate each other. The archive's `flux.env` does hold the
runtime's secrets; they only let Flux's own services talk to each other.

A restore replaces the database and the files volume but leaves the runtime's volume as it is. When the
worker starts, it compares the restored bindings with what the runtime holds: a binding whose directory is
gone shows the owner *Sign in again*, and a directory that has no binding in the restored database is
signed out (best effort) and deleted.
A disk-level or host snapshot is different: it does capture that volume and its logins.

### HTTPS certificates and calls

With the [built-in HTTPS](reverse-proxy.md#built-in-https), the `proxy-data` volume holds Caddy's
certificates, its ACME account key and its own CA. **`./flux backup` does not include it**: a restore on
the same server keeps the volume, and on a new server Caddy gets new certificates by itself once the
DNS name points there (a home-lab name gets a new internal CA, whose root the devices then trust again).
[Calls](calls.md) keep no data; the archive's `flux.env` holds their key and secret, and the next
`./flux up` looks up the media address of the new server.

### Encrypted spaces that say their keys were changed

An encrypted space refuses to unlock with "…'s encryption keys were changed outside Flux. It stays locked." when
any of its key rows fails verification (F-030, [tampering](../product/encrypted-workspaces.md#authenticating-holders-and-wraps)).
Nothing is repaired automatically, and the flag clears itself at the first unlock that verifies. To repair one space
without restoring the whole instance, restore from the last good backup **only** that workspace's rows of
`workspace_keys` (with its `removal_head`), `workspace_holders`, `workspace_dek_wraps`, `workspace_key_versions`,
`workspace_removed_holders` and `workspace_removals`, in one transaction, with the same `FLUX_KEY_PIN_SECRET` the
backup was made with. That is enough when no key rotation finished and no owner or admin was removed after the
backup; otherwise restore the whole instance. Remove a person through the app (People) before deleting their account
with SQL, so the removal is recorded at once and not only at the next key change.

### Restore on a fresh machine or checkout

```sh
git clone https://github.com/ColdPhase/flux.git flux && cd flux
git checkout <appCommit from the manifest>   # or use --migrate with a newer checkout
./flux restore /path/to/flux-backup-….tar
```

The new checkout gets its own project name; the data and secrets come from the archive.

## What restore does with outside credentials

GitHub provider credentials, bindings and pending authorization flows are
always revoked after exact migrations and before API/worker restart, independently
of `--revoke-agent-connections`. The original source/link history is retained as
unavailable; reconnect your own account and explicitly select repository bindings.
This prevents a provider authorization revoked after the backup from silently
becoming active again. It does not broaden the portable project export contract.

## Tested with

`./scripts/check_backup.sh` backs up a seeded instance, refuses damaged, mismatched and newer
archives, restores into the same and into a fresh checkout, and verifies the data, sessions, agent
connections, files and access rules through the API; it also covers [upgrade](upgrade.md). It uses
its own Compose projects and ports (`FLUX_BACKUP_TEST_PORT`, default 19571, and the next eight).

Not covered yet: very large databases (the dump is streamed through `docker compose --env-file docker/.env exec`,
which is fine for gigabytes but untested there), point-in-time recovery (WAL archiving), and
backups while writers keep running, and email outbox rows (`check_backup.sh` runs without SMTP;
the outbox is covered by the dump like every other table).
