import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { projectLabelsPath, projectWorkViewPath, type Project, type SpaceLabel, type Workspace, type WorkItem, type WorkRowProjection } from '@flux/contracts';
import { pool } from './support/db.js';
import { agentConnection, approveWaiting, toolFailure, waits } from './support/mcp-actions.js';
import { toolValue } from './support/mcp.js';
import { addMember, expectStatus, grant, person, project as createProject, removeFromSpace, workspace, type Person } from './support/people.js';

// Agents have the same capability as people on a task's place and the toolbar's filters (C-93, #1756; founder direction on #1696, 2026-12-08):
// flux_place_task is a drag (the same command, the same write check, no version) and flux_list_work reads each column in its order with the
// toolbar's own filters. What an agent may move or list is its owner's rights at the moment of the call.

type Connection = Awaited<ReturnType<typeof agentConnection>>;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
/** The coming Sunday, or today when it is one (the end of "This week"). */
const sunday = () => { const now = new Date(); return day((7 - (now.getUTCDay() || 7))); };

describe('an agent puts a task in its column and lists tasks like the toolbar (C-93, #1756)', () => {
  let ada: Person; let kai: Person; let ws: Workspace; let place: Project; let adaAgent: string; let kaiAgent: string;
  let adas: Connection; let kais: Connection; let mark: SpaceLabel; let other: SpaceLabel;
  const make = async (who: Person, title: string, body: Record<string, unknown> = {}) =>
    expectStatus(await who.browser.request('POST', `/api/v1/projects/${place.id}/work`, { body: { title, ...body } }), 201) as WorkItem;
  const envelope = () => ({ projectId: place.id, clientCommandId: randomUUID() });
  /** The tasks of the project as the Tasks tab reads them (the server's own filter), by title. */
  const toolbar = async (query: string, group = 'all') => (expectStatus(await ada.browser.request('GET', `${projectWorkViewPath(place.id)}?purpose=tasks&group=${group}&limit=100&${query}`), 200) as { items: WorkRowProjection[] })
    .items.map((item) => item.title);
  const listed = async (args: Record<string, unknown> = {}, who: Connection = adas) =>
    (toolValue(await who.tool('flux_list_work', { projectId: place.id, limit: 50, ...args })).items as { title: string }[]).map((item) => item.title);
  const version = async (id: string) => (expectStatus(await ada.browser.request('GET', `/api/v1/work/${id}`), 200) as WorkItem).version;

  before(async () => {
    [ada, kai] = await Promise.all(['ato-ada', 'ato-kai'].map(person));
    ws = await workspace(ada, 'Agent order space');
    await addMember(ada, ws.id, kai, 'member');
    place = await createProject(ada, ws.id, 'Agent order project', 'restricted');
    await grant(ada, place.id, kai, 'contributor');
    const agentOf = async (who: Person, name: string) => (expectStatus(await who.browser.request('POST', `/api/v1/workspaces/${ws.id}/agents`, { body: { name, owner: 'self' } }), 201) as { id: string }).id;
    [adaAgent, kaiAgent] = [await agentOf(ada, 'Ada planner'), await agentOf(kai, 'Kai planner')];
    adas = await agentConnection(pool, ada.browser, adaAgent, [place.id]);
    kais = await agentConnection(pool, kai.browser, kaiAgent, [place.id]);
    mark = expectStatus(await ada.browser.request('POST', projectLabelsPath(place.id), { body: { name: 'Hardware', colour: 'teal' } }), 201) as SpaceLabel;
    other = expectStatus(await ada.browser.request('POST', projectLabelsPath(place.id), { body: { name: 'Software', colour: 'indigo' } }), 201) as SpaceLabel;
  });

  test('flux_place_task puts a task above or below another, or at an edge, as a drag does; the task and its version do not change', async () => {
    const [a, b, c] = [await make(ada, 'P alpha'), await make(ada, 'P beta'), await make(ada, 'P gamma')];
    const doing = await make(ada, 'P doing', { status: 'in_progress' });
    const column = async () => (await listed()).filter((title) => title.startsWith('P '));
    // A new task lands on top of its column; the list reads the columns in the order the Board shows them.
    assert.deepEqual(await column(), ['P gamma', 'P beta', 'P alpha', 'P doing']);
    const place_ = async (workId: string, where: Record<string, unknown>) => toolValue(await adas.tool('flux_place_task', { ...envelope(), workId, ...where }));

    const moved = await place_(a.id, { before: c.id });
    assert.deepEqual([moved.workId, moved.number, moved.status, moved.version], [a.id, a.number, 'open', a.version], 'the answer names the task, which keeps its version');
    assert.deepEqual(await column(), ['P alpha', 'P gamma', 'P beta', 'P doing']);
    await place_(a.id, { after: b.id });
    assert.deepEqual(await column(), ['P gamma', 'P beta', 'P alpha', 'P doing']);
    await place_(c.id, { edge: 'bottom' });
    assert.deepEqual(await column(), ['P beta', 'P alpha', 'P gamma', 'P doing']);
    await place_(a.id, { edge: 'top' });
    assert.deepEqual(await column(), ['P alpha', 'P beta', 'P gamma', 'P doing']);
    assert.deepEqual((await toolbar('kinds=work')).filter((title) => title.startsWith('P ')), ['P alpha', 'P beta', 'P gamma', 'P doing'], 'a person reads the same order');
    assert.deepEqual(await Promise.all([a, b, c, doing].map((task) => version(task.id))), [a, b, c, doing].map((task) => task.version), 'a place changes nothing of a task');
  });

  test('a place the column cannot take, or a call that names none or two, is refused and changes nothing', async () => {
    const [a, b] = [await make(ada, 'R alpha'), await make(ada, 'R beta')];
    const doing = await make(ada, 'R doing', { status: 'in_progress' });
    const before = (await listed()).filter((title) => title.startsWith('R '));
    assert.equal(toolFailure(await adas.tool('flux_place_task', { ...envelope(), workId: a.id, before: doing.id })).code, 'TASK_ORDER_TARGET_MOVED', 'a task of another column is no place');
    for (const where of [{}, { before: b.id, edge: 'top' }, { after: b.id, before: b.id }]) {
      const refusal = await adas.tool('flux_place_task', { ...envelope(), workId: a.id, ...where });
      assert.equal((refusal?.result as { isError?: boolean } | undefined)?.isError ?? !!refusal?.error, true, JSON.stringify(where));
    }
    assert.equal(toolFailure(await adas.tool('flux_place_task', { ...envelope(), workId: randomUUID(), edge: 'top' })).code.length > 0, true, 'a task nobody has is refused');
    assert.deepEqual((await listed()).filter((title) => title.startsWith('R ')), before, 'a refusal moves nothing');
  });

  test('flux_list_work keeps the toolbar\'s filters: Mine, priority, labels, owners and due, each as the Tasks tab reads them', async () => {
    const mine = [{ kind: 'human', id: ada.id }], his = [{ kind: 'human', id: kai.id }], robot = [{ kind: 'agent', id: adaAgent }];
    await make(ada, 'F late', { owners: mine, dueOn: day(-3), labelIds: [mark.id], priority: 'urgent' });
    await make(ada, 'F today', { owners: his, dueOn: day(0), labelIds: [other.id] });
    await make(ada, 'F weekend', { owners: [...mine, ...his], dueOn: sunday(), priority: 'high', labelIds: [mark.id, other.id] });
    await make(ada, 'F later', { owners: robot, dueOn: day(10), priority: 'low' });
    await make(ada, 'F no date', { priority: 'urgent' });
    const filtered = async (args: Record<string, unknown>) => (await listed(args)).filter((title) => title.startsWith('F ')).sort();
    const onToolbar = async (query: string) => (await toolbar(query)).filter((title) => title.startsWith('F ')).sort();

    assert.deepEqual(await filtered({ mine: true }), ['F later'], 'Mine is what the agent owns');
    assert.deepEqual(await filtered({ priority: ['urgent'] }), await onToolbar('priority=urgent'));
    assert.deepEqual(await filtered({ priority: ['urgent'] }), ['F late', 'F no date']);
    assert.deepEqual(await filtered({ priority: ['urgent', 'low'] }), ['F late', 'F later', 'F no date']);
    assert.deepEqual(await filtered({ labels: ['hardware'] }), await onToolbar(`labelIds=${mark.id}`), 'a label by its name, whatever its case');
    assert.deepEqual(await filtered({ labels: ['Hardware', 'Software'] }), ['F late', 'F today', 'F weekend']);
    assert.deepEqual(await filtered({ owners: [kai.id] }), await onToolbar(`people=human:${kai.id}`));
    assert.deepEqual(await filtered({ owners: [kai.id] }), ['F today', 'F weekend']);
    assert.deepEqual(await filtered({ owners: ['nobody'] }), ['F no date']);
    assert.deepEqual(await filtered({ owners: ['nobody', kai.id] }), ['F no date', 'F today', 'F weekend']);
    assert.deepEqual(await filtered({ due: ['overdue'] }), await onToolbar(`due=overdue&today=${day(0)}`));
    assert.deepEqual(await filtered({ due: ['overdue'] }), ['F late']);
    assert.deepEqual(await filtered({ due: ['week'] }), await onToolbar(`due=week&today=${day(0)}`), 'This week is today to the coming Sunday');
    assert.deepEqual(await filtered({ due: ['week'] }), ['F today', 'F weekend']);
    assert.deepEqual(await filtered({ due: ['none'] }), ['F no date']);
    assert.deepEqual(await filtered({ due: ['week'], owners: [kai.id], priority: ['high'] }), ['F weekend'], 'every list given must hold');
    assert.equal((toolValue(await adas.tool('flux_list_work', { projectId: place.id, due: ['week'], owners: [kai.id] })).total as number), 2, 'the total counts the tasks the filter keeps');
  });

  test('a name nobody has, or a label the space lacks, is refused in words that say what to do', async () => {
    assert.equal(toolFailure(await adas.tool('flux_list_work', { projectId: place.id, owners: ['Nobody Atall'] })).code, 'PERSON_NOT_IN_SPACE');
    assert.equal(toolFailure(await adas.tool('flux_list_work', { projectId: place.id, labels: ['Nonexistent'] })).code, 'LABEL_NOT_IN_SPACE');
  });

  test('another person\'s task waits for the agent\'s owner: it does not move until the OK, and a task of another space is no task of this one', async () => {
    await make(kai, 'W one');
    const two = await make(kai, 'W two');
    const column = async () => (await toolbar('kinds=work', 'open')).filter((title) => title.startsWith('W '));
    assert.deepEqual(await column(), ['W two', 'W one']);
    assert.ok(waits(await adas.tool('flux_place_task', { ...envelope(), workId: two.id, edge: 'bottom' })), 'Kai\'s task is not Ada\'s: the place waits');
    assert.deepEqual(await column(), ['W two', 'W one'], 'nothing moves while it waits');
    await approveWaiting(pool, ada.browser, adas.connectionId, 'work.place');
    assert.deepEqual(await column(), ['W one', 'W two'], 'the owner\'s Approve puts it, as a drag does');
    assert.equal(await version(two.id), two.version, 'and it is still the same version');

    // A space of someone else, one Ada is not in, is nothing of her agent's: its task is "not found", it is no place, and its list (filtered or not) is refused.
    const hidden = await createProject(kai, (await workspace(kai, 'Agent order apart')).id, 'Agent order apart project', 'restricted');
    const away = expectStatus(await kai.browser.request('POST', `/api/v1/projects/${hidden.id}/work`, { body: { title: 'E away' } }), 201) as WorkItem;
    assert.equal(toolFailure(await adas.tool('flux_place_task', { ...envelope(), workId: away.id, edge: 'top' })).code, 'OBJECT_NOT_FOUND');
    const own = await make(ada, 'W mine');
    assert.equal(toolFailure(await adas.tool('flux_place_task', { ...envelope(), workId: own.id, before: away.id })).code, 'TASK_ORDER_TARGET_MOVED', 'a task of another space is no place');
    const refusedPlace = await adas.tool('flux_place_task', { projectId: hidden.id, clientCommandId: randomUUID(), workId: away.id, edge: 'top' });
    assert.equal((refusedPlace?.result as { isError?: boolean } | undefined)?.isError ?? !!refusedPlace?.error, true, 'nor can it be named through its own space');
    for (const args of [{ projectId: hidden.id }, { projectId: hidden.id, owners: [kai.id] }, { projectId: hidden.id, labels: ['Hardware'], mine: true, due: ['week'] }]) {
      const refused = await adas.tool('flux_list_work', args);
      assert.equal((refused?.result as { isError?: boolean } | undefined)?.isError ?? !!refused?.error, true, `${JSON.stringify(args)} reads nothing of a space its owner is not in`);
      assert.ok(!JSON.stringify(refused).includes('E away') && !JSON.stringify(refused).includes(kai.id));
    }
  });

  test('an agent moves and lists only what its owner may: once the owner has lost the space, both are refused and the order stays', async () => {
    const [one, two] = [await make(kai, 'K one'), await make(kai, 'K two')];
    const column = async () => (await toolbar('kinds=work', 'open')).filter((title) => title.startsWith('K '));
    assert.deepEqual(await column(), ['K two', 'K one']);
    toolValue(await kais.tool('flux_place_task', { ...envelope(), workId: two.id, edge: 'bottom' }));
    assert.deepEqual(await column(), ['K one', 'K two'], 'with the owner\'s rights the agent moves the card');
    assert.ok((await listed({}, kais)).includes('K one'));

    await removeFromSpace(ada, place.id, kai);
    for (const call of [kais.tool('flux_place_task', { ...envelope(), workId: one.id, edge: 'bottom' }), kais.tool('flux_list_work', { projectId: place.id }),
      kais.tool('flux_list_work', { projectId: place.id, owners: [ada.id], labels: ['Hardware'], due: ['week'] })]) {
      const refused = await call;
      assert.equal((refused?.result as { isError?: boolean } | undefined)?.isError ?? !!refused?.error, true, 'refused without the owner\'s rights');
    }
    assert.deepEqual(await column(), ['K one', 'K two'], 'the refused move changed nothing');
  });
});
