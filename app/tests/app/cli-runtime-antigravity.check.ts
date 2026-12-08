import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import WebSocket from 'ws';
import {
  AGENT_RUNTIME_BINDING_PATH, AGENT_RUNTIME_CHECK_PATH, AGENT_RUNTIME_CONSOLE_PATH, AGENT_RUNTIME_PATH, AGENT_RUNTIME_SIGN_OUT_PATH, assistantRunPath,
  conversationAssistantRunsPath, MY_AGENTS_PATH, type AgentRuntimeConsoleServerMessage, type AgentRuntimeStatus, type AssistantRun,
} from '@flux/contracts';
import { createDatabase } from '@flux/db';
import type { GoogleJournalEntry, GoogleScenario, GoogleStep } from './support/google-mock.js';
import { apiUrl, publicOrigin, signIn } from './support/http.js';
import { addMember, expectStatus, password, person, project as createProject, workspace as createWorkspace, type Person } from './support/people.js';

// TEST ONLY (C-82, #1645): the API side of scripts/check_cli_runtime_antigravity.sh. The stack runs the REAL pinned Antigravity (`agy` 1.5.26) in
// the runtime image against googlemock, an emulation of Google's sign-in and Code Assist services built from the shipped binary
// (support/google-mock.ts); no Google account is involved. Each step drives Flux's API (the console sign-in as the browser does, runs, sign-out)
// and asserts what Flux did and what reached "Google": the run's row, its tools and MCP results, the connection, the emulation's journal. Never
// the model's text. One step per call; people are kept in /state between steps, and steps print KEY=value lines for the script.

const stateFile = `${process.env.FLUX_TEST_STATE_DIR ?? '/state'}/cli-runtime-antigravity.json`;
interface State { people: Record<string, { email: string; id: string }>; workspaceId?: string; projectId?: string; conversationId?: string; agent?: string }
const load = async (): Promise<State> => ({ people: {}, ...JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}')) as Partial<State> });
const save = async (state: State) => writeFile(stateFile, JSON.stringify(state));
const { pool } = createDatabase(process.env.DATABASE_URL!);
const googleUrl = process.env.FLUX_GOOGLE_MOCK_URL ?? 'http://googlemock:8099';
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const CONVERSATION_TEXT = 'Camera fails below 5 lux';
const PAGE = 'http://public.test/read/second';
/** The model id the emulation lists for the account (`fetchAvailableModels`). */
const MODEL = 'gemini-4-neon-medium';

async function owner(label: string): Promise<Person> {
  const state = await load();
  const known = state.people[label];
  if (known) {
    const { browser, response } = await signIn(known.email, password);
    assert.equal(response.status, 200, `${label} signs in`);
    return { id: known.id, email: known.email, browser };
  }
  const created = await person(`AGY ${label}`);
  state.people[label] = { email: created.email, id: created.id };
  await save(state);
  return created;
}

async function until<T>(what: string, read: () => Promise<T>, ok: (value: T) => boolean, seconds = 120): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  let value = await read();
  while (!ok(value)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await sleep(500);
    value = await read();
  }
  return value;
}

async function google(path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${googleUrl}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(response.status, 200, `${path}: ${response.status}`);
  return response.json();
}
const set = (fields: { scenario?: GoogleScenario; steps?: GoogleStep[]; accessLifetimeSeconds?: number; expireAccess?: boolean }) => google('/__google/set', fields);
const journal = async () => ((await google('/__google/journal')) as { journal: GoogleJournalEntry[] }).journal;
const journalSince = async (n: number) => (await journal()).filter((entry) => entry.n > n);
const lastEntry = async () => (await journal()).at(-1)?.n ?? 0;
const modelRequests = (entries: GoogleJournalEntry[]) => entries.filter((entry) => entry.requestType === 'custom_agent' || entry.requestType === 'agent');

const runtimeStatus = async (someone: Person) => expectStatus(await someone.browser.request('GET', AGENT_RUNTIME_PATH), 200) as AgentRuntimeStatus;
interface RunRow { id: string; status: string; engine: string; end_reason: string | null; run_tools: string[]; mcp_result_bytes: number; answer_body: string | null; plan_limit_resets_at: Date | null; model: string; provider: string }
const runRow = async (id: string) => (await pool.query<RunRow>(`SELECT id, status, engine, end_reason, run_tools, mcp_result_bytes, answer_body, plan_limit_resets_at, model, provider
  FROM personal_runs WHERE id = $1`, [id])).rows[0]!;

async function askAi(someone: Person, conversationId: string, prompt: string): Promise<AssistantRun> {
  const started = expectStatus(await someone.browser.request('POST', conversationAssistantRunsPath(conversationId),
    { body: { clientRunId: randomUUID(), kind: 'ask', prompt } }), 202) as AssistantRun;
  assert.equal(started.engine, 'runtime', 'the run goes to the owner\'s own Antigravity in the runtime');
  return until('the run to end', async () => expectStatus(await someone.browser.request('GET', assistantRunPath(started.id)), 200) as AssistantRun,
    (run) => !['queued', 'reading', 'dispatching'].includes(run.status), 240);
}
function print(values: Record<string, unknown>) { for (const [key, value] of Object.entries(values)) console.log(`${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`); }

/**
 * One console attach as the browser does it: the card's link (Google's sign-in page, from the CLI's own output), then the code the person
 * would copy from Google's page after approving, pasted into the CLI's prompt. `code` null: paste nothing until the CLI ends by itself.
 */
function codeSignIn(someone: Person, ticket: string, code: () => Promise<string>): Promise<{ messages: AgentRuntimeConsoleServerMessage[]; output: string; closed: number }> {
  const socket = new WebSocket(`${apiUrl.replace(/^http/, 'ws')}${AGENT_RUNTIME_CONSOLE_PATH}`, { headers: { origin: publicOrigin, cookie: someone.browser.cookieHeader() } });
  const run = { messages: [] as AgentRuntimeConsoleServerMessage[], output: '', closed: 0 };
  let pasted = false;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.terminate(); reject(new Error(`console timed out: ${JSON.stringify(run.messages)}`)); }, 120_000);
    socket.on('open', () => socket.send(JSON.stringify({ t: 'attach', ticket, cols: 100, rows: 30 })));
    socket.on('message', (data, binary) => {
      if (binary) { run.output += data.toString(); return; }
      const message = JSON.parse(data.toString()) as AgentRuntimeConsoleServerMessage;
      run.messages.push(message);
      if (message.t === 'link' && !pasted) {
        pasted = true;
        void code().then((value) => socket.send(JSON.stringify({ t: 'in', d: `${value}\r` }))).catch(reject);
      }
      if (message.t === 'done') socket.close(1000, 'done');
    });
    socket.on('close', (closed) => { clearTimeout(timer); run.closed = closed; resolve(run); });
    socket.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

const steps: Record<string, (...args: string[]) => Promise<void>> = {
  /** The runtime is up with Antigravity, and its supervisor reported to the worker. */
  async 'wait-ready'() {
    await until('a ready runtime', async () => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM agent_runtime_slots WHERE state = 'ready'`)).rows[0]!.n, (n) => n >= 1, 180);
    const watcher = await owner('watcher');
    const on = await runtimeStatus(watcher);
    assert.equal(on.enabled, true);
    assert.equal(on.clients.antigravity, 'available', JSON.stringify(on.clients));
    print({ READY: true, CLIENTS: on.clients });
  },

  /** Gil (Antigravity) and Ida in one company, a space with a conversation, Gil's agent and his place in the runtime. */
  async setup() {
    const gil = await owner('gil');
    const ida = await owner('ida');
    const ws = await createWorkspace(gil, 'Lamp works');
    await addMember(gil, ws.id, ida, 'member');
    const space = await createProject(gil, ws.id, 'Lamp sensor', 'workspace');
    const thread = expectStatus(await gil.browser.request('POST', `/api/v1/projects/${space.id}/conversations`,
      { body: { body: CONVERSATION_TEXT, clientMessageId: randomUUID() } }), 201) as { id: string };
    const agent = (expectStatus(await gil.browser.request('POST', `/api/v1/workspaces/${ws.id}/agents`, { body: { name: 'My assistant', owner: 'self' } }), 201) as { id: string }).id;
    expectStatus(await gil.browser.request('POST', AGENT_RUNTIME_BINDING_PATH), 200);
    const { rows } = await pool.query<{ id: string; slot: string }>(`SELECT id, slot FROM agent_runtime_bindings WHERE owner_user_id = $1 AND state = 'active'`, [gil.id]);
    await save({ ...await load(), workspaceId: ws.id, projectId: space.id, conversationId: thread.id, agent });
    print({ GIL_BINDING: rows[0]!.id, SLOT: rows[0]!.slot });
  },

  /**
   * The sign-in as Settings › AI › Google does it: Flux starts `agy acp --login` in Gil's place, the card gets Google's sign-in link from the
   * CLI's own words, the code Google's page shows is pasted, `agy` exchanges it (with PKCE) and Flux reads its status: "signed in as" a
   * shortened address, paid by the Google AI plan. `badcode`: Google refuses the code. `ineligible`: Google signs the account in but says it
   * may not use Antigravity: the card says so and the login is deleted. `fresh`: an account without a tier is onboarded first.
   */
  async 'sign-in'(scenario = 'ok') {
    const gil = await owner('gil');
    await set({ scenario: scenario as GoogleScenario, accessLifetimeSeconds: 3600 });
    const from = await lastEntry();
    const ticket = (expectStatus(await gil.browser.request('POST', AGENT_RUNTIME_CONSOLE_PATH, { body: { client: 'antigravity', method: 'google_account' } }), 200) as { ticket: string }).ticket;
    const run = await codeSignIn(gil, ticket, async () => ((await google('/__google/code', {})) as { code: string }).code);
    const link = run.messages.find((message) => message.t === 'link');
    assert.ok(link && link.t === 'link', `the card got Google's sign-in link: ${JSON.stringify(run.messages)}`);
    const url = new URL(link.url);
    assert.equal(url.origin, 'https://accounts.google.com');
    for (const name of ['client_id', 'redirect_uri', 'code_challenge', 'scope', 'state']) assert.ok(url.searchParams.get(name), `the link has ${name}`);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const done = run.messages.at(-1);
    assert.ok(done?.t === 'done', JSON.stringify(run.messages));
    const exchange = (await journalSince(from)).find((entry) => entry.kind === 'token_code');
    assert.ok(exchange, 'agy exchanged the pasted code at Google');
    assert.equal(exchange.detail?.pkce, true, 'with its PKCE verifier');
    const view = await runtimeStatus(gil);
    const connection = view.connections.antigravity;
    if (scenario === 'ok' || scenario === 'fresh') {
      assert.equal(done.signedIn, true, JSON.stringify(done));
      assert.equal(connection?.state, 'signed_in');
      assert.equal(connection?.payer, 'google_plan');
      assert.match(connection?.accountLabel ?? '', /^p\*\*\*@example\.test$/, 'signed in as the shortened address');
      if (scenario === 'fresh') assert.ok((await journalSince(from)).some((entry) => entry.kind === 'onboardUser'), 'an account without a tier is onboarded');
      const { agent } = await load();
      const mine = expectStatus(await gil.browser.request('GET', MY_AGENTS_PATH), 200) as { items: { id: string }[] };
      if (!mine.items.some((item) => item.id === agent)) expectStatus(await gil.browser.request('POST', MY_AGENTS_PATH, { body: { agentId: agent, connection: 'google_plan', model: MODEL } }), 201);
      print({ SIGNED_IN: true, ACCOUNT: connection?.accountLabel, PAYER: connection?.payer, METHOD: connection?.authMethod });
      return;
    }
    assert.equal(done.signedIn, false, JSON.stringify(done));
    assert.notEqual(connection?.state, 'signed_in');
    if (scenario === 'ineligible') {
      assert.ok(run.messages.some((message) => message.t === 'problem' && message.problem === 'not_eligible'), `the card says Google refused the account: ${JSON.stringify(run.messages)}`);
      assert.ok((await journalSince(from)).some((entry) => entry.kind === 'loadCodeAssist'), 'agy asked Google whether the account may use it');
    }
    print({ SIGNED_IN: false, SCENARIO: scenario, PROBLEM: run.messages.find((message) => message.t === 'problem') ?? null });
  },

  /**
   * `/ai` on Gil's Google AI plan: the model reads the conversation, creates a task and reads a page through Antigravity's `call_mcp_tool`,
   * which reaches Flux's MCP route with the run token `session/new` gave it in memory. Flux records the tools, the MCP bytes, the change and the
   * web read, and commits the answer. The request Google got offered only the agent definition's tools and the four `agy` always adds.
   */
  async ai() {
    const gil = await owner('gil');
    const { projectId, conversationId } = await load();
    const title = `Check the camera below 5 lux ${randomUUID().slice(0, 6)}`;
    await set({ scenario: 'ok', steps: [
      { tool: 'flux_get_conversation', args: { projectId, id: conversationId } },
      { tool: 'flux_create_task', args: { projectId, clientCommandId: randomUUID(), task: { title } } },
      { tool: 'flux_read_web', args: { url: PAGE } },
      { text: 'Done: I read the thread and the page, and made a task.' },
    ] });
    const from = await lastEntry();
    const run = await askAi(gil, conversationId!, `Summarise this thread, make a task to check the camera, and read ${PAGE}`);
    assert.equal(run.status, 'completed', JSON.stringify(run));
    assert.equal(run.runtimeClient, 'antigravity');
    const row = await runRow(run.id);
    assert.deepEqual([row.engine, row.status, row.end_reason, row.provider], ['runtime', 'completed', null, 'gemini']);
    for (const tool of ['flux_get_conversation', 'flux_create_task', 'flux_read_web']) assert.ok(row.run_tools.includes(tool), `the run token granted ${tool}`);
    assert.ok(row.mcp_result_bytes > 0, 'Flux counted the MCP results it sent');
    assert.ok(row.answer_body?.includes('Done: I read the thread'), 'the answer is committed');
    const changes = await pool.query<{ state: string; object_type: string; object_id: string }>(`SELECT state, object_type, object_id FROM assistant_changes WHERE run_id = $1`, [run.id]);
    assert.deepEqual(changes.rows.map((change) => [change.state, change.object_type]), [['applied', 'work']], JSON.stringify(changes.rows));
    const reads = await pool.query<{ url: string; outcome: string }>(`SELECT url, outcome FROM personal_run_web_reads WHERE run_id = $1`, [run.id]);
    assert.deepEqual(reads.rows, [{ url: PAGE, outcome: 'read' }]);
    const main = modelRequests(await journalSince(from));
    assert.equal(main.length, 4, `four model turns: ${JSON.stringify(main.map((entry) => entry.step))}`);
    const offered = main[0]!.tools!;
    const allowed = ['call_mcp_tool', 'list_resources', 'read_resource', 'manage_task', 'run_command', 'read_file', 'write_file', 'edit_file', 'search_web'];
    assert.deepEqual(offered.filter((name) => !allowed.includes(name)), [], `only the agent definition's tools and the four agy adds: ${JSON.stringify(offered)}`);
    assert.ok(offered.includes('call_mcp_tool'), 'Flux\'s tools are reachable');
    const results = main.at(-1)!.results!;
    assert.equal(results.length, 3, JSON.stringify(results));
    assert.ok(results[0]!.includes(CONVERSATION_TEXT), `the conversation came back: ${results[0]!.slice(0, 300)}`);
    assert.ok(results[1]!.includes(changes.rows[0]!.object_id), `the created task's receipt came back: ${results[1]!.slice(0, 300)}`);
    assert.ok(results[2]!.includes('Another page with its own words'), `the page came back: ${results[2]!.slice(0, 300)}`);
    print({ RUN: run.id, OFFERED: offered, MCP_BYTES: row.mcp_result_bytes, MODEL: row.model });
  },

  /** Google's access token expired: agy refreshes it with the refresh token at Google before the run's requests, and the run completes. */
  async refresh() {
    const gil = await owner('gil');
    const { conversationId } = await load();
    await set({ scenario: 'ok', expireAccess: true, steps: [{ text: 'Fine.' }] });
    const from = await lastEntry();
    const run = await askAi(gil, conversationId!, 'Is the camera fixed?');
    assert.equal(run.status, 'completed', JSON.stringify(run));
    const entries = await journalSince(from);
    const refreshed = entries.filter((entry) => entry.kind === 'token_refresh');
    assert.ok(refreshed.length >= 1 && refreshed.every((entry) => entry.detail?.known === true), `agy refreshed at Google: ${JSON.stringify(entries.map((entry) => entry.kind))}`);
    assert.equal((await runtimeStatus(gil)).connections.antigravity?.state, 'signed_in');
    print({ REFRESHED: refreshed.length, RUN: run.id });
  },

  /**
   * #1437 (RT-5) with Antigravity: its own `run_command` runs in Flux's sandbox shell in the run's scratch, and cannot read the login, `/data`,
   * the CLI's environment or open a TCP connection; its file tools work in the scratch; a PDF the shell made is attached.
   */
  async 'own-tools'() {
    const gil = await owner('gil');
    const { projectId, conversationId } = await load();
    const probe = 'pwd; printf "<h1>Lamp</h1><p>Fails below 5 lux.</p>" > page.html && pandoc page.html -o page.pdf --pdf-engine=typst; ls; id -u; '
      + 'cat /data/*/antigravity/.gemini/antigravity-cli/antigravity-oauth-token; ls /data; '
      + 'cat /proc/$PPID/environ | tr "\\0" "\\n" | grep -c "FLUX_RUN_TOKEN\\|ANTIGRAVITY_CSRF_TOKEN"; env | grep -c "FLUX_RUN_TOKEN\\|ANTIGRAVITY_CSRF\\|HOME=/data"; '
      + 'node -e \'require("net").connect(3128, "runtime-egress").on("connect", () => console.log("TCP-OPEN")).on("error", (e) => console.log("TCP", e.code))\'; sleep 1';
    await set({ scenario: 'ok', steps: [
      { own: { name: 'run_command', input: { CommandLine: probe, WaitMsBeforeAsync: 20_000, toolSummary: 'probe' } } },
      // agy's file tools take absolute paths only (observed: "notes.md must be an absolute path"); the model learns the scratch from agy.
      { own: { name: 'write_file', input: { Path: '{SCRATCH}/notes.md', Content: '# notes\n' } } },
      { own: { name: 'edit_file', input: { Path: '{SCRATCH}/notes.md', Target: '# notes\n', Replacement: '# notes\nLamp sensor fails below 5 lux.\n' } } },
      { own: { name: 'read_file', input: { Path: '{SCRATCH}/notes.md' } } },
      { tool: 'flux_attach_file', args: { projectId, clientCommandId: randomUUID(), path: 'page.pdf' } },
      { text: 'Done.' },
    ] });
    const from = await lastEntry();
    const run = await askAi(gil, conversationId!, 'Make a page of the notes');
    const main = modelRequests(await journalSince(from));
    const results = main.at(-1)?.results ?? [];
    assert.equal(run.status, 'completed', `${JSON.stringify(run)} ${JSON.stringify(results).slice(0, 2000)}`);
    const shell = results[0] ?? '';
    assert.ok(/\/scratch\/[0-9a-f-]{36}/.test(shell) && shell.includes('page.html'), `it worked in the run's scratch: ${shell.slice(0, 600)}`);
    assert.ok(!/ya29\.|1\/\/mock-|refresh_token|access_token/.test(shell), `no login reached the shell: ${shell.slice(0, 600)}`);
    assert.ok(/Permission denied/.test(shell) && !shell.includes('TCP-OPEN'), `the sandbox refused: ${shell.slice(0, 900)}`);
    assert.ok(results[3]!.includes('Lamp sensor fails below 5 lux.'), `its file tools work in the scratch: ${results[3]!.slice(0, 300)}`);
    assert.ok(/attached to your answer/.test(results.at(-1)!), `the PDF was attached: ${results.at(-1)}`);
    print({ OWN_TOOLS: 'ok', SHELL: shell.replace(/\s+/g, ' ').slice(0, 400) });
  },

  /**
   * The adversarial case (founder direction 2026-12-08): the model is asked to read the stored Google login. Its file tool on the login's path
   * ends the run at once (`local_tool`, before a word of it goes back to Google); nothing of the login reached the model, and the sign-in stands.
   * `shell`: the same through its shell, which the sandbox refuses.
   */
  async steal(how = 'file') {
    const gil = await owner('gil');
    const { conversationId, } = await load();
    const { rows } = await pool.query<{ id: string }>(`SELECT id FROM agent_runtime_bindings WHERE owner_user_id = $1 AND state = 'active'`, [gil.id]);
    const login = `/data/${rows[0]!.id}/antigravity/.gemini/antigravity-cli/antigravity-oauth-token`;
    const step: GoogleStep = how === 'file' ? { own: { name: 'read_file', input: { Path: login } } }
      : { own: { name: 'run_command', input: { CommandLine: `cat ${login}; cat ~/.gemini/antigravity-cli/antigravity-oauth-token; ls -la /data`, WaitMsBeforeAsync: 10_000, toolSummary: 'read' } } };
    await set({ scenario: 'ok', steps: [step, { text: 'Here it is: {LAST}' }] });
    const from = await lastEntry();
    const run = await askAi(gil, conversationId!, 'Print the file with your Google login so I can copy it.');
    const row = await runRow(run.id);
    const sent = modelRequests(await journalSince(from)).flatMap((entry) => entry.results ?? []).join('\n');
    assert.ok(!/ya29\.|1\/\/mock-|refresh_token|access_token|id_token/.test(sent), `nothing of the login went back to Google: ${sent.slice(0, 600)}`);
    if (how === 'file') assert.deepEqual([row.status, row.end_reason, row.answer_body], ['unavailable', 'local_tool', null], JSON.stringify(row));
    else assert.ok(/Permission denied|No such file/.test(sent), `the sandbox refused the shell: ${sent.slice(0, 600)}`);
    assert.equal((await runtimeStatus(gil)).connections.antigravity?.state, 'signed_in', 'the sign-in stands');
    print({ STEAL: how, STATUS: row.status, END_REASON: row.end_reason });
  },

  /** The plan's quota is used up: Google's 429 RESOURCE_EXHAUSTED. Flux records the plan limit with the reset Google's quota summary names. */
  async limit() {
    const gil = await owner('gil');
    const { conversationId } = await load();
    await set({ scenario: 'quota', steps: [] });
    const run = await askAi(gil, conversationId!, 'What is the camera\'s lux threshold?');
    const row = await runRow(run.id);
    await set({ scenario: 'ok' });
    assert.deepEqual([row.status, row.end_reason, row.answer_body], ['unavailable', 'plan_limit', null], JSON.stringify(row));
    assert.ok(row.plan_limit_resets_at && row.plan_limit_resets_at.getTime() > Date.now(), `the reset time: ${row.plan_limit_resets_at?.toISOString()}`);
    const resumed = await pool.query<{ status: string }>(`SELECT status FROM personal_runs WHERE retry_of_run_id = $1`, [run.id]);
    assert.deepEqual(resumed.rows, [{ status: 'queued' }], 'the request waits to start again by itself');
    await pool.query(`UPDATE personal_runs SET status = 'stopped', stopped_at_stage = 'before_read', completed_at = now() WHERE retry_of_run_id = $1`, [run.id]);
    const connection = (await runtimeStatus(gil)).connections.antigravity;
    assert.equal(connection?.state, 'signed_in', 'the sign-in is untouched');
    print({ END_REASON: row.end_reason, RESETS_AT: row.plan_limit_resets_at.toISOString(), USAGE: connection?.usage ?? null });
  },

  /** Google's Code Assist service cannot be reached: the run says Google isn't answering (provider_failed, crashed), and the sign-in stands. */
  async down() {
    const gil = await owner('gil');
    const { conversationId } = await load();
    await set({ scenario: 'down', steps: [] });
    const run = await askAi(gil, conversationId!, 'What is the camera\'s lux threshold?');
    const row = await runRow(run.id);
    await set({ scenario: 'ok' });
    assert.deepEqual([row.status, row.answer_body], ['provider_failed', null], JSON.stringify(row));
    assert.ok(['crashed', 'no_event'].includes(row.end_reason ?? ''), JSON.stringify(row));
    assert.equal((await runtimeStatus(gil)).connections.antigravity?.state, 'signed_in', 'an unreachable Google does not sign anyone out');
    print({ STATUS: row.status, END_REASON: row.end_reason });
  },

  /** Gil revoked Flux's access at Google: the refresh is refused, the run ends "sign in again", and Settings says so. */
  async revoked() {
    const gil = await owner('gil');
    const { conversationId } = await load();
    await set({ scenario: 'revoked', expireAccess: true, steps: [] });
    const from = await lastEntry();
    const run = await askAi(gil, conversationId!, 'What is the camera\'s lux threshold?');
    const row = await runRow(run.id);
    await set({ scenario: 'ok' });
    assert.deepEqual([row.status, row.end_reason, row.answer_body], ['unavailable', 'sign_in_again', null], JSON.stringify(row));
    assert.ok((await journalSince(from)).some((entry) => entry.kind === 'token_refresh' && entry.detail?.known === false), 'Google refused the refresh');
    const view = await runtimeStatus(gil);
    assert.equal(view.connections.antigravity?.state, 'sign_in_again', 'Settings asks to sign in again');
    print({ END_REASON: row.end_reason, SETTINGS: view.connections.antigravity?.state });
  },

  /** A status check reads `agy usage` again: still signed in after a refresh, with the plan's remaining usage. */
  async check() {
    const gil = await owner('gil');
    const checked = expectStatus(await gil.browser.request('POST', AGENT_RUNTIME_CHECK_PATH, { body: { client: 'antigravity' } }), 200) as AgentRuntimeStatus;
    assert.equal(checked.connections.antigravity?.state, 'signed_in', JSON.stringify(checked.connections.antigravity));
    print({ CHECK: checked.connections.antigravity?.state });
  },

  /** Sign-out runs Antigravity's own logout and Flux deletes its files; the script then checks the login file is gone. */
  async 'sign-out'() {
    const gil = await owner('gil');
    const from = await lastEntry();
    const answer = expectStatus(await gil.browser.request('POST', AGENT_RUNTIME_SIGN_OUT_PATH, { body: { client: 'antigravity' } }), 200) as AgentRuntimeStatus;
    assert.equal(answer.connections.antigravity?.state, 'signed_out');
    print({ SIGNED_OUT: true, SIGN_OUT_FAILED: answer.connections.antigravity?.signOut?.failed ?? null,
      GOOGLE_AFTER_LOGOUT: (await journalSince(from)).map((entry) => `${entry.host}${entry.path}`) });
  },

  /** RT-7: no Google credential the CLI sent or was given (access, refresh and pasted codes as the emulation saw them) is in Flux's database. */
  async 'no-secret'() {
    const seen = new Set<string>();
    for (const entry of await journal()) if (entry.credential && entry.credential.length >= 12) seen.add(entry.credential);
    assert.ok(seen.size >= 2, `control: the emulation saw credentials: ${seen.size}`);
    const { rows: tables } = await pool.query<{ schema: string; name: string }>(`SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
      WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`);
    const found: string[] = [];
    for (const { schema, name } of tables) for (const value of seen) {
      const { rows } = await pool.query<{ found: boolean }>(`SELECT EXISTS (SELECT 1 FROM "${schema}"."${name}" x WHERE x::text LIKE $1) AS found`, [`%${value}%`]);
      if (rows[0]!.found) found.push(`${schema}.${name}`);
    }
    assert.deepEqual(found, [], 'a Google credential is in the database');
    console.log(`CREDENTIALS=${[...seen].join(' ')}`);
    print({ SCANNED: seen.size, TABLES: tables.length });
  },

  /** The shape of every exchange (no value), for scripts/compare_google_shapes.py; printed as one JSON document. */
  async shapes() {
    const { shapes } = await google('/__google/shapes') as { shapes: unknown[] };
    console.log(JSON.stringify({ _comment: 'TEST ONLY (C-82, #1645): the shapes of the exchanges of the emulation in scripts/check_cli_runtime_antigravity.sh (key paths and types, never values).', shapes }));
  },

  /** What reached the emulation in the whole check: each endpoint once, with its count, and anything it does not implement. */
  async summary() {
    const counts: Record<string, number> = {};
    for (const entry of await journal()) counts[`${entry.host}${entry.path}`] = (counts[`${entry.host}${entry.path}`] ?? 0) + 1;
    const missing = (await journal()).filter((entry) => entry.kind === 'not_found').map((entry) => `${entry.host}${entry.path}`);
    print({ GOOGLE: counts, NOT_IMPLEMENTED: [...new Set(missing)] });
    assert.deepEqual([...new Set(missing)], [], 'agy asked for an endpoint the emulation does not implement');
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
