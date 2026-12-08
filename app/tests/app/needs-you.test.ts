import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import type { Conversation, Decision, InboxResponse, NeedsYouAsideResponse, NeedsYouItem, NeedsYouResponse, Project, SentConversationMessage, SentDmMessage, Workspace, WorkItem } from '@flux/contracts';
import type { ClientResponse } from './support/http.js';
import { register } from './support/http.js';
import { addMember, expectStatus, grant, password, person, project as createProject, removeMember, workspace, type Person } from './support/people.js';
import { waitFor } from './support/push.js';
import { db, pool } from './support/db.js';
import { needsYouRows, sql } from '@flux/db';
import { savePage, type SavedPage } from './support/pages.js';

// The Inbox "Needs you" queue (#342): what asks something of a person is computed from current rows and
// the access policy; only what the person did with an item is stored. One person accepts a decision
// (O-009 DA-2), so the queue shows who can still accept; there is no un-accept, so Undo is the client's.

const post = (someone: Person, path: string, body: unknown, headers?: Record<string, string>) => someone.browser.request('POST', path, { body, headers });
const patch = (someone: Person, path: string, body: unknown, headers?: Record<string, string>) => someone.browser.request('PATCH', path, { body, headers });
const json = <T>(response: ClientResponse, status: number, label?: string) => expectStatus(response, status, label) as T;
const queue = async (someone: Person) => json<NeedsYouResponse>(await someone.browser.request('GET', '/api/v1/needs-you'), 200);
const resolve = (someone: Person, key: string, body: unknown) => post(someone, `/api/v1/needs-you/${encodeURIComponent(key)}`, body);
const restore = (someone: Person, key: string) => someone.browser.request('DELETE', `/api/v1/needs-you/${encodeURIComponent(key)}`);
const find = (response: NeedsYouResponse, key: string): NeedsYouItem | undefined => response.items.find((item) => item.key === key);
const aside = async (someone: Person) => json<NeedsYouAsideResponse>(await someone.browser.request('GET', '/api/v1/needs-you/aside'), 200);
/** The Task item of a task given to someone (#1424 C). */
const taskItem = async (someone: Person, workId: string) => (await queue(someone)).items.find((item) => item.kind === 'task' && item.task?.workId === workId);
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

async function named(name: string): Promise<Person> {
  const email = `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID().slice(0, 8)}@example.test`;
  const { browser } = await register(email, password, name);
  const me = json<{ user: { id: string } }>(await browser.request('GET', '/api/v1/me'), 200);
  return { id: me.user.id, email, browser };
}

describe('the Inbox needs-you queue', () => {
  let owner: Person;
  let partner: Person;
  let outsider: Person;
  let second: Person;
  let ws: Workspace;
  let lamp: Project;
  let conversation: Conversation;
  let material: SavedPage;

  before(async () => {
    owner = await named('Needs Owner');
    [partner, outsider, second] = await Promise.all(['ny-partner', 'ny-outsider', 'ny-second'].map(person));
    ws = await workspace(owner, 'Garden space');
    for (const someone of [partner, outsider, second]) await addMember(owner, ws.id, someone, 'member');
    lamp = await createProject(owner, ws.id, 'Garden sensors', 'restricted');
    await grant(owner, lamp.id, partner, 'contributor');
    await grant(owner, lamp.id, second, 'contributor');
    conversation = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`,
      { body: 'Measure soil moisture or frost first?', clientMessageId: randomUUID() }), 201);
    material = await savePage(owner.browser, lamp.id, { title: 'Probe notes', body: 'Overwatering is the problem now' });
  });

  test('a proposed decision needs the people who can accept it, and only them', async () => {
    const probes = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Calibrate the probes' }), 201);
    const proposed = json<Decision>(await post(partner, `/api/v1/projects/${lamp.id}/decisions`, {
      title: 'Measure soil moisture first', rationale: 'Overwatering is the problem now; frost only matters in spring.',
      affects: [probes.id], sources: [{ type: 'message', id: conversation.messages[0]!.id }, { type: 'material', id: material.materialId, version: 1 }],
    }), 201);
    const key = `decision:${proposed.id}`;

    const mine = find(await queue(owner), key);
    assert.ok(mine, 'a manager can accept it');
    assert.equal(mine.kind, 'decision');
    assert.equal(mine.title, 'Measure soil moisture first');
    // The same place as Search, a notification and its card: over the space's conversation (contracts `decisionAppPath`).
    assert.equal(mine.url, `/projects/${lamp.id}?open=decision:${proposed.id}`);
    assert.deepEqual(mine.project, { id: lamp.id, name: 'Garden sensors' });
    assert.equal(mine.decision?.canAccept, true);
    assert.deepEqual(mine.decision?.proposedBy, { kind: 'human', id: partner.id, name: 'ny-partner' });
    assert.equal(mine.decision?.basedOn.length, 2, 'what it is based on');
    assert.deepEqual(mine.decision?.affects.map((task) => task.id), [probes.id]);
    assert.equal(mine.snoozeTask?.id, probes.id, '"when #N is done" waits for the task it affects');
    // One person accepts: the card names who still can, you first, and only the people it is asked of: never its proposer (personas-27).
    const names = mine.decision!.accepters.map((person) => [person.name, person.you]);
    assert.deepEqual(names[0], ['Needs Owner', true]);
    assert.ok(!names.some(([name]) => name === 'ny-partner'), 'the proposer is not listed as someone who can accept too');

    // The contributor who proposed it can accept it too (DA-2), but is not asked to while someone else can (#763 FT-8);
    // a member without access and a stranger are never asked.
    assert.equal(find(await queue(partner), key), undefined, 'your own proposal waits for someone else');
    assert.equal(find(await queue(outsider), key), undefined);
    // Never in your own Inbox, also as the only person of a space who can accept it (personas-30): it stays on its card.
    const alone = await createProject(outsider, ws.id, 'Only me here', 'restricted');
    const ownProposal = json<Decision>(await post(outsider, `/api/v1/projects/${alone.id}/decisions`, { title: 'Use the blue crates' }), 201);
    assert.equal(find(await queue(outsider), `decision:${ownProposal.id}`), undefined, 'the only member is not asked about their own proposal');

    // Accepting leaves everyone's queue.
    json(await post(owner, `/api/v1/decisions/${proposed.id}/accept`, {}, { 'if-match': '"1"' }), 200);
    assert.equal(find(await queue(owner), key), undefined);
    assert.equal(find(await queue(partner), key), undefined);
  });

  test('Done, Not now and Decline are per person, and Undo brings the item back', async () => {
    const task = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Order six capacitive probes' }), 201);
    const proposed = json<Decision>(await post(partner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Buy probes in bulk', affects: [task.id] }), 201);
    const key = `decision:${proposed.id}`;

    json(await resolve(owner, key, { action: 'done' }), 200);
    assert.equal(find(await queue(owner), key), undefined, 'done leaves your queue');
    assert.ok(find(await queue(second), key), 'and nobody else\'s');
    assert.equal((await restore(owner, key)).status, 204);
    assert.ok(find(await queue(owner), key), 'Undo restores it');
    assert.equal((await restore(owner, key)).status, 204, 'undoing twice changes nothing');

    // Not now: at a time.
    const later = json<{ state: string; until: string }>(await resolve(owner, key, { action: 'snooze', until: inHours(20) }), 200);
    assert.equal(later.state, 'snoozed');
    const hidden = await queue(owner);
    assert.equal(find(hidden, key), undefined);
    assert.equal(hidden.later, 1, 'what is put off can be counted');
    assert.equal(hidden.count, hidden.items.length);
    await restore(owner, key);

    // Not now: until the task is done.
    assert.equal((await resolve(owner, key, { action: 'snooze', untilWorkId: randomUUID() })).status, 400, 'only the item\'s own task');
    json(await resolve(owner, key, { action: 'snooze', untilWorkId: task.id }), 200);
    assert.equal(find(await queue(owner), key), undefined);
    json(await patch(owner, `/api/v1/work/${task.id}`, { status: 'in_progress', expectedVersion: task.version }), 200);
    assert.equal(find(await queue(owner), key), undefined, 'still waiting while it is only in progress');
    const started = json<WorkItem>(await owner.browser.request('GET', `/api/v1/work/${task.id}`), 200);
    json(await patch(owner, `/api/v1/work/${task.id}`, { status: 'done', expectedVersion: started.version }), 200);
    assert.ok(find(await queue(owner), key), 'it returns when the task is done');

    // Out-of-range or malformed choices are refused and change nothing.
    for (const body of [{ action: 'snooze', until: inHours(-1) }, { action: 'snooze', until: inHours(24 * 90) }, { action: 'snooze' },
      { action: 'snooze', until: inHours(5), untilWorkId: task.id }, { action: 'done', until: inHours(5) }, { action: 'later' }]) {
      assert.equal((await resolve(owner, key, body)).status, 400, JSON.stringify(body));
    }
    assert.ok(find(await queue(owner), key));

    // Decline for good removes it for you only; the decision stays proposed.
    json(await resolve(owner, key, { action: 'decline' }), 200);
    assert.equal(find(await queue(owner), key), undefined);
    assert.ok(find(await queue(second), key));
    assert.equal(json<Decision>(await owner.browser.request('GET', `/api/v1/decisions/${proposed.id}`), 200).status, 'proposed');
  });

  test('items someone cannot read answer like items that do not exist', async () => {
    const proposed = json<Decision>(await post(partner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Private to the garden' }), 201);
    const key = `decision:${proposed.id}`;
    assert.equal((await resolve(outsider, key, { action: 'done' })).status, 404);
    assert.equal((await resolve(owner, 'decision:not-a-key', { action: 'done' })).status, 404);
    assert.equal((await resolve(owner, `decision:${randomUUID()}`, { action: 'done' })).status, 404);
    assert.equal((await restore(outsider, key)).status, 204, 'restoring touches only your own choice');
    assert.equal((await outsider.browser.request('GET', '/api/v1/needs-you', { headers: {} })).status, 200);
  });

  test('your blocked tasks need you until they are unblocked', async () => {
    const blocked = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, {
      title: 'Design the enclosure', owners: [{ kind: 'human', id: owner.id }], status: 'blocked', blocker: 'Waiting for the probe dimensions',
    }), 201);
    const key = `blocked:${blocked.id}`;
    const item = find(await queue(owner), key);
    assert.ok(item);
    assert.equal(item.kind, 'blocked');
    assert.equal(item.blocked?.number, blocked.number);
    assert.equal(item.blocked?.blocker, 'Waiting for the probe dimensions');
    assert.equal(item.blocked?.version, blocked.version);
    assert.equal(find(await queue(partner), key), undefined, 'a blocked task is the owner\'s need');

    json(await patch(owner, `/api/v1/work/${blocked.id}`, { status: 'in_progress', blocker: null, expectedVersion: blocked.version }), 200);
    assert.equal(find(await queue(owner), key), undefined);
  });

  test('a mention is a need until it is done, and Done is also read', async () => {
    const asker = partner;
    const question = json<Conversation>(await post(asker, `/api/v1/projects/${lamp.id}/conversations`,
      { body: '@Needs Owner can you check the shed roof?', clientMessageId: randomUUID() }), 201);
    const note = await waitFor(async () => (await queue(owner)).items.find((item) => item.url.includes(question.id)), 'the question reaches the queue');
    assert.equal(note.kind, 'question');
    assert.ok(note.key.startsWith('note:'));
    // Who and where, like every other kind, so the Inbox row is "Question · who · space" and then what was asked (#1424); the notification keeps its sentence.
    assert.deepEqual([note.from?.kind, note.from?.id, note.project, note.title, note.detail], ['human', asker.id, { id: lamp.id, name: 'Garden sensors' }, '@Needs Owner can you check the shed roof?', '']);
    assert.ok(note.from?.name && note.from.name !== 'Someone', 'it names the person');
    assert.ok(json<InboxResponse>(await owner.browser.request('GET', '/api/v1/inbox'), 200).items.find((item) => item.id === note.key.slice(5))?.title.endsWith(' asked you in Garden sensors'));

    json(await resolve(owner, note.key, { action: 'done' }), 200);
    assert.equal(find(await queue(owner), note.key), undefined);
    const inbox = json<InboxResponse>(await owner.browser.request('GET', '/api/v1/inbox'), 200);
    assert.ok(inbox.items.find((item) => item.id === note.key.slice(5))?.readAt, 'Done also reads the notification');
    await restore(owner, note.key);
    assert.ok(find(await queue(owner), note.key));
    assert.equal(json<InboxResponse>(await owner.browser.request('GET', '/api/v1/inbox'), 200).items.find((item) => item.id === note.key.slice(5))?.readAt, null);
  });

  test('a reply where someone asked or mentioned you answers it: it leaves the Inbox as Done takes it, and Undo brings it back (#1170)', async () => {
    const asked = json<Conversation>(await post(partner, `/api/v1/projects/${lamp.id}/conversations`,
      { body: '@Needs Owner is the readings sheet shared already?', clientMessageId: randomUUID() }), 201);
    json(await post(partner, `/api/v1/conversations/${asked.id}/messages`, { body: '@Needs Owner the old sheet is in the shed folder.', clientMessageId: randomUUID() }), 201);
    const elsewhere = json<Conversation>(await post(partner, `/api/v1/projects/${lamp.id}/conversations`,
      { body: '@Needs Owner can you water the far beds tomorrow?', clientMessageId: randomUUID() }), 201);
    const inThread = (response: NeedsYouResponse) => response.items.filter((item) => item.url.includes(asked.id));
    const waiting = await waitFor(async () => {
      const current = await queue(owner);
      const there = current.items.find((item) => item.url.includes(elsewhere.id));
      return inThread(current).length === 2 && there ? { here: inThread(current), there } : undefined;
    }, 'the question, the mention and the question elsewhere reach the queue');
    assert.deepEqual(waiting.here.map((item) => item.kind).sort(), ['mention', 'question']);
    // One list for every kind, newest first (README §7 Inbox, founder decision 2026-11-13, #1367): a decision never sits above a newer question.
    const all = (await queue(owner)).items;
    assert.ok(all.length >= 3 && new Set(all.map((item) => item.kind)).size >= 2, 'several kinds wait');
    assert.deepEqual(all.map((item) => item.at), [...all.map((item) => item.at)].sort().reverse(), 'newest first');
    const keys = waiting.here.map((item) => item.key).sort();
    const readAt = async (key: string) => json<InboxResponse>(await owner.browser.request('GET', '/api/v1/inbox'), 200).items.find((item) => item.id === key.slice(5))?.readAt;

    // Opening the thread answers nothing, and neither does someone else's reply in it.
    json(await owner.browser.request('GET', `/api/v1/conversations/${asked.id}`), 200);
    const other = json<SentConversationMessage>(await post(second, `/api/v1/conversations/${asked.id}/messages`, { body: 'I think it is.', clientMessageId: randomUUID() }), 201);
    assert.equal(other.answered, undefined, 'their reply answered nothing of theirs');
    assert.equal(inThread(await queue(owner)).length, 2, 'what was asked still waits for the owner');

    // The owner's reply in the thread answers both, and only what waits there.
    const command = { body: 'Yes, it is shared in the Wiki.', clientMessageId: randomUUID() };
    const sent = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${asked.id}/messages`, command), 201);
    assert.deepEqual([...(sent.answered ?? [])].sort(), keys, 'the reply names what it answered');
    const after = await queue(owner);
    assert.equal(inThread(after).length, 0, 'the answered question and mention left the Inbox');
    assert.equal(after.count, after.items.length);
    assert.ok(find(after, waiting.there.key), 'a question in another conversation still waits');
    for (const key of keys) assert.ok(await readAt(key), 'answering reads the notification, as Done does');
    // Sending the same reply again (a retry) answers nothing more.
    assert.equal(json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${asked.id}/messages`, command), 201).answered, undefined);

    // Undo is Done's: each comes back, unread.
    for (const key of keys) assert.equal((await restore(owner, key)).status, 204);
    assert.deepEqual(inThread(await queue(owner)).map((item) => item.key).sort(), keys, 'Undo brings both back');
    for (const key of keys) assert.equal(await readAt(key), null);
    for (const key of [...keys, waiting.there.key]) json(await resolve(owner, key, { action: 'done' }), 200);
  });

  test('a reply in a direct message that names you answers it as in a space thread: it leaves the Inbox as Done takes it, and Undo brings it back (#1249)', async () => {
    const openDm = async (from: Person, to: Person) => {
      const created = await post(from, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [to.id] });
      assert.ok(created.status === 200 || created.status === 201, created.text);
      return (created.json as { id: string }).id;
    };
    const dm = await openDm(partner, owner);
    const elsewhere = await openDm(second, owner);
    const say = (from: Person, id: string, body: string) => post(from, `/api/v1/dms/${id}/messages`, { body, clientMessageId: randomUUID() });
    json(await say(partner, dm, 'Needs Owner, can you check the invoice for the probes?'), 201);
    json(await say(partner, dm, '@Needs Owner the totals are on the second page'), 201);
    json(await say(partner, dm, 'No rush on any of it'), 201);
    json(await say(second, elsewhere, '@Needs Owner can you bring the ladder tomorrow?'), 201);
    const inDm = (response: NeedsYouResponse, id = dm) => response.items.filter((item) => item.url.startsWith(`/dm/${id}`));
    const waiting = await waitFor(async () => {
      const current = await queue(owner);
      return inDm(current).length === 2 && inDm(current, elsewhere).length === 1 ? current : undefined;
    }, 'the question and the mention of the DM reach the queue, and the question of the other DM');
    assert.deepEqual(inDm(waiting).map((item) => item.kind).sort(), ['mention', 'question'], 'a plain message of the DM is no need');
    // A message between two people has a sender and no space: its row is "Question · who" and then what was asked (#1424).
    for (const item of inDm(waiting)) assert.deepEqual([item.from?.id, item.project, item.title.includes('asked you') || item.title.includes('mentioned you')], [partner.id, null, false], item.title);
    const keys = inDm(waiting).map((item) => item.key).sort();

    // Opening the conversation answers nothing.
    json(await owner.browser.request('GET', `/api/v1/dms/${dm}`), 200);
    assert.equal(inDm(await queue(owner)).length, 2, 'before the reply: 2 wait');

    const command = { body: 'The totals look right to me.', clientMessageId: randomUUID() };
    const sent = json<SentDmMessage>(await post(owner, `/api/v1/dms/${dm}/messages`, command), 201);
    assert.deepEqual([...(sent.answered ?? [])].sort(), keys, 'the reply names what it answered');
    const after = await queue(owner);
    assert.equal(inDm(after).length, 0, 'after the reply: 0 wait');
    assert.equal(after.count, after.items.length);
    assert.equal(inDm(after, elsewhere).length, 1, 'a question in another DM still waits');
    // A retry answers nothing more, and a message from the person who asked answers nothing of the owner's.
    assert.equal(json<SentDmMessage>(await post(owner, `/api/v1/dms/${dm}/messages`, command), 201).answered, undefined);
    assert.equal(json<SentDmMessage>(await say(second, elsewhere, 'Thanks, tomorrow is fine'), 201).answered, undefined);

    // Undo is Done's: each comes back, unread.
    for (const key of keys) assert.equal((await restore(owner, key)).status, 204);
    assert.deepEqual(inDm(await queue(owner)).map((item) => item.key).sort(), keys, 'Undo brings both back');
    for (const key of [...keys, ...inDm(await queue(owner), elsewhere).map((item) => item.key)]) json(await resolve(owner, key, { action: 'done' }), 200);
  });

  test('every question in a direct message between two people asks the other person, with no name in it; the answer takes it out and reaches the asker (#1424 decision A, personas-30 P2 1)', async () => {
    const inbox = async (someone: Person) => json<InboxResponse>(await someone.browser.request('GET', '/api/v1/inbox'), 200).items;
    const created = await post(outsider, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [second.id] });
    assert.ok(created.status === 200 || created.status === 201, created.text);
    const dm = (created.json as { id: string }).id;
    const say = async (from: Person, body: string) => json<SentDmMessage>(await post(from, `/api/v1/dms/${dm}/messages`, { body, clientMessageId: randomUUID() }), 201);
    const plain = await say(outsider, 'The van is outside.');
    const asked = await say(outsider, 'When do I get my apron?');
    const item = await waitFor(async () => (await queue(second)).items.find((entry) => entry.url === `/dm/${dm}#message-${asked.id}`), 'the unnamed question reaches the other person\'s Inbox');
    assert.deepEqual([item.kind, item.reason, item.title, item.detail, item.project, item.from?.id, item.from?.name, item.answer], ['question', 'question', 'When do I get my apron?', '', null, outsider.id, 'ny-outsider', undefined],
      '"Question · ny-outsider", titled by what was asked');
    assert.equal((await queue(second)).items.some((entry) => entry.url === `/dm/${dm}#message-${plain.id}`), false, 'a message that asks nothing is no need');
    const note = (await inbox(second)).find((entry) => entry.id === item.key.slice(5));
    assert.deepEqual([note?.reason, note?.title], ['question', 'ny-outsider asked you']);

    // The other person's next message there answers it: it leaves their Inbox, and it reaches the asker as a Reply (#1424 decision 1).
    const answer = await say(second, 'On Friday, at the hall.');
    assert.deepEqual(answer.answered, [item.key], 'the answer names what it took out');
    assert.equal((await queue(second)).items.some((entry) => entry.key === item.key), false);
    const reply = await waitFor(async () => (await queue(outsider)).items.find((entry) => entry.url === `/dm/${dm}#message-${answer.id}`), 'the answer reaches the asker');
    assert.deepEqual([reply.kind, reply.answer, reply.title, reply.from?.id], ['mention', true, 'On Friday, at the hall.', second.id]);
    json(await resolve(outsider, reply.key, { action: 'done' }), 200);

    // In a group, only a question that names someone asks them.
    const group = json<{ id: string }>(await post(outsider, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [second.id, partner.id], title: 'Aprons' }), 201);
    const open = json<SentDmMessage>(await post(outsider, `/api/v1/dms/${group.id}/messages`, { body: 'Who has the key to the cupboard?', clientMessageId: randomUUID() }), 201);
    const told = await waitFor(async () => (await inbox(second)).find((entry) => entry.url === `/dm/${group.id}#message-${open.id}`), 'the group message reaches its people');
    assert.equal(told.reason, 'dm');
    assert.equal((await queue(second)).items.some((entry) => entry.url.startsWith(`/dm/${group.id}`)), false, 'an unnamed question in a group asks nobody');
  });

  test('a message in a task\'s discussion answers what was asked there, with the same Undo (#1170)', async () => {
    const task = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Seal the junction boxes' }), 201);
    const asked = json<{ conversationId: string }>(await post(partner, `/api/v1/work/${task.id}/discussion`,
      { body: '@Needs Owner which sealant did we order?', clientMessageId: randomUUID(), kind: 'text' }), 201);
    const note = await waitFor(async () => (await queue(owner)).items.find((item) => item.url.includes(asked.conversationId)), 'the question in the task reaches the queue');
    assert.equal(note.kind, 'question');
    const sent = json<SentConversationMessage>(await post(owner, `/api/v1/work/${task.id}/discussion`,
      { body: 'The grey silicone one, two tubes.', clientMessageId: randomUUID(), kind: 'text' }), 201);
    assert.deepEqual(sent.answered, [note.key]);
    assert.equal(find(await queue(owner), note.key), undefined, 'answered in the task, it left the Inbox');
    assert.equal((await restore(owner, note.key)).status, 204);
    assert.ok(find(await queue(owner), note.key), 'Undo brings it back');
    json(await resolve(owner, note.key, { action: 'done' }), 200);
  });

  test('an answer to your question reaches you: the reply lands in the asker\'s Inbox as a Reply, once (#1424 decision 1)', async () => {
    const inbox = async (someone: Person) => json<InboxResponse>(await someone.browser.request('GET', '/api/v1/inbox'), 200).items;
    const asked = json<Conversation>(await post(partner, `/api/v1/projects/${lamp.id}/conversations`,
      { body: '@Needs Owner can you send a photo of the new shelf?', clientMessageId: randomUUID() }), 201);
    await waitFor(async () => (await queue(owner)).items.find((item) => item.url.includes(asked.id)), 'the question reaches the person asked');
    // The answer, from the Inbox's Reply, is a reply in the question's thread.
    const answer = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${asked.id}/messages`,
      { body: 'Here it is, the left side is done.', clientMessageId: randomUUID() }), 201);
    const item = await waitFor(async () => (await queue(partner)).items.find((entry) => entry.url.endsWith(`#message-${answer.id}`)), 'the answer reaches the asker\'s Inbox');
    assert.deepEqual([item.kind, item.answer, item.title, item.detail, item.from?.id, item.project], ['mention', true, 'Here it is, the left side is done.', '', owner.id, { id: lamp.id, name: 'Garden sensors' }],
      'a mention named a Reply, titled by what was answered, who and where');
    assert.ok(item.key.startsWith('note:'));
    const note = (await inbox(partner)).find((entry) => entry.id === item.key.slice(5));
    assert.deepEqual([note?.reason, note?.title], ['mention', 'Needs Owner answered you in Garden sensors'], 'the notice says it is an answer, at the asker\'s level as a mention');

    // Only the first message after the question answers it; a second line, and someone else's reply, are ordinary replies.
    const more = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${asked.id}/messages`, { body: 'The right side tomorrow.', clientMessageId: randomUUID() }), 201);
    const other = json<SentConversationMessage>(await post(second, `/api/v1/conversations/${asked.id}/messages`, { body: 'Looks good to me.', clientMessageId: randomUUID() }), 201);
    const replies = await waitFor(async () => {
      const notes = (await inbox(partner)).filter((entry) => entry.url?.endsWith(`#message-${more.id}`) || entry.url?.endsWith(`#message-${other.id}`));
      return notes.length === 2 ? notes : undefined;
    }, 'both later lines reach the asker as replies');
    assert.deepEqual(replies.map((entry) => entry.reason), ['reply', 'reply']);
    assert.equal((await queue(partner)).items.filter((entry) => entry.url.includes(asked.id)).length, 1, 'one Reply waits, not three');

    // A mention that asks nothing is not a question, so a reply to it tells nobody more than a reply does.
    const told = json<Conversation>(await post(partner, `/api/v1/projects/${lamp.id}/conversations`, { body: '@Needs Owner the hose is fixed.', clientMessageId: randomUUID() }), 201);
    const thanks = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${told.id}/messages`, { body: 'Great, thank you.', clientMessageId: randomUUID() }), 201);
    const plain = await waitFor(async () => (await inbox(partner)).find((entry) => entry.url?.endsWith(`#message-${thanks.id}`)), 'the reply reaches its starter');
    assert.equal(plain.reason, 'reply');
    assert.equal((await queue(partner)).items.some((entry) => entry.url.includes(told.id)), false, 'no Inbox item for a reply to a mention');

    // The asker's own reply in the thread answers the Reply: it leaves their Inbox, as any reply takes what waits there.
    const back = json<SentConversationMessage>(await post(partner, `/api/v1/conversations/${asked.id}/messages`, { body: 'Thanks, perfect.', clientMessageId: randomUUID() }), 201);
    assert.ok(back.answered?.includes(item.key), 'the asker\'s reply takes the Reply out');

    // The same in a direct message: the answer names nobody, and it reaches the asker's Inbox with no space.
    const created = await post(partner, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [owner.id] });
    const dm = (created.json as { id: string }).id;
    json(await post(partner, `/api/v1/dms/${dm}/messages`, { body: 'Needs Owner, did you keep the receipt for the probes?', clientMessageId: randomUUID() }), 201);
    const said = json<SentDmMessage>(await post(owner, `/api/v1/dms/${dm}/messages`, { body: 'Yes, it is in the blue folder.', clientMessageId: randomUUID() }), 201);
    const inDm = await waitFor(async () => (await queue(partner)).items.find((entry) => entry.url === `/dm/${dm}#message-${said.id}`), 'the answer in the DM reaches the asker\'s Inbox');
    assert.deepEqual([inDm.kind, inDm.answer, inDm.title, inDm.project, inDm.from?.id], ['mention', true, 'Yes, it is in the blue folder.', null, owner.id]);
    for (const key of [inDm.key]) json(await resolve(partner, key, { action: 'done' }), 200);
  });

  test('what you wrote after it answers it, even when its notice is made after your message: an answer in a DM, a mention in a thread (founder check, Hubert 2026-11-18)', async () => {
    const inbox = async (someone: Person) => json<InboxResponse>(await someone.browser.request('GET', '/api/v1/inbox'), 200).items;
    // The generator makes notices after the message; holding its cursor lets the reader write before the notice exists, as a quick reply does.
    const beforeTheNotice = async (write: () => Promise<void>) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT seq FROM notification_cursor WHERE id = 'generator' FOR UPDATE`);
        await write();
        await client.query('COMMIT');
      } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
    };
    const answeredIt = async (url: string, label: string) => {
      const note = await waitFor(async () => (await inbox(owner)).find((entry) => entry.url === url), label);
      const key = `note:${note.id}`;
      assert.ok(note.readAt, 'it is read, as Done reads it');
      assert.equal(find(await queue(owner), key), undefined, 'it is not in the Inbox');
      assert.ok((await aside(owner)).done.some((entry) => entry.item.key === key), 'it is in done today');
      assert.equal((await restore(owner, key)).status, 204);
      assert.ok(find(await queue(owner), key), 'Put back brings it back');
      json(await resolve(owner, key, { action: 'done' }), 200);
    };

    // A Reply in a direct message: the owner asked, the partner answered, and the owner wrote again before the Reply was made.
    const created = await post(owner, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [partner.id] });
    assert.ok(created.status === 200 || created.status === 201, created.text);
    const dm = (created.json as { id: string }).id;
    const say = async (from: Person, body: string) => json<SentDmMessage>(await post(from, `/api/v1/dms/${dm}/messages`, { body, clientMessageId: randomUUID() }), 201);
    const asked = await say(owner, 'Can you borrow the ESP32 kits from the robotics club?');
    await waitFor(async () => (await queue(partner)).items.find((entry) => entry.url === `/dm/${dm}#message-${asked.id}`), 'the question reaches the partner');
    let answer!: SentDmMessage;
    await beforeTheNotice(async () => {
      answer = await say(partner, 'I can ask Ms. Novak tomorrow.');
      await say(owner, 'Great. Let us keep it between us until she says yes.');
    });
    await answeredIt(`/dm/${dm}#message-${answer.id}`, 'the answer\'s notice is made');

    // A mention in a thread: the owner replied there before the mention's notice was made.
    const thread = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`, { body: 'Who checks the frost probes this week?', clientMessageId: randomUUID() }), 201);
    let mention!: SentConversationMessage;
    await beforeTheNotice(async () => {
      mention = json<SentConversationMessage>(await post(partner, `/api/v1/conversations/${thread.id}/messages`, { body: '@Needs Owner the frost probes are back in the shed.', clientMessageId: randomUUID() }), 201);
      json(await post(owner, `/api/v1/conversations/${thread.id}/messages`, { body: 'Thanks, I will log them.', clientMessageId: randomUUID() }), 201);
    });
    await answeredIt(`/projects/${lamp.id}/conversations/${thread.id}#message-${mention.id}`, 'the mention\'s notice is made');

    // Writing before the message answers nothing: a mention after the owner's last line waits.
    const later = json<SentConversationMessage>(await post(partner, `/api/v1/conversations/${thread.id}/messages`, { body: '@Needs Owner one probe has a cracked cable.', clientMessageId: randomUUID() }), 201);
    const waits = await waitFor(async () => (await queue(owner)).items.find((entry) => entry.url.endsWith(`#message-${later.id}`)), 'the later mention waits');
    json(await resolve(owner, waits.key, { action: 'done' }), 200);
  });

  test('a reply written while the answer\'s notice is being stored still answers it: A asks in a DM, B answers, A writes again at the same time (founder check, Hubert 2026-11-18)', async () => {
    const created = await post(owner, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [second.id] });
    assert.ok(created.status === 200 || created.status === 201, created.text);
    const dm = (created.json as { id: string }).id;
    const asked = json<SentDmMessage>(await post(owner, `/api/v1/dms/${dm}/messages`, { body: 'Could the school lend us two more sensors?', clientMessageId: randomUUID() }), 201);
    await waitFor(async () => (await queue(second)).items.find((entry) => entry.url === `/dm/${dm}#message-${asked.id}`), 'the question reaches B');
    const hold = await pool.connect();
    const noteId = randomUUID();
    try {
      // The generator waits, so the answer's notice is written below by hand, as the generator writes it, in its own transaction.
      await hold.query('BEGIN');
      await hold.query(`SELECT seq FROM notification_cursor WHERE id = 'generator' FOR UPDATE`);
      const answer = json<SentDmMessage>(await post(second, `/api/v1/dms/${dm}/messages`, { body: 'I can ask Ms. Novak tomorrow.', clientMessageId: randomUUID() }), 201);
      const eventId = (await pool.query(`SELECT id FROM events WHERE kind = 'dm.message_sent.v1' AND data->>'messageId' = $1`, [answer.id])).rows[0].id as string;
      // A's next message and the notice are written at once: neither transaction sees the other's rows until it commits.
      let started!: () => void; let commit!: () => void;
      const replyStarted = new Promise<void>((resolve) => { started = resolve; });
      const gate = new Promise<void>((resolve) => { commit = resolve; });
      const reply = db.transaction(async (tx) => {
        // As the server appends: the DM's own counter gives the sequence.
        await tx.execute(sql`WITH next AS (UPDATE dms SET next_sequence = next_sequence + 1, last_message_at = now() WHERE id = ${dm}::uuid RETURNING next_sequence - 1 AS sequence)
          INSERT INTO dm_messages (id, workspace_id, dm_id, author_id, client_message_id, request_fingerprint, sequence, body)
          SELECT ${randomUUID()}::uuid, ${ws.id}::uuid, ${dm}::uuid, ${owner.id}, ${randomUUID()}::uuid, 'test', sequence, 'Great. Let us keep it between us.' FROM next`);
        const answered = await needsYouRows(tx).answerInDm(owner.id, dm);
        started();
        await gate;
        return answered;
      });
      await replyStarted;
      const notice = db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO notifications (id, user_id, workspace_id, source_type, source_id, title, body, url, reason, event_id, in_inbox, ai_origin, answer, from_actor)
          VALUES (${noteId}::uuid, ${owner.id}, ${ws.id}::uuid, 'dm', ${dm}::uuid, 'ny-second answered you', 'I can ask Ms. Novak tomorrow.', ${`/dm/${dm}#message-${answer.id}`},
            'mention', ${eventId}::uuid, true, false, true, ${`human:${second.id}`})`);
        return needsYouRows(tx).answeredBefore(owner.id, noteId);
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      commit();
      assert.deepEqual(await reply, [], 'the reply saw no notice yet');
      assert.equal(await notice, true, 'the notice, stored second, sees the reply and is stored done');
      await hold.query('COMMIT');
    } finally { await hold.query('ROLLBACK').catch(() => undefined); hold.release(); }
    const key = `note:${noteId}`;
    assert.equal(find(await queue(owner), key), undefined, 'the answer is not in A\'s Inbox');
    assert.ok((await aside(owner)).done.some((entry) => entry.item.key === key), 'it is in done today');
  });

  test('an answer reaches whoever asked it, by the detection that put the question in the answerer\'s Inbox, with no name in it (#1424 decision 1, personas-26 P2 #1)', async () => {
    const inbox = async (someone: Person) => json<InboxResponse>(await someone.browser.request('GET', '/api/v1/inbox'), 200).items;
    // The owner asks the partner by name; the partner answers and asks back without naming anyone.
    const thread = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`,
      { body: 'ny-partner, can you start at 6:00 on Monday?', clientMessageId: randomUUID() }), 201);
    await waitFor(async () => (await queue(partner)).items.find((item) => item.url.includes(thread.id)), 'the question reaches the partner');
    const ask = json<SentConversationMessage>(await post(partner, `/api/v1/conversations/${thread.id}/messages`,
      { body: 'Yes, I can be there at 6. Do I need a key?', clientMessageId: randomUUID() }), 201);
    const asked = await waitFor(async () => (await queue(owner)).items.find((item) => item.url.endsWith(`#message-${ask.id}`)), 'the answer that asks back reaches the owner\'s Inbox');
    assert.equal(asked.reason, 'question', 'it reached the owner as a question to them');
    // The owner answers it (Inbox › Reply is a reply in the thread): the partner asked, so the answer reaches the partner's Inbox.
    const said = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${thread.id}/messages`,
      { body: 'No, the back door code is 4512.', clientMessageId: randomUUID() }), 201);
    const item = await waitFor(async () => (await queue(partner)).items.find((entry) => entry.url.endsWith(`#message-${said.id}`)), 'the answer reaches the asker\'s Inbox');
    assert.deepEqual([item.kind, item.answer, item.title, item.from?.id], ['mention', true, 'No, the back door code is 4512.', owner.id]);
    const note = (await inbox(partner)).find((entry) => entry.id === item.key.slice(5));
    assert.deepEqual([note?.reason, note?.title], ['mention', 'Needs Owner answered you in Garden sensors']);

    // The same in a direct message between two people.
    const created = await post(owner, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [second.id] });
    const dm = (created.json as { id: string }).id;
    json(await post(owner, `/api/v1/dms/${dm}/messages`, { body: 'ny-second, can you close on Friday?', clientMessageId: randomUUID() }), 201);
    const back = json<SentDmMessage>(await post(second, `/api/v1/dms/${dm}/messages`, { body: 'Sure. Who has the alarm code?', clientMessageId: randomUUID() }), 201);
    await waitFor(async () => (await queue(owner)).items.find((entry) => entry.url === `/dm/${dm}#message-${back.id}` && entry.reason === 'question'), 'the DM answer that asks back reaches the owner as a question');
    const reply = json<SentDmMessage>(await post(owner, `/api/v1/dms/${dm}/messages`, { body: 'I do, I will text it to you.', clientMessageId: randomUUID() }), 201);
    const inDm = await waitFor(async () => (await queue(second)).items.find((entry) => entry.url === `/dm/${dm}#message-${reply.id}`), 'the DM answer reaches the asker\'s Inbox');
    assert.deepEqual([inDm.kind, inDm.answer], ['mention', true]);
  });
  test('a question in a thread that names nobody is the starter\'s, one answer on Home and in the Inbox; one that names someone reaches them when they join (personas-27 P2 5)', async () => {
    const inbox = async (someone: Person) => json<InboxResponse>(await someone.browser.request('GET', '/api/v1/inbox'), 200).items;
    const home = async (someone: Person) => json<{ items: { kind: string; source: { messageId?: string } | null }[]; nextStep: { text: string } | null }>(
      await someone.browser.request('GET', `/api/v1/return?place=project&id=${lamp.id}`), 200);
    // The owner starts a thread; the second writes in it; the partner asks a question that names nobody.
    const thread = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`, { body: 'Trays for the morning shift', clientMessageId: randomUUID() }), 201);
    json(await post(second, `/api/v1/conversations/${thread.id}/messages`, { body: 'I will bring them.', clientMessageId: randomUUID() }), 201);
    const ask = json<SentConversationMessage>(await post(partner, `/api/v1/conversations/${thread.id}/messages`, { body: 'Which size, small or large?', clientMessageId: randomUUID() }), 201);
    const item = await waitFor(async () => (await queue(owner)).items.find((entry) => entry.url.endsWith(`#message-${ask.id}`)), 'the starter is asked: Waiting for you and the Inbox');
    assert.deepEqual([item.kind, item.title, item.from?.id], ['question', 'Which size, small or large?', partner.id]);
    const note = (await inbox(owner)).find((entry) => entry.id === item.key.slice(5));
    assert.deepEqual([note?.reason, note?.title], ['question', 'ny-partner asked you in Garden sensors']);
    // Home says the same about it: a question to the starter.
    const ownerHome = await home(owner);
    assert.ok(ownerHome.items.some((entry) => entry.kind === 'question' && entry.source?.messageId === ask.id), 'Home names it a question to the starter');
    // Someone else who wrote in the thread is not asked, on Home or in the Inbox: it reaches them as a reply.
    const reply = await waitFor(async () => (await inbox(second)).find((entry) => entry.url?.endsWith(`#message-${ask.id}`)), 'the other writer hears the reply');
    assert.equal(reply.reason, 'reply');
    assert.equal((await queue(second)).items.some((entry) => entry.url.includes(thread.id)), false, 'not in the other writer\'s Inbox');
    assert.equal((await home(second)).items.some((entry) => entry.kind === 'question' && entry.source?.messageId === ask.id), false, 'not a question on the other writer\'s Home');
    // The starter's answer reaches the asker as a Reply (#1424 decision 1), and takes the question out of the starter's Inbox.
    const answer = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${thread.id}/messages`, { body: 'Large, please.', clientMessageId: randomUUID() }), 201);
    assert.ok(answer.answered?.includes(item.key), 'the starter\'s reply answers it');
    const back = await waitFor(async () => (await queue(partner)).items.find((entry) => entry.url.endsWith(`#message-${answer.id}`)), 'the answer reaches the asker');
    assert.deepEqual([back.kind, back.answer], ['mention', true]);

    // A question naming someone before they joined the space reaches them when they join, as if they had been there: from its asker, never
    // from whoever added them (personas-28 P2 4).
    const late = await person('ny-late');
    await addMember(owner, ws.id, late, 'member');
    const early = json<Conversation>(await post(partner, `/api/v1/projects/${lamp.id}/conversations`, { body: '@ny-late can you open at 7 on Monday?', clientMessageId: randomUUID() }), 201);
    // An answered one does not: someone wrote after it.
    const answered = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`, { body: '@ny-late do you have the keys?', clientMessageId: randomUUID() }), 201);
    json(await post(partner, `/api/v1/conversations/${answered.id}/messages`, { body: 'I gave them to Ola.', clientMessageId: randomUUID() }), 201);
    await grant(owner, lamp.id, late, 'contributor');
    const joined = await waitFor(async () => (await queue(late)).items.find((entry) => entry.url.includes(early.id)), 'the question asked before they joined reaches them');
    assert.deepEqual([joined.kind, joined.title, joined.from], ['question', '@ny-late can you open at 7 on Monday?', { kind: 'human', id: partner.id, name: 'ny-partner' }]);
    const lateNote = (await inbox(late)).find((entry) => entry.id === joined.key.slice(5));
    assert.equal(lateNote?.title, 'ny-partner asked you in Garden sensors');
    assert.equal((await queue(late)).items.some((entry) => entry.url.includes(answered.id)), false, 'an answered question does not');
    // Joining the company reaches its open spaces the same way.
    const open = await createProject(owner, ws.id, 'Bakery front', 'workspace');
    const newcomer = await person('ny-newcomer');
    const waiting = json<Conversation>(await post(second, `/api/v1/projects/${open.id}/conversations`, { body: '@ny-newcomer can you start on Monday?', clientMessageId: randomUUID() }), 201);
    await addMember(owner, ws.id, newcomer, 'member');
    const asked = await waitFor(async () => (await queue(newcomer)).items.find((entry) => entry.url.includes(waiting.id) && entry.kind === 'question'), 'the newcomer is asked what was asked of them');
    assert.equal(asked.from?.id, second.id, 'it comes from its asker, not from whoever added them');
  });
  test('making a task from a question answers it: it leaves the maker\'s Inbox (personas-28)', async () => {
    const thread = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`, { body: 'Flour for Saturday', clientMessageId: randomUUID() }), 201);
    const ask = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${thread.id}/messages`, { body: '@ny-second can you order the flour?', clientMessageId: randomUUID() }), 201);
    const other = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${thread.id}/messages`, { body: '@ny-second and who has the van?', clientMessageId: randomUUID() }), 201);
    const item = await waitFor(async () => (await queue(second)).items.find((entry) => entry.url.endsWith(`#message-${ask.id}`)), 'the question is in the Inbox');
    await waitFor(async () => (await queue(second)).items.find((entry) => entry.url.endsWith(`#message-${other.id}`)), 'the second question too');
    assert.equal(item.kind, 'question');
    json(await post(second, `/api/v1/projects/${lamp.id}/work`, { title: 'Order the flour', sources: [{ type: 'message', id: ask.id }] }), 201);
    const after = (await queue(second)).items;
    assert.equal(after.some((entry) => entry.url.endsWith(`#message-${ask.id}`)), false, 'the question its task was made from is answered');
    assert.ok(after.some((entry) => entry.url.endsWith(`#message-${other.id}`)), 'another question stays');
    // Someone else making a task from it answers nothing of the person asked.
    const third = json<SentConversationMessage>(await post(owner, `/api/v1/conversations/${thread.id}/messages`, { body: '@ny-second can you bring the trays?', clientMessageId: randomUUID() }), 201);
    await waitFor(async () => (await queue(second)).items.find((entry) => entry.url.endsWith(`#message-${third.id}`)), 'the third question');
    json(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Bring the trays', sources: [{ type: 'message', id: third.id }] }), 201);
    assert.ok((await queue(second)).items.some((entry) => entry.url.endsWith(`#message-${third.id}`)), 'a task someone else made answers nothing for them');
  });

  test('a task given to you reaches your Inbox, and leaves when you open, start or finish it, or it is given to someone else (#1424 C)', async () => {
    const give = async (title: string, to: Person, by: Person = partner) =>
      json<WorkItem>(await post(by, `/api/v1/projects/${lamp.id}/work`, { title, owners: [{ kind: 'human', id: to.id }] }), 201);
    const arrived = (someone: Person, task: WorkItem) => waitFor(() => taskItem(someone, task.id), `“${task.title}” reaches the Inbox`);

    // Given by someone else: "Task · ny-partner · Garden sensors", titled by the task, opening it in the panel.
    const lids = await give('Seal the lids', second);
    const item = await arrived(second, lids);
    assert.equal(item.kind, 'task');
    assert.match(item.key, /^note:/);
    assert.equal(item.title, `#${lids.number} Seal the lids`);
    assert.deepEqual(item.from, { kind: 'human', id: partner.id, name: 'ny-partner' });
    assert.deepEqual(item.project, { id: lamp.id, name: 'Garden sensors' });
    assert.equal(item.url, `/projects/${lamp.id}/tasks?open=work:${lids.id}`);
    assert.deepEqual(item.task, { workId: lids.id, number: lids.number, version: lids.version });
    assert.equal(item.reason, null);
    assert.equal(await taskItem(partner, lids.id), undefined, 'the giver is not asked');

    // Opening it reads the notification that gave it: it leaves.
    json(await post(second, `/api/v1/inbox/${item.key.slice(5)}/read`, {}), 200);
    assert.equal(await taskItem(second, lids.id), undefined, 'opened, it leaves the Inbox');

    // Starting it, or finishing it.
    const started = await give('Order the seals', second);
    await arrived(second, started);
    json(await patch(second, `/api/v1/work/${started.id}`, { status: 'in_progress', expectedVersion: started.version }), 200);
    assert.equal(await taskItem(second, started.id), undefined, 'started, it leaves');
    const finished = await give('Count the jars', second);
    await arrived(second, finished);
    json(await patch(second, `/api/v1/work/${finished.id}`, { status: 'done', expectedVersion: finished.version }), 200);
    assert.equal(await taskItem(second, finished.id), undefined, 'finished, it leaves');

    // Given to someone else: it leaves the first person's Inbox and reaches the new owner's.
    const moved = await give('Label the shelf', second);
    await arrived(second, moved);
    json(await patch(partner, `/api/v1/work/${moved.id}`, { owners: [{ kind: 'human', id: owner.id }], expectedVersion: moved.version }), 200);
    assert.equal(await taskItem(second, moved.id), undefined, 'given to someone else, it leaves');
    const now = await arrived(owner, moved);
    assert.equal(now.from?.id, partner.id);

    // Giving a task to yourself tells nobody and is no item; a blocked task given to you is its one Blocked item.
    const own = json<WorkItem>(await post(second, `/api/v1/projects/${lamp.id}/work`, { title: 'Sweep the bakery', owners: [{ kind: 'human', id: second.id }] }), 201);
    const blocked = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, {
      title: 'Fit the hinges', owners: [{ kind: 'human', id: second.id }], status: 'blocked', blocker: 'The hinges are not here yet',
    }), 201);
    const marker = await give('Marker after the others', second);
    await arrived(second, marker);
    const after = await queue(second);
    assert.equal(after.items.some((entry) => entry.kind === 'task' && entry.task?.workId === own.id), false, 'a task given to yourself is no item');
    assert.equal(after.items.some((entry) => entry.kind === 'task' && entry.task?.workId === blocked.id), false, 'a blocked task is not a Task too');
    assert.ok(find(after, `blocked:${blocked.id}`), 'it is the Blocked item');
    const notes = json<InboxResponse>(await second.browser.request('GET', '/api/v1/inbox'), 200).items;
    assert.equal(notes.some((note) => note.url?.endsWith(own.id)), false, 'and nobody is told');

    // Done, Not now and Undo, as for every item.
    const key = (await taskItem(second, marker.id))!.key;
    json(await resolve(second, key, { action: 'done' }), 200);
    assert.equal(await taskItem(second, marker.id), undefined);
    assert.equal((await restore(second, key)).status, 204);
    assert.ok(await taskItem(second, marker.id), 'Undo brings it back');

    // The Inbox's Done finishes the task (founder decision 2026-11-15): the queue's Done is the task's own change to Done. The giver sees it
    // done, the item leaves and is in done today (personas-33 P2 2); Undo and Put back (the DELETE) put the task back to To do and the item back.
    const apron = await give('Sew the aprons', second);
    const given = await arrived(second, apron);
    const before = await queue(second);
    json(await resolve(second, given.key, { action: 'done' }), 200);
    assert.equal(json<WorkItem>(await partner.browser.request('GET', `/api/v1/work/${apron.id}`), 200).status, 'done', 'the giver sees it done');
    const doneNow = await queue(second);
    assert.equal(find(doneNow, given.key), undefined, 'finished from the Inbox, it leaves');
    assert.equal(doneNow.doneToday, before.doneToday + 1, 'and is counted in done today');
    const listed = (await aside(second)).done.find((entry) => entry.item.key === given.key);
    assert.equal(listed?.item.title, `#${apron.number} Sew the aprons`, 'listed there, so it can be put back');
    assert.equal((await restore(second, given.key)).status, 204);
    assert.equal(json<WorkItem>(await partner.browser.request('GET', `/api/v1/work/${apron.id}`), 200).status, 'open', 'Put back: To do again');
    const back = await taskItem(second, apron.id);
    assert.equal(back?.key, given.key, 'and the item is back in the Inbox');
    assert.ok((back?.task?.version ?? 0) > given.task!.version, 'with the version Done would finish now');
    assert.equal((await queue(second)).doneToday, before.doneToday);
  });

  test('"for later" and "done today" open their lists, and each item comes back from there (#1424 E)', async () => {
    const someone = await person('ny-aside');
    await addMember(owner, ws.id, someone, 'member');
    await grant(owner, lamp.id, someone, 'contributor');
    const first = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Wash the trays', owners: [{ kind: 'human', id: someone.id }] }), 201);
    const second2 = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Dry the trays', owners: [{ kind: 'human', id: someone.id }] }), 201);
    const thread = json<Conversation>(await post(partner, `/api/v1/projects/${lamp.id}/conversations`, { body: '@ny-aside can you check the oven?', clientMessageId: randomUUID() }), 201);
    const washing = await waitFor(() => taskItem(someone, first.id), 'the first task');
    const drying = await waitFor(() => taskItem(someone, second2.id), 'the second task');
    const asked = await waitFor(async () => (await queue(someone)).items.find((item) => item.url.includes(thread.id)), 'the question');
    assert.deepEqual(await aside(someone), { later: [], done: [] }, 'nothing is put aside yet');

    const until = inHours(20);
    json(await resolve(someone, washing.key, { action: 'snooze', until }), 200);
    json(await resolve(someone, drying.key, { action: 'done' }), 200);
    json(await resolve(someone, asked.key, { action: 'done' }), 200);

    const counted = await queue(someone);
    const lists = await aside(someone);
    assert.equal(counted.later, 1);
    assert.equal(counted.doneToday, 2);
    assert.deepEqual(lists.later.map((entry) => [entry.item.key, entry.state, entry.until]), [[washing.key, 'snoozed', new Date(until).toISOString()]],
      'for later: the item, with when it comes back');
    assert.deepEqual(lists.later[0]!.item.title, washing.title);
    assert.deepEqual(new Set(lists.done.map((entry) => entry.item.key)), new Set([drying.key, asked.key]), 'done today: a task and a question, though read');
    assert.ok(lists.done.every((entry) => entry.state === 'done' && entry.until === null && Date.now() - Date.parse(entry.at) < 600_000));
    assert.equal(lists.done.find((entry) => entry.item.key === asked.key)?.item.title, '@ny-aside can you check the oven?');

    // Bring back now, and Put back: the same Undo; each is in the Inbox again and out of its list.
    assert.equal((await restore(someone, washing.key)).status, 204);
    assert.equal((await restore(someone, asked.key)).status, 204);
    const back = await queue(someone);
    assert.ok(find(back, washing.key), 'brought back now');
    assert.ok(find(back, asked.key), 'put back');
    assert.equal(back.later, 0);
    assert.equal(back.doneToday, 1);
    const rest = await aside(someone);
    assert.deepEqual(rest.later, []);
    assert.deepEqual(rest.done.map((entry) => entry.item.key), [drying.key]);

    // Done on an item that is no longer a need is not counted: the task someone else started since would not come back.
    const finished = json<WorkItem>(await partner.browser.request('GET', `/api/v1/work/${second2.id}`), 200);
    assert.equal(finished.status, 'done', 'Done on a task given to you finished it');
    json(await patch(partner, `/api/v1/work/${second2.id}`, { status: 'in_progress', expectedVersion: finished.version }), 200);
    assert.equal((await queue(someone)).doneToday, 0);
    assert.deepEqual((await aside(someone)).done, []);
  });

  test('what needs you stays however many ordinary notifications arrive after it: a question, a task given to you and a mention done today (sweep-34 C1)', async () => {
    const flooded = await person('ny-flood');
    await addMember(owner, ws.id, flooded, 'member');
    await grant(owner, lamp.id, flooded, 'contributor');
    const asking = json<Conversation>(await post(partner, `/api/v1/projects/${lamp.id}/conversations`, { body: '@ny-flood can you water the beds?', clientMessageId: randomUUID() }), 201);
    const telling = json<Conversation>(await post(partner, `/api/v1/projects/${lamp.id}/conversations`, { body: '@ny-flood the seeds came.', clientMessageId: randomUUID() }), 201);
    const given = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Sow the beans', owners: [{ kind: 'human', id: flooded.id }] }), 201);
    const question = await waitFor(async () => (await queue(flooded)).items.find((item) => item.url.includes(asking.id)), 'the question');
    const mention = await waitFor(async () => (await queue(flooded)).items.find((item) => item.url.includes(telling.id)), 'the mention');
    const task = await waitFor(() => taskItem(flooded, given.id), 'the task given');
    assert.equal(mention.kind, 'mention');
    json(await resolve(flooded, mention.key, { action: 'done' }), 200);
    const before = await queue(flooded);
    assert.deepEqual([find(before, question.key)?.kind, find(before, task.key)?.kind, before.doneToday], ['question', 'task', 1]);

    // More ordinary notifications than any page, all newer: one person's direct messages (the sweep's 101, and more).
    const created = await post(outsider, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [flooded.id] });
    assert.ok(created.status === 200 || created.status === 201, created.text);
    const dm = (created.json as { id: string }).id;
    await pool.query(`INSERT INTO notifications (id, user_id, workspace_id, source_type, source_id, title, body, url, reason, ai_origin, created_at)
      SELECT gen_random_uuid(), $1, $2, 'dm', $3::uuid, 'ny-outsider sent you a message', 'Message ' || i, '/dm/' || $3::text, 'dm', false, now() + i * interval '1 millisecond'
      FROM generate_series(1, 450) AS i`, [flooded.id, ws.id, dm]);
    const inbox = json<InboxResponse>(await flooded.browser.request('GET', '/api/v1/inbox'), 200);
    assert.ok(inbox.items.length && inbox.items.every((item) => item.reason === 'dm'), 'the newest notifications are all ordinary messages');

    const after = await queue(flooded);
    assert.ok(find(after, question.key), 'the unread question is still in the Inbox');
    assert.ok(find(after, task.key), 'the task given is still in the Inbox');
    assert.equal(after.count, before.count, 'the count does not drop');
    assert.equal(after.doneToday, 1, 'the mention done today is still counted');
    assert.deepEqual((await aside(flooded)).done.map((entry) => entry.item.key), [mention.key], 'and listed in done today');
    // Put back brings it back from under the flood; the messages still count for the tab's "(N)".
    assert.equal((await restore(flooded, mention.key)).status, 204);
    const back = await queue(flooded);
    assert.ok(find(back, mention.key), 'put back');
    assert.equal(back.count, before.count + 1);
  });

  test('a blocked item put back after Done, or after Unblock, comes back in its old place, not at the top (sweep-34 C11)', async () => {
    const someone = await person('ny-place');
    await addMember(owner, ws.id, someone, 'member');
    await grant(owner, lamp.id, someone, 'contributor');
    const blockedTask = async (title: string) => json<WorkItem>(await post(someone, `/api/v1/projects/${lamp.id}/work`,
      { title, owners: [{ kind: 'human', id: someone.id }], status: 'blocked', blocker: 'Waiting for the frames' }), 201);
    const older = await blockedTask('Paint the frames');
    // One blocked later by a move, not made blocked.
    const open = json<WorkItem>(await post(someone, `/api/v1/projects/${lamp.id}/work`, { title: 'Glaze the frames', owners: [{ kind: 'human', id: someone.id }] }), 201);
    const moved = json<WorkItem>(await patch(someone, `/api/v1/work/${open.id}`, { status: 'blocked', blocker: 'No glass yet', expectedVersion: open.version }), 200);
    const newer = await blockedTask('Hang the frames');
    const order = async () => (await queue(someone)).items.filter((item) => item.kind === 'blocked').map((item) => [item.key, item.at, item.blocked?.since]);
    const first = await order();
    assert.deepEqual(first.map(([key]) => key), [`blocked:${newer.id}`, `blocked:${moved.id}`, `blocked:${older.id}`], 'newest blocked first');
    assert.ok(first.every(([, at, since]) => at === since), 'an item\'s time is when it was blocked');

    // Done, then Undo (the same DELETE as Put back): the task is blocked again, in its old place.
    json(await resolve(someone, `blocked:${older.id}`, { action: 'done' }), 200);
    assert.equal((await restore(someone, `blocked:${older.id}`)).status, 204);
    assert.deepEqual(await order(), first, 'Undo of Done puts it back where it was');

    // Unblock, then its Undo: the task's own change back to Blocked with `restore: true`, as the Inbox's Z sends it.
    const doing = json<WorkItem>(await patch(someone, `/api/v1/work/${moved.id}`, { status: 'in_progress', blocker: null, expectedVersion: moved.version }), 200);
    json(await patch(someone, `/api/v1/work/${moved.id}`, { status: 'blocked', blocker: 'No glass yet', restore: true, expectedVersion: doing.version }), 200);
    assert.deepEqual(await order(), first, 'Undo of Unblock puts it back where it was');

    // Editing the reason of a blocked task is no new block.
    const now = json<WorkItem>(await someone.browser.request('GET', `/api/v1/work/${older.id}`), 200);
    json(await patch(someone, `/api/v1/work/${older.id}`, { blocker: 'Waiting for the oak frames', expectedVersion: now.version }), 200);
    assert.deepEqual((await order()).map(([key, at]) => [key, at]), first.map(([key, at]) => [key, at]), 'a new reason keeps its place');
  });

  test('Remove then Restore keeps what the person put off for later and marked done (personas-35, founder decision F)', async () => {
    const away = await person('ny-away');
    await addMember(owner, ws.id, away, 'member');
    await grant(owner, lamp.id, away, 'contributor');
    const putOff = json<Decision>(await post(partner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Water the beds at dawn' }), 201);
    const finished = json<Decision>(await post(partner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Mulch the beds in May' }), 201);
    const own = json<WorkItem>(await post(away, `/api/v1/projects/${lamp.id}/work`, { title: 'Fix the leaking hose', owners: [{ kind: 'human', id: away.id }] }), 201);
    json(await patch(away, `/api/v1/work/${own.id}`, { status: 'blocked', blocker: 'Waiting for a new clamp', expectedVersion: own.version }), 200);
    const keys = { later: `decision:${putOff.id}`, done: `decision:${finished.id}`, blocked: `blocked:${own.id}` };
    const first = await queue(away);
    for (const key of Object.values(keys)) assert.ok(find(first, key), `${key} needs them`);
    json(await resolve(away, keys.later, { action: 'snooze', until: inHours(20) }), 200);
    json(await resolve(away, keys.blocked, { action: 'snooze', until: inHours(20) }), 200);
    json(await resolve(away, keys.done, { action: 'done' }), 200);
    const before = await queue(away);
    assert.deepEqual([before.later, before.doneToday], [2, 1]);

    await removeMember(owner, ws.id, away);
    // Their Inbox was open: it is read again while they are out, as the page does when the removal reaches it.
    assert.deepEqual((await queue(away)).items, [], 'nothing needs someone who is no longer in the company');
    expectStatus(await owner.browser.request('POST', `/api/v1/workspaces/${ws.id}/removed-people/${away.id}/restore`), 201);

    const back = await queue(away);
    for (const key of Object.values(keys)) assert.equal(find(back, key), undefined, `${key} stays where they put it`);
    assert.deepEqual([back.later, back.doneToday], [2, 1], 'for later and done today are as they were');
    const lists = await aside(away);
    assert.deepEqual(new Set(lists.later.map((entry) => entry.item.key)), new Set([keys.later, keys.blocked]));
    assert.deepEqual(lists.done.map((entry) => entry.item.key), [keys.done]);
  });
});
