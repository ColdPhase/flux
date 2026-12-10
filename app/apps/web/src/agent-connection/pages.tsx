import { useState, type ReactNode } from 'react';
import { Link, redirect, useLoaderData, type LoaderFunctionArgs } from 'react-router';
import type { AgentConnection } from '@flux/contracts';
import { getMe } from '../api/auth';
import { ApiError, NetworkError } from '../api/client';
import { SettingsBack } from '../app/SettingsBack';
import { signInPath } from '../auth/logic';
import { Button, Icon, Kreska } from '../ui';
import { decideAgentConsent, followOAuthRedirect, getConsentContext, listAgentConnections, revokeAgentConnection, type ConsentContext } from './api';
import { ClientGuide } from './ClientGuide';
import { AskMeFirst } from './AskMeFirst';
import './connection.css';
import { Rich, t, useT } from '../i18n';

interface ConnectionData { connections: AgentConnection[] }

function queryFrom(request: Request) { return new URL(request.url).search.slice(1); }

async function requirePerson(request: Request) {
  const me = await getMe(request.signal);
  if (!me) {
    const url = new URL(request.url);
    throw redirect(signInPath(`${url.pathname}${url.search}`));
  }
  return me;
}

/** Settings → AI → your agent app: where a person sees their connected clients and sets what each may do (#763 AG-2, #859). */
export const CONNECT_AGENT_SETTINGS = '/settings/agents/connect';

/**
 * `/connect-agent` is only a way to the Settings page. A client's sign-in no longer passes through it: connecting is one decision on
 * the consent page, so nothing is chosen first (#859).
 */
export function agentConnectionEntryLoader(): never { throw redirect(CONNECT_AGENT_SETTINGS); }

export async function agentConnectionLoader({ request }: LoaderFunctionArgs): Promise<ConnectionData> {
  await requirePerson(request);
  // The owner's assistant has its own screen; it is never one of the local clients listed here.
  return { connections: (await listAgentConnections(request.signal)).filter((connection) => connection.computeSource !== 'owner_assistant') };
}

export async function agentConsentLoader({ request }: LoaderFunctionArgs): Promise<{ context: ConsentContext | null; oauthQuery: string }> {
  await requirePerson(request);
  const oauthQuery = queryFrom(request);
  // Opened with no request behind it (a bookmark, a typed address): said as a sign-in page says things, not as an error that Try again could mend (#1371).
  if (!oauthQuery) return { context: null, oauthQuery: '' };
  const context = await getConsentContext(oauthQuery, request.signal);
  return { context, oauthQuery };
}

function describeError(error: unknown) {
  if (error instanceof NetworkError) return t('agentconnection.error.network');
  if (error instanceof ApiError) {
    if (error.status === 401) return t('agentconnection.error.session');
    if (error.status === 403 || error.status === 404) return t('agentconnection.error.gone');
    if (error.status === 400 || error.status === 409) return t('agentconnection.error.invalid');
  }
  return error instanceof Error && error.message.startsWith('Flux did not return') ? error.message : t('agentconnection.error.other'); // i18n-skip: matches a thrown error's own text
}

function Head({ eyebrow, title, children }: { eyebrow?: string; title: string; children: ReactNode }) {
  return <header className="connection__head">
    {/* Agents are Kreska (F-026 §3), not the assistant's spark (#763 WF-5). */}
    {eyebrow ? <span className="connection__eyebrow"><Kreska size={16} /> {eyebrow}</span> : null}
    <h1>{title}</h1>
    <p>{children}</p>
  </header>;
}

/** The person's own Claude Code or Codex (F-026 §7): each connected one with its Ask me first switch and Disconnect, then how to connect another (#1363). */
export function AgentConnectionPage() {
  const t = useT('agentconnection');
  const { connections } = useLoaderData() as ConnectionData;
  const [items, setItems] = useState(connections.filter((connection) => !connection.revokedAt));
  const [ended, setEnded] = useState(connections.filter((connection) => connection.revokedAt));
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function disconnect(connectionId: string) {
    setBusy(true); setError(null);
    try {
      await revokeAgentConnection(connectionId);
      const gone = items.find((item) => item.id === connectionId);
      if (gone) setEnded((current) => [{ ...gone, revokedAt: new Date().toISOString() }, ...current]);
      setItems((current) => current.filter((item) => item.id !== connectionId));
      setConfirming(null);
    } catch (cause) { setError(describeError(cause)); }
    finally { setBusy(false); }
  }

  return <section className="connection" aria-label={t('agentconnection.page.label')}>
    <Head title={t('agentconnection.page.title')}>
      {t('agentconnection.page.lead')}
    </Head>
    {error ? <div className="connection__alert" role="alert">{error}</div> : null}
    {items.length ? <ul className="connection__list" aria-label={t('agentconnection.page.list')}>{items.map((connection) => <li className="connection__saved sset-card" key={connection.id}>
      <div className="connection__row">
        {/* The app's one mark, the terminal, as in its row in Settings › AI (F-026 §7): it is not an agent, so no Kreska and no agent colour. */}
        <span className="connection__mark" aria-hidden="true"><Icon name="terminal" size={16} /></span>
        <div className="connection__summary">
          <strong>{connection.name}</strong>
          <span className="connection__meta">{t('agentconnection.row.sub')}</span>
        </div>
      </div>
      <AskMeFirst connectionId={connection.id} initial={connection.mayDo} />
      {confirming === connection.id
        ? <div className="connection__revoke"><span>{t('agentconnection.row.confirm')}</span>
          <Button variant="secondary" size="sm" busy={busy} onClick={() => { void disconnect(connection.id); }}>{t('agentconnection.row.disconnect')}</Button>
          <Button variant="quiet" size="sm" onClick={() => setConfirming(null)}>{t('agentconnection.row.cancel')}</Button></div>
        : <Button variant="quiet" size="sm" onClick={() => setConfirming(connection.id)}>{t('agentconnection.row.disconnect')}</Button>}
    </li>)}</ul> : <p className="connection__help">{t('agentconnection.page.none')}</p>}
    {ended.length ? <details className="connection__history">
      <summary>{t('agentconnection.page.history', { count: ended.length })}</summary>
      <p>{t('agentconnection.page.historyNote')}</p>
      <ul>{ended.map((connection) => <li key={connection.id}><strong>{connection.name}</strong><span>{t('agentconnection.page.disconnected')}</span></li>)}</ul>
    </details> : null}
    <ClientGuide origin={window.location.origin} />
  </section>;
}

/** The same page inside Settings, with the way back first on the left as on every Settings sub-page (Spokój). */
export function AgentConnectionSettings() {
  return (
    <div className="pane-scroll">
      <div className="pane-in sset-in connection-settings">
        <SettingsBack />
        <AgentConnectionPage />
      </div>
    </div>
  );
}

/** Where an approved request goes (#287): the redirect host, the client_id host and a warning off this computer. */
function ConsentDestination({ context }: { context: ConsentContext }) {
  const t = useT('agentconnection');
  const { redirect, clientIdHost } = context;
  return <section className="connection__destination" aria-labelledby="consent-destination">
    <h2 id="consent-destination">{t('agentconnection.consent.where')}</h2>
    <dl>
      <div><dt>{t('agentconnection.consent.sendsTo')}</dt><dd className="connection__host">{redirect.host}</dd></div>
      <div><dt>{t('agentconnection.consent.details')}</dt>{clientIdHost
        ? <dd className="connection__host">{clientIdHost}</dd>
        : <dd>{t('agentconnection.consent.registered')}</dd>}</div>
    </dl>
    {redirect.kind === 'loopback'
      ? <p><Rich area="agentconnection" k="agentconnection.consent.loopback" values={{ named: clientIdHost ? 'yes' : 'no', host: clientIdHost ?? '' }} components={[<strong key="host" />]} /></p>
      : <p className="connection__warning" role="note">
        <Icon name="alert" size={16} />
        {redirect.kind === 'app'
          ? <span><Rich area="agentconnection" k="agentconnection.consent.appLink" components={[<strong key="b" />]} /></span>
          : <span><Rich area="agentconnection" k="agentconnection.consent.remote" values={{ host: redirect.host }} components={[<strong key="b" />]} /></span>}
      </p>}
  </section>;
}

export function AgentConsentPage() {
  const t = useT('agentconnection');
  const { context, oauthQuery } = useLoaderData() as { context: ConsentContext | null; oauthQuery: string };
  if (!context) {
    return (
      <div className="auth__head">
        <h1 className="auth__title">{t('agentconnection.consent.incomplete')}</h1>
        <p className="auth__lead">{t('agentconnection.consent.incompleteLead')}</p>
        <p><Link className="ui-btn ui-btn--secondary ui-btn--lg" to="/">{t('agentconnection.consent.home')}</Link></p>
      </div>
    );
  }
  return <ConsentReview context={context} oauthQuery={oauthQuery} />;
}

/**
 * The whole sign-in (#859, F-036 LC-1): who asks, where access goes and what it will be, then Allow or Deny. Nothing else is chosen.
 * Allow makes the client's connection when it has none, with an agent of the person's own behind it; Deny makes nothing.
 */
function ConsentReview({ context, oauthQuery }: { context: ConsentContext; oauthQuery: string }) {
  const t = useT('agentconnection');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function decide(accept: boolean) {
    setBusy(true); setError(null);
    try { followOAuthRedirect(await decideAgentConsent(accept, oauthQuery)); }
    catch (cause) { setError(describeError(cause)); setBusy(false); }
  }
  return <section className="connection connection--consent" aria-label={t('agentconnection.consent.label')}>
    <Head eyebrow={t('agentconnection.consent.eyebrow')} title={t('agentconnection.consent.title', { name: context.clientName })}>
      {context.connectionName
        ? <Rich area="agentconnection" k="agentconnection.consent.again" values={{ name: context.clientName, connection: context.connectionName }} components={[<strong key="a" />, <strong key="b" />]} />
        : <Rich area="agentconnection" k="agentconnection.consent.wants" values={{ name: context.clientName }} components={[<strong key="a" />]} />}
    </Head>
    {error ? <div className="connection__alert" role="alert">{error}</div> : null}
    <ConsentDestination context={context} />
    <ul className="connection__scopes" aria-label={t('agentconnection.consent.scopes')}>
      <li><Icon name="check" size={15} /><span><strong>{t('agentconnection.consent.rightsTitle')}</strong><small>{t('agentconnection.consent.rights')}</small></span></li>
      <li><Icon name="check" size={15} /><span><strong>{t('agentconnection.consent.undoTitle')}</strong><small>{t('agentconnection.consent.undo')}</small></span></li>
      <li><Icon name="check" size={15} /><span><strong>{t('agentconnection.consent.waitTitle')}</strong><small>{t('agentconnection.consent.wait')}</small></span></li>
    </ul>
    <div className="connection__footer">
      <Button variant="primary" size="lg" busy={busy} onClick={() => { void decide(true); }}>{t('agentconnection.consent.allow')}</Button>
      <Button size="lg" disabled={busy} onClick={() => { void decide(false); }}>{t('agentconnection.consent.deny')}</Button>
    </div>
    <p className="connection__help">{t('agentconnection.consent.help')}</p>
  </section>;
}
