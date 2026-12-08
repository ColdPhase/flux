import { spawn } from 'node:child_process';
import { access, chmod, constants, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FLUX_TOOL_NAME, INIT_NAME, MODEL_GATEWAY_ORIGIN, MODEL_GATEWAY_TOKEN_ENV, modelGatewayBaseUrl, TEXT_FRAME_LIMITS, type KeyProvider, type RunOutcome,
  type SupervisorRequest, type SupervisorResult,
} from '@flux/runtime-protocol';
import { forgetCredentials, watchRunSecrets } from './credentials.js';
import { asThem, clearLeftovers, removeAsThem } from './data.js';
import type { Outcome, Send, SupervisorConfig } from './handlers.js';
import { asPerson, endProcesses, runFixed, type Person } from './process.js';
import { finishedOf, MODEL_NOT_ACCEPTED, RUN_BRIEF_OWN_TOOLS, runsOf, STOP_GRACE_MS } from './run.js';
import { createScratch, removeScratch, startBroker, watchRun, type Broker, type SandboxSetup } from './sandbox.js';

// An API-key agent's run in pi (#1441, RT-1, RT-5): pi 1.5.2 (MIT, pinned with its lockfile in the runtime image), in JSON mode, under the
// same contract as Claude Code and Codex. Flux is its only MCP server, with exactly the run's tools exposed directly; its own `read`, `bash`,
// `edit` and `write` run in the run's scratch, inside Flux's sandbox (`bash` is Flux's sandbox shell; the runtime never starts without the
// sandbox, and pi never runs without its tools, founder decision 2026-11-13); no extension, skill,
// prompt template, context file, project setting, session file, update check or telemetry. The model is the key's: pi speaks its provider's
// wire format to Flux's model gateway through the egress with the run token, and the gateway holds the key and meters every request (one
// adapter: `gatewayProvider`). Nothing pi prints is logged; its words, its Flux tool calls and its answer go on as the CLIs' do.

type PiRequest = Extract<SupervisorRequest, { kind: 'run'; client: 'pi' }>;

/** Where pi is in the runtime image (docker/pi: `npm ci` from its lockfile), and the launcher that starts it (pi-launch.ts). */
export const PI_PATHS = {
  node: '/usr/local/bin/node',
  launcher: '/opt/flux-runtime/apps/runtime/dist/supervisor/pi-launch.js',
  cli: '/opt/flux-runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
} as const;
export type PiPaths = { node: string; launcher: string; cli: string };

/** pi's own tools, which every run keeps inside Flux's sandbox (#1437, RT-5). Never `grep`, `find`, `ls` (bash does those), `codemode` or `tool_search`. */
export const PI_OWN_TOOLS = ['read', 'bash', 'edit', 'write'] as const;
/** The name pi gives a tool of Flux's MCP server. */
const PI_MCP_PREFIX = 'mcp__flux__';

/**
 * Every flag of a pi run (pi 1.5.2's `pi --help`, read 2026-11-13). JSON mode, one prompt read from standard input, nothing persisted,
 * nothing discovered: `--no-extensions` turns off every extension and `-e builtin:mcp` brings back only pi's own MCP support; no skills,
 * prompt templates, themes or context files (`AGENTS.md`, `CLAUDE.md`), project settings ignored, no network of its own (`--offline`).
 * `--tools` names exactly what the model is offered: pi's own tools and the tools of the `flux` server.
 */
export function piArgs(brief: string, model: string): string[] {
  return [
    '--mode', 'json', '--no-session', '--no-extensions', '-e', 'builtin:mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
    '--no-context-files', '--no-approve', '--offline', '--provider', 'flux', '--model', model,
    '--tools', [...PI_OWN_TOOLS, `${PI_MCP_PREFIX}*`].join(','), '--append-system-prompt', brief,
  ];
}

/**
 * The wire format pi speaks for each provider at the gateway, and what it must not guess from the gateway's address (pi detects quirks by
 * host). Gemini through its OpenAI-compatible endpoint (`…/gemini/v1beta/openai`), as Flux's own adapter speaks to it.
 */
const PROVIDER_API: Record<KeyProvider, { api: 'anthropic-messages' | 'openai-responses' | 'openai-completions'; suffix?: string; compat?: Record<string, unknown> }> = {
  anthropic: { api: 'anthropic-messages' },
  openai: { api: 'openai-responses' },
  openrouter: { api: 'openai-completions', compat: { thinkingFormat: 'openrouter', supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens' } },
  gemini: { api: 'openai-completions', suffix: '/v1beta/openai', compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: 'max_tokens' } },
  openai_compatible: { api: 'openai-completions', compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: 'max_tokens' } },
};

/**
 * THE adapter to Flux's model gateway (#1441, RT-4 "The model gateway", `@flux/runtime-protocol` model-gateway.ts): the provider's base URL on
 * `runtime-egress:8081` (`modelGatewayBaseUrl`), pi's own client paths below it, and the run's gateway token as pi's API key, named
 * (`$FLUX_MODEL_GATEWAY_TOKEN`) and sent in the provider's usual header (Anthropic's `x-api-key`, `Authorization: Bearer` elsewhere). The
 * gateway swaps it for the sealed key, holds the key's budget before each request and charges the provider's usage after it; it refuses
 * with `flux_budget_exhausted` (402) or `flux_run_ended` (403), which pi does not retry (`classifyPiError`).
 */
export function gatewayProvider(provider: KeyProvider, origin: string, model: string, pictures: boolean) {
  const wire = PROVIDER_API[provider];
  return {
    baseUrl: `${modelGatewayBaseUrl(provider, origin.replace(/\/+$/, ''))}${wire.suffix ?? ''}`, api: wire.api, apiKey: `$${MODEL_GATEWAY_TOKEN_ENV}`,
    ...(wire.compat ? { compat: wire.compat } : {}),
    models: [{ id: model, name: model, input: pictures ? ['text', 'image'] : ['text'], contextWindow: PI_MODEL_LIMITS.contextWindow, maxTokens: PI_MODEL_LIMITS.maxTokens }],
  };
}

/** What pi assumes of a key's model it has no card for: the context it compacts within and the answer it asks for. */
export const PI_MODEL_LIMITS = { contextWindow: 128_000, maxTokens: 8_192 } as const;

/** pi's settings for a run: Flux's sandbox shell, no telemetry, no retries of its own (a refusal is final; the worker decides), SSE only. */
export function piSettings(model: string, shell: string) {
  return {
    defaultProvider: 'flux', defaultModel: model, defaultProjectTrust: 'never', enableInstallTelemetry: false, enableSkillCommands: false,
    quietStartup: true, transport: 'sse', retry: { enabled: false }, shellPath: shell,
  };
}

/** pi's MCP servers: Flux's MCP route only, its tools declared to the model directly (`exposure: direct`, not behind a search or codemode). */
export function piMcp(mcpUrl: string) {
  return { mcpServers: { flux: { url: mcpUrl, headers: { Authorization: 'Bearer ${FLUX_RUN_TOKEN}' }, exposure: 'direct' } } };
}

/**
 * pi's error text in Flux's categories. pi ends a failed request with an assistant message whose `stopReason` is `error` and whose
 * `errorMessage` is the HTTP status and the body (observed with pi 1.5.2 against a mock gateway, 2026-11-13:
 * `402 {"type":"error","error":{"type":"flux_budget",…}}`).
 */
export function classifyPiError(text: string, run: { toolCalled?: boolean } = {}): RunOutcome {
  if (/\bflux_budget/.test(text)) return 'budget';
  if (/\bflux_credits\b|credit balance is too low|insufficient_quota|insufficient credits|exceeded your current quota/i.test(text)) return 'credits';
  if (/prompt is too long|context_length_exceeded|maximum context length|context window|too many tokens/i.test(text)) return 'input_too_large';
  if (MODEL_NOT_ACCEPTED.test(text) || /\bnot_found_error\b.*\bmodel\b/i.test(text)) return 'model_unavailable';
  // pi never reached the gateway (#1556): the provider was not asked, so this is no provider failure (and `ECONNREFUSED` is no refusal). Only
  // while the run has made no tool call (#1619): after one, the gateway did answer and the run may have changed something, so "never asked"
  // and a Try again that repeats those changes would be false; it ends as any other run without an answer, which says how many changes it made.
  if (GATEWAY_UNREACHABLE.has(piErrorClass(text)) && !run.toolCalled) return 'gateway_unreachable';
  if (/usage policy|content policy|\brefus/i.test(text)) return 'refused';
  return 'crashed';
}

/**
 * The class of pi's error text, for the operator's log line (#1556) and `classifyPiError`; never its words. An HTTP status first: the gateway
 * answered, so whatever its body says about the provider's connection is the provider's. Then Node's and undici's connection errors, which
 * pi's provider clients carry in their message or cause (`Connection error.`, `fetch failed`, `connect ECONNREFUSED 172.18.0.5:8081`).
 */
export function piErrorClass(text: string): string {
  const status = /^\s*(\d{3})\b/.exec(text);
  if (status) return `http_${status[1]}`;
  if (/ECONNREFUSED|connection refused/i.test(text)) return 'connection_refused';
  if (/UND_ERR_CONNECT_TIMEOUT|Connect Timeout|connect ETIMEDOUT/i.test(text)) return 'connect_timeout';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return 'dns';
  if (/EHOSTUNREACH|ENETUNREACH/i.test(text)) return 'unreachable';
  if (/ECONNRESET|socket hang up|UND_ERR_SOCKET/i.test(text)) return 'connection_reset';
  if (/^\s*Connection error|fetch failed/i.test(text)) return 'connection_error';
  if (/timed? ?out/i.test(text)) return 'timeout';
  return 'other';
}
/** The classes in which pi's request never reached the gateway. A reset or a timeout after connecting is not one: the gateway may have answered. */
const GATEWAY_UNREACHABLE = new Set(['connection_refused', 'connect_timeout', 'dns', 'unreachable', 'connection_error']);
/** An event type as the log may carry it. */
const eventType = (type: string) => (/^[a-z_]{1,40}$/.test(type) ? type : null);

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const TEXT_BATCH_MS = 150;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The text of an assistant message: its text blocks, in order. */
const textOf = (message: Record<string, unknown>) => (Array.isArray(message.content) ? message.content : [])
  .filter((block): block is { type: 'text'; text: string } => isObject(block) && block.type === 'text' && typeof block.text === 'string')
  .map((block) => block.text).join('');

/** A fixed shell line as the person with `$1` and `$2`: their pi home is made fresh, with this run's settings copied from the run's folder. */
async function freshHome(person: Person, bindingDir: string, runDir: string): Promise<boolean> {
  const done = await runFixed('/bin/sh', ['-c', 'rm -rf -- "$1/pi" && mkdir -m 0700 -- "$1/pi" && cp -- "$2/settings.json" "$2/models.json" "$2/mcp.json" "$1/pi/"',
    'sh', bindingDir, runDir], { env: { PATH: '/usr/bin:/bin' }, cwd: '/', timeoutMs: 30_000, person });
  return done.code === 0 && !done.timedOut;
}

export const installedPi = (paths: PiPaths) => access(paths.cli, constants.R_OK).then(() => access(paths.launcher, constants.R_OK)).then(() => true, () => false);

export async function runPi(config: SupervisorConfig, request: PiRequest, dir: string, person: Person, send: Send): Promise<Outcome> {
  const paths = config.piPaths ?? PI_PATHS;
  const runs = runsOf(config);
  // pi did not start: the step that failed is the run's cause in runtime-manager's line (#1556).
  const crashed = (step: string): Outcome => ({ result: { kind: 'run', runId: request.runId, outcome: 'crashed', answer: null, resetsAt: null, turns: 0,
    cause: { error: step, lastEvent: null } } });
  const mcpUrl = config.mcpUrl ?? `http://${config.egressHost}:8080/mcp`;
  const modelOrigin = config.modelOrigin ?? MODEL_GATEWAY_ORIGIN;
  // pi never runs without its own shell and files (founder decision 2026-11-13, #1441): no sandbox, no run.
  const sandbox: SandboxSetup | null = config.sandbox ?? null;
  if (!sandbox) return crashed('no_sandbox');
  const runDir = join(config.tmpDir, `run-${request.runId}`);
  await rm(runDir, { recursive: true, force: true });
  await mkdir(runDir);
  await chmod(runDir, 0o755);
  let scratch: string;
  try { scratch = await createScratch(sandbox, request.runId, person); } catch { await rm(runDir, { recursive: true, force: true }).catch(() => undefined); return crashed('no_scratch'); }
  const brief = RUN_BRIEF_OWN_TOOLS;
  // pi's own files hold no secret: the run token is named (`$FLUX_RUN_TOKEN`), never written.
  const files: Record<string, unknown> = {
    'settings.json': piSettings(request.model, sandbox.shell),
    'models.json': { providers: { flux: gatewayProvider(request.provider, modelOrigin, request.model, request.pictures === true) } },
    'mcp.json': piMcp(mcpUrl),
  };
  for (const [name, value] of Object.entries(files)) { await writeFile(join(runDir, name), JSON.stringify(value)); await chmod(join(runDir, name), 0o644); }
  const home = join(dir, 'pi');
  const cleanUp = async () => {
    const quiet = await endProcesses(person);
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    if (!quiet) return;
    await removeScratch(scratch, person);
    await removeAsThem(person, home);
    await asThem(person, 'rm -rf -- "$1/tmp" && mkdir -m 0700 -- "$1/tmp"', dir);
    await clearLeftovers(config.tmpDir, person);
  };
  if (!(await freshHome(person, dir, runDir))) { await cleanUp(); return crashed('no_home'); }
  // The broker that starts every shell of the run outside pi's domain (#1437, #1461), as for the CLIs: pi's domain may execute nothing but
  // node and the sandbox, so its `bash` (Flux's sandbox shell) hands each command to the broker. Without it pi would have no shell: the run
  // does not start.
  const broker: Broker | null = await startBroker(sandbox, scratch, runDir, person).catch(() => null);
  if (!broker) { await cleanUp(); return crashed('no_broker'); }

  const work = scratch;
  const env: Record<string, string> = {
    // pi's HOME is its own fresh agent directory (#1441 review): never the person's shared home, where Claude Code keeps its `.claude*`
    // and which Codex reads, so nothing a run of pi writes reaches a later run of any engine.
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', TMPDIR: work, NO_COLOR: '1',
    // The gateway is plain HTTP on runtime-egress, never through its CONNECT proxy (RT-4); pi is given no proxy at all.
    NO_PROXY: config.egressHost, no_proxy: config.egressHost,
    PI_CODING_AGENT_DIR: home, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
    // Node's own compile cache would go to TMPDIR, the scratch: nothing but what the run makes belongs there.
    NODE_DISABLE_COMPILE_CACHE: '1',
    FLUX_SANDBOX_DIR: scratch,
    FLUX_SANDBOX_BROKER: broker.socket,
  };
  const argv = [paths.launcher, paths.cli, ...piArgs(brief, request.model)];
  // pi runs inside the sandbox's outer domain: it writes only its own agent directory and the scratch, and reads those, the run's folder
  // and the system; never the person's shared home or a CLI's. pi is Node itself, never a test image's wrapper, so its domain is production's
  // set in every image (`FLUX_RUNTIME_TEST_EXEC` names a program for Claude Code and Codex only, #1437).
  const [file, args] = [sandbox.binary, ['cli', scratch, '--home', home, '--read', runDir, '--', paths.node, ...argv]] as const;
  // `flux_attach_file` reads a file of the scratch while the run lasts (#1437, files.ts): looked through for the run's own tokens as it passes.
  watchRunSecrets(config, request.runId, request.bindingId, dir, person, [request.runToken, request.modelToken]);
  const allowedFlux = new Set(request.tools.map((tool) => `${PI_MCP_PREFIX}${tool}`));
  const allowed = new Set<string>([...allowedFlux, ...PI_OWN_TOOLS]);

  const result = await new Promise<Extract<SupervisorResult, { kind: 'run' }>>((resolve) => {
    let outcome: RunOutcome | null = null;
    let answer: string | null = null;
    let turns = 0;
    let initSeen = false;
    let resultSeen = false;
    let stopping = false;
    let done = false;
    const timers: NodeJS.Timeout[] = [];
    const child = spawn(file, args, { env, cwd: work, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'], ...asPerson(person) });
    const stopWatching = person && child.pid ? watchRun({ person, cliPid: child.pid, brokerPid: broker.pid, scratch, scratchRoot: sandbox.scratchRoot }) : () => undefined;
    const killGroup = (signal: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, signal); } catch { /* already gone */ } };
    const later = (ms: number, action: () => void) => { const timer = setTimeout(action, ms); timer.unref(); timers.push(timer); return timer; };
    const terminate = (reason: RunOutcome) => { outcome ??= reason; killGroup('SIGTERM'); later(STOP_GRACE_MS, () => killGroup('SIGKILL')); };
    runs.set(request.runId, { bindingId: request.bindingId, stop: () => {
      if (stopping || done) return;
      stopping = true;
      outcome ??= 'stopped';
      killGroup('SIGINT');
      later(STOP_GRACE_MS, () => { killGroup('SIGTERM'); later(STOP_GRACE_MS, () => killGroup('SIGKILL')); });
    } });
    // The words as pi streams them (#1248): batched about every 150 ms into one `text` frame of their message, within the run's bounds.
    let textTurn = 0; let pendingText = ''; let textTimer: NodeJS.Timeout | null = null; let textFrames = 0; let textTotal = 0;
    const flushText = () => {
      if (textTimer) { clearTimeout(textTimer); textTimer = null; }
      while (pendingText && textFrames < TEXT_FRAME_LIMITS.frames && textTotal < TEXT_FRAME_LIMITS.total) {
        let piece = pendingText.slice(0, Math.min(TEXT_FRAME_LIMITS.chars, TEXT_FRAME_LIMITS.total - textTotal));
        const last = piece.charCodeAt(piece.length - 1);
        if (piece.length > 1 && piece.length < pendingText.length && last >= 0xd800 && last <= 0xdbff) piece = piece.slice(0, -1);
        pendingText = pendingText.slice(piece.length);
        textFrames += 1; textTotal += piece.length;
        send({ t: 'run', e: 'text', turn: textTurn, text: piece });
      }
      pendingText = '';
    };
    let notedTurn = 0;
    const sayText = (turn: number, words: string) => {
      const clean = words.split('\u0000').join('');
      if (!clean || turn < 1 || turn === notedTurn) return;
      if (turn !== textTurn) { flushText(); textTurn = turn; }
      pendingText += clean;
      if (!textTimer) { textTimer = setTimeout(flushText, TEXT_BATCH_MS); textTimer.unref(); }
    };
    /**
     * Message `turn` calls a tool (founder check, Hubert 2026-11-17): what it wrote before the call is a working note ("Need a direct
     * image"), never the answer. The words not yet sent are dropped, and the asker's view is told to drop the ones it has.
     */
    const noteText = (turn: number) => {
      if (turn !== textTurn || turn === notedTurn) return;
      notedTurn = turn;
      if (textTimer) { clearTimeout(textTimer); textTimer = null; }
      pendingText = '';
      send({ t: 'run', e: 'note', turn });
    };
    let idle = later(request.caps.idleSeconds * 1000, () => terminate('no_event'));
    later(request.caps.wallClockSeconds * 1000, () => terminate('wall_clock'));

    let assistantMessages = 0;
    /** Whether the model has asked for any tool yet: from then on a request the run got through (#1619). */
    let toolCalled = false;
    let lastAssistant: Record<string, unknown> | null = null;
    /** For the operator's line of a run without an answer (#1556): the last event type pi printed and the class of its error. */
    let lastEvent: string | null = null;
    let errorClass: string | null = null;
    /**
     * The read-back (RT-5): every system message lists the tools pi offers the model (`toolsAdded`). Anything but the run's exact Flux tools
     * and pi's four own tools stops the run with nothing committed; so does a run whose Flux server offered no tool.
     */
    const checkTools = (message: Record<string, unknown>) => {
      const offered = (Array.isArray(message.toolsAdded) ? message.toolsAdded : []).map((tool) => (isObject(tool) && typeof tool.name === 'string' ? tool.name : '\u0000'));
      if (offered.some((name) => !allowed.has(name))) { terminate('local_tool'); return; }
      if (initSeen) return;
      initSeen = true;
      const flux = offered.filter((name) => allowedFlux.has(name));
      send({ t: 'run', e: 'init', tools: flux.filter((name) => INIT_NAME.test(name)).slice(0, 64), servers: [{ name: 'flux', status: flux.length ? 'connected' : 'failed' }] });
      if (!flux.length) terminate('local_tool');
    };
    const handle = (event: Record<string, unknown>) => {
      if (outcome) return;
      const type = typeof event.type === 'string' ? event.type : '';
      lastEvent = eventType(type) ?? lastEvent;
      const message = isObject(event.message) ? event.message : null;
      if (type === 'message_start' && message?.role === 'system') { checkTools(message); return; }
      if (!initSeen && type !== 'session' && type !== 'agent_start' && type !== 'turn_start') {
        // The first thing pi says after it starts is its system message with its tools: anything else first is not the pi Flux reviewed.
        if (type !== 'message_start' && type !== 'message_end') { terminate('local_tool'); return; }
        if (message?.role !== 'system' && message?.role !== 'user') { terminate('local_tool'); return; }
      }
      if (type === 'message_start' && message?.role === 'assistant') { assistantMessages += 1; return; }
      if (type === 'message_update') {
        const delta = isObject(event.assistantMessageEvent) ? event.assistantMessageEvent : null;
        if (delta?.type === 'text_delta' && typeof delta.delta === 'string') sayText(Math.max(1, assistantMessages), delta.delta);
        else if (delta?.type === 'toolcall_start') noteText(Math.max(1, assistantMessages));
        return;
      }
      if (type === 'tool_execution_start') {
        toolCalled = true;
        const name = typeof event.toolName === 'string' ? event.toolName : '';
        if (!allowed.has(name)) { terminate('local_tool'); return; }
        if (allowedFlux.has(name)) {
          const tool = name.slice(PI_MCP_PREFIX.length);
          if (FLUX_TOOL_NAME.test(tool)) send({ t: 'run', e: 'tool', name: tool });
        }
        return;
      }
      if (type === 'message_end' && message?.role === 'assistant') { lastAssistant = message; return; }
      if (type === 'turn_end') {
        turns += 1;
        // The answer is one more turn: a response that asked for tools and leaves no turn for it ends the run at the cap.
        const last = lastAssistant as Record<string, unknown> | null;
        if (last?.stopReason === 'toolUse' && turns >= request.caps.maxTurns) terminate('max_turns');
        return;
      }
      if (type === 'agent_settled') {
        resultSeen = true;
        later(STOP_GRACE_MS, () => { killGroup('SIGTERM'); later(STOP_GRACE_MS, () => killGroup('SIGKILL')); });
        const last = lastAssistant as Record<string, unknown> | null;
        if (event.aborted === true || last?.stopReason === 'aborted') { outcome = stopping ? 'stopped' : 'crashed'; return; }
        if (!last) { outcome = 'crashed'; return; }
        if (last.stopReason === 'error') {
          const words = typeof last.errorMessage === 'string' ? last.errorMessage : '';
          errorClass = piErrorClass(words);
          outcome = classifyPiError(words, { toolCalled });
          return;
        }
        const text = textOf(last);
        if (Buffer.byteLength(text, 'utf8') > request.caps.maxAnswerBytes) outcome = 'answer_too_large';
        else { answer = text; outcome = 'completed'; }
      }
      // session, agent_start, turn_start, user messages, tool results and updates, queue, compaction and retry events carry nothing for Flux.
    };

    let pending: Buffer = Buffer.alloc(0);
    let total = 0;
    const seen: string[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_STDOUT_BYTES) { terminate('unknown'); return; }
      clearTimeout(idle);
      if (!outcome) idle = later(request.caps.idleSeconds * 1000, () => terminate('no_event'));
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        const newline = pending.indexOf(0x0a);
        if (newline === -1) break;
        const line = pending.subarray(0, newline).toString('utf8').trim();
        pending = pending.subarray(newline + 1);
        if (!line) continue;
        let event: unknown;
        if (config.piDiagnostics && seen.length < 400) seen.push(line.slice(0, 600));
        try { event = JSON.parse(line); } catch { terminate('unknown'); return; }
        if (!isObject(event)) { terminate('unknown'); return; }
        handle(event);
      }
      if (pending.length > MAX_LINE_BYTES) terminate('unknown');
    });
    // pi's stderr is drained and dropped: never read, kept or logged (a test may ask for it, piDiagnostics).
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { if (config.piDiagnostics && stderr.length < 64_000) stderr += chunk.toString('utf8'); });
    child.stdin.on('error', () => undefined);
    // The run's two tokens on the first line, for the launcher only; then the request, which pi reads as its prompt.
    child.stdin.end(`${JSON.stringify({ run: request.runToken, model: request.modelToken })}\n${request.prompt}`);
    const settle = (code: number | null) => {
      if (done) return;
      done = true;
      flushText();
      stopWatching();
      for (const timer of timers) clearTimeout(timer);
      killGroup('SIGKILL');
      if (!outcome) outcome = resultSeen ? 'unknown' : stopping ? 'stopped' : code === 0 || pending.length ? 'unknown' : 'crashed';
      if (config.piDiagnostics) void readFile(join(home, 'mcp.log'), 'utf8').catch(() => '').then((mcpLog) => config.piDiagnostics!({ stderr, mcpLog, events: [`outcome ${outcome}`, ...seen] }));
      // A run without an answer always says why in runtime-manager's line (#1556): pi's error class, or how pi ended, and its last event.
      const cause = outcome === 'completed' || outcome === 'stopped' ? null
        : { error: errorClass ?? (resultSeen || outcome !== 'crashed' ? outcome : code === null ? 'no_result' : `exit_${code}`), lastEvent };
      resolve({ kind: 'run', runId: request.runId, outcome, answer: outcome === 'completed' ? answer : null, resetsAt: null, turns, ...(cause ? { cause } : {}) });
    };
    child.on('error', () => settle(null));
    child.on('close', (code) => settle(code));
  });
  runs.delete(request.runId);
  forgetCredentials(config, request.runId);
  finishedOf(config).set(request.runId, Date.now());
  broker.stop();
  await cleanUp();
  return { result };
}
