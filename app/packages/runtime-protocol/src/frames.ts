import { BINDING_ID, BOOT_ID, FLUX_TOOL_NAME, MODEL_ID, RUNTIME_CLIENTS, SLOT_NAME, UUID, type RuntimeClient } from './names.js';
import { RUN_CAP_BOUNDS, SUPERVISOR_REQUESTS, type SupervisorRequestKind } from './requests.js';
import { arrayOf, bool, int, isPlainObject, literal, object, oneOf, str, text, type Check } from './shape.js';

// What a supervisor answers: a stream of newline-delimited JSON frames. The manager reads it with the
// bounded reader in ndjson.ts and checks every frame against these closed shapes, because this stream
// is where a compromised slot would try to reach the manager (F-022 "Network").

export const SUPERVISOR_ERRORS = [
  'unauthorized', 'unknown_request', 'invalid_request', 'busy', 'client_off', 'not_installed',
  'no_binding', 'binding_mismatch', 'binding_unsafe', 'binding_too_large', 'not_available', 'internal',
] as const;
export type SupervisorError = (typeof SUPERVISOR_ERRORS)[number];

export const STEP_OUTCOMES = ['ok', 'failed', 'timeout', 'not_installed', 'skipped'] as const;
export type StepOutcome = (typeof STEP_OUTCOMES)[number];

/**
 * The most binding directories a report lists: every person who can have their own user id in the runtime (#860). A
 * technical bound nobody meets; `/data` entries past it count as `other`, which takes the runtime out of use.
 */
export const MAX_REPORTED_BINDINGS = 40_000;

export interface SlotReport {
  slot: string;
  bootId: string;
  /** `/data`: binding directories (UUID names that are real directories) and any other entries. */
  data: { bindings: string[]; other: number };
  /** Which CLIs are present (Claude Code from the tools volume, Codex in the image). */
  installed: Record<RuntimeClient, boolean>;
  /** The operator's `FLUX_AGENT_RUNTIME` as the slot reads it. */
  enabled: RuntimeClient[];
  /** How many agents can run here at once (#860): worked out from memory, or the operator's `FLUX_RUNTIME_MAX_RUNS`. */
  capacity: number;
  /** The runs it has, and the ones that ended a moment ago: a working row not listed here has lost its run (#860). */
  running: string[];
}

/**
 * What a CLI's own status command reports, reduced in the slot to display facts (F-022 "Sign-in as in a
 * terminal", step 5): the authentication method, the plan if reported, a masked account label and a
 * digest of the account's identity for the account-change notice. Never the address itself, never a
 * credential.
 */
export interface ClientFacts {
  /** `claude auth status`'s `authMethod` (`claude.ai`, `api_key`, …), or `unknown`. */
  authMethod: string;
  plan: string | null;
  /** `a***@example.org`: the first character of the address and its domain. */
  accountLabel: string | null;
  /** SHA-256 (hex) of the account's address and organization; compared, never shown. */
  accountDigest: string | null;
}

export const AUTH_METHOD = /^[a-z][a-z0-9_.-]{0,31}$/;
export const PLAN_LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,39}$/;
export const ACCOUNT_LABEL = /^[A-Za-z0-9*]\*\*\*@[A-Za-z0-9.*-]{1,70}$/;
export const ACCOUNT_DIGEST = /^[0-9a-f]{64}$/;

export interface ClientStatus {
  client: RuntimeClient;
  signedIn: boolean;
  /** Only when signed in and the CLI reported them. */
  facts: ClientFacts | null;
  /** Checked by `stat` only, never read: present with mode 0600, missing, or too open. */
  credentialFile: 'ok' | 'missing' | 'loose_mode';
  bindingBytes: number;
  bindingOverLimit: boolean;
}

/**
 * One model the signed-in CLI offers its account (#1332), reduced in the slot: the id Flux stores and passes to the CLI's own model option
 * (`opus`, `gpt-6.1-sol`), the name and the one-line note the CLI gives it, whether it is the CLI's own default, and whether it takes pictures.
 * Hidden models and Fable never get here (the slot drops them).
 */
export interface PlanModel { id: string; name: string; note: string; default: boolean; seesPictures: boolean }
/** The most models one CLI's list may carry; a longer one is cut by the slot, not refused. */
export const MAX_PLAN_MODELS = 64;
export const PLAN_MODEL_LIMITS = { name: 80, note: 200 } as const;

/**
 * How a run ended in the slot (F-022 T5: each end has its own state). `completed`: the CLI's result is the
 * answer. `local_tool`: its start-up tool list named anything but the run's exact Flux tools or a connected
 * Flux server, and it was stopped. `unknown`: its stream broke; nothing is known about what it did.
 * `input_too_large` (#1129): the model refused the request as longer than its context window (Claude Code's `prompt_too_long`, Codex's
 *   `context_length_exceeded`).
 * `model_unavailable`: the CLI said the chosen model is not available to the account (F-027 AST-11).
 * `budget` and `credits` (#1441, pi only): Flux's model gateway refused a request because the key's daily budget is used (CA-3, #854), or
 *   the provider said the key's API credits ran out. Nothing falls back to another connection.
 * `gateway_unreachable` (#1556, pi only): pi could not connect to Flux's model gateway (refused, timed out, no such host); the provider was
 *   never asked, so it is no provider failure. Only before the run's first tool call (#1619): after one the gateway had answered, and a lost
 *   connection ends the run as `crashed`.
 */
export const RUN_OUTCOMES = [
  'completed', 'stopped', 'local_tool', 'sign_in_again', 'plan_limit', 'max_turns', 'wall_clock', 'no_event', 'crashed', 'answer_too_large', 'unknown', 'refused',
  'model_unavailable', 'input_too_large', 'budget', 'credits', 'gateway_unreachable',
] as const;
/**
 * Why a run ended without an answer, for the operator's log line only (#1556): the class of the engine's error (`connection_refused`,
 * `connect_timeout`, `dns`, `http_502`, `no_result`, `exit_1`…) and the type of the last event it printed. Never its words or content.
 */
export interface RunCause { error: string; lastEvent: string | null }
export const RUN_CAUSE = /^[a-z0-9_]{1,40}$/;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** A plan's remaining usage, as the slot passes it on (#854): the most-used window's share left, which window, when it resets. */
export interface RunUsage { leftPercent: number; window: 'five_hour' | 'weekly' | null; resetsAt: string | null }

/** A name in the CLI's start-up list (a tool, or an MCP server), reduced by the slot; never its arguments. */
export const INIT_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
export const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/**
 * A result address of a Claude Code web search, as the slot passes it on (#1065): an http(s) address of at most 2048 characters with no
 * space or control character. The worker normalizes it like any address (C-30).
 */
// eslint-disable-next-line no-control-regex
export const WEB_ADDRESS = /^https?:\/\/[^\s\u0000-\u001f\u007f]{1,2040}$/i;
/** The most result addresses one search reports, and the longest query: what one `personal_run_web_searches` row holds of a search. */
export const SEARCH_FRAME_LIMITS = { results: 100, query: 300, queries: 10 } as const;
/**
 * The CLI's words as it writes them (#1248): one `text` frame holds at most `chars` of them, and a run sends at most `frames` such frames
 * and `total` UTF-16 units in all (batched about every 150 ms); past that its words are not sent, and the answer still comes whole at the end.
 */
export const TEXT_FRAME_LIMITS = { chars: 4096, frames: 1024, total: 512 * 1024 } as const;

/**
 * What a run reports while it runs: the CLI's start-up lists, then each Flux tool it calls. With the web on (#1065, C-30) also each of
 * the CLI's own searches: `search` when the CLI starts it (the run's `n`th search, and its query when the CLI shows it then), then
 * `found` with the addresses its result entries hold (none for an error) and, for Codex, whose item names its queries only at the end,
 * the queries. The worker records them in this order. With them, `text`: the words the CLI writes, batched (#1248).
 */
export type RunFrame =
  /** `own`: the run has the CLI's own shell and file tools, in Flux's per-run sandbox (#1437); the worker lets exactly those through then. */
  | { t: 'run'; e: 'init'; tools: string[]; servers: { name: string; status: string }[]; own?: true }
  | { t: 'run'; e: 'tool'; name: string }
  | { t: 'run'; e: 'search'; n: number; query: string }
  | { t: 'run'; e: 'found'; n: number; results: string[]; queries?: string[] }
  /** The CLI's words of its `turn`th message, as it writes them (#1248). */
  | { t: 'run'; e: 'text'; turn: number; text: string }
  /**
   * The `turn`th message calls a tool (founder check, Hubert 2026-11-17): its words were a working note before the tool ("Need a direct
   * image"), not the answer, and the asker's view drops them; the working line says the step.
   */
  | { t: 'run'; e: 'note'; turn: number };

export type SupervisorResult =
  | { kind: 'bind'; bindingId: string }
  /** The CLI's answer (at most the run's answer size) only when `completed`. */
  | { kind: 'run'; runId: string; outcome: RunOutcome; answer: string | null; resetsAt: string | null; turns: number;
    /** Codex only: the plan's remaining usage as its app-server reported it after the run (#854); display facts only. */
    usage?: RunUsage | null;
    /** Why it ended without an answer, when the slot knows (pi, #1556): logged by runtime-manager, never shown or stored. */
    cause?: RunCause }
  | { kind: 'status'; slot: SlotReport }
  | { kind: 'status'; client: ClientStatus }
  /** The models the CLI offers the signed-in account, at least one (a CLI that lists none is `not_available`). */
  | { kind: 'models'; client: RuntimeClient; models: PlanModel[] }
  | { kind: 'logout'; client: RuntimeClient; logout: StepOutcome }
  /** `deleted`: nothing of the person is left: no directory and no process under their user id. */
  | { kind: 'release'; bindingId: string; logout: Record<RuntimeClient, StepOutcome>; deleted: boolean }
  | { kind: 'stop'; runId: string; state: 'not_running' | 'stopping' }
  /** The sign-in console ended: the CLI exited or reached the console's lifetime; then its status. */
  | { kind: 'login'; client: RuntimeClient; ended: 'exited' | 'timed_out'; exitCode: number | null; status: ClientStatus };

/**
 * The one exception to "nothing parses console output" (F-027 AST-1, A12; #281): during `codex login
 * --device-auth` the slot recognises the verification URL and the one-time code in the CLI's output, in
 * memory, so the sign-in card can draw them; and the two failures Journey 6 names. Never stored or logged.
 */
export const DEVICE_URL = /^https:\/\/auth\.openai\.com\/codex\/device$/;
export const DEVICE_CODE = /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/;
/** Claude Code's sign-in page (`claude auth login`): only Anthropic's own https hosts, one URL of a few hundred characters. */
export const CLAUDE_SIGN_IN_URL = /^https:\/\/(?:claude\.com|platform\.claude\.com|claude\.ai)\/[\w./-]{1,64}\?[\w%.~+=&:-]{1,1500}$/;
/**
 * Antigravity's sign-in page (`agy acp --login`, C-82): Google's OAuth page with the CLI's own client and PKCE challenge, observed with
 * agy 1.5.26 on 2026-12-08 (docs/product/research/antigravity-2026-12.md §6).
 */
export const GOOGLE_SIGN_IN_URL = /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[\w%.~+=&:-]{1,1500}$/;
/** A sign-in page the card may open: Claude Code's or Antigravity's. */
export const SIGN_IN_URL = new RegExp(`${CLAUDE_SIGN_IN_URL.source}|${GOOGLE_SIGN_IN_URL.source}`);
/** `not_eligible` (C-82): Google refused the account for Antigravity (its own eligibility check, `agy usage`), so nothing stays signed in. */
export const SIGN_IN_PROBLEMS = ['device_auth_disabled', 'code_expired', 'not_eligible'] as const;
export type SignInProblem = (typeof SIGN_IN_PROBLEMS)[number];
export type SignInFrame =
  | { t: 'signin'; e: 'device'; url: string; code: string }
  | { t: 'signin'; e: 'url'; url: string }
  | { t: 'signin'; e: 'problem'; problem: SignInProblem };

export type SupervisorFrame =
  | { t: 'accepted'; kind: SupervisorRequestKind; bootId: string }
  | SignInFrame
  | { t: 'step'; step: 'logout' | 'delete' | 'verify'; outcome: StepOutcome; client?: RuntimeClient }
  | { t: 'result'; result: SupervisorResult }
  /** Sign-in console only: the PTY started, or its command ended (by exiting or after the lifetime). */
  | { t: 'console'; state: 'started' | 'exited' | 'timed_out' }
  | RunFrame
  | { t: 'error'; code: SupervisorError };

const client = oneOf(RUNTIME_CLIENTS);
const outcome = oneOf(STEP_OUTCOMES);
const perClient = <T>(check: Check<T>) => object({ claude_code: check, codex: check, antigravity: check }) as unknown as Check<Record<RuntimeClient, T>>;
const enabled: Check<RuntimeClient[]> = (value): value is RuntimeClient[] =>
  arrayOf(client, RUNTIME_CLIENTS.length)(value) && new Set(value).size === value.length;

export const isSlotReport: Check<SlotReport> = object({
  slot: str(SLOT_NAME, 12),
  bootId: str(BOOT_ID, 36),
  data: object({ bindings: arrayOf(str(BINDING_ID, 36), MAX_REPORTED_BINDINGS), other: int(0, 1_000_000) }),
  installed: perClient(bool),
  enabled,
  capacity: int(1, 9999),
  running: arrayOf(str(UUID, 36), MAX_REPORTED_BINDINGS),
}) as unknown as Check<SlotReport>;

const nullable = <T>(check: Check<T>): Check<T | null> => (value): value is T | null => value === null || check(value);
const isClientFacts = object({
  authMethod: str(AUTH_METHOD, 32), plan: nullable(str(PLAN_LABEL, 40)), accountLabel: nullable(str(ACCOUNT_LABEL, 80)), accountDigest: nullable(str(ACCOUNT_DIGEST, 64)),
}) as unknown as Check<ClientFacts>;

const isClientStatus = object({
  client, signedIn: bool, facts: nullable(isClientFacts), credentialFile: oneOf(['ok', 'missing', 'loose_mode'] as const),
  bindingBytes: int(0, Number.MAX_SAFE_INTEGER), bindingOverLimit: bool,
}) as unknown as Check<ClientStatus>;

const isPlanModel = object({ id: str(MODEL_ID, 64), name: text(PLAN_MODEL_LIMITS.name, 1), note: text(PLAN_MODEL_LIMITS.note), default: bool, seesPictures: bool }) as unknown as Check<PlanModel>;
const nullableIso = nullable(str(ISO_INSTANT, 30));
const isRunUsage = object({ leftPercent: int(0, 100), window: nullable(oneOf(['five_hour', 'weekly'] as const)), resetsAt: nullableIso }) as unknown as Check<RunUsage>;
const isRunCause = object({ error: str(RUN_CAUSE, 40), lastEvent: nullable(str(RUN_CAUSE, 40)) }) as unknown as Check<RunCause>;
const RESULTS: Check<SupervisorResult>[] = [
  object({ kind: literal('bind'), bindingId: str(BINDING_ID, 36) }),
  object({ kind: literal('run'), runId: str(UUID, 36), outcome: oneOf(RUN_OUTCOMES), answer: nullable(text(RUN_CAP_BOUNDS.maxAnswerBytes.max)),
    resetsAt: nullableIso, turns: int(0, 1000) }, { usage: nullable(isRunUsage), cause: isRunCause }),
  object({ kind: literal('status'), slot: isSlotReport }),
  object({ kind: literal('status'), client: isClientStatus }),
  object({ kind: literal('models'), client, models: (value: unknown): value is PlanModel[] => arrayOf(isPlanModel, MAX_PLAN_MODELS, 1)(value) && new Set(value.map((model) => model.id)).size === value.length }),
  object({ kind: literal('logout'), client, logout: outcome }),
  object({ kind: literal('release'), bindingId: str(BINDING_ID, 36), logout: perClient(outcome), deleted: bool }),
  object({ kind: literal('stop'), runId: str(UUID, 36), state: oneOf(['not_running', 'stopping'] as const) }),
  object({ kind: literal('login'), client, ended: oneOf(['exited', 'timed_out'] as const), exitCode: nullable(int(-1, 255)), status: isClientStatus }),
] as unknown as Check<SupervisorResult>[];

export const isSupervisorResult: Check<SupervisorResult> = (value): value is SupervisorResult => RESULTS.some((check) => check(value));

const FRAMES: Check<SupervisorFrame>[] = [
  object({ t: literal('accepted'), kind: oneOf(SUPERVISOR_REQUESTS), bootId: str(BOOT_ID, 36) }),
  object({ t: literal('step'), step: oneOf(['logout', 'delete', 'verify'] as const), outcome }, { client }),
  object({ t: literal('result'), result: isSupervisorResult }),
  object({ t: literal('error'), code: oneOf(SUPERVISOR_ERRORS) }),
  object({ t: literal('console'), state: oneOf(['started', 'exited', 'timed_out'] as const) }),
  object({ t: literal('signin'), e: literal('device'), url: str(DEVICE_URL, 64), code: str(DEVICE_CODE, 17) }),
  object({ t: literal('signin'), e: literal('url'), url: str(SIGN_IN_URL, 1600) }),
  object({ t: literal('signin'), e: literal('problem'), problem: oneOf(SIGN_IN_PROBLEMS) }),
  object({ t: literal('run'), e: literal('init'), tools: arrayOf(str(INIT_NAME, 128), 64),
    servers: arrayOf(object({ name: str(INIT_NAME, 128), status: str(/^[a-z_-]{1,32}$/, 32) }), 16) }, { own: (value: unknown): value is true => value === true }),
  object({ t: literal('run'), e: literal('tool'), name: str(FLUX_TOOL_NAME, 67) }),
  object({ t: literal('run'), e: literal('search'), n: int(1, Number.MAX_SAFE_INTEGER), query: text(SEARCH_FRAME_LIMITS.query) }),
  object({ t: literal('run'), e: literal('found'), n: int(1, Number.MAX_SAFE_INTEGER), results: arrayOf(str(WEB_ADDRESS, 2048), SEARCH_FRAME_LIMITS.results) },
    { queries: arrayOf(text(SEARCH_FRAME_LIMITS.query, 1), SEARCH_FRAME_LIMITS.queries) }),
  object({ t: literal('run'), e: literal('text'), turn: int(1, Number.MAX_SAFE_INTEGER), text: text(TEXT_FRAME_LIMITS.chars, 1) }),
  object({ t: literal('run'), e: literal('note'), turn: int(1, Number.MAX_SAFE_INTEGER) }),
] as unknown as Check<SupervisorFrame>[];

/** The frame, or null when the value is not exactly one of the closed frame shapes. */
export function parseSupervisorFrame(value: unknown): SupervisorFrame | null {
  if (!isPlainObject(value)) return null;
  return FRAMES.some((check) => check(value)) ? (value as SupervisorFrame) : null;
}

/** The result kind a request kind may answer with (status answers with a slot or client report). */
export function resultMatches(kind: SupervisorRequestKind, result: SupervisorResult): boolean {
  return result.kind === kind;
}
