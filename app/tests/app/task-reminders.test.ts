import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, beforeEach, describe, test } from 'node:test';
import { REMINDER_LATER_HOURS, reminderChoices, taskReminderPath, type InboxItem, type InboxResponse, type NeedsYouItem, type NeedsYouResponse, type NotificationPreferences, type Project,
  type TaskReminderResponse, type Workspace, type WorkItem } from '@flux/contracts';
import { taskReminderRows } from '@flux/db';
import { fireDueReminders } from '../../apps/worker/src/work-reminders/index.js';
import { db, pool } from './support/db.js';
import { addMember, expectStatus, grant, person, project as createProject, removeFromSpace, workspace, type Person } from './support/people.js';
import { decryptPush, recordedPushes, subscribe, waitFor, type TestSubscription } from './support/push.js';

// A person's own reminder on a task (C-94, #1697, migration 0126). It is theirs alone, fires once into their Inbox and as a push, and the worker's tick
// survives a restart, a double fire and a clock change. The tests move the clock by giving the tick the moment "now" is.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ahead = (ms: number) => new Date(Date.now() + ms);
const queue = async (someone: Person) => expectStatus(await someone.browser.request('GET', '/api/v1/needs-you'), 200) as NeedsYouResponse;
const inbox = async (someone: Person) => expectStatus(await someone.browser.request('GET', '/api/v1/inbox'), 200) as InboxResponse;
const reminderItems = (response: NeedsYouResponse) => response.items.filter((item) => item.kind === 'reminder');
const reminderNotes = async (someone: Person) => (await inbox(someone)).items.filter((item) => item.reason === 'reminder');

describe('the time of a reminder on the person\'s own clock', () => {
  test('Tomorrow, Later today and Next Monday follow the person\'s zone through a change to summer time', () => {
    // Saturday 28 March 2026, 21:00 in Warsaw (20:00 UTC): the clocks go forward that night, so Sunday 9:00 is 07:00 UTC, not 08:00.
    const warsaw = reminderChoices(new Date('2026-03-28T20:00:00Z'), 'Europe/Warsaw', '2026-03-30');
    assert.deepEqual(warsaw.map((choice) => [choice.id, choice.at]), [
      ['tomorrow', '2026-03-29T07:00:00.000Z'], ['day_before_due', '2026-03-29T07:00:00.000Z'], ['next_monday', '2026-03-30T07:00:00.000Z']], 'Later today (18:00) has passed');
    assert.deepEqual(warsaw.map((choice) => choice.clock), ['9:00', '9:00', '9:00']);
    // Saturday 7 March 2026, 07:00 in New York (12:00 UTC): summer time starts the next morning.
    const york = reminderChoices(new Date('2026-03-07T12:00:00Z'), 'America/New_York', null);
    assert.deepEqual(york.map((choice) => [choice.id, choice.clock, choice.at]), [['later_today', '18:00', '2026-03-07T23:00:00.000Z'], ['tomorrow', '9:00', '2026-03-08T13:00:00.000Z'],
      ['next_monday', '9:00', '2026-03-09T13:00:00.000Z']]);
    // The same instant is a different day in a different zone: 23:30 UTC is already Sunday in Warsaw and still Saturday in Honolulu.
    const late = new Date('2026-03-28T23:30:00Z');
    assert.equal(reminderChoices(late, 'Europe/Warsaw', null).find((choice) => choice.id === 'tomorrow')?.at, '2026-03-30T07:00:00.000Z');
    assert.equal(reminderChoices(late, 'Pacific/Honolulu', null).find((choice) => choice.id === 'tomorrow')?.at, '2026-03-29T19:00:00.000Z');
    // The day before it is due is offered only while it is ahead; a Monday is always the next one.
    assert.equal(reminderChoices(new Date('2026-03-28T20:00:00Z'), 'Europe/Warsaw', '2026-03-28').some((choice) => choice.id === 'day_before_due'), false);
    assert.equal(reminderChoices(new Date('2026-03-30T08:00:00Z'), 'Europe/Warsaw', null).find((choice) => choice.id === 'next_monday')?.at, '2026-04-06T07:00:00.000Z', 'on a Monday: next week');
    // The night the clocks go back (25 October): 9:00 the next day is 08:00 UTC again.
    assert.equal(reminderChoices(new Date('2026-10-24T20:00:00Z'), 'Europe/Warsaw', null).find((choice) => choice.id === 'tomorrow')?.at, '2026-10-25T08:00:00.000Z');
  });
});

describe('a reminder on a task', () => {
  let ada: Person; let kai: Person; let outsider: Person; let ws: Workspace; let place: Project;
  const tag = randomUUID().slice(0, 6);
  const create = async (body: Record<string, unknown>) => expectStatus(await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body }), 201) as WorkItem;
  const put = (someone: Person, task: Pick<WorkItem, 'id'>, at: Date | string) => someone.browser.request('PUT', taskReminderPath(task.id), { body: { at: typeof at === 'string' ? at : at.toISOString() } });
  const get = async (someone: Person, task: Pick<WorkItem, 'id'>) => (expectStatus(await someone.browser.request('GET', taskReminderPath(task.id)), 200) as TaskReminderResponse).reminder;
  const rows = async (task: Pick<WorkItem, 'id'>) => (await pool.query('SELECT user_id FROM task_reminders WHERE work_id = $1', [task.id])).rowCount;
  const failure = (value: unknown) => (value as { code: string }).code;
  const itemOf = async (someone: Person, task: Pick<WorkItem, 'id'>) => waitFor(async () => reminderItems(await queue(someone)).find((item) => item.reminder?.workId === task.id), 'the reminder item');

  // Each test starts with no reminder in the space, because a tick fires every reminder due at the moment it is given.
  beforeEach(async () => { await pool.query('DELETE FROM task_reminders WHERE project_id = $1', [place.id]); });

  before(async () => {
    [ada, kai, outsider] = await Promise.all([`rm-ada${tag}`, `rm-kai${tag}`, `rm-out${tag}`].map(person));
    ws = await workspace(ada, 'Reminder space');
    for (const someone of [kai, outsider]) await addMember(ada, ws.id, someone, 'member');
    place = await createProject(ada, ws.id, 'Reminder project', 'restricted');
    await grant(ada, place.id, kai, 'contributor');
  });

  test('is set, read, moved and cleared by its person; nobody else sees it', async () => {
    const task = await create({ title: 'Calibrate the soil probes' });
    assert.equal(await get(ada, task), null);
    const at = ahead(DAY);
    const set = await put(ada, task, at);
    assert.equal(set.status, 200);
    assert.deepEqual((set.json as TaskReminderResponse).reminder, { at: at.toISOString() });
    assert.deepEqual(await get(ada, task), { at: at.toISOString() });
    assert.equal(await get(kai, task), null, 'Kai reads the same task and sees no reminder of Ada\'s');
    assert.equal((await put(kai, task, ahead(2 * DAY))).status, 200, 'a person who reads the task may set their own');
    assert.deepEqual(await get(ada, task), { at: at.toISOString() }, 'Kai\'s reminder moved nothing of Ada\'s');
    const moved = ahead(3 * DAY);
    await put(ada, task, moved);
    assert.deepEqual(await get(ada, task), { at: moved.toISOString() });
    assert.equal(await rows(task), 2, 'one for each person and task');
    assert.equal((await ada.browser.request('DELETE', taskReminderPath(task.id))).status, 200);
    assert.equal(await get(ada, task), null);
    assert.ok(await get(kai, task), 'Kai\'s stays');
    assert.equal(await rows(task), 1);
    assert.equal('reminder' in (expectStatus(await ada.browser.request('GET', `/api/v1/work/${task.id}`), 200) as object), false, 'the task itself carries no reminder: it is shared');
  });

  test('is a moment ahead with its offset; a person without the task has no reminder on it', async () => {
    const task = await create({ title: 'Strict reminder' });
    for (const [at, code] of [[ahead(-HOUR), 'REMINDER_IN_THE_PAST'], [ahead(10_000), 'REMINDER_IN_THE_PAST'], [ahead(400 * DAY), 'REMINDER_TOO_FAR'], ['2027-01-01T09:00:00', 'INVALID_REMINDER'],
      ['tomorrow', 'INVALID_REMINDER'], ['', 'INVALID_REMINDER']] as const) {
      const refused = await put(ada, task, at);
      assert.deepEqual([refused.status, failure(refused.json)], [400, code], String(at));
    }
    assert.equal((await ada.browser.request('PUT', taskReminderPath(task.id), { body: {} })).status, 400);
    assert.equal(await rows(task), 0, 'a refusal sets nothing');
    const withOffset = new Date(Date.now() + DAY);
    const local = `${new Date(withOffset.getTime() + HOUR).toISOString().slice(0, 19)}+01:00`;
    assert.equal((await put(ada, task, local)).status, 200, 'a moment with an offset is the same instant');
    assert.equal((await get(ada, task))!.at.slice(0, 19), withOffset.toISOString().slice(0, 19));
    for (const call of [put(outsider, task, ahead(DAY)), outsider.browser.request('GET', taskReminderPath(task.id)), outsider.browser.request('DELETE', taskReminderPath(task.id))]) assert.equal((await call).status, 404);
  });

  test('comes due as one Inbox item for its person alone: the task\'s number and title, its state as it is now, never grouped', async () => {
    const task = await create({ title: 'Wire the pump', dueOn: '2026-12-04', status: 'in_progress', owners: [{ kind: 'human', id: ada.id }] });
    const other = await create({ title: 'Check the valve' });
    const due = ahead(DAY);
    await put(ada, task, due);
    await put(ada, other, ahead(DAY + HOUR));
    await put(kai, task, ahead(DAY + 2 * HOUR));
    assert.deepEqual(reminderItems(await queue(ada)), [], 'nothing before the moment');
    const fired = await fireDueReminders(db, new Date(due.getTime() + 30 * 60_000));
    assert.deepEqual(fired, { fired: 1, dropped: 0 }, 'only Ada\'s first one is due');
    const item = await itemOf(ada, task);
    assert.equal(item.kind, 'reminder');
    assert.equal(item.title, `#${task.number} Wire the pump`);
    assert.deepEqual(item.reminder, { workId: task.id, number: task.number, status: 'in_progress', dueOn: '2026-12-04' });
    assert.equal(item.url, `/projects/${place.id}/tasks?open=work:${task.id}`);
    assert.equal(item.project?.name, 'Reminder project');
    assert.equal(reminderItems(await queue(kai)).length, 0, 'Kai\'s own comes later and Ada\'s is not his');
    const notes = (await reminderNotes(ada)).filter((note) => note.title.includes('Wire the pump'));
    assert.deepEqual(notes.map((note) => note.title), [`Reminder · #${task.number} Wire the pump`]);
    // A second reminder of Ada's is a notification of its own: nothing is grouped.
    await fireDueReminders(db, new Date(due.getTime() + 90 * 60_000));
    await itemOf(ada, other);
    assert.equal((await reminderNotes(ada)).length >= 2, true);
    assert.equal(new Set((await reminderNotes(ada)).map((note) => note.id)).size, (await reminderNotes(ada)).length);
    assert.equal(await get(ada, task), null, 'a reminder that came is gone');
    // Done on the item puts it away and changes nothing of the task.
    const done = expectStatus(await ada.browser.request('POST', `/api/v1/needs-you/${encodeURIComponent(item.key)}`, { body: { action: 'done' } }), 200) as { state: string };
    assert.equal(done.state, 'done');
    assert.equal(reminderItems(await queue(ada)).some((entry) => entry.key === item.key), false);
    assert.equal((expectStatus(await ada.browser.request('GET', `/api/v1/work/${task.id}`), 200) as WorkItem).status, 'in_progress', 'the task is as it was');
  });

  test('survives a restart: a tick that dies hands the reminder back, a tick that finds it late fires it once', async () => {
    const task = await create({ title: 'Survive a restart' });
    await put(ada, task, ahead(DAY));
    const due = ahead(2 * DAY);
    await assert.rejects(db.transaction(async (tx) => {
      const taken = await taskReminderRows(tx as never).takeDue(due);
      assert.equal(taken?.workId, task.id);
      throw new Error('the worker is killed here');
    }), /killed/);
    assert.equal(await rows(task), 1, 'the reminder is still there: it was only taken, never fired');
    assert.deepEqual(await fireDueReminders(db, due), { fired: 1, dropped: 0 }, 'the next tick, long after its time, fires it');
    assert.deepEqual(await fireDueReminders(db, due), { fired: 0, dropped: 0 }, 'and nothing again');
    await itemOf(ada, task);
    assert.equal((await reminderNotes(ada)).filter((note) => note.title.includes('Survive a restart')).length, 1, 'one notification');
  });

  test('fires once when two workers tick together, and a clock set back fires nothing twice', async () => {
    const task = await create({ title: 'Two workers' });
    const when = ahead(DAY);
    await put(ada, task, when);
    assert.deepEqual(await fireDueReminders(db, new Date(when.getTime() - 3 * HOUR)), { fired: 0, dropped: 0 }, 'a clock that says it is earlier fires nothing');
    assert.equal(await rows(task), 1);
    const totals = await Promise.all([fireDueReminders(db, new Date(when.getTime() + 1000)), fireDueReminders(db, new Date(when.getTime() + 1000)), fireDueReminders(db, new Date(when.getTime() + 2000))]);
    assert.equal(totals.reduce((sum, result) => sum + result.fired, 0), 1, 'three ticks at once: one reminder fires once');
    assert.deepEqual(await fireDueReminders(db, new Date(when.getTime() - DAY)), { fired: 0, dropped: 0 }, 'the clock goes back: nothing');
    assert.deepEqual(await fireDueReminders(db, new Date(when.getTime() + DAY)), { fired: 0, dropped: 0 }, 'and forward again: nothing more');
    await itemOf(ada, task);
    assert.equal((await reminderNotes(ada)).filter((note) => note.title.includes('Two workers')).length, 1);
    const events = await pool.query("SELECT count(*)::int AS n FROM events WHERE kind = 'project.task_reminder_due.v1' AND data->>'workId' = $1", [task.id]);
    assert.equal(events.rows[0].n, 1, 'one event, so one push');
  });

  test('on a finished task it still comes and says Done; on a task that no longer exists it is gone', async () => {
    const task = await create({ title: 'Finished before its time' });
    await put(ada, task, ahead(DAY));
    expectStatus(await ada.browser.request('PATCH', `/api/v1/work/${task.id}`, { body: { status: 'done' }, headers: { 'If-Match': `"${task.version}"` } }), 200);
    await fireDueReminders(db, ahead(2 * DAY));
    const item = await itemOf(ada, task);
    assert.equal(item.reminder?.status, 'done');
    const gone = await create({ title: 'Deleted with its space' });
    await put(ada, gone, ahead(DAY));
    await pool.query('DELETE FROM project_work_items WHERE id = $1', [gone.id]);
    assert.equal(await rows(gone), 0, 'a deleted task takes its reminders');
  });

  test('is dropped when its person can no longer read the task', async () => {
    const task = await create({ title: 'Lost access' });
    await put(kai, task, ahead(DAY));
    await removeFromSpace(ada, place.id, kai);
    const result = await fireDueReminders(db, ahead(2 * DAY));
    assert.equal(result.dropped >= 1, true, JSON.stringify(result));
    assert.equal(await rows(task), 0, 'the reminder is gone');
    assert.equal(reminderItems(await queue(kai)).some((item) => item.reminder?.workId === task.id), false);
    assert.equal((await reminderNotes(kai)).some((note) => note.title.includes('Lost access')), false, 'and nothing was sent');
    await grant(ada, place.id, kai, 'contributor');
  });

  test('"Remind me later" sets it again three hours ahead and puts the item away; only a reminder has it', async () => {
    const task = await create({ title: 'Later please', status: 'blocked', blocker: 'Waiting for parts' });
    await put(ada, task, ahead(DAY));
    await fireDueReminders(db, ahead(2 * DAY));
    const item = await itemOf(ada, task);
    const before = Date.now();
    const later = expectStatus(await ada.browser.request('POST', `/api/v1/needs-you/${encodeURIComponent(item.key)}`, { body: { action: 'remind_later' } }), 200) as { state: string };
    assert.equal(later.state, 'done');
    const reminder = await get(ada, task);
    const delay = Date.parse(reminder!.at) - before;
    assert.equal(Math.abs(delay - REMINDER_LATER_HOURS * HOUR) < 60_000, true, `${delay}`);
    assert.equal(reminderItems(await queue(ada)).some((entry) => entry.key === item.key), false);
    assert.equal((expectStatus(await ada.browser.request('GET', `/api/v1/work/${task.id}`), 200) as WorkItem).status, 'blocked', 'the task is not changed');
    // It comes again, as a new item.
    await fireDueReminders(db, ahead(DAY));
    const again = await waitFor(async () => reminderItems(await queue(ada)).find((entry) => entry.reminder?.workId === task.id && entry.key !== item.key), 'the reminder again');
    assert.notEqual(again.key, item.key);
    const ordinary = await create({ title: 'Given to Ada', owners: [{ kind: 'human', id: ada.id }] });
    const mine = (await queue(ada)).items.find((entry: NeedsYouItem) => entry.kind !== 'reminder' && entry.task?.workId === ordinary.id);
    if (mine) assert.equal((await ada.browser.request('POST', `/api/v1/needs-you/${encodeURIComponent(mine.key)}`, { body: { action: 'remind_later' } })).status, 400);
  });
});

describe('a reminder is pushed like any other Inbox item', () => {
  let ada: Person; let ws: Workspace; let place: Project; let subscription: TestSubscription;
  const tag = randomUUID().slice(0, 6);
  const received = async () => (await recordedPushes(subscription.mockId)).filter((push) => push.status === 201)
    .map((push) => JSON.parse(decryptPush(Buffer.from(push.bodyBase64, 'base64'), subscription)) as { title: string; body?: string; url?: string });
  const remind = async (title: string) => {
    const task = expectStatus(await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title } }), 201) as WorkItem;
    expectStatus(await ada.browser.request('PUT', taskReminderPath(task.id), { body: { at: ahead(DAY).toISOString() } }), 200);
    await fireDueReminders(db, ahead(2 * DAY));
    return task;
  };

  before(async () => {
    ada = await person(`rm-push${tag}`);
    ws = await workspace(ada, 'Reminder push space');
    place = await createProject(ada, ws.id, 'Push project', 'restricted');
    subscription = (await subscribe(ada.browser)).subscription;
  });

  test('a push arrives under the default level, with the task\'s number and title', async () => {
    const task = await remind('Push me the calibration');
    const push = await waitFor(async () => (await received()).find((entry) => entry.title.includes('Push me the calibration')), 'the reminder push');
    assert.equal(push.title, `Reminder · #${task.number} Push me the calibration`);
    assert.equal(push.url, `/projects/${place.id}/tasks?open=work:${task.id}`);
  });

  test('quiet hours and the level "Nothing" keep it in the Inbox and send nothing; hidden previews say who and where only', async () => {
    const zone = 'UTC';
    const minutes = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    const clock = (value: number) => `${String(Math.floor(((value + 1440) % 1440) / 60)).padStart(2, '0')}:${String(((value + 1440) % 1440) % 60).padStart(2, '0')}`;
    expectStatus(await ada.browser.request('PATCH', '/api/v1/notification-preferences', { body: { quietHours: { enabled: true, start: clock(minutes - 30), end: clock(minutes + 90), timeZone: zone } } }), 200);
    const quiet = await remind('Quiet reminder');
    await waitFor(async () => (await inbox(ada)).items.find((item: InboxItem) => item.title.includes('Quiet reminder')), 'its Inbox item');
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal((await received()).some((entry) => entry.title.includes('Quiet reminder')), false, `quiet hours: no push for #${quiet.number}`);
    expectStatus(await ada.browser.request('PATCH', '/api/v1/notification-preferences', { body: { quietHours: { enabled: false }, level: 'nothing' } }), 200);
    await remind('Silent reminder');
    await waitFor(async () => (await inbox(ada)).items.find((item: InboxItem) => item.title.includes('Silent reminder')), 'its Inbox item');
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal((await received()).some((entry) => entry.title.includes('Silent reminder')), false, '"Nothing": the Inbox keeps it, nothing is sent');
    const level = (expectStatus(await ada.browser.request('PATCH', '/api/v1/notification-preferences', { body: { level: 'needsYou', hidePreviews: true } }), 200) as NotificationPreferences).level;
    assert.equal(level, 'needsYou');
    await remind('Private reminder');
    const hidden = await waitFor(async () => (await received()).find((entry) => !entry.title.includes('Quiet') && !entry.title.includes('Silent') && !entry.title.includes('Push me') && /reminder/i.test(entry.title)), 'the hidden push');
    assert.equal(hidden.title.includes('Private reminder'), false, 'the task\'s words are not in it');
    assert.match(hidden.title, /set a reminder in Push project/);
  });
});
