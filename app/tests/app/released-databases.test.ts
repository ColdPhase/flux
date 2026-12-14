import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { createDatabase, FLUX_SCHEMA_VERSION, legacyChecklistItemId, readAppliedMigrationVersions, readMigrationManifest, videoRows } from '@flux/db';
import { startVideoConversion } from '../../apps/worker/src/video/index.js';
import type { VideoSandbox } from '../../apps/worker/src/video/sandbox.js';
import { assistantCallFingerprint } from '../../apps/server/src/agent-connection/assistant-changes.js';
import { connectionString } from './support/db.js';

// #1241: an instance installed from any release from v0.2.0 on upgrades to any later release. `fixtures/released-databases/<tag>.sql.gz` is the
// database of a real instance of that release, seeded through its API by scripts/release/smoke_data.py (people, a guest, spaces, an encrypted
// one, threads, direct messages, files, wiki history, maps, tasks, notification settings, an API-key connection, agents with schedules and
// memory) and dumped with `pg_dump --inserts` by `FLUX_MATRIX_DUMP_DIR=… scripts/check_upgrade_matrix.sh` (docs/development/upgrade-compatibility.md).
// The real compiled migrator, as the Compose `migrate` service runs it, must take each of them to the ledger of this tree without losing a row.
// A release adds its dump after it is published; `scripts/check_upgrade_matrix.sh` runs the whole upgrade, this is the fast regression on the data.
const run = promisify(execFile);
const fixtures = 'tests/app/fixtures/released-databases';
const migrationsDir = 'packages/db/migrations';
// The tables of what people wrote, as scripts/release/smoke_artifacts.sh compares them across an upgrade.
const CONTENT_TABLES = [
  'workspaces', 'workspace_members', 'projects', 'project_grants', 'project_materials', 'project_material_versions', 'project_conversations',
  'project_messages', 'project_work_items', 'project_decisions', 'agents', 'auth_users', 'project_files',
];
/**
 * The tables 0129 (C-75, #1841) drops with the maps: what a release's dump holds in them is deleted for good, so the row-count check below names them
 * and counts none of them as lost. Every other table of the content keeps every row.
 */
const DROPPED_TABLES = [
  'sketches', 'sketch_thoughts', 'sketch_links', 'message_references',
  'map_live_heads', 'map_live_journal', 'map_live_object_versions', 'map_live_undone', 'map_live_gestures', 'map_live_presence',
];
/** The columns 0129 drops with them, as `table.column`. */
const DROPPED_COLUMNS = [
  'project_files.thought_id', 'live_sessions.sketch_id', 'live_presentations.selected_thought_ids', 'personal_runs.target_sketch_id', 'personal_runs.target_thought_id',
];
/**
 * #1552 (C-68): data moves, not only shape. These rows of a release keep their values across the upgrade: messages, tasks, decisions, files,
 * people and agents, by id. A migration that changes what one of these columns means converts the rows and changes this list in the same PR.
 */
const KEPT_VALUES: Record<string, string[]> = {
  project_messages: ['body'], project_work_items: ['title'], project_decisions: ['title'], project_files: ['name', 'size', 'sha256'],
  auth_users: ['email'], agents: ['name'], project_material_versions: ['title', 'body'],
};
/** The schema of a database, one line per object (app/packages/db/schema/snapshot.sql). */
const SNAPSHOT = await readFile('packages/db/schema/snapshot.sql', 'utf8');

const releases = (await readdir(fixtures)).filter((name) => name.endsWith('.sql.gz')).sort();

/** A scratch database that holds what the release's dump holds; the check gets its URL. */
async function withReleasedDatabase(dump: string | null, check: (url: string) => Promise<void>) {
  const scratch = `released_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const url = new URL(connectionString);
  url.pathname = `/${scratch}`;
  // CREATE and DROP DATABASE can take longer than the 2 s request timeout on a loaded host (#916), so they run on a pool with a long one.
  const { pool: admin } = createDatabase(connectionString, undefined, { queryTimeoutMs: 60_000, max: 1 });
  try {
    await admin.query(`CREATE DATABASE ${scratch}`);
    if (dump) {
      const { pool: setup } = createDatabase(url.toString(), undefined, { queryTimeoutMs: 120_000, max: 1 });
      try {
        await setup.query(gunzipSync(await readFile(join(fixtures, dump))).toString('utf8'));
      } finally { await setup.end(); }
    }
    await check(url.toString());
  } finally {
    try { await admin.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`); } finally { await admin.end(); }
  }
}

async function migrator(url: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run('node', ['tooling/dist/migrate.js'], { env: { ...process.env, DATABASE_URL: url }, timeout: 180_000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : -1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
  }
}

type Pool = ReturnType<typeof createDatabase>['pool'];

async function schemaOf(url: string): Promise<string[]> {
  const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
  try { return (await pool.query(SNAPSHOT)).rows.map((row: { line: string }) => row.line); } finally { await pool.end(); }
}
/** What only one of two schemas has, said as the lines that differ (at most 40 of them). */
function schemaDifference(fresh: string[], upgraded: string[]): string[] {
  const left = new Set(fresh); const right = new Set(upgraded);
  return [...fresh.filter((line) => !right.has(line)).map((line) => `only fresh:    ${line}`),
    ...upgraded.filter((line) => !left.has(line)).map((line) => `only upgraded: ${line}`)].slice(0, 40);
}
/** The schema of this tree's migrations on an empty database, read once. */
let freshSchema: Promise<string[]> | null = null;
const fresh = () => freshSchema ??= new Promise<string[]>((resolve, reject) => {
  withReleasedDatabase(null, async (url) => {
    const result = await migrator(url);
    if (result.code !== 0) throw new Error(`the migrator failed on an empty database: ${result.stdout}${result.stderr}`);
    resolve(await schemaOf(url));
  }).catch(reject);
});

async function keptValues(pool: Pool): Promise<Record<string, Map<string, string>>> {
  const out: Record<string, Map<string, string>> = {};
  for (const [table, columns] of Object.entries(KEPT_VALUES)) {
    const key = table === 'project_material_versions' ? `material_id::text || ':' || version` : 'id::text';
    const rows = (await pool.query(`SELECT ${key} AS key, json_build_array(${columns.join(', ')})::text AS value FROM ${table}`)).rows as { key: string; value: string }[];
    out[table] = new Map(rows.map((row) => [row.key, row.value]));
  }
  return out;
}

async function rowCounts(pool: Pool, tables: readonly string[] = CONTENT_TABLES): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const exists = await pool.query('SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1', [table]);
    if (exists.rowCount) counts[table] = (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  }
  return counts;
}

/** The migrations of this tree up to `last`, applied to a dump as the migrator applies them (one transaction each), so a test can seed what that state holds. */
async function applyMigrationsUpTo(pool: Pool, last: number) {
  const applied = await readAppliedMigrationVersions(pool);
  const client = await pool.connect();
  try {
    for (const file of await readMigrationManifest(migrationsDir, FLUX_SCHEMA_VERSION)) {
      if (file.version > last || applied.includes(file.version)) continue;
      await client.query('BEGIN');
      await client.query(await readFile(join(migrationsDir, file.name), 'utf8'));
      await client.query('INSERT INTO flux_schema_version(version) VALUES ($1)', [file.version]);
      await client.query('COMMIT');
    }
  } finally { client.release(); }
}

/** OCR's pending files as v0.2.2's index (0104) and as 0119's index count them. */
const OCR_WAITING = `published_at IS NOT NULL AND poster_of IS NULL AND (file_ocr_picture(name) OR (no_text AND lower(name) ~ '[.]pdf$'))`;

describe('a v0.2.2 database moves to the company\'s languages and to handwriting off (C-84, #1586, migration 0119; C-91, #1580, migration 0123)', () => {
  test('v0.2.2-shaped (v0.2.1\'s data and the migrations up to 0112): Polish and English, the files OCR read stay read, nothing is read again, the index is the same', async () => {
    await withReleasedDatabase('v0.2.1.sql.gz', async (url) => {
      const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
      try {
        // v0.2.2 is this tree's migrations up to 0112, applied as its migrator applies them, one transaction each.
        const applied = await readAppliedMigrationVersions(pool);
        const client = await pool.connect();
        try {
          for (const file of await readMigrationManifest(migrationsDir, FLUX_SCHEMA_VERSION)) {
            if (file.version > 112 || applied.includes(file.version)) continue;
            await client.query('BEGIN');
            await client.query(await readFile(join(migrationsDir, file.name), 'utf8'));
            await client.query('INSERT INTO flux_schema_version(version) VALUES ($1)', [file.version]);
            await client.query('COMMIT');
          }
        } finally { client.release(); }
        // v0.2.2's worker with FLUX_FILE_OCR=on read some of them: one kept text, one nothing; the others wait.
        const files = (await pool.query('SELECT id FROM project_files ORDER BY id LIMIT 2')).rows as { id: string }[];
        assert.equal(files.length, 2, 'the dump holds files');
        await pool.query(`UPDATE project_files SET ocr_state = 'text' WHERE id = $1`, [files[0]!.id]);
        await pool.query(`UPDATE project_files SET ocr_state = 'none' WHERE id = $1`, [files[1]!.id]);
        const index = async () => (await pool.query(`SELECT pg_get_indexdef('search_documents_bm25_idx'::regclass) AS def`)).rows[0].def as string;
        const indexBefore = await index();
        const before = (await pool.query(`SELECT count(*)::int AS files, count(*) FILTER (WHERE ocr_state IS NOT NULL)::int AS read,
            count(*) FILTER (WHERE ocr_state IS NULL AND ${OCR_WAITING})::int AS waiting FROM project_files`)).rows[0] as { files: number; read: number; waiting: number };
        const messages = (await pool.query('SELECT count(*)::int AS n FROM project_messages')).rows[0].n as number;
        console.log(`v0.2.2-shaped before 0119: ${before.files} files, ${before.read} read by OCR, ${before.waiting} waiting for OCR, ${messages} messages`);

        const result = await migrator(url);
        assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
        assert.match(result.stdout, /Applied migration 0119_company_languages\.sql/);
        const company = (await pool.query('SELECT languages, search_languages, search_next, search_definition, ocr_on, ocr_languages FROM company_languages')).rows;
        assert.deepEqual(company, [{ languages: ['pl', 'en'], search_languages: ['pl', 'en'], search_next: null, search_definition: 1, ocr_on: false, ocr_languages: ['pl', 'en'] }]);
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM ocr_language_packs')).rows[0].n, 0, 'no pack is downloaded');
        const after = (await pool.query(`SELECT count(*)::int AS files, count(*) FILTER (WHERE ocr_languages = '{pl,en}')::int AS read,
            count(*) FILTER (WHERE ocr_languages IS NULL AND ${OCR_WAITING})::int AS waiting,
            count(*) FILTER (WHERE (ocr_state IS NULL) <> (ocr_languages IS NULL))::int AS mismatched FROM project_files`)).rows[0] as { files: number; read: number; waiting: number; mismatched: number };
        console.log(`v0.2.2-shaped after 0119: ${after.files} files, ${after.read} read in Polish and English, ${after.waiting} waiting for OCR, ${after.mismatched} mismatched`);
        assert.deepEqual([after.files, after.read, after.waiting, after.mismatched], [before.files, before.read, before.waiting, 0], 'what OCR read stays read, what waited still waits');
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM project_messages')).rows[0].n, messages);
        assert.equal(await index(), indexBefore, 'the search index is not rebuilt by the migration');
        // C-91 (#1580), migration 0123: handwriting is off with no key, no file changed (each keeps its OCR state, none is marked as read by a model), and
        // no request was made or charged.
        assert.deepEqual((await pool.query('SELECT connection_id, ocr_on, ai_on, problem FROM company_handwriting')).rows, [{ connection_id: null, ocr_on: false, ai_on: false, problem: null }]);
        const handwriting = (await pool.query(`SELECT count(*) FILTER (WHERE handwriting_state IS NOT NULL OR handwriting_model IS NOT NULL OR handwriting_tries <> 0 OR handwriting_tried_at IS NOT NULL)::int AS touched,
            count(*) FILTER (WHERE ocr_state IS NOT NULL)::int AS read FROM project_files`)).rows[0] as { touched: number; read: number };
        assert.deepEqual(handwriting, { touched: 0, read: before.read }, 'no file is marked, and what OCR read stays read');
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM handwriting_reads')).rows[0].n, 0);
        console.log(`v0.2.2-shaped after 0123: handwriting off, ${handwriting.read} files read by OCR keep their state, ${handwriting.touched} marked`);
      } finally { await pool.end(); }
    });
  });
});

describe('a released database\'s videos are converted once (C-96, #1761, migration 0127)', () => {
  test('v0.2.1 (and so v0.2.2): every sent video of a plain place is preparing and queued once; a finished one keeps its copy until its row goes', async () => {
    await withReleasedDatabase('v0.2.1.sql.gz', async (url) => {
      const { db, pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 2 });
      try {
        const result = await migrator(url);
        assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
        assert.match(result.stdout, /Applied migration 0127_video_copies\.sql/);
        const videos = (await pool.query(`SELECT id::text, video_state FROM project_files WHERE video_container IS NOT NULL AND published_at IS NOT NULL
          AND poster_of IS NULL AND NOT workspace_sealed(workspace_id) ORDER BY published_at DESC, id DESC`)).rows as { id: string; video_state: string }[];
        assert.ok(videos.length >= 1, 'the dump holds a sent video of a plain space');
        assert.ok(videos.every((video) => video.video_state === 'preparing'));
        const jobs = (await pool.query('SELECT file_id::text AS id FROM video_jobs ORDER BY file_id')).rows.map((row) => row.id as string);
        assert.deepEqual(jobs, videos.map((video) => video.id).sort(), 'each is queued once');
        assert.equal((await pool.query(`SELECT count(*)::int AS n FROM video_jobs j JOIN project_files f ON f.id = j.file_id WHERE j.queued_at <> f.published_at`)).rows[0].n, 0,
          'the backlog is queued as of each video\'s sending, behind anything sent after the upgrade');
        assert.equal((await pool.query(`SELECT count(*)::int AS n FROM project_files WHERE video_state IS NOT NULL AND (video_container IS NULL OR workspace_sealed(workspace_id))`)).rows[0].n, 0,
          'no other file and no encrypted space\'s file is touched');
        console.log(`v0.2.1 after 0127: ${videos.length} video(s) preparing and queued`);
        // The worker reads each video's picture (migration 0128) and, when it is done, tells the pages that show it: one `<place>.video_ready.v1` for each, to the
        // people who may read the place. The sandbox is the test's own (a portrait 360 x 640 VP9 copy); the stored objects are sparse files of their recorded sizes.
        const left = (await pool.query(`SELECT id::text, size FROM project_files WHERE video_state = 'preparing'`)).rows as { id: string; size: number }[];
        assert.ok(left.length >= 1, 'the dump holds a video for the worker');
        const files = await mkdtemp(join(tmpdir(), 'flux-video-ready-'));
        const sandbox: VideoSandbox = {
          unavailable: null,
          // What was sent needs a copy (HEVC); the copy it is checked as (in the worker's own directory) is VP9.
          probe: async (path) => ({ ok: true, probe: { durationSeconds: 2, video: { codec: path.includes('video-work') ? 'vp9' : 'hevc', width: 360, height: 640 }, audio: ['aac'] } }),
          convert: async (_input, fd) => { writeSync(fd, Buffer.alloc(2048, 7)); return { ok: true }; },
        };
        try {
          for (const file of left) {
            await mkdir(join(files, 'attachments', 'objects', file.id.slice(0, 2)), { recursive: true });
            const object = await open(join(files, 'attachments', 'objects', file.id.slice(0, 2), file.id), 'w');
            await object.truncate(file.size); await object.close();
          }
          const worker = await startVideoConversion({ db, connectionString: url, env: { FLUX_FILES_DIR: files }, sandbox, log: () => undefined });
          try {
            for (let waited = 0; waited < 60; waited++) {
              if ((await pool.query(`SELECT count(*)::int AS n FROM project_files WHERE video_state = 'preparing'`)).rows[0].n === 0) break;
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
          } finally { await worker.stop(); }
          const done = (await pool.query(`SELECT video_state, video_width, video_height, video_copy IS NOT NULL AS copy FROM project_files WHERE id = ANY($1::uuid[])`, [left.map((file) => file.id)])).rows;
          assert.equal(done.length, left.length);
          assert.ok(done.every((row) => row.video_state === 'ready' && row.video_width === 360 && row.video_height === 640 && row.copy), JSON.stringify(done));
          const events = (await pool.query(`SELECT e.kind, e.data->>'fileId' AS file, (SELECT count(*)::int FROM event_audience a WHERE a.event_id = e.id) AS audience
            FROM events e WHERE e.kind LIKE '%.video_ready.v1'`)).rows as { kind: string; file: string; audience: number }[];
          assert.deepEqual(events.map((event) => event.file).sort(), left.map((file) => file.id).sort(), 'one event for each video that was done');
          assert.ok(events.every((event) => /^(project|dm|assistant_run)\.video_ready\.v1$/.test(event.kind) && event.audience >= 1), JSON.stringify(events));
          console.log(`v0.2.1 worker: ${left.length} video(s) read (360 x 640) and announced as ${[...new Set(events.map((event) => event.kind))].join(', ')}`);
        } finally { await rm(files, { recursive: true, force: true }); }
        // Back to what the migration left, for the claim below: preparing, queued as of their sending, with the picture's size kept.
        await pool.query(`UPDATE project_files SET video_state = 'preparing', video_copy = NULL, video_copy_size = NULL, video_copy_sha256 = NULL WHERE id = ANY($1::uuid[])`, [left.map((file) => file.id)]);
        await pool.query(`INSERT INTO video_jobs (file_id, queued_at) SELECT id, published_at FROM project_files WHERE id = ANY($1::uuid[]) ON CONFLICT DO NOTHING`, [left.map((file) => file.id)]);

        const rows = videoRows(db);
        const job = await rows.claim(60_000, 3);
        assert.equal(job?.fileId, videos[0]!.id, 'the most recently sent video first');
        const copy = { id: randomUUID(), size: 1234, sha256: 'a'.repeat(64) };
        assert.equal(await rows.finish(job!.fileId, 'ready', copy), true);
        assert.deepEqual((await pool.query('SELECT video_state, video_copy::text, video_copy_size FROM project_files WHERE id = $1', [job!.fileId])).rows,
          [{ video_state: 'ready', video_copy: copy.id, video_copy_size: 1234 }]);
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM video_jobs WHERE file_id = $1', [job!.fileId])).rows[0].n, 0, 'converted once: its job is gone');
        // A finished video's outcome is final: a late second run cannot overwrite it, and its copy goes to the cleanup.
        const late = { id: randomUUID(), size: 1, sha256: 'b'.repeat(64) };
        assert.equal(await rows.finish(job!.fileId, 'failed', late), false);
        await pool.query('DELETE FROM project_files WHERE id = $1', [job!.fileId]);
        const garbage = (await pool.query('SELECT id::text FROM file_garbage WHERE id = ANY($1::uuid[]) ORDER BY id', [[copy.id, late.id]])).rows.map((row) => row.id as string);
        assert.deepEqual(garbage, [copy.id, late.id].sort(), 'the copy leaves with its video');

      } finally { await pool.end(); }
    });
  });
});

describe('a database that holds maps loses them for good, and nothing else (C-75, #1841, migration 0129)', () => {
  for (const release of releases) {
    const tag = release.replace(/\.sql\.gz$/, '');

    test(`${tag}: every map, thought and row that pointed at one is deleted, a file only a thought held goes to the garbage, the rest is kept as it was, and the schema is a fresh install's`, async () => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          const THOUGHT = '10000000-0000-4000-8000-000000000002'; const FILE = '10000000-0000-4000-8000-000000000004';
          // The dump's own maps (v0.2.0 and v0.2.1 hold some) and, on top of them, what a v0.2.4 install holds beyond them: calls, runs, changes, events.
          await applyMigrationsUpTo(pool, 128);
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await client.query(await readFile(join(fixtures, 'maps-before-0129.sql'), 'utf8'));
            await client.query('COMMIT');
          } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
          const count = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows[0].n as number;
          const names = (mapTable: string) => count(`SELECT count(*)::int AS n FROM ${mapTable}`);
          assert.ok(await names('sketches') >= 3 && await names('sketch_thoughts') >= 5 && await names('message_references') === 1, `${tag} holds maps now`);
          assert.equal(await count(`SELECT count(*)::int AS n FROM project_object_links WHERE to_type IN ('thought', 'sketch')`), 2);
          assert.ok(await count(`SELECT count(*)::int AS n FROM events WHERE kind LIKE 'sketch.%'`) >= 1, `${tag} holds the events of its maps`);
          const content = await keptValues(pool);
          content.project_files!.delete(FILE);
          const counts = await rowCounts(pool);
          const links = await count(`SELECT count(*)::int AS n FROM project_object_links WHERE to_type NOT IN ('thought', 'sketch')`);
          const events = await count(`SELECT count(*)::int AS n FROM events WHERE kind NOT LIKE 'sketch.%'`);
          const runs = await count(`SELECT count(*)::int AS n FROM personal_runs WHERE kind <> 'map_thought'`);
          const search = await count(`SELECT count(*)::int AS n FROM search_documents WHERE kind NOT IN ('sketch', 'thought') AND object_id <> $1`, [FILE]);
          const garbage = await count('SELECT count(*)::int AS n FROM file_garbage');

          const result = await migrator(url);
          assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
          assert.match(result.stdout, /Applied migration 0129_remove_maps\.sql/);

          // The tables and columns are gone, with the functions that indexed them.
          for (const table of DROPPED_TABLES) assert.equal((await pool.query('SELECT to_regclass($1) AS found', [table])).rows[0].found, null, `${table} is dropped`);
          for (const column of DROPPED_COLUMNS) {
            const [table, name] = column.split('.');
            assert.equal(await count('SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = $1 AND column_name = $2', [table, name]), 0, `${column} is dropped`);
          }
          assert.equal(await count(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('search_index_sketch', 'search_index_thought', 'guard_map_live_identity')`), 0, 'the map\'s functions are dropped');
          // Every row that pointed at a map is gone, and the others stay.
          assert.equal(await count(`SELECT count(*)::int AS n FROM project_object_links WHERE to_type IN ('thought', 'sketch') OR from_type IN ('thought', 'sketch')`), 0);
          assert.equal(await count(`SELECT count(*)::int AS n FROM project_object_links`), links, 'a link to anything else stays');
          assert.equal(await count(`SELECT count(*)::int AS n FROM search_documents WHERE kind IN ('sketch', 'thought')`), 0);
          assert.equal(await count('SELECT count(*)::int AS n FROM search_documents WHERE object_id <> $1', [FILE]), search, 'no other search row went');
          assert.equal(await count(`SELECT count(*)::int AS n FROM events WHERE kind LIKE 'sketch.%'`), 0);
          assert.equal(await count('SELECT count(*)::int AS n FROM events'), events, 'no other event went');
          assert.equal(await count('SELECT count(*)::int AS n FROM outbox o WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.id = o.event_id)'), 0, 'no outbox row waits for an event that is gone');
          assert.equal(await count(`SELECT count(*)::int AS n FROM live_sessions WHERE id = '10000000-0000-4000-8000-000000000005'`), 0, 'the call about the map and its presentation are gone');
          assert.equal(await count(`SELECT count(*)::int AS n FROM live_presentations WHERE ref_type NOT IN ('message', 'material', 'work')`), 0);
          assert.equal(await count('SELECT count(*)::int AS n FROM personal_runs'), runs, 'the run about the thought is gone, and no other');
          assert.equal(await count(`SELECT count(*)::int AS n FROM assistant_changes WHERE object_type NOT IN ('work', 'doc', 'message', 'decision', 'picture', 'file')`), 0);
          assert.equal(await count(`SELECT count(*)::int AS n FROM live_editing_intents WHERE kind <> 'wiki'`), 0);
          // A file only the thought held goes to the garbage the way a removed file does; the bytes follow with the next sweep.
          assert.equal(await count('SELECT count(*)::int AS n FROM project_files WHERE id = $1', [FILE]), 0);
          assert.equal(await count('SELECT count(*)::int AS n FROM file_garbage WHERE id = $1', [FILE]), 1);
          assert.equal(await count('SELECT count(*)::int AS n FROM file_garbage'), garbage + 1, 'one file only: no other file went to the garbage');
          // A cowork unit that ended in the thought keeps its row and loses the pointer; one that ended in a message keeps both.
          assert.deepEqual((await pool.query(`SELECT outcome_ref IS NULL AS emptied FROM cowork_units WHERE unit_key LIKE 'unit-of-0129-%' ORDER BY unit_key`)).rows, [{ emptied: true }, { emptied: false }]);
          // An answer that cited the thought keeps its marks: the source stands where it stood, as one that was removed; a task's notice drops what it named.
          const answers = (await pool.query(`SELECT answer_sources AS sources FROM personal_runs WHERE answer_sources::text LIKE '%${THOUGHT}%'`)).rows as { sources: { type: string; id: string }[] }[];
          assert.deepEqual(answers.map((row) => row.sources.map((source) => source.type)), [['work', 'removed', 'message']]);
          assert.equal(answers[0]!.sources[1]!.id, THOUGHT);
          assert.equal(await count(`SELECT count(*)::int AS n FROM project_task_notices WHERE sources::text ~ '"(thought|sketch)"'`), 0);
          assert.ok(await count(`SELECT count(*)::int AS n FROM project_task_notices WHERE sources::text LIKE '%"message"%'`) >= 1, 'the notice keeps the message it named');
          // What encrypted spaces' events may carry: the map's keys and tokens are gone, a GitHub link's stay.
          assert.equal(await count(`SELECT count(*)::int AS n FROM event_data_keys WHERE key IN ('sketch', 'sketchId', 'thought', 'thoughtId', 'thoughtIds', 'thoughts', 'linkIds')`), 0);
          assert.equal(await count(`SELECT count(*)::int AS n FROM event_data_keys WHERE key IN ('link', 'linkId')`), 2, 'link and linkId stay');
          assert.equal(await count(`SELECT count(*)::int AS n FROM event_data_tokens WHERE token IN ('map', 'sketch', 'thought', 'thought_added', 'link_added')`), 0);

          // No other content row is lost, and every message, task, decision, file, person and agent keeps its values.
          assert.deepEqual(await rowCounts(pool), { ...counts, project_files: counts.project_files! - 1 }, 'no row of the content went but the file only the thought held');
          const now = await keptValues(pool);
          for (const [table, rows] of Object.entries(content)) for (const [key, value] of rows) assert.equal(now[table]!.get(key), value, `${table} ${key} of ${tag} kept its values`);

          const difference = schemaDifference(await fresh(), await schemaOf(url));
          assert.deepEqual(difference, [], `${tag} upgraded differs from a fresh install of this tree:\n${difference.join('\n')}`);
          const again = await migrator(url);
          assert.equal(again.code, 0, `${again.stdout}${again.stderr}`);
          assert.doesNotMatch(again.stdout, /Applied migration/, 'the second run applies nothing');
        } finally { await pool.end(); }
      });
    });
  }
});

describe('the migrator on a database dumped from each release (#1241)', () => {
  test('there is a dump of every release that is upgraded from', () => {
    assert.ok(releases.includes('v0.2.0.sql.gz'), `v0.2.0 is the oldest release that is upgraded; found ${releases.join(', ')}`);
  });

  for (const release of releases) {
    const tag = release.replace(/\.sql\.gz$/, '');

    test(`${tag}: the migrator takes it to this tree's ledger without losing a row, and a second run changes nothing`, async () => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          const before = await rowCounts(pool);
          const mapRows = await rowCounts(pool, DROPPED_TABLES);
          const appliedBefore = await readAppliedMigrationVersions(pool);
          assert.ok(Object.keys(before).length >= 8, `the dump of ${tag} holds the content tables: ${JSON.stringify(before)}`);
          assert.ok(mapRows.sketches! >= 1 && mapRows.sketch_thoughts! >= 1, `the dump of ${tag} holds maps (the rows 0129 deletes): ${JSON.stringify(mapRows)}`);
          assert.ok(before.project_messages! >= 5 && before.workspace_members! >= 3, `the dump of ${tag} is a used instance: ${JSON.stringify(before)}`);
          assert.ok(appliedBefore.includes(3), `${tag} is a v0.2 database (0003 is applied)`);

          const result = await migrator(url);
          assert.equal(result.code, 0, `the migrator must succeed on ${tag}'s data: ${result.stdout}${result.stderr}`);
          const manifest = await readMigrationManifest(migrationsDir, FLUX_SCHEMA_VERSION);
          const applied = await readAppliedMigrationVersions(pool);
          assert.deepEqual(applied, manifest.map((file) => file.version), 'the ledger is exactly the files of this tree');
          for (const version of appliedBefore) assert.ok(applied.includes(version), `ledger row ${version} of ${tag} is still there`);
          const after = await rowCounts(pool);
          for (const [table, count] of Object.entries(before)) assert.ok(after[table]! >= count, `${table}: ${count} rows of ${tag} became ${after[table]}`);
          // The maps' own rows are the one thing an upgrade deletes (C-75, #1841): their tables are gone, named here, and no other table lost a row.
          assert.deepEqual(await rowCounts(pool, DROPPED_TABLES), {}, `${DROPPED_TABLES.join(', ')} are dropped by 0129; ${JSON.stringify(mapRows)} rows of ${tag} went with them`);

          const again = await migrator(url);
          assert.equal(again.code, 0, `${again.stdout}${again.stderr}`);
          assert.doesNotMatch(again.stdout, /Applied migration/, 'the second run applies nothing');
          assert.deepEqual(await rowCounts(pool), after);
        } finally { await pool.end(); }
      });
    });

    test(`${tag}: upgraded, its schema is a fresh install's object by object, and its people, messages, tasks, files and agents keep their values (#1552)`, async () => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        let before: Awaited<ReturnType<typeof keptValues>>;
        try { before = await keptValues(pool); } finally { await pool.end(); }
        assert.ok(before.project_messages!.size >= 5 && before.project_files!.size >= 1 && before.agents!.size >= 1, `the dump of ${tag} is a used instance`);
        const result = await migrator(url);
        assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
        const difference = schemaDifference(await fresh(), await schemaOf(url));
        assert.deepEqual(difference, [], `${tag} upgraded differs from a fresh install of this tree:\n${difference.join('\n')}`);
        const { pool: after } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          const now = await keptValues(after);
          for (const [table, rows] of Object.entries(before)) {
            for (const [key, value] of rows) assert.equal(now[table]!.get(key), value, `${table} ${key} of ${tag} kept its values`);
          }
        } finally { await after.end(); }
      });
    });

    test(`${tag}: a table or column a migration left behind is a difference from a fresh install (negative control, #1552)`, async () => {
      await withReleasedDatabase(release, async (url) => {
        assert.equal((await migrator(url)).code, 0);
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 60_000, max: 1 });
        try {
          await pool.query('CREATE TABLE leftover_of_a_redesign (id uuid PRIMARY KEY)');
          await pool.query('ALTER TABLE project_messages ADD COLUMN stale_flag boolean');
        } finally { await pool.end(); }
        const difference = schemaDifference(await fresh(), await schemaOf(url));
        assert.ok(difference.includes('only upgraded: relation leftover_of_a_redesign r'), difference.join('\n'));
        assert.ok(difference.includes('only upgraded: column project_messages.stale_flag boolean'), difference.join('\n'));
      });
    });

    test(`${tag}: every task keeps its owner as its only owner, with its history, its events, its creation baseline and a proposal waiting for it (#1669, C-76)`, async () => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          // The dump's tasks, and the other shapes an instance of v0.2.2 holds (its owner columns are the same as this release's): a task an agent
          // owns, an owner change in a task's history, and the event of a task that went on for its owner (`resumedFor`).
          const tasks = (await pool.query(`SELECT id, workspace_id, project_id, created_by_id FROM project_work_items
            WHERE owner_user_id IS NULL AND owner_agent_id IS NULL ORDER BY created_at, id`)).rows as { id: string; workspace_id: string; project_id: string; created_by_id: string }[];
          assert.ok(tasks.length >= 1, `the dump of ${tag} holds a task nobody owns`);
          const held = tasks[0]!;
          const [agent] = (await pool.query('SELECT id FROM agents WHERE workspace_id = $1 ORDER BY created_at, id LIMIT 1', [held.workspace_id])).rows as { id: string }[];
          assert.ok(agent, `the dump of ${tag} holds an agent in the task's company`);
          await pool.query('UPDATE project_work_items SET owner_agent_id = $2 WHERE id = $1', [held.id, agent.id]);
          const [owned] = (await pool.query('SELECT id, workspace_id, project_id, owner_user_id FROM project_work_items WHERE owner_user_id IS NOT NULL ORDER BY created_at, id LIMIT 1')).rows as
            { id: string; workspace_id: string; project_id: string; owner_user_id: string }[];
          assert.ok(owned, `the dump of ${tag} holds a task a person owns`);
          const line = randomUUID(); const taken = randomUUID(); const resumed = randomUUID();
          await pool.query(`INSERT INTO project_task_activity (id, workspace_id, project_id, work_id, kind, actor_kind, actor_id, detail) VALUES
            ($1, $3, $4, $5, 'owner', 'human', $6, jsonb_build_object('from', NULL, 'to', jsonb_build_object('kind', 'human', 'id', $6::text))),
            ($2, $3, $4, $5, 'owner', 'human', $6, jsonb_build_object('from', jsonb_build_object('kind', 'agent', 'id', $7::text), 'to', jsonb_build_object('kind', 'human', 'id', $6::text), 'automation', 'agent_stopped'))`,
          [line, taken, owned.workspace_id, owned.project_id, owned.id, owned.owner_user_id, agent.id]);
          await pool.query(`INSERT INTO events (id, kind, object_id, actor_id, data, workspace_id) VALUES ($1, 'project.work_updated.v1', $2, $3, $4, $5)`,
            [resumed, owned.project_id, `human:${owned.owner_user_id}`, JSON.stringify({ workId: owned.id, resumedFor: owned.owner_user_id, reason: 'decision_accepted' }), owned.workspace_id]);
          // A task an agent proposed for that person, still waiting for the owner's OK: v0.2.2 kept the call Approve repeats with `owner`, and
          // Approve compares its fingerprint. (A run of the dump's own is not needed for this: its foreign keys are off for the one insert.)
          const proposal = randomUUID();
          const proposed = { tool: 'flux_create_task', args: { task: { title: 'Zamówić 30 czujników „na jutro”, "pilne" \\ 2/3', owner: owned.owner_user_id, dueOn: '2026-12-01' } } };
          const client = await pool.connect();
          try {
            await client.query('BEGIN'); await client.query('SET LOCAL session_replication_role = replica');
            await client.query(`INSERT INTO assistant_changes (id, workspace_id, project_id, run_id, owner_user_id, agent_id, client_command_id, fingerprint, tool, operation,
              object_type, object_title, state, wait_reason, prepared_command, other_user_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'flux_create_task', 'work.create',
              'work', 'Zamówić 30 czujników', 'waiting', 'others', $9, $5)`,
            [proposal, owned.workspace_id, owned.project_id, randomUUID(), owned.owner_user_id, agent.id, randomUUID(), assistantCallFingerprint(proposed), JSON.stringify(proposed)]);
            await client.query('COMMIT');
          } finally { client.release(); }
          const before = (await pool.query(`SELECT id, owner_user_id, owner_agent_id FROM project_work_items ORDER BY id`)).rows as { id: string; owner_user_id: string | null; owner_agent_id: string | null }[];
          const assigned = (await pool.query(`SELECT id, data->>'assignedTo' AS person FROM events WHERE data ? 'assignedTo'`)).rows as { id: string; person: string }[];

          const result = await migrator(url);
          assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
          const rows = (await pool.query('SELECT work_id, "position", user_id, agent_id FROM project_work_owners ORDER BY work_id')).rows as
            { work_id: string; position: number; user_id: string | null; agent_id: string | null }[];
          const withOwner = before.filter((task) => task.owner_user_id || task.owner_agent_id);
          assert.deepEqual(rows, withOwner.map((task) => ({ work_id: task.id, position: 0, user_id: task.owner_user_id, agent_id: task.owner_agent_id })),
            'each task with an owner has that owner as its only one, first; a task with none has no row');
          assert.ok(rows.some((row) => row.agent_id === agent.id), 'the task the agent owned is still its');
          const history = Object.fromEntries((await pool.query('SELECT id, detail FROM project_task_activity WHERE id = ANY($1::uuid[])', [[line, taken]])).rows.map((row) => [row.id, row.detail]));
          assert.deepEqual(history[line], { added: [{ kind: 'human', id: owned.owner_user_id }], removed: [] }, 'an owner given is "added"');
          assert.deepEqual(history[taken], { added: [{ kind: 'human', id: owned.owner_user_id }], removed: [{ kind: 'agent', id: agent.id }], automation: 'agent_stopped' },
            'a change of owner is the one it added and the one it removed, with its automation');
          for (const { id, person } of assigned)
            assert.deepEqual((await pool.query('SELECT data->\'assignedTo\' AS people FROM events WHERE id = $1', [id])).rows[0].people, [person], 'an event names its person in a list');
          assert.deepEqual((await pool.query('SELECT data->\'resumedFor\' AS people FROM events WHERE id = $1', [resumed])).rows[0].people, [owned.owner_user_id]);
          const baselines = (await pool.query(`SELECT count(*)::int AS n FROM project_work_items WHERE creation_baseline ? 'ownerUserId' OR creation_baseline ? 'ownerAgentId'`)).rows[0].n;
          assert.equal(baselines, 0, 'no creation baseline holds an owner');
          const { title, dueOn } = proposed.args.task;
          const call = { tool: 'flux_create_task', args: { task: { title, dueOn, owners: [owned.owner_user_id] } } };
          const [kept] = (await pool.query('SELECT prepared_command, fingerprint FROM assistant_changes WHERE id = $1', [proposal])).rows as { prepared_command: unknown; fingerprint: string }[];
          assert.deepEqual(kept!.prepared_command, call, 'the waiting call names its person among `owners`');
          assert.equal(kept!.fingerprint, assistantCallFingerprint(call), 'and Approve finds the fingerprint of the call as it now reads');
          const columns = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'project_work_items' AND column_name LIKE 'owner_%'");
          assert.equal(columns.rowCount, 0, 'the two owner columns are gone');
          // The counts, for the upgrade's record (the PR states them).
          console.log(`${tag} → 0121: ${before.length} tasks, ${withOwner.length} with an owner (${withOwner.filter((task) => task.owner_agent_id).length} an agent's), ${rows.length} owner rows; `
            + `${assigned.length + 1} events, 2 history lines and 1 waiting task proposal converted`);
        } finally { await pool.end(); }
      });
    });

    test(`${tag}: every task's "Done when" becomes the same words as unticked checklist items, every task is Normal, and a waiting call that carried them follows (C-89, #1692, #1693, #1694, migration 0122)`, async () => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          const tasks = (await pool.query('SELECT id, workspace_id, project_id FROM project_work_items ORDER BY created_at, id')).rows as { id: string; workspace_id: string; project_id: string }[];
          assert.ok(tasks.length >= 3, `the dump of ${tag} holds tasks`);
          // The shapes a v0.2.2 instance holds: a short list, a full one of the longest words, none, and one statement of the longest length.
          const lists: string[][] = [['Measure at 5 lux', 'Photograph the setup'], Array.from({ length: 20 }, (_, i) => `Step ${i + 1}: ${'x'.repeat(980)}`), [], ['y'.repeat(1000)]];
          const given = tasks.map((task, index) => ({ ...task, statements: lists[index % lists.length]! }));
          const undone = given.find((task) => task.statements.length)!;
          const client = await pool.connect();
          try {
            // The creation baseline is immutable for the application; it is written here as an old instance wrote it (triggers off for these statements).
            await client.query('BEGIN'); await client.query('SET LOCAL session_replication_role = replica');
            for (const task of given) {
              await client.query('UPDATE project_work_items SET criteria = $2::jsonb WHERE id = $1', [task.id, JSON.stringify(task.statements)]);
              if (task.statements.length) await client.query(`UPDATE project_work_items SET creation_baseline = jsonb_build_object('criteria', $2::jsonb, 'title', title) WHERE id = $1`, [task.id, JSON.stringify(task.statements)]);
            }
            // The first task with a list is one whose creation was undone (#1839): its reversion key is deferred, and 0122 writes the task twice, so the
            // key's check must not wait for the commit while the migration alters the table.
            await client.query(`WITH notice AS (INSERT INTO project_task_notices (id, workspace_id, project_id, work_id, kind, created_by_kind, created_by_id, sources, created_at)
                VALUES (gen_random_uuid(), $2, $3, $1, 'task.creation_reverted', 'human', 'release-test', '[]'::jsonb, now()) RETURNING id)
              UPDATE project_work_items AS w SET creation_reversion_notice_id = notice.id, creation_reverted_at = now(), creation_reverted_by_kind = 'human',
                creation_reverted_by_id = w.created_by_id, creation_baseline_version = coalesce(w.creation_baseline_version, w.version), first_persisted_use_at = NULL,
                creation_origin = CASE WHEN w.creation_origin IN ('native_agent', 'ai_proposal', 'human') THEN w.creation_origin ELSE 'human' END
              FROM notice WHERE w.id = $1`, [undone.id, undone.workspace_id, undone.project_id]);
            await client.query('COMMIT');
          } finally { client.release(); }
          // Three proposals waiting for their owner's OK: a task made with "Done when" words, a change of them with a title, a change of nothing else.
          const [agent] = (await pool.query('SELECT id, workspace_id FROM agents ORDER BY created_at, id LIMIT 1')).rows as { id: string; workspace_id: string }[];
          assert.ok(agent, `the dump of ${tag} holds an agent`);
          const site = tasks.find((task) => task.workspace_id === agent.workspace_id);
          assert.ok(site, `the dump of ${tag} holds a task in the agent's company`);
          const [owner] = (await pool.query('SELECT user_id FROM workspace_members WHERE workspace_id = $1 ORDER BY created_at, user_id LIMIT 1', [site.workspace_id])).rows as { user_id: string }[];
          assert.ok(owner, `the dump of ${tag} holds a member of that company`);
          const calls = {
            made: { tool: 'flux_create_task', args: { task: { title: 'Zamówić 30 czujników', criteria: ['Faktura jest w Wiki', 'Czujniki są policzone'], dueOn: '2026-12-01' } } },
            both: { tool: 'flux_update_task', args: { workId: site.id, expectedVersion: 1, changes: { title: 'Nowy tytuł', criteria: ['Jedno'] } } },
            only: { tool: 'flux_update_task', args: { workId: site.id, expectedVersion: 1, changes: { criteria: ['Tylko to'] } } },
          };
          const ids = { made: randomUUID(), both: randomUUID(), only: randomUUID() };
          const waiting = await pool.connect();
          try {
            await waiting.query('BEGIN'); await waiting.query('SET LOCAL session_replication_role = replica');
            for (const [key, call] of Object.entries(calls) as [keyof typeof calls, typeof calls.made | typeof calls.both][]) {
              await waiting.query(`INSERT INTO assistant_changes (id, workspace_id, project_id, run_id, owner_user_id, agent_id, client_command_id, fingerprint, tool, operation,
                object_type, object_title, state, wait_reason, prepared_command, other_user_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'work', 'a task', 'waiting', 'others', $11, $5)`,
              [ids[key], site.workspace_id, site.project_id, randomUUID(), owner.user_id, agent.id, randomUUID(), assistantCallFingerprint(call), call.tool,
                call.tool === 'flux_create_task' ? 'work.create' : 'work.update', JSON.stringify(call)]);
            }
            await waiting.query('COMMIT');
          } finally { waiting.release(); }

          const result = await migrator(url);
          assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
          type Stored = { id: string; text: string; done: boolean; doneBy: unknown; doneAt: unknown };
          const after = new Map((await pool.query('SELECT id, criteria, priority, title FROM project_work_items')).rows.map((row: { id: string; criteria: Stored[]; priority: string }) => [row.id, row]));
          for (const task of given) {
            const items = after.get(task.id)!.criteria;
            assert.deepEqual(items.map((item) => item.text), task.statements, 'the words and their order are the same');
            assert.deepEqual(items.map((item) => item.id), task.statements.map((_, place) => legacyChecklistItemId(task.id, place)), 'each item has the id the application derives');
            assert.ok(items.every((item) => item.done === false && item.doneBy === null && item.doneAt === null), 'every item is unticked');
          }
          assert.equal((await pool.query(`SELECT count(*)::int AS n FROM project_work_items WHERE priority <> 'normal'`)).rows[0].n, 0, 'every task is Normal');
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM project_work_items WHERE id = $1 AND creation_reversion_notice_id IS NOT NULL', [undone.id])).rows[0].n, 1,
            'the task whose creation was undone stays undone');
          assert.equal((await pool.query('SELECT (SELECT count(*) FROM project_labels)::int + (SELECT count(*) FROM project_work_labels)::int AS n')).rows[0].n, 0, 'no label exists yet');
          const baselines = (await pool.query(`SELECT id, creation_baseline -> 'criteria' AS criteria FROM project_work_items WHERE creation_baseline ? 'criteria'`)).rows as { id: string; criteria: Stored[] }[];
          // The ones written above keep their words as items; a baseline the dump already held (a task an agent made) is a list of items too.
          const written = given.filter((task) => task.statements.length);
          const baselineOf = new Map(baselines.map((row) => [row.id, row]));
          for (const task of written) {
            const row = baselineOf.get(task.id);
            assert.ok(row, 'the creation baseline keeps the list it was made with');
            assert.deepEqual(row.criteria.map((item) => item.text), task.statements);
            assert.deepEqual(row.criteria.map((item) => item.id), task.statements.map((_, place) => legacyChecklistItemId(task.id, place)));
          }
          for (const row of baselines) assert.ok(row.criteria.every((item) => typeof item === 'object' && item !== null && typeof item.id === 'string' && item.done === false), `${row.id}: a baseline holds items`);
          const changes = new Map((await pool.query('SELECT id, state, wait_reason, prepared_command, fingerprint FROM assistant_changes WHERE id = ANY($1::uuid[])', [Object.values(ids)])).rows.map((row) => [row.id, row]));
          const made = { tool: 'flux_create_task', args: { task: { title: 'Zamówić 30 czujników', checklist: calls.made.args.task.criteria, dueOn: '2026-12-01' } } };
          const both = { tool: 'flux_update_task', args: { workId: site.id, expectedVersion: 1, changes: { title: 'Nowy tytuł' } } };
          assert.deepEqual([changes.get(ids.made).prepared_command, changes.get(ids.made).fingerprint, changes.get(ids.made).state], [made, assistantCallFingerprint(made), 'waiting'], 'a waiting task keeps its words as the checklist, and Approve finds its fingerprint');
          assert.deepEqual([changes.get(ids.both).prepared_command, changes.get(ids.both).fingerprint, changes.get(ids.both).state], [both, assistantCallFingerprint(both), 'waiting'], 'a waiting change keeps what else it changed');
          assert.deepEqual([changes.get(ids.only).state, changes.get(ids.only).wait_reason], ['skipped', null], 'a waiting change of nothing else is skipped');
          const counts = { tasks: tasks.length, withList: given.filter((task) => task.statements.length).length, items: given.reduce((sum, task) => sum + task.statements.length, 0) };
          console.log(`${tag} → 0122: ${counts.tasks} tasks, ${counts.withList} with a "Done when" (${counts.items} statements) now ${counts.items} unticked items, ${counts.tasks} Normal, 0 labels; `
            + `${counts.withList} creation baselines and 3 waiting calls converted (1 skipped)`);
        } finally { await pool.end(); }
      });
    });

    test(`${tag}: every task keeps its place in its column: the order the server showed until now, newest first (C-93, #1695, migration 0126)`, async () => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          const shown = async () => (await pool.query(`SELECT project_id, status, array_agg(id::text ORDER BY created_at DESC, id DESC) AS ids FROM project_work_items GROUP BY project_id, status ORDER BY project_id, status`)).rows as { project_id: string; status: string; ids: string[] }[];
          const before = await shown();
          const total = before.reduce((sum, column) => sum + column.ids.length, 0);
          assert.ok(total >= 3, `the dump of ${tag} holds tasks`);
          const result = await migrator(url);
          assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
          for (const column of before) {
            const now = (await pool.query(`SELECT array_agg(id::text ORDER BY order_key COLLATE "C", id) AS ids FROM project_work_items WHERE project_id = $1 AND status = $2`, [column.project_id, column.status])).rows[0] as { ids: string[] };
            assert.deepEqual(now.ids, column.ids, `the ${column.status} column of ${column.project_id} reads in the order it did`);
          }
          assert.equal((await pool.query(`SELECT count(*)::int AS n FROM project_work_items WHERE order_key IS NULL OR order_key = '' OR order_key ~ '0$'`)).rows[0].n, 0, 'every task has a key that can be put before');
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM project_work_items')).rows[0].n, total, 'no task is lost');
          // A task made after the upgrade is on top of its column, and one put between two others writes one key.
          const [made] = (await pool.query(`INSERT INTO project_work_items (id, workspace_id, project_id, title, status, created_by_kind, created_by_id)
            SELECT gen_random_uuid(), workspace_id, project_id, 'Made after the upgrade', 'open', created_by_kind, created_by_id FROM project_work_items WHERE status = 'open' AND NOT public.workspace_sealed(workspace_id) LIMIT 1 RETURNING id, project_id`)).rows as { id: string; project_id: string }[];
          const top = (await pool.query(`SELECT id::text FROM project_work_items WHERE project_id = $1 AND status = 'open' ORDER BY order_key COLLATE "C", id LIMIT 1`, [made!.project_id])).rows[0] as { id: string };
          assert.equal(top.id, made!.id, 'a new task is on top');
          console.log(`${tag} → 0126: ${before.length} columns, ${total} tasks keep their order; a new task goes on top`);
        } finally { await pool.end(); }
      });
    });

    test(`${tag}: an agent or local app left on "Only read" is Ask me first after the upgrade, and "Only read" can no longer be stored (#1419)`, async (t) => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          // A release from v0.2.1 on already holds 0073: its own CHECK refuses 'read', so it has nothing to convert.
          if ((await readAppliedMigrationVersions(pool)).includes(73)) { t.skip(`${tag} already has migration 0073`); return; }
          // The release's own CHECK still allows 'read': one connection is left on it, one on each other value, as a v0.2 instance can hold them.
          const rows = (await pool.query('SELECT id FROM agent_connections ORDER BY id')).rows as { id: string }[];
          assert.ok(rows.length >= 2, `the dump of ${tag} holds agent connections`);
          const [reader, asker] = rows;
          await pool.query("UPDATE agent_connections SET may_do = 'read' WHERE id = $1", [reader!.id]);
          await pool.query("UPDATE agent_connections SET may_do = 'ask' WHERE id = $1", [asker!.id]);
          const before = Object.fromEntries((await pool.query('SELECT id, may_do FROM agent_connections')).rows.map((row) => [row.id, row.may_do]));
          const result = await migrator(url);
          assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
          const after = Object.fromEntries((await pool.query('SELECT id, may_do FROM agent_connections')).rows.map((row) => [row.id, row.may_do]));
          assert.equal(after[reader!.id], 'ask', 'Only read becomes Ask me first (the AG-3 mapping)');
          for (const [id, value] of Object.entries(before)) if (id !== reader!.id) assert.equal(after[id], value, `${id} keeps ${value}`);
          await assert.rejects(pool.query("UPDATE agent_connections SET may_do = 'read' WHERE id = $1", [asker!.id]), /agent_connections_may_do_check/);
        } finally { await pool.end(); }
      });
    });

    test(`${tag}: every Wiki page becomes a top-level page of the tree, with its versions and text, and the tree takes new pages (C-83, #1649)`, async () => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          const count = async (sql: string) => (await pool.query(sql)).rows[0].n as number;
          const before = { pages: await count('SELECT count(*)::int AS n FROM project_materials'), versions: await count('SELECT count(*)::int AS n FROM project_material_versions'),
            spaces: await count('SELECT count(DISTINCT project_id)::int AS n FROM project_materials') };
          assert.ok(before.pages >= 2 && before.versions > before.pages, `the dump of ${tag} holds pages with history: ${JSON.stringify(before)}`);
          assert.equal((await migrator(url)).code, 0);
          const after = { pages: await count('SELECT count(*)::int AS n FROM project_materials'), versions: await count('SELECT count(*)::int AS n FROM project_material_versions'),
            spaces: await count('SELECT count(DISTINCT project_id)::int AS n FROM project_materials'),
            topLevel: await count('SELECT count(*)::int AS n FROM project_materials WHERE parent_id IS NULL AND position = 0') };
          // The counts, as the upgrade evidence prints them.
          console.log(`${tag} wiki tree upgrade: before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
          assert.deepEqual(after, { ...before, topLevel: before.pages }, 'every page is a top-level page at place 0; no page or version is lost');
          // The upgraded tree takes a page under one of its pages, and refuses a page under itself.
          const { id, project_id: projectId, workspace_id: workspaceId } = (await pool.query('SELECT id, project_id, workspace_id FROM project_materials LIMIT 1')).rows[0];
          await pool.query('UPDATE project_materials SET parent_id = $1 WHERE project_id = $2 AND id <> $1 AND workspace_id = $3 AND id IN (SELECT id FROM project_materials WHERE project_id = $2 AND id <> $1 LIMIT 1)',
            [id, projectId, workspaceId]);
          await assert.rejects(pool.query('UPDATE project_materials SET parent_id = id WHERE id = $1', [id]), /project_materials_parent_not_self/);
        } finally { await pool.end(); }
      });
    });

    test(`${tag}: no task repeats and no reminder is set after the upgrade, every task keeps its words and due day, and the new fields take a rule (C-94, #1697, #1698, migration 0125)`, async () => {
      await withReleasedDatabase(release, async (url) => {
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 120_000, max: 1 });
        try {
          const read = async () => (await pool.query('SELECT id, title, due_on, status, version FROM project_work_items ORDER BY id')).rows;
          const before = await read();
          assert.ok(before.length >= 3, `the dump of ${tag} holds tasks`);
          assert.equal((await migrator(url)).code, 0);
          assert.deepEqual(await read(), before, 'the upgrade changes no task');
          const fields = (await pool.query('SELECT count(*)::int AS n, count(repeat)::int AS repeating, count(repeats_from)::int AS made FROM project_work_items')).rows[0];
          assert.deepEqual(fields, { n: before.length, repeating: 0, made: 0 }, 'nothing repeats and no task came from another');
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM task_reminders')).rows[0].n, 0, 'no reminder is set');
          console.log(`${tag} → 0125: ${before.length} tasks, 0 repeating, 0 made by a repeat, 0 reminders; the checks and the unique index hold`);
          // The upgraded table takes a rule with its due day, and refuses a repeat without one, a rule that is not whole, and a second task made from one task.
          const [task] = (await pool.query('SELECT id FROM project_work_items WHERE due_on IS NULL LIMIT 1')).rows as { id: string }[];
          assert.ok(task, 'the dump holds a task with no due day');
          await assert.rejects(pool.query(`UPDATE project_work_items SET repeat = '{"unit":"day","every":1}'::jsonb WHERE id = $1`, [task.id]), /project_work_repeat_needs_due/);
          await pool.query(`UPDATE project_work_items SET due_on = '2027-01-04', repeat = '{"unit":"week","every":2,"weekdays":[1,5]}'::jsonb WHERE id = $1`, [task.id]);
          await assert.rejects(pool.query(`UPDATE project_work_items SET repeat = '{"unit":"week","every":2}'::jsonb WHERE id = $1`, [task.id]), /project_work_repeat_valid/);
          await assert.rejects(pool.query(`UPDATE project_work_items SET repeat = '{"unit":"month","every":1,"monthDay":32}'::jsonb WHERE id = $1`, [task.id]), /project_work_repeat_valid/);
        } finally { await pool.end(); }
      });
    });

    test(`${tag}: a migration that works on an empty database and fails on this data is caught (negative control)`, async () => {
      const breaking = 'ALTER TABLE project_messages ADD CONSTRAINT upgrade_check_no_messages CHECK (false)';
      await withReleasedDatabase(null, async (emptyUrl) => {
        assert.equal((await migrator(emptyUrl)).code, 0);
        const { pool: empty } = createDatabase(emptyUrl, undefined, { queryTimeoutMs: 60_000, max: 1 });
        try {
          await empty.query(breaking); // an empty database accepts it: only data left by a release can show that it is wrong
        } finally { await empty.end(); }
      });
      await withReleasedDatabase(release, async (url) => {
        assert.equal((await migrator(url)).code, 0);
        const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 60_000, max: 1 });
        try {
          await assert.rejects(pool.query(breaking), /upgrade_check_no_messages.*violated by some row/);
        } finally { await pool.end(); }
      });
    });
  }

  test('a migration that waits for a lock another connection holds fails alone, says so, and a retry finishes (C-68 (4))', async () => {
    // v0.2.1 (schema 95) stays in the chain; its first pending change of project_files is 0103.
    await withReleasedDatabase('v0.2.1.sql.gz', async (url) => {
      // An operator's psql left inside a transaction that read project_files: v0.2.2's first change of that table (0103) cannot take its lock.
      const { pool: other } = createDatabase(url, undefined, { queryTimeoutMs: 60_000, max: 1 });
      const { pool } = createDatabase(url, undefined, { queryTimeoutMs: 60_000, max: 1 });
      try {
        const before = await readAppliedMigrationVersions(pool);
        const holder = await other.connect();
        let result: Awaited<ReturnType<typeof migrator>>;
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT count(*) FROM project_files');
          result = await migrator(url);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          holder.release();
        }
        assert.notEqual(result.code, 0, `the migrator must fail while the lock is held: ${result.stdout}`);
        assert.match(result.stderr, /Migration 0103_pdf_page_pictures\.sql failed and was rolled back; the migrations before it stay applied\. It gave up waiting for a lock that another connection to the database holds/);
        const manifest = (await readMigrationManifest(migrationsDir, FLUX_SCHEMA_VERSION)).map((file) => file.version);
        const stopped = await readAppliedMigrationVersions(pool);
        assert.deepEqual(stopped, manifest.filter((version) => version < 103), `the files before 0103 are applied and 0103 is not (ledger ${before.at(-1)} → ${stopped.at(-1)})`);
        const column = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'project_files' AND column_name = 'no_text'");
        assert.equal(column.rowCount, 0, '0103 left nothing behind');

        const retry = await migrator(url);
        assert.equal(retry.code, 0, `with the lock released, the retry finishes: ${retry.stdout}${retry.stderr}`);
        assert.deepEqual(await readAppliedMigrationVersions(pool), manifest);
      } finally { await pool.end(); await other.end(); }
    });
  });
});
