import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { DomainError, type Principal } from '@flux/core';
import type { Agent, Conversation, Decision, Page, Project, ProjectWorkView, TaskActivityPage, TaskDiscussion, WorkDetailProjection, Workspace, WorkItem } from '@flux/contracts';
import { workUseCases } from '../../apps/server/src/work/adapters.js';
import { db, pool } from './support/db.js';
import { oldMap, oldThought } from './support/old-map.js';
import type { ClientResponse } from './support/http.js';
import { addMember, expectStatus, grant, person, project as createProject, removeMember, workspace, type Person } from './support/people.js';
import { StreamClient } from './support/stream.js';
import { savePage, type SavedPage } from './support/pages.js';

// Work items, decisions and results linked to conversations (issue #101): access for two
// people and outsiders, supersede history (no task is moved by a decision), If-Match conflicts, idempotent
// retries, events for the stream, and the agent rule (propose, never accept).

const KINDS = ['project.work_created.v1', 'project.work_updated.v1', 'project.decision_proposed.v1', 'project.decision_accepted.v1', 'project.link_created.v1'];
const post = (someone: Person, path: string, body: unknown, headers?: Record<string, string>) => someone.browser.request('POST', path, { body, headers });
const patch = (someone: Person, path: string, body: unknown, headers?: Record<string, string>) => someone.browser.request('PATCH', path, { body, headers });
const get = (someone: Person, path: string) => someone.browser.request('GET', path);
const json = <T>(response: ClientResponse, status: number, label?: string) => expectStatus(response, status, label) as T;

async function rejects(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => error instanceof DomainError && error.code === code);
}

describe('work, decisions and results in a project', () => {
  let owner: Person;
  let partner: Person;
  let viewer: Person;
  let outsider: Person;
  let ws: Workspace;
  let lamp: Project;
  let conversation: Conversation;
  let material: SavedPage;
  let agent: Agent;

  before(async () => {
    [owner, partner, viewer, outsider] = await Promise.all(['work-owner', 'work-partner', 'work-viewer', 'work-outsider'].map(person));
    ws = await workspace(owner, 'Maker space');
    for (const someone of [partner, viewer, outsider]) await addMember(owner, ws.id, someone, 'member');
    lamp = await createProject(owner, ws.id, 'Gesture lamp', 'restricted');
    await grant(owner, lamp.id, partner, 'contributor');
    await grant(owner, lamp.id, viewer, 'contributor');
    conversation = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`,
      { body: 'Camera or sensor? Let us test the camera in low light first.', clientMessageId: randomUUID() }), 201);
    material = await savePage(owner.browser, lamp.id, { title: 'Low-light test plan', body: '5 lux, 20 gestures' });
    agent = json<Agent>(await post(owner, `/api/v1/workspaces/${ws.id}/agents`, { name: 'Lab helper', owner: 'self' }), 201);
  });

  test('a task made from your own message is yours; one made from someone else\'s keeps no owner (#1424 M)', async () => {
    // Its own space, so the other tests' lists keep their counts.
    const bench = await createProject(owner, ws.id, 'Own tasks', 'restricted');
    await grant(owner, bench.id, partner, 'contributor');
    await grant(owner, bench.id, viewer, 'contributor');
    const mine = json<Conversation>(await post(partner, `/api/v1/projects/${bench.id}/conversations`,
      { body: 'I will order the PIR sensor today.', clientMessageId: randomUUID() }), 201).messages[0]!;
    const fromMine = json<WorkItem>(await post(partner, `/api/v1/projects/${bench.id}/work`, { title: 'Order the PIR sensor', sources: [{ type: 'message', id: mine.id }] }), 201);
    assert.deepEqual(fromMine.owners, [{ kind: 'human', id: partner.id, name: 'work-partner' }], 'made from your own message, it is yours');
    // Nobody is told of a task they gave themselves.
    const stored = (await pool.query("SELECT data FROM events WHERE kind = 'project.work_created.v1' AND data->>'workId' = $1", [fromMine.id])).rows[0].data as Record<string, unknown>;
    assert.equal(stored.assignedTo, undefined);
    // Owners named in the command win, and so does "No owner" ([]).
    const nobody = json<WorkItem>(await post(partner, `/api/v1/projects/${bench.id}/work`, { title: 'Maybe order two', owners: [], sources: [{ type: 'message', id: mine.id }] }), 201);
    assert.deepEqual(nobody.owners, []);
    const given = json<WorkItem>(await post(partner, `/api/v1/projects/${bench.id}/work`, { title: 'Check the order', owners: [{ kind: 'human', id: viewer.id }], sources: [{ type: 'message', id: mine.id }] }), 201);
    assert.equal(given.owners[0]?.id, viewer.id);
    // Someone else's message keeps the plain rule: nobody owns it until someone is chosen, even when it names the maker.
    const asked = json<Conversation>(await post(owner, `/api/v1/projects/${bench.id}/conversations`,
      { body: 'work-viewer, can you bake the enclosure tonight?', clientMessageId: randomUUID() }), 201).messages[0]!;
    const fromTheirs = json<WorkItem>(await post(viewer, `/api/v1/projects/${bench.id}/work`, { title: 'Bake the enclosure', sources: [{ type: 'message', id: asked.id }] }), 201);
    assert.deepEqual(fromTheirs.owners, []);
    // A task with no message is as before.
    assert.deepEqual(json<WorkItem>(await post(partner, `/api/v1/projects/${bench.id}/work`, { title: 'Sweep the bench' }), 201).owners, []);
    // Done, so the partner's assigned work below is only what the other tests give them.
    json<WorkItem>(await patch(partner, `/api/v1/work/${fromMine.id}`, { status: 'done' }, { 'if-match': `"${fromMine.version}"` }), 200);
  });

  test('work is created from a message in one action and the message stays in place', async () => {
    const message = conversation.messages[0]!;
    const work = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, {
      title: 'Test the camera in low light', outcome: 'Know whether the camera tracks gestures at 5 lux',
      owners: [{ kind: 'human', id: partner.id }], sources: [{ type: 'message', id: message.id }],
    }), 201);
    assert.equal(work.status, 'open');
    assert.equal(work.version, 1);
    assert.deepEqual(work.owners, [{ kind: 'human', id: partner.id, name: 'work-partner' }]);
    assert.deepEqual(work.audience, { kind: 'project', projectId: lamp.id });
    assert.deepEqual(work.links.map((link) => [link.role, link.to]), [['source', { type: 'message', id: message.id }]]);
    const thread = json<Conversation>(await get(owner, `/api/v1/conversations/${conversation.id}`), 200);
    assert.equal(thread.messages[0]!.body, message.body, 'the source message is unchanged');
    assert.equal(thread.messages.length, 1, 'no message is copied or moved');

    // A small task needs nothing but a title.
    const small = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Order a PIR sensor' }), 201);
    assert.equal(small.outcome, '');

    // Project readers see it; nobody else learns that it exists.
    assert.equal(json<WorkItem>(await get(viewer, `/api/v1/work/${work.id}`), 200).title, work.title);
    const missing = await get(outsider, `/api/v1/work/${randomUUID()}`);
    const hidden = await get(outsider, `/api/v1/work/${work.id}`);
    assert.equal(hidden.status, 404);
    assert.deepEqual([hidden.json, missing.json].map((body) => (body as { code: string }).code), ['WORK_NOT_FOUND', 'WORK_NOT_FOUND']);
    assert.equal((await get(outsider, `/api/v1/projects/${lamp.id}/work`)).status, 404);
    assert.equal((await post(outsider, `/api/v1/projects/${lamp.id}/work`, { title: 'Outsider cannot add' })).status, 404);

    // Owners and links must be inside the project's audience.
    const noAccess = await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Hand to outsider', owners: [{ kind: 'human', id: outsider.id }] });
    assert.equal(noAccess.status, 422);
    assert.equal((noAccess.json as { code: string }).code, 'OWNER_WITHOUT_ACCESS');
    const elsewhere = await createProject(owner, ws.id, 'Other project', 'restricted');
    const otherThread = json<Conversation>(await post(owner, `/api/v1/projects/${elsewhere.id}/conversations`, { body: 'Elsewhere', clientMessageId: randomUUID() }), 201);
    const foreign = await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Foreign source', sources: [{ type: 'message', id: otherThread.messages[0]!.id }] });
    assert.equal((foreign.json as { code: string }).code, 'LINK_TARGET_NOT_FOUND');
    const list = json<Page<WorkItem>>(await get(partner, `/api/v1/projects/${lamp.id}/work`), 200);
    assert.equal(list.total, 2);
    const source = list.items.find((item) => item.id === work.id)!.links[0]!;
    assert.deepEqual([source.toTitle, source.fromTitle, source.conversationId], [message.body, work.title, conversation.id]);
  });

  test('a task no longer comes from a thought (C-75); one made from a kept map\'s thoughts before shows their words, and nothing of a private map', async () => {
    const shared = await oldMap({ workspaceId: ws.id, userId: owner.id, title: 'Sensing options', projectId: lamp.id });
    const camera = await oldThought({ workspaceId: ws.id, sketchId: shared.id, userId: owner.id, text: 'Camera' });
    const dark = await oldThought({ workspaceId: ws.id, sketchId: shared.id, userId: owner.id, text: 'Works in the dark', x: 200 });
    const mine = await oldMap({ workspaceId: ws.id, userId: owner.id, title: 'Private' });
    const secret = await oldThought({ workspaceId: ws.id, sketchId: mine.id, userId: owner.id, text: 'Secret' });
    const refused = await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Experiment: camera in low light', sources: [{ type: 'thought', id: camera.id }] });
    assert.equal(refused.status, 400, refused.text);
    const experiment = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Experiment: camera in low light' }), 201);
    for (const thought of [camera, dark, secret]) {
      await pool.query(`INSERT INTO project_object_links (id, workspace_id, project_id, role, from_type, from_id, to_type, to_id, created_by_kind, created_by_id)
        VALUES ($1, $2, $3, 'source', 'work', $4, 'thought', $5, 'human', $6)`, [randomUUID(), ws.id, lamp.id, experiment.id, thought.id, partner.id]);
    }
    const read = json<WorkItem>(await get(partner, `/api/v1/work/${experiment.id}`), 200);
    // A target outside the space's own maps reads as no words at all, as any link target that is gone does.
    const titles = Object.fromEntries(read.links.filter((link) => link.to.type === 'thought').map((link) => [link.to.id, link.toTitle]));
    assert.deepEqual(titles, { [camera.id]: 'Camera', [dark.id]: 'Works in the dark', [secret.id]: '' }, 'the words of the space\'s map, and nothing of the private one');
    assert.equal(JSON.stringify(read).includes('Secret'), false);
  });

  test('changes need If-Match; stale and concurrent changes get 409 and retries are idempotent', async () => {
    const work = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Sketch the lamp arm' }), 201);
    assert.equal((await patch(owner, `/api/v1/work/${work.id}`, { status: 'in_progress' })).status, 428);
    const fetched = await get(owner, `/api/v1/work/${work.id}`);
    assert.equal(fetched.headers.get('etag'), '"1"');
    const moved = json<WorkItem>(await patch(owner, `/api/v1/work/${work.id}`, { status: 'blocked', blocker: 'Waiting for the hinge' }, { 'if-match': '"1"' }), 200);
    assert.deepEqual([moved.status, moved.blocker, moved.version], ['blocked', 'Waiting for the hinge', 2]);
    const stale = await patch(partner, `/api/v1/work/${work.id}`, { title: 'Stale edit' }, { 'if-match': '"1"' });
    assert.equal(stale.status, 409);
    assert.equal((stale.json as { code: string; currentVersion: number }).currentVersion, 2);

    // Two people change the same version at once: exactly one wins.
    const race = await Promise.all([
      patch(owner, `/api/v1/work/${work.id}`, { status: 'in_progress' }, { 'if-match': '"2"' }),
      patch(partner, `/api/v1/work/${work.id}`, { status: 'done' }, { 'if-match': '"2"' }),
    ]);
    assert.deepEqual(race.map((response) => response.status).sort(), [200, 409]);
    const after = json<WorkItem>(await get(owner, `/api/v1/work/${work.id}`), 200);
    assert.equal(after.version, 3);
    assert.equal(after.blocker, null, 'leaving blocked clears the blocker');

    // A lost response is retried with the same Idempotency-Key: one row, one event, same body.
    const key = randomUUID();
    const before = await pool.query('SELECT count(*)::int AS n FROM events WHERE object_id = $1', [lamp.id]);
    const first = await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Print the diffuser' }, { 'idempotency-key': key });
    const retry = await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Print the diffuser' }, { 'idempotency-key': key });
    assert.equal(first.status, 201);
    assert.equal(retry.status, 201);
    assert.equal(retry.headers.get('idempotent-replayed'), 'true');
    assert.equal((retry.json as WorkItem).id, (first.json as WorkItem).id);
    const rows = await pool.query('SELECT count(*)::int AS n FROM project_work_items WHERE project_id = $1 AND title = $2', [lamp.id, 'Print the diffuser']);
    assert.equal(rows.rows[0].n, 1);
    const afterEvents = await pool.query('SELECT count(*)::int AS n FROM events WHERE object_id = $1', [lamp.id]);
    assert.equal(afterEvents.rows[0].n, before.rows[0].n + 1);
    const reused = await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Something else' }, { 'idempotency-key': key });
    assert.equal(reused.status, 422);

    const updateKey = randomUUID();
    const change = { title: 'Print the frosted diffuser' };
    const workId = (first.json as WorkItem).id;
    const changed = await patch(owner, `/api/v1/work/${workId}`, change, { 'if-match': '"1"', 'idempotency-key': updateKey });
    const again = await patch(owner, `/api/v1/work/${workId}`, change, { 'if-match': '"1"', 'idempotency-key': updateKey });
    assert.equal(changed.status, 200);
    assert.equal(again.status, 200, 'the retry replays instead of failing as stale');
    assert.equal((again.json as WorkItem).version, 2);
    assert.equal(again.headers.get('etag'), '"2"');
  });

  test('only people accept decisions; superseding keeps history and moves no task', async () => {
    const camera = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Camera gesture prototype', status: 'in_progress' }), 201);
    const enclosure = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Lamp enclosure' }), 201);
    const message = conversation.messages[0]!;
    const first = json<Decision>(await post(partner, `/api/v1/projects/${lamp.id}/decisions`, {
      title: 'Use a camera for gestures', rationale: 'Richest gesture set', affects: [camera.id],
      sources: [{ type: 'message', id: message.id }, { type: 'material', id: material.materialId, version: 1 }],
    }), 201);
    assert.equal(first.status, 'proposed');
    assert.deepEqual(first.links.map((link) => link.role).sort(), ['affects', 'source', 'source']);
    assert.equal((await post(outsider, `/api/v1/decisions/${first.id}/accept`, {}, { 'if-match': '"1"' })).status, 404);
    assert.equal((await post(owner, `/api/v1/decisions/${first.id}/accept`, {})).status, 428);
    const accepted = json<Decision>(await post(owner, `/api/v1/decisions/${first.id}/accept`, {}, { 'if-match': '"1"' }), 200);
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.decidedBy?.id, owner.id);
    assert.equal((await post(owner, `/api/v1/decisions/${first.id}/accept`, {}, { 'if-match': '"2"' })).status, 409);

    // An agent with a contributor grant can propose, never accept.
    const helper: Principal = { kind: 'agent', id: agent.id };
    const agentWork = workUseCases(db);
    const proposal = await agentWork.proposeDecision(helper, lamp.id, { title: 'Try a ToF sensor', rationale: 'Works in the dark', supersedes: first.id });
    assert.deepEqual([proposal.proposedBy.kind, proposal.proposedBy.name], ['agent', 'Lab helper']);
    await rejects(agentWork.acceptDecision(helper, proposal.id, 1), 'DECISION_NEEDS_PERSON');
    await rejects(agentWork.acceptDecision({ kind: 'agent', id: randomUUID() }, proposal.id, 1), 'DECISION_NOT_FOUND');

    // A person accepts the agent's proposal, which replaces the first decision. That only marks the first one replaced (#871):
    // no task is moved or linked, even by a client that still names tasks to keep or park.
    const cameraBefore = json<WorkItem>(await get(partner, `/api/v1/work/${camera.id}`), 200);
    const enclosureBefore = json<WorkItem>(await get(partner, `/api/v1/work/${enclosure.id}`), 200);
    const replacement = json<Decision>(await post(owner, `/api/v1/decisions/${proposal.id}/accept`,
      { park: [camera.id], stillApplies: [enclosure.id] }, { 'if-match': `"${proposal.version}"` }), 200);
    assert.deepEqual([replacement.status, replacement.supersedes, replacement.decidedBy?.name], ['accepted', first.id, 'work-owner']);
    const history = json<Decision>(await get(partner, `/api/v1/decisions/${first.id}`), 200);
    assert.deepEqual([history.status, history.supersededBy, history.rationale, history.decidedBy?.id], ['superseded', proposal.id, 'Richest gesture set', owner.id]);
    const cameraAfter = json<WorkItem>(await get(partner, `/api/v1/work/${camera.id}`), 200);
    const enclosureAfter = json<WorkItem>(await get(partner, `/api/v1/work/${enclosure.id}`), 200);
    assert.deepEqual([cameraAfter.version, cameraAfter.status], [cameraBefore.version, 'in_progress'], 'the task the old decision affected is left to people');
    assert.deepEqual([enclosureAfter.version, enclosureAfter.links.length], [enclosureBefore.version, enclosureBefore.links.length], 'the task the new decision was said to keep is not linked to it');

    // Two people accept competing replacements of the same rule at once: exactly one wins.
    const a = json<Decision>(await post(owner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'PIR only', supersedes: proposal.id }), 201);
    const b = json<Decision>(await post(partner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Radar sensor', supersedes: proposal.id }), 201);
    const race = await Promise.all([
      post(owner, `/api/v1/decisions/${a.id}/accept`, {}, { 'if-match': '"1"' }),
      post(partner, `/api/v1/decisions/${b.id}/accept`, {}, { 'if-match': '"1"' }),
    ]);
    assert.deepEqual(race.map((response) => response.status).sort(), [200, 409]);
    const list = json<Page<Decision>>(await get(viewer, `/api/v1/projects/${lamp.id}/decisions`), 200);
    assert.equal(list.items.filter((item) => item.status === 'accepted').length, 1, 'one current rule');
    assert.equal(list.items.filter((item) => item.status === 'superseded').length, 2, 'earlier rules stay as history');
    const loser = race[0]!.status === 200 ? b : a;
    const loserCode = (race[0]!.status === 200 ? race[1]! : race[0]!).json as { code: string };
    assert.equal(loserCode.code, 'SUPERSEDED_DECISION_CHANGED');
    const invalid = await post(owner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Replace a proposal', supersedes: loser.id });
    assert.equal((invalid.json as { code: string }).code, 'SUPERSEDES_NOT_CURRENT', 'only an accepted rule can be replaced');
  });

  test('finishing an experiment with a line says what came of it, on the task and in its discussion', async () => {
    const experiment = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Camera in low light', status: 'in_progress', owners: [{ kind: 'human', id: partner.id }] }), 201);
    const line = 'The camera cannot track gestures below 10 lux';
    const finished = json<WorkItem>(await patch(partner, `/api/v1/work/${experiment.id}`, { status: 'done', cameOfIt: line }, { 'if-match': `"${experiment.version}"` }), 200);
    assert.deepEqual([finished.status, finished.cameOfIt, finished.dropped], ['done', line, false]);
    const talk = json<TaskDiscussion>(await get(owner, `/api/v1/work/${experiment.id}/discussion`), 200);
    assert.deepEqual(talk.messages.map((message) => [message.body, message.contribution, message.authorId]), [[line, { kind: 'came_of_it' }, partner.id]]);
    assert.equal((await get(outsider, `/api/v1/work/${experiment.id}/discussion`)).status, 404);
    assert.equal(json<WorkItem>(await get(viewer, `/api/v1/work/${experiment.id}`), 200).cameOfIt, line, 'every reader of the project reads it');
  });

  test('a related link connects a task to a source version, is refused for outsiders and tells the stream', async () => {
    const task = json<WorkItem>(await post(partner, `/api/v1/projects/${lamp.id}/work`, { title: 'Compare two lenses', owners: [{ kind: 'human', id: partner.id }] }), 201);
    const link = { from: { type: 'work', id: task.id }, to: { type: 'material', id: material.materialId, version: 1 } };
    const linked = json<{ role: string; from: { type: string; id: string } }>(await post(owner, `/api/v1/projects/${lamp.id}/links`, link), 201);
    assert.deepEqual([linked.role, linked.from], ['related', { type: 'work', id: task.id }]);
    assert.equal((await post(outsider, `/api/v1/projects/${lamp.id}/links`, link)).status, 404);
    assert.equal((await post(owner, `/api/v1/projects/${lamp.id}/links`, { from: { type: 'result', id: task.id }, to: link.to })).status, 400, 'a result is not an object any more');
    assert.ok((await pool.query(`SELECT 1 FROM events WHERE object_id = $1 AND kind = 'project.link_created.v1'`, [lamp.id])).rowCount);
  });

  test('finishing with a line is fenced by the version its author saw and never reverses a disposition', async () => {
    const messages = async () => (await pool.query('SELECT count(*)::int AS n FROM project_messages WHERE project_id = $1', [lamp.id])).rows[0].n as number;
    const finish = (work: WorkItem, expectedVersion: number | undefined, line = 'Finding') => patch(partner, `/api/v1/work/${work.id}`,
      { status: 'done', cameOfIt: line }, expectedVersion === undefined ? undefined : { 'if-match': `"${expectedVersion}"` });
    const code = (response: ClientResponse) => (response.json as { code: string }).code;

    // Stale: someone changed the work after the author looked at it.
    const stale = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'PIR range test' }), 201);
    json(await patch(owner, `/api/v1/work/${stale.id}`, { status: 'in_progress' }, { 'if-match': '"1"' }), 200);
    const before = await messages();
    const staleFinish = await finish(stale, 1);
    assert.equal(staleFinish.status, 409);
    assert.equal(code(staleFinish), 'VERSION_CONFLICT');
    assert.equal((staleFinish.json as { current: WorkItem }).current.status, 'in_progress');
    assert.equal((await finish(stale, undefined)).status, 428, 'finishing needs the version the author saw');
    assert.equal(await messages(), before, 'a rejected finish writes no line');
    assert.equal(json<WorkItem>(await get(owner, `/api/v1/work/${stale.id}`), 200).status, 'in_progress');

    // Dropped (#868: Done with a "dropped" note): another person's decision to drop the work stays; a later line does not take it back.
    const dropped = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Radar module' }), 201);
    const droppedNow = json<WorkItem>(await patch(owner, `/api/v1/work/${dropped.id}`, { status: 'done', dropped: true }, { 'if-match': '"1"' }), 200);
    json(await finish(droppedNow, droppedNow.version), 200);
    const stillDropped = json<WorkItem>(await get(owner, `/api/v1/work/${dropped.id}`), 200);
    assert.deepEqual([stillDropped.status, stillDropped.dropped], ['done', true]);

    // Work a decision change left alone finishes like any other.
    const housing = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Camera housing' }), 201);
    json(await finish(housing, housing.version, 'Housing not needed'), 200);
    const done = json<WorkItem>(await get(owner, `/api/v1/work/${housing.id}`), 200);
    assert.equal(done.status, 'done');
    assert.equal(await messages(), before + 2, 'the line on the dropped task and the one that finished the housing');
  });

  test('events reach only project readers; assigned work uses the visibility filter and access loss hides everything', async () => {
    const [partnerLive, outsiderLive] = await Promise.all([StreamClient.connect(partner.browser), StreamClient.connect(outsider.browser)]);
    try {
      await Promise.all([partnerLive.ready(), outsiderLive.ready()]);
      const work = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Wire the sensor', owners: [{ kind: 'human', id: partner.id }] }), 201);
      await partnerLive.until(() => partnerLive.events.find((event) => event.kind === 'project.work_created.v1' && event.objectId === lamp.id), 8000, 'work event');
      const rows = await pool.query('SELECT kind, data FROM events WHERE object_id = $1 AND kind = ANY($2)', [lamp.id, KINDS]);
      assert.deepEqual([...new Set(rows.rows.map((row) => row.kind))].sort(), [...KINDS].sort());
      assert.ok(rows.rows.every((row) => !JSON.stringify(row.data).includes('sensor')), 'events carry identifiers, never text');
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(outsiderLive.events.some((event) => event.objectId === lamp.id), false);

      const assigned = json<Page<WorkItem>>(await get(partner, `/api/v1/workspaces/${ws.id}/work/assigned`), 200);
      assert.ok(assigned.items.some((item) => item.id === work.id));
      assert.ok(assigned.items.every((item) => item.owners.some((owner) => owner.id === partner.id) && item.status !== 'done'));
      assert.equal(json<Page<WorkItem>>(await get(outsider, `/api/v1/workspaces/${ws.id}/work/assigned`), 200).total, 0);

      const grants = json<{ id: string; principal: { id: string } }[]>(await get(owner, `/api/v1/projects/${lamp.id}/grants`), 200);
      const partnerGrant = grants.find((item) => item.principal.id === partner.id)!;
      expectStatus(await owner.browser.request('DELETE', `/api/v1/projects/${lamp.id}/grants/${partnerGrant.id}`), 204);
      assert.equal((await get(partner, `/api/v1/work/${work.id}`)).status, 404);
      assert.equal((await get(partner, `/api/v1/projects/${lamp.id}/decisions`)).status, 404);
      const after = json<Page<WorkItem>>(await get(partner, `/api/v1/workspaces/${ws.id}/work/assigned`), 200);
      assert.equal(after.total, 0, 'the list filter hides work in projects the owner can no longer read');
      assert.equal((await patch(partner, `/api/v1/work/${work.id}`, { status: 'done' }, { 'if-match': '"1"' })).status, 404);
    } finally { await Promise.all([partnerLive.close(), outsiderLive.close()]); }
  });

  test('a task owned by, or waiting for, someone removed from the company says so where the name is shown, until Restore (personas-33)', async () => {
    const bench = await createProject(owner, ws.id, 'Removed people', 'restricted');
    const tomek = await person('work-tomek');
    await addMember(owner, ws.id, tomek, 'member');
    await grant(owner, bench.id, tomek, 'contributor');
    const given = json<WorkItem>(await post(owner, `/api/v1/projects/${bench.id}/work`, { title: 'Sand the lamp base', owners: [{ kind: 'human', id: tomek.id }] }), 201);
    const waiting = json<WorkItem>(await post(owner, `/api/v1/projects/${bench.id}/work`, { title: 'Paint the lamp base' }), 201);
    json(await patch(owner, `/api/v1/work/${waiting.id}`, { status: 'blocked', waitingFor: { kind: 'human', id: tomek.id } }, { 'if-match': `"${waiting.version}"` }), 200);
    const names = async () => {
      const one = json<WorkItem>(await get(owner, `/api/v1/work/${given.id}`), 200);
      const other = json<WorkItem>(await get(owner, `/api/v1/work/${waiting.id}`), 200);
      const listed = json<{ items: WorkItem[] }>(await get(owner, `/api/v1/projects/${bench.id}/work`), 200).items;
      // What the web board, List and panel read (personas-36 P3 2): the native rows and the task's detail, and the panel's history.
      const board = json<ProjectWorkView>(await get(owner, `/api/v1/projects/${bench.id}/work-view?kinds=work&limit=100`), 200).items;
      const row = (id: string) => board.find((item) => item.id === id);
      const panel = json<WorkDetailProjection>(await get(owner, `/api/v1/projects/${bench.id}/work-objects/work/${given.id}`), 200);
      const panelOwner = panel.object.kind === 'work' ? panel.object.owners[0]?.name : undefined;
      const history = json<TaskActivityPage>(await get(owner, `/api/v1/work/${waiting.id}/activity`), 200).items;
      const waitedFor = history.find((entry) => entry.kind === 'status')?.status?.waitingFor?.name;
      const rowOf = (id: string) => { const found = row(id); return found?.kind === 'work' ? found : undefined; };
      return [one.owners[0]?.name, other.waitingFor?.name, listed.find((item) => item.id === given.id)?.owners[0]?.name, listed.find((item) => item.id === waiting.id)?.waitingFor?.name,
        rowOf(given.id)?.owners[0]?.name, rowOf(waiting.id)?.waitingFor?.name, panelOwner, waitedFor];
    };
    assert.deepEqual(await names(), Array(8).fill('work-tomek'));
    // Tomek moves a task himself, so the history names him as who did it.
    const done = json<WorkItem>(await post(tomek, `/api/v1/projects/${bench.id}/work`, { title: 'Oil the lamp base' }), 201);
    json(await patch(tomek, `/api/v1/work/${done.id}`, { status: 'done' }, { 'if-match': `"${done.version}"` }), 200);
    const doneBy = async () => json<TaskActivityPage>(await get(owner, `/api/v1/work/${done.id}/activity`), 200).items[0]?.actor.name;
    assert.equal(await doneBy(), 'work-tomek');
    await removeMember(owner, ws.id, tomek);
    assert.deepEqual(await names(), Array(8).fill('work-tomek (removed)'), 'the panel, the board and the cards say who is gone');
    assert.equal(await doneBy(), 'work-tomek (removed)', 'the history says who is gone: "work-tomek (removed) marked it done"');
    const still = json<WorkItem>(await get(owner, `/api/v1/work/${given.id}`), 200);
    assert.equal(still.owners[0]?.id, tomek.id, 'the task stays theirs until someone gives it to another person');
    expectStatus(await post(owner, `/api/v1/workspaces/${ws.id}/removed-people/${tomek.id}/restore`, {}), 201);
    assert.deepEqual(await names(), Array(8).fill('work-tomek'), 'Restore brings the plain name back');
    assert.equal(await doneBy(), 'work-tomek');
  });
});
