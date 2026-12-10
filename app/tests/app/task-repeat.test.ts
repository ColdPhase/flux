import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { dayInZone, instantInZone, nextRepeatDay, normalizeRepeat, projectExportPath, projectLabelsPath, projectWorkViewPath, repeatChoices, repeatWords, taskActivityPath, taskChecklistPath, weekdayOfDay, dayNumber,
  type Project, type SpaceLabel, type TaskActivityPage, type TaskRepeat, type Workspace, type WorkItem } from '@flux/contracts';
import { pool } from './support/db.js';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';

// A task repeats (C-94, #1698, migration 0126). The rule is one small object; the next day is the first day of the rule after both the task's due day
// and today. Done makes exactly one next task; opening a finished task again takes back the next one while nobody has touched it.

const FRIDAY: TaskRepeat = { unit: 'week', every: 1, weekdays: [5] };
const next = (rule: TaskRepeat, from: string, after = from) => nextRepeatDay(rule, from, after);

describe('the repeat rule', () => {
  test('every N days counts from the due day and never goes back', () => {
    assert.equal(next({ unit: 'day', every: 1 }, '2026-12-04'), '2026-12-05');
    assert.equal(next({ unit: 'day', every: 3 }, '2026-12-30'), '2027-01-02');
    assert.equal(next({ unit: 'day', every: 1 }, '2026-12-04', '2026-12-20'), '2026-12-21', 'done late: the next day after today, no backlog');
    assert.equal(next({ unit: 'day', every: 7 }, '2026-12-04', '2026-12-20'), '2026-12-25', 'a rhythm of seven days stays on its own days');
    assert.equal(next({ unit: 'day', every: 2 }, '2026-12-18', '2026-12-10'), '2026-12-20', 'done early: after the due day, not after today');
  });

  test('every weekday skips the weekend, and a week keeps its rhythm', () => {
    const weekdays: TaskRepeat = { unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5] };
    assert.equal(next(weekdays, '2026-12-04'), '2026-12-07', 'Friday 4 Dec to Monday 7 Dec');
    assert.equal(next(weekdays, '2026-12-07'), '2026-12-08');
    assert.equal(next(FRIDAY, '2026-12-04'), '2026-12-11');
    assert.equal(next({ unit: 'week', every: 2, weekdays: [5] }, '2026-12-04'), '2026-12-18', 'every 2 weeks on Friday, as the mockup says');
    assert.equal(next({ unit: 'week', every: 2, weekdays: [5] }, '2026-12-04', '2026-12-21'), '2027-01-01', 'done late: the next of its own Fridays after today');
    assert.equal(next({ unit: 'week', every: 1, weekdays: [1, 3, 5] }, '2026-12-04'), '2026-12-07', 'Monday, Wednesday, Friday');
    assert.equal(next({ unit: 'week', every: 1, weekdays: [1, 3, 5] }, '2026-12-07'), '2026-12-09');
    assert.equal(next({ unit: 'week', every: 1, weekdays: [1, 3, 5] }, '2026-12-05'), '2026-12-07', 'from a Saturday');
    assert.equal(weekdayOfDay(dayNumber('2026-12-04')), 5);
    assert.equal(weekdayOfDay(dayNumber('2026-12-06')), 7);
  });

  test('a month keeps its day: the 31st is the last day of a short month and the 31st again after it', () => {
    const on31: TaskRepeat = { unit: 'month', every: 1, monthDay: 31 };
    assert.equal(next(on31, '2026-01-31'), '2026-02-28');
    assert.equal(next(on31, '2026-02-28'), '2026-03-31', 'no drift: the rule says 31, not 28');
    assert.equal(next(on31, '2026-03-31'), '2026-04-30');
    assert.equal(next(on31, '2028-01-31'), '2028-02-29', 'a leap year');
    assert.equal(next({ unit: 'month', every: 1, monthDay: 4 }, '2026-12-04'), '2027-01-04', 'over the year');
    assert.equal(next({ unit: 'month', every: 3, monthDay: 31 }, '2026-01-31'), '2026-04-30');
    assert.equal(next({ unit: 'month', every: 1, monthDay: 15 }, '2026-01-15', '2026-04-20'), '2026-05-15', 'done late: the first 15th after today');
  });

  test('is the same across a change to summer or winter time: days are calendar days, today is the person\'s own', () => {
    assert.equal(next({ unit: 'day', every: 1 }, '2026-03-28'), '2026-03-29');
    assert.equal(next({ unit: 'day', every: 1 }, '2026-03-29'), '2026-03-30');
    assert.equal(next({ unit: 'day', every: 1 }, '2026-10-24'), '2026-10-25');
    assert.equal(next({ unit: 'week', every: 1, weekdays: [7] }, '2026-03-22'), '2026-03-29');
    // 00:30 UTC on the night Warsaw goes forward is 01:30 that Sunday; 23:30 UTC on the Saturday is already the Sunday there, and in Honolulu still Saturday.
    assert.equal(dayInZone(new Date('2026-03-28T23:30:00Z'), 'Europe/Warsaw'), '2026-03-29');
    assert.equal(dayInZone(new Date('2026-03-28T23:30:00Z'), 'Pacific/Honolulu'), '2026-03-28');
    assert.equal(dayInZone(new Date('2026-10-24T22:30:00Z'), 'Europe/Warsaw'), '2026-10-25', 'the night the clocks go back');
    assert.equal(dayInZone(new Date('2026-10-25T23:30:00Z'), 'Europe/Warsaw'), '2026-10-26');
  });

  test('is stored whole and read back the same, and says what it is in words', () => {
    assert.equal(repeatWords({ unit: 'day', every: 1 }), 'Every day');
    assert.equal(repeatWords({ unit: 'day', every: 3 }), 'Every 3 days');
    assert.equal(repeatWords({ unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5] }), 'Every weekday');
    assert.equal(repeatWords(FRIDAY), 'Every week on Friday');
    assert.equal(repeatWords({ unit: 'week', every: 2, weekdays: [5] }), 'Every 2 weeks on Friday');
    assert.equal(repeatWords({ unit: 'week', every: 1, weekdays: [1, 3, 5] }), 'Every week on Monday, Wednesday and Friday');
    assert.equal(repeatWords({ unit: 'month', every: 1, monthDay: 4 }), 'Every month on the 4th');
    assert.equal(repeatWords({ unit: 'month', every: 2, monthDay: 22 }), 'Every 2 months on the 22nd');
    assert.equal(repeatWords({ unit: 'month', every: 1, monthDay: 11 }), 'Every month on the 11th');
    assert.deepEqual(normalizeRepeat({ unit: 'week', every: 1, weekdays: [5, 1] }), { unit: 'week', every: 1, weekdays: [1, 5] }, 'weekdays are kept ascending');
    for (const bad of [null, 'day', [], {}, { unit: 'day' }, { unit: 'day', every: 0 }, { unit: 'day', every: 100 }, { unit: 'day', every: 1.5 }, { unit: 'day', every: 1, weekdays: [1] },
      { unit: 'week', every: 1 }, { unit: 'week', every: 1, weekdays: [] }, { unit: 'week', every: 1, weekdays: [8] }, { unit: 'week', every: 1, weekdays: [1, 1] },
      { unit: 'month', every: 1 }, { unit: 'month', every: 1, monthDay: 32 }, { unit: 'month', every: 1, monthDay: 0 }, { unit: 'year', every: 1 }]) {
      assert.equal(normalizeRepeat(bad), null, JSON.stringify(bad));
    }
    // The picker's choices for a task due Friday 4 December: the words of the mockup.
    assert.deepEqual(repeatChoices('2026-12-04').map((choice) => choice.words), ['Never', 'Every day', 'Every weekday', 'Every week on Friday', 'Every 2 weeks on Friday', 'Every month on the 4th']);
  });

  test('the local time of a reminder is right through a change of the clocks', () => {
    // Warsaw goes forward at 02:00 on 29 March 2026 (CET +1 to CEST +2) and back at 03:00 on 25 October.
    assert.equal(instantInZone('2026-03-28', 9 * 60, 'Europe/Warsaw').toISOString(), '2026-03-28T08:00:00.000Z', '9:00 in winter time');
    assert.equal(instantInZone('2026-03-29', 9 * 60, 'Europe/Warsaw').toISOString(), '2026-03-29T07:00:00.000Z', '9:00 in summer time: an hour earlier in UTC');
    assert.equal(instantInZone('2026-03-29', 2 * 60 + 30, 'Europe/Warsaw').toISOString(), '2026-03-29T01:30:00.000Z', 'a time the clocks skip is 03:30 summer time');
    assert.equal(instantInZone('2026-10-25', 2 * 60 + 30, 'Europe/Warsaw').toISOString(), '2026-10-25T00:30:00.000Z', 'a time that happens twice is the first');
    assert.equal(instantInZone('2026-12-05', 9 * 60, 'America/New_York').toISOString(), '2026-12-05T14:00:00.000Z');
    assert.equal(instantInZone('2026-12-05', 9 * 60, 'Asia/Kolkata').toISOString(), '2026-12-05T03:30:00.000Z', 'a half-hour zone');
    assert.equal(instantInZone('2026-12-05', 9 * 60, 'UTC').toISOString(), '2026-12-05T09:00:00.000Z');
  });
});

interface ApiFailure { code: string; error: string }

describe('a task repeats', () => {
  let ada: Person; let kai: Person; let vera: Person; let ws: Workspace; let place: Project;
  const create = async (body: Record<string, unknown>, who = ada) => expectStatus(await who.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body }), 201) as WorkItem;
  const read = async (task: Pick<WorkItem, 'id'>, who = ada) => expectStatus(await who.browser.request('GET', `/api/v1/work/${task.id}`), 200) as WorkItem;
  const send = (who: Person, task: Pick<WorkItem, 'id' | 'version'>, body: Record<string, unknown>, version = task.version) =>
    who.browser.request('PATCH', `/api/v1/work/${task.id}`, { body: { clientCommandId: randomUUID(), ...body }, headers: { 'If-Match': `"${version}"` } });
  const patch = async (task: Pick<WorkItem, 'id' | 'version'>, body: Record<string, unknown>, who = ada) => expectStatus(await send(who, task, body), 200) as WorkItem;
  const failure = (value: unknown, code: string) => assert.equal((value as ApiFailure).code, code, JSON.stringify(value));
  const successors = async (task: Pick<WorkItem, 'id'>) => (await pool.query<{ id: string }>('SELECT id FROM project_work_items WHERE repeats_from = $1', [task.id])).rows.map((row) => row.id);
  const history = async (task: Pick<WorkItem, 'id'>) => [...(expectStatus(await ada.browser.request('GET', taskActivityPath(task.id)), 200) as TaskActivityPage).items].reverse();
  const today = () => new Date().toISOString().slice(0, 10);
  const plusDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const WEEKLY: TaskRepeat = { unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5, 6, 7] };
  const tag = randomUUID().slice(0, 6);

  before(async () => {
    [ada, kai, vera] = await Promise.all([`rp-ada${tag}`, `rp-kai${tag}`, `rp-vera${tag}`].map(person));
    ws = await workspace(ada, 'Repeat space');
    for (const someone of [kai, vera]) await addMember(ada, ws.id, someone, 'member');
    place = await createProject(ada, ws.id, 'Repeat project', 'restricted');
    await grant(ada, place.id, kai, 'contributor');
  });

  test('is set when the task is made or changed, read everywhere and kept in the history; a repeat without a due day sets today', async () => {
    const plain = await create({ title: 'Plain task' });
    assert.equal(plain.repeat, null, 'existing and new tasks repeat nothing');
    const made = await create({ title: 'Made repeating', dueOn: '2026-12-18', repeat: { unit: 'week', every: 2, weekdays: [5] } });
    assert.deepEqual(made.repeat, { unit: 'week', every: 2, weekdays: [5] });
    assert.equal((await read(made)).repeat?.unit, 'week');
    const set = await patch(plain, { repeat: { unit: 'day', every: 1 } });
    assert.deepEqual([set.repeat, set.dueOn, set.version], [{ unit: 'day', every: 1 }, today(), plain.version + 1], 'a repeat without a due day gives today');
    const moved = await patch(set, { dueOn: '2026-12-30' });
    assert.deepEqual([moved.repeat, moved.dueOn], [{ unit: 'day', every: 1 }, '2026-12-30'], 'the due day moves, the rule stays');
    const swapped = await patch(moved, { repeat: { unit: 'month', every: 1, monthDay: 31 } });
    assert.deepEqual(swapped.repeat, { unit: 'month', every: 1, monthDay: 31 });
    const rows = expectStatus(await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&group=all&limit=100&kinds=work`), 200) as { items: { id: string; repeat: TaskRepeat | null }[] };
    assert.deepEqual(rows.items.find((item) => item.id === plain.id)?.repeat, { unit: 'month', every: 1, monthDay: 31 }, 'a row carries it for the card and the List');
    const lines = (await history(plain)).filter((entry) => entry.kind === 'repeat');
    assert.deepEqual(lines.map((entry) => entry.repeat), [{ from: null, to: { unit: 'day', every: 1 } }, { from: { unit: 'day', every: 1 }, to: { unit: 'month', every: 1, monthDay: 31 } }]);
    const cleared = await patch(swapped, { repeat: null });
    assert.deepEqual([cleared.repeat, cleared.dueOn], [null, '2026-12-30'], 'never again: the due day stays');
  });

  test('needs a due day: clearing it clears the repeat, and asking for both is refused', async () => {
    const task = await create({ title: 'Needs a day', dueOn: '2026-12-18', repeat: { unit: 'day', every: 2 } });
    const refused = await send(ada, task, { repeat: { unit: 'day', every: 1 }, dueOn: null });
    assert.equal(refused.status, 400);
    failure(refused.json, 'REPEAT_NEEDS_DUE');
    const cleared = await patch(task, { dueOn: null });
    assert.deepEqual([cleared.dueOn, cleared.repeat], [null, null], 'a task that is due nowhere repeats nowhere');
    assert.equal((await pool.query("SELECT 1 FROM project_work_items WHERE id = $1 AND repeat IS NOT NULL AND due_on IS NULL", [task.id])).rowCount, 0, 'the database holds the same rule');
  });

  test('must be a whole rule; a refusal changes nothing', async () => {
    const task = await create({ title: 'Strict rule', dueOn: '2026-12-18' });
    for (const bad of ['daily', 5, [], {}, { unit: 'day' }, { unit: 'day', every: 0 }, { unit: 'week', every: 1 }, { unit: 'week', every: 1, weekdays: [0] }, { unit: 'month', every: 1, monthDay: 32 },
      { unit: 'day', every: 1, extra: true }]) {
      const refused = await send(ada, task, { repeat: bad });
      assert.ok(refused.status === 400, `${JSON.stringify(bad)} -> ${refused.status}`);
    }
    assert.equal((await read(task)).version, task.version);
    assert.equal((await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title: 'Bad', repeat: { unit: 'week', every: 1, weekdays: [9] } } })).status, 400);
    assert.equal((await send(vera, task, { repeat: { unit: 'day', every: 1 } })).status, 404, 'a person without the space does not see the task');
  });

  test('Done makes the next task: the same words, owners, labels and priority, the checklist unticked, due on the next day, in To do', async () => {
    const label = expectStatus(await ada.browser.request('POST', projectLabelsPath(place.id), { body: { name: `Hardware ${tag}`, colour: 'indigo' } }), 201) as SpaceLabel;
    const due = plusDays(today(), 1);
    const task = await create({ title: 'Calibrate the probes', outcome: 'Readings within 2 percent', dueOn: due, priority: 'urgent', labelIds: [label.id],
      owners: [{ kind: 'human', id: ada.id }, { kind: 'human', id: kai.id }], checklist: ['Dry one probe', 'Wire the second'], repeat: { unit: 'day', every: 1 } });
    const ticked = expectStatus(await ada.browser.request('PATCH', `${taskChecklistPath(task.id)}/${(await read(task)).checklist[0]!.id}`, { body: { done: true } }), 200) as WorkItem;
    assert.equal(ticked.checklist[0]!.done, true);
    const finished = await patch(ticked, { status: 'done' });
    assert.equal(finished.status, 'done');
    assert.equal(finished.repeat?.unit, 'day', 'the finished one keeps its history, with its rule');
    const [nextId] = await successors(task);
    assert.ok(nextId, 'the next task exists');
    const made = await read({ id: nextId! });
    assert.deepEqual([made.title, made.outcome, made.status, made.priority, made.dueOn, made.version], ['Calibrate the probes', 'Readings within 2 percent', 'open', 'urgent', plusDays(due, 1), 1]);
    assert.deepEqual(made.repeat, { unit: 'day', every: 1 });
    assert.deepEqual(made.owners.map((owner) => owner.id).sort(), [ada.id, kai.id].sort());
    assert.deepEqual(made.labels.map((item) => item.id), [label.id]);
    assert.deepEqual(made.checklist.map((item) => [item.text, item.done, item.doneAt]), [['Dry one probe', false, null], ['Wire the second', false, null]], 'unticked');
    assert.equal(new Set([...made.checklist, ...finished.checklist].map((item) => item.id)).size, 4, 'new items, not the old ones');
    assert.equal(made.number > task.number, true);
    assert.equal(made.id === task.id, false);
    assert.equal(finished.checklist[0]!.done, true, 'the finished task keeps what was ticked');
    // The board's list shows both: the finished one stays as history.
    const listed = (expectStatus(await ada.browser.request('GET', `/api/v1/projects/${place.id}/work?limit=100`), 200) as { items: WorkItem[] }).items;
    assert.deepEqual(listed.filter((item) => item.title === 'Calibrate the probes').map((item) => item.status).sort(), ['done', 'open']);
  });

  test('done late, the next one is after today; done early, after the due day', async () => {
    const late = await create({ title: 'Late weekly', dueOn: '2026-01-02', repeat: WEEKLY });
    await patch(late, { status: 'done' });
    assert.equal((await read({ id: (await successors(late))[0]! })).dueOn, plusDays(today(), 1), 'a task due every day, done months late: tomorrow, no backlog');
    const early = await create({ title: 'Early', dueOn: plusDays(today(), 10), repeat: { unit: 'day', every: 5 } });
    await patch(early, { status: 'done' });
    assert.equal((await read({ id: (await successors(early))[0]! })).dueOn, plusDays(today(), 15));
  });

  test('Done sent twice, one after the other or at the same time, makes exactly one next task', async () => {
    const task = await create({ title: 'Once only', dueOn: plusDays(today(), 1), repeat: { unit: 'day', every: 1 } });
    const [first, second] = await Promise.all([send(ada, task, { status: 'done' }), send(kai, task, { status: 'done' })]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409], 'one wins the version, the other is told it changed');
    assert.equal((await successors(task)).length, 1);
    const again = await send(ada, await read(task), { status: 'done' });
    assert.equal(again.status, 200, 'finishing a finished task is no change of status');
    assert.equal((await successors(task)).length, 1, 'still one');
    const sameCommand = randomUUID();
    const fresh = await create({ title: 'Retried', dueOn: plusDays(today(), 1), repeat: { unit: 'day', every: 1 } });
    for (let attempt = 0; attempt < 2; attempt++) {
      const retried = await ada.browser.request('PATCH', `/api/v1/work/${fresh.id}`, { body: { clientCommandId: sameCommand, status: 'done' }, headers: { 'If-Match': `"${fresh.version}"` } });
      assert.equal(retried.status, 200);
    }
    assert.equal((await successors(fresh)).length, 1, 'a retry of the same command makes none more');
  });

  test('an Undo of Done takes the untouched next task back and Done again makes one; a touched one stays and no second is made', async () => {
    const task = await create({ title: 'Undo me', dueOn: plusDays(today(), 1), repeat: { unit: 'day', every: 1 } });
    const done = await patch(task, { status: 'done' });
    const [first] = await successors(task);
    assert.ok(first);
    const undone = await patch(done, { status: 'open', restore: true });
    assert.equal(undone.status, 'open');
    assert.deepEqual(await successors(task), [], 'no duplicate: the next one is gone with the Done');
    assert.equal((await pool.query('SELECT 1 FROM project_work_items WHERE id = $1', [first])).rowCount, 0);
    const doneAgain = await patch(undone, { status: 'done' });
    const [second] = await successors(task);
    assert.ok(second && second !== first, 'Done again makes one');
    // Somebody starts the next one: it is theirs now. Opening the first again leaves it, and finishing the first again makes no other.
    const started = await patch(await read({ id: second! }), { status: 'in_progress' });
    const reopened = await patch(doneAgain, { status: 'open' });
    assert.equal((await read({ id: second! })).version, started.version, 'a task somebody started stays');
    await patch(reopened, { status: 'done' });
    assert.deepEqual(await successors(task), [second], 'one next task for each task, always');
  });

  test('a dropped task repeats no more, and a plain task makes none', async () => {
    const task = await create({ title: 'Dropped chore', dueOn: plusDays(today(), 1), repeat: { unit: 'day', every: 1 } });
    await patch(task, { status: 'done', dropped: true });
    assert.deepEqual(await successors(task), []);
    const plain = await create({ title: 'Plain chore', dueOn: plusDays(today(), 1) });
    await patch(plain, { status: 'done' });
    assert.deepEqual(await successors(plain), []);
  });

  test('the next task is a task of its own: no parent, no subtasks, no prerequisites', async () => {
    const parent = await create({ title: 'Parent chore', dueOn: plusDays(today(), 1) });
    const sub = await create({ title: 'Sub chore', dueOn: plusDays(today(), 1), repeat: { unit: 'day', every: 1 }, parentId: parent.id });
    await patch(sub, { status: 'done' });
    const made = await read({ id: (await successors(sub))[0]! });
    assert.equal(made.parent, undefined, 'it is not part of the parent');
    assert.equal(made.prerequisites.length, 0);
  });

  test('the project export carries the rule, the due day and where the next task came from', async () => {
    const task = await create({ title: 'Exported chore', dueOn: '2027-03-03', repeat: { unit: 'month', every: 1, monthDay: 3 } });
    await patch(task, { status: 'done' });
    const [madeId] = await successors(task);
    const exported = expectStatus(await ada.browser.request('GET', projectExportPath(place.id)), 200) as { work: { id: string; dueOn: string | null; repeat: TaskRepeat | null; repeatsFrom: string | null }[] };
    const rows = new Map(exported.work.map((row) => [row.id, row]));
    assert.deepEqual([rows.get(task.id)?.dueOn, rows.get(task.id)?.repeat, rows.get(task.id)?.repeatsFrom], ['2027-03-03', { unit: 'month', every: 1, monthDay: 3 }, null]);
    assert.deepEqual([rows.get(madeId!)?.dueOn, rows.get(madeId!)?.repeatsFrom], ['2027-04-03', task.id]);
  });
});
