import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { CHECKLIST_LIMITS, projectWorkViewPath, SEARCH_PATH, taskActivityPath, taskChecklistItemPath, taskChecklistPath, taskCreationUndoPath, taskDiscussionPath, type Project, type SearchResponse,
  type TaskActivityPage, type TaskDiscussion, type Workspace, type WorkItem, type WorkRowProjection } from '@flux/contracts';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';

interface ApiFailure { code: string; error: string; [key: string]: unknown }

// A task has a checklist you tick (C-89, #1692, migration 0122): at most 20 items of 1-1,000 characters, each with who ticked it and
// when. Items are added, reworded, ticked, unticked and deleted one at a time, never with the task's version, so two ticks at once both
// land. Ticking writes no line in the task's discussion; the history records it. The card and the List row carry the counts, not the items.

const items = (task: WorkItem) => task.checklist.map((item) => [item.text, item.done]);

describe('a task has a checklist you tick', () => {
  let ada: Person; let kai: Person; let vera: Person; let olga: Person; let ws: Workspace; let place: Project;
  const create = async (body: Record<string, unknown>, who = ada) => expectStatus(await who.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body }), 201) as WorkItem;
  const read = async (task: Pick<WorkItem, 'id'>, who = ada) => expectStatus(await who.browser.request('GET', `/api/v1/work/${task.id}`), 200) as WorkItem;
  const add = async (task: Pick<WorkItem, 'id'>, body: Record<string, unknown>, who = ada, status = 201) =>
    expectStatus(await who.browser.request('POST', taskChecklistPath(task.id), { body }), status) as WorkItem;
  const change = async (task: Pick<WorkItem, 'id'>, itemId: string, body: Record<string, unknown>, who = ada, status = 200) =>
    expectStatus(await who.browser.request('PATCH', taskChecklistItemPath(task.id, itemId), { body }), status) as WorkItem;
  const activity = async (task: Pick<WorkItem, 'id'>, who = ada) => expectStatus(await who.browser.request('GET', taskActivityPath(task.id)), 200) as TaskActivityPage;
  // The history reads newest first; the tests list the changes in the order they were made.
  const oldestFirst = (page: TaskActivityPage) => [...page.items].reverse();
  const failure = (value: unknown, code: string) => assert.equal((value as ApiFailure).code, code, JSON.stringify(value));

  before(async () => {
    [ada, kai, vera, olga] = await Promise.all(['cl-ada', 'cl-kai', 'cl-vera', 'cl-olga'].map(person));
    ws = await workspace(ada, 'Checklist space');
    for (const someone of [kai, vera, olga]) await addMember(ada, ws.id, someone, 'member');
    place = await createProject(ada, ws.id, 'Checklist project', 'restricted');
    await grant(ada, place.id, kai, 'contributor');
    await grant(ada, place.id, vera, 'contributor');
  });

  test('a task is made with items, unticked and in order; one made without has none', async () => {
    const plain = await create({ title: 'No steps yet' });
    assert.deepEqual(plain.checklist, []);
    const task = await create({ title: 'Plant the beds', checklist: ['  Measure the beds ', 'Buy the seed', 'Buy the seed'] });
    assert.deepEqual(items(task), [['Measure the beds', false], ['Buy the seed', false], ['Buy the seed', false]], 'the words are trimmed, in order, and need not be distinct');
    assert.ok(task.checklist.every((item) => item.doneBy === null && item.doneAt === null));
    assert.equal(new Set(task.checklist.map((item) => item.id)).size, 3, 'each item has its own id');
    assert.deepEqual(items(await read(task)), items(task));
    const listed = expectStatus(await ada.browser.request('GET', `/api/v1/projects/${place.id}/work?limit=100`), 200) as { items: WorkItem[] };
    assert.deepEqual(items(listed.items.find((item) => item.id === task.id)!), items(task));
  });

  test('an item is added at the end, ticked and unticked as the person who did it, reworded and deleted; each moves the task\'s version', async () => {
    const task = await create({ title: 'Wire the lamp', checklist: ['Cut the cable'] });
    const added = await add(task, { text: 'Crimp the plug' });
    assert.deepEqual(items(added), [['Cut the cable', false], ['Crimp the plug', false]]);
    assert.equal(added.version, task.version + 1, 'an item is an ordinary versioned change of the task');
    const [cut, crimp] = added.checklist as [WorkItem['checklist'][number], WorkItem['checklist'][number]];

    const ticked = await change(added, cut.id, { done: true }, kai);
    assert.deepEqual(ticked.checklist.map((item) => [item.text, item.done, item.doneBy?.id ?? null, item.doneBy?.name ?? null]),
      [['Cut the cable', true, kai.id, 'cl-kai'], ['Crimp the plug', false, null, null]], 'the ticker is named');
    assert.match(ticked.checklist[0]!.doneAt ?? '', /^\d{4}-\d\d-\d\dT/);
    assert.equal(ticked.version, added.version + 1);
    // Ticking a ticked item changes nothing, and keeps its first ticker.
    const again = await change(ticked, cut.id, { done: true }, vera);
    assert.deepEqual([again.version, again.checklist[0]!.doneBy?.id, again.checklist[0]!.doneAt], [ticked.version, kai.id, ticked.checklist[0]!.doneAt]);
    const unticked = await change(ticked, cut.id, { done: false }, vera);
    assert.deepEqual([unticked.checklist[0]!.done, unticked.checklist[0]!.doneBy, unticked.checklist[0]!.doneAt], [false, null, null]);
    assert.equal(unticked.version, ticked.version + 1);

    const reworded = await change(unticked, crimp.id, { text: '  Crimp the new plug  ' });
    assert.deepEqual(items(reworded), [['Cut the cable', false], ['Crimp the new plug', false]]);
    const both = await change(reworded, crimp.id, { text: 'Crimp and test the plug', done: true }, kai);
    assert.deepEqual(both.checklist[1]!.text, 'Crimp and test the plug');
    assert.equal(both.checklist[1]!.done, true);
    const removed = expectStatus(await ada.browser.request('DELETE', taskChecklistItemPath(task.id, cut.id)), 200) as WorkItem;
    assert.deepEqual(items(removed), [['Crimp and test the plug', true]]);
    assert.deepEqual(items(await read(task)), items(removed));
  });

  test('at most 20 items of 1 to 1,000 characters; more or longer is refused and changes nothing', async () => {
    const full = await create({ title: 'A full list', checklist: Array.from({ length: CHECKLIST_LIMITS.items }, (_, index) => `Step ${index + 1}`) });
    assert.equal(full.checklist.length, 20);
    failure(await add(full, { text: 'One too many' }, ada, 422), 'CHECKLIST_FULL');
    assert.equal((await read(full)).version, full.version);
    const room = await create({ title: 'Room for one', checklist: ['Only item'] });
    assert.equal((await add(room, { text: 'x'.repeat(CHECKLIST_LIMITS.text) })).checklist.length, 2);
    const before = (await read(room)).version;
    for (const bad of [{ text: '' }, { text: '   ' }, { text: 'x'.repeat(CHECKLIST_LIMITS.text + 1) }, {}, { text: 'ok', id: 'not-a-uuid' }]) {
      const refused = await ada.browser.request('POST', taskChecklistPath(room.id), { body: bad });
      assert.equal(refused.status, 400, `${JSON.stringify(bad).slice(0, 50)}: ${refused.text}`);
    }
    const [only] = room.checklist;
    for (const bad of [{}, { text: '' }, { text: 'x'.repeat(CHECKLIST_LIMITS.text + 1) }, { done: 'yes' }]) {
      const refused = await ada.browser.request('PATCH', taskChecklistItemPath(room.id, only!.id), { body: bad });
      assert.equal(refused.status, 400, `${JSON.stringify(bad).slice(0, 50)}: ${refused.text}`);
    }
    assert.equal((await read(room)).version, before, 'a refusal changes nothing');
    for (const bad of [[...Array.from({ length: 21 }, (_, index) => `s${index}`)], ['x'.repeat(1001)], [''], ['   ']]) {
      const refused = await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title: 'Bad checklist', checklist: bad } });
      assert.equal(refused.status, 400, `${JSON.stringify(bad).slice(0, 50)}: ${refused.text}`);
    }
    // A change of the task does not take a checklist: its items change one at a time.
    const patched = await ada.browser.request('PATCH', `/api/v1/work/${room.id}`, { body: { title: 'Room for one, renamed', checklist: [] }, headers: { 'if-match': `"${before}"` } });
    assert.equal(patched.status, 200);
    assert.equal((await read(room)).checklist.length, 2, 'a change that names a checklist leaves it as it is');
  });

  test('an item that is not the task\'s is not found; a retry of the same add adds once; the same id for other words is a conflict', async () => {
    const task = await create({ title: 'Retry me' });
    const other = await create({ title: 'Someone else\'s list', checklist: ['Theirs'] });
    failure(await change(task, other.checklist[0]!.id, { done: true }, ada, 404), 'CHECKLIST_ITEM_NOT_FOUND');
    failure(await change(task, randomUUID(), { done: true }, ada, 404), 'CHECKLIST_ITEM_NOT_FOUND');
    expectStatus(await ada.browser.request('DELETE', taskChecklistItemPath(task.id, randomUUID())), 404);
    const id = randomUUID();
    const first = await add(task, { text: 'Once only', id });
    const retried = await add(task, { text: 'Once only', id });
    assert.deepEqual([retried.checklist.length, retried.version], [1, first.version], 'the retry adds nothing and moves nothing');
    failure(await add(task, { text: 'Other words, same id', id }, ada, 409), 'CHECKLIST_ITEM_ID_TAKEN');
    assert.equal((await read(task)).checklist.length, 1);
    assert.equal(first.checklist[0]!.id, id, 'the caller\'s id is the item\'s');
  });

  test('an item added with a place goes there (what the panel\'s Undo of a delete uses); a place at or past the end is the end; a negative, fractional or too large one is refused', async () => {
    const task = await create({ title: 'Put it back', checklist: ['One', 'Two', 'Three'] });
    const gone = task.checklist[1]!;
    await expectStatus(await ada.browser.request('DELETE', taskChecklistItemPath(task.id, gone.id)), 200);
    const back = await add(task, { text: gone.text, id: gone.id, at: 1 });
    assert.deepEqual([back.checklist.map((item) => item.text), back.checklist[1]!.id], [['One', 'Two', 'Three'], gone.id], 'in its place, with its id');
    assert.deepEqual((await add(task, { text: 'Last', at: CHECKLIST_LIMITS.items })).checklist.map((item) => item.text), ['One', 'Two', 'Three', 'Last']);
    assert.deepEqual((await add(task, { text: 'First', at: 0 })).checklist.map((item) => item.text)[0], 'First');
    await add(task, { text: 'Below zero', at: -1 }, ada, 400);
    await add(task, { text: 'Far past the end', at: 99 }, ada, 400);
    await add(task, { text: 'Half', at: 1.5 }, ada, 400);
  });

  test('two ticks at once both land: items carry no version, each is made on the list as it is', async () => {
    const task = await create({ title: 'Ticked together', checklist: Array.from({ length: 6 }, (_, index) => `Part ${index + 1}`) });
    const ids = task.checklist.map((item) => item.id);
    // Three people tick two items each at the same moment, with no version among them.
    const results = await Promise.all([[ada, 0], [kai, 1], [vera, 2], [ada, 3], [kai, 4], [vera, 5]].map(([who, at]) => change(task, ids[at as number]!, { done: true }, who as Person)));
    assert.equal(results.length, 6);
    const now = await read(task);
    assert.deepEqual(now.checklist.map((item) => item.done), [true, true, true, true, true, true], 'every tick landed');
    assert.deepEqual(now.checklist.map((item) => item.doneBy?.id), [ada.id, kai.id, vera.id, ada.id, kai.id, vera.id], 'each as the one who ticked it');
    assert.equal(now.version, task.version + 6, 'six changes, six versions');
    // An add and a tick at the same moment: both land, in either order.
    const added = await Promise.all([add(task, { text: 'Added meanwhile' }, kai), change(task, ids[0]!, { done: false }, vera)]);
    assert.equal(added.length, 2);
    const later = await read(task);
    assert.deepEqual([later.checklist.length, later.checklist[0]!.done, later.checklist.at(-1)!.text], [7, false, 'Added meanwhile']);
  });

  test('ticking writes no line in the discussion; the history records every change of the list, with who and what', async () => {
    const task = await create({ title: 'Quiet ticks', checklist: ['Order the lens'] });
    const lines = async () => (expectStatus(await ada.browser.request('GET', taskDiscussionPath(task.id)), 200) as TaskDiscussion).messages.length;
    const before = await lines();
    const [lens] = task.checklist;
    await change(task, lens!.id, { done: true }, kai);
    await change(task, lens!.id, { done: false }, kai);
    const added = await add(task, { text: 'Mount the lens' }, vera);
    await change(task, added.checklist[1]!.id, { text: 'Mount and focus the lens' }, vera);
    expectStatus(await vera.browser.request('DELETE', taskChecklistItemPath(task.id, added.checklist[1]!.id)), 200);
    assert.equal(await lines(), before, 'no message in the discussion');
    const history = oldestFirst(await activity(task)).filter((entry) => entry.kind === 'checklist');
    assert.deepEqual(history.map((entry) => [entry.actor.id, entry.checklist?.change, entry.checklist?.text]), [
      [kai.id, 'ticked', 'Order the lens'], [kai.id, 'unticked', 'Order the lens'], [vera.id, 'added', 'Mount the lens'],
      [vera.id, 'changed', 'Mount and focus the lens'], [vera.id, 'removed', 'Mount and focus the lens'],
    ]);
    assert.equal(history[3]!.checklist?.from, 'Mount the lens', 'a reworded item keeps its earlier words in the line');
    assert.ok(history.every((entry) => entry.checklist?.itemId), 'each line names the item');
  });

  test('who may change it: whoever may change the task; a reader or someone outside the space may not', async () => {
    const task = await create({ title: 'Guarded list', checklist: ['A step'] });
    const [step] = task.checklist;
    expectStatus(await olga.browser.request('POST', taskChecklistPath(task.id), { body: { text: 'Sneaky' } }), 404);
    expectStatus(await olga.browser.request('PATCH', taskChecklistItemPath(task.id, step!.id), { body: { done: true } }), 404);
    expectStatus(await olga.browser.request('DELETE', taskChecklistItemPath(task.id, step!.id)), 404);
    assert.deepEqual(items(await read(task)), [['A step', false]]);
    assert.equal((await change(task, step!.id, { done: true }, vera)).checklist[0]!.doneBy?.id, vera.id, 'a contributor ticks');
  });

  test('the card and the List row carry the counts, never the items; the list can be read at once for a space', async () => {
    const task = await create({ title: 'Counted', checklist: ['One', 'Two', 'Three', 'Four', 'Five'] });
    await change(task, task.checklist[0]!.id, { done: true });
    await change(task, task.checklist[3]!.id, { done: true });
    const none = await create({ title: 'Counts nothing' });
    const view = expectStatus(await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&kinds=work&group=all&limit=100`), 200) as { items: WorkRowProjection[] };
    const row = view.items.find((item) => item.id === task.id)!;
    assert.deepEqual(row.checklistCounts, { done: 2, total: 5 });
    assert.equal(Object.hasOwn(row, 'checklist'), false, 'the row carries the counts only');
    assert.deepEqual(view.items.find((item) => item.id === none.id)!.checklistCounts, { done: 0, total: 0 });
  });

  test('the card and the List row also count subtasks Done of all and the discussion\'s messages, for the whole page in one read (#1696)', async () => {
    const parent = await create({ title: 'Counted parent' });
    await create({ title: 'Counted sub one', parentId: parent.id });
    await create({ title: 'Counted sub two', parentId: parent.id, status: 'done' });
    const undone = await create({ title: 'Counted sub three', parentId: parent.id });
    const lone = await create({ title: 'Counts nothing more' });
    const talk = async (task: Pick<WorkItem, 'id'>, body: string) => expectStatus(await ada.browser.request('POST', taskDiscussionPath(task.id), { body: { body, clientMessageId: randomUUID() } }), 201);
    await talk(parent, 'First line'); await talk(parent, 'Second line');
    const rows = async () => (expectStatus(await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&kinds=work&group=all&limit=100`), 200) as { items: WorkRowProjection[] }).items;
    const of = (list: WorkRowProjection[], task: Pick<WorkItem, 'id'>) => list.find((item) => item.id === task.id)!;
    const list = await rows();
    assert.deepEqual([of(list, parent).subtaskCounts, of(list, parent).messageCount], [{ done: 1, total: 3 }, 2]);
    assert.deepEqual([of(list, lone).subtaskCounts, of(list, lone).messageCount], [{ done: 0, total: 0 }, 0], 'a task with neither shows neither');
    assert.deepEqual([of(list, undone).subtaskCounts, of(list, undone).messageCount], [{ done: 0, total: 0 }, 0], 'a subtask has none of its own');
    // A subtask whose creation was undone is no longer one of the parent's.
    expectStatus(await ada.browser.request('POST', taskCreationUndoPath(undone.id), { body: { clientCommandId: randomUUID(), expectedVersion: undone.version } }), 200);
    assert.deepEqual(of(await rows(), parent).subtaskCounts, { done: 1, total: 2 });
  });

  test('a checklist\'s words are searched with the task', async () => {
    const word = `lens${randomUUID().slice(0, 8)}`;
    const task = await create({ title: 'Found by its steps', checklist: [`Polish the ${word}`] });
    const found = expectStatus(await ada.browser.request('GET', `${SEARCH_PATH}?q=${word}&type=work`), 200) as SearchResponse;
    assert.deepEqual(found.items.map((item) => item.target).filter((target) => target.type === 'work').map((target) => 'id' in target ? target.id : null), [task.id], 'the search for an item\'s word finds the task');
    const renamed = `${word}x`;
    await change(task, task.checklist[0]!.id, { text: `Polish the ${renamed}` });
    const again = expectStatus(await ada.browser.request('GET', `${SEARCH_PATH}?q=${renamed}&type=work`), 200) as SearchResponse;
    assert.equal(again.items.length, 1, 'a reworded item is found by its new words');
  });
});
