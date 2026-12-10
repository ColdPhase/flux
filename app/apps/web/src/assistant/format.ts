import { assistantModelName, type AgentRuntimePayer, type AssistantRun, type AssistantRunStatus, type PersonalAssistantStatus } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';
import { usd } from '../ai/usd';
import { t, type Values } from '../i18n';
import { formatDate, formatTime } from '../i18n/format';

// Words of the personal assistant (#57 design, #68). Calm and exact: they say what happened, who
// pays and that human work goes on. They never promise what the server did not do. They are plain functions that read the
// messages of the `assistant` area through the global `t`; a component that shows them calls `useT('assistant')` (it loads the area).

export function dollars(cents: number) {
  return usd(cents / 100, 2);
}

export function micros(value: number) {
  return usd(value / 1_000_000, value > 0 && value < 10_000 ? 3 : 2);
}

/** A price per 1M tokens in micro-dollars, with the precision small prices need ($0.075). */
export function perMillion(value: number) {
  return usd(value / 1_000_000, value % 10_000 === 0 ? 2 : 4);
}

/** What a run recorded, in the words of the list: "Sonnet", or the plan's default for a run before the choice existed. */
export const runModelName = (model: string) => (model === 'claude-code' || model === 'codex' || model === 'antigravity' ? t('assistant.model.planDefault') : t('assistant.model.named', { name: assistantModelName(model) }));

export const WORKING: readonly AssistantRunStatus[] = ['queued', 'reading', 'dispatching'];
export const isWorking = (run: AssistantRun) => WORKING.includes(run.status);
/** A run on the owner's own Claude Code (F-022 AIM-3); older answers and stubs have no engine. */
export const onRuntime = (run: Pick<AssistantRun, 'engine'>) => run.engine === 'runtime';

/** The name of one of the person's connections (#854): "Claude plan", "ChatGPT plan", "Google AI plan" or "API key". */
export const connectionName = (connection: string) => (connection === 'claude_plan' ? t('assistant.connection.claudePlan') : connection === 'chatgpt_plan' ? t('assistant.connection.chatgptPlan')
  : connection === 'google_plan' ? t('assistant.connection.googlePlan') : t('assistant.connection.apiKey'));

/** The vendor names of the owner's CLI (F-022 T6 #281, C-82): Claude and Claude Code, ChatGPT and Codex, or Google and Antigravity. */
export type RuntimeClientName = 'claude_code' | 'codex' | 'antigravity' | null | undefined;
export const runtimeNames = (client: RuntimeClientName) => (client === 'codex'
  ? { cli: 'Codex', plan: 'ChatGPT', account: t('assistant.payer.accountCodex') } // i18n-skip: product names
  : client === 'antigravity' ? { cli: 'Antigravity', plan: 'Google', account: t('assistant.payer.accountGoogle') } // i18n-skip: product names
  : { cli: 'Claude Code', plan: 'Claude', account: t('assistant.payer.accountClaude') }); // i18n-skip: product names
/** A run's CLI, from the vendor its consent named. */
export const runClient = (run: Pick<AssistantRun, 'runtimeClient'>): RuntimeClientName => run.runtimeClient ?? 'claude_code';

/** The payer of a runtime assistant in plain words (the genitive, after "w ramach" in Polish), from the CLI's reported method (F-022 "Payer and data"). */
export function runtimePayerText(payer: AgentRuntimePayer | null | undefined, client?: RuntimeClientName) {
  switch (payer) {
    case 'claude_plan': return t('assistant.payer.claudePlan');
    case 'anthropic_console': return t('assistant.payer.anthropicConsole');
    case 'chatgpt_plan': return t('assistant.payer.chatgptPlan');
    case 'openai_api': return t('assistant.payer.openaiApi');
    case 'google_plan': return t('assistant.payer.googlePlan');
    default: return runtimeNames(client).account;
  }
}
/** Whether an instant falls today, tomorrow or later (the reader's calendar). */
function dayOf(iso: string): 'today' | 'tomorrow' | 'later' {
  const at = new Date(iso);
  const now = new Date();
  if (at.toDateString() === now.toDateString()) return 'today';
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  return at.toDateString() === tomorrow.toDateString() ? 'tomorrow' : 'later';
}
/** "Thu 14:00": a day within the week with its time, as the language writes it. */
const WEEKDAY = { weekday: 'short', hour: 'numeric', minute: '2-digit' } as const;
/** "at 14:00" today, otherwise "tomorrow at 0:00" or the day: when a paused request starts again. */
export function resumeWords(iso: string) {
  const day = dayOf(iso);
  if (day === 'today') return t('assistant.when.today', { time: formatTime(iso) });
  return day === 'tomorrow' ? t('assistant.when.tomorrow', { time: formatTime(iso) }) : t('assistant.when.day', { day: formatDate(iso, WEEKDAY) });
}
/** "14:00", "tomorrow at 0:00" or the day: the end of a limit, after "until". */
function untilWords(iso: string) {
  const day = dayOf(iso);
  if (day === 'today') return formatTime(iso);
  return day === 'tomorrow' ? t('assistant.until.tomorrow', { time: formatTime(iso) }) : formatDate(iso, WEEKDAY);
}
/** #854: "Claude limit reached, resumes at 14:00", or without a time when the plan gave none. */
export const planLimitLine = (plan: string, resetsAt: string | null | undefined) =>
  resetsAt ? t('assistant.limit.resumes', { plan, when: resumeWords(resetsAt) }) : t('assistant.limit.reached', { plan });
/** The short words of a run that waits for the API key's next day (train 37 row 36): what the working card says, where a sentence does not fit. */
export const budgetWaiting = () => t('assistant.budget.waiting');
/** The whole truth of that wait, for its owner: when it starts again and where the budget is raised (#854, train 37 rows 36-37). */
export const budgetWaitText = (resumesAt: string) => t('assistant.budget.waitText', { when: resumeWords(resumesAt) });
/** A run that waits, queued, for the key's next day: never "getting ready" or "working" (train 37 row 36). */
export const waitsForBudget = (run: Pick<AssistantRun, 'status' | 'endReason' | 'resumesAt'>) => run.status === 'queued' && run.endReason === 'budget' && !!run.resumesAt;
/** The line of a request paused by its connection's limit, waiting to start again by itself (#854). */
export function pausedLine(run: Pick<AssistantRun, 'endReason' | 'resumesAt' | 'planLimitResetsAt' | 'runtimeClient'>): string | null {
  if (!run.resumesAt) return null;
  if (run.endReason === 'budget') return budgetWaitText(run.resumesAt);
  // Without a time from the plan the line has none: Flux tries again later, and that is not the plan's reset.
  return planLimitLine(runtimeNames(run.runtimeClient ?? 'claude_code').plan, run.planLimitResetsAt);
}

/** The owner's working line while a run is in flight. */
export function workingText(run: AssistantRun) {
  if (run.stopRequested) return t('assistant.working.stopping');
  // #860: the server runs as many agents as fit in its memory; the others wait for room.
  if (run.endReason === 'no_room') return t('assistant.working.noRoom');
  // A request paused by its connection's limit says when it starts again (#854); there is no button to switch.
  const paused = pausedLine(run);
  if (paused) return paused;
  // F-027 AST-10: one plain word while the owner's own Claude Code works.
  if (onRuntime(run)) return t('assistant.working.working');
  switch (run.status) {
    case 'queued': return t('assistant.working.queued');
    case 'reading': return t('assistant.working.reading');
    default: return t('assistant.working.thinking');
  }
}

/** One finished line of a run that ended: the message, and what it needs (every line also says what a run changed before it ended, `changed`). */
interface Ended { key: string; values?: Values }

/**
 * Why a run on the owner's own Claude Code ended without an answer (F-027 AST-10 Journey 6, F-022 T5: each
 * end has its own words). Read-only runs change nothing, so each line says so.
 */
function runtimeEndedText(run: AssistantRun): Ended | null {
  const { cli, plan } = runtimeNames(runClient(run));
  switch (run.endReason) {
    // #854: one calm line; the request waits and starts again by itself when the plan resets. Nothing switches to another connection.
    case 'plan_limit': return run.planLimitResetsAt ? { key: 'assistant.ended.limitUntil', values: { plan, when: untilWords(run.planLimitResetsAt) } } : { key: 'assistant.ended.limit', values: { plan } };
    case 'sign_in_again': return { key: 'assistant.ended.signIn', values: { plan } };
    case 'refused': return { key: 'assistant.ended.refused', values: { plan } };
    case 'model_unavailable': return { key: 'assistant.ended.modelUnavailable', values: { plan, model: runModelName(run.model) } };
    case 'no_event': case 'crashed': return { key: 'assistant.ended.notAnswering', values: { plan } };
    case 'unknown': return { key: 'assistant.ended.unknown', values: { plan } };
    case 'wall_clock': return { key: 'assistant.ended.wallClock' };
    case 'max_turns': return { key: 'assistant.ended.maxTurns' };
    case 'answer_too_large': return { key: 'assistant.ended.answerTooLarge' };
    case 'local_tool': return { key: 'assistant.ended.localTool', values: { cli } };
    case 'slot_busy': return { key: 'assistant.ended.slotBusy', values: { cli } };
    default: return null;
  }
}

/**
 * Why a run ended without an answer. It says that nothing was posted, unless the run changed things before it ended: then the same line
 * says how many changes were made, and the run's message below lists them with Undo (AST-6 "No silent edits").
 */
export function endedText(run: AssistantRun, changed = 0): string | null {
  const ended = endedWords(run);
  return ended ? t(ended.key, { ...ended.values, changed: Math.max(0, changed) }) : null;
}

function endedWords(run: AssistantRun): Ended | null {
  // AG-10: turning AI off in the space stops a run at once, and its owner is told in the thread where they asked.
  if (run.endReason === 'ai_off') return { key: 'assistant.ended.aiOff' };
  if (run.endReason === 'mcp_results_too_large') return { key: 'assistant.ended.tooMuch' };
  // When it comes back and what the owner can do (v0.2.1 release gate, J34): the day's budget starts again tomorrow, and Connect AI raises it.
  if (run.endReason === 'budget') return { key: 'assistant.ended.budget' };
  if (run.endReason === 'credits') return { key: 'assistant.ended.credits' };
  // #1556: the AI provider was never asked; the path inside this server is broken, which only whoever runs Flux can fix.
  if (run.endReason === 'gateway_unreachable') return { key: 'assistant.ended.gateway' };
  if (onRuntime(run)) {
    const words = runtimeEndedText(run);
    if (words) return words;
  }
  switch (run.status) {
    case 'stopped': return { key: 'assistant.ended.stopped' };
    case 'denied': return { key: 'assistant.ended.denied' };
    case 'paused': return { key: 'assistant.ended.paused' };
    case 'revoked': return { key: 'assistant.ended.revoked' };
    case 'cap_reached': return { key: 'assistant.ended.capReached' };
    case 'unavailable': return { key: 'assistant.ended.unavailable' };
    case 'input_too_large': return { key: 'assistant.ended.inputTooLarge' };
    case 'provider_failed': return { key: 'assistant.ended.providerFailed' };
    default: return null;
  }
}

export const canRetry = (run: AssistantRun) => run.endReason !== 'ai_off' && (run.status === 'provider_failed' || run.status === 'stopped' || run.endReason === 'gateway_unreachable')
  || (onRuntime(run) && (run.endReason === 'slot_busy' || run.endReason === 'wall_clock' || run.endReason === 'max_turns' || run.endReason === 'plan_limit'));

export type AskState =
  | { kind: 'ready'; note: string }
  | { kind: 'blocked'; note: string; action: 'connect' | 'settings' | 'tell' | 'join' | null; actionLabel?: string;
      /** A second way out (Journey 6: "Connect an API key"). */
      also?: { action: 'key'; label: string } };

/**
 * A guest has no AI (AG-2) and cannot connect any: the one line says who can change that, wherever it is said (Settings › AI, the composer).
 */
export const guestAiLine = () => t('assistant.ask.guest');

/**
 * Whether the person can have an assistant on this server: they have one, or the server runs AI they could connect (an API key or a plan). Without
 * either, `/ai` is not offered (nothing appears that the person cannot use, #1424) and Connect AI, which could connect nothing, is not opened.
 */
export const canHaveAi = (status: PersonalAssistantStatus | null) => !status || status.state !== 'not_enabled'
  || status.setup.provider === 'on' || status.setup.runtime.state !== 'off';

/** The state offers Connect your AI: `/ai` chosen in it opens the one Connect AI window at once (#1424, E-3). */
export const connectsFirst = (state: AskState) => state.kind === 'blocked' && state.action === 'connect';

/**
 * What ask mode says under "Your assistant", from the caller's own status. `outside` is a company owner or admin who can open this
 * space without being in it: their assistant works only where they are (C-15), so nothing else matters until they add themselves.
 * A guest has no AI (AG-2): there is nothing to connect or ask, so no action, whatever the status says (#1034); the line says who to ask.
 * Someone with no assistant yet gets Connect your AI, the one Connect AI window (#1424); on a server that runs no AI the line says so, as
 * Settings › AI does, and offers nothing.
 */
export function askState(status: PersonalAssistantStatus | null, outside = false, guest = false): AskState {
  if (guest) return { kind: 'blocked', note: guestAiLine(), action: null };
  if (outside) return { kind: 'blocked', note: t('assistant.ask.outside'), action: 'join', actionLabel: t('assistant.ask.addMe') };
  if (!status) return { kind: 'blocked', note: t('assistant.ask.checking'), action: null };
  const runtime = status.enablement?.engine === 'runtime';
  switch (status.state) {
    case 'ready': return { kind: 'ready', note: t('assistant.ask.ready', { payer: runtime ? runtimePayerText(status.setup.runtime?.payer, status.setup.runtime?.client) : t('assistant.payer.apiKey') }) };
    // Short, so the line and Connect your AI share one row beside the chip on a phone (round 14: the link stood alone on a second line).
    case 'not_enabled': return canHaveAi(status) ? { kind: 'blocked', note: t('assistant.ask.notSetUp'), action: 'connect', actionLabel: t('assistant.ask.connect') }
      : { kind: 'blocked', note: t('assistant.ask.serverOff'), action: null };
    // #854: the API key's one daily budget; a request asked now waits for the key's next day.
    case 'capped': return { kind: 'ready', note: t('assistant.ask.capped', { budget: dollars(status.today?.budgetCents ?? 0), when: status.today ? resumeWords(status.today.resetsAt) : t('assistant.when.tomorrowOnly') }) };
    default:
      // Journey 6: this Flux does not allow subscription sign-in. Tell whoever runs it, or use a key of your own.
      if (status.unavailableReason === 'runtime_off') return { kind: 'blocked', note: unavailableText(status), action: 'tell', actionLabel: t('assistant.ask.tell'), also: { action: 'key', label: t('assistant.ask.key') } };
      return { kind: 'blocked', note: unavailableText(status), action: 'settings', actionLabel: t('assistant.ask.settings') };
  }
}

export function unavailableText(status: PersonalAssistantStatus) {
  switch (status.unavailableReason) {
    case 'runtime_sign_in': return t('assistant.unavailable.signIn', { plan: runtimeNames(status.setup.runtime?.client).plan });
    case 'runtime_off': return t('assistant.unavailable.runtimeOff');
    case 'provider_off': return t('assistant.unavailable.providerOff');
    case 'connection_changed': return t('assistant.unavailable.connectionChanged');
    case 'price_unknown': return t('assistant.unavailable.priceUnknown');
    case 'model_retired': return t('assistant.unavailable.modelRetired');
    default: return t('assistant.unavailable.keyMissing');
  }
}

/** A refused ask or retry in words, with no internal codes. */
export function askError(error: unknown): string {
  if (error instanceof NetworkError) return t('assistant.error.network');
  if (!(error instanceof ApiError)) return t('assistant.error.start');
  switch (error.code) {
    case 'PERSONAL_RUN_NOT_ENABLED': return t('assistant.error.notEnabled');
    case 'PERSONAL_RUN_UNAVAILABLE': return t('assistant.error.unavailable');
    case 'PERSONAL_RUN_NO_AGENT': return t('assistant.error.noAgent');
    case 'PERSONAL_RUN_NO_PROJECT_ACCESS': return t('assistant.error.noAccess');
    case 'PERSONAL_RUN_IN_FLIGHT': return t('assistant.error.inFlight');
    // C-73 (#1591): someone in this direct message turned AI off; the server's line names who.
    case 'DM_AI_OFF': return `${error.message}.`;
    default: return error.status === 403 ? t('assistant.error.noSpace') : error.status === 404 ? t('assistant.error.noConversation') : t('assistant.error.start');
  }
}

/**
 * One status line for in-app AI this server does not run (Spokój E04 ③, #763 SG-2). AI is on after install (#1438), so this is an operator's
 * deliberate off: nobody, an owner or a member, is sent to ask someone.
 */
export const serverAiOffLine = () => t('assistant.server.off');
