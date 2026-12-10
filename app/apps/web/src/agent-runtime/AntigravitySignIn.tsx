import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { AgentRuntimeStatus } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Rich, useT } from '../i18n';
import { Button, ErrorState, Icon, Spinner } from '../ui';
import { consoleTicket, getRuntime, resumeConsole } from './api';
import { PAYER, SIGN_IN_PROBLEM, signInFailure } from './copy';
import { SettingsBack } from '../app/SettingsBack';
import { BeforeSignIn, PlanConnection, WhichAccount } from './RuntimeSection';
import type { ConsoleOutcome } from './SignInConsole';
import '../notifications/notifications.css';
import '../assistant/assistant.css';
import './runtime.css';

// Settings → AI → Sign in to Google (C-82, #1645): the Google AI plan through Antigravity, drawn as the Claude page. Flux starts
// Antigravity's own `agy acp --login` in the owner's runtime; the owner opens Google, approves and pastes the code. The terminal
// (xterm.js) loads only on this page.

const SignInConsole = lazy(() => import('./SignInConsole'));

type Step = { kind: 'choose' } | { kind: 'console'; ticket: string } | { kind: 'outcome'; outcome: ConsoleOutcome };

export function AntigravitySignIn() {
  const t = useT('agentruntime');
  const [status, setStatus] = useState<AgentRuntimeStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    getRuntime(controller.signal).then(async (current) => {
      setStatus(current);
      // A reload while a sign-in is pending: this session takes the same sign-in back (F-027 AST-1.5).
      if (current.auth?.antigravity) {
        const pending = await resumeConsole('antigravity').catch(() => null);
        if (pending && !controller.signal.aborted) setStep({ kind: 'console', ticket: pending.ticket });
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);

  async function start() {
    setBusy(true); setError('');
    try {
      const { ticket } = await consoleTicket('google_account', 'antigravity');
      setStep({ kind: 'console', ticket });
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status < 500 ? cause.message : t('agentruntime.error.unavailable'));
    } finally { setBusy(false); }
  }

  const back = <Link className="ui-link" to="/settings/agents">{t('agentruntime.page.back')}</Link>;
  if (failed) return <div className="pane-scroll"><div className="pane-in"><ErrorState title={t('agentruntime.page.loadFailed')} actions={<Button variant="secondary" onClick={() => window.location.reload()}>{t('agentruntime.page.tryAgain')}</Button>}><p>{t('agentruntime.page.nothingChanged')}</p></ErrorState></div></div>;
  if (!status) return <div className="pane-scroll"><div className="pane-in"><p className="inbox__loading"><Spinner label={t('agentruntime.page.loading')} /></p></div></div>;
  if (!status.enabled || status.clients.antigravity !== 'available') {
    return <div className="pane-scroll"><div className="pane-in nset rt-page"><SettingsBack />
      <div className="sset-head"><h2>{t('agentruntime.page.title.google')}</h2></div>
      <div className="sset-off">
        <p className="nset__problem" role="note"><Icon name="alert" size={14} /><span><Rich area="agentruntime" k="agentruntime.page.unavailable.google" components={[<b />]} /></span></p>
        <Link className="ui-btn ui-btn--primary" to="/settings/ai-connections?new=1">{t('agentruntime.page.useKeyInstead')}</Link>
      </div>
    </div></div>;
  }

  const pending = status.binding?.state === 'releasing' || Boolean(status.auth?.antigravity);
  return (
    <div className="pane-scroll">
      <div className="pane-in nset aset rt-page">
        <SettingsBack />
        <div className="inbox__head">
          <div>
            <h2>{t('agentruntime.page.title.google')}</h2>
            <p>{t('agentruntime.page.lead', { cli: 'Antigravity', vendor: 'Google' })}</p>
          </div>
        </div>

        {step.kind === 'choose' ? <PlanConnection client="antigravity" onStatus={setStatus} /> : null}
        {step.kind === 'choose' ? (
          <section className="nset__sec" aria-labelledby="rt-before">
            <h3 id="rt-before">{t(status.connections.antigravity?.state === 'signed_in' ? 'agentruntime.page.another' : 'agentruntime.before.title')}</h3>
            <BeforeSignIn status={status} client="antigravity" />
            <WhichAccount client="antigravity" />
            <p className="nset__note">{t('agentruntime.page.lifetime', { scope: 'all' })}</p>
            {status.binding?.recovery ? <p className="nset__problem" role="status">{t('agentruntime.page.recovery', { scope: 'antigravity' })}</p> : status.auth?.antigravity ? <p className="nset__note" role="status">{t('agentruntime.page.busy')}</p> : null}
            {error ? <p className="nset__error" role="alert"><Icon name="alert" size={14} />{error}</p> : null}
            <div className="aset__actions">
              <Button variant="primary" busy={busy} disabled={pending} onClick={() => void start()}>{t('agentruntime.page.signInGoogle')}</Button>
            </div>
          </section>
        ) : null}

        {step.kind === 'console' ? (
          <Suspense fallback={<p className="inbox__loading"><Spinner label={t('agentruntime.console.opening')} /></p>}>
            <SignInConsole ticket={step.ticket} cliName="Antigravity" company="Google" site="Google" openLabel={t('agentruntime.console.openGoogle')} methodTitle={t('agentruntime.method.google.title')}
              onEnd={(outcome) => { if (outcome.status) setStatus(outcome.status); setStep({ kind: 'outcome', outcome }); }} />
          </Suspense>
        ) : null}

        {step.kind === 'outcome' ? <Outcome outcome={step.outcome} onAgain={() => setStep({ kind: 'choose' })} back={back} /> : null}
      </div>
    </div>
  );
}

function Outcome({ outcome, onAgain, back }: { outcome: ConsoleOutcome; onAgain: () => void; back: ReactNode }) {
  const t = useT('agentruntime');
  const connection = outcome.status?.connections.antigravity ?? null;
  if (outcome.signedIn && connection) {
    return (
      <section className="nset__sec rt-outcome" aria-labelledby="rt-done" role="status">
        <h3 id="rt-done" className="aset__state"><span className="aset__dot is-ready" aria-hidden="true" />{t('agentruntime.outcome.heading', { details: connection.accountLabel ?? 'none' })}</h3>
        <p className="nset__lead">{t('agentruntime.outcome.reports', { cli: 'Antigravity', account: connection.accountLabel ?? 'none', plan: 'none' })}</p>
        <p className="nset__note">{t('agentruntime.outcome.payer', { payer: t(PAYER[connection.payer ?? 'unknown']) })}</p>
        {connection.accountChange ? <p className="nset__problem" role="alert"><Icon name="alert" size={14} /><span><Rich area="agentruntime" k="agentruntime.outcome.changed" values={{ previous: connection.accountChange.previousLabel ?? 'none' }} components={[<b />]} /></span></p> : null}
        <div className="aset__actions">{back}</div>
      </section>
    );
  }
  const problem = outcome.problem ? SIGN_IN_PROBLEM[outcome.problem] : null;
  const message = problem?.text ?? signInFailure(outcome, 'Antigravity', t);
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
