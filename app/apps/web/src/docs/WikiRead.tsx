import { useEffect, useState, type ReactNode } from 'react';
import type { DocMention, NamedPrincipal, NativeWorkRow } from '@flux/contracts';
import { useT } from '../i18n';
import { AgentIdentity, Icon, StatusGlyph, TASK_STATE_WORD } from '../ui';
import { Morph } from '../ui/Morph';
import { getWorkReferenceRows, getWorkRelations } from '../work/read-api';
import { agentAuthorOwner, type AgentOwners } from '../agents/owners';
import { shortDate } from './format';
import type { MdReference } from './MarkdownDocument';
import { withoutOwnNumber } from './markdownDocument';

// The references a page holds, as the page shows them (F-026, #354; F-034): a task as its glyph, #number and word,
// a page with its icon, and a decision alone on its line as a live card with its short reason. The editor (#869),
// an earlier version and History's comparison draw the same marks.

/** A person's name, or an agent as the final design names it: its name, the Agent tag and "for <owner>". */
function WhoName({ who, owners }: { who: NamedPrincipal; owners: AgentOwners }) {
  return who.kind === 'agent' ? <AgentIdentity name={who.name} owner={agentAuthorOwner(who, owners)} icon={false} hue={who.colour} className="wiki-who__agent" /> : <>{who.name}</>;
}

export interface Heading { id: string; text: string; level: number }

/** One mark of a reference; `source` is where a decision came from (CW-16). */
export type Mark = { kind: 'glyph' | 'word'; row: NativeWorkRow } | { kind: 'decision'; row: NativeWorkRow; source?: string } | { kind: 'page' };

/**
 * The tasks and decisions a page refers to, as this person can read them now (`type:id` keys, at most 100 per read),
 * and where each decision came from (its first source message, CW-16).
 */
export async function readReferences(projectId: string, refs: string[], signal: AbortSignal) {
  const chunks: string[][] = [];
  for (let start = 0; start < refs.length; start += 100) chunks.push(refs.slice(start, start + 100));
  const decisions = refs.filter((ref) => ref.startsWith('decision:')).slice(0, 100);
  const basedOn = decisions.length ? getWorkRelations(projectId, { objects: decisions.join(','), role: 'source', limit: 100 }, signal).then((page) => {
    const found = new Map<string, string>();
    for (const link of page.items) if (link.from.type === 'decision' && link.to.type === 'message' && !found.has(link.from.id) && link.toTitle) found.set(link.from.id, link.toTitle);
    return found;
  }, () => new Map<string, string>()) : Promise.resolve(new Map<string, string>());
  const [reads, sources] = await Promise.all([Promise.all(chunks.map((chunk) => getWorkReferenceRows(projectId, chunk.join(','), signal))), basedOn]);
  return { rows: new Map<string, NativeWorkRow>(reads.flatMap((read) => read.items).map((row) => [`${row.kind}:${row.id}`, row])), sources };
}

const RETRY_MS = 5000;
const NO_ROWS = { rows: new Map<string, NativeWorkRow>(), sources: new Map<string, string>() };

/**
 * The tasks and decisions a saved version refers to (`type:id` keys), as this person can read them now, and where each decision came
 * from. The marks follow the objects: the read repeats when the window gets focus, and soon after a failed read.
 */
export function useReferenceRows(projectId: string, refs: string[]) {
  const key = refs.join(',');
  const [read, setRead] = useState<{ key: string; rows: Map<string, NativeWorkRow>; sources: Map<string, string> }>({ key: '', ...NO_ROWS });
  useEffect(() => {
    if (!key) return;
    const wanted = key.split(',');
    let controller = new AbortController();
    let retry = 0;
    const load = () => {
      controller.abort();
      window.clearTimeout(retry);
      controller = new AbortController();
      const signal = controller.signal;
      readReferences(projectId, wanted, signal).then(({ rows, sources }) => { if (!signal.aborted) setRead({ key, rows, sources }); },
        () => { if (!signal.aborted) retry = window.setTimeout(load, RETRY_MS); });
    };
    const refresh = () => { if (document.visibilityState === 'visible') load(); };
    load();
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.clearTimeout(retry); window.removeEventListener('focus', refresh); };
  }, [projectId, key]);
  return read.key === key ? read : NO_ROWS;
}

/** The chip's words: the link text, less its own `#number` when it starts with it (the chip says that one itself). */
function ownWords(label: ReactNode, number: number): ReactNode {
  if (!Array.isArray(label) || typeof label[0] !== 'string') return label;
  const first = withoutOwnNumber(label[0], number);
  return first === label[0] ? label : [first, ...label.slice(1)];
}

/**
 * A reference of a saved version, as the page shows it (#1663: drawn by React, never by changing the server's HTML): a task as its glyph,
 * #number and word, a page with its icon, a decision alone on its line as its card. What the reader cannot open, or what is gone, is the
 * quiet text the server's mention says (`doc-ref--missing`); a task or decision not read (yet) is a plain link to it.
 */
export function PageReference({ reference, mention, row, source, owners }: {
  reference: MdReference; mention: DocMention | undefined; row: NativeWorkRow | undefined; source?: string; owners: AgentOwners;
}) {
  const t = useT('docs');
  const { type, id, label, text, solo } = reference;
  if (!mention?.path) return <span className="doc-ref doc-ref--missing" data-missing={t('docs.file.notAvailableInline')}>{label}</span>;
  const common = { href: mention.path, 'data-ref-type': type, 'data-ref-id': id };
  if (type === 'doc') return <a {...common} className="doc-ref doc-page"><span className="doc-page__icon"><RefMark mark={{ kind: 'page' }} owners={owners} /></span>{label}</a>;
  if (row?.kind === 'work') {
    return <a {...common} className="doc-ref doc-task"><span className="doc-task__mark"><RefMark mark={{ kind: 'glyph', row }} owners={owners} /></span>{ownWords(label, row.number)}
      <span className="doc-task__word"><RefMark mark={{ kind: 'word', row }} owners={owners} /></span></a>;
  }
  if (row?.kind === 'decision' && solo) {
    // The card names the decision itself; the author's link text steps out of the way, not out of the page.
    return <a {...common} className="doc-ref doc-decision" aria-label={text}><span className="doc-decision__body"><RefMark mark={{ kind: 'decision', row, source }} owners={owners} /></span>
      <span hidden>{label}</span></a>;
  }
  return <a {...common} className="doc-ref">{label}</a>;
}

const DECISION_WORD = { accepted: 'docs.decision.accepted', proposed: 'docs.decision.proposed', superseded: 'docs.decision.replaced' } as const;
const DECISION_GLYPH = { accepted: 'done', proposed: 'open', superseded: 'replaced' } as const;

export function RefMark({ mark, owners }: { mark: Mark; owners: AgentOwners }) {
  const t = useT('docs');
  if (mark.kind === 'page') return <Icon name="doc" size={16} />;
  const { row } = mark;
  if (row.kind === 'work') {
    return mark.kind === 'glyph'
      ? <><StatusGlyph status={row.status} size={14} /><span className="doc-task__n">#{row.number}</span></>
      : <>{' '}<span className="doc-task__state">{TASK_STATE_WORD[row.status]}</span></>;
  }
  if (row.kind !== 'decision') return null;
  const when = row.decidedAt ?? row.createdAt;
  const who = row.decidedBy ?? row.proposedBy;
  return (
    <>
      <StatusGlyph status={DECISION_GLYPH[row.status]} size={18} className="doc-decision__ic" />
      <span className="doc-decision__t"><b><Morph value={row.status}>{t(DECISION_WORD[row.status])}</Morph></b><span className="doc-decision__title"><span className="doc-decision__sep"> · </span>{row.title}</span></span>
      <span className="doc-decision__meta">{shortDate(when)} · <WhoName who={who} owners={owners} /></span>
      {row.reason ? <span className="doc-decision__reason">{row.reason}</span> : null}
      {mark.kind === 'decision' && mark.source ? <span className="doc-decision__meta doc-decision__from">{t('docs.decision.from', { source: mark.source })}</span> : null}
    </>
  );
}

/** How long a landing keeps its target after the last motion ended, and how long it waits for a first one. */
const SETTLE_MS = 1000;
const FIRST_MS = 3000;

/**
 * A jump that stopped short lands on its heading (#752). WebKit can end a smooth scroll of the page early while it is
 * still settling after it opens, and while the editor draws the lines a jump reaches it can move the page to another
 * place with no script asking, even after a landing (Contents in WebKit, 2026-11-17). So each end of a motion that is
 * off the target lands again, until the page has been still on it for a second or the reader
 * scrolls themselves (wheel, touch, a key or a pointer press). `top()` answers the scroll position the target needs;
 * `place()`, when given, lands instead of a plain scroll (the editor draws the target's lines first, then scrolls to
 * them). Returns how to stop watching.
 */
export function landOn(scroller: HTMLElement, top: () => number | null, place?: () => void): () => void {
  const inputs = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;
  let timer = window.setTimeout(stop, FIRST_MS);
  function stop() {
    window.clearTimeout(timer);
    scroller.removeEventListener('scrollend', land);
    for (const name of inputs) scroller.removeEventListener(name, stop);
  }
  function land() {
    const wanted = top();
    if (wanted === null) { stop(); return; }
    window.clearTimeout(timer);
    timer = window.setTimeout(stop, SETTLE_MS);
    const clamped = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, wanted));
    if (Math.abs(clamped - scroller.scrollTop) <= 1) return;
    if (place) place();
    else scroller.scrollTo({ top: clamped, behavior: 'auto' });
  }
  scroller.addEventListener('scrollend', land);
  for (const name of inputs) scroller.addEventListener(name, stop, { passive: true });
  return stop;
}
