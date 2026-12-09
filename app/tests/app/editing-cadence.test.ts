import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIVE_FOR_MS, IDLE_EVERY_MS, TICK_MS, newCadence, readDue, touch } from '../../apps/server/src/editing/cadence.js';

// An open but untouched editor must not read its room four times a second (#850, #862: an open Map was +10,400 statements a minute).
const ticks = (cadence: ReturnType<typeof newCadence>, from: number, seconds: number, busy = () => false) => {
  let reads = 0;
  for (let at = from; at < from + seconds * 1000; at += TICK_MS) if (readDue(cadence, busy(), at)) reads += 1;
  return reads;
};

test('a connection that was just touched is read on every tick', () => {
  const cadence = newCadence(0);
  assert.equal(ticks(cadence, 0, 4), 4 * (1000 / TICK_MS));
});

test('a quiet connection is read once every IDLE_EVERY_MS after it has been quiet for ACTIVE_FOR_MS', () => {
  const cadence = newCadence(0);
  const quiet = ticks(cadence, ACTIVE_FOR_MS, 60);
  assert.ok(quiet <= 60 * 1000 / IDLE_EVERY_MS + 1, `${quiet} reads in a quiet minute`);
  assert.ok(quiet >= 60 * 1000 / IDLE_EVERY_MS - 1, `${quiet} reads in a quiet minute: still read, so a revoked person hears of it`);
});

test('any event wakes it for ACTIVE_FOR_MS, and work in flight keeps it awake', () => {
  const cadence = newCadence(0);
  ticks(cadence, ACTIVE_FOR_MS, 30);
  touch(cadence, 40_000);
  assert.equal(ticks(cadence, 40_000, ACTIVE_FOR_MS / 1000), ACTIVE_FOR_MS / TICK_MS, 'every tick for the active window');
  const later = newCadence(0);
  assert.equal(ticks(later, ACTIVE_FOR_MS + 10_000, 3, () => true), 3 * (1000 / TICK_MS), 'busy is never idle');
});
