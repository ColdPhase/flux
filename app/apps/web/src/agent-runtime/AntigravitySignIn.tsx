import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { AgentRuntimeStatus } from '@flux/contracts';
import { ApiError } from '../api/client';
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
      setError(cause instanceof ApiError && cause.status < 500 ? cause.message : 'The runtime could not confirm the operation. Check its current state before trying again.');
    } finally { setBusy(false); }
  }

  const back = <Link className="ui-link" to="/settings/agents">Back to AI</Link>;
  if (failed) return <div className="pane-scroll"><div className="pane-in"><ErrorState title="This page couldn’t load" actions={<Button variant="secondary" onClick={() => window.location.reload()}>Try again</Button>}><p>Nothing changed.</p></ErrorState></div></div>;
  if (!status) return <div className="pane-scroll"><div className="pane-in"><p className="inbox__loading"><Spinner label="Loading" /></p></div></div>;
  if (!status.enabled || status.clients.antigravity !== 'available') {
    return <div className="pane-scroll"><div className="pane-in nset rt-page"><SettingsBack />
      <div className="sset-head"><h2>Sign in to Google</h2></div>
      <div className="sset-off">
        <p className="nset__problem" role="note"><Icon name="alert" size={14} /><span><b>Signing in with a Google AI plan isn’t offered on this Flux server.</b> The person who runs this server decides that.</span></p>
        <Link className="ui-btn ui-btn--primary" to="/settings/ai-connections?new=1">Use an API key instead</Link>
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
            <h2>Sign in to Google</h2>
            <p>Antigravity signs in with Google exactly as it does in a terminal, inside your own runtime on this server. Flux never sees your password and doesn’t keep the code or the login.</p>
          </div>
        </div>

        {step.kind === 'choose' ? <PlanConnection client="antigravity" onStatus={setStatus} /> : null}
        {step.kind === 'choose' ? (
          <section className="nset__sec" aria-labelledby="rt-before">
            <h3 id="rt-before">{status.connections.antigravity?.state === 'signed_in' ? 'Sign in to another account' : 'Before you sign in'}</h3>
            <BeforeSignIn status={status} client="antigravity" />
            <WhichAccount client="antigravity" />
            <p className="nset__note">Sign-in ends when it is done, when you cancel, or after 15 minutes. A lost or cancelled operation requires safe runtime cleanup before another sign-in and may sign every program out.</p>
            {status.binding?.recovery ? <p className="nset__problem" role="status">Runtime recovery is pending. Each program may need to sign in again after cleanup is confirmed.</p> : status.auth?.antigravity ? <p className="nset__note" role="status">Another sign-in, check or sign-out is still in progress.</p> : null}
            {error ? <p className="nset__error" role="alert"><Icon name="alert" size={14} />{error}</p> : null}
            <div className="aset__actions">
              <Button variant="primary" busy={busy} disabled={pending} onClick={() => void start()}>Sign in with Google</Button>
            </div>
          </section>
        ) : null}

        {step.kind === 'console' ? (
          <Suspense fallback={<p className="inbox__loading"><Spinner label="Opening the terminal" /></p>}>
            <SignInConsole ticket={step.ticket} cliName="Antigravity" company="Google" site="Google" openLabel="Open Google" methodTitle="Google account"
              onEnd={(outcome) => { if (outcome.status) setStatus(outcome.status); setStep({ kind: 'outcome', outcome }); }} />
          </Suspense>
        ) : null}

        {step.kind === 'outcome' ? <Outcome outcome={step.outcome} onAgain={() => setStep({ kind: 'choose' })} back={back} /> : null}
      </div>
    </div>
  );
}

function Outcome({ outcome, onAgain, back }: { outcome: ConsoleOutcome; onAgain: () => void; back: ReactNode }) {
  const connection = outcome.status?.connections.antigravity ?? null;
  if (outcome.signedIn && connection) {
    return (
      <section className="nset__sec rt-outcome" aria-labelledby="rt-done" role="status">
        <h3 id="rt-done" className="aset__state"><span className="aset__dot is-ready" aria-hidden="true" />{['Signed in', connection.accountLabel].filter(Boolean).join(' · ')}</h3>
        <p className="nset__lead">Antigravity reports a login{connection.accountLabel ? ` as ${connection.accountLabel}` : ''}.</p>
        <p className="nset__note">Who pays: {PAYER[connection.payer ?? 'unknown']}</p>
        {connection.accountChange ? <p className="nset__problem" role="alert"><Icon name="alert" size={14} /><span><b>This is a different account than before{connection.accountChange.previousLabel ? ` (${connection.accountChange.previousLabel})` : ''}.</b> If you didn’t mean to change it, sign out on the previous page.</span></p> : null}
        <div className="aset__actions">{back}</div>
      </section>
    );
  }
  const problem = outcome.problem ? SIGN_IN_PROBLEM[outcome.problem] : null;
  const message = problem?.text ?? signInFailure(outcome, 'Antigravity');
  return (
    <section className="nset__sec rt-outcome" aria-labelledby="rt-done">
      <h3 id="rt-done">{outcome.error === 'superseded' ? 'Result not accepted' : 'Couldn’t connect'}</h3>
      <p className="nset__problem" role="alert"><Icon name="alert" size={14} /><span>{message}</span></p>
      <div className="aset__actions">
        <Button variant="primary" onClick={onAgain}>Try again</Button>
        <Link className="ui-btn ui-btn--secondary" to="/settings/ai-connections?new=1">Use an API key</Link>
        {back}
      </div>
    </section>
  );
}
