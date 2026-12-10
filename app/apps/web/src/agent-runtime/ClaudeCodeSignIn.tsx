import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { AgentRuntimeStatus, ClaudeCodeSignInMethod } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Rich, useT } from '../i18n';
import { Button, ErrorState, Icon, Spinner } from '../ui';
import { consoleTicket, getRuntime, resumeConsole } from './api';
import { CLAUDE_CODE, METHODS, PAYER, signInFailure } from './copy';
import { SettingsBack } from '../app/SettingsBack';
import { BeforeSignIn, PlanConnection, WhichAccount } from './RuntimeSection';
import type { ConsoleOutcome } from './SignInConsole';
import '../notifications/notifications.css';
import '../assistant/assistant.css';
import './runtime.css';

// Settings → AI → Sign in to Claude Code (F-022 "Sign-in as in a terminal", T4 #279). The
// owner picks one of the methods of Claude Code's own `claude auth login`; Flux then starts exactly that
// command in the owner's runtime and shows its terminal here. The terminal (xterm.js) loads only on
// this page.

const SignInConsole = lazy(() => import('./SignInConsole'));

type Step = { kind: 'choose' } | { kind: 'console'; method: ClaudeCodeSignInMethod; ticket: string } | { kind: 'outcome'; outcome: ConsoleOutcome; method: ClaudeCodeSignInMethod };

export function ClaudeCodeSignIn() {
  const t = useT('agentruntime');
  const [status, setStatus] = useState<AgentRuntimeStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [busy, setBusy] = useState<ClaudeCodeSignInMethod | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    getRuntime(controller.signal).then(async (current) => {
      setStatus(current);
      // A reload while a sign-in is pending: this session takes the same sign-in back (F-027 AST-1.5).
      if (current.auth?.claude_code) {
        const pending = await resumeConsole('claude_code').catch(() => null);
        if (pending && !controller.signal.aborted && pending.method !== 'device_code') setStep({ kind: 'console', method: pending.method as ClaudeCodeSignInMethod, ticket: pending.ticket });
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);

  async function start(method: ClaudeCodeSignInMethod) {
    setBusy(method); setError('');
    try {
      const { ticket } = await consoleTicket(method);
      setStep({ kind: 'console', method, ticket });
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status < 500 ? cause.message : t('agentruntime.error.unavailable'));
    } finally { setBusy(null); }
  }

  const back = <Link className="ui-link" to="/settings/agents">{t('agentruntime.page.back')}</Link>;
  if (failed) return <div className="pane-scroll"><div className="pane-in"><ErrorState title={t('agentruntime.page.loadFailed')} actions={<Button variant="secondary" onClick={() => window.location.reload()}>{t('agentruntime.page.tryAgain')}</Button>}><p>{t('agentruntime.page.nothingChanged')}</p></ErrorState></div></div>;
  if (!status) return <div className="pane-scroll"><div className="pane-in"><p className="inbox__loading"><Spinner label={t('agentruntime.page.loading')} /></p></div></div>;
  if (!status.enabled || status.clients.claude_code !== 'available') {
    // The hosted sign-in is the Claude plan (F-026 §7); "Claude Code" is the client on a person's own computer, which this page says nothing about (#1363).
    // The page keeps its title and gives the next step, never a lone notice (visual review 2026-11-17 V15).
    return <div className="pane-scroll"><div className="pane-in nset rt-page"><SettingsBack />
      <div className="sset-head"><h2>{t('agentruntime.page.title.claude')}</h2></div>
      <div className="sset-off">
        <p className="nset__problem" role="note"><Icon name="alert" size={14} /><span><Rich area="agentruntime" k="agentruntime.page.unavailable.claude" components={[<b />]} /></span></p>
        <Link className="ui-btn ui-btn--primary" to="/settings/ai-connections?new=1">{t('agentruntime.page.useKeyInstead')}</Link>
      </div>
    </div></div>;
  }

  const pending = status.binding?.state === 'releasing' || Boolean(status.auth?.claude_code);
  return (
    <div className="pane-scroll">
      <div className="pane-in nset aset rt-page">
        <SettingsBack />
        <div className="inbox__head">
          <div>
            <h2>{t('agentruntime.page.title.claude')}</h2>
            <p>{t('agentruntime.page.lead', { cli: CLAUDE_CODE, vendor: 'Anthropic' })}</p>
          </div>
        </div>

        {/* Connect AI's "Change" (#854): the plan's state, usage and sign-out, above a fresh sign-in. */}
        {step.kind === 'choose' ? <PlanConnection client="claude_code" onStatus={setStatus} /> : null}
        {step.kind === 'choose' ? (
          <section className="nset__sec" aria-labelledby="rt-before">
            <h3 id="rt-before">{t(status.connections.claude_code?.state === 'signed_in' ? 'agentruntime.page.another' : 'agentruntime.before.title')}</h3>
            <BeforeSignIn status={status} />
            <WhichAccount />
            <p className="nset__note">{t('agentruntime.page.lifetime', { scope: 'both' })}</p>
            {status.binding?.recovery ? <p className="nset__problem" role="status">{t('agentruntime.page.recovery', { scope: 'claude' })}</p> : status.auth?.claude_code ? <p className="nset__note" role="status">{t('agentruntime.page.busy')}</p> : null}
            {error ? <p className="nset__error" role="alert"><Icon name="alert" size={14} />{error}</p> : null}
            <div className="aset__actions">
              <Button variant="primary" busy={busy === 'claude_account'} disabled={pending} onClick={() => void start('claude_account')}>{t('agentruntime.page.signInClaude')}</Button>
            </div>
            <details className="rt-more">
              <summary>{t('agentruntime.page.otherWays')}</summary>
              <ul className="sset-card rt-choices">
                {METHODS.filter((option) => option.id !== 'claude_account').map((option) => (
                  <li key={option.id}>
                    <button type="button" className="sset-row sset-row--link" disabled={pending || busy !== null} onClick={() => void start(option.id)}>
                      <span className="sset-row__b"><span className="sset-row__t">{t(option.titleKey)}</span><span className="sset-row__s">{t('agentruntime.method.row', { detail: t(option.detailKey), payer: t(PAYER[option.payer]) })}</span></span>
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          </section>
        ) : null}

        {step.kind === 'console' ? (
          <Suspense fallback={<p className="inbox__loading"><Spinner label={t('agentruntime.console.opening')} /></p>}>
            <SignInConsole ticket={step.ticket} openLabel={step.method === 'console' ? t('agentruntime.console.openConsole') : t('agentruntime.console.openClaude')} methodTitle={t(METHODS.find((option) => option.id === step.method)!.titleKey)}
              onEnd={(outcome) => { if (outcome.status) setStatus(outcome.status); setStep({ kind: 'outcome', outcome, method: step.method }); }} />
          </Suspense>
        ) : null}

        {step.kind === 'outcome' ? <Outcome outcome={step.outcome} onAgain={() => setStep({ kind: 'choose' })} back={back} /> : null}
      </div>
    </div>
  );
}

function Outcome({ outcome, onAgain, back }: { outcome: ConsoleOutcome; onAgain: () => void; back: ReactNode }) {
  const t = useT('agentruntime');
  const connection = outcome.status?.connections.claude_code ?? null;
  if (outcome.signedIn && connection) {
    return (
      <section className="nset__sec rt-outcome" aria-labelledby="rt-done" role="status">
        <h3 id="rt-done" className="aset__state"><span className="aset__dot is-ready" aria-hidden="true" />{t('agentruntime.outcome.heading', { details: [connection.plan, connection.accountLabel].filter(Boolean).join(' · ') || 'none' })}</h3>
        <p className="nset__lead">{t('agentruntime.outcome.reports', { cli: CLAUDE_CODE, account: connection.accountLabel ?? 'none', plan: connection.plan ?? 'none' })}</p>
        <p className="nset__note">{t('agentruntime.outcome.payer', { payer: t(PAYER[connection.payer ?? 'unknown']) })}</p>
        {connection.accountChange ? <p className="nset__problem" role="alert"><Icon name="alert" size={14} /><span><Rich area="agentruntime" k="agentruntime.outcome.changed" values={{ previous: connection.accountChange.previousLabel ?? 'none' }} components={[<b />]} /></span></p> : null}
        <div className="aset__actions">{back}</div>
      </section>
    );
  }
  const message = signInFailure(outcome, CLAUDE_CODE, t);
  return (
    <section className="nset__sec rt-outcome" aria-labelledby="rt-done">
      <h3 id="rt-done">{outcome.error === 'superseded' ? t('agentruntime.outcome.notAccepted') : t('agentruntime.outcome.notConnected')}</h3>
      <p className="nset__problem" role="alert"><Icon name="alert" size={14} /><span>{message}</span></p>
      <div className="aset__actions">
        <Button variant="primary" onClick={onAgain}>{t('agentruntime.page.tryAgain')}</Button>
        <Link className="ui-btn ui-btn--secondary" to="/settings/ai-connections?new=1">{t('agentruntime.outcome.useKey')}</Link>
        {back}
      </div>
    </section>
  );
}
