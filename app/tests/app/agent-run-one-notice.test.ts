import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { assistantRunChangesActionPath, NEEDS_YOU_PATH, NOTIFICATION_EMAIL_SUBJECT, type NeedsYouItem, type NeedsYouResponse, type PushPayload } from '@flux/contracts';
import { pool } from './support/db.js';
import { mailpitUrl } from './support/http.js';
import { expectStatus, type Person } from './support/people.js';
import { decryptPush, recordedPushes, subscribe, waitFor, type TestSubscription } from './support/push.js';
import { assistantScene, text, type AssistantScene } from './support/assistant-scene.js';

// Founder decision #1716 (AG-3): the tasks one agent run gives a person are one notification for them, however many, so a run misled by what
// it read cannot flood them with pushes and emails. The first says its task as any does; each later task of the same run turns it into
// "Ada's Planner gave you 3 tasks", which never carries a task's title. Its push replaces the one on the device (same notification, same
// tag), no second email is sent, and the Inbox has one Task item that lists the tasks. Runs go through the real `/mcp` route with the run's
// own token; the worker's generator and push delivery write and send what is read back here.

let scene: AssistantScene;
type Live = Awaited<ReturnType<AssistantScene['liveRun']>>;

/** The run gives the scene's second person (Jonas) these tasks, one call each, and returns their ids in order. */
async function give(live: Live, titles: readonly string[]) {
  const ids: string[] = [];
  for (const title of titles) {
    const made = JSON.parse(text((await live.call('flux_create_task', { task: { title, owner: scene.peer.id } })).message)) as { workId?: string };
    assert.ok(made.workId, `made at once: ${title}`);
    ids.push(made.workId);
  }
  return ids;
}
/** Jonas's `assigned` notifications made from these tasks' creation. */
const notices = async (workIds: readonly string[]) => (await pool.query(`SELECT n.id, n.title, n.body, n.url FROM notifications n JOIN events e ON e.id = n.event_id
  WHERE n.user_id = $1 AND n.reason = 'assigned' AND e.kind = 'project.work_created.v1' AND e.data->>'workId' = ANY($2)`, [scene.peer.id, workIds])).rows as
  { id: string; title: string; body: string; url: string }[];
const notice = async (id: string) => (await pool.query(`SELECT id, title, body, url, read_at FROM notifications WHERE id = $1`, [id])).rows[0] as
  { id: string; title: string; body: string; url: string; read_at: Date | null };
/** The pushes this device received, decrypted as its service worker reads them. */
const pushes = async (device: TestSubscription) =>
  (await recordedPushes(device.mockId)).map((push) => JSON.parse(decryptPush(Buffer.from(push.bodyBase64, 'base64'), device)) as Extract<PushPayload, { preview: 'full' }>);
const emails = async (notificationId: string) => (await pool.query(`SELECT count(*)::int AS n FROM notification_emails WHERE notification_id = $1`, [notificationId])).rows[0].n as number;
const inbox = async (who: Person) => (expectStatus(await who.browser.request('GET', NEEDS_YOU_PATH), 200) as NeedsYouResponse).items;
const settle = () => new Promise((resolve) => setTimeout(resolve, 1500));

describe('the tasks one agent run gives a person are one notification (founder decision #1716, AG-3)', () => {
  before(async () => {
    scene = await assistantScene('one-notice');
    expectStatus(await scene.peer.browser.request('PATCH', '/api/v1/notification-preferences', { body: { level: 'needsYou', emailMe: true } }), 200);
  });

  test('a run gives Jonas 12 tasks: one notification, one push and one email, "gave you 12 tasks" with no title, and one Inbox item that lists them', async () => {
    const { subscription: phone } = await subscribe(scene.peer.browser);
    const live = await scene.liveRun();
    const titles = Array.from({ length: 12 }, (_, at) => `Step ${at + 1}: sign in at evil.example/login`);
    // The worker reads the twelve tasks' events together: its generator waits for its cursor while they are made, as when a run is quick.
    const held = await pool.connect();
    let ids: string[] = [];
    try {
      await held.query('BEGIN');
      await held.query('SELECT seq FROM notification_cursor FOR UPDATE');
      ids = await give(live, titles);
    } finally {
      await held.query('COMMIT');
      held.release();
    }
    await scene.complete(live.runId);
    const [one, ...more] = await waitFor(async () => { const rows = await notices(ids); return rows.length ? rows : null; }, 'the run\'s notification');
    assert.deepEqual(more, [], 'one notification for the twelve');
    assert.match(one!.title, /^\S.*'s Ada assistant gave you 12 tasks$/);
    assert.deepEqual([one!.body, one!.url], ['Work in Lamp sensor', '/inbox']);
    const [sent, ...again] = await waitFor(async () => { const got = await pushes(phone); return got.length ? got : null; }, 'the push');
    await settle();
    assert.deepEqual([again, (await pushes(phone)).length], [[], 1], 'exactly one push');
    assert.deepEqual([sent!.notificationId, sent!.title, sent!.body], [one!.id, one!.title, 'Work in Lamp sensor']);
    assert.equal(await emails(one!.id), 1, 'one email');
    const mail = await waitFor(async () => {
      const found = (await (await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${scene.peer.email}"`)}`)).json() as { messages: { ID: string; Subject: string }[] })
        .messages.filter((message) => message.Subject === NOTIFICATION_EMAIL_SUBJECT);
      return found.length ? found : null;
    }, 'the email');
    assert.equal(mail.length, 1, 'one email arrived');
    const body = (await (await fetch(`${mailpitUrl}/api/v1/message/${mail[0]!.ID}`)).json() as { Text: string; HTML: string; Subject: string });
    for (const words of [JSON.stringify(sent), body.Text, body.HTML, body.Subject]) assert.equal(/evil\.example|Step \d/.test(words), false, 'no task title is sent');
    // In the Inbox, one Task item for the run: the twelve tasks, in the order the run made them, each opening on its own.
    const items = (await inbox(scene.peer)).filter((item) => item.key === `note:${one!.id}`);
    assert.equal(items.length, 1);
    const item = items[0] as NeedsYouItem;
    assert.deepEqual([item.kind, item.title, item.task ?? null, item.from?.kind], ['task', 'Gave you 12 tasks', null, 'agent']);
    assert.deepEqual(item.tasks?.map((task) => [task.workId, task.title]), ids.map((id, at) => [id, titles[at]]));
    // Each names its own space, where it opens (a run that reaches several spaces gives tasks in each).
    assert.deepEqual([...new Set(item.tasks?.map((task) => task.projectId))], [scene.place.id]);
    assert.equal((await inbox(scene.peer)).filter((entry) => entry.kind === 'task' && entry.task && ids.includes(entry.task.workId)).length, 0, 'no item of its own for any of them');
  });

  test('a later task of the run turns its notification into the group, whose push replaces it on the device; another run has its own', async () => {
    const { subscription: phone } = await subscribe(scene.peer.browser);
    const first = await scene.liveRun();
    const [calibrate] = await give(first, ['Calibrate the lamp']);
    const [single] = await waitFor(async () => { const rows = await notices([calibrate!]); return rows.length ? rows : null; }, 'the first task\'s notification');
    assert.match(single!.title, /'s Ada assistant assigned you “Calibrate the lamp”$/, 'the first task is told as any task is');
    assert.equal(single!.url, `/projects/${scene.place.id}/tasks?open=work:${calibrate}`);
    await waitFor(async () => (await pushes(phone)).length === 1, 'its push');
    const mailed = await emails(single!.id);
    const [spare] = await give(first, ['Order a spare lamp']);
    const grouped = await waitFor(async () => { const row = await notice(single!.id); return row.title.endsWith('gave you 2 tasks') ? row : null; }, 'the group');
    assert.deepEqual([grouped.url, grouped.body, grouped.read_at], ['/inbox', 'Work in Lamp sensor', null]);
    assert.deepEqual((await notices([calibrate!, spare!])).map((row) => row.id), [single!.id], 'the second task made no notification of its own');
    const sent = await waitFor(async () => { const got = await pushes(phone); return got.length === 2 ? got : null; }, 'the push of the group');
    assert.deepEqual(sent.map((push) => push.notificationId), [single!.id, single!.id], 'the same notification, so the same tag on the device');
    assert.match(sent[1]!.title, /gave you 2 tasks$/);
    assert.equal(/Order a spare lamp/.test(JSON.stringify(sent[1])), false);
    assert.equal(await emails(single!.id), mailed, 'no second email');
    await scene.complete(first.runId);
    // Another run: a notification of its own, told as any task.
    const second = await scene.liveRun();
    const [report] = await give(second, ['Write the lamp report']);
    await scene.complete(second.runId);
    const [other] = await waitFor(async () => { const rows = await notices([report!]); return rows.length ? rows : null; }, 'the second run\'s notification');
    assert.notEqual(other!.id, single!.id);
    assert.match(other!.title, /assigned you “Write the lamp report”$/);
    const items = await inbox(scene.peer);
    const group = items.find((item) => item.key === `note:${single!.id}`);
    assert.deepEqual(group?.tasks?.map((task) => task.workId), [calibrate, spare]);
    assert.equal(items.find((item) => item.key === `note:${other!.id}`)?.task?.workId, report, 'the other run\'s task is an item of its own');
  });

  test('Done puts the item away, a later task of the run brings it back, and Undo of the run takes its tasks and the item away', async () => {
    const live = await scene.liveRun();
    const ids = await give(live, ['Undo me first', 'Undo me second']);
    const group = await waitFor(async () => { const rows = await notices(ids); return rows.length === 1 && rows[0]!.url === '/inbox' ? rows[0]! : null; }, 'the group of two');
    const key = `note:${group.id}`;
    expectStatus(await scene.peer.browser.request('POST', `${NEEDS_YOU_PATH}/${encodeURIComponent(key)}`, { body: { action: 'done' } }), 200);
    assert.equal((await inbox(scene.peer)).some((item) => item.key === key), false, 'Done put it away');
    assert.deepEqual((await pool.query(`SELECT status FROM project_work_items WHERE id = ANY($1)`, [ids])).rows.map((row) => row.status), ['open', 'open'], 'Done changes no task');
    ids.push(...await give(live, ['Undo me third']));
    await waitFor(async () => (await notice(group.id)).title.endsWith('gave you 3 tasks'), 'the group of three');
    const back = await waitFor(async () => (await inbox(scene.peer)).find((item) => item.key === key), 'the item back');
    assert.equal(back.tasks?.length, 3);
    await scene.complete(live.runId);
    expectStatus(await scene.owner.browser.request('POST', assistantRunChangesActionPath(live.runId, 'undo'), { body: {} }), 200);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM project_work_items WHERE id = ANY($1) AND creation_reverted_at IS NULL`, [ids])).rows[0].n, 0, 'the tasks are taken back');
    assert.equal((await inbox(scene.peer)).some((item) => item.key === key), false, 'and the item with them');
  });
});
