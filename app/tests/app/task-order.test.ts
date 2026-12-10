import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { projectWorkViewPath, taskPlacePath, type Project, type WorkItem, type Workspace, type WorkRowProjection } from '@flux/contracts';
import { pool } from './support/db.js';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';

// A task has a place in the column of its status, shared by everyone in the space (C-93, #1695, migration 0125): a new task is on top, a task whose status
// changes lands on top of its new column, a drag places one task between two others by writing ONE key, two drags at once keep a total order, and the
// List and the Board read the same order, page by page.

describe('the order of tasks in a column', () => {
  let ada: Person; let kai: Person; let ws: Workspace; let place: Project;
  const create = async (title: string, body: Record<string, unknown> = {}) => expectStatus(await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title, ...body } }), 201) as WorkItem;
  const column = async (group: string, query = '', who = ada) => (expectStatus(await who.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&group=${group}&limit=100&${query}`), 200) as { items: WorkRowProjection[]; total: number }).items.map((item) => item.title);
  const placeIt = (task: Pick<WorkItem, 'id'>, body: Record<string, unknown>, who = ada) => who.browser.request('POST', taskPlacePath(task.id), { body });
  const keys = async (status = 'open') => (await pool.query(`SELECT title, order_key FROM project_work_items WHERE project_id = $1 AND status = $2 ORDER BY order_key COLLATE "C", id`, [place.id, status])).rows as { title: string; order_key: string }[];

  before(async () => {
    [ada, kai] = await Promise.all(['ord-ada', 'ord-kai'].map(person));
    ws = await workspace(ada, 'Order space');
    await addMember(ada, ws.id, kai, 'member');
    place = await createProject(ada, ws.id, 'Order project', 'restricted');
    await grant(ada, place.id, kai, 'contributor');
  });

  test('a new task is on top of its column and the column reads in that order, and so does the List', async () => {
    for (const title of ['One', 'Two', 'Three']) await create(title);
    assert.deepEqual(await column('open'), ['Three', 'Two', 'One']);
    assert.deepEqual(await column('all', 'kinds=work'), ['Three', 'Two', 'One'], 'the List is the Board\'s order');
  });

  test('a drag puts a task above or below another, to the top and to the bottom, with one key written and no version moved', async () => {
    const [three, two, one] = [await create('Dragged A'), await create('Dragged B'), await create('Dragged C')];
    const before = await keys();
    const moved = expectStatus(await placeIt(three, { after: one.id }), 200) as WorkItem;
    assert.equal(moved.version, three.version, 'the version stays: an order is not an edit');
    assert.deepEqual((await column('open')).filter((title) => title.startsWith('Dragged')), ['Dragged C', 'Dragged A', 'Dragged B']);
    const changed = (await keys()).filter((row) => before.find((was) => was.title === row.title)?.order_key !== row.order_key).map((row) => row.title);
    assert.deepEqual(changed, ['Dragged A'], 'only the dragged task has a new key');
    expectStatus(await placeIt(one, { before: two.id }), 200);
    assert.deepEqual((await column('open')).filter((title) => title.startsWith('Dragged')), ['Dragged A', 'Dragged C', 'Dragged B']);
    expectStatus(await placeIt(one, { edge: 'bottom' }), 200);
    expectStatus(await placeIt(two, { edge: 'top' }), 200);
    const order = (await column('open')).filter((title) => title.startsWith('Dragged'));
    assert.deepEqual([order[0], order.at(-1)], ['Dragged B', 'Dragged C']);
    assert.equal((await column('open'))[0], 'Dragged B', 'top is the first of the column');
    expectStatus(await placeIt(two, { before: two.id }), 200); // a card onto itself changes nothing
  });

  test('a status change lands on top of the new column; a drag onto a card of another column is refused and changes nothing', async () => {
    const [a, b] = [await create('Moves A'), await create('Moves B')];
    const doing = await create('Doing already');
    for (const task of [doing, a]) expectStatus(await ada.browser.request('PATCH', `/api/v1/work/${task.id}`, { body: { status: 'in_progress', clientCommandId: randomUUID() }, headers: { 'If-Match': `"${task.version}"` } }), 200);
    assert.deepEqual((await column('in_progress')).slice(0, 2), ['Moves A', 'Doing already'], 'the task that came last is on top');
    const refused = await placeIt(b, { before: a.id });
    assert.equal(refused.status, 409);
    assert.equal((refused.json as { code: string }).code, 'TASK_ORDER_TARGET_MOVED');
    assert.equal((await placeIt(b, { before: randomUUID() })).status, 409, 'a card that does not exist is no place');
  });

  test('two drags at once both land and the column keeps a total order', async () => {
    const tasks = [];
    for (let i = 0; i < 6; i += 1) tasks.push(await create(`Race ${i}`));
    const [r0, r1, r2, r3, r4, r5] = tasks;
    const results = await Promise.all([placeIt(r0!, { after: r3!.id }), placeIt(r1!, { after: r3!.id }), placeIt(r2!, { before: r4!.id }), placeIt(r5!, { edge: 'top' }), placeIt(r4!, { edge: 'bottom' })]);
    for (const response of results) assert.equal(response.status, 200, JSON.stringify(response.json));
    const rows = await keys();
    assert.equal(new Set(rows.map((row) => row.order_key)).size, rows.length, 'no two tasks share a key after drags');
    const order = (await column('open')).filter((title) => title.startsWith('Race'));
    assert.equal(order.length, 6);
    assert.equal(order[0], 'Race 5');
    assert.equal(order.at(-1), 'Race 4');
    // Both landed after Race 3: each between Race 3 and whatever followed it when it ran.
    assert.ok(order.indexOf('Race 0') > order.indexOf('Race 3') && order.indexOf('Race 1') > order.indexOf('Race 3'));
  });

  test('keys that meet or grow long are renumbered with the order kept', async () => {
    const [x, y, z] = [await create('Crowd X'), await create('Crowd Y'), await create('Crowd Z')];
    // Two tasks on one key (made at the same time): the id breaks the tie, and a drag between them renumbers the column first.
    await pool.query(`UPDATE project_work_items SET order_key = (SELECT order_key FROM project_work_items WHERE id = $1) WHERE id = $2`, [x.id, y.id]);
    const before = (await column('open')).filter((title) => title.startsWith('Crowd'));
    const [lowId, highId] = [x.id, y.id].sort();
    expectStatus(await placeIt(z, { before: highId! }), 200);
    const after = (await column('open')).filter((title) => title.startsWith('Crowd'));
    assert.equal(after.length, 3);
    assert.equal(new Set((await keys()).map((row) => row.order_key)).size, (await keys()).length);
    const named = highId === x.id ? 'Crowd X' : 'Crowd Y';
    assert.ok(after.indexOf('Crowd Z') === after.indexOf(named) - 1, `Z is just above the one it named (${before} -> ${after}, ${lowId})`);
    // Repeated drops into the same gap lengthen a key until the column is renumbered: the order of the others never changes.
    await create('Gap lo'); const hi = await create('Gap hi');
    const dragged = [];
    for (let i = 0; i < 40; i += 1) dragged.push(await create(`Gap ${i}`));
    for (const task of dragged) expectStatus(await placeIt(task, { before: hi.id }), 200);
    const gap = (await column('open')).filter((title) => title.startsWith('Gap'));
    assert.deepEqual(gap.slice(-2), ['Gap hi', 'Gap lo'], 'the two it was dropped before stay at the bottom');
    assert.deepEqual(gap.filter((title) => /^Gap \d+$/.test(title)), dragged.map((task) => task.title), 'each landed just before Gap hi, in the order they were dropped');
    assert.ok((await keys()).every((row) => row.order_key.length <= 24), 'a long key was renumbered');
  });

  test('pages follow the order, forward and back, and a filter keeps it', async () => {
    const other = await createProject(ada, ws.id, 'Paged project', 'restricted');
    const made = [];
    for (let i = 0; i < 5; i += 1) made.push(expectStatus(await ada.browser.request('POST', `/api/v1/projects/${other.id}/work`, { body: { title: `P${i}`, priority: i % 2 ? 'urgent' : 'normal' } }), 201) as WorkItem);
    await ada.browser.request('POST', taskPlacePath(made[0]!.id), { body: { edge: 'top' } });
    const url = `${projectWorkViewPath(other.id)}?purpose=tasks&group=open&limit=2`;
    const first = expectStatus(await ada.browser.request('GET', url), 200) as { items: WorkRowProjection[]; nextCursor: string | null; total: number };
    assert.deepEqual(first.items.map((item) => item.title), ['P0', 'P4']);
    const second = expectStatus(await ada.browser.request('GET', `${url}&cursor=${first.nextCursor}`), 200) as { items: WorkRowProjection[]; nextCursor: string | null; previousCursor: string | null };
    assert.deepEqual(second.items.map((item) => item.title), ['P3', 'P2']);
    const third = expectStatus(await ada.browser.request('GET', `${url}&cursor=${second.nextCursor}`), 200) as { items: WorkRowProjection[]; nextCursor: string | null };
    assert.deepEqual([third.items.map((item) => item.title), third.nextCursor], [['P1'], null]);
    const back = expectStatus(await ada.browser.request('GET', `${url}&cursor=${second.previousCursor}`), 200) as { items: WorkRowProjection[] };
    assert.deepEqual(back.items.map((item) => item.title), ['P0', 'P4']);
    const urgent = expectStatus(await ada.browser.request('GET', `${projectWorkViewPath(other.id)}?purpose=tasks&group=open&limit=1&priority=urgent`), 200) as { items: WorkRowProjection[]; nextCursor: string | null };
    assert.deepEqual(urgent.items.map((item) => item.title), ['P3'], 'a filter keeps the column order (P1 and P3 are urgent; P3 is above P1)');
    assert.ok(urgent.nextCursor);
  });

  test('a contributor places a task, an outsider cannot see it, and a malformed place is refused', async () => {
    const task = await create('Guarded');
    assert.equal((await placeIt(task, { edge: 'top' }, kai)).status, 200, 'a contributor may');
    for (const bad of [{}, { edge: 'middle' }, { before: 'nope' }, { before: task.id, after: task.id }, { edge: 'top', extra: 1 }]) {
      assert.equal((await placeIt(task, bad)).status, 400, JSON.stringify(bad));
    }
    const outsider = await person('ord-out');
    assert.equal((await placeIt(task, { edge: 'top' }, outsider)).status, 404);
  });

  test('a column that gets many tasks on top (a Done column fills one completion at a time) never outgrows the key check', async () => {
    const first = await create('Top 0', { status: 'done' });
    // 400 tasks put on top one after another: before the trigger renumbered a long key, the 345th failed the 64-character check.
    for (let i = 1; i <= 400; i += 1) {
      await pool.query(`INSERT INTO project_work_items (id, workspace_id, project_id, title, status, created_by_kind, created_by_id)
        SELECT gen_random_uuid(), workspace_id, project_id, $2, 'done', created_by_kind, created_by_id FROM project_work_items WHERE id = $1`, [first.id, `Top ${i}`]);
    }
    const rows = await keys('done');
    assert.ok(rows.length >= 401);
    assert.ok(rows.every((row) => row.order_key.length <= 25), 'a long key was renumbered by the trigger');
    assert.deepEqual(rows.filter((row) => row.title.startsWith('Top ')).map((row) => row.title), Array.from({ length: 401 }, (_, i) => `Top ${400 - i}`), 'the newest is on top, in the order made');
  });

  test('every task of a database has a place: the key is never empty, never ends in zero, and the status trigger leaves a drag\'s own key alone', async () => {
    const rows = (await pool.query(`SELECT count(*)::int AS n FROM project_work_items WHERE order_key = '' OR order_key ~ '0$' OR order_key !~ '^[0-9A-Za-z]{1,64}$'`)).rows[0] as { n: number };
    assert.equal(rows.n, 0);
    const between = async (a: string | null, b: string | null) => ((await pool.query('SELECT public.flux_order_key_between($1::text, $2::text) AS k', [a, b])).rows[0] as { k: string }).k;
    assert.equal(await between(null, null), 'V');
    for (const [a, b] of [['V', 'W'], ['0000001V', '0000002V'], [null, '1'], ['zzz', null], ['A', 'A1'], [null, '0000000V'], ['y', 'z']] as [string | null, string | null][]) {
      const k = await between(a, b);
      assert.ok((a === null || a < k) && (b === null || k < b) && !k.endsWith('0'), `${a} < ${k} < ${b}`);
    }
    await assert.rejects(between('b', 'a'), /order keys must be given in order/);
  });
});
