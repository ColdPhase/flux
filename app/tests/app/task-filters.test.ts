import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { projectLabelsPath, projectWorkViewPath, type Project, type SpaceLabel, type Workspace, type WorkItem, type WorkRowProjection } from '@flux/contracts';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';

// The Tasks tab's filters are read on the server so paging stays right (C-93, #1696): People (several, and "no owner"), Labels, Due and Priority, each a list
// of which a task matches one entry, all of them together; Board and List read the same way, and a filter keeps the column's order.

describe('the Tasks filters are the server\'s', () => {
  let ada: Person; let kai: Person; let ws: Workspace; let place: Project; let mark: SpaceLabel; let other: SpaceLabel;
  const day = (offset: number) => new Date(Date.UTC(2026, 11, 9 + offset)).toISOString().slice(0, 10); // today is Wednesday 2026-12-09
  const today = day(0);
  const create = async (title: string, body: Record<string, unknown> = {}) => expectStatus(await ada.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title, ...body } }), 201) as WorkItem;
  const titles = async (query: string, who = ada) => (expectStatus(await who.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&group=all&limit=100&${query}`), 200) as { items: WorkRowProjection[] }).items.map((item) => item.title);
  const status = async (query: string) => (await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&group=all&${query}`)).status;

  before(async () => {
    [ada, kai] = await Promise.all(['flt-ada', 'flt-kai'].map(person));
    ws = await workspace(ada, 'Filter space');
    await addMember(ada, ws.id, kai, 'member');
    place = await createProject(ada, ws.id, 'Filter project', 'restricted');
    await grant(ada, place.id, kai, 'contributor');
    mark = expectStatus(await ada.browser.request('POST', projectLabelsPath(place.id), { body: { name: 'Hardware', colour: 'teal' } }), 201) as SpaceLabel;
    other = expectStatus(await ada.browser.request('POST', projectLabelsPath(place.id), { body: { name: 'Software', colour: 'indigo' } }), 201) as SpaceLabel;
    const mine = [{ kind: 'human', id: ada.id }], his = [{ kind: 'human', id: kai.id }];
    await create('F late', { owners: mine, dueOn: day(-2), labelIds: [mark.id], priority: 'urgent' });
    await create('F today', { owners: his, dueOn: today, labelIds: [other.id] });
    await create('F friday', { owners: [...mine, ...his], dueOn: day(2), priority: 'high', labelIds: [mark.id, other.id] });
    await create('F next week', { owners: mine, dueOn: day(6), priority: 'low' });
    await create('F no date', { priority: 'urgent' });
  });

  test('People: a task with several owners matches any of them, several people match any, and "none" is a task nobody owns', async () => {
    assert.deepEqual((await titles(`people=human:${kai.id}`)).sort(), ['F friday', 'F today']);
    assert.deepEqual((await titles(`people=human:${ada.id}`)).sort(), ['F friday', 'F late', 'F next week']);
    assert.deepEqual((await titles(`people=human:${ada.id},human:${kai.id}`)).sort(), ['F friday', 'F late', 'F next week', 'F today']);
    assert.deepEqual(await titles('people=none'), ['F no date']);
    assert.deepEqual((await titles(`people=none,human:${kai.id}`)).sort(), ['F friday', 'F no date', 'F today']);
    assert.deepEqual(await titles(`people=human:${kai.id}&mine=true`), ['F friday'], 'Mine and a person both hold: only the task they share');
  });

  test('Labels, Priority and Due each take a list, and every filter given must hold', async () => {
    assert.deepEqual((await titles(`labelIds=${mark.id}`)).sort(), ['F friday', 'F late']);
    assert.deepEqual((await titles(`labelIds=${mark.id},${other.id}`)).sort(), ['F friday', 'F late', 'F today']);
    assert.deepEqual((await titles('priority=urgent,low')).sort(), ['F late', 'F next week', 'F no date']);
    assert.deepEqual(await titles(`labelIds=${mark.id}&priority=urgent`), ['F late']);
    assert.deepEqual(await titles(`due=overdue&today=${today}`), ['F late']);
    assert.deepEqual(await titles(`due=today&today=${today}`), ['F today']);
    assert.deepEqual((await titles(`due=week&today=${today}`)).sort(), ['F friday', 'F today'], 'this week is today to the coming Sunday: it holds Today and Friday, not next week, not overdue');
    assert.deepEqual(await titles(`due=none&today=${today}`), ['F no date']);
    assert.deepEqual((await titles(`due=overdue,none&today=${today}`)).sort(), ['F late', 'F no date']);
    assert.deepEqual(await titles(`due=week&today=${today}&people=human:${kai.id}&priority=normal`), ['F today']);
  });

  test('a finished task is never overdue, and a filter lists tasks only, in the column\'s order, page by page', async () => {
    const done = await create('F done late', { dueOn: day(-5) });
    expectStatus(await ada.browser.request('PATCH', `/api/v1/work/${done.id}`, { body: { status: 'done', clientCommandId: randomUUID() }, headers: { 'If-Match': `"${done.version}"` } }), 200);
    assert.equal((await titles(`due=overdue&today=${today}`)).includes('F done late'), false);
    const first = expectStatus(await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&group=all&due=overdue,none,week,today&today=${today}&limit=2`), 200) as { items: WorkRowProjection[]; nextCursor: string | null; total: number };
    assert.equal(first.items.length, 2);
    assert.ok(first.nextCursor);
    const rest = expectStatus(await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&group=all&due=overdue,none,week,today&today=${today}&limit=2&cursor=${first.nextCursor}`), 200) as { items: WorkRowProjection[]; total: number };
    assert.equal(first.items.length + rest.items.length, first.total);
    assert.ok([...first.items, ...rest.items].every((item) => item.kind === 'work'));
  });

  test('a filter that does not make sense is refused', async () => {
    assert.equal(await status('due=week'), 400, 'a due filter needs the reader\'s day');
    assert.equal(await status(`today=${today}`), 400);
    assert.equal(await status('due=soon&today=2026-12-09'), 400);
    assert.equal(await status('due=week&today=2026-02-30'), 400);
    assert.equal(await status('people=nobody'), 400);
    assert.equal(await status('people=human:'), 400);
    assert.equal(await status('priority=urgent,critical'), 400);
    assert.equal(await status('labelIds=nope'), 400);
    assert.equal(await status(`labelIds=${mark.id}&labelIds=${other.id}`), 400, 'a list is one comma-separated value');
  });
});
