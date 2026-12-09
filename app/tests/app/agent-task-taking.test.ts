import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { MY_AGENTS_PATH, taskActivityPath, taskAgentPath, taskAgentRetryPath, taskAgentStopPath, taskDiscussionPath, workItemPath,
  type MyAgentList, type Project, type TaskActivityPage, type TaskAgentState, type TaskDiscussion, type WorkItem, type Workspace } from '@flux/contracts';
import { TAKEN_WORDS, takenWords, taskAgentState, taskRunClientId, type Principal, type TaskAgentFacts } from '@flux/core';
import { createAgentTaskDrain } from '../../apps/server/src/agent-tasks/drain.js';
import { personalRunPorts, personalRunUseCases } from '../../apps/server/src/personal-runs/adapters.js';
import { AGENT_TASK_EVENT_ATTEMPTS, AGENT_TASK_GIVE_UP_ATTEMPTS, agentTaskRows } from '@flux/db';
import { eventNow as eventNowOf, withFault as faultOf } from './support/db-faults.js';
import { db, pool } from './support/db.js';
import { giveToAgent } from './support/task-owners.js';
import { addMember, expectStatus, person, project as createProject, workspace as createWorkspace, type Person } from './support/people.js';
import { FakeConnections, FakeQueue } from './support/personal-runs.js';
import { waitFor } from './support/wait.js';
import { setSpaceAi } from './support/space-ai.js';

// People's agents take tasks (#856, F-036 AG-5), only by the Owner field (#1419), which offers only your own agents (#904). The API container runs the
// production composition, where nobody has a key and the provider is off, so an agent that takes a task says it cannot start and gives
// the task back: that is the path asserted here, through the real routes, the real events and the real drain. The run itself (the
// agent works, reports in the task, marks it Done or hands it back) is followed in the browser suite on the mock provider
// (tests/ui/test_agent_takes_task.py). Nothing here calls a model.

const connections = new FakeConnections();
const queue = new FakeQueue();
const runs = personalRunUseCases(db, { queue: queue.factory, connections, providerEnabled: true });
const human = (someone: Person): Principal => ({ kind: 'human', id: someone.id });

async function post<T>(someone: Person, path: string, body: unknown, status = 201): Promise<T> {
  return expectStatus(await someone.browser.request('POST', path, { body }), status, `POST ${path}`) as T;
}

describe('people\'s agents take tasks (#856, #904)', () => {
  let ada: Person; let kai: Person; let lee: Person; let maja: Person;
  let ws: Workspace; let lamp: Project;
  const agents: Record<string, string> = {};

  const ownAgents = async (someone: Person) => (expectStatus(await someone.browser.request('GET', MY_AGENTS_PATH), 200) as MyAgentList).items.map((agent) => agent.id);
  const readTask = async (id: string) => expectStatus(await ada.browser.request('GET', workItemPath(id)), 200) as WorkItem;
  const createTask = async (by: Person, title: string, owner: { kind: 'human' | 'agent'; id: string } | null) =>
    post<WorkItem>(by, `/api/v1/projects/${lamp.id}/work`, { title, ...(owner ? { owners: [owner] } : {}) });
  const events = async (workId: string) => (await pool.query(
    'SELECT kind, owner_user_id, owner_agent_id, by_id, handled_at FROM agent_task_events WHERE work_id = $1 ORDER BY created_at, id', [workId])).rows as
    { kind: string; owner_user_id: string | null; owner_agent_id: string | null; by_id: string | null; handled_at: Date | null }[];
  const settled = async (workId: string) => waitFor(async () => {
    const rows = await events(workId);
    return rows.length && rows.every((row) => row.handled_at) ? rows : null;
  }, `the events of ${workId} to be handled`);

  before(async () => {
    [ada, kai, lee, maja] = await Promise.all(['atk-ada', 'atk-kai', 'atk-lee', 'atk-maja'].map(person));
    ws = await createWorkspace(ada, 'Rain barrels');
    for (const member of [kai, lee, maja]) await addMember(ada, ws.id, member, 'member');
    lamp = await createProject(ada, ws.id, 'Rain barrel monitor', 'workspace');
    for (const [name, someone] of [['ada', ada], ['kai', kai], ['lee', lee]] as const) {
      agents[name] = (await post<{ id: string }>(someone, `/api/v1/workspaces/${ws.id}/agents`, { name: `${name} planner`, owner: 'self' })).id;
      const connection = randomUUID();
      connections.connect(someone.id, connection);
      await runs.enable(human(someone), { agentId: agents[name]!, connection, model: 'claude-sonnet-5' });
    }
  });

  test('#904: the Owner field offers your own agents, and the server refuses someone else\'s', async () => {
    assert.deepEqual(await ownAgents(kai), [agents.kai], 'Kai is offered Kai\'s agent only');
    assert.deepEqual(await ownAgents(maja), [], 'a person without an agent is offered none');
    const task = await createTask(ada, 'Calibrate the overflow sensor', null);
    const refused = await ada.browser.request('PATCH', workItemPath(task.id), { body: { owners: [{ kind: 'agent', id: agents.kai }] }, headers: { 'if-match': `"${task.version}"` } });
    assert.equal(refused.status, 422, refused.text);
    assert.equal((refused.json as { code: string }).code, 'OWNER_NOT_YOUR_AGENT');
    const create = await ada.browser.request('POST', `/api/v1/projects/${lamp.id}/work`, { body: { title: 'For Kai\'s agent', owners: [{ kind: 'agent', id: agents.kai }] } });
    assert.equal((create.json as { code: string }).code, 'OWNER_NOT_YOUR_AGENT', 'creating a task for it is refused too');
    assert.deepEqual((await readTask(task.id)).owners, [], 'nothing was changed');
    assert.equal((await events(task.id)).length, 0, 'a refused change writes no event');
    // Your own agent is fine, and Kai's agent is fine for Kai.
    const mine = await createTask(kai, 'Kai gives it to his agent', { kind: 'agent', id: agents.kai! });
    assert.equal(mine.owners[0]?.id, agents.kai);
  });

  test('#1419: no rule gives a person\'s task to their agent; the setting and its route are gone', async () => {
    // Lee has an agent: a task someone else gives Lee stays with Lee and starts nothing.
    const task = await createTask(ada, 'For Lee', { kind: 'human', id: lee.id });
    assert.deepEqual(await events(task.id), [], 'no event: nothing is waiting to give it away');
    assert.equal((await readTask(task.id)).owners[0]?.id, lee.id);
    for (const method of ['GET', 'PUT'] as const)
      assert.equal((await lee.browser.request(method, '/api/v1/me/task-taking', method === 'PUT' ? { body: { agentId: agents.lee } } : {})).status, 404, `${method} of the old setting is not a route`);
  });

  test('giving a task to your own agent with its Owner starts it, and a stranger cannot stop or retry it', async () => {
    const task = await createTask(kai, 'Compare the readings', { kind: 'agent', id: agents.kai! });
    assert.deepEqual((await settled(task.id)).map((row) => [row.kind, row.owner_agent_id]), [['assigned', agents.kai]], 'one event, for the agent');
    // The production composition has no provider: the agent says so in the task and the task is back with Kai.
    const back = await waitFor(async () => { const now = await readTask(task.id); return now.owners[0]?.kind === 'human' ? now : null; }, 'the task to come back to Kai');
    assert.equal(back.owners[0]?.id, kai.id);
    const talk = expectStatus(await ada.browser.request('GET', taskDiscussionPath(task.id)), 200) as TaskDiscussion;
    const said = [...new Map([talk.root, ...talk.messages].filter(Boolean).map((message) => [message!.id, message!])).values()]
      .sort((a, b) => a.sequence - b.sequence).map((message) => [message.authorId === null ? 'agent' : 'human', message.body]);
    assert.deepEqual(said, [['agent', 'I can\'t start: AI is switched off on this Flux.']], 'the discussion opens with the refusal, not with a promise it then breaks');
    const activity = expectStatus(await ada.browser.request('GET', taskActivityPath(task.id)), 200) as TaskActivityPage;
    const owners = activity.items.filter((entry) => entry.kind === 'owner');
    assert.deepEqual(owners.map((entry) => [entry.automation ?? null, entry.owner?.added.map((owner) => owner.kind), entry.owner?.removed.map((owner) => owner.kind)]), [['agent_unable', ['human'], ['agent']]],
      'the agent gave it back for Kai, on the task\'s record, saying it could not take it (#1424), not that it finished');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM personal_runs WHERE work_id = $1', [task.id])).rows[0].n, 0, 'no run was made');
    assert.equal((await events(task.id)).length, 1, 'the give-back is not another assignment');
    const state = expectStatus(await kai.browser.request('GET', taskAgentPath(task.id)), 200) as TaskAgentState;
    // The agent could not start in this composition and handed the task back; the line is quiet.
    assert.equal(state.line, null);
    assert.equal((await lee.browser.request('POST', taskAgentStopPath(task.id), { body: {} })).status, 409, 'nothing is working');
    assert.equal((await lee.browser.request('POST', taskAgentRetryPath(task.id), { body: {} })).status, 403, 'only the agent\'s owner can try again');
  });

  // A run the agent holds the task with, made as the start would, without the worker: the task's discussion, a queued run on it and
  // the task owned by the agent (written directly, so the events below are the ones under test).
  async function heldByAgent(owner: Person, agentId: string, title: string, project: Project = lamp) {
    const task = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${project.id}/work`, { body: { title, owners: [{ kind: 'human', id: owner.id }] } }), 201) as WorkItem;
    expectStatus(await owner.browser.request('POST', taskDiscussionPath(task.id), { body: { body: 'Please take this', clientMessageId: randomUUID() } }), 201);
    const talk = expectStatus(await owner.browser.request('GET', taskDiscussionPath(task.id)), 200) as TaskDiscussion;
    const started = await db.transaction((tx) => runs.startTask(personalRunPorts(tx, queue.factory), { ownerUserId: owner.id, agentId, workId: task.id, projectId: project.id,
      conversationId: talk.conversationId!, prompt: `Task #${task.number}: ${title}`, clientRunId: randomUUID() }));
    assert.ok(started.started, JSON.stringify(started));
    await giveToAgent(task.id, agentId);
    return { task: await readTask(task.id), run: started.run };
  }
  const runRow = async (id: string) => (await pool.query('SELECT status, end_reason, stop_requested_by FROM personal_runs WHERE id = $1', [id])).rows[0] as
    { status: string; end_reason: string | null; stop_requested_by: string | null };
  const agentState = async (someone: Person, id: string) => expectStatus(await someone.browser.request('GET', taskAgentPath(id)), 200) as TaskAgentState;

  test('B1: a burst of assignments with several drains at once loses none and fails no request', async () => {
    // Two more drains beside the two API replicas, on the same events; the people keep creating tasks meanwhile.
    const extra = [createAgentTaskDrain(db, queue.factory, {}), createAgentTaskDrain(db, queue.factory, {})];
    const burst = Promise.all(Array.from({ length: 8 }, (_, index) => createTask(kai, `Burst ${index}`, { kind: 'agent', id: agents.kai! })));
    const meanwhile = Promise.all(Array.from({ length: 6 }, (_, index) => createTask(maja, `Meanwhile ${index}`, null)));
    const [assigned, others] = await Promise.all([burst, meanwhile]);
    assert.equal(others.length, 6, 'every task a person created meanwhile was created: none answered 500');
    await Promise.all(extra.map((drain) => drain.drain()));
    for (const task of assigned) {
      await settled(task.id);
      const now = await readTask(task.id);
      assert.equal(now.owners[0]?.kind, 'human', `${task.title} is back with Kai`);
      const talk = expectStatus(await ada.browser.request('GET', taskDiscussionPath(task.id)), 200) as TaskDiscussion;
      assert.deepEqual([...new Set([talk.root, ...talk.messages].filter(Boolean).map((message) => message!.body))], ['I can\'t start: AI is switched off on this Flux.'],
        `${task.title}: Kai's agent took it and said why it could not start, not silently lost`);
    }
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM agent_task_events WHERE handled_at IS NULL AND attempts >= 5`)).rows[0].n, 0, 'no event was given up');
  });

  test('a task stays To do while its agent waits and is Doing when the run starts', async () => {
    const { task, run } = await heldByAgent(kai, agents.kai!, 'Waits for room');
    assert.equal(task.status, 'open');
    await pool.query(`UPDATE personal_runs SET status = 'reading' WHERE id = $1`, [run.id]);
    await waitFor(async () => (await readTask(task.id)).status === 'in_progress', 'the task to be Doing');
    assert.equal((await readTask(task.id)).owners[0]?.id, agents.kai, 'and still the agent\'s');
  });

  test('taking a task back while its agent works stops the run, and the line does not claim a hand-back', async () => {
    const { task, run } = await heldByAgent(kai, agents.kai!, 'Taken back while it works');
    const current = await readTask(task.id);
    expectStatus(await kai.browser.request('PATCH', workItemPath(task.id), { body: { owners: [{ kind: 'human', id: kai.id }] }, headers: { 'if-match': `"${current.version}"` } }), 200);
    const stopped = await waitFor(async () => { const row = await runRow(run.id); return row.status === 'stopped' ? row : null; }, 'the run to stop');
    assert.equal(stopped.stop_requested_by, kai.id, 'by the person who took the task back');
    const state = await agentState(kai, task.id);
    assert.deepEqual([state.line, state.text], ['stopped', 'Stopped by you · the task is back with you']);
    // Even a run that finished before the take-back is not "Back with you to check": the agent never handed the task back.
    await pool.query(`UPDATE personal_runs SET status = 'completed', end_reason = NULL, completed_at = now(), stop_requested_by = NULL, committed_at = now(), answer_body = 'Done' WHERE id = $1`, [run.id]);
    assert.equal((await agentState(kai, task.id)).line, null);
  });

  test('B2: AI turned off while the agent worked: the owner is told in the task, and the task is back with them', async () => {
    const space = await createProject(ada, ws.id, 'Rain barrel monitor two', 'workspace');
    const { task, run } = await heldByAgent(kai, agents.kai!, 'Working when AI went off', space);
    await setSpaceAi(space.id, 'blocked');
    // What the turn-off sweep does to a run in flight.
    await pool.query(`UPDATE personal_runs SET status = 'stopped', stopped_at_stage = 'before_read', end_reason = 'ai_off', cost_state = 'released', charged_micros = 0, completed_at = now() WHERE id = $1`, [run.id]);
    await waitFor(async () => (await readTask(task.id)).owners[0]?.kind === 'human', 'the task to come back to Kai');
    const state = await agentState(kai, task.id);
    assert.deepEqual([state.line, state.text], ['stopped', 'Stopped: AI was turned off in this space · the task is back with you']);
    const kaiName = (await pool.query('SELECT name FROM auth_users WHERE id = $1', [kai.id])).rows[0].name as string;
    assert.equal((await agentState(ada, task.id)).text, `Stopped: AI was turned off in this space · the task is back with ${kaiName}`, 'everyone who reads the task sees the same line');
  });

  const eventNow = (workId: string, kind: string) => eventNowOf(pool, { workId, kind });
  // The hand-back removes the agent's owner row (#1669): a fault on that table is one on its DELETE.
  const withFault = (name: string, table: string, when: string, body: string, run: () => Promise<void>) =>
    faultOf(pool, { name, table, when, body, ...(table === 'project_work_owners' ? { on: 'DELETE' as const } : {}) }, run);
  const agentLines = async (workId: string) => {
    const talk = expectStatus(await ada.browser.request('GET', taskDiscussionPath(workId)), 200) as TaskDiscussion;
    return [talk.root, ...talk.messages].filter((message) => message && message.authorId === null).map((message) => message!.body);
  };

  test('an event that fails every time is not silent: the owner reads it in the task and has the task back; a give-up that fails is tried again', async () => {
    const { task, run } = await heldByAgent(lee, agents.lee!, 'Cannot be marked Doing');
    const seen = new Set<number>();
    // A fault in the database for this one task: it cannot be set to Doing, so every drain fails the `started` event the same way. A second
    // one refuses the hand-back until the event has had seven tries, so the give-up itself fails twice before it works.
    const after = `${task.id.replace(/-/g, '')}`;
    await withFault(`atk_doing_${after}`, 'project_work_items', `OLD.id = '${task.id}' AND NEW.status = 'in_progress'`, `RAISE EXCEPTION 'injected fault';`, () =>
      withFault(`atk_back_${after}`, 'project_work_owners', `OLD.work_id = '${task.id}' AND OLD.agent_id IS NOT NULL`,
        `IF coalesce((SELECT max(attempts) FROM agent_task_events WHERE work_id = OLD.work_id AND kind = 'started' AND handled_at IS NULL), 99) < 7 THEN RAISE EXCEPTION 'injected fault'; END IF;`, async () => {
          await pool.query(`UPDATE personal_runs SET status = 'reading' WHERE id = $1`, [run.id]);
          const given = await waitFor(async () => {
            const row = await eventNow(task.id, 'started');
            if (!row.handled_at) seen.add(row.attempts);
            return row.handled_at ? row : null;
          }, 'the event to be given up', 60_000);
          assert.equal(given.attempts, 7, 'five tries, then the give-up, which failed twice and worked the third time');
          assert.ok([...seen].some((attempts) => attempts >= 5), `the event stayed, unhandled, while its give-up failed (saw ${[...seen].join(', ')})`);
        }));
    const back = await waitFor(async () => { const now = await readTask(task.id); return now.owners[0]?.kind === 'human' ? now : null; }, 'the task to come back to Lee');
    assert.equal(back.owners[0]?.id, lee.id);
    assert.deepEqual(await agentLines(task.id), ['I couldn\'t take care of this. It\'s back with you.'], 'the agent says it in the task, once');
    assert.equal((await waitFor(async () => { const row = await runRow(run.id); return row.status === 'stopped' ? row : null; }, 'the run to stop')).stop_requested_by, lee.id, 'and its run does not go on for a task that is no longer its own');
  });

  test('P2: a released event that gives up still stops the run, though the task is back with its owner, and says nothing false', async () => {
    const { task, run } = await heldByAgent(lee, agents.lee!, 'Taken back, and the stop fails');
    // The fault below lets the stop through once an unhandled release of this task has had five tries, and the release does nothing at all
    // when its run has left flight meanwhile (`released` stops only runs that are going). Either would hand the release over after fewer
    // than five tries, so the run must be going now, and a failure says what the run and the event looked like (#975).
    assert.equal((await runRow(run.id)).status, 'queued', 'the run is going when the task is taken back');
    // The run cannot be stopped until the event has had its five tries (a fault in the database for this one run).
    await withFault(`atk_stop_${run.id.replace(/-/g, '')}`, 'personal_runs', `OLD.id = '${run.id}' AND NEW.status = 'stopped'`,
      `IF coalesce((SELECT max(attempts) FROM agent_task_events WHERE work_id = '${task.id}' AND kind = 'released' AND handled_at IS NULL), 99) < 5 THEN RAISE EXCEPTION 'injected fault'; END IF;`, async () => {
        const current = await readTask(task.id);
        expectStatus(await lee.browser.request('PATCH', workItemPath(task.id), { body: { owners: [{ kind: 'human', id: lee.id }] }, headers: { 'if-match': `"${current.version}"` } }), 200);
        const given = await waitFor(async () => { const row = await eventNow(task.id, 'released'); return row.handled_at ? row : null; }, 'the release to be given up', 60_000);
        assert.equal(given.attempts, 5, `five tries, then the give-up (the run is ${JSON.stringify(await runRow(run.id))}, the event ${JSON.stringify(given)})`);
      });
    const stopped = await waitFor(async () => { const row = await runRow(run.id); return row.status === 'stopped' ? row : null; }, 'the run to stop');
    assert.equal(stopped.stop_requested_by, lee.id, 'stopped as the person who took the task back');
    assert.deepEqual(await agentLines(task.id), [], 'nothing is said: the person took it, and the line "still with you" would be false');
    assert.equal((await readTask(task.id)).owners[0]?.id, lee.id);
  });

  test('a retry that is waiting is found without another notification (a drain sets its timer from the database)', async () => {
    const { task, run } = await heldByAgent(lee, agents.lee!, 'Waits for its time');
    await pool.query(`INSERT INTO agent_task_events (kind, work_id, run_id, next_try_at) VALUES ('started', $1, $2, now() + interval '3 seconds')`, [task.id, run.id]);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal((await readTask(task.id)).status, 'open', 'not before its time');
    await waitFor(async () => (await readTask(task.id)).status === 'in_progress', 'the task to be Doing when the event is due', 20_000);
  });

  test('an event another replica handled is not counted as failed, so it is never given up', async () => {
    const { task, run } = await heldByAgent(lee, agents.lee!, 'Handled meanwhile');
    const { rows: [event] } = await pool.query(`INSERT INTO agent_task_events (kind, work_id, run_id, next_try_at, handled_at) VALUES ('started', $1, $2, now() + interval '1 hour', now()) RETURNING id`, [task.id, run.id]);
    assert.equal(await agentTaskRows(db).failed(event.id), null);
    assert.equal((await pool.query(`SELECT attempts FROM agent_task_events WHERE id = $1`, [event.id])).rows[0].attempts, 0);
    const open = (await pool.query(`INSERT INTO agent_task_events (kind, work_id, run_id, next_try_at) VALUES ('started', $1, $2, now() + interval '1 hour') RETURNING id`, [task.id, run.id])).rows[0];
    assert.deepEqual(await agentTaskRows(db).failed(open.id), { attempts: 1, waitSeconds: 1 });
    await pool.query(`DELETE FROM agent_task_events WHERE id = $1`, [open.id]);
  });

  test('#938: a release stops only the runs that were going when the task was taken away, not a later assignment\'s', async () => {
    const earlier = await heldByAgent(lee, agents.lee!, 'Taken back long ago');
    const later = await heldByAgent(lee, agents.lee!, 'Taken back just now');
    // A retried release of an old take-back (its event is an hour old) meets a run made since: that run is a later assignment's.
    await pool.query(`INSERT INTO agent_task_events (kind, work_id, owner_agent_id, by_kind, by_id, created_at) VALUES ('released', $1, $2, 'human', $3, now() - interval '1 hour')`, [earlier.task.id, agents.lee, lee.id]);
    await waitFor(async () => (await pool.query(`SELECT 1 FROM agent_task_events WHERE work_id = $1 AND kind = 'released' AND handled_at IS NOT NULL`, [earlier.task.id])).rowCount === 1, 'the old release to be handled');
    assert.equal((await runRow(earlier.run.id)).status, 'queued', 'the later run was not stopped by it');
    // A release made after the run began stops it, as before.
    await pool.query(`INSERT INTO agent_task_events (kind, work_id, owner_agent_id, by_kind, by_id, created_at) VALUES ('released', $1, $2, 'human', $3, now() + interval '1 minute')`, [later.task.id, agents.lee, lee.id]);
    const stopped = await waitFor(async () => { const row = await runRow(later.run.id); return row.status === 'stopped' ? row : null; }, 'the run to stop');
    assert.equal(stopped.stop_requested_by, lee.id);
    await pool.query(`UPDATE personal_runs SET status = 'stopped', completed_at = now() WHERE id = $1`, [earlier.run.id]);
  });

  test('#938: a give-up that fails every time is tried a bounded number of times, and the event is left with its count', async () => {
    const { task, run } = await heldByAgent(lee, agents.lee!, 'Cannot be given back');
    // The run ends first, and what its end does is done before the faults go in. A run left queued is failed by the worker some time
    // later (this composition has no provider), and its report ("I couldn't finish this.") would be a line in the thread that this
    // test counts; a run that has ended cannot do that. The task is then held by the agent again, as the faults need it.
    await pool.query(`UPDATE personal_runs SET status = 'stopped', completed_at = now() WHERE id = $1`, [run.id]);
    await settled(task.id);
    await giveToAgent(task.id, agents.lee);
    const linesBefore = await agentLines(task.id);
    const after = task.id.replace(/-/g, '');
    try {
      await withFault(`atk_doing_${after}`, 'project_work_items', `OLD.id = '${task.id}' AND NEW.status = 'in_progress'`, `RAISE EXCEPTION 'injected fault';`, () =>
        withFault(`atk_back_${after}`, 'project_work_owners', `OLD.work_id = '${task.id}' AND OLD.agent_id IS NOT NULL`, `RAISE EXCEPTION 'injected fault';`, async () => {
          const { rows: [event] } = await pool.query(`INSERT INTO agent_task_events (kind, work_id, run_id) VALUES ('started', $1, $2) RETURNING id`, [task.id, run.id]);
          const left = await waitFor(async () => { const row = await eventNow(task.id, 'started'); return row.attempts >= AGENT_TASK_EVENT_ATTEMPTS + AGENT_TASK_GIVE_UP_ATTEMPTS ? row : null; }, 'the tries to run out', 60_000);
          assert.deepEqual([left.attempts, left.handled_at], [AGENT_TASK_EVENT_ATTEMPTS + AGENT_TASK_GIVE_UP_ATTEMPTS, null], 'five tries, five give-ups, and the count is exact');
          // It is not claimed again, whoever asks: the count stays, and nothing was done to the task.
          for (let i = 0; i < 4; i++) { await eventNow(task.id, 'started'); await new Promise((resolve) => setTimeout(resolve, 300)); }
          const still = (await pool.query(`SELECT attempts, handled_at FROM agent_task_events WHERE id = $1`, [event.id])).rows[0] as { attempts: number; handled_at: Date | null };
          assert.deepEqual([still.attempts, still.handled_at], [left.attempts, null]);
          assert.equal((await readTask(task.id)).owners[0]?.kind, 'agent', 'the task was never given back: the hand-back failed each time');
          assert.deepEqual(await agentLines(task.id), linesBefore, 'and no line was posted, because each give-up rolled back whole');
        }));
    } finally {
      // The event is left unhandled with its count by design; a later run on this stack (B1 counts such events) must not meet it.
      await pool.query('UPDATE agent_task_events SET handled_at = now() WHERE work_id = $1 AND handled_at IS NULL', [task.id]);
    }
  });
});

describe('the state line of an agent on a task (#856)', () => {
  const agent = { id: 'a1', name: 'Planner', owner: { id: 'ada', name: 'Ada' } };
  const run = (extra: Partial<NonNullable<TaskAgentFacts['run']>> = {}): NonNullable<TaskAgentFacts['run']> => ({
    id: 'r1', status: 'dispatching', engine: 'runtime', provider: 'anthropic', endReason: null, resumeAt: null, stopRequestedAt: null, stopRequestedBy: null, planLimitResetsAt: null, ...extra });
  const facts = (extra: Partial<TaskAgentFacts> = {}): TaskAgentFacts => ({
    viewerId: 'ada', viewerIsAdmin: false, task: { ownerUserIds: [], ownerAgentIds: ['a1'], status: 'in_progress' }, agent, run: run(), successor: null, waitingChanges: 0, ...extra });
  const line = (extra?: Partial<TaskAgentFacts>) => { const state = taskAgentState(facts(extra)); return [state.line, state.text]; };

  test('each state says what the agent is doing', () => {
    assert.deepEqual(line({ run: run({ status: 'queued', endReason: 'no_room' }) }), ['waiting_for_room', 'Waiting for room on the server']);
    assert.deepEqual(line(), ['working', 'Working…']);
    assert.deepEqual(line({ waitingChanges: 2, run: run({ status: 'completed' }) }), ['waiting_for_ok', 'Waiting for your OK']);
    assert.deepEqual(line({ viewerId: 'jonas', waitingChanges: 2, run: run({ status: 'completed' }) }), ['waiting_for_ok', 'Waiting for Ada\'s OK']);
    assert.deepEqual(line({ run: run({ status: 'unavailable', endReason: 'plan_limit' }), successor: { resumeAt: new Date('2026-11-07T14:00:00Z') } }), ['paused_by_limit', 'Claude limit reached']);
    assert.deepEqual(line({ run: run({ status: 'provider_failed', endReason: 'unknown' }) }), ['failed', 'Couldn\'t finish']);
    assert.deepEqual(line({ run: run({ status: 'unavailable', endReason: 'gateway_unreachable' }) }), ['failed', 'Flux couldn\'t reach its model gateway'], '#1556: never the provider');
    // Train 37 row 36: a run that waits for the API key's next day says so, never "Working on" or "on it", and the panel adds when and where to raise it.
    const waiting = taskAgentState(facts({ run: run({ status: 'queued', engine: 'server', endReason: 'budget', resumeAt: new Date('2026-11-18T00:00:00+01:00') }) }));
    assert.deepEqual([waiting.line, waiting.text, waiting.budget, waiting.resumesAt], ['paused_by_limit', 'Waiting: today’s AI budget is used up', true, '2026-11-17T23:00:00.000Z']);
    assert.equal(taskAgentState(facts({ viewerId: 'jonas', run: run({ status: 'queued', engine: 'server', endReason: 'budget', resumeAt: new Date('2026-11-18T00:00:00+01:00') }) })).text,
      'Waiting: Ada’s AI budget for today is used up');
    assert.equal(takenWords({ resumeAt: new Date('2026-11-18T00:00:00+01:00'), endReason: 'budget' }), 'Waiting: today’s AI budget is used up, so I’ll start when it starts again.');
    assert.equal(takenWords({ resumeAt: null, endReason: null }), TAKEN_WORDS, 'a run that starts now is on it');
    // Done is the same for every reader (#856, personas-26); only the agent's owner may take it back.
    const doneFor = (viewerId: string) => { const state = taskAgentState(facts({ viewerId, run: run({ status: 'completed' }), task: { ownerUserIds: [], ownerAgentIds: ['a1'], status: 'done' } })); return [state.line, state.text, state.canTakeBack]; };
    assert.deepEqual(doneFor('ada'), ['done', 'Marked done', true]);
    assert.deepEqual(doneFor('jonas'), ['done', 'Marked done', false]);
    assert.deepEqual(line({ run: run({ status: 'completed' }), task: { ownerUserIds: ['ada'], ownerAgentIds: [], status: 'in_progress' }, handedBackByAgent: true }), ['handed_back', 'Back with you to check']);
    assert.deepEqual(line({ run: run({ status: 'completed' }), task: { ownerUserIds: ['ada'], ownerAgentIds: [], status: 'in_progress' }, handedBackByAgent: false }), [null, ''], 'a person who took the task back is not "back with you to check"');
    assert.deepEqual(line({ run: run({ status: 'stopped', endReason: 'ai_off' }), task: { ownerUserIds: ['ada'], ownerAgentIds: [], status: 'in_progress' } }),
      ['stopped', 'Stopped: AI was turned off in this space · the task is back with you'], 'C-17: the owner is told');
    assert.deepEqual(line({ run: run({ status: 'stopped', stopRequestedBy: { id: 'maja', name: 'Maja' } }), task: { ownerUserIds: ['ada'], ownerAgentIds: [], status: 'in_progress' } }),
      ['stopped', 'Stopped by Maja · the task is back with you']);
    // Maja took the task herself: it is not "back with" the agent's owner (#931).
    assert.deepEqual(line({ run: run({ status: 'stopped', stopRequestedBy: { id: 'maja', name: 'Maja' } }), task: { ownerUserIds: ['maja'], ownerAgentIds: [], status: 'in_progress' }, taskOwnerName: 'Maja' }),
      ['stopped', 'Stopped by Maja · the task is with Maja']);
    assert.deepEqual(line({ viewerId: 'maja', run: run({ status: 'stopped', stopRequestedBy: { id: 'maja', name: 'Maja' } }), task: { ownerUserIds: ['maja'], ownerAgentIds: [], status: 'in_progress' }, taskOwnerName: 'Maja' }),
      ['stopped', 'Stopped by you · the task is with you']);
    assert.deepEqual(line({ run: run({ status: 'stopped', stopRequestedBy: { id: 'maja', name: 'Maja' } }), task: { ownerUserIds: [], ownerAgentIds: [], status: 'open' } }),
      ['stopped', 'Stopped by Maja'], 'a task nobody holds is not said to be anywhere');
    assert.deepEqual(line({ run: run({ status: 'stopped', stopRequestedBy: { id: 'maja', name: 'Maja' } }) }),
      ['stopped', 'Stopped by Maja · the task is back with you'], 'while the agent still holds it, the hand-back is the next step');
  });

  test('round 15 ai P2-1: a run the key\'s budget stopped part way says the budget, never "Couldn\'t finish"', () => {
    const budget = (viewerId: string) => taskAgentState(facts({ viewerId, run: run({ status: 'cap_reached', engine: 'runtime', endReason: 'budget' }) }));
    const own = budget('ada');
    assert.deepEqual([own.line, own.text, own.budget, own.canTryAgain, own.canTakeBack], ['failed', 'Stopped: not enough of today’s AI budget was left', true, true, true]);
    const other = budget('jonas');
    assert.deepEqual([other.text, other.canTryAgain], ['Stopped: not enough of Ada’s AI budget for today was left', false]);
  });

  test('Stop is the owner\'s or a space admin\'s; Try again and Take it back are the owner\'s', () => {
    const working = (extra: Partial<TaskAgentFacts>) => taskAgentState(facts(extra));
    assert.equal(working({}).canStop, true);
    assert.equal(working({ viewerId: 'jonas' }).canStop, false);
    assert.equal(working({ viewerId: 'maja', viewerIsAdmin: true }).canStop, true);
    const failed = working({ run: run({ status: 'provider_failed', endReason: 'crashed' }) });
    assert.deepEqual([failed.canTryAgain, failed.canTakeBack], [true, true]);
    const handed = working({ run: run({ status: 'completed' }), task: { ownerUserIds: ['ada'], ownerAgentIds: [], status: 'in_progress' }, handedBackByAgent: true });
    assert.deepEqual([handed.line, handed.canMarkDone], ['handed_back', true], 'the owner closes it from the line');
    assert.equal(taskAgentState(facts({ viewerId: 'jonas', run: run({ status: 'completed' }), task: { ownerUserIds: ['ada'], ownerAgentIds: [], status: 'in_progress' }, handedBackByAgent: true })).canMarkDone, false);
    const others = working({ viewerId: 'jonas', run: run({ status: 'provider_failed', endReason: 'crashed' }) });
    assert.deepEqual([others.canTryAgain, others.canTakeBack, others.canStop], [false, false, false]);
  });

  test('one assignment names one run', () => {
    assert.equal(taskRunClientId('e1'), taskRunClientId('e1'));
    assert.notEqual(taskRunClientId('e1'), taskRunClientId('e2'));
    assert.match(taskRunClientId('e1'), /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
