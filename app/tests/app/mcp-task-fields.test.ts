import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { projectLabelsPath, projectWorkDetailPath, projectWorkViewPath, taskActivityPath, type SpaceLabels, type TaskActivityPage, type WorkItem } from '@flux/contracts';
import { pool } from './support/db.js';
import { expect, toolValue } from './support/mcp.js';
import { actionScene, approveWaiting, toolFailure, waits } from './support/mcp-actions.js';

// Agents read, add and tick the items of a task's checklist, set its priority and its labels, and make labels (C-89, #1692, #1693, #1694,
// F-036): the tick names the agent as the one who ticked it, with its owner as everyone reads an agent, and writes no message in the
// task's discussion; a label is given by its name; the checklist changes by item, never through flux_update_task.

type Scene = Awaited<ReturnType<typeof actionScene>>;
const envelope = (f: Scene) => ({ projectId: f.projectId, runtimeSessionId: f.runtimeSessionId, clientCommandId: randomUUID(), peerRequestClass: 'execute', sources: [] });
const get = async (f: Scene, id: string) => expect(await f.owner.request('GET', `/api/v1/work/${id}`), 200) as unknown as WorkItem;
const make = async (f: Scene, body: Record<string, unknown>) => expect(await f.owner.request('POST', `/api/v1/projects/${f.projectId}/work`, { body }), 201) as unknown as WorkItem;

test('an agent reads a task\'s checklist, priority and labels, adds an item and ticks it as itself; the tick writes no message', async () => {
  const f = await actionScene(pool);
  const task = await make(f, { title: 'Calibrate the probes', checklist: ['Rinse the probes', 'Read at 4 pH'], priority: 'high' });
  const read = toolValue(await f.tool('flux_get_work', { projectId: f.projectId, id: task.id }));
  assert.deepEqual((read.checklist as { text: string; done: boolean; doneBy: unknown }[]).map((item) => [item.text, item.done, item.doneBy]), [['Rinse the probes', false, null], ['Read at 4 pH', false, null]]);
  assert.equal(read.priority, 'high');
  assert.deepEqual(read.labels, []);
  const [rinse] = task.checklist;

  const ticked = toolValue(await f.tool('flux_tick_checklist_item', { ...envelope(f), workId: task.id, itemId: rinse!.id }));
  assert.deepEqual([ticked.workId, ticked.itemId, ticked.done], [task.id, rinse!.id, true]);
  const afterTick = await get(f, task.id);
  assert.deepEqual([afterTick.checklist[0]!.done, afterTick.checklist[0]!.doneBy?.kind, afterTick.checklist[0]!.doneBy?.id, afterTick.checklist[0]!.doneBy?.name], [true, 'agent', f.agentId, 'Planning agent'],
    'the agent is named as the one who ticked it');
  assert.equal(afterTick.version, task.version + 1);
  // As everyone who may read the task reads an agent: with its owner, from the task's detail.
  const detail = expect(await f.owner.request('GET', projectWorkDetailPath(f.projectId, 'work', task.id)), 200) as unknown as { object: WorkItem };
  assert.equal(detail.object.checklist[0]!.doneBy?.projectOwner?.id !== undefined, true, 'the agent carries its owner');

  const added = toolValue(await f.tool('flux_add_checklist_item', { ...envelope(f), workId: task.id, text: '  Store the probes dry ' }));
  assert.equal(typeof added.itemId, 'string');
  const afterAdd = await get(f, task.id);
  assert.deepEqual(afterAdd.checklist.map((item) => [item.text, item.done]), [['Rinse the probes', true], ['Read at 4 pH', false], ['Store the probes dry', false]]);
  assert.equal(afterAdd.checklist[2]!.id, added.itemId);
  const unticked = toolValue(await f.tool('flux_tick_checklist_item', { ...envelope(f), workId: task.id, itemId: rinse!.id, done: false }));
  assert.equal(unticked.done, false);
  assert.deepEqual([(await get(f, task.id)).checklist[0]!.done, (await get(f, task.id)).checklist[0]!.doneBy], [false, null]);

  // The history names the agent for each; nothing is written in the discussion.
  const history = (expect(await f.owner.request('GET', taskActivityPath(task.id)), 200) as unknown as TaskActivityPage).items.filter((entry) => entry.kind === 'checklist').reverse();
  assert.deepEqual(history.map((entry) => [entry.actor.kind, entry.actor.id, entry.checklist?.change]), [['agent', f.agentId, 'ticked'], ['agent', f.agentId, 'added'], ['agent', f.agentId, 'unticked']]);
  const discussion = expect(await f.owner.request('GET', `/api/v1/work/${task.id}/discussion`), 200) as unknown as { messages: unknown[] };
  assert.equal(discussion.messages.length, 0, 'ticking writes no line in the discussion');
});

test('an agent\'s refusals say what to do: a full list, an unknown item, words that are too long, an item of another task', async () => {
  const f = await actionScene(pool);
  const full = await make(f, { title: 'A full list', checklist: Array.from({ length: 20 }, (_, index) => `Step ${index + 1}`) });
  assert.equal(toolFailure(await f.tool('flux_add_checklist_item', { ...envelope(f), workId: full.id, text: 'One too many' })).code, 'CHECKLIST_FULL');
  const other = await make(f, { title: 'Another task', checklist: ['Not yours'] });
  assert.equal(toolFailure(await f.tool('flux_tick_checklist_item', { ...envelope(f), workId: full.id, itemId: other.checklist[0]!.id })).code, 'CHECKLIST_ITEM_NOT_FOUND');
  for (const bad of [{ text: '' }, { text: 'x'.repeat(1001) }]) {
    const refused = await f.tool('flux_add_checklist_item', { ...envelope(f), workId: other.id, ...bad });
    assert.equal((refused?.result as { isError?: boolean } | undefined)?.isError ?? !!refused?.error, true, JSON.stringify(bad).slice(0, 30));
  }
  assert.equal((await get(f, full.id)).version, full.version, 'a refusal changes nothing');
  assert.equal((await get(f, other.id)).checklist.length, 1);
});

test('an agent makes a task with a checklist, a priority and labels by name; flux_update_task changes priority and labels and never the checklist', async () => {
  const f = await actionScene(pool);
  const made = toolValue(await f.tool('flux_create_label', { ...envelope(f), name: 'Field work', colour: 'sage' }));
  assert.deepEqual([made.name, made.colour], ['Field work', 'sage']);
  assert.equal(toolFailure(await f.tool('flux_create_label', { ...envelope(f), name: 'FIELD WORK', colour: 'teal' })).code, 'LABEL_NAME_TAKEN', 'names are unique whatever their case');
  const listed = toolValue(await f.tool('flux_list_labels', { projectId: f.projectId }));
  assert.deepEqual((listed.labels as { name: string; colour: string; tasks: number }[]).map((label) => [label.name, label.colour, label.tasks]), [['Field work', 'sage', 0]]);

  const created = toolValue(await f.tool('flux_create_task', { ...envelope(f), task: { title: 'Measure the beds', checklist: ['Lay the tape', 'Write the numbers down', 'Photograph the beds'],
    priority: 'urgent', labels: ['field work'] } }));
  const task = await get(f, String(created.workId));
  assert.deepEqual(task.checklist.map((item) => [item.text, item.done]), [['Lay the tape', false], ['Write the numbers down', false], ['Photograph the beds', false]]);
  assert.deepEqual([task.priority, task.labels.map((label) => [label.id, label.name, label.colour])], ['urgent', [[made.labelId, 'Field work', 'sage']]]);
  assert.equal(task.createdBy.kind, 'agent');

  const move = (version: number, changes: Record<string, unknown>) => ({ ...envelope(f), workId: task.id, expectedVersion: version, changes });
  const low = toolValue(await f.tool('flux_update_task', move(task.version, { priority: 'low', labels: [] })));
  assert.equal(low.version, task.version + 1);
  const afterLow = await get(f, task.id);
  assert.deepEqual([afterLow.priority, afterLow.labels], ['low', []]);
  assert.equal(afterLow.checklist.length, 3, 'the checklist is as it was');
  const named = toolValue(await f.tool('flux_update_task', move(afterLow.version, { labels: ['Field work'] })));
  assert.deepEqual((await get(f, task.id)).labels.map((label) => label.name), ['Field work']);
  assert.ok(Number(named.version) > afterLow.version);

  // A name no label has is refused in words that say what to do; the checklist is no field of flux_update_task.
  const unknown = toolFailure(await f.tool('flux_update_task', move(Number(named.version), { labels: ['No such label'] })));
  assert.match(unknown.error, /flux_list_labels|flux_create_label/);
  for (const field of [{ checklist: ['x'] }, { criteria: ['x'] }]) {
    const refused = await f.tool('flux_update_task', move(Number(named.version), field));
    assert.equal((refused?.result as { isError?: boolean } | undefined)?.isError ?? !!refused?.error, true, `${Object.keys(field)[0]} is not a field of the update`);
  }
  assert.equal((await get(f, task.id)).version, Number(named.version), 'the refusals changed nothing');
  // The labels and the priority filter the space's tasks, as a person's filter does.
  const rows = expect(await f.owner.request('GET', `${projectWorkViewPath(f.projectId)}?purpose=tasks&kinds=work&labelIds=${made.labelId}&priority=low`), 200) as unknown as { items: { id: string }[] };
  assert.deepEqual(rows.items.map((item) => item.id), [task.id]);
});

test('under Ask me first an agent\'s tick, new item and new label wait for its owner\'s OK; Approve makes each as the agent', async () => {
  const f = await actionScene(pool);
  await pool.query(`UPDATE agent_connections SET may_do = 'ask' WHERE id = $1`, [f.connectionId]);
  const task = await make(f, { title: 'Wait for the owner', checklist: ['Rinse the probes'] });
  const item = task.checklist[0]!;
  const labels = async () => (expect(await f.owner.request('GET', projectLabelsPath(f.projectId)), 200) as unknown as SpaceLabels).labels;

  assert.ok(waits(await f.tool('flux_tick_checklist_item', { ...envelope(f), workId: task.id, itemId: item.id })), 'the tick waits');
  assert.equal((await get(f, task.id)).checklist[0]!.done, false, 'nothing is ticked while it waits');
  await approveWaiting(pool, f.owner, f.connectionId, 'work.checklist.tick');
  const ticked = (await get(f, task.id)).checklist[0]!;
  assert.deepEqual([ticked.done, ticked.doneBy?.kind], [true, 'agent'], 'Approve ticks it as the agent');

  assert.ok(waits(await f.tool('flux_add_checklist_item', { ...envelope(f), workId: task.id, text: 'Store the probes dry' })), 'the new item waits');
  assert.equal((await get(f, task.id)).checklist.length, 1);
  await approveWaiting(pool, f.owner, f.connectionId, 'work.checklist.add');
  assert.deepEqual((await get(f, task.id)).checklist.map((entry) => [entry.text, entry.done]), [['Rinse the probes', true], ['Store the probes dry', false]]);

  assert.ok(waits(await f.tool('flux_create_label', { ...envelope(f), name: 'Hardware', colour: 'teal' })), 'the new label waits');
  assert.equal((await labels()).length, 0, 'no label while it waits');
  await approveWaiting(pool, f.owner, f.connectionId, 'label.create');
  assert.deepEqual((await labels()).map((label) => [label.name, label.colour]), [['Hardware', 'teal']]);
});
