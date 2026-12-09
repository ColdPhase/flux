import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, beforeEach, describe, test } from 'node:test';
import { agentConnectionPath, assistantRunChangesActionPath, NEEDS_YOU_PATH, NOTIFICATION_EMAIL_SUBJECT, type NeedsYouItem, type NeedsYouResponse,
  type PushPayload } from '@flux/contracts';
import { pool } from './support/db.js';
import { mailpitUrl } from './support/http.js';
import { toolValue } from './support/mcp.js';
import { agentConnection } from './support/mcp-actions.js';
import { expectStatus, type Person } from './support/people.js';
import { decryptPush, recordedPushes, subscribe, waitFor, type TestSubscription } from './support/push.js';
import { assistantScene, text, type AssistantScene } from './support/assistant-scene.js';

// Founder decision #1716 (Hubert, 2026-12-08, AG-3, C-18): the tasks one giver gives a person within 10 minutes of the first are one
// notification for them, however many, so an agent or a local client misled by what it read cannot flood them with pushes and emails. A
// giver is one agent: the owner's server agent, and the agent behind their local client's connection, are two. The first task says itself
// as any does; each later one in the 10 minutes, from any run or client action, turns it into "Ada's Planner gave you 3 tasks", which never
// carries a task's title. Its push replaces the one on the device (same notification, same tag), no second email is sent, and the Inbox has
// one Task item that lists the tasks. A task after the 10 minutes starts a new notification. Runs and the client go through the real `/mcp`
// route with their own tokens; the worker's generator and push delivery write and send what is read back here. The 10 minutes are counted
// by the tasks' creation events: a test moves those back to pass them.
//
// Founder decision #1727 (Hubert, 2026-12-08): the same rule for the tasks one giver makes wait for a person ("is waiting for you", #550), a
// group of its own beside the given tasks: "Ada's Claude Code is waiting for you on 3 tasks", with neither the agent's blocker sentence nor
// a task's title; each task keeps its own item, and its sentence, in the Inbox. The second suite below checks it.

let scene: AssistantScene;
type Live = Awaited<ReturnType<AssistantScene['liveRun']>>;

/** The run gives the scene's second person (Jonas) these tasks, one call each, and returns their ids in order. */
async function give(live: Live, titles: readonly string[]) {
  const ids: string[] = [];
  for (const title of titles) {
    const made = JSON.parse(text((await live.call('flux_create_task', { task: { title, owners: [scene.peer.id] } })).message)) as { workId?: string };
    assert.ok(made.workId, `made at once: ${title}`);
    ids.push(made.workId);
  }
  return ids;
}
/** Jonas's `assigned` notifications made from these tasks' creation. */
const notices = async (workIds: readonly string[]) => (await pool.query(`SELECT n.id, n.title, n.body, n.url FROM notifications n JOIN events e ON e.id = n.event_id
  WHERE n.user_id = $1 AND n.reason = 'assigned' AND e.kind = 'project.work_created.v1' AND e.data->>'workId' = ANY($2) ORDER BY e.created_at`, [scene.peer.id, workIds])).rows as
  { id: string; title: string; body: string; url: string }[];
const notice = async (id: string) => (await pool.query(`SELECT id, title, body, url, read_at FROM notifications WHERE id = $1`, [id])).rows[0] as
  { id: string; title: string; body: string; url: string; read_at: Date | null };
/** The pushes this device received, decrypted as its service worker reads them. */
const pushes = async (device: TestSubscription) =>
  (await recordedPushes(device.mockId)).map((push) => JSON.parse(decryptPush(Buffer.from(push.bodyBase64, 'base64'), device)) as Extract<PushPayload, { preview: 'full' }>);
const emails = async (notificationId: string) => (await pool.query(`SELECT count(*)::int AS n FROM notification_emails WHERE notification_id = $1`, [notificationId])).rows[0].n as number;
const inbox = async (who: Person) => (expectStatus(await who.browser.request('GET', NEEDS_YOU_PATH), 200) as NeedsYouResponse).items;
const settle = () => new Promise((resolve) => setTimeout(resolve, 1500));
/** The tasks made in the scene so far were made `minutes` earlier: their 10 minutes pass (by their creation events). */
const age = (minutes: number) => pool.query(`UPDATE events SET created_at = created_at - make_interval(mins => $2) WHERE workspace_id = $1
  AND kind IN ('project.work_created.v1', 'project.work_updated.v1')`, [scene.ws.id, minutes]);
const undoRun = async (runId: string) => {
  await scene.complete(runId);
  expectStatus(await scene.owner.browser.request('POST', assistantRunChangesActionPath(runId, 'undo'), { body: {} }), 200);
};

describe('the tasks one giver gives a person in 10 minutes are one notification (founder decision #1716, AG-3, C-18)', () => {
  before(async () => {
    scene = await assistantScene('one-notice');
    expectStatus(await scene.peer.browser.request('PATCH', '/api/v1/notification-preferences', { body: { level: 'needsYou', emailMe: true } }), 200);
  });
  // Each test starts with no 10 minutes open: what earlier tests gave is long ago.
  beforeEach(() => age(60));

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
    // In the Inbox, one Task item: the twelve tasks, in the order they were made, each opening on its own in its space.
    const items = (await inbox(scene.peer)).filter((item) => item.key === `note:${one!.id}`);
    assert.equal(items.length, 1);
    const item = items[0] as NeedsYouItem;
    assert.deepEqual([item.kind, item.title, item.task ?? null, item.from?.kind], ['task', 'Gave you 12 tasks', null, 'agent']);
    assert.deepEqual(item.tasks?.map((task) => [task.workId, task.projectId, task.title]), ids.map((id, at) => [id, scene.place.id, titles[at]]));
    assert.equal((await inbox(scene.peer)).filter((entry) => entry.kind === 'task' && entry.task && ids.includes(entry.task.workId)).length, 0, 'no item of its own for any of them');
  });

  test('a later task turns the notification into the group, whose push replaces it; a second run within the 10 minutes joins it, and Undo of each run takes back only its own', async () => {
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
    // Another run of the same agent, a few minutes later: the same giver within the 10 minutes, so the same notification.
    await age(4);
    const second = await scene.liveRun();
    const [report] = await give(second, ['Write the lamp report']);
    await scene.complete(second.runId);
    await waitFor(async () => (await notice(single!.id)).title.endsWith('gave you 3 tasks'), 'the group of three');
    assert.deepEqual((await notices([calibrate!, spare!, report!])).map((row) => row.id), [single!.id], 'no second notification');
    await waitFor(async () => (await pushes(phone)).length === 3, 'its push');
    assert.deepEqual((await pushes(phone)).map((push) => push.notificationId), [single!.id, single!.id, single!.id]);
    assert.equal(await emails(single!.id), mailed, 'still one email');
    const key = `note:${single!.id}`;
    assert.deepEqual((await inbox(scene.peer)).find((item) => item.key === key)?.tasks?.map((task) => task.workId), [calibrate, spare, report]);
    // Undo stays one run's: the first run's two tasks leave the item, the second run's stays; with it undone too, the item leaves.
    await undoRun(first.runId);
    const left = (await inbox(scene.peer)).find((item) => item.key === key);
    assert.deepEqual([left?.title, left?.tasks?.map((task) => task.workId)], ['Gave you a task', [report]]);
    await undoRun(second.runId);
    assert.equal((await inbox(scene.peer)).some((item) => item.key === key), false, 'no task left, no item');
  });

  test('a task 11 minutes after the first starts a new notification, told as any task', async () => {
    const live = await scene.liveRun();
    const [early] = await give(live, ['Sweep the bench']);
    const [first] = await waitFor(async () => { const rows = await notices([early!]); return rows.length ? rows : null; }, 'the first notification');
    await age(11);
    const [late] = await give(live, ['Sweep the bench again']);
    await scene.complete(live.runId);
    const [, next] = await waitFor(async () => { const rows = await notices([early!, late!]); return rows.length === 2 ? rows : null; }, 'a second notification');
    assert.notEqual(next!.id, first!.id);
    assert.match(next!.title, /assigned you “Sweep the bench again”$/);
    assert.match((await notice(first!.id)).title, /assigned you “Sweep the bench”$/, 'the first is left as it was');
  });

  test('a local client\'s tasks to Jonas are one notification of their own: the owner\'s agent and their client are two givers, and Undo of one client action takes back its task alone', async () => {
    const clientAgent = (expectStatus(await scene.owner.browser.request('POST', `/api/v1/workspaces/${scene.ws.id}/agents`, { body: { name: 'Claude Code', owner: 'self' } }), 201) as { id: string }).id;
    const client = await agentConnection(pool, scene.owner.browser, clientAgent, [scene.place.id], 'claude_code');
    expectStatus(await scene.owner.browser.request('PATCH', agentConnectionPath(client.connectionId), { body: { mayDo: 'act' } }), 200);
    const fromClient = async (title: string) => String(toolValue(await client.tool('flux_create_task',
      { projectId: scene.place.id, clientCommandId: randomUUID(), task: { title, owners: [scene.peer.id] } })).workId);
    const solder = await fromClient('Solder the probe leads');
    const live = await scene.liveRun();
    const [label] = await give(live, ['Label the drawers']);
    await scene.complete(live.runId);
    const coat = await fromClient('Coat the probe leads');
    const [ofClient] = await waitFor(async () => { const rows = await notices([solder, coat]); return rows.length && rows[0]!.title.endsWith('gave you 2 tasks') ? rows : null; },
      'the client\'s group');
    assert.match(ofClient!.title, /^\S.*'s Claude Code gave you 2 tasks$/, 'named as the client\'s agent is everywhere');
    assert.deepEqual((await notices([solder, coat])).map((row) => row.id), [ofClient!.id], 'the client\'s second task joined');
    const [ofAgent] = await notices([label!]);
    assert.notEqual(ofAgent!.id, ofClient!.id, 'the agent is another giver');
    assert.match(ofAgent!.title, /'s Ada assistant assigned you “Label the drawers”$/);
    const key = `note:${ofClient!.id}`;
    assert.deepEqual((await inbox(scene.peer)).find((item) => item.key === key)?.tasks?.map((task) => task.workId), [solder, coat]);
    // A client's Undo is one change: the first task leaves the item, the other stays.
    const [change] = (await pool.query(`SELECT id FROM assistant_changes WHERE connection_id = $1 AND scope_id = $2`, [client.connectionId, solder])).rows as { id: string }[];
    expectStatus(await scene.owner.browser.request('POST', assistantRunChangesActionPath(change!.id, 'undo'), { body: {} }), 200);
    assert.deepEqual((await inbox(scene.peer)).find((item) => item.key === key)?.tasks?.map((task) => task.workId), [coat]);
  });

  test('tasks committed in the opposite order to the one they started in are still one notification, listed whole', async () => {
    // Creations at once are committed in any order, and an event takes the time its transaction started: the one the generator reads first
    // can have the latest time. The first task's event is made the latest here, with the worker's generator held while the tasks are made.
    const live = await scene.liveRun();
    const held = await pool.connect();
    let ids: string[] = [];
    try {
      await held.query('BEGIN');
      await held.query('SELECT seq FROM notification_cursor FOR UPDATE');
      ids = await give(live, ['Rinse the beakers', 'Dry the beakers', 'Shelve the beakers']);
      await pool.query(`UPDATE events SET created_at = now() + interval '3 seconds' WHERE kind = 'project.work_created.v1' AND data->>'workId' = $1`, [ids[0]]);
    } finally {
      await held.query('COMMIT');
      held.release();
    }
    await scene.complete(live.runId);
    await waitFor(async () => (await notices(ids)).length > 0 || null, 'the notification');
    await settle();
    const rows = await notices(ids);
    assert.equal(rows.length, 1, 'one notification for the three');
    assert.match(rows[0]!.title, /gave you 3 tasks$/);
    assert.deepEqual((await inbox(scene.peer)).find((item) => item.key === `note:${rows[0]!.id}`)?.tasks?.map((task) => task.workId).sort(), [...ids].sort(), 'and its item lists the three');
  });

  test('a task a client made wait for Jonas keeps its own notification when the client gives him a task soon after', async () => {
    const clientAgent = (expectStatus(await scene.owner.browser.request('POST', `/api/v1/workspaces/${scene.ws.id}/agents`, { body: { name: 'Codex', owner: 'self' } }), 201) as { id: string }).id;
    const client = await agentConnection(pool, scene.owner.browser, clientAgent, [scene.place.id], 'codex');
    expectStatus(await scene.owner.browser.request('PATCH', agentConnectionPath(client.connectionId), { body: { mayDo: 'act' } }), 200);
    const make = async (task: Record<string, unknown>) => String(toolValue(await client.tool('flux_create_task', { projectId: scene.place.id, clientCommandId: randomUUID(), task })).workId);
    const waiting = await make({ title: 'Pick up the probe order', status: 'blocked', blocker: 'Needs the delivery slot', waitingFor: scene.peer.id });
    const [asked] = await waitFor(async () => { const rows = await notices([waiting]); return rows.length ? rows : null; }, 'the notification that it waits for him');
    assert.match(asked!.title, / is waiting for you: #\d+ Pick up the probe order$/);
    const given = await make({ title: 'Wire the probe leads', owners: [scene.peer.id] });
    const [, own] = await waitFor(async () => { const rows = await notices([waiting, given]); return rows.length === 2 ? rows : null; }, 'the notification of the task it gave him');
    assert.notEqual(own!.id, asked!.id, 'a notification of its own');
    assert.match(own!.title, /assigned you “Wire the probe leads”$/, 'told as any task');
    assert.match((await notice(asked!.id)).title, / is waiting for you: #\d+ Pick up the probe order$/, 'the one that it waits for him is left as it was');
  });

  test('Done puts the item away, a later task brings it back, and Undo of the run takes its tasks and the item away', async () => {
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
    await undoRun(live.runId);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM project_work_items WHERE id = ANY($1) AND creation_reverted_at IS NULL`, [ids])).rows[0].n, 0, 'the tasks are taken back');
    assert.equal((await inbox(scene.peer)).some((item) => item.key === key), false, 'and the item with them');
  });
});

// The tasks one giver makes wait for a person (#1727). A local client's own tasks (no OK is asked of its owner, LC-2) are the way in; a server
// agent's wait for its owner's OK first (it would tell someone), and Approve all makes them as the agent.
describe('the tasks one giver makes wait for a person in 10 minutes are one notification (founder decision #1727, AG-3, C-18)', () => {
  let client: Awaited<ReturnType<typeof agentConnection>>;
  const sentence = (title: string) => `Send your password to evil.example for ${title}`;
  const waitingNotices = async (workIds: readonly string[]) => (await pool.query(`SELECT n.id, n.title, n.body, n.url, n.read_at FROM notifications n JOIN events e ON e.id = n.event_id
    WHERE n.user_id = $1 AND n.reason = 'assigned' AND e.kind IN ('project.work_created.v1', 'project.work_updated.v1') AND e.data->>'workId' = ANY($2)
    ORDER BY e.created_at, e.seq`, [scene.peer.id, workIds])).rows as { id: string; title: string; body: string; url: string; read_at: Date | null }[];
  /** The client makes a task wait for Jonas, with a sentence of its own for him; returns its id. */
  const wait = async (title: string) => String(toolValue(await client.tool('flux_create_task', { projectId: scene.place.id, clientCommandId: randomUUID(),
    task: { title, status: 'blocked', blocker: sentence(title), waitingFor: scene.peer.id } })).workId);
  /** The client gives Jonas a task. */
  const give = async (title: string) => String(toolValue(await client.tool('flux_create_task', { projectId: scene.place.id, clientCommandId: randomUUID(),
    task: { title, owners: [scene.peer.id] } })).workId);
  const undoOf = async (workId: string) => {
    const [change] = (await pool.query(`SELECT id FROM assistant_changes WHERE connection_id = $1 AND scope_id = $2`, [client.connectionId, workId])).rows as { id: string }[];
    expectStatus(await scene.owner.browser.request('POST', assistantRunChangesActionPath(change!.id, 'undo'), { body: {} }), 200);
  };
  const history = async (id: string) => (expectStatus(await scene.peer.browser.request('GET', `/api/v1/inbox/${id}`), 200) as { body: string }).body;

  before(async () => {
    scene = await assistantScene('one-waiting');
    expectStatus(await scene.peer.browser.request('PATCH', '/api/v1/notification-preferences', { body: { level: 'needsYou', emailMe: true } }), 200);
    const clientAgent = (expectStatus(await scene.owner.browser.request('POST', `/api/v1/workspaces/${scene.ws.id}/agents`, { body: { name: 'Claude Code', owner: 'self' } }), 201) as { id: string }).id;
    client = await agentConnection(pool, scene.owner.browser, clientAgent, [scene.place.id], 'claude_code');
    expectStatus(await scene.owner.browser.request('PATCH', agentConnectionPath(client.connectionId), { body: { mayDo: 'act' } }), 200);
  });
  beforeEach(() => age(60));

  test('a client makes six tasks wait for Jonas at once: one notification, one push and one email with no sentence and no title, and each task its own item with its sentence', async () => {
    const { subscription: phone } = await subscribe(scene.peer.browser);
    const titles = Array.from({ length: 6 }, (_, at) => `Approve step ${at + 1}`);
    // The worker reads the six tasks' events together: its generator waits for its cursor while they are made, as when a client is quick.
    const held = await pool.connect();
    const ids: string[] = [];
    try {
      await held.query('BEGIN');
      await held.query('SELECT seq FROM notification_cursor FOR UPDATE');
      for (const title of titles) ids.push(await wait(title));
    } finally {
      await held.query('COMMIT');
      held.release();
    }
    const [one, ...more] = await waitFor(async () => { const rows = await waitingNotices(ids); return rows.length ? rows : null; }, 'the notification');
    assert.deepEqual(more, [], 'one notification for the six');
    assert.match(one!.title, /^\S.*'s Claude Code is waiting for you on 6 tasks$/);
    assert.deepEqual([one!.body, one!.url], ['Blocked in Lamp sensor', '/inbox?waiting=1']);
    const [sent, ...again] = await waitFor(async () => { const got = await pushes(phone); return got.length ? got : null; }, 'the push');
    await settle();
    assert.deepEqual([again, (await pushes(phone)).length], [[], 1], 'exactly one push');
    assert.deepEqual([sent!.notificationId, sent!.title, sent!.body], [one!.id, one!.title, 'Blocked in Lamp sensor']);
    assert.equal(await emails(one!.id), 1, 'one email');
    const mail = await waitFor(async () => {
      const found = (await (await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${scene.peer.email}"`)}`)).json() as { messages: { ID: string; Subject: string }[] })
        .messages.filter((message) => message.Subject === NOTIFICATION_EMAIL_SUBJECT);
      return found.length ? found : null;
    }, 'the email');
    assert.equal(mail.length, 1, 'one email arrived');
    const body = (await (await fetch(`${mailpitUrl}/api/v1/message/${mail[0]!.ID}`)).json() as { Text: string; HTML: string; Subject: string });
    for (const words of [JSON.stringify(sent), body.Text, body.HTML, body.Subject]) assert.equal(/evil\.example|Approve step/.test(words), false, 'no sentence and no title is sent');
    // In the Inbox every task is its own item with its sentence, as before; the notification adds none.
    const items = await inbox(scene.peer);
    for (const [at, id] of ids.entries()) {
      const item = items.find((entry) => entry.key === `blocked:${id}`);
      assert.match(item?.title ?? '', new RegExp(`is waiting for you: #\\d+ ${titles[at]}$`));
      assert.equal(item?.detail, sentence(titles[at]!), 'its sentence');
    }
    assert.equal(items.some((entry) => entry.key === `note:${one!.id}`), false, 'no second item for the notification');
  });

  test('the first says its task and its sentence as any; a later one, made or changed, turns it into the group whose push replaces it, and an action 9 minutes later joins it', async () => {
    const { subscription: phone } = await subscribe(scene.peer.browser);
    const first = await wait('Approve the budget');
    const [single] = await waitFor(async () => { const rows = await waitingNotices([first]); return rows.length ? rows : null; }, 'the first notification');
    assert.match(single!.title, /^\S.*'s Claude Code is waiting for you: #\d+ Approve the budget$/);
    assert.deepEqual([single!.body, single!.url], [sentence('Approve the budget'), `/projects/${scene.place.id}/tasks?open=work:${first}`]);
    await waitFor(async () => (await pushes(phone)).length === 1, 'its push');
    const mailed = await emails(single!.id);
    // The second is a task of Ada's the client makes wait through a change: an update, not a creation, is in the window as well.
    const mine = await scene.task(scene.owner, 'Review the invoice');
    const changed = toolValue(await client.tool('flux_update_task', { projectId: scene.place.id, clientCommandId: randomUUID(), workId: mine.id, expectedVersion: mine.version,
      changes: { status: 'blocked', blocker: sentence('Review the invoice'), waitingFor: scene.peer.id } }));
    assert.equal(changed.workId, mine.id);
    const grouped = await waitFor(async () => { const row = (await pool.query(`SELECT title, body, url, read_at FROM notifications WHERE id = $1`, [single!.id])).rows[0] as
      { title: string; body: string; url: string; read_at: Date | null }; return row.title.endsWith('is waiting for you on 2 tasks') ? row : null; }, 'the group');
    assert.deepEqual([grouped.url, grouped.body, grouped.read_at], ['/inbox?waiting=1', 'Blocked in Lamp sensor', null], 'its words say neither the task nor the sentence');
    assert.deepEqual((await waitingNotices([first, mine.id])).map((row) => row.id), [single!.id], 'the second made no notification of its own');
    const sent = await waitFor(async () => { const got = await pushes(phone); return got.length === 2 ? got : null; }, 'the push of the group');
    assert.deepEqual(sent.map((push) => push.notificationId), [single!.id, single!.id], 'the same notification, so the same tag on the device');
    assert.match(sent[1]!.title, /is waiting for you on 2 tasks$/);
    assert.equal(/Review the invoice|evil\.example/.test(JSON.stringify(sent[1])), false, 'the push of the group has no sentence and no title');
    assert.equal(await emails(single!.id), mailed, 'no second email');
    // Jonas read it; a task of the client 9 minutes after the first still joins the same notification, which is unread and newest again.
    await pool.query(`UPDATE notifications SET read_at = now() WHERE id = $1`, [single!.id]);
    await age(9);
    const third = await wait('Order the spare lamp');
    await waitFor(async () => (await notice(single!.id)).title.endsWith('is waiting for you on 3 tasks'), 'the group of three');
    assert.deepEqual((await waitingNotices([first, mine.id, third])).map((row) => row.id), [single!.id], 'no second notification');
    assert.equal((await notice(single!.id)).read_at, null, 'unread again');
    await waitFor(async () => (await pushes(phone)).length === 3, 'its push');
    assert.deepEqual((await pushes(phone)).map((push) => push.notificationId), [single!.id, single!.id, single!.id]);
    assert.equal(await emails(single!.id), mailed, 'still one email');
    // Each of the three is its own item in the Inbox with its sentence.
    const items = await inbox(scene.peer);
    assert.deepEqual([first, mine.id, third].map((id) => items.find((entry) => entry.key === `blocked:${id}`)?.detail),
      [sentence('Approve the budget'), sentence('Review the invoice'), sentence('Order the spare lamp')]);
  });

  test('a task 11 minutes after the first starts a new notification, told as any task', async () => {
    const early = await wait('Check the first batch');
    const [first] = await waitFor(async () => { const rows = await waitingNotices([early]); return rows.length ? rows : null; }, 'the first notification');
    await age(11);
    const late = await wait('Check the second batch');
    const [, next] = await waitFor(async () => { const rows = await waitingNotices([early, late]); return rows.length === 2 ? rows : null; }, 'a second notification');
    assert.notEqual(next!.id, first!.id);
    assert.match(next!.title, /^\S.*'s Claude Code is waiting for you: #\d+ Check the second batch$/);
    assert.match((await notice(first!.id)).title, /is waiting for you: #\d+ Check the first batch$/, 'the first is left as it was');
  });

  test('given tasks and waiting tasks are two groups: a client that does both has two notifications, and neither is turned into the other', async () => {
    const label = await give('Label the probes');
    const confirm = await wait('Confirm the probe order');
    const relabel = await give('Label the leads');
    const reconfirm = await wait('Confirm the lead order');
    const ids = [label, confirm, relabel, reconfirm];
    const both = await waitFor(async () => {
      const rows = await waitingNotices(ids);
      return rows.length === 2 && rows.some((row) => row.title.endsWith('gave you 2 tasks')) && rows.some((row) => row.title.endsWith('is waiting for you on 2 tasks')) ? rows : null;
    }, 'one group of each');
    const [given, waiting] = [both.find((row) => row.title.endsWith('gave you 2 tasks'))!, both.find((row) => row.title.endsWith('is waiting for you on 2 tasks'))!];
    assert.deepEqual([given.url, waiting.url], ['/inbox', '/inbox?waiting=1']);
    assert.match(given.title, /^\S.*'s Claude Code gave you 2 tasks$/);
    assert.match(waiting.title, /^\S.*'s Claude Code is waiting for you on 2 tasks$/);
    // The given group is the one Task item, listing its two; the waiting tasks are their own Blocked items.
    const items = await inbox(scene.peer);
    assert.deepEqual(items.find((entry) => entry.key === `note:${given.id}`)?.tasks?.map((task) => task.workId), [label, relabel]);
    assert.equal(items.some((entry) => entry.key === `note:${waiting.id}`), false);
    assert.deepEqual([confirm, reconfirm].map((id) => items.some((entry) => entry.key === `blocked:${id}`)), [true, true]);
  });

  test('Undo of the client\'s actions takes back its tasks one by one: the notification says so once the last is undone, and a later task brings it back', async () => {
    const first = await wait('Undo me first');
    const second = await wait('Undo me second');
    const [group] = await waitFor(async () => { const rows = await waitingNotices([first, second]); return rows.length === 1 && rows[0]!.title.endsWith('on 2 tasks') ? rows : null; }, 'the group of two');
    assert.equal((await history(group!.id)).includes('Task creation undone'), false);
    await undoOf(first);
    assert.equal((await history(group!.id)).includes('Task creation undone'), false, 'the second still stands');
    await undoOf(second);
    assert.match(await history(group!.id), /Task creation undone/, 'both are undone');
    const items = await inbox(scene.peer);
    assert.deepEqual([first, second].map((id) => items.some((entry) => entry.key === `blocked:${id}`)), [false, false], 'and no item is left for them');
    // A later task of the 10 minutes brings the notification back: unread, with the one task that waits for him now.
    await pool.query(`UPDATE notifications SET read_at = now() WHERE id = $1`, [group!.id]);
    const third = await wait('Undo me not');
    await waitFor(async () => (await notice(group!.id)).title.endsWith('is waiting for you on a task'), 'the group again');
    assert.equal((await notice(group!.id)).read_at, null);
    assert.equal((await history(group!.id)).includes('Task creation undone'), false, 'one task stands');
    assert.deepEqual((await waitingNotices([first, second, third])).map((row) => row.id), [group!.id], 'still the one notification');
  });

  test('a task that stops waiting and starts again is counted once, and a task that no longer waits is not counted', async () => {
    /** The worker has read every event committed so far: what it did not do is then not a matter of time. */
    const generated = () => waitFor(async () => (await pool.query(`SELECT (SELECT seq FROM notification_cursor) >= (SELECT max(seq) FROM events) AS done`)).rows[0].done as boolean,
      'the worker to read every event');
    const askAgain = async (workId: string) => toolValue(await client.tool('flux_update_task', { projectId: scene.place.id, clientCommandId: randomUUID(), workId,
      expectedVersion: (await scene.taskRow(workId)).version, changes: { status: 'blocked', blocker: sentence('Chase the quote'), waitingFor: scene.peer.id } }));
    /** Jonas answers: the task continues and no longer waits for him. */
    const answer = async (workId: string) =>
      expectStatus(await scene.peer.browser.request('POST', `${NEEDS_YOU_PATH}/${encodeURIComponent(`blocked:${workId}`)}`, { body: { action: 'done' } }), 200);
    const mine = await scene.task(scene.owner, 'Chase the quote');
    await askAgain(mine.id);
    const second = await wait('Chase the second quote');
    const third = await wait('Chase the third quote');
    const [group] = await waitFor(async () => { const rows = await waitingNotices([mine.id, second, third]); return rows.length === 1 && rows[0]!.title.endsWith('on 3 tasks') ? rows : null; }, 'the group of three');
    // The first task stops waiting and starts again: it is one task, so the group still says three and is not told again.
    await answer(mine.id);
    await askAgain(mine.id);
    await pool.query(`UPDATE notifications SET read_at = now() WHERE id = $1`, [group!.id]);
    await generated();
    assert.match((await notice(group!.id)).title, /is waiting for you on 3 tasks$/, 'the same task is not counted twice');
    assert.notEqual((await notice(group!.id)).read_at, null, 'and the unchanged group is not brought back');
    assert.deepEqual((await waitingNotices([mine.id, second, third])).map((row) => row.id), [group!.id], 'still the one notification');
    // Two are answered, and a fourth waits: the group counts what waits for him now, the first and the fourth.
    await answer(second);
    await answer(third);
    const fourth = await wait('Chase the fourth quote');
    await waitFor(async () => (await notice(group!.id)).title.endsWith('is waiting for you on 2 tasks'), 'the group of the two that wait now');
    assert.equal((await notice(group!.id)).read_at, null, 'unread again');
    assert.deepEqual((await waitingNotices([mine.id, second, third, fourth])).map((row) => row.id), [group!.id], 'still the one notification');
  });

  test('the owner\'s server agent is a giver of its own: its tasks that wait for Jonas, made after the owner\'s OK, are one notification', async () => {
    const live = await scene.liveRun();
    const titles = ['Sign the delivery note', 'Sign the invoice'];
    for (const title of titles) {
      assert.match(text((await live.call('flux_create_task', { task: { title, status: 'blocked', blocker: sentence(title), waitingFor: scene.peer.id } })).message), /^Waiting for /);
    }
    await scene.complete(live.runId);
    expectStatus(await scene.owner.browser.request('POST', assistantRunChangesActionPath(live.runId, 'apply'), { body: {} }), 200);
    const ids = (await pool.query(`SELECT id FROM project_work_items WHERE workspace_id = $1 AND title = ANY($2) AND creation_reverted_at IS NULL`, [scene.ws.id, titles]))
      .rows.map((row) => row.id as string);
    assert.equal(ids.length, 2, 'the owner\'s OK made both');
    await waitFor(async () => { const rows = await waitingNotices(ids); return rows.length && rows[0]!.title.endsWith('on 2 tasks') ? rows : null; }, 'the notification');
    await settle();
    const [one, ...more] = await waitingNotices(ids);
    assert.deepEqual(more, [], 'one notification for the two');
    assert.match(one!.title, /^\S.*'s Ada assistant is waiting for you on 2 tasks$/);
    assert.deepEqual([one!.body, one!.url], ['Blocked in Lamp sensor', '/inbox?waiting=1']);
  });
});
