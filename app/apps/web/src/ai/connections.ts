import { t } from '../i18n';
import { formatDate, formatTime } from '../i18n/format';
import { usd } from './usd';
import { AGENT_RUNTIME_CLIENTS, type AgentRuntimeClient, type AgentRuntimeConnection, type AgentRuntimeStatus, type AgentRuntimeUsage, type BackgroundComputeConnection } from '@flux/contracts';

// Connect AI's lines (#854, #843): one per connection, its name, its state and the provider's remaining usage, in plain
// words. Flux has no limits of its own: a plan's line is what the provider reported, or "Plan limits apply" (never zero);
// an API key's line is its one daily budget.

export type AiConnectionKind = 'claude_plan' | 'chatgpt_plan' | 'google_plan' | 'api_key';

export interface AiConnectionLine {
  /** `claude_plan`, `chatgpt_plan`, `google_plan` or the API key's id. */
  id: string;
  kind: AiConnectionKind;
  name: string;
  /** "Connected" or "Sign in again". */
  state: 'connected' | 'sign_in_again';
  /** The usage line under the name. */
  usage: string;
  /** The share of the window or budget used, 0–100, for the bar; null when not known. */
  used: number | null;
  /** Where "Change" leads. */
  to: string;
  /** For the order of the list: when it was connected. */
  since: number;
}

/** When a plan or a budget starts again, as a word the sentence around it can take: a time today ("at 14:00"), a weekday within a week, otherwise a date. */
export interface ResetWhen { kind: 'time' | 'weekday' | 'date'; when: string }
export function resetWhen(iso: string, now = Date.now()): ResetWhen {
  const at = new Date(iso);
  const hours = (at.getTime() - now) / 3_600_000;
  if (hours < 20 && at.getDate() === new Date(now).getDate()) return { kind: 'time', when: formatTime(iso) };
  if (hours < 24 * 6) return { kind: 'weekday', when: formatDate(at, { weekday: 'short' }) };
  return { kind: 'date', when: formatDate(at, { day: 'numeric', month: 'short' }) };
}

/**
 * A plan's line: "62% of your 5-hour limit left · resets at 14:00", "Claude limit reached, resumes at 14:00", or
 * "Plan limits apply" when the provider reported nothing.
 */
export function planUsageLine(company: 'Claude' | 'ChatGPT' | 'Google', usage: AgentRuntimeUsage | null): string {
  if (!usage) return t('ai.usage.planLimits');
  if (usage.limitReached) return usage.resetsAt ? t('ai.usage.limitResumes', { company, ...resetWhen(usage.resetsAt) }) : t('ai.usage.limitReached', { company });
  if (usage.leftPercent === null) return t('ai.usage.planLimits');
  return t('ai.usage.left', { percent: usage.leftPercent, window: usage.window ?? 'none', ...(usage.resetsAt ? resetWhen(usage.resetsAt) : { kind: 'none', when: '' }) });
}

/** A whole-dollar budget without cents ("$5"), otherwise with them ("$0.50"). */
export const money = (cents: number) => usd(cents / 100, cents % 100 === 0 ? 0 : 2, 2);
const spent = (micros: number) => usd(micros / 1_000_000);

/** An API key's line: its one daily budget, "$0.40 of $5 today", or that it is used and when it resumes. */
export function keyUsageLine(key: Pick<BackgroundComputeConnection, 'dailyBudgetCents' | 'today' | 'price'>): string {
  if (!key.price) return t('ai.usage.noPrice');
  const used = key.today.spentMicros;
  if (used >= key.dailyBudgetCents * 10_000) return t('ai.usage.budgetUsed', { budget: money(key.dailyBudgetCents), ...resetWhen(key.today.resetsAt) });
  return t('ai.usage.spent', { spent: spent(used), budget: money(key.dailyBudgetCents) });
}

/** Each plan's connection in Connect AI and the page behind its "Change" (C-82 adds the Google AI plan through Antigravity). */
export const PLAN_LINES: Record<AgentRuntimeClient, { kind: Exclude<AiConnectionKind, 'api_key'>; company: 'Claude' | 'ChatGPT' | 'Google'; name: string; to: string }> = {
  // `name` is read when it is drawn (the language in use then), by a component that has loaded the `ai` messages.
  claude_code: { kind: 'claude_plan', company: 'Claude', get name() { return t('ai.plan.claude'); }, to: '/settings/agents/claude-code' },
  codex: { kind: 'chatgpt_plan', company: 'ChatGPT', get name() { return t('ai.plan.chatgpt'); }, to: '/settings/agents/codex' },
  antigravity: { kind: 'google_plan', company: 'Google', get name() { return t('ai.plan.google'); }, to: '/settings/agents/antigravity' },
};

function planLine(client: AgentRuntimeClient, connection: AgentRuntimeConnection | null): AiConnectionLine | null {
  if (!connection || connection.state === 'signed_out') return null;
  const { kind, company, name, to } = PLAN_LINES[client];
  const usage = connection.state === 'signed_in' ? connection.usage : null;
  return {
    id: kind, kind, name,
    state: connection.state === 'signed_in' ? 'connected' : 'sign_in_again',
    usage: connection.state === 'signed_in' ? planUsageLine(company, usage) : t('ai.usage.signInAgain'),
    used: usage ? (usage.limitReached ? 100 : usage.leftPercent === null ? null : 100 - usage.leftPercent) : null,
    to,
    since: connection.signedInAt ? Date.parse(connection.signedInAt) : 0,
  };
}

/** Every connection of the person, in the order they were made (the first is the default for a new agent). */
export function connectionLines(runtime: AgentRuntimeStatus | null, keys: readonly BackgroundComputeConnection[]): AiConnectionLine[] {
  const lines: AiConnectionLine[] = [];
  if (runtime?.enabled) {
    for (const client of AGENT_RUNTIME_CLIENTS) {
      if (runtime.clients[client] !== 'available') continue;
      const line = planLine(client, runtime.connections[client]);
      if (line) lines.push(line);
    }
  }
  for (const key of keys) {
    lines.push({
      id: key.id, kind: 'api_key', name: key.name, state: 'connected', usage: keyUsageLine(key),
      used: key.price ? Math.min(100, Math.round((key.today.spentMicros / (key.dailyBudgetCents * 10_000)) * 100)) : null,
      to: `/settings/ai-connections?key=${encodeURIComponent(key.id)}`, since: Date.parse(key.createdAt),
    });
  }
  return lines.sort((a, b) => a.since - b.since);
}
