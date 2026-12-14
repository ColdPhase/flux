# Flux v0.2.4

Flux v0.2.4 is [v0.2.3](release-notes-v0.2.3.md) with one fix: an installation that holds a task whose creation was undone now
upgrades. v0.2.3's upgrade from v0.2.1 or v0.2.2 stopped there at migration 0122 (the 10th of 16 from v0.2.2) when the task's "Done when"
list was also in its creation baseline, as for a task an agent made in a plain space ([#1839](https://github.com/ColdPhase/flux/issues/1839)):

```text
Migration 0122_task_checklist_priority_labels.sql failed and was rolled back; the migrations before it stay applied.
cannot ALTER TABLE "project_work_items" because it has pending trigger events
UPGRADE FAILED: the migration failed
```

Everything people see is v0.2.3's: its notes describe the features, the upgrade steps and the known issues.

Documentation: <https://coldphase.github.io/flux/>. Flux is open source under the AGPL-3.0.

## Upgrading

- **From v0.2.1 or v0.2.2:** `./flux upgrade` ([upgrade](https://coldphase.github.io/flux/operate/upgrade/)), as v0.2.3's notes
  describe: it checks the download and its signature, takes a backup, stops API and worker, migrates and starts them again.
- **From v0.2.3:** `./flux upgrade`. There is no new migration; the images change.
- **If v0.2.3's upgrade stopped at 0122:** API and worker are stopped, and the migrations before 0122 are applied. Go back first
  with the commands the failed upgrade printed under "To go back", in order: `cd` into the Flux folder, put back the release files
  you ran before (`tar -xzf …`, or `git checkout …` in a source checkout), and restore the backup it took
  (`./flux restore '/srv/flux/backups/flux-backup-…tar'`). Nothing was written after that backup. Then run `./flux upgrade` again,
  which now takes v0.2.4. This path (v0.2.2 with its data, then v0.2.4) is the tested one.

## What changed

- **The migrator checks deferred keys at the end of each statement of a migration** (`SET CONSTRAINTS ALL IMMEDIATE` in each
  migration's own transaction). 0122 writes a task twice (its "Done when" becomes checklist items, then its creation baseline does), and
  a task whose creation was undone has a deferred key. Under deferred checks PostgreSQL refused the change of the tasks table that followed.
  The released migration files are unchanged; a database that already applied 0122 is not touched again.
- **The upgrade tests now hold such a task.** The test that migrates the database of each release (v0.2.0, v0.2.1) gives one
  task an undone creation with a "Done when" list; the released migrator fails it with the message above.

## Known issues

v0.2.3's [known issues](release-notes-v0.2.3.md#known-issues) apply unchanged.
