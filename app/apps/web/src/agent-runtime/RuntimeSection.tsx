import { useCallback, useEffect, useRef, useState } from 'react';
import { AGENT_RUNTIME_ERRORS, type AgentRuntimeClient, type AgentRuntimeConnection, type AgentRuntimeStatus } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Rich, useT } from '../i18n';
import { Button, Icon, Spinner } from '../ui';
import { checkRuntime, dismissNotice, getRuntime, removeRuntime, signOutRuntime } from './api';
import { accountLabel, CLAUDE_CODE, dateTime, PAYER } from './copy';
import { PLAN_LINES, planUsageLine } from '../ai/connections';
import { useT } from '../i18n';

/** The words of each plan's page (C-82 adds Google's Antigravity). */
const CLIENT_WORDS: Record<AgentRuntimeClient, { company: 'Claude' | 'ChatGPT' | 'Google'; cli: string; vendor: string }> = {
  claude_code: { company: 'Claude', cli: CLAUDE_CODE, vendor: 'Anthropic' },
  codex: { company: 'ChatGPT', cli: 'Codex', vendor: 'OpenAI' },
  antigravity: { company: 'Google', cli: 'Antigravity', vendor: 'Google' },
};
import '../notifications/notifications.css';
import './runtime.css';

// The owner's own plans in Flux (F-022 AIM-3, T4 #279, T6 #281; Connect AI #854): each CLI uses its own account in the
// owner's own place on this server. Before sign-in Flux says who can see the login and who pays; afterwards it shows
// display facts only, with the provider's remaining usage.

const failure = (error: unknown, fallback: string) => (error instanceof ApiError && error.status < 500 ? error.message : fallback);

/** What the owner is told before signing in (F-022 "Settings says, before sign-in"). */
export function BeforeSignIn({ status, client = 'claude_code' }: { status: AgentRuntimeStatus; client?: AgentRuntimeClient }) {
  const t = useT('agentruntime');
  const login = <li><b>{t('agentruntime.before.seeLogin.title')}</b><span>{t('agentruntime.before.seeLogin.body')}</span></li>;
  if (client === 'antigravity') {
    // C-82 (#1645): Google's terms (Section 5: people may review what you send), and a Workspace account's starter quota.
    return (
      <ul className="rt-facts" aria-label={t('agentruntime.before.title')}>
        {login}
        <li><b>{t('agentruntime.before.google.title')}</b><span>{t('agentruntime.before.google.body')}</span></li>
        <li><b>{t('agentruntime.before.pays')}</b><span>{t('agentruntime.before.google.paysBody')}</span></li>
        <li><b>{t('agentruntime.before.keeps')}</b><span>{t('agentruntime.before.google.keepsBody')}</span></li>
      </ul>
    );
  }
  if (client === 'codex') {
    return (
      <ul className="rt-facts" aria-label={t('agentruntime.before.title')}>
        {login}
        <li><b>{t('agentruntime.before.openai.title')}</b><span>{t('agentruntime.before.openai.body')}</span></li>
        <li><b>{t('agentruntime.before.pays')}</b><span>{t('agentruntime.before.openai.paysBody')}</span></li>
        <li><b>{t('agentruntime.before.keeps')}</b><span>{t('agentruntime.before.openai.keepsBody')}</span></li>
      </ul>
    );
  }
  return (
    <ul className="rt-facts" aria-label={t('agentruntime.before.title')}>
      {login}
      <li><b>{t('agentruntime.before.anthropic.title')}</b><span>{t('agentruntime.before.anthropic.body')}</span></li>
      <li><b>{t('agentruntime.before.pays')}</b><span>{t('agentruntime.before.anthropic.paysBody')}</span></li>
      <li><b>{t('agentruntime.before.keeps')}</b><span>{t('agentruntime.before.anthropic.keepsBody')}</span></li>
      {status.commercialTerms ? <li><b>{t('agentruntime.before.server.title')}</b><span>{t('agentruntime.before.server.body', { date: status.commercialTerms.agreedOn })}</span></li> : null}
    </ul>
  );
}

function SignedIn({ connection, cli = CLAUDE_CODE }: { connection: AgentRuntimeConnection; cli?: string }) {
  const t = useT('agentruntime');
  const who = [connection.accountLabel, connection.plan].filter(Boolean).join(' · ') || t('agentruntime.signedIn.reports', { cli });
  return (
    <ul className="rt-facts" aria-label={cli === CLAUDE_CODE ? t('agentruntime.signedIn.label') : t('agentruntime.signedIn.labelFor', { cli })}>
      <li><b>{accountLabel(t, connection.signInMethod)}</b><span>{connection.signedInAt ? <Rich area="agentruntime" k="agentruntime.signedIn.when" values={{ who, date: dateTime(connection.signedInAt) }} components={[<time dateTime={connection.signedInAt} />]} /> : who}</span></li>
      <li><b>{t('agentruntime.before.pays')}</b><span>{t(PAYER[connection.payer ?? 'unknown'])}</span></li>
    </ul>
  );
}

/** One folded line on Connect AI (F-027 AST-1): plain words about which account fits which work. */
export function WhichAccount({ client = 'claude_code' }: { client?: AgentRuntimeClient }) {
  const t = useT('agentruntime');
  return (
    <details className="rt-more">
      <summary>{t('agentruntime.which.title')}</summary>
      {client === 'antigravity' ? <>
        <p className="nset__note">{t('agentruntime.which.google.first')}</p>
        <p className="nset__note">{t('agentruntime.which.google.second')}</p>
      </> : client === 'codex' ? <>
        <p className="nset__note">{t('agentruntime.which.openai.first')}</p>
        <p className="nset__note">{t('agentruntime.which.openai.second')}</p>
      </> : <>
        <p className="nset__note">{t('agentruntime.which.anthropic.first')}</p>
        <p className="nset__note">{t('agentruntime.which.anthropic.second')}</p>
      </>}
    </details>
  );
}

/**
 * One plan in Connect AI (#854), on its own page behind "Change": its state and the provider's remaining usage, who pays,
 * Check sign-in and Sign out. Signing out pauses what uses it; nothing switches to another connection. Removing the whole
 * runtime space signs out of both CLIs.
 */
export function PlanConnection({ client, onStatus }: { client: AgentRuntimeClient; onStatus?: (status: AgentRuntimeStatus) => void }) {
  const t = useT('agentruntime');
  useT('ai'); // loads the plan's name and usage line, which the Connect AI messages say
  const [status, setStatus] = useState<AgentRuntimeStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [errorContext, setErrorContext] = useState<{ action: string; uncertain: boolean } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const generation = useRef(0);
  const acting = useRef(false);
  const pendingRead = useRef<AbortController | null>(null);
  const show = useCallback((next: AgentRuntimeStatus) => { setStatus(next); onStatus?.(next); }, [onStatus]);
  const load = useCallback((signal?: AbortSignal) => {
    if (acting.current) return;
    const current = ++generation.current;
    pendingRead.current?.abort();
    const controller = new AbortController();
    pendingRead.current = controller;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) controller.abort();
    getRuntime(controller.signal).then((next) => {
      if (current !== generation.current || controller.signal.aborted) return;
      show(next); setFailed(false);
    }).catch(() => {
      if (current === generation.current && !controller.signal.aborted) setFailed(true);
    }).finally(() => {
      signal?.removeEventListener('abort', abort);
      if (pendingRead.current === controller) pendingRead.current = null;
    });
  }, [show]);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => { controller.abort(); pendingRead.current?.abort(); generation.current += 1; };
  }, [load]);
  // Reads never replace a newer action result; while an action owns the view, skip polling.
  useEffect(() => {
    if (busy || (status?.binding?.state !== 'releasing' && !status?.auth?.[client])) return;
    const timer = window.setTimeout(() => load(), 2000);
    return () => window.clearTimeout(timer);
  }, [status, load, busy, client]);

  const act = async (key: string, action: () => Promise<AgentRuntimeStatus>, fallback: string) => {
    const current = ++generation.current;
    acting.current = true;
    pendingRead.current?.abort();
    setBusy(key); setError(''); setErrorContext(null);
    let refresh = false;
    try {
      const next = await action();
      if (current === generation.current) { show(next); setConfirmRemove(false); }
    } catch (cause) {
      if (current === generation.current) {
        const offRemoval = key === 'remove' && cause instanceof ApiError && cause.status === 409 && cause.code === AGENT_RUNTIME_ERRORS.off;
        // AUTH_BUSY belongs to auth admission, not removal: an unexpected payload cannot prove no deletion.
        const unknownRemovalBusy = key === 'remove' && cause instanceof ApiError && cause.status === 409 && cause.code === AGENT_RUNTIME_ERRORS.authBusy;
        setError(offRemoval ? t('agentruntime.error.removeOff')
          : unknownRemovalBusy ? fallback : failure(cause, fallback));
        setErrorContext({ action: key, uncertain: unknownRemovalBusy || !(cause instanceof ApiError) || cause.status >= 500 });
        refresh = true;
      }
    } finally {
      if (current === generation.current) {
        acting.current = false; setBusy('');
        if (refresh) load();
      }
    }
  };

  if (failed) return <p className="nset__note">{t('agentruntime.part.failed')} <button type="button" className="ui-link" onClick={() => { setFailed(false); load(); }}>{t('agentruntime.page.tryAgain')}</button></p>;
  if (!status) return <p className="inbox__loading"><Spinner label={t('agentruntime.page.loading')} /></p>;
  const connection = status.connections[client];
  const binding = status.binding;
  const release = status.lastRelease;
  const removing = binding?.state === 'releasing';
  const signedIn = connection?.state === 'signed_in';
  const again = binding?.state === 'sign_in_again' || connection?.state === 'sign_in_again';
  const authPending = status.auth?.[client];
  const { company, cli, vendor } = CLIENT_WORDS[client];
  const confirmedSignOut = binding?.state === 'active' && !binding.recovery && !busy && !error && !authPending
    && status.authCompletion?.disposition !== 'superseded' && connection?.state === 'signed_out'
    && connection.signOut?.failed === false && Boolean(connection.signOut.at) && Number.isFinite(Date.parse(connection.signOut.at))
    ? connection.signOut : null;
  // Nothing to show before a first sign-in: no space yet, no sign-in, no saved outcome and nothing under way.
  if (!binding && !signedIn && !again && !authPending && !connection?.signOut?.failed && !release && !error && !busy) return null;
  // While an action is under way, or its result is unknown, the state shown is only what was last reported.
  const lastReported = Boolean(busy || errorContext?.uncertain);

  return (
    <section className="nset__sec rt" aria-labelledby="rt-h">
      <h3 id="rt-h" className="aset__state"><span className={`aset__dot${signedIn ? ' is-ready' : ''}`} aria-hidden="true" />{t('agentruntime.plan.state', { name: PLAN_LINES[client].name, reported: lastReported ? 'yes' : 'no', state: removing ? 'removing' : signedIn ? 'connected' : again ? 'again' : 'off' })}</h3>
      {signedIn ? <p className="nset__lead" data-testid="plan-usage">{planUsageLine(company, connection?.usage ?? null)}</p> : null}
      {confirmedSignOut ? <p className="nset__note" role="status"><Rich area="agentruntime" k="agentruntime.plan.signedOut" values={{ cli, date: dateTime(confirmedSignOut.at) }} components={[<b />, <time dateTime={confirmedSignOut.at} />]} /></p> : null}
      {connection?.signOut?.failed && !signedIn ? (
        <p className="nset__problem" role="note"><Icon name="alert" size={14} /><span><Rich area="agentruntime" k="agentruntime.plan.signOutFailed" values={{ vendor, client }} components={[<b />]} /></span></p>
      ) : null}
      {!binding && release?.signOutFailed ? (
        <p className="nset__problem" role="note"><Icon name="alert" size={14} /><span><Rich area="agentruntime" k="agentruntime.plan.releaseFailed" components={[<b />]} /></span></p>
      ) : null}
      {!binding && release && release.reason !== 'owner' ? (
        <p className="nset__note">{t('agentruntime.plan.released', { date: dateTime(release.at), reason: release.reason === 'idle' ? 'idle' : release.reason === 'auth_recovery' ? 'recovery' : 'other', failed: release.signOutFailed ? 'yes' : 'no' })}</p>
      ) : null}
      {removing ? <p className="nset__note" role="status"><Spinner /> {binding?.recovery ? t('agentruntime.plan.recovering') : t('agentruntime.plan.removing')}</p> : null}
      {authPending ? <p className="nset__note" role="status"><Spinner /> {t('agentruntime.plan.pending', { step: authPending === 'signing_out' ? 'out' : authPending === 'signing_in' ? 'in' : 'check', cli })}</p> : null}
      {status.authCompletion?.disposition === 'superseded' ? <p className="nset__problem" role="status">{t('agentruntime.plan.superseded')}</p> : null}
      {error ? <p id="rt-error" className="nset__error" role="alert"><Icon name="alert" size={14} />{error}</p> : null}
      {connection?.accountChange ? (
        <div className="nset__problem rt-notice" role="alert">
          <Icon name="alert" size={14} />
          <span><Rich area="agentruntime" k="agentruntime.change.notice" values={{ hasPrevious: connection.accountChange.previousLabel ? 'yes' : 'no', previous: connection.accountChange.previousLabel ?? '', current: connection.accountLabel ?? t('agentruntime.change.another'), date: dateTime(connection.accountChange.at) }} components={[<b />]} /></span>
          <Button variant="quiet" busy={busy === 'notice'} onClick={() => void act('notice', () => dismissNotice(client), t('agentruntime.error.save'))}>{t('agentruntime.change.gotIt')}</Button>
        </div>
      ) : null}
      {signedIn && connection ? <SignedIn connection={connection} cli={cli} /> : null}
      {removing ? null : (
        <div className="aset__actions rt-actions">
          {signedIn && !authPending ? <Button variant="secondary" busy={busy === 'check'} onClick={() => void act('check', () => checkRuntime(client), t('agentruntime.error.check'))}>{t('agentruntime.plan.check')}</Button> : null}
          {signedIn ? <Button variant="secondary" busy={busy === 'signout'} onClick={() => void act('signout', () => signOutRuntime(client), t('agentruntime.error.signOut'))}>{t('agentruntime.plan.signOut')}</Button> : null}
          {binding && !confirmRemove ? <Button variant="quiet" onClick={() => setConfirmRemove(true)}>{t('agentruntime.plan.removeOpen')}</Button> : null}
        </div>
      )}
      {signedIn ? <p className="nset__note">{t('agentruntime.plan.signOutNote')}</p> : null}
      {binding && confirmRemove && !removing ? (
        <div className="details__confirm" role="group" aria-label={t('agentruntime.plan.removeTitle')}>
          <p>{t('agentruntime.plan.removeBody')}</p>
          {error && errorContext?.action === 'remove' ? <p className="nset__error" aria-hidden="true"><Icon name="alert" size={14} />{error}</p> : null}
          <div className="aset__actions">
            <Button variant="danger" aria-describedby={error && errorContext?.action === 'remove' ? 'rt-error' : undefined} busy={busy === 'remove'} onClick={() => void act('remove', removeRuntime, t('agentruntime.error.remove'))}>{t('agentruntime.plan.removeConfirm')}</Button>
            <Button variant="secondary" aria-describedby={error && errorContext?.action === 'remove' ? 'rt-error' : undefined} onClick={() => setConfirmRemove(false)}>{t('agentruntime.page.cancel')}</Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
