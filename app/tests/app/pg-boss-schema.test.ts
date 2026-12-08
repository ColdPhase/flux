import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PG_BOSS_SCHEMA_VERSION } from '@flux/db';
import { pool } from './support/db.js';

// #1702: the API's health check refuses a queue schema other than PG_BOSS_SCHEMA_VERSION, and the migrate step moves the queue schema to
// the one the installed pg-boss declares. A pg-boss bump that changes its schema without this constant left every API unhealthy.

test('the pinned queue schema is the one the installed pg-boss declares', async () => {
  const entry = fileURLToPath(import.meta.resolve('pg-boss'));
  const manifest = JSON.parse(await readFile(join(dirname(dirname(entry)), 'package.json'), 'utf8')) as { pgboss?: { schema?: number } };
  assert.equal(manifest.pgboss?.schema, PG_BOSS_SCHEMA_VERSION);
});

test('the migrated database holds that queue schema', async () => {
  const { rows } = await pool.query<{ version: number }>('SELECT version FROM pgboss.version');
  assert.deepEqual(rows.map((row) => Number(row.version)), [PG_BOSS_SCHEMA_VERSION]);
});
