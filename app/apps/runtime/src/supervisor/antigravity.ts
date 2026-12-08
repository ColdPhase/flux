import { mkdir, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FLUX_TOOL_NAME, MAX_PLAN_MODELS, MODEL_ID, PLAN_MODEL_LIMITS, TEXT_FRAME_LIMITS,
  type ClientFacts, type PlanModel, type RunOutcome, type RunUsage, type RuntimeClient, type SupervisorRequest, type SupervisorResult,
} from '@flux/runtime-protocol';
import { ACP_INITIALIZE, AcpError, openAcp, type AcpSession } from './acp.js';
import { forgetCredentials, readAntigravityAccount, restoreCredentials, watchCredentials } from './credentials.js';
import { asThem, clearLeftovers, clearScratch, clientHome } from './data.js';
import type { Outcome, Send, SupervisorConfig } from './handlers.js';
import { plainLine } from './models.js';
import { endProcesses, runFixed, type Person } from './process.js';
import { finishedOf, RUN_BRIEF, RUN_BRIEF_OWN_TOOLS, runsOf, searchQuery, STOP_GRACE_MS } from './run.js';
import { createScratch, removeScratch, startBroker, watchRun, type Broker, type SandboxSetup } from './sandbox.js';
import { accountDigest, maskAccount } from './status.js';
import { ANTIGRAVITY_ACP, ANTIGRAVITY_RUN, CLIENT_DIRS, cliEnvironment, CREDENTIAL_FILES, sandboxEnvironment, STATUS_TEMPLATES } from './templates.js';

// Antigravity, Google's plan CLI (C-82, #1645), in the person's own place: the unmodified `agy`, its own sign-in, the same Flux tools,
// sandbox and limits as Claude Code and Codex. Everything here was observed with agy 1.5.26 against an emulation of Google's plan path built
// from the shipped binary on 2026-12-08 (docs/product/research/antigravity-2026-12.md §6); a real Google sign-in has not been run yet.
//
// A run is one `agy acp --agent flux` process. Over ACP, in memory: Flux's MCP server with the run token in its Authorization header
// (never a file, an argument or the CLI's environment, so the commands its shell runs never see it), Flux's brief appended to Google's system
// prompt, the model and the prompt. The agent definition `flux` (written into the run's working directory) lists the only built-in tools
// the model gets; `agy` still offers `call_mcp_tool` (Flux's tools), `list_resources`, `read_resource` and `manage_task` with any agent.
// Because its own lists always name about 60 tools, the slot checks every tool call instead: anything but those, a Flux tool outside the run's
// list, another MCP server, or a file tool outside the run's scratch ends the run (`local_tool`), and permission requests are answered by the
// same rule before a write or a command happens.

type RunRequest = Extract<SupervisorRequest, { kind: 'run'; client: RuntimeClient }> & { client: 'antigravity' };

/** How long the CLI may take to answer `initialize`, `session/new` or `session/set_model`, or a status, models or sign-out read. */
export const ACP_SETUP_TIMEOUT_MS = 30_000;
/** How the agent definition is called; `--agent flux` names it. */
export const AGENT_NAME = 'flux';
/** Its own shell and file tools (#1437, RT-5): only where the runtime has Flux's sandbox. */
export const ANTIGRAVITY_OWN_TOOLS = ['run_command', 'read_file', 'write_file', 'edit_file'] as const;
/** Google's own web search, through the model host it already uses (#1065): only with the web on. */
export const ANTIGRAVITY_WEB_SEARCH_TOOL = 'search_web';
/** The tool that calls an MCP tool (its arguments name the server and the tool), and what `agy` offers with any agent definition. */
export const ANTIGRAVITY_MCP_TOOL = 'call_mcp_tool';
export const ANTIGRAVITY_ALWAYS_TOOLS = [ANTIGRAVITY_MCP_TOOL, 'list_resources', 'read_resource', 'manage_task'] as const;
const FILE_TOOLS = new Set<string>(['read_file', 'write_file', 'edit_file']);
/** The login file, the only thing of its home that outlives a run; everything else `agy` reads from there (settings, agents, MCP servers, plugins, skills, rules, hooks) goes before and after each. */
const LOGIN_FILE = CREDENTIAL_FILES.antigravity;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : '');

/**
 * The agent definition of a run: its built-in tools, an explicit list (with no list `agy` gives its whole default set; an empty one leaves
 * only the four it always adds, observed). `inheritMcp` gives it the Flux server of `session/new`. Its words only name it; Flux's brief is
 * appended to Google's own prompt over ACP, never replacing it.
 */
export function agentDefinition(ownTools: boolean, webSearch: boolean): string {
  const tools = [...(ownTools ? ANTIGRAVITY_OWN_TOOLS : []), ...(webSearch ? [ANTIGRAVITY_WEB_SEARCH_TOOL] : [])];
  return ['---', `name: ${AGENT_NAME}`, 'description: A Flux agent run.', 'mainAgent: true', 'subagent: false', 'inheritMcp: true',
    tools.length ? `tools:\n${tools.map((tool) => `  - ${tool}`).join('\n')}` : 'tools: []', '---', '# Flux', '', 'You are a Flux agent.', ''].join('\n');
}

/** The tools a run's model may call, by name (its own tools and the search only when the run has them). */
export function antigravityAllowed(ownTools: boolean, webSearch: boolean): Set<string> {
  return new Set<string>([...ANTIGRAVITY_ALWAYS_TOOLS, ...(ownTools ? ANTIGRAVITY_OWN_TOOLS : []), ...(webSearch ? [ANTIGRAVITY_WEB_SEARCH_TOOL] : [])]);
}

/**
 * The arguments that name a file (agy 1.5.26 reads both `Path` and `path`, observed in the binary; the others are judged too, whichever
 * a later version reads): a call that names one outside the scratch is refused, so a file it does not name here cannot be one it reads.
 */
const PATH_ARGUMENTS = new Set(['path', 'paths', 'filepath', 'file_path', 'file', 'targetfile', 'target_file', 'absolutepath', 'absolute_path', 'uri']);

/** Every path a tool call names: ACP's `locations` and each of its file arguments. */
export function toolPaths(call: Record<string, unknown>): string[] {
  const paths = Array.isArray(call.locations) ? call.locations.filter(isObject).map((location) => str(location.path)) : [];
  const input = isObject(call.rawInput) ? call.rawInput : isObject(call.args) ? call.args : {};
  for (const [key, value] of Object.entries(input)) {
    if (!PATH_ARGUMENTS.has(key.toLowerCase())) continue;
    // An empty or absent one names nothing; any other value that is not text (a number, an object) is never inside.
    for (const one of Array.isArray(value) ? value : [value]) if (one !== '' && one !== null && one !== undefined) paths.push(typeof one === 'string' ? one : '\0');
  }
  return paths.filter(Boolean);
}

/**
 * A path inside the run's scratch: absolute below it, with no `..`. agy's file tools take absolute paths only (observed with 1.5.26:
 * "notes.md must be an absolute path"), so anything else (a relative path, `~/…`, `$HOME/…`, a `file://` address) is outside: the
 * binary carries a home expansion (`ExpandHome`), and the CLI's own domain reaches its home and the login there.
 */
export const insideScratch = (scratch: string, path: string) => path.startsWith(`${scratch}/`) && !path.split('/').includes('..') && !path.includes('\0');

/**
 * One tool call against the run's rule: `flux` with the Flux tool's name (reported as a Flux tool), `own` (its own tools, the resource readers
 * on Flux, its background-task list), `search` (Google's search, with the web on), or `local` (anything else: the run ends).
 */
export function judgeToolCall(call: Record<string, unknown>, rule: { tools: readonly string[]; allowed: Set<string>; scratch: string | null }):
  { kind: 'flux'; tool: string } | { kind: 'own' } | { kind: 'search'; query: string } | { kind: 'local' } {
  const name = str(call.name);
  if (!rule.allowed.has(name)) return { kind: 'local' };
  const input = isObject(call.rawInput) ? call.rawInput : isObject(call.args) ? call.args : {};
  if (name === ANTIGRAVITY_MCP_TOOL) {
    const tool = str(input.ToolName);
    return input.ServerName === 'flux' && FLUX_TOOL_NAME.test(tool) && rule.tools.includes(tool) ? { kind: 'flux', tool } : { kind: 'local' };
  }
  // Its MCP resource readers, on Flux only (Flux's run server has no resources), as Codex's (#1165).
  if (name === 'list_resources' || name === 'read_resource') return input.ServerName === undefined || input.ServerName === 'flux' ? { kind: 'own' } : { kind: 'local' };
  if (name === ANTIGRAVITY_WEB_SEARCH_TOOL) return { kind: 'search', query: searchQuery(input.query) };
  if (FILE_TOOLS.has(name)) {
    const paths = toolPaths(call);
    return rule.scratch && paths.length > 0 && paths.every((path) => insideScratch(rule.scratch!, path)) ? { kind: 'own' } : { kind: 'local' };
  }
  // run_command (every command starts in Flux's sandbox shell) and manage_task (its list of those commands).
  return { kind: 'own' };
}

/**
 * What a finished turn's words say when `agy` reports a failure as its own notice instead of an answer: a line that starts with "⚠ ", and a
 * prompt result with no usage (observed: "⚠ You have exhausted your quota on this model.", "⚠ failed to construct executor: …").
 */
export function classifyNotice(text: string): RunOutcome {
  if (/exhausted your (?:quota|capacity)|quota (?:will reset|exceeded)|RESOURCE_EXHAUSTED|rate limit/i.test(text)) return 'plan_limit';
  // A failed connection is never the person's sign-in, whatever check it failed in ("Eligibility check failed: Post …: EOF").
  if (NETWORK_ERROR.test(text)) return 'crashed';
  if (/sign in|log ?in|authenticat|unauthori[sz]ed|credentials/i.test(text)) return 'sign_in_again';
  if (/eligib/i.test(text)) return 'sign_in_again';
  if (/model/i.test(text) && /not (?:specified|found|available|supported|recogni[sz]ed)|unknown model/i.test(text)) return 'model_unavailable';
  if (/context (?:window|length)|too long|too many tokens/i.test(text)) return 'input_too_large';
  return 'crashed';
}

/** `agy usage --json` (C-82): its quota groups reduced to the plan's remaining usage (#854), the most-used bucket; null when unreadable. */
export function readAntigravityUsage(stdout: string): RunUsage | null {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout.trim()); } catch { return null; }
  const data = isObject(parsed) && isObject(parsed.command) && isObject(parsed.command.data) ? parsed.command.data : null;
  if (!data || !Array.isArray(data.groups)) return null;
  let best: RunUsage | null = null;
  for (const group of data.groups.filter(isObject)) {
    for (const bucket of Array.isArray(group.buckets) ? group.buckets.filter(isObject) : []) {
      const left = bucket.remaining_fraction;
      if (typeof left !== 'number' || !Number.isFinite(left) || left < 0 || left > 1) continue;
      const percent = Math.round(left * 100);
      if (best && percent >= best.leftPercent) continue;
      const reset = str(bucket.reset_time);
      const at = reset && !Number.isNaN(Date.parse(reset)) ? new Date(Date.parse(reset)).toISOString() : null;
      best = { leftPercent: percent, window: null, resetsAt: at };
    }
  }
  return best;
}

/**
 * What `agy usage --json` says of the sign-in: signed in, signed out (no usable login), an account Google does not let use Antigravity, or
 * nothing because Google could not be reached (its words are Go's network errors): then the sign-in is neither confirmed nor lost.
 */
export type UsageVerdict = 'signed_in' | 'signed_out' | 'not_eligible' | 'unreachable';
const NETWORK_ERROR = /dial tcp|connection (?:refused|reset)|no such host|i\/o timeout|\bEOF\b|TLS handshake|context deadline exceeded|server misbehaving|network is unreachable|proxyconnect/i;
export function usageVerdict(exitCode: number | null, stdout: string, stderr: string): UsageVerdict {
  const words = `${stdout}\n${stderr}`;
  // Observed with 1.5.26: an unreachable Code Assist reads "Eligibility check failed: Post "https://…:loadCodeAssist": EOF", a refused
  // account "Eligibility check failed: This account is not eligible for Antigravity.", a refused refresh "Please sign in to view account usage."
  if (exitCode !== 0 && NETWORK_ERROR.test(words)) return 'unreachable';
  if (/eligibility check failed/i.test(words)) return 'not_eligible';
  if (exitCode !== 0) return 'signed_out';
  let parsed: unknown;
  try { parsed = JSON.parse(stdout.trim()); } catch { return 'signed_out'; }
  return isObject(parsed) && parsed.status === 'SUCCESS' ? 'signed_in' : 'signed_out';
}

/** The CLI's own read of the signed-in account, once: its verdict and the plan's remaining usage. */
export async function antigravityUsage(config: SupervisorConfig, dir: string, person: Person): Promise<{ verdict: UsageVerdict; usage: RunUsage | null }> {
  // Outside Flux's sandbox too: its home holds only the login first (a home that cannot be emptied confirms nothing either way).
  if (!(await resetAntigravityHome(dir, person))) return { verdict: 'unreachable', usage: null };
  const run = await runFixed(config.cliPaths.antigravity, STATUS_TEMPLATES.antigravity, { env: cliEnvironment('antigravity', dir, config.egressHost),
    cwd: join(dir, 'tmp'), timeoutMs: config.cliTimeoutMs, readStderr: true, person });
  if (run.timedOut) return { verdict: 'unreachable', usage: null };
  const verdict = usageVerdict(run.code, run.stdout, run.stderr);
  return { verdict, usage: verdict === 'signed_in' ? readAntigravityUsage(run.stdout) : null };
}

/**
 * Antigravity's status (C-82): signed in when `agy usage --json` reads the account; the address is the one `agy` wrote beside its login
 * (`id_token_email`), masked here like Claude's; the method its own (`consumer`). It names no plan; that stays unknown.
 */
export async function antigravityFacts(config: SupervisorConfig, dir: string, person: Person): Promise<{ signedIn: boolean; facts: ClientFacts | null; notEligible: boolean }> {
  if (!(await clientHome(dir, 'antigravity', person))) return { signedIn: false, facts: null, notEligible: false };
  const { verdict } = await antigravityUsage(config, dir, person);
  await resetAntigravityHome(dir, person);
  const account = await readAntigravityAccount(dir, person);
  // Google could not be reached to confirm it: the login `agy` holds is reported as it is, and the next run or check asks again.
  if (verdict !== 'signed_in' && !(verdict === 'unreachable' && account)) return { signedIn: false, facts: null, notEligible: verdict === 'not_eligible' };
  const method = account?.method && /^[a-z][a-z0-9_.-]{0,31}$/.test(account.method) ? `google_${account.method}`.slice(0, 32) : 'google';
  return { signedIn: true, notEligible: false, facts: { authMethod: method, plan: null,
    accountLabel: account?.email ? maskAccount(account.email) : null, accountDigest: account?.email ? accountDigest(account.email, null) : null } };
}

/**
 * Empties Antigravity's home but for its login (C-82), as the person: whatever a run, a read or the CLI itself left there (its settings,
 * agents, MCP servers, plugins, skills, rules, hooks, conversations and logs) never reaches the next one. A link is never followed.
 */
export function resetAntigravityHome(dir: string, person: Person): Promise<boolean> {
  const [top, inner, file] = LOGIN_FILE.split('/') as [string, string, string];
  const clean = 'clean() { for e in .[!.]* ..?* *; do { [ -e "$e" ] || [ -L "$e" ]; } || continue; '
    + 'if [ "$e" = "$1" ] && [ ! -L "$e" ] && { { [ "$2" = d ] && [ -d "$e" ]; } || { [ "$2" = f ] && [ -f "$e" ]; }; }; then continue; fi; '
    + '[ -L "$e" ] || chmod -R u+rwx -- "$e" 2>/dev/null; rm -rf -- "$e" || return 1; done; }; ';
  return asThem(person, `${clean}cd -- "$1/${CLIENT_DIRS.antigravity}" || exit 1; clean '${top}' d || exit 1; [ -d '${top}' ] || exit 0; cd '${top}' || exit 1; `
    + `clean '${inner}' d || exit 1; [ -d '${inner}' ] || exit 0; cd '${inner}' || exit 1; clean '${file}' f`, dir);
}

/** Writes the run's agent definition into its working directory, as the person, so `agy` finds it as the workspace's own. */
async function writeAgent(workDir: string, text: string, person: Person): Promise<boolean> {
  const done = await runFixed('/bin/sh', ['-c', 'umask 077; mkdir -p -- "$1/.agents/agents" && cat > "$1/.agents/agents/flux.md"', 'sh', workDir],
    { env: { PATH: '/usr/bin:/bin' }, cwd: '/', timeoutMs: 10_000, stdin: text, person });
  return done.code === 0 && !done.timedOut;
}

/** One ACP session for a read (models, sign-out): `agy acp`, `initialize`, the reader's requests, the end. */
async function withAcp<T>(config: SupervisorConfig, dir: string, person: Person, use: (session: AcpSession) => Promise<T>, signal?: AbortSignal): Promise<T | null> {
  // This `agy acp` runs outside Flux's sandbox: whatever a run left in its home (its MCP servers, plugins, hooks) goes first, as before a run.
  if (!(await clientHome(dir, 'antigravity', person)) || !(await resetAntigravityHome(dir, person))) return null;
  const session = openAcp(config.cliPaths.antigravity, ANTIGRAVITY_ACP, { env: cliEnvironment('antigravity', dir, config.egressHost), cwd: join(dir, 'tmp'), person });
  const timer = setTimeout(() => session.close(), ACP_SETUP_TIMEOUT_MS);
  timer.unref();
  signal?.addEventListener('abort', () => session.close(), { once: true });
  try {
    if (signal?.aborted) return null;
    await session.request('initialize', { ...ACP_INITIALIZE });
    return await use(session);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    session.close();
    if (await endProcesses(person)) { await resetAntigravityHome(dir, person); await clearScratch(dir, person); await clearLeftovers(config.tmpDir, person); }
  }
}

/** `session/new`'s models (its `availableModels`, `currentModelId` the account's default) as the plan's choices. */
export function reduceAntigravityModels(result: unknown): PlanModel[] {
  const models = isObject(result) && isObject(result.models) ? result.models : null;
  if (!models || !Array.isArray(models.availableModels)) return [];
  const found: PlanModel[] = [];
  const seen = new Set<string>();
  for (const entry of models.availableModels.filter(isObject)) {
    const id = str(entry.modelId);
    if (!MODEL_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    found.push({ id, name: plainLine(entry.name, PLAN_MODEL_LIMITS.name) || id, note: plainLine(entry.description, PLAN_MODEL_LIMITS.note),
      default: id === models.currentModelId, seesPictures: true });
    if (found.length >= MAX_PLAN_MODELS) break;
  }
  return found;
}

/** The models the signed-in account offers (#1332): `session/new` lists them, without a model call. Null when it cannot say. */
export async function readAntigravityModels(config: SupervisorConfig, dir: string, person: Person, signal?: AbortSignal): Promise<PlanModel[] | null> {
  const models = await withAcp(config, dir, person, async (session) => reduceAntigravityModels(await session.request('session/new', { cwd: join(dir, 'tmp'), mcpServers: [] })), signal);
  return models && models.length ? models : null;
}

/** Its own sign-out (C-82): the ACP server's `logout`, which `initialize` lists (`auth.logout`). The caller deletes its files either way. */
export async function antigravityLogout(config: SupervisorConfig, dir: string, person: Person): Promise<'ok' | 'failed'> {
  const done = await withAcp(config, dir, person, async (session) => { await session.request('logout', {}); return true; });
  return done ? 'ok' : 'failed';
}

/** Everything a run leaves goes once it ended: its processes, then its scratch, the run's directory, and all but the login in its home. */
async function cleanUp(config: SupervisorConfig, runDir: string, dir: string, person: Person, scratch: string | null) {
  const quiet = await endProcesses(person);
  await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
  if (!quiet) return;
  if (scratch) await removeScratch(scratch, person);
  await resetAntigravityHome(dir, person);
  await clearScratch(dir, person);
  await clearLeftovers(config.tmpDir, person);
}

const ended = (runId: string, outcome: RunOutcome): Outcome => ({ result: { kind: 'run', runId, outcome, answer: null, resetsAt: null, turns: 0 } });

export async function runAntigravity(config: SupervisorConfig, request: RunRequest, dir: string, person: Person, send: Send): Promise<Outcome> {
  const runs = runsOf(config);
  const mcpUrl = config.mcpUrl ?? `http://${config.egressHost}:8080/mcp`;
  const home = await clientHome(dir, 'antigravity', person);
  if (!home) return ended(request.runId, 'crashed');
  const runDir = join(config.tmpDir, `run-${request.runId}`);
  await rm(runDir, { recursive: true, force: true });
  await mkdir(runDir);
  await chmod(runDir, 0o755);
  const webSearch = request.webSearch === true;
  const sandbox: SandboxSetup | null = config.sandbox ?? null;
  let scratch: string | null = null;
  const fail = async (outcome: RunOutcome) => {
    runs.delete(request.runId);
    forgetCredentials(config, request.runId);
    finishedOf(config).set(request.runId, Date.now());
    await cleanUp(config, runDir, dir, person, scratch);
    return ended(request.runId, outcome);
  };
  if (sandbox) {
    try { scratch = await createScratch(sandbox, request.runId, person); } catch { return fail('crashed'); }
  }
  const ownTools = scratch !== null;
  const workDir = scratch ?? join(dir, 'tmp');
  let stopAsked = false;
  runs.set(request.runId, { bindingId: request.bindingId, stop: () => { stopAsked = true; } });
  // Nothing a run or a read left in its home reaches this one; then what its login holds now, which nothing of it may carry out of Flux.
  if (!(await resetAntigravityHome(dir, person)) || !(await writeAgent(workDir, agentDefinition(ownTools, webSearch), person))) return fail('crashed');
  await watchCredentials(config, request.runId, request.bindingId, 'antigravity', dir, person);
  let broker: Broker | null = null;
  if (sandbox && scratch) {
    broker = await startBroker(sandbox, scratch, runDir, person).catch(() => null);
    if (!broker) return fail('crashed');
  }
  if (stopAsked) { broker?.stop(); return fail('stopped'); }
  const env = cliEnvironment('antigravity', dir, config.egressHost, sandbox && scratch && broker ? sandboxEnvironment('antigravity', scratch, sandbox, broker.socket) : {});
  const [file, args] = sandbox && scratch
    ? [sandbox.binary, ['cli', scratch, '--home', home, ...(sandbox.testExec?.antigravity ? ['--exec', sandbox.testExec.antigravity] : []), '--', config.cliPaths.antigravity, ...ANTIGRAVITY_RUN]]
    : [config.cliPaths.antigravity, [...ANTIGRAVITY_RUN]];
  const rule = { tools: request.tools, allowed: antigravityAllowed(ownTools, webSearch), scratch };
  const brief = ownTools ? RUN_BRIEF_OWN_TOOLS : RUN_BRIEF;

  let killing: Promise<boolean> | null = null;
  const result = await new Promise<Extract<SupervisorResult, { kind: 'run' }>>((resolve) => {
    let outcome: RunOutcome | null = null;
    let answer: string | null = null;
    let turns = 0;
    let done = false;
    let stopping = false;
    let sessionId: string | null = null;
    const timers: NodeJS.Timeout[] = [];
    const later = (ms: number, action: () => void) => { const timer = setTimeout(action, ms); timer.unref(); timers.push(timer); return timer; };
    // The words of each message the model writes (#1248), gathered for about 150 ms into one `text` frame, within the run's bounds.
    let message = 0;
    let lastText = '';
    let textPending = '';
    let textTimer: NodeJS.Timeout | null = null;
    let textFrames = 0;
    let textTotal = 0;
    let afterTool = true;
    let notedTurn = 0;
    const flushText = () => {
      if (textTimer) { clearTimeout(textTimer); textTimer = null; }
      while (textPending && textFrames < TEXT_FRAME_LIMITS.frames && textTotal < TEXT_FRAME_LIMITS.total) {
        let piece = textPending.slice(0, Math.min(TEXT_FRAME_LIMITS.chars, TEXT_FRAME_LIMITS.total - textTotal));
        const last = piece.charCodeAt(piece.length - 1);
        if (piece.length > 1 && piece.length < textPending.length && last >= 0xd800 && last <= 0xdbff) piece = piece.slice(0, -1);
        textPending = textPending.slice(piece.length);
        textFrames += 1;
        textTotal += piece.length;
        send({ t: 'run', e: 'text', turn: message, text: piece });
      }
      textPending = '';
    };
    const sayText = (words: string) => {
      const clean = words.split('\u0000').join('');
      if (!clean) return;
      if (afterTool) { flushText(); message += 1; lastText = ''; afterTool = false; }
      lastText += clean;
      if (message === notedTurn) return;
      textPending += clean;
      if (!textTimer) { textTimer = setTimeout(flushText, 150); textTimer.unref(); }
    };
    /** A tool call after words (founder check, Hubert 2026-11-17): those words were a working note, not the answer. */
    const noteText = () => {
      if (!afterTool && message >= 1 && message !== notedTurn) {
        notedTurn = message;
        if (textTimer) { clearTimeout(textTimer); textTimer = null; }
        textPending = '';
        send({ t: 'run', e: 'note', turn: message });
      }
      afterTool = true;
    };

    let session: AcpSession | null = null;
    let stopWatching: () => void = () => undefined;
    const killGroup = (signal: NodeJS.Signals) => { try { if (session?.child.pid) process.kill(-session.child.pid, signal); } catch { /* gone */ } };
    const terminate = (reason: RunOutcome) => { outcome ??= reason; killGroup('SIGTERM'); later(STOP_GRACE_MS, () => killGroup('SIGKILL')); };
    /** A file tool outside the scratch (the Codex case of RT-5): ended at once, every process of the person with it. */
    const killNow = (reason: RunOutcome) => { outcome ??= reason; killGroup('SIGKILL'); killing ??= endProcesses(person); };
    const settle = () => {
      if (done) return;
      done = true;
      flushText();
      stopWatching();
      for (const timer of timers) clearTimeout(timer);
      killGroup('SIGKILL');
      outcome ??= stopping ? 'stopped' : 'crashed';
      resolve({ kind: 'run', runId: request.runId, outcome, answer: outcome === 'completed' ? answer : null, resetsAt: null, turns });
    };
    let idle = later(request.caps.idleSeconds * 1000, () => terminate('no_event'));
    later(request.caps.wallClockSeconds * 1000, () => terminate('wall_clock'));
    const fluxCalls = new Set<string>();
    const searches = new Map<string, number>();
    const judged = new Map<string, 'ok'>();
    const onCall = (call: Record<string, unknown>, update = false) => {
      if (outcome) return;
      const id = str(call.toolCallId);
      // An update of a call already judged, or one that does not name its tool (it can only change the call's state).
      if ((id && judged.has(id)) || (update && call.name === undefined && call.locations === undefined)) return;
      const verdict = judgeToolCall(call, rule);
      if (verdict.kind === 'local') {
        // A file tool outside the scratch may have run already (a read asks no permission): no grace.
        if (FILE_TOOLS.has(str(call.name))) killNow('local_tool'); else terminate('local_tool');
        return;
      }
      if (id) judged.set(id, 'ok');
      noteText();
      if (verdict.kind === 'flux') {
        fluxCalls.add(id || String(fluxCalls.size));
        turns = fluxCalls.size;
        // The answer is one more turn: a call that leaves no turn for it ends the run at the cap.
        if (turns >= request.caps.maxTurns) { terminate('max_turns'); return; }
        send({ t: 'run', e: 'tool', name: verdict.tool });
      } else if (verdict.kind === 'search') {
        const n = searches.size + 1;
        searches.set(id || String(n), n);
        send({ t: 'run', e: 'search', n, query: verdict.query });
        // Its results come back as the model's own reading, not as entries Flux can tell apart: the search found no address Flux lists (C-30).
        send({ t: 'run', e: 'found', n, results: [] });
      }
    };
    const acp = openAcp(file, args, { env, cwd: workDir, person, handlers: {
      onActivity: () => { clearTimeout(idle); if (!outcome) idle = later(request.caps.idleSeconds * 1000, () => terminate('no_event')); },
      onUpdate: (update) => {
        const kind = str(update.sessionUpdate);
        if (kind === 'agent_message_chunk') {
          const content = isObject(update.content) ? update.content : null;
          if (content?.type === 'text' && typeof content.text === 'string') sayText(content.text);
          return;
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') onCall(update, kind === 'tool_call_update');
        // Thoughts, plans, usage, commands, modes and options carry no tool.
      },
      onPermission: (params) => {
        const call = isObject(params.toolCall) ? params.toolCall : {};
        const verdict = judgeToolCall(call, rule);
        if (verdict.kind === 'local') { onCall(call); return 'reject'; }
        return 'allow';
      },
      onEnd: () => settle(),
    } });
    session = acp;
    if (scratch && person && acp.child.pid) stopWatching = watchRun({ person, cliPid: acp.child.pid, brokerPid: broker?.pid, scratch, scratchRoot: sandbox!.scratchRoot });
    runs.set(request.runId, { bindingId: request.bindingId, stop: () => {
      if (stopping || done) return;
      stopping = true;
      outcome ??= 'stopped';
      if (sessionId) acp.cancel(sessionId);
      later(STOP_GRACE_MS, () => { killGroup('SIGTERM'); later(STOP_GRACE_MS, () => killGroup('SIGKILL')); });
    } });
    const setup = <T>(promise: Promise<T>) => Promise.race([promise, new Promise<never>((_, reject) => later(ACP_SETUP_TIMEOUT_MS, () => reject(new AcpError(null, 'timeout'))))]);
    void (async () => {
      await setup(acp.request('initialize', { ...ACP_INITIALIZE }));
      const opened = await setup(acp.request('session/new', {
        cwd: workDir,
        mcpServers: [{ type: 'http', name: 'flux', url: mcpUrl, headers: [{ name: 'Authorization', value: `Bearer ${request.runToken}` }] }],
        _meta: { antigravity: { systemPrompt: { append: brief } } },
      }));
      sessionId = isObject(opened) && typeof opened.sessionId === 'string' ? opened.sessionId : null;
      if (!sessionId) { terminate('crashed'); return; }
      if (stopping) { terminate('stopped'); return; }
      if (request.model) {
        try { await setup(acp.request('session/set_model', { sessionId, modelId: request.model })); } catch (error) {
          terminate(error instanceof AcpError && /model/i.test(error.message) ? 'model_unavailable' : 'crashed');
          return;
        }
      }
      const finished = await acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: request.prompt }] });
      const reason = isObject(finished) ? str(finished.stopReason) : '';
      const notice = /^\s*⚠/.test(lastText) && !(isObject(finished) && isObject(finished.usage));
      if (outcome) { /* already decided: a tool outside the rule, a cap, Stop */ } else if (reason === 'cancelled') outcome = 'stopped';
      else if (reason === 'max_turn_requests') outcome = 'max_turns';
      else if (reason === 'refusal') outcome = 'refused';
      else if (reason === 'end_turn' && notice) outcome = classifyNotice(lastText);
      else if (reason === 'end_turn') {
        turns = fluxCalls.size + 1;
        if (Buffer.byteLength(lastText, 'utf8') > request.caps.maxAnswerBytes) outcome = 'answer_too_large';
        else { answer = lastText; outcome = 'completed'; }
      } else outcome = 'crashed';
      acp.close();
    })().catch((error: unknown) => {
      // "Authentication required" (observed for a login Google refused at refresh) is the person's sign-in.
      if (error instanceof AcpError && error.code === -32000 && /authenticat/i.test(error.message)) terminate('sign_in_again');
      else if (!outcome) terminate(stopping ? 'stopped' : 'crashed');
      acp.close();
    });
  });
  // The plan's remaining usage (#854) after any run that reached Google, and at a plan limit when it resets; a run that failed for no reason
  // it named is asked again whether the sign-in still holds.
  if (result.outcome !== 'local_tool' && result.outcome !== 'stopped') {
    const read = await antigravityUsage(config, dir, person).catch(() => null);
    if (read?.usage) result.usage = read.usage;
    if (result.outcome === 'plan_limit') result.resetsAt = read?.usage?.resetsAt ?? null;
    if ((result.outcome === 'crashed' || result.outcome === 'model_unavailable') && read && (read.verdict === 'signed_out' || read.verdict === 'not_eligible')) result.outcome = 'sign_in_again';
    // Only what Google confirms is the person's sign-in or model (RT-6). While Code Assist cannot be reached, `agy` opens a session with no
    // models and refuses the run's model as "Unknown model ID" (observed with 1.5.26): that run failed; its model and sign-in still stand.
    else if ((result.outcome === 'sign_in_again' || result.outcome === 'model_unavailable') && read?.verdict === 'unreachable') result.outcome = 'crashed';
  }
  runs.delete(request.runId);
  finishedOf(config).set(request.runId, Date.now());
  if (killing) await killing;
  broker?.stop();
  await cleanUp(config, runDir, dir, person, scratch);
  if (ownTools && result.outcome === 'local_tool') await restoreCredentials(config, request.runId);
  forgetCredentials(config, request.runId);
  return { result };
}
