import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createDatabase } from '@flux/db';

// #1338: the application and the database read the same IANA time-zone release (docker/Dockerfile `tz-icu`, docker/database/Dockerfile). Quiet hours and the day of
// "last active" are worked out in Node (`Intl`); a schedule's day and every `AT TIME ZONE` are worked out in PostgreSQL. When the two releases differ, a zone whose
// rules changed (Cuba in 2026f: -04 through 2027-11-07, not -05 from 2026-11-01) reads an hour apart in the two. This compares the wall clock both give, in every zone
// both know, on the 1st and the 15th of each month of 2026 to 2029: any rule that differs between two releases in those years shows as a different hour.
const { pool } = createDatabase(process.env.DATABASE_URL!);
after(() => pool.end());

const INSTANTS: string[] = [];
for (let year = 2026; year <= 2029; year += 1) {
  for (let month = 1; month <= 12; month += 1) for (const day of [1, 15]) INSTANTS.push(new Date(Date.UTC(year, month - 1, day, 12)).toISOString());
}

/** `YYYY-MM-DDTHH:MM`: the wall clock of `at` in `zone`, as Node reads it; null when Node has no such zone. */
function nodeWall(zone: string, at: Date): string | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch { return null; }
  const part = Object.fromEntries(format.formatToParts(at).map((item) => [item.type, item.value]));
  return `${part.year}-${part.month}-${part.day}T${part.hour}:${part.minute}`;
}

test('Node and PostgreSQL read the same wall clock in every zone they both know', async () => {
  const { rows } = await pool.query<{ name: string; at: string; wall: string }>(
    `SELECT n.name, to_char(i.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, to_char(i.at AT TIME ZONE n.name, 'YYYY-MM-DD"T"HH24:MI') AS wall
       FROM pg_timezone_names n CROSS JOIN unnest($1::timestamptz[]) AS i(at)
      WHERE n.name NOT LIKE 'posix/%' AND n.name NOT LIKE 'right/%'`, [INSTANTS]);
  const zones = new Set<string>();
  const apart = new Map<string, { at: string; node: string; postgres: string }>();
  for (const row of rows) {
    const node = nodeWall(row.name, new Date(row.at));
    if (node === null) continue;
    zones.add(row.name);
    if (node !== row.wall && !apart.has(row.name)) apart.set(row.name, { at: row.at, node, postgres: row.wall });
  }
  // A comparison that read nothing proves nothing.
  assert.ok(zones.size >= 300, `${zones.size} zones were compared`);
  for (const zone of ['America/Havana', 'Europe/Warsaw', 'Pacific/Chatham', 'Asia/Kolkata']) assert.ok(zones.has(zone), `${zone} was compared`);
  assert.deepEqual([...apart], [], `Node (time-zone data ${process.versions.tz}) and PostgreSQL differ in ${apart.size} zones; the first instant each differs at is shown`);
});

test('Havana keeps -04 through the winter of 2026 (IANA 2026f), in Node as in PostgreSQL', async () => {
  const at = new Date('2026-11-05T12:00:00Z');
  assert.equal(nodeWall('America/Havana', at), '2026-11-05T08:00');
  const { rows } = await pool.query<{ wall: string }>(`SELECT to_char($1::timestamptz AT TIME ZONE 'America/Havana', 'YYYY-MM-DD"T"HH24:MI') AS wall`, [at.toISOString()]);
  assert.equal(rows[0]!.wall, '2026-11-05T08:00');
});
