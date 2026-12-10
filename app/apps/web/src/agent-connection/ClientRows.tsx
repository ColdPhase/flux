import { useState } from 'react';
import { Link } from 'react-router';
import type { AgentConnection } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Button, Icon } from '../ui';
import { revokeAgentConnection } from './api';
import { mayDoLabel } from '../my-agents/agentLabel';
import '../my-agents/my-agents.css';
import './connection.css';
import { useT } from '../i18n';

/**
 * The person's own Claude Code or Codex, one row each in Settings › AI's Connect AI card (F-026 §7 Agents and AI, #1363): the terminal mark in
 * the icon tile the connections have (as `desktop-settings-ai` draws it), "Claude Code on this computer", "For code on your computer. Same rules as your agents.", its tag, "Ask me first on" or "Ask me first off" (a link to the page
 * where it is changed) and Disconnect. Disconnect asks in the row, in one line, and stops the client's access at once.
 */
export function ClientRows({ connections, onDisconnected }: { connections: AgentConnection[]; onDisconnected: (connectionId: string) => void }) {
  const t = useT('agentconnection');
  const tAgents = useT('myagents'); // the "Ask me first" tag is said by the agents' messages
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function disconnect(connectionId: string) {
    setBusy(true); setError('');
    try { await revokeAgentConnection(connectionId); setConfirming(null); onDisconnected(connectionId); }
    catch (cause) { setError(cause instanceof ApiError && cause.status < 500 && cause.message ? cause.message : t('agentconnection.row.failed')); }
    finally { setBusy(false); }
  }

  return <>{connections.map((connection) => (
    <li key={connection.id} className="sset-row cai__row client-row" data-client={connection.id}>
      <span className="sset-row__ic" aria-hidden="true"><Icon name="terminal" size={16} /></span>
      <span className="sset-row__b">
        <span className="sset-row__t">{connection.name}</span>
        <span className="sset-row__s">{t('agentconnection.row.sub')}</span>
        {confirming === connection.id ? (
          <span className="client-row__confirm" role="group" aria-label={t('agentconnection.row.disconnectLabel', { name: connection.name })}>
            <span>{t('agentconnection.row.confirm')}</span>
            <Button variant="secondary" size="sm" busy={busy} onClick={() => { void disconnect(connection.id); }}>{t('agentconnection.row.disconnect')}</Button>
            <Button variant="quiet" size="sm" disabled={busy} onClick={() => { setConfirming(null); setError(''); }}>{t('agentconnection.row.cancel')}</Button>
          </span>
        ) : null}
        {confirming === connection.id && error ? <span className="client-row__error" role="alert"><Icon name="alert" size={14} />{error}</span> : null}
      </span>
      <Link className="agl__may client-row__may" to="/settings/agents/connect" aria-label={t('agentconnection.row.changeLabel', { name: connection.name, label: mayDoLabel(tAgents, connection) })}>{mayDoLabel(tAgents, connection)}</Link>
      {confirming === connection.id ? null : <Button variant="quiet" size="sm" className="cai__change" aria-label={t('agentconnection.row.disconnectLabel', { name: connection.name })} onClick={() => { setConfirming(connection.id); setError(''); }}>{t('agentconnection.row.disconnect')}</Button>}
    </li>
  ))}</>;
}
