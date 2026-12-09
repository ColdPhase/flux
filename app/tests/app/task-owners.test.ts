import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { taskActivityPath, WORK_LIMITS, workItemPath, type Agent, type InboxResponse, type Page, type ProjectWorkView, type TaskActivityPage, type WorkItem } from '@flux/contracts';
import { ownersHandedBack } from '@flux/core';
import { workRows } from '@flux/db';
import { db, pool } from './support/db.js';
import { addMember, expectStatus, person, project, workspace, type Person } from './support/people.js';
import { waitFor } from './support/wait.js';

/**
 * A task can have several owners: everyone who is to do it (#1669, C-76; founder decision, Hubert, 2026-11-22). Every owner has the rights
 * and gets the notices one owner had: the task is in each owner's My tasks and Mine, each is told it was given to them, and each can change
 * its status, set it Done, hand it off or leave it. Leaving removes only yourself.
 */
describe('a task has several owners (#1669)', () => {
  const post = async <T>(who: Person, path: string, body: unknown): Promise<T> => expectStatus(await who.browser.request('POST', path, { body }), 201) as T;
  const get = async <T>(who: Person, path: string): Promise<T> => expectStatus(await who.browser.request('GET', path), 200) as T;
  const patch = (who: Person, task: WorkItem, body: Record<string, unknown>) =>
    who.browser.request('PATCH', workItemPath(task.id), { body, headers: { 'if-match': `"${task.version}"` } });
  const changed = async (who: Person, task: WorkItem, body: Record<string, unknown>) => expectStatus(await patch(who, task, body), 200) as WorkItem;
  const human = (someone: Person) => ({ kind: 'human' as const, id: someone.id });

  test('two people own one task: both have it in My tasks and Mine, both are told, either sets it Done, and one who leaves keeps it for the other', async () => {
    const [ada, kai, lee] = await Promise.all(['owners-ada', 'owners-kai', 'owners-lee'].map(person));
    const ws = await workspace(ada, 'Shared owners');
    for (const member of [kai, lee]) await addMember(ada, ws.id, member, 'member');
    const space = await project(ada, ws.id, 'Seed swap', 'workspace');
    const task = await post<WorkItem>(ada, `/api/v1/projects/${space.id}/work`, { title: 'Book the hall for the swap', owners: [human(kai), human(lee)] });
    assert.deepEqual(task.owners.map((owner) => [owner.kind, owner.id]), [['human', kai.id], ['human', lee.id]], 'both, in the order given');
    assert.ok(task.owners.every((owner) => owner.name), 'each by name');

    const assigned = async (who: Person) => (await get<Page<WorkItem>>(who, `/api/v1/workspaces/${ws.id}/work/assigned`)).items.map((item) => item.id);
    const mine = async (who: Person) => (await get<ProjectWorkView>(who, `/api/v1/projects/${space.id}/work-view?mine=true&kinds=work`)).items.map((row) => row.id);
    for (const owner of [kai, lee]) {
      assert.ok((await assigned(owner)).includes(task.id), 'in each owner\'s My tasks');
      assert.ok((await mine(owner)).includes(task.id), 'and in each owner\'s Mine');
    }
    assert.ok(!(await assigned(ada)).includes(task.id), 'not in the My tasks of the person who made it for them');
    assert.deepEqual((await get<Page<WorkItem>>(ada, `/api/v1/workspaces/${ws.id}/work/given`)).items.map((item) => item.id), [task.id], 'it is one Ada gave others');

    const told = (who: Person) => waitFor(async () => {
      const notices = (expectStatus(await who.browser.request('GET', '/api/v1/inbox'), 200) as InboxResponse).items
        .filter((item) => item.reason === 'assigned' && item.url?.endsWith(`open=work:${task.id}`));
      return notices.length ? notices : null;
    }, 'the notice that the task was given');
    for (const owner of [kai, lee]) assert.equal((await told(owner)).length, 1, 'each owner is told once');

    // Either owner changes it: Lee sets it Done, Kai opens it again.
    const done = await changed(lee, task, { status: 'done' });
    assert.equal(done.status, 'done');
    const again = await changed(kai, done, { status: 'in_progress' });
    assert.equal(again.status, 'in_progress');

    // Kai leaves: only Kai goes, and the task is still Lee's.
    const left = await changed(kai, again, { owners: [human(lee)] });
    assert.deepEqual(left.owners.map((owner) => owner.id), [lee.id]);
    assert.ok(!(await assigned(kai)).includes(task.id), 'no longer in Kai\'s My tasks');
    assert.ok((await assigned(lee)).includes(task.id), 'still in Lee\'s');

    // Ada gives it to Kai again: he is added last, and told again.
    const back = await changed(ada, left, { owners: [human(lee), human(kai)] });
    assert.deepEqual(back.owners.map((owner) => owner.id), [lee.id, kai.id]);
    await waitFor(async () => (await told(kai)).length === 2, 'Kai to be told that the task is his again');

    // The task's history says who each change added and who it removed, per person.
    const activity = await get<TaskActivityPage>(ada, taskActivityPath(task.id));
    const owners = activity.items.filter((entry) => entry.kind === 'owner').map((entry) => [entry.actor.id, entry.owner?.added.map((owner) => owner.id), entry.owner?.removed.map((owner) => owner.id)]);
    assert.deepEqual(owners, [[ada.id, [kai.id], []], [kai.id, [], [kai.id]]], 'newest first: Ada added Kai, Kai left');
  });

  test('the list of owners is checked whole: each once, at most twenty, each able to read the space, an agent only your own', async () => {
    const [ada, kai, out] = await Promise.all(['owners-rule-ada', 'owners-rule-kai', 'owners-rule-out'].map(person));
    const ws = await workspace(ada, 'Owner rules');
    await addMember(ada, ws.id, kai, 'member');
    const space = await project(ada, ws.id, 'Closed books', 'restricted');
    const kaiAgent = await post<Agent>(kai, `/api/v1/workspaces/${ws.id}/agents`, { name: 'Kai planner', owner: 'self' });
    const create = (body: Record<string, unknown>) => ada.browser.request('POST', `/api/v1/projects/${space.id}/work`, { body: { title: 'Count the till', ...body } });
    const twice = await create({ owners: [human(ada), human(ada)] });
    assert.equal(twice.status, 400, twice.text);
    const many = await create({ owners: Array.from({ length: WORK_LIMITS.owners + 1 }, (_, index) => ({ kind: 'human', id: `person-${index}` })) });
    assert.equal(many.status, 400, many.text);
    const outside = await create({ owners: [human(ada), human(out)] });
    assert.equal((outside.json as { code: string }).code, 'OWNER_WITHOUT_ACCESS', 'one owner who cannot read the space refuses the whole list');
    const notYours = await create({ owners: [human(ada), { kind: 'agent', id: kaiAgent.id }] });
    assert.equal((notYours.json as { code: string }).code, 'OWNER_NOT_YOUR_AGENT');
    // The single owner field is gone: a request that still sends it is read as one that names no owners (unknown fields are dropped).
    const old = expectStatus(await create({ owner: human(ada) }), 201) as WorkItem;
    assert.deepEqual(old.owners, [], 'the old field is not read');
    assert.equal((await get<Page<WorkItem>>(ada, `/api/v1/workspaces/${ws.id}/work/assigned`)).items.length, 0, 'nothing was made for anyone');

    // Nobody is a task with no owners, and a change to [] leaves it to nobody.
    const task = await post<WorkItem>(ada, `/api/v1/projects/${space.id}/work`, { title: 'Water the plants', owners: [human(ada)] });
    const nobody = await changed(ada, task, { owners: [] });
    assert.deepEqual(nobody.owners, []);
  });

  test('a locked read of a task lists the owners a change committed while it waited for the lock', async () => {
    const [ada, kai, lee] = await Promise.all(['owners-lock-ada', 'owners-lock-kai', 'owners-lock-lee'].map(person));
    const ws = await workspace(ada, 'Owner locks');
    for (const member of [kai, lee]) await addMember(ada, ws.id, member, 'member');
    const space = await project(ada, ws.id, 'Held rows', 'workspace');
    const task = await post<WorkItem>(ada, `/api/v1/projects/${space.id}/work`, { title: 'Fold the tents', owners: [human(kai)] });
    const scope = (await pool.query<{ workspace_id: string; project_id: string }>('SELECT workspace_id, project_id FROM project_work_items WHERE id = $1', [task.id])).rows[0]!;
    const other = await pool.connect();
    try {
      // Another session adds Lee and has not committed: the read waits for the task row it holds, and its owners must be read after that.
      await other.query('BEGIN');
      await other.query('UPDATE project_work_items SET version = version + 1 WHERE id = $1', [task.id]);
      await other.query('INSERT INTO project_work_owners (workspace_id, project_id, work_id, "position", user_id) VALUES ($1, $2, $3, 1, $4)',
        [scope.workspace_id, scope.project_id, task.id, lee.id]);
      const read = db.transaction((tx) => workRows(tx).findWork(task.id, { lock: true }));
      await new Promise((resolve) => setTimeout(resolve, 500));
      await other.query('COMMIT');
      const found = await read;
      assert.equal(found?.version, task.version + 1, 'the task as the other session left it');
      assert.deepEqual(found?.owners.map((owner) => owner.id), [kai.id, lee.id], 'with the owners it added');
    } finally { other.release(); }
  });

  test('an agent hands a task back: its person takes its place, added last, once, and the other owners stay', () => {
    const agent = { kind: 'agent' as const, id: 'agent-1' };
    const kai = { kind: 'human' as const, id: 'kai' };
    const ada = { kind: 'human' as const, id: 'ada' };
    assert.deepEqual(ownersHandedBack([agent], agent.id, ada.id), [ada]);
    assert.deepEqual(ownersHandedBack([agent, kai], agent.id, ada.id), [kai, ada]);
    assert.deepEqual(ownersHandedBack([ada, agent, kai], agent.id, ada.id), [ada, kai], 'a person who already owns it is not named twice');
  });
});
