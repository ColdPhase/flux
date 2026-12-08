import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { WORK_LIMITS, projectWorkDetailPath, taskActivityPath, taskCreationUndoPath, type Project, type TaskActivityPage, type Workspace, type WorkItem } from '@flux/contracts';
import { pool } from './support/db.js';
import { actionScene } from './support/mcp-actions.js';
import { toolValue } from './support/mcp.js';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';

// A task's description is Markdown of up to 20,000 characters, and people add subtasks (C-81, #1670, #1671; migration 0113).
// A subtask is a task whose `part_of` link names its parent: one level, never a cycle, always the same space.

type Detail = WorkItem & { parent?: { id: string; number: number; title: string; status: string }; subtasks?: { id: string; title: string }[] };

describe('a description is Markdown up to 20,000 characters, and a task may be part of another', () => {
  let ada: Person; let kai: Person; let ws: Workspace; let place: Project; let elsewhere: Project;
  const create = async (body: Record<string, unknown>, where = place) => expectStatus(await ada.browser.request('POST', `/api/v1/projects/${where.id}/work`, { body }), 201) as WorkItem;
  const send = (task: Pick<WorkItem, 'id' | 'version'>, body: Record<string, unknown>, who = ada) =>
    who.browser.request('PATCH', `/api/v1/work/${task.id}`, { body: { clientCommandId: randomUUID(), ...body }, headers: { 'If-Match': `"${task.version}"` } });
  const patch = async (task: Pick<WorkItem, 'id' | 'version'>, body: Record<string, unknown>) => expectStatus(await send(task, body), 200) as WorkItem;
  const detail = async (task: Pick<WorkItem, 'id'>, where = place) =>
    (expectStatus(await ada.browser.request('GET', projectWorkDetailPath(where.id, 'work', task.id)), 200) as { object: Detail }).object;
  const code = (response: { status: number; text: string }) => (JSON.parse(response.text) as { code?: string }).code;
  const links = async (task: Pick<WorkItem, 'id'>) => Number((await pool.query(
    `SELECT count(*)::int AS n FROM project_object_links WHERE from_type = 'work' AND from_id = $1 AND role = 'part_of'`, [task.id])).rows[0].n);

  before(async () => {
    [ada, kai] = await Promise.all(['sd-ada', 'sd-kai'].map(person));
    ws = await workspace(ada, 'Subtask space');
    await addMember(ada, ws.id, kai, 'member');
    place = await createProject(ada, ws.id, 'Subtask project', 'restricted');
    elsewhere = await createProject(ada, ws.id, 'Another project', 'restricted');
    await grant(ada, place.id, kai, 'contributor');
  });

  describe('the description', () => {
    test('takes 20,000 characters of Markdown as typed, from a person and from an agent, and refuses one more', async () => {
      const text = `# Plan\n\nFirst line\nSecond line, kept apart\n\n- [ ] one\n- [x] two\n\n<script>alert(1)</script>\n`;
      const task = await create({ title: 'Write it down', outcome: text });
      assert.equal(task.outcome, text.trim(), 'created with its line breaks and its raw HTML as typed');
      const long = 'x'.repeat(WORK_LIMITS.outcome);
      assert.equal(WORK_LIMITS.outcome, 20_000);
      const filled = await patch(task, { outcome: long });
      assert.equal(filled.outcome.length, 20_000);
      assert.equal((await detail(task)).outcome.length, 20_000, 'the panel reads all of it');
      assert.equal((await pool.query('SELECT length(outcome)::int AS n FROM project_work_items WHERE id = $1', [task.id])).rows[0].n, 20_000, 'and so does the database');
      assert.equal((await send(filled, { outcome: `${long}y` })).status, 400);
      await assert.rejects(pool.query('UPDATE project_work_items SET outcome = $2 WHERE id = $1', [task.id, `${long}y`]), /project_work_items_outcome_check/, 'the database holds the same line');
      assert.equal((await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title: 'Too long', outcome: `${long}y` } })).status, 400);
      assert.equal((await detail(task)).outcome.length, 20_000, 'a refusal changes nothing');

      const f = await actionScene(pool);
      const made = toolValue(await f.tool('flux_create_task', { projectId: f.projectId, runtimeSessionId: f.runtimeSessionId, clientCommandId: randomUUID(), peerRequestClass: 'execute', sources: [],
        task: { title: 'By an agent', outcome: long } })) as { workId: string };
      const stored = expectStatus(await f.owner.request('GET', `/api/v1/work/${made.workId}`), 200) as WorkItem;
      assert.equal(stored.outcome.length, 20_000, 'an agent writes the same Markdown, up to the same limit');
      const refused = (await f.tool('flux_create_task', { projectId: f.projectId, runtimeSessionId: f.runtimeSessionId, clientCommandId: randomUUID(), peerRequestClass: 'execute', sources: [],
        task: { title: 'Too long for an agent', outcome: `${long}y` } }))?.result as { isError?: boolean; content?: { text?: string }[] } | undefined;
      assert.equal(refused?.isError, true, 'one character more is refused');
      assert.match(refused?.content?.[0]?.text ?? '', /outcome|20000|too big|characters/i, 'and the answer says why');
    });

    test('is a line of history that says it changed and names who, never what it said', async () => {
      const task = await create({ title: 'History of words' });
      const written = await patch(task, { outcome: 'The first words' });
      await patch(written, { outcome: 'The first words, and more' });
      const page = expectStatus(await ada.browser.request('GET', taskActivityPath(task.id)), 200) as TaskActivityPage;
      assert.deepEqual(page.items.map((entry) => entry.kind), ['description', 'description']);
      assert.equal(page.items[0]!.actor.id, ada.id);
      assert.doesNotMatch(JSON.stringify(page), /first words/, 'the history carries no text of the description');
    });
  });

  describe('subtasks', () => {
    test('are made with a parent, listed under it by number, and the parent is read from the child', async () => {
      const parent = await create({ title: 'Build the weather station' });
      const first = await create({ title: 'Mount the mast', parentId: parent.id });
      const second = await create({ title: 'Wire the sensors', parentId: parent.id, status: 'done' });
      assert.equal(await links(first), 1);
      const seen = await detail(parent);
      assert.deepEqual((seen.subtasks ?? []).map((child) => child.title), ['Mount the mast', 'Wire the sensors'], 'by number');
      assert.equal(seen.parent, undefined, 'a task with no parent has no Part of');
      const child = await detail(first);
      assert.deepEqual([child.parent?.id, child.parent?.number, child.parent?.title], [parent.id, parent.number, 'Build the weather station']);
      assert.deepEqual(child.subtasks ?? [], []);
      assert.equal((await detail(second)).parent?.status, 'open');
      assert.equal((await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title: 'Nobody', parentId: randomUUID() } })).status, 422);
    });

    test('are set, moved and cleared on the subtask with Part of; changing nothing changes no version', async () => {
      const one = await create({ title: 'First parent' });
      const two = await create({ title: 'Second parent' });
      const child = await create({ title: 'A step' });
      const attached = await patch(child, { parentId: one.id });
      assert.equal((await detail(attached)).parent?.id, one.id);
      assert.equal(attached.version, child.version + 1, 'a change of Part of is an ordinary versioned change');
      const moved = await patch(attached, { parentId: two.id });
      assert.equal(await links(moved), 1, 'one parent at a time');
      assert.deepEqual([(await detail(moved)).parent?.id, (await detail(one)).subtasks ?? [], ((await detail(two)).subtasks ?? []).map((item) => item.id)], [two.id, [], [child.id]]);
      const again = await send(moved, { parentId: two.id });
      assert.equal(again.status, 200, 'the same parent again is accepted');
      const cleared = await patch(again.json as WorkItem, { parentId: null });
      assert.equal(await links(cleared), 0);
      assert.equal((await detail(cleared)).parent, undefined, 'it is a task of its own again');
      assert.deepEqual((await detail(two)).subtasks ?? [], []);
    });

    test('are never part of themselves, of their own subtask or of a task of another space, and go one level deep', async () => {
      const top = await create({ title: 'Top task' });
      const middle = await create({ title: 'Middle task', parentId: top.id });
      const solo = await create({ title: 'Solo task' });
      const foreign = await create({ title: 'Task of another project' }, elsewhere);
      const before = await links(middle);

      const self = await send(top, { parentId: top.id });
      assert.deepEqual([self.status, code(self)], [422, 'TASK_PART_OF_ITSELF']);
      const cycle = await send(top, { parentId: middle.id });
      assert.deepEqual([cycle.status, code(cycle)], [422, 'TASK_PART_OF_CYCLE'], 'a task is not part of its own subtask');
      const depth = await send(solo, { parentId: middle.id });
      assert.deepEqual([depth.status, code(depth)], [422, 'TASK_SUBTASK_DEPTH'], 'a subtask has no subtasks of its own');
      const asParent = await send(top, { parentId: solo.id });
      assert.deepEqual([asParent.status, code(asParent)], [422, 'TASK_SUBTASK_DEPTH'], 'a task with subtasks cannot become one');
      const guessed = await send(solo, { parentId: foreign.id });
      assert.deepEqual([guessed.status, code(guessed)], [422, 'LINK_TARGET_NOT_FOUND'], 'the parent is a task of this space');
      assert.equal((await send(solo, { parentId: 'not-a-uuid' })).status, 400);
      for (const body of [{ title: 'Deep', parentId: middle.id }, { title: 'Foreign parent', parentId: foreign.id }]) {
        const made = await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body });
        assert.equal(made.status, 422, made.text);
      }
      assert.equal(await links(middle), before, 'a refusal changes nothing');
      assert.equal((await detail(solo)).parent, undefined);
      assert.equal(await links(solo), 0);
    });

    test('need the right to change the task, and an Undo of a subtask\'s creation takes it out of its parent\'s list', async () => {
      const parent = await create({ title: 'Parent with an Undo' });
      const kept = await create({ title: 'Keeps its place', parentId: parent.id });
      const child = await create({ title: 'Made by mistake', parentId: parent.id });
      assert.equal((await send(kept, { parentId: null }, kai)).status, 200, 'a contributor may change Part of as any other field');
      assert.deepEqual(((await detail(parent)).subtasks ?? []).map((item) => item.title), ['Made by mistake']);
      const outsider = await person('sd-outsider');
      await addMember(ada, ws.id, outsider, 'member');
      assert.ok([403, 404].includes((await send(child, { parentId: null }, outsider)).status), 'someone with no access to the space may not');
      const undone = await ada.browser.request('POST', taskCreationUndoPath(child.id), { body: { clientCommandId: randomUUID(), expectedVersion: child.version } });
      assert.equal(undone.status, 200, undone.text);
      assert.deepEqual((await detail(parent)).subtasks ?? [], [], 'the undone subtask is no longer listed');
    });
  });
});
