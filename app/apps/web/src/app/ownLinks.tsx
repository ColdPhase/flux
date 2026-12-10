import { useEffect, useState } from 'react';
import { useRouteLoaderData } from 'react-router';
import { ownLink, type OwnLink } from '@flux/contracts';
import { getDoc, listProjectDocs } from '../docs/api';
import { RefLink } from '../place/origin';
import { Icon, type IconName } from '../ui';
import { getWorkReferenceRows } from '../work/read-api';
import { useT } from '../i18n';
import type { ShellData } from './data';

// An address of this same Flux in a message (#1647): a Wiki page's, a task's or a decision's Copy link, a message's, a space's or a direct
// conversation's. It is the chip of what it opens, never a raw address with a web card: the page's title with its kind's icon, opening inside
// Flux. The title is read with the reader's own access, so what they may not open is a plain chip of its kind ("Wiki page") with nothing of
// it. The server never fetches its own pages (messageLinkUrls leaves them out). The stored body keeps the address as it was written.

export type OwnAddress = OwnLink & { path: string };

/** What an address names inside this Flux, read from the page's own origin; null for another site's address. */
export function ownAddress(raw: string): OwnAddress | null {
  return typeof window === 'undefined' ? null : ownLink(raw, window.location.origin);
}

/** `word` is a message of the `stream` catalogue, read where the chip is drawn. */
const KIND: Record<Exclude<OwnLink['kind'], 'page'>, { word: string; icon: IconName }> = {
  doc: { word: 'stream.own.doc', icon: 'doc' }, task: { word: 'stream.own.task', icon: 'tasks' }, decision: { word: 'stream.own.decision', icon: 'flag' },
  message: { word: 'stream.own.message', icon: 'chat' }, space: { word: 'stream.own.space', icon: 'grid' }, dm: { word: 'stream.own.dm', icon: 'chat' },
};
const ONE_LINE = 120;
const line = (text: string) => (text.length > ONE_LINE ? `${text.slice(0, ONE_LINE - 1).trimEnd()}…` : text);

/** One read per space for its pages, and one per task or decision, for every chip of a visit; what the reader may not read is null. */
const docs = new Map<string, Promise<Map<string, string> | null>>();
const objects = new Map<string, Promise<string | null>>();
/** The titles read belong to the account that read them: sign-out forgets them, so the next person in this tab reads with their own access. */
export function forgetOwnTitles() { docs.clear(); objects.clear(); }
function docTitle(projectId: string, docId: string): Promise<string | null> {
  let read = docs.get(projectId);
  if (!read) {
    read = listProjectDocs(projectId).then((items) => new Map(items.map((doc) => [doc.id, doc.title])), () => null);
    docs.set(projectId, read);
  }
  return read.then((titles) => {
    if (!titles) return null;
    const title = titles.get(docId);
    if (title !== undefined) return title;
    // A page made after the list was read (its Copy link pasted at once): read on its own, once.
    let one = objects.get(`${projectId}/doc:${docId}`);
    if (!one) {
      one = getDoc(docId).then((doc) => (doc.projectId === projectId ? doc.title : null), () => null);
      objects.set(`${projectId}/doc:${docId}`, one);
    }
    return one;
  });
}
function objectTitle(projectId: string, kind: 'work' | 'decision', id: string): Promise<string | null> {
  const key = `${projectId}/${kind}:${id}`;
  let read = objects.get(key);
  if (!read) {
    read = getWorkReferenceRows(projectId, `${kind}:${id}`).then((rows) => {
      const row = rows.items.find((item) => item.id === id);
      if (!row) return null;
      return row.kind === 'work' ? `#${row.number} ${row.title}` : row.title;
    }, () => null);
    objects.set(key, read);
  }
  return read;
}

/** The title an own address shows for this reader: `undefined` while it is read, null when they may not open it. */
function useTitle(link: OwnAddress): string | null | undefined {
  const t = useT('stream');
  const shell = useRouteLoaderData('app') as ShellData | undefined;
  const space = 'projectId' in link ? shell?.reachableSpaces.find((project) => project.id === link.projectId) ?? null : null;
  const known = link.kind === 'space' ? (space?.name ?? null)
    : link.kind === 'message' ? (space ? t('stream.own.messageIn', { space: space.name }) : null)
      : link.kind === 'dm' ? (shell?.directMessages.find((dm) => dm.id === link.dmId)?.title ?? null) : null;
  // A page, a task and a decision are read; a space, a message and a conversation are named from what the app already holds.
  const [kind, projectId, id] = link.kind === 'doc' ? ['doc', link.projectId, link.docId] as const
    : link.kind === 'task' ? ['work', link.projectId, link.taskId] as const
      : link.kind === 'decision' ? ['decision', link.projectId, link.decisionId] as const : [null, null, null] as const;
  const key = kind ? `${kind}/${projectId}/${id}` : null;
  const [read, setRead] = useState<{ key: string; title: string | null } | null>(null);
  useEffect(() => {
    if (!kind) return undefined;
    let live = true;
    void (kind === 'doc' ? docTitle(projectId, id) : objectTitle(projectId, kind, id)).then((title) => { if (live) setRead({ key: `${kind}/${projectId}/${id}`, title }); });
    return () => { live = false; };
  }, [kind, projectId, id]);
  return key ? (read?.key === key ? read.title : undefined) : known;
}

/**
 * The chip of one address of this Flux that names a page, a task, a decision, a message, a space or a conversation, on the text's baseline
 * like `#4` and `[[Page]]`; `linked={false}` inside a surface that is itself a link.
 */
export function OwnChip({ link, linked = true }: { link: OwnAddress & { kind: Exclude<OwnLink['kind'], 'page'> }; linked?: boolean }) {
  const t = useT('stream');
  const title = useTitle(link);
  const kind = KIND[link.kind];
  const word = t(kind.word);
  if (title === null && link.kind !== 'message' && link.kind !== 'dm') {
    return <span className="ref-chip ref-chip--own is-unavailable" data-ref={link.kind} data-ref-state="unavailable"><Icon name={kind.icon} size={12} />{word}</span>;
  }
  const text = line(title ?? word);
  const inner = <><Icon name={kind.icon} size={12} />{text === word ? null : <span className="ui-vh">{t('stream.own.named', { kind: word })}</span>}<span className="ref-chip__text">{text}</span></>;
  const state = title === undefined ? 'loading' : 'available';
  return linked
    ? <RefLink className="ref-chip ref-chip--own" data-ref={link.kind} data-ref-state={state} to={link.path} title={title ?? undefined}>{inner}</RefLink>
    : <span className="ref-chip ref-chip--own" data-ref={link.kind} data-ref-state={state}>{inner}</span>;
}

/** The same chip outside the app's pages (no router to open it in, no read): its kind alone. */
export function OwnKind({ link }: { link: OwnAddress & { kind: Exclude<OwnLink['kind'], 'page'> } }) {
  const t = useT('stream');
  const kind = KIND[link.kind];
  return <span className="ref-chip ref-chip--own" data-ref={link.kind}><Icon name={kind.icon} size={12} />{t(kind.word)}</span>;
}
