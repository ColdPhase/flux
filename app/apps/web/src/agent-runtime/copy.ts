import type { AgentRuntimePayer, AgentRuntimeSignInMethod, ClaudeCodeSignInMethod, CodexSignInMethod } from '@flux/contracts';
import { currentLanguage, formatDateTime, loadArea, t as say, type T } from '../i18n';
import type { ConsoleOutcome } from './SignInConsole';

// The words for the runtime (F-022, F-023 FF-1): plain, what happens and why. Product names appear as
// plain text, never as logos. The words are messages of the `agentruntime` area (#1586); this file holds their keys and reads them
// where they are drawn. Connect AI's window (`ai/`) reads `SIGN_IN_PROBLEM` and `signInFailure` outside a component, so the area is
// fetched as soon as this file is loaded and a message is read with the global `t`.
void loadArea(currentLanguage(), 'agentruntime');

export const CLAUDE_CODE = 'Claude Code'; // i18n-skip: a product name

export const METHODS: { id: ClaudeCodeSignInMethod; titleKey: string; detailKey: string; payer: AgentRuntimePayer | 'organization_plan' }[] = [
  { id: 'claude_account', titleKey: 'agentruntime.method.claudeAccount.title', detailKey: 'agentruntime.method.claudeAccount.detail', payer: 'claude_plan' },
  { id: 'console', titleKey: 'agentruntime.method.console.title', detailKey: 'agentruntime.method.console.detail', payer: 'anthropic_console' },
  { id: 'sso', titleKey: 'agentruntime.method.sso.title', detailKey: 'agentruntime.method.sso.detail', payer: 'organization_plan' },
];

/** Codex's own `codex login` methods (F-022 T6 #281): ChatGPT's device code first, the others under "Other ways". */
export const CODEX_METHODS: { id: CodexSignInMethod; titleKey: string; detailKey: string; payer: AgentRuntimePayer }[] = [
  { id: 'device_code', titleKey: 'agentruntime.method.chatgpt.title', detailKey: 'agentruntime.method.chatgpt.detail', payer: 'chatgpt_plan' },
  { id: 'api_key', titleKey: 'agentruntime.method.openai.title', detailKey: 'agentruntime.method.openai.detail', payer: 'openai_api' },
  { id: 'access_token', titleKey: 'agentruntime.method.token.title', detailKey: 'agentruntime.method.token.detail', payer: 'unknown' },
];

/** F-027 Journey 6: the two ChatGPT sign-in rows, and Google's refusal of an account (C-82), exact copy and their next step. */
export const SIGN_IN_PROBLEM: Record<'device_auth_disabled' | 'code_expired' | 'not_eligible', { text: string; action: string; href?: string }> = {
  device_auth_disabled: { get text() { return say('agentruntime.problem.deviceAuth.text'); }, get action() { return say('agentruntime.problem.deviceAuth.action'); },
    href: 'https://chatgpt.com/#settings/Security' },
  code_expired: { get text() { return say('agentruntime.problem.codeExpired.text'); }, get action() { return say('agentruntime.problem.codeExpired.action'); } },
  not_eligible: { get text() { return say('agentruntime.problem.notEligible.text'); }, get action() { return say('agentruntime.problem.notEligible.action'); } },
};

const SIGN_IN_ERRORS: Record<string, string> = {
  busy: 'agentruntime.error.busy',
  unavailable: 'agentruntime.error.unavailable',
  refused: 'agentruntime.error.refused',
  cancelled: 'agentruntime.error.cancelled',
  superseded: 'agentruntime.error.superseded',
  ended: 'agentruntime.error.ended',
};

/** Why a sign-in did not end signed in, in one line (the pages and the Connect AI window). */
export function signInFailure(outcome: Pick<ConsoleOutcome, 'error' | 'ended'>, cli: typeof CLAUDE_CODE | 'Codex' | 'Antigravity', t: T = say): string {
  if (outcome.error) return t(SIGN_IN_ERRORS[outcome.error] ?? SIGN_IN_ERRORS.ended!);
  if (outcome.ended === 'timed_out') return t('agentruntime.failure.timedOut', { cli });
  return t(cli === 'Codex' ? 'agentruntime.failure.codex' : 'agentruntime.failure.other', { cli });
}

/** F-027 AST-1: plain account labels for a signed-in Claude Code or Codex account. */
export const accountLabel = (t: T, method: AgentRuntimeSignInMethod | null) => t(
  method === 'console' ? 'agentruntime.account.console' : method === 'sso' ? 'agentruntime.account.sso'
    : method === 'device_code' ? 'agentruntime.account.chatgpt' : method === 'api_key' ? 'agentruntime.account.openai'
      : method === 'access_token' ? 'agentruntime.account.token' : method === 'google_account' ? 'agentruntime.account.google' : 'agentruntime.account.claude',
);

/** F-022 "Payer and data": who pays, never shown as zero. The message keys, read where they are drawn. */
export const PAYER: Record<AgentRuntimePayer | 'organization_plan', string> = {
  claude_plan: 'agentruntime.payer.claudePlan',
  anthropic_console: 'agentruntime.payer.console',
  chatgpt_plan: 'agentruntime.payer.chatgptPlan',
  openai_api: 'agentruntime.payer.openaiApi',
  google_plan: 'agentruntime.payer.googlePlan',
  organization_plan: 'agentruntime.payer.organizationPlan',
  unknown: 'agentruntime.payer.unknown',
};

export const dateTime = (iso: string) => (Number.isNaN(new Date(iso).getTime()) ? iso : formatDateTime(iso));
