import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SPEAKER_HOLD_MS, bigOf, followersLine, gridShape, newSpeakerClock, orderPeople, shortName, speakerOf, zoomStep,
  type TilePerson,
} from '../../apps/web/src/live/callview-model.js';
import { inEnglish } from './support/say-words.js';

const person = (userId: string, extra: Partial<TilePerson> = {}): TilePerson => ({ userId, local: false, speaking: false, following: null, ...extra });
const names: Record<string, string> = { a: 'Ada Kowalska', j: 'Jonas Berg', m: 'Maria Nowak', p: 'Piotr Zieliński', j2: 'Jonas Lis', s: 'Stefan Kowal', k: 'Kasia Rudnik', l: 'Leon Wrona' };
const fullName = (id: string) => names[id] ?? 'Someone';

test('everyone has a tile: others in join order, you last, whoever speaks', () => {
  const ordered = orderPeople([person('a', { local: true }), person('j'), person('m'), person('p')]);
  assert.deepEqual(ordered.map((entry) => entry.userId), ['j', 'm', 'p', 'a']);
  assert.deepEqual(orderPeople([person('a', { local: true })]).map((entry) => entry.userId), ['a']);
});

test('the grid is one row for one or two people, then as square as it can be, and a safety beyond sixteen', () => {
  const shapes = [1, 2, 3, 4, 5, 6, 9, 10, 16, 17, 20].map((count) => { const { columns, rows, shown, more } = gridShape(count); return [count, columns, rows, shown, more]; });
  assert.deepEqual(shapes, [
    [1, 1, 1, 1, 0], [2, 2, 1, 2, 0], [3, 2, 2, 3, 0], [4, 2, 2, 4, 0], [5, 3, 2, 5, 0], [6, 3, 2, 6, 0], [9, 3, 3, 9, 0],
    [10, 4, 3, 10, 0], [16, 4, 4, 16, 0], [17, 4, 4, 15, 2], [20, 4, 4, 15, 5],
  ]);
  // A narrow phone keeps two columns, and the rows grow.
  assert.deepEqual(gridShape(9, 2), { columns: 2, rows: 5, shown: 9, more: 0 });
  assert.equal(gridShape(0).shown, 0);
});

test('Speaker: the first other person (you when alone), then whoever else speaks for two seconds without a pause', () => {
  const clock = newSpeakerClock();
  const room = (speaking: string[]) => [person('j', { speaking: speaking.includes('j') }), person('m', { speaking: speaking.includes('m') }),
    person('a', { local: true, speaking: speaking.includes('a') })];
  assert.equal(speakerOf(clock, [person('a', { local: true })], 0), 'a', 'alone: you');
  assert.equal(speakerOf(newSpeakerClock(), room([]), 0), 'j', 'before anyone has spoken: the first other person');
  // Maria speaks: not yet at 1.9 s, hers at 2 s.
  assert.equal(speakerOf(clock, room(['m']), 1000), 'j');
  assert.equal(speakerOf(clock, room(['m']), 1000 + SPEAKER_HOLD_MS - 100), 'j');
  assert.equal(speakerOf(clock, room(['m']), 1000 + SPEAKER_HOLD_MS), 'm');
  // A pause ends her turn at the clock: speaking again starts the two seconds over, and meanwhile the big tile stays hers.
  assert.equal(speakerOf(clock, room([]), 4000), 'm');
  assert.equal(speakerOf(clock, room(['j']), 5000), 'm');
  assert.equal(speakerOf(clock, room(['j']), 5000 + SPEAKER_HOLD_MS), 'j');
  // Your own voice never takes it.
  assert.equal(speakerOf(clock, room(['a']), 9000), 'j');
  assert.equal(speakerOf(clock, room(['a']), 9000 + 5 * SPEAKER_HOLD_MS), 'j');
  // Someone leaving gives the tile to the next person.
  assert.equal(speakerOf(clock, [person('m'), person('a', { local: true })], 20_000), 'm');
});

test('Speaker\'s big tile: a pinned tile, else the shared screen, else the speaker; a pin of someone gone is no pin', () => {
  const known = new Set(['j', 'm', 'a', 'screen-1']);
  assert.deepEqual(bigOf({ pinned: 'm', knownKeys: known, screenKey: 'screen-1', speaker: 'j' }), { kind: 'pinned', key: 'm' });
  assert.deepEqual(bigOf({ pinned: null, knownKeys: known, screenKey: 'screen-1', speaker: 'j' }), { kind: 'screen', key: 'screen-1' });
  assert.deepEqual(bigOf({ pinned: 'gone', knownKeys: known, screenKey: null, speaker: 'j' }), { kind: 'person', key: 'j' });
  assert.deepEqual(bigOf({ pinned: null, knownKeys: known, screenKey: null, speaker: null }), { kind: 'person', key: null });
});

test('a tile names a person by first name, in full when another has the same first name', () => {
  const ids = ['j', 'm', 'j2'];
  assert.equal(shortName('m', ids, fullName), 'Maria');
  assert.equal(shortName('j', ids, fullName), 'Jonas Berg');
  assert.equal(shortName('j2', ids, fullName), 'Jonas Lis');
  assert.equal(shortName('j', ['j', 'm'], fullName), 'Jonas');
});

test('the followers line: one, two, then two names and "+N"; first names, full for a shared first name', () => {
  const line = (ids: string[]) => { const found = followersLine(ids, { fullName }); return found && inEnglish(found); };
  assert.equal(line([]), null);
  assert.equal(line(['j']), 'Jonas is following');
  assert.equal(line(['j', 'm']), 'Jonas and Maria are following');
  assert.equal(line(['j', 'm', 'p']), 'Jonas, Maria +1 are following');
  assert.equal(line(['j', 'm', 'p', 'k', 'l']), 'Jonas, Maria +3 are following');
  assert.equal(line(['j', 'j2']), 'Jonas Berg and Jonas Lis are following');
  assert.equal(line(['s', 'm']), 'Stefan and Maria are following');
});

test('zoom steps from Fit start at 100 % and stop at the ends', () => {
  assert.equal(zoomStep(null, 1), 1.25);
  assert.equal(zoomStep(null, -1), 0.75);
  assert.equal(zoomStep(3, 1), 3);
  assert.equal(zoomStep(0.5, -1), 0.5);
  assert.equal(zoomStep(1.25, 1), 1.5);
  assert.equal(zoomStep(1.3, -1), 1.25);
});
