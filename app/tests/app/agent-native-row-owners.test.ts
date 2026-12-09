import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NamedPrincipal, ProjectPerson, WorkDetailProjection, WorkItem, WorkReferenceRows } from '@flux/contracts';
import { addMember, expectStatus, grant, removeFromSpace, person, project, removeMember, workspace, type Person } from './support/people.js';

/** A person's agent with one task, read by a viewer through the public native work reads (#339 AC-2). */
async function scene() {
  const [manager, owner, reader] = await Promise.all(['Native manager', 'Native owner', 'Native reader'].map(person));
  const ws = await workspace(manager, 'Retained agent owners');
  await addMember(manager, ws.id, owner, 'member');
  await addMember(manager, ws.id, reader, 'guest');
  const place = await project(manager, ws.id, 'Retained work', 'restricted');
  await grant(manager, place.id, owner, 'contributor');
  await grant(manager, place.id, reader, 'contributor');
  // The agent has exactly its owner's rights (F-036 AG-3): no grant of its own.
  const agent = expectStatus(await owner.browser.request('POST', `/api/v1/workspaces/${ws.id}/agents`, {
    body: { name: 'Retained analyst', owner: 'self' },
  }), 201) as { id: string };
  // A task is given to your own agent (#904): its owner gives it.
  const task = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/work`, {
    body: { title: 'Keep the retained owner', owners: [{ kind: 'agent', id: agent.id }] },
  }), 201) as WorkItem;
  /** The overview's linked-row read: the task's native row as this viewer sees it. */
  const rowOwner = async (who: Person = reader): Promise<NamedPrincipal> => {
    const { items } = expectStatus(await who.browser.request('GET', `/api/v1/projects/${place.id}/work-reference-rows?objects=work:${task.id}`), 200) as WorkReferenceRows;
    const [row] = items;
    assert.ok(row?.kind === 'work' && row.owners[0]?.kind === 'agent', 'the task row names its agent owner');
    return row.owners[0]!;
  };
  /** The task's detail read, which the Work details sheet presents. */
  const detailOwner = async (who: Person = reader): Promise<NamedPrincipal | null> => {
    const { object } = expectStatus(await who.browser.request('GET', `/api/v1/projects/${place.id}/work-objects/work/${task.id}`), 200) as WorkDetailProjection;
    assert.equal(object.kind, 'work');
    return object.kind === 'work' ? object.owners[0] ?? null : null;
  };
  return { manager, owner, reader, ws, place, agent, task, rowOwner, detailOwner };
}

test('an agent keeps its name, and its owner stays scoped while that person has project access', async () => {
  const f = await scene();
  assert.deepEqual((await f.rowOwner()).projectOwner, { kind: 'human', id: f.owner.id }, 'the authorized owner is named while the agent is in the audience');

  const people = expectStatus(await f.reader.browser.request('GET', `/api/v1/projects/${f.place.id}/people`), 200) as ProjectPerson[];
  assert.ok(people.some((item) => item.kind === 'human' && item.id === f.owner.id));
  const retained = await f.rowOwner();
  assert.equal(retained.name, 'Retained analyst', 'the agent keeps its display name');
  assert.deepEqual(retained.projectOwner, { kind: 'human', id: f.owner.id }, 'the overview row keeps the scoped owner');
  assert.deepEqual(await f.detailOwner(), { kind: 'agent', id: f.agent.id, name: 'Retained analyst', projectOwner: { kind: 'human', id: f.owner.id } },
    'the task detail carries the same scoped owner');

  // (b) The owner loses the space and stays in the company: omitted entirely, as before.
  await removeFromSpace(f.manager, f.place.id, f.owner);
  const hidden = await f.rowOwner();
  assert.equal(Object.hasOwn(hidden, 'projectOwner'), false, 'an owner without project access is omitted entirely');
  assert.equal(hidden.name, 'Retained analyst');
  assert.equal(Object.hasOwn((await f.detailOwner())!, 'projectOwner'), false, 'the detail omits it too');

  await grant(f.manager, f.place.id, f.owner, 'contributor');
  assert.deepEqual((await f.rowOwner()).projectOwner, { kind: 'human', id: f.owner.id }, 'restored access restores the scoped owner');

  // (a) The owner is removed from the company: Founder decision (Hubert, 2026-11-17, #1424), "Native owner (removed)" wherever their name is already in the space's
  // history, so the row and the detail carry the owner with `removedName` ("Retained analyst · Native owner (removed)'s agent").
  await removeMember(f.manager, f.ws.id, f.owner);
  const removed = { kind: 'human', id: f.owner.id, removedName: 'Native owner' };
  assert.deepEqual((await f.rowOwner()).projectOwner, removed, 'an owner removed from the company is "Native owner (removed)"');
  assert.deepEqual((await f.detailOwner())!.projectOwner, removed, 'the detail too');
});
