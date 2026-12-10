import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { agentNamed, ownerInLabel, type AgentColour, type ConversationMessage } from '@flux/contracts';
import { AgentIdentity, Icon } from '../ui';
import { t as say, useT } from '../i18n';
import type { PendingSend } from '../composer/draft';
import { OutboxStatus, PendingFiles } from '../composer/Outbox';
import { getMaterialVersion } from '../materials/api';
import { readerActive, watchReaderInput } from '../work/readerIntent';
import { RefLink } from '../place/origin';
import { useShellData } from './data';
import { startsConversations } from '../people/api';
import { MessageText } from './MessageText';
import { ReceiptFaces } from './ReceiptFaces';
import './message-time.css';
import { clock, when } from './timeFormat';
import type { Receipt } from './receipts';

// Pieces of a project message shared by the stream of roots and the thread beside it (UI116-1).

/** The message a task came from, while a link from the task's panel has just arrived at it (Spokój A08): its tag reads "Source of #1". */
export const SourceOfContext = createContext<{ messageId: string; label: string } | null>(null);

/** How long the "Source of #1" tag stays: it is text to be read, not a highlight, so it is not bound by the highlight's 600 ms (#863 rule 5). */
const SOURCE_TAG_MS = 2000;

/**
 * "Source of #1": a quiet tag on the message a task came from. It stays two seconds and then goes, without motion,
 * so nothing is left marked on the conversation (Spokój rule 6).
 */
export function SourceTag({ messageId }: { messageId: string }) {
  const source = useContext(SourceOfContext);
  const [shown, setShown] = useState(true);
  const mine = source?.messageId === messageId;
  useEffect(() => {
    if (!mine) return;
    const timer = window.setTimeout(() => setShown(false), SOURCE_TAG_MS);
    return () => window.clearTimeout(timer);
  }, [mine]);
  return mine && shown ? <span className="convo-source-tag" data-source-tag>{source.label}</span> : null;
}

export { when, clock, day } from './timeFormat';

/** Longest a feed waits for its first chips, references and state line before it shows (#155). */
export const OPENING_REVEAL_MS = 1000;

/** Most room a feed adds below its newest message so its first one starts whole (#725): about two lines. */
export const WHOLE_MESSAGE_ROOM = 48;

/**
 * Opens a feed on whole messages at its latest: when the latest screen would start mid-message, it begins at
 * the next message instead, with a little room below the last one (direction C "return anchor"), when that
 * room is at most WHOLE_MESSAGE_ROOM. Layout settles as lines, fonts and late message previews arrive, so this repeats until the reader acts. Only
 * genuine reader input ends it (readerIntent.ts, #155), or a scroll settle() did not write that follows such
 * input; layout growth, scroll anchoring and other writers never end it. Returns the cleanup.
 */
export function openOnWholeMessages(feed: HTMLElement, column: HTMLElement, selector: string): () => void {
  let written = -1;
  const settle = () => {
    column.style.paddingBottom = '';
    feed.scrollTop = feed.scrollHeight;
    written = feed.scrollTop;
    const top = feed.getBoundingClientRect().top;
    // Folded announcements are hidden: they take no part in where a message begins.
    const list = [...feed.querySelectorAll<HTMLElement>(selector)].filter((item) => item.getClientRects().length);
    const index = list.findIndex((item) => { const box = item.getBoundingClientRect(); return box.top < top - 1 && box.bottom > top + 1; });
    if (index < 0) return;
    const next = list[index + 1];
    if (!next) { list[index]!.scrollIntoView({ block: 'start' }); written = feed.scrollTop; return; }
    const delta = next.getBoundingClientRect().top - top;
    // The room is a line or two at most (#725): more would open a band between the newest message and its field,
    // a third of a small phone's feed. Then the newest message stays against the field and the top one is cut.
    if (delta <= 0 || delta > WHOLE_MESSAGE_ROOM) return;
    column.style.paddingBottom = `${parseFloat(getComputedStyle(column).paddingBottom) + delta}px`;
    feed.scrollTop = feed.scrollHeight;
    written = feed.scrollTop;
  };
  settle();
  const observer = new ResizeObserver(() => settle());
  observer.observe(feed);
  observer.observe(column.firstElementChild ?? column);
  const stop = () => observer.disconnect();
  const release = watchReaderInput(feed, stop);
  const moved = () => { if (Math.abs(feed.scrollTop - written) > 1 && readerActive(feed)) stop(); };
  const timer = window.setTimeout(stop, 2000);
  feed.addEventListener('scroll', moved, { passive: true });
  return () => { stop(); release(); window.clearTimeout(timer); feed.removeEventListener('scroll', moved); };
}

/**
 * What an explicit native effect contributed to a task thread: a saved blocker, the line of what came of a finished task or an
 * explicit public handoff. Ordinary replies show no marker.
 */
export function ContributionMark({ contribution }: { contribution: NonNullable<ConversationMessage['contribution']> }) {
  const t = useT('stream');
  return <span className="project-convo__source project-convo__contribution" data-contribution={contribution.kind}>{contribution.kind === 'blocker' ? t('stream.contribution.blocker') : contribution.kind === 'came_of_it' ? t('stream.contribution.cameOfIt') : t('stream.contribution.instruction')}</span>;
}

export function SourceCitation({ materialId, version, onDenied }: { materialId: string; version: number; onDenied: (cause: unknown) => void }) {
  const t = useT('stream');
  // Until the page's title is read, and when it cannot be, the words are the language's own: nothing English is kept in the state.
  const [read, setRead] = useState<{ title: string } | 'gone' | null>(null);
  const onDeniedRef = useRef(onDenied);
  useEffect(() => { onDeniedRef.current = onDenied; }, [onDenied]);
  useEffect(() => { const controller = new AbortController(); getMaterialVersion(materialId, version, controller.signal).then((item) => setRead({ title: item.title })).catch((cause: unknown) => { if (!controller.signal.aborted) { onDeniedRef.current(cause); setRead('gone'); } }); return () => controller.abort(); }, [materialId, version]);
  return <RefLink to={`/materials/${materialId}/versions/${version}`} className="wiki-card" data-ref="wiki">
    <span className="wiki-card__glyph" aria-hidden="true"><Icon name="doc" size={14} /></span>
    <span className="wiki-card__text"><strong>{read === 'gone' ? t('stream.source.unavailable') : read?.title ?? t('stream.wikiPage')}</strong><small>{t('stream.source.version', { version })}</small></span>
  </RefLink>;
}

/** The page a message cited was deleted (#941): the message keeps its text and says so, with nothing to open. */
export function DeletedSourceCitation() {
  const t = useT('stream');
  return <span className="wiki-card wiki-card--gone" data-ref="wiki" data-deleted="true">
    <span className="wiki-card__glyph" aria-hidden="true"><Icon name="doc" size={14} /></span>
    <span className="wiki-card__text"><strong>{t('stream.source.deleted')}</strong><small>{t('stream.wikiPage')}</small></span>
  </span>;
}

export { AuthorFace } from '../ui/AuthorFace';

/** An agent author's name line: its name, the "Agent" tag and "for <owner>" when the reader may know it. */
export function AgentAuthor({ message, owner }: { message: Extract<ConversationMessage, { authorId: null }>; owner?: string | null }) {
  const t = useT('stream');
  // A message's name line carries the "Agent" tag, as an answer shown to everyone does (#1232): the same name and the same look (round 15 ai P2-5).
  return <AgentIdentity name={message.author.name ?? t('stream.agentName')} owner={owner} icon={false} hue={message.author.colour} tag />;
}

/**
 * The person's own message from the moment they press Send until it is stored (#264): at the end of
 * the stream or thread, shaped like the stored message that replaces it. It is a plain list item (not
 * a component of its own), so the stored message with the same key reuses it and nothing is redrawn.
 */
export function pendingMessageRow({ item, place, continued = false, keyed = true, onRetry, onRemove }: {
  item: PendingSend; name: string; place: 'stream' | 'thread'; continued?: boolean;
  /** False when a component returns it: its key then sits on that component, as on the stored message's. */
  keyed?: boolean; onRetry: () => void; onRemove: () => void;
}) {
  // In a thread "Sending…" stands where the time will be, and in the stream where the reply row will be,
  // so the stored message takes exactly the queued one's space. Retry and Remove need their own row.
  const inMeta = place === 'thread' && (item.state === 'sending' || item.state === 'uploading');
  const status = <OutboxStatus inline={inMeta} item={item} onRetry={onRetry} onRemove={onRemove} />;
  return (
    <li key={keyed ? `pending-${item.id}` : undefined} id={`pending-${item.id}`} data-client-message-id={item.id} data-send-state={item.state}
      className={`project-convo__message is-mine is-pending is-pending-${place}${continued ? ' is-continued' : ''}${item.state === 'failed' ? ' is-failed-send' : ''}`}>

      {inMeta ? status : null}
      <PendingFiles body={item.body ? <div className="message-body"><MessageText body={item.body} /></div> : null} files={item.files} send={{ state: item.state, onRetry }} />
      {inMeta ? null : status}
    </li>
  );
}

/**
 * Shared author-run boundaries across stream, thread and private conversation. A message "via" a client or an assistant starts its own run: its
 * mark is drawn with the name, so it is never hidden under the person's own message before it (#1091).
 */
export function sameMessageAuthor(a: { authorId: string | null; createdAt: string; via?: string; author?: { id?: string } } | undefined, b: { authorId: string | null; createdAt: string; via?: string; author?: { id?: string } } | undefined) {
  return !!a && !!b && (a.authorId ?? a.author?.id) === (b.authorId ?? b.author?.id) && (a.via ?? null) === (b.via ?? null)
    && new Date(a.createdAt).toDateString() === new Date(b.createdAt).toDateString();
}

/**
 * The line under the last message of an author's group: the time, "· edited", and under the person's own messages the faces of who read it (#1231).
 * Under a message in the middle of a group (`last` false) there is no time: only the faces of whoever has read up to here, when someone has (#1551).
 */
export function MessageTime({ at, receipt, edited, last = true }: { at: string; receipt?: Receipt | undefined; edited?: string; last?: boolean }) {
  const t = useT('stream');
  const faces = receipt && receipt.count > 0 ? <ReceiptFaces receipt={receipt} /> : null;
  if (!last) return faces ? <div className="message-time message-time--seen">{faces}</div> : null;
  return (
    <div className="message-time">
      <span className="message-time__when"><time dateTime={at} title={when(at)}>{clock(at)}</time>
        {edited ? <span className="message-edited" title={t('stream.time.editedAt', { when: when(edited) })}> {t('stream.time.edited')}</span> : null}</span>
      {faces}
    </div>
  );
}

export function MessageDay({ label, as: Tag = 'li' }: { label: string; as?: 'li' | 'p' }) {
  return <Tag className="message-day project-convo__day"><span>{label}</span></Tag>;
}

/** "Ada · via Claude Code" (LC-2, #1091): a person's local client posted for them. They stay the author. An agent's answer is `ShownAnswer`'s (#1232). */
export function ViaTag({ via }: { via?: string | undefined }) {
  const t = useT('stream');
  return via ? <span className="project-convo__via">{t('stream.via', { via })}</span> : null;
}

/**
 * An agent's answer its asker posted with Show everyone (#842, F-036 AG-4, #1232): `via` is the agent's name and `viaColour` its colour (a local
 * client's post has none). It reads as that agent's message for every reader, the asker included; the asker stays its author of record.
 */
export function shownAnswer(message: { via?: string | undefined; viaColour?: AgentColour | undefined }): { agent: string; colour: AgentColour } | null {
  return message.via && message.viaColour ? { agent: message.via, colour: message.viaColour } : null;
}

/** "Hubert's Assistant" (the asker's first name and the agent's own name), and what a screen reader reads: "Hubert's Assistant, shown by Hubert". */
/**
 * The colour of a message's face (#1528): a shown answer's agent's, or an agent author's own, which every read carries; none for a person.
 */
export function messageHue(message: { via?: string | undefined; viaColour?: AgentColour | undefined } & ({ authorId: string } | { authorId: null; author: { colour?: AgentColour | undefined } })): AgentColour | undefined {
  return shownAnswer(message)?.colour ?? (message.authorId === null ? message.author.colour : undefined);
}

export function shownLabel(shown: { agent: string }, asker: string): { label: string; spoken: string } {
  // The asker as an agent's label names its owner (C-56, #1424): their first name, or the whole marked name of someone removed, "Marek Zieliński
  // (removed)'s Assistant" (train 37 rows 32-33).
  const first = ownerInLabel(asker);
  // The agent's own one label (`agentNamed`): the same name its own messages have, so one agent has one name (round 15 ai P2-5).
  // Read outside a component too (a list item's label), so it reads from the global `t`: the stream's words are loaded wherever a message is drawn.
  return { label: agentNamed(shown.agent, asker), spoken: say('stream.shown.spoken', { agent: agentNamed(shown.agent, asker), asker: first }) };
}

/** The name line of a shown answer: its label and the "Agent" tag, with "shown by" for a screen reader. */
export function ShownAnswerName({ shown, asker }: { shown: { agent: string; colour?: AgentColour }; asker: string }) {
  const t = useT('stream');
  const { label } = shownLabel(shown, asker);
  return <><strong><AgentIdentity name={label} icon={false} hue={shown.colour} /></strong><span className="ui-vh">{t('stream.shown.by', { asker: ownerInLabel(asker) })}</span></>;
}

/**
 * A person's name over their message: it opens the direct message with them (#592), for whoever can start one. A guest cannot (F-037), so for
 * them it is the name alone, never a link to a conversation that would refuse them at the end (#1424); `removed` (their message carries
 * `removedAuthorName`) is the name alone too.
 */
export function AuthorName({ workspaceId, authorId, name, removed = false }: { workspaceId: string; authorId: string; name: string; removed?: boolean }) {
  const t = useT('stream');
  const { workspace } = useShellData();
  // Nor for someone removed from the company, "Stefan Kowal (removed)" (#1424, 2026-11-17): no direct message can start with them.
  if (removed || !startsConversations(workspace)) return <>{name}</>;
  return <RefLink className="project-convo__person" to={`/dm/new?workspace=${workspaceId}&with=${authorId}`} title={t('stream.person.message', { name })}>{name}</RefLink>;
}
