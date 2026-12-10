import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { formerMember, youLabel } from '../docs/format';
import { Rich, useT } from '../i18n';
import type { Conversation, LiveCallLine, ConversationMessage, ConversationRoot, ConversationRootWindow, NativeWorkRow, ObjectNotice, Page, Project, ReturnSummary, TaskCreationNotice } from '@flux/contracts';
import { agentWords } from '@flux/contracts';
import { AgentIdentity, Avatar, Button, EmptyState, Icon, Kreska, Opening, REVEAL_EVENT, useArrivals, useClearOfToast } from '../ui';
import { useSpareHeight } from '../ui/spareHeight';
import { MessageObjects, ShownObjects, shownObjects, TaskObjectRow, useCreateWorkFromMessage } from '../work/inline';
import { MessageActions, useTouchActions } from '../work/messageActions';
import { PinnedLine } from '../pins/PinnedLine';
import { useOwnMessage } from '../work/ownMessage';
import { onMessageChanged, projectMessageEdits } from '../conversations/messageChanges';
import { useMessageWorkRead } from '../work/useMessageWork';
import type { MessageWorkPreview } from '../work/message-associations';
import { useReferenceWork } from '../work/useReferenceWork';
import { useProjectWorkSummary } from '../work/WorkReadContext';
import { MessageWorkPages } from '../work/MessageWorkPages';
import { useShellActions, useShellPanel } from './shellContext';
import { listConversationRoots, listObjectNotices, listTaskNotices, observeProjectMessages, projectReaders, projectReceipts } from '../conversations/api';
import { QuestionCard, WhenNoQuestion } from '../agents/QuestionCard';
import { ownRuns, useObservation, useReceiptTick, useReceipts, type Receipt } from './receipts';
import { AgentAuthor, AuthorFace, AuthorName, ContributionMark, DeletedSourceCitation, OPENING_REVEAL_MS, ShownAnswerName, SourceCitation, SourceTag, MessageDay, messageHue, MessageTime, ViaTag, sameMessageAuthor, shownAnswer, shownLabel, clock, day, openOnWholeMessages, pendingMessageRow, when } from './messageParts';
import { agentAuthorOwner, useAgentOwners, type AgentOwners } from '../agents/owners';
import { MessageContent } from '../composer/Files';
import { LinkPreviews, MessageText } from './MessageText';
import { onSent, outboxView, useComposerDraft, type PendingSend } from '../composer/draft';
import { getReturnSummary, saveReturnPoint } from '../returns/api';
import { useProjectShell } from '../project/data';
import { CallLineItem } from '../live/callLines';
import { foldEntries, foldSummary, firstUnread, noticeSource, rootAuthor, sourcePhrase } from './conversationEvents';
import { NewBelow, UnreadDivider, arrivedBelow, openAtUnread, useNewBelow } from './unreadReading';
import { LoadEarlier } from './loadEarlier';
import { useReading } from './useReading';
import { lastSaid } from './timeFormat';
import { ObjectNoticeItem } from './ObjectNotices';
import { objectTarget } from './objectNotices';
import './conversation-final.css';
import { onFlush, remember } from '../place/memory';
import { focusArrival } from '../ui/keys';

// One project conversation (UI116-1, 2026-10-02): a chronological stream of roots. Each root is the
// opening message of a stored conversation; its replies open beside it in a one-level thread.

const PAGE = 100;
/** At most this many pages (10,000 roots) are read to reach one root or close a gap. */
const MAX_PAGES = 100;

function mergeRoots(current: ConversationRoot[], incoming: ConversationRoot[]) {
  const byId = new Map(current.map((root) => [root.conversationId, root]));
  for (const root of incoming) byId.set(root.conversationId, root);
  return [...byId.values()].sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt) || a.conversationId.localeCompare(b.conversationId));
}

function mergeNotices<T extends { id: string; createdAt: string }>(current: T[], incoming: T[]) {
  const byId = new Map(current.map((notice) => [notice.id, notice]));
  for (const notice of incoming) byId.set(notice.id, notice);
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * A refresh of the newest notices: they are read from the newest on without a gap, so they are the whole truth for their span. A
 * loaded notice inside that span that the refresh no longer has is gone from the server (a proposal its proposer withdrew, #1424 L)
 * and leaves for this reader too; the older ones stay as they were. `complete`: the refresh read every notice there is.
 */
export function refreshNotices<T extends { id: string; createdAt: string }>(current: T[], incoming: T[], complete: boolean) {
  const fresh = new Set(incoming.map((notice) => notice.id));
  const oldest = incoming.reduce<string | null>((at, notice) => (at === null || notice.createdAt < at ? notice.createdAt : at), null);
  const kept = current.filter((notice) => fresh.has(notice.id) || (!complete && oldest !== null && notice.createdAt < oldest)
    || (!complete && oldest === null));
  return mergeNotices(kept, incoming);
}

/**
 * One entry of the stream, in time order: a root, or one compact task-created announcement (UI116-3)
 * linking its task, or a decision. An announcement is never a root and
 * has no thread; the task's first genuine contribution is the root its discussion grows under.
 */
export type StreamEntry =
  | { kind: 'root'; key: string; at: string; root: ConversationRoot }
  | { kind: 'notice'; key: string; at: string; notice: TaskCreationNotice }
  | { kind: 'object'; key: string; at: string; object: ObjectNotice }
  /** A call of the space as one line (F-041 point 6): an event, not a message. */
  | { kind: 'call'; key: string; at: string; call: LiveCallLine };

const ORDER: Record<StreamEntry['kind'], number> = { notice: 0, object: 0, call: 0, root: 1 };

/**
 * Roots and announcements by time; at the same instant the announcement comes first. While earlier roots are still
 * unloaded, announcements older than the first loaded root wait with them, so the stream never shows one out of its place.
 */
export function streamEntries(roots: ConversationRoot[], notices: TaskCreationNotice[] = [], hasOlder = false, objects: ObjectNotice[] = [], calls: LiveCallLine[] = []): StreamEntry[] {
  const from = hasOlder ? roots[0]?.message.createdAt ?? null : null;
  const shownObjects = objects.filter((object) => from === null || object.createdAt >= from);
  // A task's discussion is not a root of the stream (#868): a task event is one line here, and the discussion is in the task.
  const entries: StreamEntry[] = [
    ...roots.map((root) => ({ kind: 'root' as const, key: root.conversationId, at: root.message.createdAt, root })),
    ...notices.filter((notice) => from === null || notice.createdAt >= from)
      .map((notice) => ({ kind: 'notice' as const, key: `notice-${notice.id}`, at: notice.createdAt, notice })),
    ...shownObjects.map((object) => ({ kind: 'object' as const, key: `object-${object.id}`, at: object.createdAt, object })),
    ...calls.filter((call) => from === null || call.startedAt >= from).map((call) => ({ kind: 'call' as const, key: `call-${call.id}`, at: call.startedAt, call })),
  ];
  return entries.sort((a, b) => a.at.localeCompare(b.at) || ORDER[a.kind] - ORDER[b.kind]);
}

/**
 * The project's task announcements: the newest page from the route, merged on each refresh, and older
 * pages as far back as the loaded roots reach (all of them once every root is loaded). Announcements
 * are never removed, so the loaded ones are always the newest; a refresh that skipped past them reads
 * forward until it meets them, so no announcement between is missed.
 */
export function useTaskNotices(projectId: string, page: Page<TaskCreationNotice>, roots: ConversationRoot[], hasOlderRoots: boolean, onDenied: (cause: unknown) => void) {
  const notices = useNoticeFeed(listTaskNotices, projectId, page, roots, hasOlderRoots, onDenied);
  return useMemo(() => shownTaskNotices(notices), [notices]);
}

/**
 * The announcements a reader is shown (personas-27 P2 4, founder bar "nothing shown that was undone"): a task whose creation was undone is
 * gone from the conversation for everyone, with every line about it (its creation, the Undo, any blocked line), so no fold lists or counts
 * it. The feed keeps them as history with the task's lifecycle; the newest page carries the Undo, which names the task.
 */
export function shownTaskNotices(notices: TaskCreationNotice[]) {
  const undone = new Set(notices.filter((notice) => notice.kind === 'task.creation_reverted' || notice.lifecycle?.state === 'creation_reverted').map((notice) => notice.workId));
  return undone.size ? notices.filter((notice) => !undone.has(notice.workId)) : notices;
}
/** The decisions the conversation announces (#694), kept and paged the same way as the task announcements. */
export function useObjectNotices(projectId: string, page: Page<ObjectNotice>, roots: ConversationRoot[], hasOlderRoots: boolean, onDenied: (cause: unknown) => void) {
  return useNoticeFeed(listObjectNotices, projectId, page, roots, hasOlderRoots, onDenied);
}

function useNoticeFeed<T extends { id: string; createdAt: string }>(read: (projectId: string, options: { offset: number; limit: number }) => Promise<Page<T>>, // i18n-skip: a type parameter list, not text
  projectId: string, page: Page<T>, roots: ConversationRoot[], hasOlderRoots: boolean, onDenied: (cause: unknown) => void) {
  const [notices, setNotices] = useState(() => mergeNotices<T>([], page.items));
  const [total, setTotal] = useState(page.total);
  const noticesRef = useRef(notices);
  const deniedRef = useRef(onDenied);
  const seen = useRef(page);
  useEffect(() => { noticesRef.current = notices; deniedRef.current = onDenied; });

  useEffect(() => {
    if (seen.current === page) return;
    seen.current = page;
    let cancelled = false;
    void (async () => {
      const known = new Set(noticesRef.current.map((notice) => notice.id));
      let incoming = page.items;
      let latestTotal = page.total;
      for (let index = 1; index < MAX_PAGES && known.size && incoming.length < latestTotal && !incoming.some((notice) => known.has(notice.id)); index += 1) {
        const next = await read(projectId, { offset: incoming.length, limit: PAGE });
        if (!next.items.length) break;
        incoming = [...incoming, ...next.items];
        latestTotal = next.total;
      }
      if (cancelled) return;
      setNotices((current) => refreshNotices(current, incoming, incoming.length >= latestTotal));
      setTotal(latestTotal);
    })().catch((cause: unknown) => deniedRef.current(cause));
    return () => { cancelled = true; };
  }, [read, projectId, page]);

  // How far back the stream shows: the first loaded root while earlier roots remain, otherwise everything.
  const reach = hasOlderRoots ? roots[0]?.message.createdAt ?? null : '';
  const more = notices.length < total;
  // A failed read of earlier announcements is tried again a little later, not left missing.
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!more || reach === null) return;
    const covered = () => !!noticesRef.current.length && reach !== '' && noticesRef.current[0]!.createdAt < reach;
    if (covered()) return;
    let cancelled = false;
    let timer = 0;
    void (async () => {
      let loaded = noticesRef.current;
      let latestTotal = total;
      for (let index = 0; index < MAX_PAGES && loaded.length < latestTotal; index += 1) {
        const next = await read(projectId, { offset: loaded.length, limit: PAGE });
        const merged = mergeNotices(loaded, next.items);
        latestTotal = next.total;
        if (merged.length === loaded.length) { latestTotal = loaded.length; break; }
        loaded = merged;
        if (reach !== '' && loaded[0]!.createdAt < reach) break;
      }
      if (cancelled) return;
      setNotices((current) => mergeNotices(current, loaded));
      setTotal(latestTotal);
    })().catch((cause: unknown) => {
      deniedRef.current(cause);
      if (!cancelled) timer = window.setTimeout(() => setRetry((value) => value + 1), 15000);
    });
    return () => { cancelled = true; window.clearTimeout(timer); };
    // `total` is read when more is needed, not followed: a refresh that only grows it never reads back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, reach, more, retry]);

  return notices;
}

export interface ConversationRoots {
  roots: ConversationRoot[];
  hasOlder: boolean;
  olderBusy: boolean;
  loadOlder(): Promise<void>;
  /** A root the signed-in person just started. */
  posted(conversation: Conversation): void;
  /** The open thread's latest size, so the stream's count matches what the thread shows. */
  threadSize(conversationId: string, replyCount: number, lastReplyAt: string | null): void;
}

/**
 * The loaded roots: the newest window from the route, older windows on request, and the window
 * around a root that a link names. A refreshed newest window is merged, reading back when more roots
 * arrived than one window holds, so already loaded history never gets a hole.
 */
export function useConversationRoots(projectId: string, window: ConversationRootWindow, seek: string | null, onDenied: (cause: unknown) => void): ConversationRoots {
  const [roots, setRoots] = useState(window.roots);
  const [olderCursor, setOlderCursor] = useState(window.rootPage.nextBefore);
  const [olderBusy, setOlderBusy] = useState(false);
  const rootsRef = useRef(roots);
  const cursorRef = useRef(olderCursor);
  const deniedRef = useRef(onDenied);
  const seen = useRef(window);
  const windowRootsRef = useRef(window.roots);
  useEffect(() => { rootsRef.current = roots; cursorRef.current = olderCursor; deniedRef.current = onDenied; windowRootsRef.current = window.roots; });

  useEffect(() => {
    if (seen.current === window) return;
    seen.current = window;
    let cancelled = false;
    void (async () => {
      const known = new Set(rootsRef.current.map((root) => root.conversationId));
      let incoming = window.roots;
      let cursor = window.rootPage.nextBefore;
      for (let page = 0; page < MAX_PAGES && known.size && cursor && !incoming.some((root) => known.has(root.conversationId)); page += 1) {
        const older = await listConversationRoots(projectId, { before: cursor, limit: PAGE });
        incoming = [...older.roots, ...incoming];
        cursor = older.rootPage.nextBefore;
      }
      if (!cancelled) setRoots((current) => mergeRoots(current, incoming));
    })().catch((cause: unknown) => deniedRef.current(cause));
    return () => { cancelled = true; };
  }, [projectId, window]);

  // A link to a root older than the loaded window (search, the Inbox, a notice): read back to it.
  useEffect(() => {
    // A root in the refreshed newest window (not merged yet) is newer, never older: nothing to read back.
    const loaded = (root: ConversationRoot) => root.conversationId === seek;
    if (!seek || rootsRef.current.some(loaded) || windowRootsRef.current.some(loaded) || !cursorRef.current) return;
    let cancelled = false;
    setOlderBusy(true);
    void (async () => {
      let cursor = cursorRef.current;
      const pages: ConversationRoot[] = [];
      for (let page = 0; page < MAX_PAGES && cursor; page += 1) {
        const older = await listConversationRoots(projectId, { before: cursor, limit: PAGE });
        pages.unshift(...older.roots);
        cursor = older.rootPage.nextBefore;
        if (older.roots.some((root) => root.conversationId === seek)) break;
      }
      if (cancelled) return;
      setRoots((current) => mergeRoots(current, pages));
      setOlderCursor(cursor);
    })().catch((cause: unknown) => deniedRef.current(cause)).finally(() => { if (!cancelled) setOlderBusy(false); });
    return () => { cancelled = true; setOlderBusy(false); };
  }, [projectId, seek]);

  // One older page is asked for at a time, however often the reader flicks to the top or presses the row (#1654).
  const loading = useRef(false);
  const loadOlder = useCallback(async () => {
    const cursor = cursorRef.current;
    if (!cursor || loading.current) return;
    loading.current = true;
    setOlderBusy(true);
    try {
      const page = await listConversationRoots(projectId, { before: cursor });
      setRoots((current) => mergeRoots(current, page.roots));
      setOlderCursor(page.rootPage.nextBefore);
      // The next ask must see the cursor this page brought, not the one it was made with.
      cursorRef.current = page.rootPage.nextBefore;
    } finally { loading.current = false; setOlderBusy(false); }
  }, [projectId]);

  const posted = useCallback((conversation: Conversation) => {
    const message = conversation.messages.find((item) => item.sequence === 1);
    if (!message) return;
    setRoots((current) => current.some((root) => root.conversationId === conversation.id) ? current
      : mergeRoots(current, [{ conversationId: conversation.id, message, replyCount: 0, lastReplyAt: null }]));
  }, []);

  // A reply the person sent counts at once, even when its thread closed before it was stored (#264).
  useEffect(() => onSent(({ message }) => {
    if (message.sequence <= 1) return;
    const newer = (root: ConversationRoot) => root.conversationId === message.conversationId && root.replyCount < message.sequence - 1;
    setRoots((current) => current.some(newer) ? current.map((root) => newer(root) ? { ...root, replyCount: message.sequence - 1, lastReplyAt: message.createdAt } : root) : current);
  }), []);

  // The author edited or deleted a root (#1006): it is replaced in place, keeping its thread size.
  useEffect(() => onMessageChanged((message) => setRoots((current) => current.some((root) => root.message.id === message.id)
    ? current.map((root) => root.message.id === message.id ? { ...root, message } : root) : current)), []);

  const threadSize = useCallback((conversationId: string, replyCount: number, lastReplyAt: string | null) => {
    setRoots((current) => current.some((root) => root.conversationId === conversationId && (root.replyCount !== replyCount || root.lastReplyAt !== lastReplyAt))
      ? current.map((root) => root.conversationId === conversationId ? { ...root, replyCount, lastReplyAt } : root) : current);
  }, []);

  const hasOlder = !!olderCursor;
  // One object for as long as nothing in it changed: the stream below is a `memo`, and a new object every render would make it draw again.
  return useMemo(() => ({ roots, hasOlder, olderBusy, loadOlder, posted, threadSize }), [roots, hasOlder, olderBusy, loadOlder, posted, threadSize]);
}

/** Where the stream was left (#592): the first entry in view and how far below the top it was, and the root it names, to read back to. */
export interface StreamPlace { id: string; offset: number; conv: string | null }
export function streamPlace(value: unknown): StreamPlace | null {
  if (!value || typeof value !== 'object') return null;
  const kept = value as { id?: unknown; offset?: unknown; conv?: unknown; atEnd?: unknown };
  // A reader at the end is following it: a return opens the stream as it always opens, at its latest.
  if (kept.atEnd === true || typeof kept.id !== 'string' || !kept.id || typeof kept.offset !== 'number' || !Number.isFinite(kept.offset)) return null;
  return { id: kept.id, offset: kept.offset, conv: typeof kept.conv === 'string' ? kept.conv : null };
}

export interface StreamProps {
  project: Project;
  meId: string;
  /** The signed-in person's name, on the roots they are sending. */
  meName: string;
  roots: ConversationRoots;
  /** The loaded task announcements (UI116-3), oldest first. */
  notices: TaskCreationNotice[];
  /** The space's calls, each one line (F-041), and the names of the people they mention. */
  calls?: LiveCallLine[];
  personName?: (userId: string) => string;
  /** The decisions the stream announces (#694). */
  objects?: ObjectNotice[];
  author: (message: ConversationMessage) => string;
  audience: string;
  /** The root whose thread is open beside the stream. */
  openId: string | null;
  /** What ends the stream: the person's own agent at work and its private answers, list items for the list below (#842); null when there is none. */
  end?: ReactNode;
  /** A root to bring into view: a link named it, rather than the person choosing it here. */
  reveal: { conversationId: string; key: string } | null;
  /** The message a link points at (`#message-…`), when it is a root. */
  arrived: string | null;
  /** Increments when the person starts a root: the stream shows its newest message. */
  endToken: number;
  /** A return to this entry: the stream comes back to where it was left, not to a link's root or to its latest. */
  restore?: StreamPlace | null;
  onOpen: (root: ConversationRoot, reply: boolean) => void;
  /** A decision's card's "N replies" (#1424): its one discussion opens as a thread beside the stream. */
  onOpenDiscussion?: (conversationId: string) => void;
  onDenied: (cause: unknown) => void;
}

/** The project's stream of roots, oldest first, with day dividers, each root's thread size and reply action. */
/**
 * A `memo`: the pane draws it again only when what it shows changes. A sheet that opens over it (a task, a thread) changes the address and
 * the pane's own state, and drawing a busy space's rows again in the press that opens the sheet is what made the sheet start late (#1689).
 */
export const ConversationStream = memo(function ConversationStream({ project, meId, meName, roots: stream, notices, objects = [], calls = [], personName: namedBy, author, audience, openId, reveal, arrived, endToken, restore = null, onOpen, onOpenDiscussion, onDenied, end = null }: StreamProps) {
  const t = useT('stream');
  const personName = namedBy ?? (() => t('stream.someone'));
  const owners = useAgentOwners(project);
  // Roots the person sent from the stream's composer (#264): queued ones at the end, and confirmed ones
  // shown at once in their place until the stream's own read includes them.
  const composer = useComposerDraft(meId, project.id, 'new');
  const roots = useMemo(() => mergeRoots(composer.sent.flatMap((item) => item.conversation?.projectId === project.id
    ? [{ conversationId: item.conversation.id, message: item.message, replyCount: 0, lastReplyAt: null }] : []), stream.roots), [composer.sent, project.id, stream.roots]);
  const outbox = outboxView(roots.map((root) => root.message), composer.pending, composer.sent, meId);
  const rootKey = (root: ConversationRoot) => { const key = outbox.keyOf(root.message.id); return key === root.message.id ? root.conversationId : key; };
  const domId = (root: ConversationRoot) => { const key = outbox.keyOf(root.message.id); return key === root.message.id ? `message-${root.message.id}` : key; };
  const entries = streamEntries(roots, notices, stream.hasOlder, objects, calls);
  const { summary: since, settled: sinceSettled } = useUnreadStart(project.id);
  const unread = since?.point.savedAt && since.items.length ? firstUnread(since, roots) : null;
  const display = foldEntries<Extract<StreamEntry, { kind: 'root' | 'object' | 'call' }>, Extract<StreamEntry, { kind: 'notice' }>>(entries); // i18n-skip: type arguments, not text
  const authorOf = useMemo(() => rootAuthor(roots, author), [roots, author]);
  const rootMessageIds = useMemo(() => new Set(roots.map((root) => root.message.id)), [roots]);
  // A task or decision shows once (#1424): its card in the stream, never also a chip under the message it came from.
  const shown = useMemo(() => shownObjects([
    ...notices.filter((notice) => notice.kind === 'task.created' || notice.kind === 'task.creation_reverted').map((notice) => ({ kind: 'work' as const, id: notice.workId, sources: notice.sources })),
    ...objects.filter((notice) => notice.kind === 'decision.proposed').map((notice) => ({ kind: 'decision' as const, id: notice.decisionId, sources: notice.sources })),
  ]), [notices, objects]);
  const feedRef = useRef<HTMLDivElement>(null);
  const [feedNode, setFeedNode] = useState<HTMLDivElement | null>(null);
  const attachFeed = useCallback((node: HTMLDivElement | null) => { feedRef.current = node; setFeedNode(node); }, []);
  // The new task's card and the last message stay clear of a toast (#1424, B-8).
  useClearOfToast(feedRef, feedNode);
  // Bounded native reads (#155), never the project's work collection: the chips of the roots around the
  // viewport (at most 100), and the current title and state of the tasks that visible announcements and
  // discussed-task chips name. This view keeps its own reading position (below); the reads never move it.
  const rootIds = useMemo(() => roots.map((root) => root.message.id), [roots]);
  const messageWork = useMessageWorkRead(meId, project.id, `stream:${project.id}`, rootIds, feedRef, feedNode, true);
  const referenceIds = useMemo(() => [...new Set(notices.map((notice) => `work:${notice.workId}`))].sort(), [notices]);
  const referenceWork = useReferenceWork(meId, project.id, referenceIds, feedNode, true);
  // A read refused because access ended reloads the route (onDenied); other failures keep the stream readable.
  const deniedRef = useRef(onDenied);
  useEffect(() => { deniedRef.current = onDenied; });
  useEffect(() => {
    if (messageWork.state.phase === 'unavailable') deniedRef.current(messageWork.state.error);
  }, [messageWork.state]);
  useEffect(() => {
    if (referenceWork.state.phase === 'unavailable') deniedRef.current(referenceWork.state.error);
  }, [referenceWork.state]);
  // Opening (#155): the stream is laid out but hidden until the first chips, references and the header's
  // state line have settled (at most OPENING_REVEAL_MS), so nothing shifts under the reader as they arrive.
  const workSummary = useProjectWorkSummary();
  const openingSettled = messageWork.state.phase !== 'loading' && referenceWork.state.phase !== 'loading' && workSummary.phase !== 'loading' && sinceSettled;
  const [openingTimedOut, setOpeningTimedOut] = useState(false);
  useEffect(() => { const timer = window.setTimeout(() => setOpeningTimedOut(true), OPENING_REVEAL_MS); return () => window.clearTimeout(timer); }, []);
  const [revealed, setRevealed] = useState(false);
  // #534: what this person observes in the stream, and who observed every root of their own whole runs. A task
  // announcement or fold between two roots separates runs; roots still being sent are not yet claimed.
  const receiptLines = [...display.map((entry) => entry.kind === 'root'
    ? { id: entry.root.message.id as string | null, authorId: entry.root.message.authorId === null ? entry.root.message.author.id : entry.root.message.authorId, createdAt: entry.root.message.createdAt }
    : { id: null, authorId: `~${entry.key}`, createdAt: entry.at }),
    ...outbox.pending.map((item) => ({ id: null, authorId: meId, createdAt: item.at }))];
  const receiptRuns = ownRuns(receiptLines, meId);
  const receiptTick = useReceiptTick(receiptRuns.length > 0, meId, project.id);
  const seen = useReceipts({ scope: project.id, fetchReceipts: (list, signal) => projectReceipts(project.id, list, signal), fetchReaders: (list, run, after, signal) => projectReaders(project.id, list, run, after, signal), runs: receiptRuns, tick: receiptTick });
  useObservation({ scope: project.id, observe: (ids) => observeProjectMessages(project.id, ids), enabled: revealed, feed: feedRef,
    ids: display.flatMap((entry) => entry.kind === 'root' && entry.root.message.authorId !== meId ? [entry.root.message.id] : []), depend: entries.length });
  if (!revealed && (openingSettled || openingTimedOut)) setRevealed(true);
  const columnRef = useRef<HTMLDivElement>(null);
  // A short stream sits against its composer instead of at the top of a tall screen (ui/spareHeight.ts).
  const liftRef = useRef<HTMLDivElement>(null);
  // The feed is always rendered, so its element is there when the first measurement runs: waiting for it in state (`feedNode`) only made the
  // measurement run, and force the layout, a second time in the commit that follows the first (#716).
  useSpareHeight(feedRef, columnRef, liftRef, display.length + outbox.pending.length, true);
  const pinRef = useRef<{ id: string; offset: number } | null>(null);
  /** The first entry in view and its offset from the top, as the reader last left it. */
  const anchorRef = useRef<{ id: string; offset: number } | null>(null);
  const openRef = useRef(openId);
  useEffect(() => { openRef.current = openId; }, [openId]);
  // The root a person opens keeps its place while the thread docks beside the stream and leaves again.
  const openRoot = (root: ConversationRoot, reply: boolean) => {
    const feed = feedRef.current;
    const element = document.getElementById(`message-${root.message.id}`);
    if (feed && element) pinRef.current = { id: element.id, offset: element.getBoundingClientRect().top - feed.getBoundingClientRect().top };
    onOpen(root, reply);
  };
  // The rows are given one function that calls the latest `openRoot`, so a row whose message did not change is not drawn again (#1689).
  const openRootNow = useRef(openRoot);
  useLayoutEffect(() => { openRootNow.current = openRoot; });
  const onOpenRoot = useCallback((root: ConversationRoot, reply: boolean) => openRootNow.current(root, reply), []);
  const stickRef = useRef(!reveal && !restore);
  // Whether the view stands at the stream's end, as last seen (a scroll, or the layout settling). The stream may stand there without the
  // person ever scrolling (it opened at "New" and everything new fits): an entry that joins the end then follows them, as for a reader who
  // scrolled down (round 14: the card of a task just created stayed under the composer and the toast).
  const atEndRef = useRef(false);
  // This tab tells the server it is reading this space, and when it shows the end (#1643, #1650): no push for what is on screen, and the space's
  // return point moves with a reader at the end, also on a phone that never leaves the place. A stream still opening has shown nothing yet.
  const nudgeReading = useReading({ type: 'project', id: project.id }, () => revealed && atEndRef.current);
  const nudge = useRef(nudgeReading);
  useEffect(() => { nudge.current = nudgeReading; });
  useEffect(() => { if (revealed) nudgeReading(); }, [revealed, nudgeReading]);
  // A place to come back to waits here until its message is on screen; nothing is written over it meanwhile.
  const pendingRestore = useRef<StreamPlace | null>(restore);
  const [failure, setFailure] = useState(false);
  const makeWork = useCreateWorkFromMessage(project);
  const { openDetails } = useShellActions();

  // Open on whole messages at the latest, unless a link names a root or the person is coming back to a place.
  const closeOpening = useRef<(() => void) | null>(null);
  useEffect(() => {
    const feed = feedRef.current;
    const column = columnRef.current;
    if (reveal || restore || !feed || !column) return;
    const stop = openOnWholeMessages(feed, column, '.project-convo__message, .convo-notice, .convo-object, .convo-fold');
    closeOpening.current = stop;
    return () => { stop(); closeOpening.current = null; };
    // Once, when the stream opens; later arrivals are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Where the person left off (#1246): when the stream is shown and has the "New" divider, it opens there instead of at the latest. Once: a
  // divider that arrives later (the summary was slow, the stream showed after its time limit) never moves a reader who is already reading.
  const unreadPlaced = useRef(false);
  const stopUnread = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!revealed || unreadPlaced.current) return;
    unreadPlaced.current = true;
    const feed = feedRef.current;
    const column = columnRef.current;
    if (reveal || restore || pendingRestore.current || !feed || !column) return;
    const stop = openAtUnread(feed, column);
    if (!stop) return;
    closeOpening.current?.();
    stopUnread.current = stop;
    stickRef.current = false;
    // The first entry in view at the old end is no place to come back to; the next scroll records the new one.
    anchorRef.current = null;
  }, [revealed, reveal, restore]);
  useEffect(() => () => stopUnread.current?.(), []);

  // Coming back (#592): the first entry that was in view returns to where it was, as soon as it is loaded: read back to it
  // when it is older than the newest window. If it is gone (or never loads), the stream opens at its latest as usual.
  // A place that never loads is given up after a few seconds, without waiting for something else to render.
  const [gaveUp, giveUp] = useState(false);
  useEffect(() => {
    if (!restore) return;
    const timer = window.setTimeout(() => giveUp(true), 5000);
    return () => window.clearTimeout(timer);
  }, [restore]);
  useLayoutEffect(() => {
    const place = pendingRestore.current;
    const feed = feedRef.current;
    if (!place || !feed) return;
    const element = document.getElementById(place.id);
    if (!element) {
      if (stream.hasOlder && !gaveUp) return;
      pendingRestore.current = null;
      stickRef.current = true;
      feed.scrollTop = feed.scrollHeight;
      return;
    }
    pendingRestore.current = null;
    stickRef.current = false;
    feed.scrollTop += element.getBoundingClientRect().top - feed.getBoundingClientRect().top - place.offset;
    anchorRef.current = { id: place.id, offset: place.offset };
  });

  // A linked root comes into view once it is loaded, and takes focus when the link named it exactly.
  const revealRoot = reveal ? roots.find((root) => root.conversationId === reveal.conversationId) ?? null : null;
  useEffect(() => {
    // A hidden stream (still opening) cannot give focus: the link is followed once it shows.
    if (!revealRoot || !revealed) return;
    const element = document.getElementById(`message-${revealRoot.message.id}`);
    if (!element) return;
    stickRef.current = false;
    // A link to the message itself (a search result) brings it to the middle of the stream, never to its top edge under the header.
    element.scrollIntoView({ block: arrived === revealRoot.message.id ? 'center' : 'start' });
    // This is now the reader's place: entries that join the stream later keep it, and when the link opened
    // this root's thread it keeps its place while panels dock, as if the person had opened it here.
    const feed = feedRef.current;
    if (feed) {
      const place = { id: element.id, offset: element.getBoundingClientRect().top - feed.getBoundingClientRect().top };
      anchorRef.current = place;
      // A root shown without its thread (a search result nobody replied to, #1424) is the place to keep: the root of a thread that was open
      // before is not, or the panel leaving would bring the stream back to it.
      pinRef.current = openRef.current === revealRoot.conversationId ? place : null;
    }
    if (arrived === revealRoot.message.id) focusArrival(element);
    // Once per link: later refreshes of the same root never move the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.key, !!revealRoot, revealed]);

  // The decision the panel shows is opened here from everywhere (Search, the Inbox, a notification, a link): its card comes into view once it
  // is loaded, unless some of it is on screen already (a person who opened it from the card stays where they were). A return to this entry
  // keeps the place it left, with the same decision open.
  const shownDecision = useShellPanel((shown) => shown.shownObject?.kind === 'decision' ? shown.shownObject.id : null);
  const shownCard = shownDecision ? objects.find((object) => object.kind === 'decision.proposed' && object.decisionId === shownDecision) ?? null : null;
  const broughtRef = useRef<string | null>(restore ? shownDecision : null);
  useEffect(() => {
    const feed = feedRef.current;
    if (!revealed || !shownDecision || !shownCard || !feed || broughtRef.current === shownDecision) return;
    const element = document.getElementById(`object-${shownCard.id}`);
    if (!element) return;
    broughtRef.current = shownDecision;
    const box = element.getBoundingClientRect();
    const view = feed.getBoundingClientRect();
    if (box.bottom > view.top && box.top < view.bottom) return;
    closeOpening.current?.();
    stopUnread.current?.();
    stickRef.current = false;
    element.scrollIntoView({ block: 'center' });
    anchorRef.current = { id: element.id, offset: element.getBoundingClientRect().top - feed.getBoundingClientRect().top };
  }, [revealed, shownDecision, shownCard]);

  // New entries follow the reader only while they are at the end. Anything else that joins the stream
  // (earlier roots from "Load earlier" or a link, or announcements that arrive on their own between roots
  // already shown) keeps the entry the reader was looking at where it was. A changed reply count or edit
  // (the same entries) never moves the stream: a reply sent in an open thread must leave the root the
  // person opened where it was.
  const lastEntry = entries.at(-1);
  const lastKey = outbox.pending.length ? `pending-${outbox.pending.at(-1)!.id}` : lastEntry?.kind === 'root' ? rootKey(lastEntry.root) : lastEntry?.key ?? null;
  const firstKey = entries[0]?.key ?? null;
  const shownCount = entries.length + outbox.pending.length;
  const edgeRef = useRef({ first: firstKey, last: lastKey, count: shownCount });
  useLayoutEffect(() => {
    const feed = feedRef.current;
    const edge = edgeRef.current;
    const changed = lastKey !== edge.last || firstKey !== edge.first || shownCount !== edge.count;
    edgeRef.current = { first: firstKey, last: lastKey, count: shownCount };
    if (!feed || !changed) return;
    if (stickRef.current || (atEndRef.current && lastKey !== edge.last)) { stickRef.current = true; feed.scrollTop = feed.scrollHeight; nudge.current(); return; }
    const anchor = anchorRef.current;
    const element = anchor ? document.getElementById(anchor.id) : null;
    const drift = anchor && element ? element.getBoundingClientRect().top - feed.getBoundingClientRect().top - anchor.offset : 0;
    if (Math.abs(drift) > 1) feed.scrollTop += drift;
  }, [roots, firstKey, lastKey, shownCount]);
  useLayoutEffect(() => {
    const feed = feedRef.current;
    if (!feed || !endToken) return;
    stickRef.current = true;
    feed.scrollTop = feed.scrollHeight;
  }, [endToken]);

  // Genuine arrivals (#155, UI116-5): a short rise for new entries the reader sees arrive. A reader who is
  // with earlier content is never moved; a quiet line says what is new below until they reach the end.
  const entryIds = [...entries.flatMap((entry) => entry.kind === 'root' ? [domId(entry.root)] : entry.kind === 'notice' ? [`notice-${entry.notice.id}`] : entry.kind === 'object' ? [`object-${entry.object.id}`] : []), ...outbox.pending.map((item) => `pending-${item.id}`)];
  // What left the stream again (a task whose creation was undone) is no longer counted (personas-28).
  const newBelow = useNewBelow(feedNode, undefined, entryIds);
  useArrivals(feedRef, entryIds, (id) => document.getElementById(id), (arrived) => {
    const feed = feedRef.current;
    if (!feed || stickRef.current) return;
    // A decision line is neither a message nor a task update: it comes in quietly, uncounted.
    newBelow.add(arrivedBelow(feed, arrived.filter((id) => !id.startsWith('object-')), (id) => document.getElementById(id)));
  });
  const toEnd = () => { stickRef.current = true; newBelow.toEnd(); };

  // The thread docks beside the stream and leaves again: the root whose replies the person opened stays
  // at the same place (otherwise the first root in view, or the end when they were reading the end).
  useEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    let width = feed.clientWidth;
    let feedHeight = feed.clientHeight;
    let frame = 0;
    // Only the person's own scrolling moves the opened root's place. A width change (the thread or Details
    // docking) makes the browser clamp the scroll position and this view adjust it; those scroll events
    // must not be taken for the reader moving, or the root would not come back to where it was.
    let personAt = -Infinity;
    let leavingUntil = -Infinity;
    const person = () => { personAt = performance.now(); };
    // A press on the scroll bar targets the feed itself; a press on a message or button does not scroll.
    const press = (event: PointerEvent) => { if (event.target === feed) person(); };
    const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
    const key = (event: KeyboardEvent) => {
      if (scrollKeys.has(event.key) && !(event.target as Element | null)?.closest?.('button, a, input, textarea, select, [contenteditable]')) person();
    };
    // Tab is the keyboard reader's way through the stream: the browser scrolls each control it reaches into view, and that is the reader
    // moving, as a wheel is. Without it the place a message link arrived at stayed pinned, and a panel leaving (Esc from a task opened
    // from a card further down) put the stream back at the linked message (persona round 26, P2 #5).
    let tabAt = -Infinity;
    const tab = (event: KeyboardEvent) => { if (event.key === 'Tab') tabAt = performance.now(); };
    const tabbedIn = () => { if (performance.now() - tabAt < 250) person(); };
    const column = columnRef.current;
    let height = column?.offsetHeight ?? 0;
    let settleUntil = 0;
    let settleFrame = 0;
    let heldReading: { id: string; offset: number } | null = null;
    const record = () => {
      frame = 0;
      const userMoved = performance.now() - personAt < 500;
      // A feed that got shorter since the observer last saw it (the composer grew) is not the reader moving away from the end: the observer
      // keeps the end first (round 15: a scroll measured between the two left the newest message under the staged files).
      if (!userMoved && (feed.clientWidth !== width || (!!column && column.offsetHeight !== height) || feed.clientHeight !== feedHeight || performance.now() <= settleUntil)) return;
      const { top, bottom } = feed.getBoundingClientRect();
      stickRef.current = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
      if (userMoved) {
        const pinned = pinRef.current ? document.getElementById(pinRef.current.id)?.getBoundingClientRect() : null;
        pinRef.current = pinned && pinned.bottom > top && pinned.top < bottom ? { id: pinRef.current!.id, offset: pinned.top - top } : null;
        heldReading = null;
      }
      anchorRef.current = null;
      let anchorElement: HTMLElement | null = null;
      for (const item of feed.querySelectorAll<HTMLElement>('.project-convo__message, .convo-notice, .convo-object, .convo-fold')) {
        const box = item.getBoundingClientRect();
        if (box.bottom > top + 1) { anchorRef.current = { id: item.id, offset: box.top - top }; anchorElement = item; break; }
      }
      // The place is kept under this history entry as it changes (#592), but not by what the layout does while the next
      // screen loads after a reference was followed: that is not where the reader was, until they scroll.
      if (!pendingRestore.current && (performance.now() > leavingUntil || personAt > leavingUntil - 3000)) remember('stream', stickRef.current || !anchorRef.current ? { atEnd: true } : { ...anchorRef.current, conv: conversationNear(anchorElement) });
    };
    /**
     * The conversation to read back to so the entry comes back on return: its own, or for a task card, a decision or a fold (which have none)
     * the message just above it, which loads it with its range. Without it a phone that kept a task card as its place came back to the top of
     * the newest messages, with the place never read back (round 15 look-2 P2-2).
     */
    const conversationNear = (element: HTMLElement | null): string | null => {
      if (!element) return null;
      if (element.dataset.conversationId) return element.dataset.conversationId;
      let above: HTMLElement | null = null;
      let below: HTMLElement | null = null;
      for (const message of feed.querySelectorAll<HTMLElement>('[data-conversation-id]')) {
        if (message.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) above = message;
        else { below = message; break; }
      }
      return (above ?? below)?.dataset.conversationId ?? null;
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(record); };
    // The stream's own content also changes height: after a width change (the thread docking or becoming
    // a sheet re-renders a frame later), and when roots above or below the reader change.
    const observer = new ResizeObserver(() => {
      const widened = feed.clientWidth !== width;
      const grown = !!column && column.offsetHeight !== height;
      // The feed itself gets shorter when the composer grows (two lines, a tray of staged files): a reader at the end stays at the end, so the
      // newest message never hides under the tray (round 15 look-2 P2-1); a reader above keeps their place, which the top edge already holds.
      const squeezed = feed.clientHeight !== feedHeight;
      feedHeight = feed.clientHeight;
      if (!widened && !grown) {
        if (squeezed && (stickRef.current || atEndRef.current)) { stickRef.current = true; feed.scrollTop = feed.scrollHeight; }
        return;
      }
      width = feed.clientWidth;
      height = column?.offsetHeight ?? 0;
      // A row growing above the reader (a reply count appearing, a task chip after a refresh) must not
      // move what they read (foundation 10.5): the first root in view keeps its place, or the end stays in
      // view when they were reading the end. While a thread is open, its root keeps its place instead.
      const reading = stickRef.current ? null : (heldReading ?? anchorRef.current);
      const keep = widened ? pinRef.current ?? reading : openRef.current ? pinRef.current ?? reading : reading;
      if (!widened && !keep && !stickRef.current) return;
      const element = keep ? document.getElementById(keep.id) : null;
      if (element && keep) feed.scrollTop += element.getBoundingClientRect().top - feed.getBoundingClientRect().top - keep.offset;
      else if (stickRef.current) feed.scrollTop = feed.scrollHeight;
      // The layout can still shift for a moment after a width change (a panel docking or leaving, or a
      // breakpoint header/sidebar swap, re-renders a frame later), so the reading place is held until it settles.
      if (widened && keep) {
        heldReading = keep;
        settleUntil = performance.now() + (pinRef.current ? 1000 : 120);
        if (!settleFrame) settleFrame = requestAnimationFrame(holdPin);
      }
    });
    const holdPin = () => {
      settleFrame = 0;
      const keep = pinRef.current ?? heldReading;
      if (!keep || performance.now() > settleUntil || performance.now() - personAt < 500) {
        heldReading = null;
        return;
      }
      const element = document.getElementById(keep.id);
      if (element) {
        const drift = element.getBoundingClientRect().top - feed.getBoundingClientRect().top - keep.offset;
        if (Math.abs(drift) > 1) feed.scrollTop += drift;
      }
      settleFrame = requestAnimationFrame(holdPin);
    };
    // A card a closing panel gave the focus to (a new task's, Esc after Create) is where the person is now: it comes into view, and the place
    // kept while the panel leaves is that card's, not the one read before, which would scroll it out of view again (personas-37).
    const reveal = (event: Event) => {
      const target = event.target as HTMLElement;
      const item = target.closest<HTMLElement>('.project-convo__message, .convo-notice, .convo-object, .convo-fold');
      if (!feed.contains(target)) return;
      target.scrollIntoView({ block: 'nearest' });
      person();
      stickRef.current = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
      const place = item?.id ? { id: item.id, offset: item.getBoundingClientRect().top - feed.getBoundingClientRect().top } : null;
      anchorRef.current = place;
      pinRef.current = place;
      heldReading = place;
    };
    record();
    const unflush = onFlush(() => { record(); leavingUntil = performance.now() + 3000; });
    feed.addEventListener('scroll', onScroll, { passive: true });
    // Measured after every scroll and after the observer above has kept the reader's place (observers run in the order they were made).
    const atEnd = () => {
      const was = atEndRef.current;
      atEndRef.current = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 2;
      // The reader reached the end: the server hears it once the scrolling is over.
      if (!was && atEndRef.current) nudge.current();
    };
    const ends = new ResizeObserver(atEnd);
    feed.addEventListener('scroll', atEnd, { passive: true });
    for (const name of ['wheel', 'touchmove'] as const) feed.addEventListener(name, person, { passive: true });
    feed.addEventListener('pointerdown', press, { passive: true });
    feed.addEventListener('keydown', key);
    window.addEventListener('keydown', tab, true);
    feed.addEventListener('focusin', tabbedIn);
    feed.addEventListener(REVEAL_EVENT, reveal);
    observer.observe(feed);
    if (column) observer.observe(column);
    ends.observe(feed);
    if (column) ends.observe(column);
    return () => {
      unflush();
      feed.removeEventListener('scroll', onScroll);
      feed.removeEventListener('scroll', atEnd);
      ends.disconnect();
      for (const name of ['wheel', 'touchmove'] as const) feed.removeEventListener(name, person);
      feed.removeEventListener('pointerdown', press);
      feed.removeEventListener('keydown', key);
      window.removeEventListener('keydown', tab, true);
      feed.removeEventListener('focusin', tabbedIn);
      feed.removeEventListener(REVEAL_EVENT, reveal);
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      if (settleFrame) cancelAnimationFrame(settleFrame);
    };
  }, []);

  // Earlier roots join above the reader, who keeps their place (the layout effect above).
  async function loadOlder() {
    setFailure(false);
    try { await stream.loadOlder(); }
    catch (cause) { onDenied(cause); setFailure(true); }
  }

  const dayOf = display.map((entry) => day(entry.at));
  // The divider goes before the first notice of an unread decision (#763 H11-3).
  const unreadObjectKey = unread && 'objectId' in unread
    ? display.find((entry) => entry.kind === 'object' && objectTarget(entry.object).id === unread.objectId)?.key ?? null : null;
  // Where the unread part begins: before the root or the task announcement the summary names first.
  const startsUnread = (entry: (typeof display)[number]) => !!unread && ('objectId' in unread
    ? entry.kind === 'object' && entry.key === unreadObjectKey
    : 'workId' in unread
    ? (entry.kind === 'notice' && entry.notice.workId === unread.workId) || (entry.kind === 'fold' && entry.notices.some((item) => item.notice.workId === unread.workId))
    : !unread.conversationId && entry.kind === 'root' && entry.root.message.id === unread.messageId);
  return (<ShownObjects value={shown}>
    <div className="convo-stream">
    {revealed ? null : <Opening name={project.name} />}
    <div className={`project-convo__feed is-stream${revealed ? '' : ' is-opening'}`} ref={attachFeed} aria-busy={revealed ? undefined : true}
      data-associations-observed-at={messageWork.page?.observedAt} data-associations-phase={messageWork.state.phase}
      data-references-observed-at={referenceWork.observation?.observedAt} data-references-phase={referenceWork.state.phase}>
      <div className="project-convo__lift" aria-hidden="true" ref={liftRef} />
      <div className="project-convo__in" ref={columnRef}>
        <section aria-label={t('stream.messages.list')} className="project-convo__messages">
          {stream.hasOlder ? <LoadEarlier label={t('stream.messages.loadEarlier')} busy={stream.olderBusy} auto={revealed && !failure} onLoad={() => void loadOlder()} /> : null}
          {failure ? <p className="project-convo__error" role="alert">{t('stream.messages.loadFailed')} <Button variant="link" size="sm" onClick={() => void loadOlder()}>{t('stream.messages.retry')}</Button></p> : null}
          {entries.length || outbox.pending.length ? (
            <ol className="project-convo__message-list">
              {[...display.flatMap((entry, index) => {
                const label = dayOf[index]!;
                const key = entry.kind === 'root' ? rootKey(entry.root) : entry.key;
                const dayLine = index === 0 || dayOf[index - 1] !== label ? <MessageDay key={`day-${key}`} label={label} /> : null;
                const starts = startsUnread(entry);
                const divider = starts ? <UnreadDivider key={`unread-${key}`} day={dayLine ? label : null} /> : dayLine;
                // The fold names people as the cards inside it do (personas-28): the full name, and "(you)" for the reader.
                // An agent by its one label, "Assistant · Ola's agent", as its card says it (v0.2.1 release gate: two people's agents are told apart).
                const foldName = (notice: TaskCreationNotice) => {
                  const name = notice.createdBy.name ?? (notice.createdBy.kind === 'agent' ? t('stream.agentName') : formerMember());
                  const owner = notice.createdBy.kind === 'agent' ? agentAuthorOwner(notice.createdBy, owners) : undefined;
                  if (owner) return agentWords(name, owner);
                  return youLabel(name, notice.createdBy.kind === 'human' && notice.createdBy.id === meId);
                };
                const noticeItem = (notice: TaskCreationNotice) => <NoticeItem key={`notice-${notice.id}`} notice={notice} meId={meId} owners={owners} row={referenceWork.rows.get(`work:${notice.workId}`) ?? null}
                  authorOf={authorOf} hasMessage={(id) => rootMessageIds.has(id)} onOpenTask={(id) => openDetails({ kind: 'work', id })} />;
                if (entry.kind === 'notice') return [divider, noticeItem(entry.notice)];
                if (entry.kind === 'call') return [divider, <CallLineItem key={entry.key} line={entry.call} projectId={project.id} nameOf={personName} meId={meId} clock={clock} title={when} />];
                if (entry.kind === 'object') return [divider, <ObjectNoticeItem key={entry.key} notice={entry.object} meId={meId} owners={owners} authorOf={authorOf} hasMessage={(id) => rootMessageIds.has(id)}
                  onOpen={(target) => openDetails(target)} onOpenThread={(conversationId) => { const root = roots.find((item) => item.conversationId === conversationId); if (root) openRoot(root, false); }}
                  onOpenDiscussion={onOpenDiscussion} openThread={openId} />];
                if (entry.kind === 'fold') {
                  const folded = entry.notices.map((item) => item.notice);
                  return [divider, <NoticeFold key={entry.key} fold={{ key: entry.key, notices: folded }} shown={revealed} summary={foldSummary(t, folded, authorOf, foldName)}>{folded.map(noticeItem)}</NoticeFold>];
                }
                const { root } = entry;
                const previous = display[index - 1], next = display[index + 1];
                // The message the "New" divider stands above starts a group, as after a day line: its author is named again, and the one before it ends its group.
                const continued = !starts && previous?.kind === 'root' && sameMessageAuthor(previous.root.message, root.message);
                const nextMessage = next?.kind === 'root' ? next.root.message : !next && outbox.pending[0] ? { authorId: meId, createdAt: outbox.pending[0].at } : undefined;
                const groupLast = (!!next && startsUnread(next)) || !sameMessageAuthor(root.message, nextMessage);
                // A root confirmed from its queued message keeps that list item: it does not move or arrive twice (#264).
                return [divider, <RootItem key={key} continued={continued} groupLast={groupLast} owners={owners} root={root} project={project} meId={meId} author={author}
                  preview={messageWork.previews?.get(root.message.id) ?? null}
                  open={root.conversationId === openId} arrived={revealed && arrived === root.message.id} makeWork={makeWork} onOpen={onOpenRoot}
                  observed={root.message.authorId !== meId} receipt={seen.get(root.message.id)}
                  onDenied={onDenied} />];
              }), ...outbox.pending.flatMap((item, index) => {
                const label = day(item.at);
                const previous = index ? day(outbox.pending[index - 1]!.at) : dayOf.at(-1);
                const divider = previous !== label ? <MessageDay key={`day-pending-${item.id}`} label={label} /> : null;
                const lastEntry = display.at(-1);
                const priorMessage = index ? { authorId: meId, createdAt: outbox.pending[index - 1]!.at } : lastEntry?.kind === 'root' ? lastEntry.root.message : undefined;
                const continued = sameMessageAuthor(priorMessage, { authorId: meId, createdAt: item.at });
                // The same component as a stored root, so the root that replaces it keeps this list item (#264).
                return [divider, <RootItem key={`pending-${item.id}`} continued={continued} pending={item} name={meName} onRetry={() => composer.retry(item.id)} onRemove={() => composer.remove(item.id)} />];
              })]}
            </ol>
          ) : null}
          {/* The person's own agent at work and what it answered them: theirs alone, at the end like a message about to be sent (#842). */}
          {end}
          {/* Only an empty conversation asks where to start: a task or a decision card is already a start (v0.2.1 audit), and so is the person's own
              agent at work or its private answer (founder check, Hubert 2026-11-17: the empty state stood under the answer card and touched it). */}
          {entries.length || stream.hasOlder || outbox.pending.length || end ? null
            : <EmptyState icon="chat" mascot="hello" title={t('stream.empty.title')}><p>{t('stream.empty.text', { withOthers: audience === 'You' && project.visibility !== 'workspace' ? 'yes' : 'no' })}</p></EmptyState>}
        </section>
      </div>
    </div>
    {/* Static and announced once per change; it takes no layout space and moves nobody. */}
    <NewBelow count={newBelow.count} onClick={toEnd} />
    </div>
    <MessageWorkPages read={messageWork} typed={!!composer.draft.body.trim() || composer.draft.files.length > 0} />
  </ShownObjects>);
});

/**
 * One announcement that a task was created (UI116-3, F-026 P5): the task's one card in the conversation (#1424), its row with the
 * current state and owner, and inside the card one quiet line of who made it, from what and when ("from Jonas’s message" brings that
 * message into view). It is information, not a message: it has no replies or actions of its own.
 */
function NoticeItem({ notice, meId, owners, row, authorOf, hasMessage, onOpenTask }: {
  notice: TaskCreationNotice; meId: string; owners: AgentOwners; row: NativeWorkRow | null;
  authorOf: (messageId: string) => string | null; hasMessage: (messageId: string) => boolean; onOpenTask: (workId: string) => void;
}) {
  // The task's current title from the visible reference read (#155); the announced title until it answers.
  const t = useT('stream');
  const current = row?.kind === 'work' && row.id === notice.workId ? row : null;
  const title = current?.title ?? notice.workTitle;
  const creator = notice.createdBy;
  const name = creator.name ?? (creator.kind === 'agent' ? t('stream.agentName') : formerMember());
  const mine = creator.kind === 'human' && creator.id === meId;
  // One short line when a task becomes blocked or unblocked (#550): "#14 blocked · waiting for Kai".
  if (notice.kind === 'task.blocked' || notice.kind === 'task.unblocked' || notice.kind === 'task.resumed') {
    const why = notice.kind === 'task.blocked' ? (notice.waitingFor ? t('stream.update.waitingFor', { name: notice.waitingFor.name }) : notice.reason?.trim() ?? '') : '';
    // What it waited for is resolved (#868): "#4 can continue: the decision was accepted".
    // A blocked task moved straight to Done says it is done (or dropped), not "unblocked" (personas-26).
    const ended = notice.kind === 'task.unblocked' && (notice.reason === 'done' || notice.reason === 'dropped') ? notice.reason : null;
    const words = notice.kind === 'task.resumed' ? t('stream.update.resumed', { number: notice.workNumber, hasReason: notice.reason ? 'yes' : 'no', reason: notice.reason ?? '' })
      : t('stream.update.state', { number: notice.workNumber, state: notice.kind === 'task.blocked' ? 'blocked' : ended ?? 'unblocked', hasWhy: why ? 'yes' : 'no', why: why.length > 80 ? `${why.slice(0, 79).trimEnd()}…` : why });
    return (
      <li className="convo-notice convo-notice--update" id={`notice-${notice.id}`} data-work-id={notice.workId}>
        <AuthorFace kind={creator.kind} id={creator.id} name={name} mine={mine} hue={creator.colour} />
        <div className="convo-notice__body">
          <p className="convo-notice__meta">
            {creator.kind === 'agent' ? <strong><AgentIdentity name={name} owner={agentAuthorOwner(creator, owners)} icon={false} hue={creator.colour} /></strong> : <strong>{youLabel(name, mine)}</strong>}
            <button type="button" className="convo-notice__src" data-native-ref={`work:${notice.workId}`} onClick={() => onOpenTask(notice.workId)} aria-label={t('stream.task.open', { number: notice.workNumber, title })}>{words}</button>
            <time dateTime={notice.createdAt} title={when(notice.createdAt)}>{clock(notice.createdAt)}</time>
          </p>
        </div>
      </li>
    );
  }
  const source = noticeSource(notice, authorOf);
  const phrase = sourcePhrase(source, { name, mine });
  const toMessage = () => {
    if (source.kind !== 'message') return;
    const message = document.getElementById(`message-${source.messageId}`);
    if (!message) return;
    message.scrollIntoView({ block: 'center' });
    message.focus({ preventScroll: true });
  };
  const reverted = notice.kind === 'task.creation_reverted' || notice.lifecycle?.state === 'creation_reverted';
  const task = <TaskObjectRow workId={notice.workId} number={notice.workNumber} title={title} row={current} reverted={reverted} onOpen={() => onOpenTask(notice.workId)} owners={owners} />;
  return (
    <li className={`convo-notice${reverted ? ' convo-notice--undone' : ''}`} id={`notice-${notice.id}`} data-work-id={notice.workId}>
      <AuthorFace kind={creator.kind} id={creator.id} name={name} mine={mine} hue={creator.colour} />
      <div className="convo-notice__body convo-notice__card">
        <p className="convo-notice__meta">
          {creator.kind === 'agent' ? <strong><AgentIdentity name={name} owner={agentAuthorOwner(creator, owners)} icon={false} hue={creator.colour} /></strong> : <strong>{youLabel(name, mine)}</strong>}
          <span className="convo-notice__what" data-source={source.kind}><Rich area="stream" k={phrase.key} values={phrase.values}
            components={[source.kind === 'message' && hasMessage(source.messageId) ? <button type="button" className="convo-notice__src" onClick={toMessage} /> : <span className="convo-notice__src" />]} /></span>
          {notice.kind === 'task.creation_reverted' || notice.lifecycle?.state === 'creation_reverted'
            ? <span className="convo-notice__kind">{t('stream.notice.undone')}</span> : null}
          <time dateTime={notice.createdAt} title={when(notice.createdAt)}>{clock(notice.createdAt)}</time>
        </p>
        {task}
      </div>
    </li>
  );
}

/**
 * Several announcements in a row as one line (S8): how many, who and what, opening to the announcements
 * themselves. Folded ones stay in the page, hidden, so a link to one can still find and open it.
 */
function NoticeFold({ fold, summary, shown, children }: { fold: { key: string; notices: TaskCreationNotice[] }; summary: string; shown: boolean; children: ReactNode }) {
  const t = useT('stream');
  const [open, setOpen] = useState(false);
  // The hidden announcements join the page in a transition once the stream is shown (#1429): a space that announces hundreds of tasks
  // opens as fast as one with a few, and the page still answers while they are drawn.
  const [drawn, setDrawn] = useState(false);
  useEffect(() => { if (shown) startTransition(() => setDrawn(true)); }, [shown]);
  const faces = [...new Map(fold.notices.map((notice) => [`${notice.createdBy.kind}:${notice.createdBy.id}`, notice.createdBy])).values()].slice(0, 2);
  const listId = `${fold.key}-list`;
  return (
    <li className="convo-fold" id={fold.key}>
      <button type="button" className="convo-fold__b" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((value) => !value)}>
        <span className="convo-fold__faces" aria-hidden="true">{faces.map((who) => who.kind === 'agent' ? <Kreska key={who.id} size={20} hue={who.colour} /> : <Avatar key={who.id} name={who.name} id={who.id} size="sm" />)}</span>
        <span className="convo-fold__t"><b>{t('stream.fold.title', { count: fold.notices.length })}</b><span className="convo-fold__s"> · {summary}</span></span>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={16} />
      </button>
      <ol id={listId} className="convo-fold__list" hidden={!open}>{open || drawn ? children : null}</ol>
    </li>
  );
}

/**
 * Where the unread part of the stream begins (S7, #763 A3): what changed in the project after the person last left its
 * conversation. The summary is read when they arrive; when they leave it for another view or place the project's return point
 * is saved at what they have seen, so the next arrival starts from there. Saving is forward-only on the server.
 */
function useUnreadStart(projectId: string) {
  const [read, setRead] = useState<{ projectId: string; summary: ReturnSummary | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let arrived = false;
    getReturnSummary({ type: 'project', id: projectId }, controller.signal).then((summary) => { arrived = true; setRead({ projectId, summary }); },
      () => { if (!controller.signal.aborted) setRead({ projectId, summary: null }); /* the line is optional */ });
    return () => {
      controller.abort();
      if (!arrived) return;
      // Leaving the conversation for another view or place: what the stream showed until now has been seen. A closed tab
      // saves nothing, so its changes are still "since you left" next time (never fewer than were missed).
      const place = { type: 'project' as const, id: projectId };
      void getReturnSummary(place).then((now) => saveReturnPoint(place, now.mark)).catch(() => undefined);
    };
  }, [projectId]);
  // Settled once read (or refused), so the opening reveal can wait for the unread divider and nothing shifts.
  return read?.projectId === projectId ? { summary: read.summary, settled: true } : { summary: null, settled: false };
}

type RootItemProps = {
  continued?: boolean; groupLast?: boolean;
  root: ConversationRoot; project: Project; owners: AgentOwners; meId: string; author: (message: ConversationMessage) => string;
  /** The tasks and decisions this message started, as the stream's one read of them shows them (`useMessageWorkRead`). */
  preview: MessageWorkPreview | null;
  open: boolean; arrived: boolean; makeWork: ReturnType<typeof useCreateWorkFromMessage>;
  /** Another person's root is watched for viewing receipts; `receipt` says who read every root of this author run. */
  observed?: boolean; receipt?: Receipt | undefined;
  onOpen: (root: ConversationRoot, reply: boolean) => void; onDenied: (cause: unknown) => void;
};
/** A root the person sent that is not stored yet (#264). */
type QueuedRootProps = { continued?: boolean; pending: PendingSend; name: string; onRetry: () => void; onRemove: () => void };

/**
 * One root of the stream, or the person's queued root that becomes it: one component and one list
 * item for both, so the stored root reuses the queued message's item (same key) and nothing moves.
 */
// A row is drawn again only when what it shows changes (#1689): a sheet or a panel opened over the stream re-renders the stream, and 500 rows
// drawn again took the frames the sheet moved in. Every function a row is given is one that stays the same.
const RootItem = memo(function RootItem(props: RootItemProps | QueuedRootProps) {
  const t = useT('stream');
  const projectShell = useProjectShell();
  const people = projectShell?.people ?? null;
  const stored = 'pending' in props ? null : props;
  const message = stored?.root.message;
  const name = stored && message ? stored.author(message) : '';
  const writable = !!stored;
  // Edit and Delete are the author's, on a message that is still there (#1006).
  const own = useOwnMessage(stored && message && message.authorId === stored.meId && !message.removedAt ? {
    body: message.body, hasFiles: !!message.files?.length, focusId: `message-${message.id}`,
    ...projectMessageEdits(message),
  } : null);
  const actions = stored && message ? {
    projectId: stored.project.id, message, writable, onCreateWork: () => void stored.makeWork.create(message),
    onReply: () => stored.onOpen(stored.root, true), onEdit: own.onEdit, onDelete: own.onDelete, removed: !!message.removedAt,
  } : null;
  // The same hooks run for the queued root and the stored one, so the stored root keeps the queued root's list item.
  const touch = useTouchActions(actions);
  if (!stored || !message || !actions) {
    const queued = props as QueuedRootProps;
    return pendingMessageRow({ place: 'stream', continued: queued.continued, keyed: false, item: queued.pending, name: queued.name, onRetry: queued.onRetry, onRemove: queued.onRemove });
  }
  const { root, project, owners, meId, preview, open, arrived, makeWork, onOpen, onDenied } = stored;
  // An agent's answer its asker posted reads as that agent's message, for the asker too (#1232): the left side, its face, its label.
  const shown = shownAnswer(message);
  const mine = message.authorId === meId && !shown;
  return (
    <li {...touch.props} id={`message-${message.id}`} data-message-id={message.id} {...(stored.observed ? { 'data-observe-id': message.id } : {})} {...(shown ? { 'data-shown-answer': '' } : {})} aria-label={shown ? shownLabel(shown, name).spoken : mine ? t('stream.message.yours') : t('stream.message.of', { name })} tabIndex={-1} data-conversation-id={root.conversationId}
      className={`project-convo__message${mine ? ' is-mine' : ''}${arrived ? ' is-arrived' : ''}${open ? ' is-open' : ''}${stored.continued ? ' is-continued' : ''} ${touch.props.className}`}>
      <SourceTag messageId={message.id} />
      {!mine && !stored.continued ? <AuthorFace kind={message.authorId === null || shown ? 'agent' : 'human'} id={message.authorId} name={name} mine={mine} hue={messageHue(message)} /> : null}
      {!mine && !stored.continued ? <div className="project-convo__message-meta">
        {shown ? <ShownAnswerName shown={shown} asker={name} /> : <>
          <strong>{message.authorId === null ? <AgentAuthor message={message} owner={agentAuthorOwner(message.author, owners)} /> : <AuthorName workspaceId={project.workspaceId} authorId={message.authorId} name={name} removed={!!message.removedAuthorName} />}</strong>
          <ViaTag via={message.via} />
        </>}
      </div> : null}
      {mine && message.via ? <div className="project-convo__message-meta"><ViaTag via={message.via} /></div> : null}
      <PinnedLine messageId={message.id} />
      <MessageContent framed body={own.slot ?? (message.body ? <WhenNoQuestion projectId={project.id} messageId={message.id}><div className={`message-body${message.removedAt ? ' message-body--removed' : ''}`}><MessageText body={message.body} people={people} /></div></WhenNoQuestion> : null)} files={message.files} references={message.references} context={{ author: name, at: message.createdAt, caption: message.body, place: project.name, onReply: writable ? () => onOpen(root, true) : undefined, onCreateTask: writable ? () => void makeWork.create(message) : undefined }}>
        <LinkPreviews body={message.body} projectId={project.id} messageId={message.id} />
        <MessageObjects message={message} projectId={project.id} preview={preview} />
        {message.source ? <SourceCitation materialId={message.source.materialId} version={message.source.version} onDenied={onDenied} /> : message.sourceDeleted ? <DeletedSourceCitation /> : null}
      </MessageContent>
      <QuestionCard projectId={project.id} messageId={message.id} meId={meId} writable={writable} />
      {message.contribution ? <ContributionMark contribution={message.contribution} /> : null}
      {/* The message's own time stays with its bubble, and the thread's line ("2 replies · last 9:40") comes after it, so the two times
          never read as one said twice (visual review 2026-11-17). */}
      <MessageTime at={message.createdAt} receipt={stored.receipt} edited={message.editedAt} last={stored.groupLast !== false} />
      <Replies root={root} open={open} onOpen={(reply) => onOpen(root, reply)} />
      <MessageActions {...actions} />
      {touch.dots}{touch.node}
    </li>
  );
});

/** Under a root: how many replies its thread has, and the reply action. Both open the thread beside the stream. */
function Replies({ root, open, onOpen }: { root: ConversationRoot; open: boolean; onOpen: (reply: boolean) => void }) {
  const t = useT('stream');
  const count = root.replyCount;
  if (!count) return null;
  const last = root.lastReplyAt ? lastSaid(root.lastReplyAt) : null;
  return (
    <div className="convo-replies">
      {count ? (
        <button type="button" className="convo-replies__open" aria-expanded={open} aria-controls={open ? 'thread' : undefined} onClick={() => onOpen(false)}>
          <Icon name="chat" size={13} />{t('stream.replies.count', { count })}{last ? <span className="convo-replies__when">{t('stream.replies.last', { when: last })}</span> : null}
        </button>
      ) : null}

    </div>
  );
}
