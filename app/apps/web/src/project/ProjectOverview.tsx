import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { plainMessageText, type DecisionRowProjection, type NamedPrincipal, type NativeWorkRow, type WorkRowProjection } from '@flux/contracts';
import { AgentIdentity, Icon, type IconName } from '../ui';
import { useShellData } from '../app/data';
import { useShellActions, type DetailsView, type OverviewView } from '../app/shellContext';
import { decisionState, statusPhrase } from '../work/format';
import { ownerNames } from '../work/owners';
import { useOverviewWork } from '../work/useOverviewWork';
import { WorkPagination } from '../work/WorkPagination';
import { useProjectShell } from './data';
import { docUrl } from '../docs/api';
import { useOpenConversation } from './OverviewContext';
import { agentDisplayName } from '../docs/format';
import { agentAuthorOwner, useAgentOwners } from '../agents/owners';
import { useAgentHue } from '../agents/hues';
import './overview.css';
import { RefLink } from '../place/origin';
import { Rich, useT } from '../i18n';

/** Hooks run before the shell is known; this stands in for it and is never shown. */

interface Row {
  key: string;
  icon: IconName;
  kind: string;
  title: string;
  sub?: ReactNode;
  need?: boolean;
  open?: DetailsView;
  to?: string;
  native?: { kind: NativeWorkRow['kind']; id: string };
}

/** Sub-line parts joined with " · "; an agent's identity (Kreska, "Agent", "for <owner>") stays one part. */
function dotted(parts: ReactNode[]): ReactNode {
  return parts.filter(Boolean).map((part, index) => <Fragment key={index}>{index ? ' · ' : null}{part}</Fragment>);
}

/** A single page of objects has no pager (#512, AC-6); while the page is unread the pager keeps its own loading state. */
const multiPage = (page: { previousCursor: string | null; nextCursor: string | null } | null) => !page || !!page.previousCursor || !!page.nextCursor;

function Rows({ label, slug, rows, empty, controls }: { label: string; slug: string; rows: Row[]; empty?: ReactNode; controls?: ReactNode }) {
  const t = useT('project');
  const { openDetails } = useShellActions();
  const [node, setNode] = useState<HTMLUListElement | null>(null);
  const [overflow, setOverflow] = useState(false);
  const attachList = useCallback((list: HTMLUListElement | null) => { setNode(list); setOverflow(false); }, []);
  useEffect(() => {
    if (!node || !controls) return;
    const measure = () => setOverflow(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    for (const child of node.children) observer.observe(child);
    return () => observer.disconnect();
  }, [node, controls, rows]);
  const id = `ov-${slug}`;
  if (!rows.length && !empty && !controls) return null;
  return (
    <section className="details__sec ov-sec" aria-labelledby={id}>
      <h4 id={id}>{label}</h4>
      {controls}
      {rows.length ? (
        <ul className="ov-rows" ref={attachList}>
          {rows.map((row) => {
            const body = <>
              <Icon name={row.icon} size={16} className="ov-row__ic" />
              <span className="ov-row__b">
                {row.kind ? <span className="ov-row__k">{row.kind}</span> : null}
                <span className="ov-row__t">{row.title}</span>
                {row.sub ? <span className={`ov-row__s${row.need ? ' ws-need' : ''}`}>{row.sub}</span> : null}
              </span>
              <Icon name="chevron-right" size={16} className="ov-row__go" />
            </>;
            return <li key={row.key}>{row.to
              ? <RefLink className="ov-row" to={row.to}>{body}</RefLink>
              : <button type="button" className="ov-row" data-work-kind={row.native?.kind} data-work-id={row.native?.id} onClick={() => openDetails(row.open)}>{body}</button>}</li>;
          })}
        </ul>
      ) : <p className="ov-empty">{empty}</p>}
      {controls && node && rows.length > 0 && overflow ? <p className="ov-scroll-hint"><Icon name="chevron-down" size={12} />{t('project.overview.scrollHint', { count: rows.length })}</p> : null}
    </section>
  );
}

const clip = (text: string) => (text.length > 280 ? `${text.slice(0, 279)}…` : text);

/**
 * What one message is connected to (#117, direction C "overview"), each one step away: the tasks and decisions made from it, and their
 * sources and Wiki pages. It opens from a message's "view linked objects". A space has no panel of its own (#1419): who is in it,
 * its AI switch and its GitHub are in its settings.
 */
export function ProjectOverview({ messageId, selection }: { messageId: string; selection?: OverviewView['selection'] }) {
  const t = useT('project');
  const shell = useProjectShell();
  const open = useOpenConversation();
  const { me } = useShellData();
  const read = useOverviewWork(me.user.id, shell?.project.id ?? null, messageId);
  const owners = useAgentOwners(shell?.project);
  const hue = useAgentHue();
  if (!shell) return null;
  const { project, people } = shell;
  // An agent is named with Kreska, the "Agent" tag and its owner; a person by name only.
  // A retained agent's owner comes from the row's scoped relation, resolved against this fresh audience only.
  const byline = (who: NamedPrincipal): ReactNode =>
    who.kind === 'agent' ? <AgentIdentity name={who.name} owner={agentAuthorOwner(who, owners)} icon={14} hue={hue(who)} /> : who.name;
  const conversation = open?.conversation ?? null;
  // Older messages loaded by the feed are absent from the route's latest-message window.
  // Keep exactly the selected native message, scoped to its reader/project/conversation,
  // and expose it only after the current native association read verifies that source.
  // A root's Details also work from the stream (UI116-1), while no thread or another thread is open:
  // roots are the stream's own messages (sequence 1) of this project.
  const selected = selection?.accountId === me.user.id && selection.projectId === project.id
    && selection.message.id === messageId && (selection.message.conversationId === conversation?.id || selection.message.sequence === 1)
    ? selection.message : null;
  const message = read.page ? conversation?.messages.find((item) => item.id === messageId)
    ?? open?.roots?.roots.find((root) => root.message.id === messageId)?.message ?? selected : null;

  // One native row window for every matching role, including Related-only objects.
  // Conversation scope covers all native messages, independently of its source-count window.
  const rows = read.page?.items ?? [];
  const work = rows.filter((item): item is WorkRowProjection => item.kind === 'work');
  const decisions = rows.filter((item): item is DecisionRowProjection => item.kind === 'decision');
  const workRow = (item: WorkRowProjection): Row => ({ key: `work:${item.id}`, native: item, icon: 'tasks', kind: t('project.overview.task'), title: item.title, sub: dotted([statusPhrase(item), item.owners.length === 1 ? byline(item.owners[0]!) : item.owners.length ? ownerNames(item.owners, me.user.id) : null]), open: { kind: 'work', id: item.id } });
  const decisionRow = (item: DecisionRowProjection): Row => ({ key: `decision:${item.id}`, native: item, icon: 'flag', kind: t('project.overview.decision'), title: item.title, sub: decisionState(item), need: item.status === 'proposed', open: { kind: 'decision', id: item.id } });
  const linked = [...decisions.filter((item) => item.status === 'proposed').map(decisionRow), ...decisions.filter((item) => item.status !== 'proposed').map(decisionRow), ...work.map(workRow)];
  const byRef = new Map(rows.map((row) => [`${row.kind}:${row.id}`, row]));
  const relationItems = read.links?.items ?? [];

  // Wiki pages the message cites (a saved source is a Wiki page, #1419 item 20), and the ones the linked objects are based on.
  const sources = new Map<string, Row>();
  if (message?.source) {
    const key = `${message.source.materialId}:${message.source.version}`;
    sources.set(key, { key, icon: 'doc', kind: t('project.overview.wikiVersion', { version: message.source.version }), title: t('project.overview.wikiPage'), sub: t('project.overview.cited'), to: `/materials/${message.source.materialId}/versions/${message.source.version}` });
  }
  for (const link of relationItems) {
    const object = byRef.get(`${link.from.type}:${link.from.id}`);
    if (!object) continue;
    if (link.to.type === 'material') {
      const key = `${link.to.id}:${link.to.version}`;
      sources.set(key, { key, icon: 'doc', kind: t('project.overview.wikiVersion', { version: link.to.version }), title: link.toTitle, sub: sources.get(key)?.sub ?? t('project.overview.usedBy', { title: object.title }), to: `/materials/${link.to.id}/versions/${link.to.version}` });
    }
  }

  // Docs that include or mention what is linked here.
  const docRows = new Map<string, Row>();
  for (const link of relationItems) {
    if (link.from.type !== 'doc' || link.to.type !== 'decision') continue;
    const object = byRef.get(`${link.to.type}:${link.to.id}`);
    if (object && (!docRows.has(link.from.id) || link.role === 'source')) docRows.set(link.from.id, { key: link.from.id, icon: 'doc', kind: link.role === 'source' ? t('project.overview.includes') : t('project.overview.mentions'), title: link.fromTitle, sub: t('project.overview.quoted', { title: object.title }), to: docUrl(project.id, link.from.id) });
  }
  const mine = !!message && message.authorId === me.user.id;
  const sender: ReactNode = message ? (message.authorId === null
    ? <AgentIdentity name={agentDisplayName(message.author)} owner={agentAuthorOwner(message.author, owners)} icon={14} hue={hue(message.author)} />
    : mine ? null : people?.find((person) => person.id === message.authorId)?.name ?? null) : null;
  const title: ReactNode = !message ? t('project.overview.message') : mine ? t('project.overview.messageFromYou')
    : sender ? <Rich area="project" k="project.overview.messageFrom" components={[<>{sender}</>]} /> : t('project.overview.messageFromMember');

  return (
    <div className="details ov" data-overview-phase={read.objects.phase} data-overview-observed-at={read.page?.observedAt} data-overview-relations-phase={read.relations.phase} data-overview-relations-observed-at={read.links?.observedAt}>
      {/* The message's Details name it and the space (#266). */}
      <p className="details__eyebrow">{project.name}</p>
      <div className="ov-head ov-head--plain"><h3 className="details__title">{title}</h3></div>
      {message ? <p className="details__lead ov-quote">{clip(plainMessageText(message.body))}</p> : null}
      <Rows label={t('project.overview.madeFrom')} slug="made-from-this-message" rows={linked}
        controls={read.objects.phase !== 'idle' ? <>
          {read.objects.phase === 'unavailable' ? <p className="wd-error" role="alert">{t('project.overview.objectsFailed')} <button type="button" className="ui-link" onClick={read.refreshObjects}>{t('project.overview.objectsRefresh')}</button></p> : null}
          {/* One page is not paginated (#512, AC-6). */}
          {multiPage(read.page) ? <WorkPagination page={read.page} busy={read.objectBusy} label={t('project.overview.objectPages')} onCursor={read.moveObjects} onRefresh={read.refreshObjects} /> : null}
        </> : undefined}
        empty={read.page?.total === 0 ? t('project.overview.nothingLinked') : read.page && !rows.length ? t('project.overview.noneOnPage') : undefined} />
      {rows.length ? <div className="ov-relations">
        <p className="ov-note">{t('project.overview.relationsNote', { count: rows.length })}</p>
        {read.relations.phase === 'unavailable' ? <p className="wd-error" role="alert">{t('project.overview.linksFailed')} <button type="button" className="ui-link" onClick={read.refreshRelations}>{t('project.overview.linksRefresh')}</button></p> : null}
        {multiPage(read.links) ? <WorkPagination page={read.links} busy={read.relationBusy} label={t('project.overview.relationPages')} noun="links" onCursor={read.moveRelations} onRefresh={read.refreshRelations} /> : null}
      </div> : null}
      <Rows label={t('project.overview.sources')} slug="sources" rows={[...sources.values()]} />
      <Rows label={t('project.overview.wiki')} slug="wiki" rows={[...docRows.values()]} />
    </div>
  );
}
