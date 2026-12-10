import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { AGENT_RUNTIME_ERRORS, type AgentRuntimeClient, type AgentRuntimeSignInMethod, type AgentRuntimeStatus, type BackgroundComputeConnection } from '@flux/contracts';
import { consoleTicket } from '../agent-runtime/api';
import { SIGN_IN_PROBLEM, signInFailure } from '../agent-runtime/copy';
import type { ConsoleOutcome } from '../agent-runtime/SignInConsole';
import { ApiError } from '../api/client';
import { Rich, useT } from '../i18n';
import { AddKeyForm } from './AddKeyForm';
import { Button, Icon, MEDIA, Overlay, Sheet, Spinner, useMediaQuery } from '../ui';
import type { AiConnectionKind } from './connections';
import '../agent-runtime/runtime.css';
import './connect-ai.css';

// Connect AI is one window in steps (#854, the guide and mockup ConnectAI): choose a Claude plan, a ChatGPT plan, a Google AI plan (C-82) or an
// API key; sign in on claude.ai or Google and paste the code, or enter the device code for ChatGPT; "Couldn't connect" with Use an API key and Try
// again; an API key with its one daily budget. The person never leaves Settings. The terminal (xterm.js) loads only for a sign-in.

const SignInConsole = lazy(() => import('../agent-runtime/SignInConsole'));

// `titleKey`, `leadKey` and `openKey` are message keys, read where the step is drawn.
const PLANS: Record<'claude_plan' | 'chatgpt_plan' | 'google_plan', { client: AgentRuntimeClient; method: AgentRuntimeSignInMethod; titleKey: string; leadKey: string;
  cli: 'Claude Code' | 'Codex' | 'Antigravity'; company?: string; site?: string; openKey?: string }> = { // i18n-skip: product names
  claude_plan: { client: 'claude_code', method: 'claude_account', titleKey: 'ai.window.signInClaude', leadKey: 'ai.window.leadClaude', cli: 'Claude Code' }, // i18n-skip: product name
  chatgpt_plan: { client: 'codex', method: 'device_code', titleKey: 'ai.window.signInChatgpt', leadKey: 'ai.window.leadChatgpt', cli: 'Codex' },
  // C-82 (#1645): Antigravity's own Google sign-in, drawn as Claude's: open Google, approve, paste the code.
  google_plan: { client: 'antigravity', method: 'google_account', titleKey: 'ai.window.signInGoogle', leadKey: 'ai.window.leadGoogle', cli: 'Antigravity',
    company: 'Google', site: 'Google', openKey: 'ai.window.openGoogle' },
};
type PlanKind = keyof typeof PLANS;

/** The window's fourth choice is not an AI connection: it leads to the page that connects Claude Code or Codex on the person's own computer (#1363). */
type Choice = AiConnectionKind | 'local_client';

/** `titleKey` and `detailKey` are message keys. */
const CHOICES: { kind: Choice; titleKey: string; detailKey: string; icon: 'spark' | 'chat' | 'grid' | 'key' | 'terminal' }[] = [
  { kind: 'claude_plan', titleKey: 'ai.plan.claude', detailKey: 'ai.window.detailClaude', icon: 'spark' },
  { kind: 'chatgpt_plan', titleKey: 'ai.plan.chatgpt', detailKey: 'ai.window.detailChatgpt', icon: 'chat' },
  { kind: 'google_plan', titleKey: 'ai.plan.google', detailKey: 'ai.window.detailGoogle', icon: 'grid' },
  { kind: 'api_key', titleKey: 'ai.plan.key', detailKey: 'ai.window.detailKey', icon: 'key' },
  { kind: 'local_client', titleKey: 'ai.plan.local', detailKey: 'ai.window.detailLocal', icon: 'terminal' },
];

type Step =
  | { kind: 'choose' }
  | { kind: 'starting'; plan: PlanKind }
  | { kind: 'sign_in'; plan: PlanKind; ticket: string }
  | { kind: 'failed'; plan: PlanKind; message: string; href?: string; action?: string }
  | { kind: 'key' };

/**
 * The window itself. `runtime`: null while it could not be read (`runtimeFailed`), so a plan is not called unavailable by
 * mistake. `have`: what the person has connected; a plan is one connection, a key can be added again.
 */
export function ConnectAiWindow({ runtime, runtimeFailed, apiKeys, manager, have, onClose, onConnected, onLocalClient, startAt }: {
  runtime: AgentRuntimeStatus | null; runtimeFailed: boolean; apiKeys: boolean;
  /** The person is an owner or admin of the company: the only ones told how to turn a Claude plan on (#1471). */
  manager: boolean;
  have: ReadonlySet<AiConnectionKind>;
  onClose: () => void; onConnected: (added?: BackgroundComputeConnection) => void; onLocalClient: () => void;
  /** `key` opens the window on its API key step (Your API keys' "Add a key", #1438 point 9). Cancel closes the window on every step. */
  startAt?: 'key';
}) {
  const t = useT('ai');
  const phone = useMediaQuery(MEDIA.phone);
  const [step, setStep] = useState<Step>(startAt === 'key' ? { kind: 'key' } : { kind: 'choose' });
  // A sign-in that is running ends only through its own Cancel: closing the window would leave the runtime to recover.
  const close = () => { if (step.kind !== 'sign_in') onClose(); };
  // A step replaces the one before it, and the control that held focus goes with it: focus falls to <body>, where Escape reaches nothing
  // because the rest of the app is inert (#910). Whenever focus was lost, it comes back to the window, so Escape still closes it.
  const windowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    windowRef.current?.focus({ preventScroll: true });
  }, [step.kind]);

  // A plan is offered when the server has it and its place to sign in is ready: while it is not (it is starting, or the host cannot run
  // it), a sign-in could only fail with words nobody can act on (#910).
  const notReady = !!runtime?.enabled && runtime.pool === 'starting';
  const offered = (kind: Choice) => (kind === 'local_client' ? true : kind === 'api_key' ? apiKeys : !!runtime?.enabled && !notReady && runtime.clients[PLANS[kind].client] === 'available');
  // Only what this server offers is listed (#1419): a plan it cannot run is not a greyed row. One that is merely late keeps its row with the
  // one line that says so: the sign-in place is still starting, or Flux could not check just now. A plan the server reports off has no row.
  const late = (kind: Choice) => kind !== 'api_key' && kind !== 'local_client' && (runtimeFailed || notReady) && runtime?.clients[PLANS[kind].client] !== 'off';
  // A server that runs ChatGPT plans but not Claude plans (its owner answered No to Anthropic's Commercial Terms) keeps the Claude plan row for its
  // owners and admins, who can turn it on: it too will work, and the one line of the row says how (#1471). Everyone else is not shown a plan
  // the server does not offer.
  const claudeLeftOff = (kind: Choice) => manager && kind === 'claude_plan' && !!runtime?.enabled && runtime.clients.claude_code === 'off';
  const choices = CHOICES.filter((choice) => (choice.kind === 'api_key' || choice.kind === 'local_client' || !have.has(choice.kind))
    && (offered(choice.kind) || late(choice.kind) || claudeLeftOff(choice.kind)));
  const [chosen, setChosen] = useState<Choice | null>(null);
  const selected = chosen && offered(chosen) ? chosen : choices.find((choice) => offered(choice.kind))?.kind ?? null;

  async function signIn(plan: PlanKind) {
    setStep({ kind: 'starting', plan });
    try {
      const { ticket } = await consoleTicket(PLANS[plan].method, PLANS[plan].client);
      setStep({ kind: 'sign_in', plan, ticket });
    } catch (cause) {
      // The server's own words say what to do ("starting; try again shortly"); a vague failure says only that the sign-in could not be confirmed.
      const message = cause instanceof ApiError && cause.status < 500 ? cause.message
        : cause instanceof ApiError && cause.status === 503 && cause.code === AGENT_RUNTIME_ERRORS.unavailable ? t('ai.window.unavailable', { reason: cause.message })
          : signInFailure({ error: 'unavailable', ended: null }, PLANS[plan].cli);
      setStep({ kind: 'failed', plan, message });
    }
  }
  function ended(plan: PlanKind, outcome: ConsoleOutcome) {
    if (outcome.signedIn) { onConnected(); return; }
    const problem = outcome.problem ? SIGN_IN_PROBLEM[outcome.problem] : null;
    setStep({ kind: 'failed', plan, message: problem?.text ?? signInFailure(outcome, PLANS[plan].cli), ...(problem?.href ? { href: problem.href, action: problem.action } : {}) });
  }

  const body = (
    <div className="cai-window" ref={windowRef} tabIndex={-1}>
      {step.kind === 'choose' ? (
        <form onSubmit={(event) => { event.preventDefault(); if (selected) { if (selected === 'api_key') setStep({ kind: 'key' }); else if (selected === 'local_client') onLocalClient(); else void signIn(selected); } }}>
          <h2 className="cai-window__title">{t('ai.window.title')}</h2>
          <p className="cai-window__lead">{t('ai.connect.lead')}</p>
          <div className="cai-window__choices" role="radiogroup" aria-label={t('ai.window.choices')}>
            {choices.map((choice) => {
              const on = offered(choice.kind);
              return (
                <label key={choice.kind} className={`cai-window__choice${on ? '' : ' is-off'}`} data-choice={choice.kind}>
                  <input type="radio" name="connection" checked={selected === choice.kind} disabled={!on} onChange={() => setChosen(choice.kind)} />
                  <Icon name={choice.icon} size={16} />
                  <span className="cai-window__text">
                    <span className="cai-window__name">{t(choice.titleKey)}</span>
                    <span className="cai-window__detail">{on ? t(choice.detailKey) : claudeLeftOff(choice.kind) ? <Rich area="ai" k="ai.window.notOn" components={[<code key="cmd" />]} />
                      : runtimeFailed && choice.kind !== 'api_key' ? t('ai.window.couldntCheck') : t('ai.window.notReady')}</span>
                  </span>
                </label>
              );
            })}
          </div>
          <div className="cai-window__actions">
            <Button variant="secondary" onClick={onClose}>{t('ai.common.cancel')}</Button>
            <Button type="submit" variant="primary" disabled={!selected}>{t('ai.window.continue')}</Button>
          </div>
        </form>
      ) : null}

      {step.kind === 'starting' ? <>
        <h2 className="cai-window__title">{t(PLANS[step.plan].titleKey)}</h2>
        <p className="inbox__loading"><Spinner label={t('ai.window.opening')} /></p>
      </> : null}

      {step.kind === 'sign_in' ? <>
        <h2 className="cai-window__title">{t(PLANS[step.plan].titleKey)}</h2>
        <p className="cai-window__lead">{t(PLANS[step.plan].leadKey)}</p>
        <Suspense fallback={<p className="inbox__loading"><Spinner label={t('ai.window.opening')} /></p>}>
          <SignInConsole ticket={step.ticket} cliName={PLANS[step.plan].cli} input={step.plan === 'chatgpt_plan' ? 'none' : 'code'} methodTitle={t(PLANS[step.plan].titleKey)}
            {...(PLANS[step.plan].company ? { company: PLANS[step.plan].company, site: PLANS[step.plan].site, openLabel: t(PLANS[step.plan].openKey!) } : {})}
            onEnd={(outcome) => ended(step.plan, outcome)} />
        </Suspense>
      </> : null}

      {step.kind === 'failed' ? <>
        <h2 className="cai-window__title">{t('ai.window.failed')}</h2>
        <p className="cai-window__lead" role="alert">{step.message}</p>
        <div className="cai-window__actions">
          {apiKeys ? <Button variant="secondary" onClick={() => setStep({ kind: 'key' })}>{t('ai.window.useKey')}</Button> : null}
          {step.href ? <a className="ui-btn ui-btn--secondary" href={step.href} target="_blank" rel="noopener noreferrer">{step.action}</a> : null}
          <Button variant="primary" onClick={() => void signIn(step.plan)}>{t('ai.common.tryAgain')}</Button>
        </div>
      </> : null}

      {step.kind === 'key' ? <>
        <h2 className="cai-window__title">{t('ai.window.useKey')}</h2>
        <div className="background-settings cai-window__key">
          <AddKeyForm onCancel={onClose} onAdded={(added) => onConnected(added)} />
        </div>
      </> : null}
    </div>
  );
  return phone
    ? <Sheet open onClose={close} label={t('ai.window.title')} className="ui-dialog-sheet cai-sheet">{body}</Sheet>
    : <Overlay placement="center" open onClose={close} label={t('ai.window.title')} className="cai-dialog">{body}</Overlay>;
}
