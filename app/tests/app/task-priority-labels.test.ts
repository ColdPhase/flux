import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { LABEL_COLOURS, LABEL_LIMITS, labelPath, projectLabelsPath, projectWorkViewPath, TASK_PRIORITIES, taskActivityPath, type Project, type SpaceLabel, type SpaceLabels,
  type TaskActivityPage, type Workspace, type WorkItem, type WorkRowProjection } from '@flux/contracts';
import { pool } from './support/db.js';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';

interface ApiFailure { code: string; error: string; [key: string]: unknown }

// A task has a priority and labels (C-89, #1693, #1694, migration 0122). The priority is Urgent, High, Normal (the default and the mark
// nothing) or Low: a mark and a filter, never an order. A label belongs to one space, has a name of 1-40 characters unique whatever its case
// and one of seven colours; a task has up to ten. Anyone who may change the space's tasks makes a label, a guest of the company does not;
// renaming, recolouring and deleting are the space's admins'. Deleting a label takes it off every task that had it.

describe('a task has a priority and labels', () => {
  let ada: Person; let kai: Person; let vera: Person; let gus: Person; let olga: Person; let ws: Workspace; let place: Project; let elsewhere: Project;
  const create = async (body: Record<string, unknown>, who = ada) => expectStatus(await who.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body }), 201) as WorkItem;
  const read = async (task: Pick<WorkItem, 'id'>, who = ada) => expectStatus(await who.browser.request('GET', `/api/v1/work/${task.id}`), 200) as WorkItem;
  const send = (who: Person, task: Pick<WorkItem, 'id' | 'version'>, body: Record<string, unknown>) =>
    who.browser.request('PATCH', `/api/v1/work/${task.id}`, { body: { clientCommandId: randomUUID(), ...body }, headers: { 'If-Match': `"${task.version}"` } });
  const patch = async (task: Pick<WorkItem, 'id' | 'version'>, body: Record<string, unknown>, who = ada) => expectStatus(await send(who, task, body), 200) as WorkItem;
  const label = async (name: string, colour = 'teal', who = ada, project = place, status = 201) =>
    expectStatus(await who.browser.request('POST', projectLabelsPath(project.id), { body: { name, colour } }), status) as SpaceLabel;
  const labels = async (who = ada, project = place) => (expectStatus(await who.browser.request('GET', projectLabelsPath(project.id)), 200) as SpaceLabels).labels;
  const view = async (query: string, who = ada) => (expectStatus(await who.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&group=all&limit=100&${query}`), 200) as
    { items: WorkRowProjection[]; total: number });
  const history = async (task: Pick<WorkItem, 'id'>) => [...(expectStatus(await ada.browser.request('GET', taskActivityPath(task.id)), 200) as TaskActivityPage).items].reverse(); // newest first on the wire; oldest first here
  const failure = (value: unknown, code: string) => assert.equal((value as ApiFailure).code, code, JSON.stringify(value));
  const tag = randomUUID().slice(0, 6);

  before(async () => {
    [ada, kai, vera, gus, olga] = await Promise.all(['pl-ada', 'pl-kai', 'pl-vera', 'pl-gus', 'pl-olga'].map(person));
    ws = await workspace(ada, 'Labels space');
    for (const someone of [kai, vera, olga]) await addMember(ada, ws.id, someone, 'member');
    await addMember(ada, ws.id, gus, 'guest');
    place = await createProject(ada, ws.id, 'Labels project', 'restricted');
    elsewhere = await createProject(ada, ws.id, 'Another project', 'restricted');
    await grant(ada, place.id, kai, 'contributor');
    await grant(ada, place.id, vera, 'manager');
    await grant(ada, place.id, gus, 'contributor');
  });

  describe('the priority', () => {
    test('is Normal unless set, set when the task is made or changed, read everywhere the task is, and never changes the order', async () => {
      const plain = await create({ title: 'Plain task' });
      assert.equal(plain.priority, 'normal');
      assert.deepEqual([...TASK_PRIORITIES], ['urgent', 'high', 'normal', 'low']);
      const urgent = await create({ title: 'Urgent task', priority: 'urgent' });
      assert.equal(urgent.priority, 'urgent');
      assert.equal((await read(urgent)).priority, 'urgent');
      const changed = await patch(plain, { priority: 'low' }, kai);
      assert.deepEqual([changed.priority, changed.version], ['low', plain.version + 1]);
      const back = await patch(changed, { priority: 'normal' });
      assert.equal(back.priority, 'normal');
      const listed = expectStatus(await ada.browser.request('GET', `/api/v1/projects/${place.id}/work?limit=100`), 200) as { items: WorkItem[] };
      assert.equal(listed.items.find((item) => item.id === urgent.id)?.priority, 'urgent');
      const rows = await view('kinds=work');
      assert.equal(rows.items.find((item) => item.id === urgent.id)?.priority, 'urgent', 'a row carries the mark');
      // It is a mark and a filter, never an order: the newest task still comes first or last as before, whatever its priority.
      const order = rows.items.map((item) => item.id);
      const low = await create({ title: 'Newest and low', priority: 'low' });
      const after = (await view('kinds=work')).items.map((item) => item.id);
      assert.deepEqual(after.filter((id) => id !== low.id), order, 'the other tasks keep their places');
    });

    test('must be one of the four; a refusal changes nothing; the same value is no change', async () => {
      const task = await create({ title: 'Strict priority', priority: 'high' });
      for (const bad of ['', 'URGENT', 'critical', 'medium', 5, null, true, {}]) {
        const refused = await send(ada, task, { priority: bad });
        assert.equal(refused.status, 400, `${JSON.stringify(bad)} on update: ${refused.text}`);
        const created = await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title: 'Bad priority', priority: bad } });
        assert.equal(created.status, 400, `${JSON.stringify(bad)} on create: ${created.text}`);
      }
      assert.deepEqual([(await read(task)).priority, (await read(task)).version], ['high', task.version]);
      const same = await patch(task, { priority: 'high' });
      assert.equal(same.priority, 'high');
      assert.equal((await history(task)).filter((entry) => entry.kind === 'priority').length, 0, 'the same value writes no history line');
    });

    test('is a line in the history with the earlier and the new priority and who set it', async () => {
      const task = await create({ title: 'Remembered priority' });
      const high = await patch(task, { priority: 'high' }, kai);
      await patch(high, { priority: 'low' }, vera);
      const lines = (await history(task)).filter((entry) => entry.kind === 'priority');
      assert.deepEqual(lines.map((entry) => [entry.actor.id, entry.priority?.from, entry.priority?.to]), [[kai.id, 'normal', 'high'], [vera.id, 'high', 'low']]);
    });

    test('filters the tasks of a space; decisions have none, so a filter lists tasks only; a wrong value is refused', async () => {
      const [urgent, high, low] = [await create({ title: `Filter urgent ${tag}`, priority: 'urgent' }), await create({ title: `Filter high ${tag}`, priority: 'high' }),
        await create({ title: `Filter low ${tag}`, priority: 'low' })];
      const only = async (priority: string) => (await view(`priority=${priority}`)).items.map((item) => item.id);
      assert.deepEqual((await only('urgent')).filter((id) => id === urgent.id), [urgent.id]);
      assert.equal((await only('urgent')).includes(high.id), false);
      assert.deepEqual((await view('priority=high')).items.every((item) => item.kind === 'work' && item.priority === 'high'), true);
      assert.deepEqual((await view('priority=low')).items.map((item) => item.id).filter((id) => [urgent.id, high.id, low.id].includes(id)), [low.id]);
      assert.equal((await view('priority=normal')).items.every((item) => item.kind === 'work' && item.priority === 'normal'), true);
      assert.equal((await view('priority=urgent')).total, (await view('priority=urgent')).items.length, 'the total counts the tasks of that priority');
      assert.equal((await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&priority=critical`)).status, 400);
    });
  });

  describe('the labels of a space', () => {
    test('are made with a name and a colour, listed in the order they were made with how many tasks have each, and unique whatever their case', async () => {
      const first = await label(`Garden ${tag}`, 'sage', kai);
      assert.deepEqual([first.name, first.colour, first.tasks], [`Garden ${tag}`, 'sage', 0]);
      const second = await label(`  Wiring ${tag}  `, 'ochre');
      assert.equal(second.name, `Wiring ${tag}`, 'the name is trimmed');
      const listed = await labels(vera);
      assert.deepEqual(listed.filter((item) => item.id === first.id || item.id === second.id).map((item) => item.id), [first.id, second.id], 'in the order they were made');
      for (const same of [`garden ${tag}`, `GARDEN ${tag}`, ` Garden ${tag} `]) {
        const refused = expectStatus(await ada.browser.request('POST', projectLabelsPath(place.id), { body: { name: same, colour: 'teal' } }), 409) as ApiFailure;
        assert.equal(refused.code, 'LABEL_NAME_TAKEN', same);
      }
      assert.equal((await labels()).filter((item) => item.name.toLowerCase() === `garden ${tag}`).length, 1);
      // Another space may have the same name: a label belongs to its space.
      assert.equal((await label(`Garden ${tag}`, 'teal', ada, elsewhere)).name, `Garden ${tag}`);
    });

    test('have 1 to 40 characters on one line and one of seven colours', async () => {
      assert.deepEqual([...LABEL_COLOURS], ['teal', 'indigo', 'ochre', 'clay', 'sage', 'plum', 'grey']);
      for (const colour of LABEL_COLOURS) assert.equal((await label(`Colour ${colour} ${tag}`, colour)).colour, colour);
      assert.equal((await label('x'.repeat(LABEL_LIMITS.name), 'grey')).name.length, 40);
      for (const bad of [{ name: '', colour: 'teal' }, { name: '   ', colour: 'teal' }, { name: 'x'.repeat(41), colour: 'teal' }, { name: 'two\nlines', colour: 'teal' },
        { name: `Bad colour ${tag}`, colour: 'red' }, { name: `Bad colour ${tag}`, colour: 'TEAL' }, { name: `No colour ${tag}` }, { colour: 'teal' }]) {
        const refused = await ada.browser.request('POST', projectLabelsPath(place.id), { body: bad });
        assert.equal(refused.status, 400, `${JSON.stringify(bad)}: ${refused.text}`);
      }
      assert.equal((await labels()).some((item) => item.name === `Bad colour ${tag}`), false);
    });

    test('a guest of the company may read them and not make one; a person outside the space sees nothing', async () => {
      assert.equal((await label(`By a member ${tag}`, 'plum', kai)).name, `By a member ${tag}`, 'a member of the space may');
      const byGuest = expectStatus(await gus.browser.request('POST', projectLabelsPath(place.id), { body: { name: `Guest label ${tag}`, colour: 'plum' } }), 403) as ApiFailure;
      assert.equal(byGuest.code, 'LABEL_GUEST_FORBIDDEN');
      assert.equal((await labels(gus)).some((item) => item.name === `Guest label ${tag}`), false);
      assert.ok((await labels(gus)).length > 0, 'a guest reads the space\'s labels');
      expectStatus(await olga.browser.request('GET', projectLabelsPath(place.id)), 404);
      expectStatus(await olga.browser.request('POST', projectLabelsPath(place.id), { body: { name: 'Outsider', colour: 'teal' } }), 404);
    });

    test('at most 200 labels in a space', async () => {
      const crowded = await createProject(ada, ws.id, 'Crowded project', 'restricted');
      await pool.query(`INSERT INTO project_labels (id, workspace_id, project_id, name, colour, created_by_kind, created_by_id)
        SELECT gen_random_uuid(), $1::uuid, $2::uuid, 'Bulk ' || n, 'grey', 'human', $3::text FROM generate_series(1, $4::int) AS n`, [ws.id, crowded.id, ada.id, LABEL_LIMITS.perSpace - 1]);
      assert.equal((await label('The 200th', 'teal', ada, crowded)).name, 'The 200th');
      failure(await label('The 201st', 'teal', ada, crowded, 422), 'LABEL_LIMIT');
      assert.equal((await labels(ada, crowded)).length, 200);
    });

    test('are renamed and recoloured by the space\'s admins, and every task that has one shows the new name; not by a member', async () => {
      const made = await label(`Draft ${tag}`, 'clay', kai);
      const task = await create({ title: 'Carries a label' });
      const tagged = await patch(task, { labelIds: [made.id] }, kai);
      const byMember = await kai.browser.request('PATCH', labelPath(made.id), { body: { name: 'Hijacked' } });
      assert.equal(byMember.status, 403, 'a contributor may not rename');
      const renamed = expectStatus(await vera.browser.request('PATCH', labelPath(made.id), { body: { name: `Final ${tag}`, colour: 'indigo' } }), 200) as SpaceLabel;
      assert.deepEqual([renamed.name, renamed.colour, renamed.tasks], [`Final ${tag}`, 'indigo', 1]);
      assert.deepEqual((await read(tagged)).labels.map((item) => [item.name, item.colour]), [[`Final ${tag}`, 'indigo']]);
      assert.deepEqual((await view('kinds=work')).items.find((item) => item.id === task.id)?.labels.map((item) => item.name), [`Final ${tag}`], 'and so does its row');
      const clash = expectStatus(await vera.browser.request('PATCH', labelPath(made.id), { body: { name: `GARDEN ${tag}` } }), 409) as ApiFailure;
      assert.equal(clash.code, 'LABEL_NAME_TAKEN');
      expectStatus(await vera.browser.request('PATCH', labelPath(made.id), { body: { name: `final ${tag}` } }), 200);
      for (const bad of [{}, { name: '' }, { colour: 'red' }]) assert.equal((await vera.browser.request('PATCH', labelPath(made.id), { body: bad })).status, 400, JSON.stringify(bad));
      expectStatus(await olga.browser.request('PATCH', labelPath(made.id), { body: { name: 'Nope' } }), 404);
      expectStatus(await vera.browser.request('PATCH', labelPath(randomUUID()), { body: { name: 'Nobody' } }), 404);
    });

    test('deleting one takes it off every task that had it, without moving their versions; not by a member', async () => {
      const doomed = await label(`Doomed ${tag}`, 'plum');
      const kept = await label(`Kept ${tag}`, 'teal');
      const [one, two] = [await create({ title: 'Has both', labelIds: [doomed.id, kept.id] }), await create({ title: 'Has the doomed one', labelIds: [doomed.id] })];
      assert.deepEqual((await read(one)).labels.map((item) => item.id), [doomed.id, kept.id]);
      assert.equal((await labels()).find((item) => item.id === doomed.id)?.tasks, 2);
      assert.equal((await kai.browser.request('DELETE', labelPath(doomed.id))).status, 403);
      expectStatus(await vera.browser.request('DELETE', labelPath(doomed.id)), 204);
      assert.deepEqual((await read(one)).labels.map((item) => item.id), [kept.id]);
      assert.deepEqual((await read(two)).labels, []);
      assert.deepEqual([(await read(one)).version, (await read(two)).version], [one.version, two.version], 'a task\'s version does not move');
      assert.equal((await labels()).some((item) => item.id === doomed.id), false);
      expectStatus(await vera.browser.request('DELETE', labelPath(doomed.id)), 404);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM project_work_labels WHERE label_id = $1', [doomed.id])).rows[0].n, 0);
    });
  });

  describe('the labels of a task', () => {
    test('are set when the task is made or changed, in the order they were added, up to ten, only from its own space', async () => {
      const [teal, ochre, plum] = [await label(`T1 ${tag}`, 'teal'), await label(`T2 ${tag}`, 'ochre'), await label(`T3 ${tag}`, 'plum')];
      const task = await create({ title: 'Labelled at birth', labelIds: [ochre.id, teal.id] });
      assert.deepEqual(task.labels.map((item) => item.id), [ochre.id, teal.id], 'in the order given');
      const more = await patch(task, { labelIds: [ochre.id, teal.id, plum.id] }, kai);
      assert.deepEqual(more.labels.map((item) => item.id), [ochre.id, teal.id, plum.id], 'the ones kept stay in place, a new one comes last');
      assert.equal(more.version, task.version + 1, 'a change of labels is an ordinary versioned change');
      const fewer = await patch(more, { labelIds: [teal.id] });
      assert.deepEqual(fewer.labels.map((item) => item.id), [teal.id]);
      const none = await patch(fewer, { labelIds: [] });
      assert.deepEqual(none.labels, []);
      assert.deepEqual((await read(none)).labels, []);
      const strangers = await label(`Elsewhere ${tag}`, 'teal', ada, elsewhere);
      failure(expectStatus(await send(ada, none, { labelIds: [strangers.id] }), 422), 'LABEL_NOT_FOUND');
      failure(expectStatus(await send(ada, none, { labelIds: [randomUUID()] }), 422), 'LABEL_NOT_FOUND');
      assert.equal((await send(ada, none, { labelIds: ['not-a-uuid'] })).status, 400);
      // Ten, not eleven.
      const eleven = await Promise.all(Array.from({ length: LABEL_LIMITS.perTask + 1 }, (_, index) => label(`Many ${index} ${tag}`, 'grey')));
      assert.equal((await patch(none, { labelIds: eleven.slice(0, 10).map((item) => item.id) })).labels.length, 10);
      assert.equal((await send(ada, await read(none), { labelIds: eleven.map((item) => item.id) })).status, 400, 'eleven is refused');
      assert.equal((await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title: 'Eleven', labelIds: eleven.map((item) => item.id) } })).status, 400);
      assert.equal((await read(none)).labels.length, 10);
    });

    test('are a line in the history that names what was added and taken off, as they were named then', async () => {
      const [one, two] = [await label(`H1 ${tag}`, 'teal'), await label(`H2 ${tag}`, 'clay')];
      const task = await create({ title: 'Remembered labels' });
      const added = await patch(task, { labelIds: [one.id, two.id] }, kai);
      const swapped = await patch(added, { labelIds: [two.id] }, vera);
      await patch(swapped, { labelIds: [] }, vera);
      const lines = (await history(task)).filter((entry) => entry.kind === 'labels');
      assert.deepEqual(lines.map((entry) => [entry.actor.id, entry.labels?.added.map((item) => item.name), entry.labels?.removed.map((item) => item.name)]), [
        [kai.id, [`H1 ${tag}`, `H2 ${tag}`], []], [vera.id, [], [`H1 ${tag}`]], [vera.id, [], [`H2 ${tag}`]]]);
    });

    test('filter the tasks of a space; with a priority both must hold; another space\'s label finds nothing', async () => {
      const mark = await label(`Filter ${tag}`, 'indigo');
      const [a, b, c] = [await create({ title: 'Labelled urgent', labelIds: [mark.id], priority: 'urgent' }), await create({ title: 'Labelled normal', labelIds: [mark.id] }),
        await create({ title: 'Not labelled', priority: 'urgent' })];
      const ids = async (query: string) => (await view(query)).items.map((item) => item.id);
      assert.deepEqual((await ids(`labelIds=${mark.id}`)).sort(), [a.id, b.id].sort());
      assert.deepEqual(await ids(`labelIds=${mark.id}&priority=urgent`), [a.id]);
      assert.equal((await ids('priority=urgent')).includes(c.id), true);
      assert.equal((await ids(`labelIds=${randomUUID()}`)).length, 0);
      const strange = await label(`Strange ${tag}`, 'teal', ada, elsewhere);
      assert.equal((await ids(`labelIds=${strange.id}`)).length, 0, 'a label of another space finds nothing here');
      assert.equal((await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&labelIds=nope`)).status, 400);
      assert.equal((await labels()).find((item) => item.id === mark.id)?.tasks, 2, 'the list says how many tasks have it');
    });

    test('the card and the row carry the labels, and a label\'s words are searched with the task', async () => {
      const word = `labelword${randomUUID().slice(0, 8)}`;
      const mark = await label(word, 'teal');
      const task = await create({ title: 'Found by its label', labelIds: [mark.id] });
      const row = (await view('kinds=work')).items.find((item) => item.id === task.id)!;
      assert.deepEqual(row.labels.map((item) => [item.id, item.name, item.colour]), [[mark.id, word, 'teal']]);
      const found = expectStatus(await ada.browser.request('GET', `/api/v1/search?q=${word}&type=work`), 200) as { items: { target: { type: string; id?: string } }[] };
      assert.deepEqual(found.items.map((item) => item.target.id), [task.id]);
    });
  });
});
