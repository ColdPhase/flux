import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { AgentRuntimeStatus, CodexSignInMethod } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Rich, useT } from '../i18n';
import { Button, ErrorState, Icon, Spinner } from '../ui';
import { consoleTicket, getRuntime, resumeConsole } from './api';
import { CODEX_METHODS, PAYER, SIGN_IN_PROBLEM, signInFailure } from './copy';
import { SettingsBack } from '../app/SettingsBack';
import { BeforeSignIn, PlanConnection, WhichAccount } from './RuntimeSection';
import type { ConsoleOutcome } from './SignInConsole';
import '../notifications/notifications.css';
import '../assistant/assistant.css';
import './runtime.css';

// Settings → AI → Sign in with ChatGPT (F-022 T6 #281; F-027 AST-1 card A12). Flux runs Codex's
// own `codex login --device-auth` in the owner's runtime: the card shows the one-time code large with
// "Copy and open ChatGPT", and Flux reads completion from `codex login status`; nothing is pasted back.
// An OpenAI API key or an access token are under "Other ways to sign in", each read by Codex itself.

const SignInConsole = lazy(() => import('./SignInConsole'));

type Step = { kind: 'choose' } | { kind: 'console'; method: CodexSignInMethod; ticket: string } | { kind: 'outcome'; outcome: ConsoleOutcome };

export function CodexSignIn() {
  const t = useT('agentruntime');
  const [status, setStatus] = useState<AgentRuntimeStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [busy, setBusy] = useState<CodexSignInMethod | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    getRuntime(controller.signal).then(async (current) => {
      setStatus(current);
      // A reload while a sign-in is pending: this session takes the same sign-in back (F-027 AST-1.6).
      if (current.auth?.codex) {
        const pending = await resumeConsole('codex').catch(() => null);
        if (pending && !controller.signal.aborted && CODEX_METHODS.some((option) => option.id === pending.method)) setStep({ kind: 'console', method: pending.method as CodexSignInMethod, ticket: pending.ticket });
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, []);

  async function start(method: CodexSignInMethod) {
    setBusy(method); setError('');
    try {
      const { ticket } = await consoleTicket(method, 'codex');
      setStep({ kind: 'console', method, ticket });
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status < 500 ? cause.message : t('agentruntime.error.unavailable'));
    } finally { setBusy(null); }
  }

  const back = <Link className="ui-link" to="/settings/agents">{t('agentruntime.page.back')}</Link>;
  if (failed) return <div className="pane-scroll"><div className="pane-in"><ErrorState title={t('agentruntime.page.loadFailed')} actions={<Button variant="secondary" onClick={() => window.location.reload()}>{t('agentruntime.page.tryAgain')}</Button>}><p>{t('agentruntime.page.nothingChanged')}</p></ErrorState></div></div>;
  if (!status) return <div className="pane-scroll"><div className="pane-in"><p className="inbox__loading"><Spinner label={t('agentruntime.page.loading')} /></p></div></div>;
  if (!status.enabled || status.clients.codex !== 'available') {
    return <div className="pane-scroll"><div className="pane-in nset rt-page"><SettingsBack /><p className="nset__problem" role="note"><Icon name="alert" size={14} /><span><Rich area="agentruntime" k="agentruntime.page.unavailable.chatgpt" components={[<b />]} /></span></p></div></div>;
  }
  const pending = Boolean(status.auth?.codex) || status.binding?.state === 'releasing';
  const [device, ...others] = CODEX_METHODS;

  return (
    <div className="pane-scroll">
      <div className="pane-in nset aset rt-page">
        <SettingsBack />
        <div className="inbox__head">
          <div>
            <h2>{t('agentruntime.page.title.chatgpt')}</h2>
            <p>{t('agentruntime.page.lead', { cli: 'Codex', vendor: 'OpenAI' })}</p>
          </div>
        </div>

        {/* Connect AI's "Change" (#854): the plan's state, usage and sign-out, above a fresh sign-in. */}
        {step.kind === 'choose' ? <PlanConnection client="codex" onStatus={setStatus} /> : null}
        {step.kind === 'choose' ? (
          <section className="nset__sec" aria-labelledby="rt-before">
            <h3 id="rt-before">{t(status.connections.codex?.state === 'signed_in' ? 'agentruntime.page.another' : 'agentruntime.before.title')}</h3>
            <BeforeSignIn status={status} client="codex" />
            <WhichAccount client="codex" />
            {status.binding?.recovery ? <p className="nset__problem" role="status">{t('agentruntime.page.recovery', { scope: 'codex' })}</p> : status.auth?.codex ? <p className="nset__note" role="status">{t('agentruntime.page.busy')}</p> : null}
            {error ? <p className="nset__error" role="alert"><Icon name="alert" size={14} />{error}</p> : null}
            <div className="aset__actions">
              <Button variant="primary" busy={busy === device!.id} disabled={pending} onClick={() => void start(device!.id)}>{t('agentruntime.page.getCode')}</Button>
            </div>
            <details className="rt-more">
              <summary>{t('agentruntime.page.otherWays')}</summary>
              <ul className="sset-card rt-choices">
                {others.map((option) => (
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
          <Suspense fallback={<p className="inbox__loading"><Spinner label={t('agentruntime.console.openingSignIn')} /></p>}>
            <SignInConsole ticket={step.ticket} cliName="Codex" input={step.method === 'device_code' ? 'none' : 'terminal'}
              methodTitle={step.method === 'device_code' ? t('agentruntime.page.title.chatgpt') : t(CODEX_METHODS.find((option) => option.id === step.method)!.titleKey)}
              onEnd={(outcome) => { if (outcome.status) setStatus(outcome.status); setStep({ kind: 'outcome', outcome }); }} />
          </Suspense>
        ) : null}

        {step.kind === 'outcome' ? <Outcome outcome={step.outcome} onAgain={() => void start('device_code')} onChoose={() => setStep({ kind: 'choose' })} back={back} /> : null}
      </div>
    </div>
  );
}

function Outcome({ outcome, onAgain, onChoose, back }: { outcome: ConsoleOutcome; onAgain: () => void; onChoose: () => void; back: ReactNode }) {
  const t = useT('agentruntime');
  const connection = outcome.status?.connections.codex ?? null;
  if (outcome.signedIn && connection) {
    return (
      <section className="nset__sec rt-outcome" aria-labelledby="rt-done" role="status">
        <h3 id="rt-done" className="aset__state"><span className="aset__dot is-ready" aria-hidden="true" />{t('agentruntime.outcome.heading', { details: 'none' })}</h3>
        <p className="nset__lead">{t('agentruntime.outcome.reports', { cli: 'Codex', account: connection.accountLabel ?? 'none', plan: connection.plan ?? 'none' })}</p>
        <p className="nset__note">{t('agentruntime.outcome.payer', { payer: t(PAYER[connection.payer ?? 'unknown']) })}</p>
        <div className="aset__actions">{back}</div>
      </section>
    );
  }
  // Journey 6: the two ChatGPT sign-in rows, each with its one next step.
  if (outcome.problem) {
    const row = SIGN_IN_PROBLEM[outcome.problem];
    return (
      <section className="nset__sec rt-outcome" aria-labelledby="rt-done">
        <h3 id="rt-done">{t('agentruntime.outcome.notConnected')}</h3>
        <p className="nset__problem" role="alert"><Icon name="alert" size={14} /><span>{row.text}</span></p>
        <div className="aset__actions">
          {outcome.problem === 'device_auth_disabled'
            ? <a className="ui-btn ui-btn--primary" href={row.href} target="_blank" rel="noopener noreferrer">{row.action}</a>
            : <Button variant="primary" onClick={onAgain}>{row.action}</Button>}
          <Link className="ui-btn ui-btn--secondary" to="/settings/ai-connections?new=1">{t('agentruntime.outcome.useKey')}</Link>
          {back}
        </div>
      </section>
    );
  }
  const message = signInFailure(outcome, 'Codex', t);
  return (
    <section className="nset__sec rt-outcome" aria-labelledby="rt-done">
      <h3 id="rt-done">{outcome.error === 'superseded' ? t('agentruntime.outcome.notAccepted') : t('agentruntime.outcome.notConnected')}</h3>
      <p className="nset__problem" role="alert"><Icon name="alert" size={14} /><span>{message}</span></p>
      <div className="aset__actions">
        <Button variant="primary" onClick={onChoose}>{t('agentruntime.page.tryAgain')}</Button>
        <Link className="ui-btn ui-btn--secondary" to="/settings/ai-connections?new=1">{t('agentruntime.outcome.useKey')}</Link>
        {back}
      </div>
    </section>
  );
}
