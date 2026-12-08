import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import WebSocket from 'ws';
import {
  AGENT_RUNTIME_BINDING_PATH, AGENT_RUNTIME_CONSOLE_PATH, AGENT_RUNTIME_PATH, AGENT_RUNTIME_SIGN_OUT_PATH, assistantRunPath,
  conversationAssistantRunsPath, MY_AGENTS_PATH, myAgentPath, PERSONAL_ASSISTANT_PATH, type AgentRuntimeConsoleServerMessage, type AgentRuntimeStatus, type AssistantRun, type PersonalAssistantStatus,
} from '@flux/contracts';
import { createDatabase } from '@flux/db';
import { apiUrl, publicOrigin, signIn } from './support/http.js';
import { expectStatus, password, person, type Person } from './support/people.js';
import { pastedLine } from './support/runtime-login.js';

// F-022 T3 (#278): the API side of scripts/check_agent_runtime.sh, against a stack whose runtime profile
// runs with the TEST ONLY fake CLIs. One step per call; owners are kept in /state between steps. Steps
// print KEY=value lines the script reads. The database is read only to name bindings for the script and to
// prove one owner's requests never touch another owner's.

const stateFile = `${process.env.FLUX_TEST_STATE_DIR ?? '/state'}/runtime-live.json`;
type State = Record<string, { email: string; id: string }>;
const load = async (): Promise<State> => JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}')) as State;
const save = async (state: State) => writeFile(stateFile, JSON.stringify(state));
const { pool } = createDatabase(process.env.DATABASE_URL!);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * The one company (F-037): the first account set it up, and a later one joins as a member. `./flux` is no test deployment, so
 * nobody can make a workspace of their own here.
 */
async function company(someone: Person): Promise<{ id: string }> {
  const listed = async (who: Person) => expectStatus(await who.browser.request('GET', '/api/v1/workspaces'), 200) as { id: string; role: string }[];
  const [own] = await listed(someone);
  if (own) return own;
  for (const label of Object.keys(await load())) {
    const known = await owner(label);
    const [ws] = await listed(known);
    if (ws?.role === 'owner') {
      expectStatus(await known.browser.request('POST', `/api/v1/workspaces/${ws.id}/members`, { body: { email: someone.email, role: 'member' } }), 201);
      return ws;
    }
  }
  throw new Error('no account owns the company');
}

async function owner(label: string): Promise<Person> {
  const state = await load();
  const known = state[label];
  if (known) {
    const { browser, response } = await signIn(known.email, password);
    assert.equal(response.status, 200, `${label} signs in`);
    return { id: known.id, email: known.email, browser };
  }
  const created = await person(`Runtime ${label}`);
  state[label] = { email: created.email, id: created.id };
  await save(state);
  return created;
}

const status = async (someone: Person) => expectStatus(await someone.browser.request('GET', AGENT_RUNTIME_PATH), 200) as AgentRuntimeStatus;

async function until<T>(what: string, read: () => Promise<T>, ok: (value: T) => boolean, seconds = 90): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  let value = await read();
  while (!ok(value)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await sleep(500);
    value = await read();
  }
  return value;
}

async function bindingOf(id: string) {
  const { rows } = await pool.query<{ id: string; slot: string; state: string }>(`SELECT id, slot, state FROM agent_runtime_bindings WHERE owner_user_id = $1 AND state <> 'released'`, [id]);
  return rows[0] ?? null;
}
const slotRow = async (slot: string) => (await pool.query<{ state: string; boot_id: string | null }>('SELECT state, boot_id FROM agent_runtime_slots WHERE slot = $1', [slot])).rows[0];
const readySlots = async () => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM agent_runtime_slots WHERE state = 'ready'`)).rows[0]!.n;

async function bind(label: string) {
  const someone = await owner(label);
  const answer = await someone.browser.request('POST', AGENT_RUNTIME_BINDING_PATH);
  assert.equal(answer.status, 200, `${label} binds: ${answer.text}`);
  assert.equal((answer.json as AgentRuntimeStatus).binding?.state, 'active');
  const binding = (await bindingOf(someone.id))!;
  console.log(`SLOT=${binding.slot}`);
  console.log(`BINDING=${binding.id}`);
  return { someone, binding };
}

// --- T4 (#279): the sign-in console through the API container, runtime-manager and a real slot.
const PROMPT = 'Paste code here if prompted > ';
type ConsoleRun = { messages: AgentRuntimeConsoleServerMessage[]; output: string; raw: string; code: number };

async function ticket(someone: Person, method: string, client: 'claude_code' | 'codex' = 'claude_code') {
  return (expectStatus(await someone.browser.request('POST', AGENT_RUNTIME_CONSOLE_PATH, { body: { client, method } }), 200) as { ticket: string }).ticket;
}

/** One console: attach with `ticketValue`, then type `input` at the prompt (or leave at the prompt). */
function runConsole(someone: Person, ticketValue: string, input: string | null): Promise<ConsoleRun> {
  const socket = new WebSocket(`${apiUrl.replace(/^http/, 'ws')}${AGENT_RUNTIME_CONSOLE_PATH}`, { headers: { origin: publicOrigin, cookie: someone.browser.cookieHeader() } });
  const run: ConsoleRun = { messages: [], output: '', raw: '', code: 0 };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.terminate(); reject(new Error(`console timed out: ${JSON.stringify(run.messages)}`)); }, 30_000);
    socket.on('open', () => socket.send(JSON.stringify({ t: 'attach', ticket: ticketValue, cols: 60, rows: 20 })));
    let typed = false;
    socket.on('message', (data, binary) => {
      run.raw += data.toString();
      if (!binary) { run.messages.push(JSON.parse(data.toString()) as AgentRuntimeConsoleServerMessage); return; }
      run.output += data.toString();
      if (!typed && run.output.includes(PROMPT)) {
        typed = true;
        if (input === null) socket.close(1000, 'left');
        else socket.send(JSON.stringify({ t: 'in', d: pastedLine(run.output, input) }));
      }
    });
    socket.on('close', (code) => { clearTimeout(timer); run.code = code; resolve(run); });
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

/** Every table of the database, searched for each value (the seeded-secret scan). */
async function databaseHolds(values: string[]): Promise<string[]> {
  const { rows: tables } = await pool.query<{ schema: string; name: string }>(`SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
    WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`);
  const found: string[] = [];
  for (const { schema, name } of tables) {
    for (const value of values) {
      const { rows } = await pool.query<{ found: boolean }>(`SELECT EXISTS (SELECT 1 FROM "${schema}"."${name}" x WHERE x::text LIKE $1) AS found`, [`%${value}%`]);
      if (rows[0]!.found) found.push(`${schema}.${name}`);
    }
  }
  return found;
}

const steps: Record<string, (...args: string[]) => Promise<void>> = {
  /** The owner's slot for the console, bound by asking for a ticket. */
  async 'console-bind'(label) {
    const someone = await owner(label!);
    await ticket(someone, 'claude_account');
    const binding = (await bindingOf(someone.id))!;
    console.log(`SLOT=${binding.slot}`);
    console.log(`BINDING=${binding.id}`);
  },
  /** A whole sign-in: the CLI's URL, the pasted code, then signed in from its status only; nothing secret anywhere. */
  async 'console-sign-in'(label, method, code, secret) {
    const someone = await owner(label!);
    const run = await runConsole(someone, await ticket(someone, method!), code!);
    const host = method === 'console' ? 'https://platform.claude.com/oauth/authorize?' : 'https://claude.com/cai/oauth/authorize?';
    assert.ok(run.output.includes(`\u001b]8;;${host}`), 'the CLI\'s URL is shown');
    const done = run.messages.at(-1);
    assert.ok(done?.t === 'done' && done.signedIn, JSON.stringify(run.messages));
    assert.equal(run.code, 1000);
    const answer = await status(someone);
    assert.equal(answer.connections.claude_code?.state, 'signed_in');
    const seen = `${run.raw}${JSON.stringify(answer)}`;
    assert.ok(!seen.includes(secret!), 'a frame or an API answer holds the login');
    assert.ok(run.raw.includes(code!), 'control: the code the owner typed is echoed by the CLI');
    assert.deepEqual(await databaseHolds([secret!, code!]), [], 'the database holds the login or the code');
    console.log(`SIGNED_IN=${done.signedIn}`);
    console.log(`ACCOUNT=${answer.connections.claude_code?.accountLabel ?? ''}`);
    console.log(`PAYER=${answer.connections.claude_code?.payer ?? ''}`);
  },
  async 'console-sign-out'(label) {
    const someone = await owner(label!);
    const answer = expectStatus(await someone.browser.request('POST', AGENT_RUNTIME_SIGN_OUT_PATH, { body: { client: 'claude_code' } }), 200) as AgentRuntimeStatus;
    assert.equal(answer.connections.claude_code?.state, 'signed_out');
    console.log(`SIGN_OUT_FAILED=${answer.connections.claude_code?.signOut?.failed}`);
  },
  /** Another member's session cannot attach to an owner's console. */
  async 'console-cross'(ownerLabel, otherLabel) {
    const someone = await owner(ownerLabel!);
    const other = await owner(otherLabel!);
    const run = await runConsole(other, await ticket(someone, 'sso'), null);
    assert.equal(run.code, 4403);
    assert.deepEqual(run.messages, [{ t: 'error', code: 'refused' }]);
    assert.equal(run.output, '');
    console.log('CROSS=refused');
  },
  /** Disconnect retains an unknown claim until a full release of that person, then a fresh binding. */
  async 'console-leave'(label) {
    const someone = await owner(label!);
    const issued = await ticket(someone, 'claude_account');
    const before = (await bindingOf(someone.id))!;
    const left = await runConsole(someone, issued, null);
    assert.ok(left.output.includes(PROMPT));
    const immediate = await someone.browser.request('POST', AGENT_RUNTIME_CONSOLE_PATH, { body: { client: 'claude_code', method: 'console' } });
    if (immediate.status === 200) {
      // A fast worker may already have recovered it; success must name a genuinely new binding.
      assert.notEqual((await bindingOf(someone.id))?.id, before.id, 'never admit another console on the uncertain binding');
    } else assert.ok([409, 503].includes(immediate.status), immediate.text);
    await until('confirmed full cleanup', async () => (await pool.query<{ state: string }>('SELECT state FROM agent_runtime_bindings WHERE id = $1', [before.id])).rows[0]?.state,
      (state) => state === 'released');
    const freshTicket = await ticket(someone, 'console');
    const fresh = (await bindingOf(someone.id))!;
    assert.notEqual(fresh.id, before.id);
    assert.equal((await pool.query('SELECT state FROM agent_runtime_bindings WHERE id=$1', [before.id])).rows[0].state, 'released');
    const next = await runConsole(someone, freshTicket, 'fake-code-recovery-control');
    assert.ok(next.output.includes(PROMPT), JSON.stringify(next.messages));
    const done = next.messages.at(-1);
    assert.ok(done?.t === 'done' && done.disposition === 'accepted' && done.signedIn);
    console.log('LEFT=yes');
    console.log('RECOVERY=fresh-binding');
  },
  /** No request accepts a setup-token, auth.json, session or API key. */
  async 'console-no-fields'(label) {
    const someone = await owner(label!);
    for (const extra of [{ setupToken: 'sk-ant-oat01-x' }, { apiKey: 'sk-ant-api03-x' }, { authJson: '{}' }, { sessionKey: 'x' }]) {
      expectStatus(await someone.browser.request('POST', AGENT_RUNTIME_CONSOLE_PATH, { body: { client: 'claude_code', method: 'sso', ...extra } }), 400);
      expectStatus(await someone.browser.request('POST', AGENT_RUNTIME_SIGN_OUT_PATH, { body: { client: 'claude_code', ...extra } }), 400);
    }
    console.log('FIELDS=refused');
  },
  /** Switch off: the API reports the feature disabled. */
  async off() {
    const someone = await owner(`off-${randomUUID().slice(0, 6)}`);
    const off = await status(someone);
    assert.equal(off.enabled, false);
    assert.equal(off.pool, 'off');
    expectStatus(await someone.browser.request('POST', AGENT_RUNTIME_BINDING_PATH), 409);
    console.log('OFF=reported');
  },
  /** Waits until `count` runtimes are ready (the worker saw them through runtime-manager). */
  async 'wait-ready'(count) {
    const n = Number(count);
    await until(`${n} ready slots`, readySlots, (ready) => ready >= n, 180);
    const someone = await owner('watcher');
    const on = await status(someone);
    assert.equal(on.enabled, true);
    assert.deepEqual(on.clients, { claude_code: 'available', codex: 'available', antigravity: 'off' });
    assert.equal(on.commercialTerms?.agreedOn, '2026-10-05', 'the Commercial Terms statement is recorded with its date');
    assert.equal(on.pool, 'available');
    console.log(`READY=${await readySlots()}`);
  },
  async bind(label) { await bind(label!); },
  /** Two owners share one runtime; A cannot reach, start, inspect or sign in to B's place by any API input. */
  async 'two-owners'() {
    const a = await bind('A');
    const b = await bind('B');
    assert.equal(a.binding.slot, b.binding.slot, 'one runtime for everyone (#860)');
    assert.notEqual(a.binding.id, b.binding.id, 'each with their own place');
    const before = await pool.query('SELECT id, slot, state, owner_user_id FROM agent_runtime_bindings ORDER BY id');
    const attempts: [string, string, unknown][] = [
      ['POST', AGENT_RUNTIME_BINDING_PATH, { slot: b.binding.slot }], ['POST', AGENT_RUNTIME_BINDING_PATH, { bindingId: b.binding.id }],
      ['POST', AGENT_RUNTIME_BINDING_PATH, { ownerId: b.someone.id }], ['POST', AGENT_RUNTIME_BINDING_PATH, { owner: b.someone.email }],
      ['DELETE', AGENT_RUNTIME_BINDING_PATH, { bindingId: b.binding.id }], ['GET', `${AGENT_RUNTIME_PATH}?slot=${b.binding.slot}`, undefined],
      ['GET', `${AGENT_RUNTIME_PATH}?ownerId=${b.someone.id}`, undefined], ['POST', `${AGENT_RUNTIME_BINDING_PATH}?slot=${b.binding.slot}`, undefined],
      ['GET', `${AGENT_RUNTIME_BINDING_PATH}/${b.binding.id}`, undefined], ['POST', `/api/v1/agent-runtime/slots/${b.binding.slot}/login`, { client: 'claude_code', method: 'sso' }],
      ['POST', `/api/v1/agent-runtime/slots/${b.binding.slot}/status`, {}], ['GET', `/api/v1/agent-runtime/${b.binding.slot}`, undefined],
      ['POST', '/api/v1/agent-runtime/login', { slot: b.binding.slot, client: 'claude_code', method: 'sso' }],
    ];
    for (const [method, path, body] of attempts) {
      const answer = await a.someone.browser.request(method, path, body === undefined ? {} : { body });
      assert.ok([400, 404].includes(answer.status), `${method} ${path} answered ${answer.status}`);
    }
    // The headers a caller might try are ignored: A's own requests act on A only.
    const own = await a.someone.browser.request('POST', AGENT_RUNTIME_BINDING_PATH, { headers: { 'x-flux-slot': b.binding.slot, 'x-flux-owner': b.someone.id } });
    assert.equal(own.status, 200);
    assert.equal((await bindingOf(a.someone.id))!.slot, a.binding.slot);
    const after = await pool.query('SELECT id, slot, state, owner_user_id FROM agent_runtime_bindings ORDER BY id');
    assert.deepEqual(after.rows, before.rows, 'no binding changed');
    const bView = await status(b.someone);
    assert.equal(bView.binding?.state, 'active');
    console.log(`A_SLOT=${a.binding.slot}`);
    console.log(`B_SLOT=${b.binding.slot}`);
  },
  /** There is no fixed number of people: however many have a place, the next one gets theirs. */
  async 'room-for-everyone'(label) {
    const someone = await owner(label!);
    const available = await status(someone);
    assert.equal(available.pool, 'available');
    assert.equal(available.binding, null);
    expectStatus(await someone.browser.request('POST', AGENT_RUNTIME_BINDING_PATH), 200);
    console.log('PLACES=open');
  },
  /** The e-mail of an owner, for the operator's `./flux runtime release`. */
  async 'email-of'(label) { console.log(`EMAIL=${(await owner(label!)).email}`); },
  /** Prints the owner's runtime and binding for the script. */
  async 'slot-of'(label) {
    const binding = await bindingOf((await owner(label!)).id);
    console.log(`SLOT=${binding?.slot ?? ''}`);
    console.log(`BINDING=${binding?.id ?? ''}`);
    console.log(`STATE=${binding?.state ?? ''}`);
  },
  async boot(slot) { console.log(`BOOT=${(await slotRow(slot!))?.boot_id ?? ''}`); },
  /** Remove runtime: wait for the release to finish; the runtime goes on, on the same boot (#860). */
  async remove(label, slot, bootBefore) {
    const someone = await owner(label!);
    assert.equal((await someone.browser.request('DELETE', AGENT_RUNTIME_BINDING_PATH)).status, 202);
    const released = await until(`${label}'s release`, () => status(someone), (view) => view.binding === null && view.lastRelease?.reason === 'owner');
    const row = await slotRow(slot!);
    assert.deepEqual([row?.state, row?.boot_id], ['ready', bootBefore]);
    console.log(`SIGN_OUT_FAILED=${released.lastRelease!.signOutFailed}`);
  },
  async 'expect-slot-state'(slot, state) {
    await until(`${slot} ${state}`, () => slotRow(slot!), (value) => value?.state === state, 120);
    console.log(`SLOT_STATE=${state}`);
  },
  async 'expect-release'(label, reason) {
    const someone = await owner(label!);
    const view = await until(`${label} released (${reason})`, () => status(someone), (value) => value.binding === null && value.lastRelease?.reason === reason, 120);
    console.log(`RELEASED=${view.lastRelease!.reason}`);
  },
  async 'expect-binding'(label, state) {
    const someone = await owner(label!);
    const view = await until(`${label} ${state}`, () => status(someone), (value) => value.binding?.state === state, 120);
    console.log(`BINDING_STATE=${view.binding!.state}`);
  },
  /** Seeded-secret absence: the fake login's marker never reaches the database. */
  /**
   * T5 (#280): the owner (signed in to the fake Claude Code) turns the assistant on with Claude Code and asks
   * in a project conversation. The real worker runs the CLI under their own user id; it reads Flux through
   * runtime-egress's /mcp forwarder with the run token, and its answer is committed for the conversation.
   */
  async 'runtime-run'(label) {
    const someone = await owner(label!);
    const ws = await company(someone);
    const project = expectStatus(await someone.browser.request('POST', `/api/v1/workspaces/${ws.id}/projects`, { body: { name: 'Lamp sensor', visibility: 'restricted' } }), 201) as { id: string };
    const thread = expectStatus(await someone.browser.request('POST', `/api/v1/projects/${project.id}/conversations`,
      { body: { body: 'Camera fails below 5 lux', clientMessageId: randomUUID() } }), 201) as { id: string };
    const agent = expectStatus(await someone.browser.request('POST', `/api/v1/workspaces/${ws.id}/agents`, { body: { name: 'My assistant', owner: 'self' } }), 201) as { id: string };
    const assistant = await someone.browser.request('GET', PERSONAL_ASSISTANT_PATH);
    assert.equal((assistant.json as PersonalAssistantStatus).setup.runtime.state, 'signed_in', 'the API sees the owner signed in to Claude Code');
    const enabled = await someone.browser.request('POST', MY_AGENTS_PATH, { body: { agentId: agent.id, connection: 'claude_plan', model: 'sonnet' } });
    assert.equal(enabled.status, 201, enabled.text);
    const started = expectStatus(await someone.browser.request('POST', conversationAssistantRunsPath(thread.id),
      { body: { clientRunId: randomUUID(), kind: 'ask', prompt: 'Which projects can you see?' } }), 202) as AssistantRun;
    assert.equal(started.engine, 'runtime');
    const run = await until('the run to end', async () => expectStatus(await someone.browser.request('GET', assistantRunPath(started.id)), 200) as AssistantRun,
      (value) => !['queued', 'reading', 'dispatching'].includes(value.status), 120);
    assert.equal(run.status, 'completed', JSON.stringify(run));
    assert.match(run.answer?.body ?? '', /^Done: I read 1 things in this project\.$/);
    console.log(`RUN=${run.id}`);
    console.log(`PROJECT=${project.id}`);
  },
  /**
   * #1437 (RT-5): the same owner asks again; the fake Claude Code runs the commands of the `fake-run.json` the script put in its home through
   * the sandbox shell it was given, as the real CLI's `Bash` does. The run ends completed; the script reads what each command printed.
   */
  async 'sandbox-run'(label) {
    const someone = await owner(label!);
    const ws = await company(someone);
    const project = expectStatus(await someone.browser.request('POST', `/api/v1/workspaces/${ws.id}/projects`, { body: { name: 'Sandbox', visibility: 'restricted' } }), 201) as { id: string };
    const thread = expectStatus(await someone.browser.request('POST', `/api/v1/projects/${project.id}/conversations`,
      { body: { body: 'Make a page', clientMessageId: randomUUID() } }), 201) as { id: string };
    const started = expectStatus(await someone.browser.request('POST', conversationAssistantRunsPath(thread.id),
      { body: { clientRunId: randomUUID(), kind: 'ask', prompt: 'Make a page of the notes.' } }), 202) as AssistantRun;
    const run = await until('the run to end', async () => expectStatus(await someone.browser.request('GET', assistantRunPath(started.id)), 200) as AssistantRun,
      (value) => !['queued', 'reading', 'dispatching'].includes(value.status), 180);
    assert.equal(run.status, 'completed', JSON.stringify(run));
    console.log(`RUN=${run.id}`);
    // #1437: what its flux_attach_file attached, read back as the asker downloads it: the bytes the run made in its scratch.
    const attached = await pool.query<{ id: string; name: string; size: number }>(`SELECT f.id, f.name, f.size FROM assistant_changes c JOIN project_files f ON f.id = c.object_id
      WHERE c.run_id = $1 AND c.operation = 'answer.file.attach' AND c.state = 'applied' ORDER BY c.created_at`, [run.id]);
    for (const file of attached.rows) {
      const bytes = Buffer.from(await (await fetch(new URL(`/api/v1/files/${file.id}`, apiUrl), { headers: { cookie: someone.browser.cookieHeader() } })).arrayBuffer());
      console.log(`ATTACHED=${file.name} ${file.size} ${bytes.subarray(0, 5).toString('latin1')}`);
    }
  },
  /**
   * T6 (#281): ChatGPT's device sign-in through the API's console: the card gets the URL and the code the fake
   * `codex login --device-auth` printed, completion is read from `codex login status`, and neither the code
   * nor the URL reaches the database (AST-1.7).
   */
  async 'codex-sign-in'(label) {
    const someone = await owner(label!);
    const run = await runConsole(someone, await ticket(someone, 'device_code', 'codex'), null);
    const device = run.messages.find((message) => message.t === 'device');
    assert.ok(device && device.t === 'device' && device.url === 'https://auth.openai.com/codex/device' && /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/.test(device.code), JSON.stringify(run.messages));
    assert.ok(run.output.includes(device.code), 'control: the CLI printed the code');
    const done = run.messages.at(-1);
    assert.ok(done?.t === 'done' && done.signedIn, JSON.stringify(run.messages));
    const answer = await status(someone);
    assert.equal(answer.connections.codex?.state, 'signed_in');
    assert.equal(answer.connections.codex?.payer, 'chatgpt_plan');
    assert.deepEqual(await databaseHolds([device.code]), [], 'the database holds the device code');
    console.log(`CODEX_SIGNED_IN=${done.signedIn}`);
  },
  /**
   * T6 (#281): the same owner switches the assistant to Codex, which they signed in to last, and asks. The real worker runs the fake
   * `codex exec --json` under their own user id through runtime-egress's /mcp. A plan assistant's standing is its own CLI's (C-3: an agent's
   * model is its own, nothing switches by itself), so before the switch it is still Claude Code's, though Codex is signed in.
   */
  async 'codex-run'(label) {
    const someone = await owner(label!);
    const before = expectStatus(await someone.browser.request('GET', PERSONAL_ASSISTANT_PATH), 200) as PersonalAssistantStatus;
    assert.deepEqual([before.setup.runtime.state, before.setup.runtime.client, before.setup.runtime.payer], ['signed_in', 'claude_code', 'claude_plan'],
      'the assistant made for the Claude run keeps its own CLI until its owner changes it');
    assert.equal((await status(someone)).connections.codex?.state, 'signed_in', 'Codex is signed in beside it');
    const ws = await company(someone);
    const project = expectStatus(await someone.browser.request('POST', `/api/v1/workspaces/${ws.id}/projects`, { body: { name: 'Lamp sensor', visibility: 'restricted' } }), 201) as { id: string };
    const thread = expectStatus(await someone.browser.request('POST', `/api/v1/projects/${project.id}/conversations`,
      { body: { body: 'Camera fails below 5 lux', clientMessageId: randomUUID() } }), 201) as { id: string };
    // One company, so the assistant keeps the identity of the run before.
    const agents = expectStatus(await someone.browser.request('GET', `/api/v1/workspaces/${ws.id}/agents`), 200) as { id: string; name: string; ownerUserId?: string }[];
    const agent = agents.find((item) => item.name === 'My assistant')!;
    // The agent made for the Claude run changes to the ChatGPT plan (an agent's model is its own); a person without one makes it now.
    const mine = expectStatus(await someone.browser.request('GET', MY_AGENTS_PATH), 200) as { items: { id: string }[] };
    const enabled = mine.items.some((item) => item.id === agent.id)
      ? await someone.browser.request('PATCH', myAgentPath(agent.id), { body: { connection: 'chatgpt_plan', model: 'gpt-6.1-sol' } })
      : await someone.browser.request('POST', MY_AGENTS_PATH, { body: { agentId: agent.id, connection: 'chatgpt_plan', model: 'gpt-6.1-sol' } });
    assert.ok(enabled.status === 200 || enabled.status === 201, enabled.text);
    const after = expectStatus(await someone.browser.request('GET', PERSONAL_ASSISTANT_PATH), 200) as PersonalAssistantStatus;
    assert.deepEqual([after.setup.runtime.state, after.setup.runtime.client, after.setup.runtime.payer], ['signed_in', 'codex', 'chatgpt_plan'], 'now its own CLI is Codex');
    const started = expectStatus(await someone.browser.request('POST', conversationAssistantRunsPath(thread.id),
      { body: { clientRunId: randomUUID(), kind: 'ask', prompt: 'Which projects can you see?' } }), 202) as AssistantRun;
    assert.equal(started.runtimeClient, 'codex');
    const run = await until('the Codex run to end', async () => expectStatus(await someone.browser.request('GET', assistantRunPath(started.id)), 200) as AssistantRun,
      (value) => !['queued', 'reading', 'dispatching'].includes(value.status), 120);
    assert.equal(run.status, 'completed', JSON.stringify(run));
    assert.match(run.answer?.body ?? '', /^Done: I read 1 things in this project\.$/);
    console.log(`CODEX_RUN=${run.id}`);
  },
  async 'no-secret-in-db'(marker) {
    const { rows } = await pool.query<{ found: boolean }>(`SELECT EXISTS (SELECT 1 FROM agent_runtime_connections c WHERE c::text LIKE $1)
      OR EXISTS (SELECT 1 FROM agent_runtime_bindings b WHERE b::text LIKE $1) OR EXISTS (SELECT 1 FROM agent_runtime_slots s WHERE s::text LIKE $1) AS found`, [`%${marker}%`]);
    assert.equal(rows[0]!.found, false);
    console.log('SECRET_IN_DB=no');
  },
};

const [name, ...args] = process.argv.slice(2);
try {
  const step = steps[name ?? ''];
  if (!step) throw new Error(`unknown step ${name}; steps: ${Object.keys(steps).join(', ')}`);
  await step(...args);
} finally {
  await pool.end();
}
