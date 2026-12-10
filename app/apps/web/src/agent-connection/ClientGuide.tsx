import { useState, type ReactNode } from 'react';
import { Tabs, type TabItem } from '../ui';
import { useT, type T } from '../i18n';

// Equal setup for every external MCP client (F-020 PROV-5): each gets its own add and login
// commands, and all of them get the same OAuth consent and presentation in Flux. The
// client label a person picks below is a recognition aid, not a verified identity.
//
// Commands checked 2026-10-02 against the clients' own sources:
// - Claude Code: `claude mcp add --transport http <name> <url>` and `claude mcp login <name>`, as
//   recorded with a real Claude Code 2.1.281 connection in docs/development/agent-connection.md.
// - Codex: openai/codex `codex-rs/cli/src/mcp_cmd.rs` on main
//   (https://raw.githubusercontent.com/openai/codex/main/codex-rs/cli/src/mcp_cmd.rs): usage
//   `codex mcp add [OPTIONS] <NAME> (--url <URL> | -- <COMMAND>...)`; `add` starts the OAuth flow
//   itself when the server supports it, and `codex mcp login <NAME>` authenticates later. The
//   developers.openai.com Codex pages could not be reached from the implementation sandbox.

/**
 * The quick start's address (#320). The server accepts plain http only for a loopback
 * FLUX_PUBLIC_ORIGIN (localhost, 127.0.0.0/8, [::1]); any other address is https already.
 */
function isLoopbackOrigin(origin: string) {
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
  } catch { return false; }
}

type GuideClient = 'claude_code' | 'codex' | 'other';
const guideTabs = (t: T): TabItem[] => [
  { id: 'claude_code', label: 'Claude Code' }, // i18n-skip: product name
  { id: 'codex', label: 'Codex' }, // i18n-skip: product name
  { id: 'other', label: t('agentconnection.guide.another') },
];

/** The commands behind one quiet "Show the command": the page says what to do in plain words and keeps the terminal text out of the way (#1363). */
function ShowCommand({ children, label }: { children: ReactNode; label: string }) {
  return <details className="connection__show">
    <summary>{label}</summary>
    {children}
  </details>;
}

/**
 * One app at a time (#763 AG-2, #1363): a tab per app, each with what to do in plain words, its terminal commands behind "Show the command", and how work
 * starts in a space. Release verification notes live in docs and the CHANGELOG, never on this page (#763 AG-3).
 */
export function ClientGuide({ origin, initial = 'claude_code' }: { origin: string; initial?: GuideClient }) {
  const t = useT('agentconnection');
  const url = `${origin}/mcp`;
  const [client, setClient] = useState<GuideClient>(initial);
  return <div className="connection__guide">
    <h2>{t('agentconnection.guide.title')}</h2>
    <p>{t('agentconnection.guide.lead')}</p>
    {isLoopbackOrigin(origin)
      ? <p>{t('agentconnection.guide.loopback')}</p>
      : null}
    <Tabs items={guideTabs(t)} value={client} onChange={(id) => setClient(id as GuideClient)} label={t('agentconnection.guide.which')} panelIdPrefix="guide" className="connection__tabs" />
    {client === 'claude_code' ? <section className="connection__client" role="tabpanel" id="guide-claude_code" aria-labelledby="guide-tab-claude_code">
      <h3>{t('agentconnection.guide.claudeAdd')}</h3>
      <p>{t('agentconnection.guide.claudeSteps')}</p>
      <ShowCommand label={t('agentconnection.guide.showCommand')}><code>{`claude mcp add --transport http flux ${url}\nclaude mcp login flux`}</code></ShowCommand>
      <h3>{t('agentconnection.guide.startWork')}</h3>
      <p>{t('agentconnection.guide.claudeStart')}</p>
      <ShowCommand label={t('agentconnection.guide.showCommands')}><code>{'/mcp__flux__start_work Garden club\n/mcp__flux__resume_work'}</code></ShowCommand>
    </section> : client === 'codex' ? <section className="connection__client" role="tabpanel" id="guide-codex" aria-labelledby="guide-tab-codex">
      <h3>{t('agentconnection.guide.codexAdd')}</h3>
      <p>{t('agentconnection.guide.codexSteps')}</p>
      <ShowCommand label={t('agentconnection.guide.showCommand')}><code>{`codex mcp add flux --url ${url}\ncodex mcp login flux`}</code></ShowCommand>
      <h3>{t('agentconnection.guide.startWork')}</h3>
      <p>{t('agentconnection.guide.codexStart')}</p>
      <p>{t('agentconnection.guide.codexUpdate')}</p>
    </section> : <section className="connection__client" role="tabpanel" id="guide-other" aria-labelledby="guide-tab-other">
      <h3>{t('agentconnection.guide.otherAdd')}</h3>
      <p>{t('agentconnection.guide.otherSteps')}</p>
      <code>{url}</code>
      <h3>{t('agentconnection.guide.startWork')}</h3>
      <p>{t('agentconnection.guide.otherStart')}</p>
    </section>}
    <p>{t('agentconnection.guide.account')}</p>
  </div>;
}
