import { useTyping } from '../typing/useTyping';
import { TypingNotice } from '../typing/TypingNotice';
import { useSpareHeight } from '../ui/spareHeight';
import { NewBelow, UNREAD_READ_BACK, UnreadDivider, arrivedBelow, openAtUnread, useNewBelow } from '../app/unreadReading';
import { LoadEarlier, useKeepPlace } from '../app/loadEarlier';
import { useReading } from '../app/useReading';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useLoaderData, useLocation, useNavigate, useRevalidator, useSearchParams, type LoaderFunctionArgs } from 'react-router';
import { NavigateWithNote } from '../app/NavigateWithNote';
import { NotAvailable } from '../app/NotAvailable';
import type { Dm, DmMessage, DmPerson, DmTaskCopyResult } from '@flux/contracts';
import { youLabel } from '../docs/youLabel';
import { ApiError } from '../api/client';
import { dmReaders, dmReceipts, getDm, observeDmMessages, olderDmMessages } from '../api/direct-messages';
import { ComposerBox } from '../composer/ComposerBox';
import { ComposerFiles, useFileDrop } from '../composer/Files';
import { outboxView, useComposerDraft, useComposerScope } from '../composer/draft';
import { ConnectionLine, SendAnnouncer } from '../composer/Outbox';
import { askError, askState, canHaveAi, connectsFirst } from '../assistant/format';
import { useShellActions } from '../app/shellContext';
import { PrivateAiLines, firstNames } from '../assistant/PrivateAiLines';
import { useConversationAssistant } from '../assistant/useConversationAssistant';
import { useFollowEnd } from '../assistant/useFollowEnd';
import { noteAssistantUse } from '../assistant/MeetAssistant';
import { useAskMenu } from '../assistant/useAskMenu';
import { ComposerMenu } from '../app/ComposerMenu';
import { useStreamEvents } from '../api/stream';
import { useShellData } from '../app/data';
import { Avatar, Icon, MEDIA, sendsOnEnter, useArrivals, useClearOfToast, useMediaQuery, useToast } from '../ui';
import { aiOffNames, dmTitle, othersIn } from './names';
import { useT } from '../i18n';
import { pageBackTo } from '../app/seekMessage';
import { OwnedPanelContent, useOwnedPanel } from '../app/ownedPanel';
import { DmBubble } from './DmBubble';
import { onMessageChanged } from '../conversations/messageChanges';
import { DmTaskCopy } from './DmTaskCopy';
import { DmThreadPanel } from './DmThreadPanel';
import { groupRows } from './rows';
import { ownRuns, useObservation, useReceipts } from '../app/receipts';
import './dm.css';
import { useOriginPanelBack } from '../place/origin';
import { useReturning } from '../place/memory';
import { useMessageReadingPosition } from '../work/readingPosition';
import { useLeftPlace, useReturnPlace } from './returnPlace';
import { awaitField, focusArrival, focusComposerOnArrival, focusField } from '../ui/keys';

/**
 * One direct message (#107): a private conversation with its audience always in view. Messages
 * reuse the #36 contract (sequence order, `clientMessageId` retries) and the conversation
 * composer. Replies inherit the DM's audience; there is no audience checkbox. Sending is instant
 * (#264): the shared composer queue keeps each message and its client id in this tab until it is
 * stored, so Retry and automatic resends never duplicate a message.
 */
export async function dmLoader({ params, request }: LoaderFunctionArgs): Promise<Dm | null> {
  try {
    return await getDm(params.dmId!, request.signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function DmConversation() {
  const t = useT('dm');
  const dm = useLoaderData() as Dm | null;
  const { me } = useShellData();
  // Back to a conversation that was left or closed to this person: the list of conversations, with a line saying so, not a dead end (#592).
  const returning = useReturning();
  if (!dm) return returning ? <NavigateWithNote to="/dm" note={t('dm.conversation.goneNote')} /> : <DmUnavailable />;
  return <DmContent key={`${me.user.id}:${dm.id}`} initial={dm} />;
}

function DmUnavailable() {
  const t = useT('dm');
  return <NotAvailable title={t('dm.conversation.unavailable')} back={{ to: '/dm', label: t('dm.common.back') }} />;
}

function merge(current: DmMessage[], incoming: DmMessage[]) {
  const byId = new Map(current.map((message) => [message.id, message]));
  for (const message of incoming) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}

function DmContent({ initial }: { initial: Dm }) {
  const t = useT('dm');
  useT('assistant'); // loads the words `askState` and `askError` read from the assistant's messages
  useT('stream'); // loads the words of the New divider, so its first appearance never suspends the feed it stands in
  // Touch devices add a line with Enter and send with the button (#189).
  const touch = useMediaQuery(MEDIA.touch);
  const { me, workspace } = useShellData();
  const revalidator = useRevalidator();
  const audienceId = useId();
  const [dm, setDm] = useState(initial);
  const [messages, setMessages] = useState(initial.messages);
  const [people, setPeople] = useState(() => new Map(initial.people.map((p) => [p.id, p])));
  const [olderCursor, setOlderCursor] = useState(initial.messagePage.nextBeforeSequence);
  // Where the person left off (#1246), as this conversation was opened: the "New" divider stands above this message and opening scrolls to it
  // (a conversation never opened: its first message, from the very top). Later reads move it (what is seen is read), so it is kept as it was.
  const [unreadFrom, setUnreadFrom] = useState(initial.unreadFrom ?? null);
  const [olderBusy, setOlderBusy] = useState(false);
  // A page that could not be read is asked for again by a press, not by itself (#1654).
  const [olderFailed, setOlderFailed] = useState(false);
  // The shared composer record, kept in this tab: the draft and the messages being sent (#264).
  const composer = useComposerDraft(me.user.id, 'dm', `dm:${initial.id}`);
  const captureScope = useComposerScope(composer.key);
  const draft = composer.draft.body;
  const [gone, setGone] = useState(false);
  // `/ai` in this conversation (#842): the answer is the asker's alone, and both people see one line that AI was used here.
  const [askFailure, setAskFailure] = useState('');
  // A guest has no AI (AG-2): `/ai` is only words for them.
  const asking = workspace?.role !== 'guest' && /^\/ai(\s|$)/.test(draft);
  const [leftNotice, setLeftNotice] = useState('');
  const feedRef = useRef<HTMLDivElement | null>(null);
  // The feed element as state too, so the reading-position owner starts once it is on screen.
  const [feedNode, setFeedNode] = useState<HTMLDivElement | null>(null);
  const attachFeed = useCallback((element: HTMLDivElement | null) => { feedRef.current = element; setFeedNode(element); }, []);
  // An Undo toast never covers the last message or its Delete / Keep row (#1424).
  useClearOfToast(feedRef, feedNode);
  useKeepPlace(feedNode, messages[0]?.id ?? null);
  // This tab tells the server it is reading here: a message on the screen is not pushed to the phone (#1643).
  useReading({ type: 'dm', id: initial.id });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const messagesRef = useRef(messages);
  // The author edited or deleted a root here (#1006): it is replaced at once; a reply is the thread panel's.
  useEffect(() => onMessageChanged((message) => {
    if (message.conversationId === initial.id && !(message as DmMessage).threadRootId) setMessages((current) => merge(current, [message as DmMessage]));
  }), [initial.id]);
  // A message confirmed here shows at once, in its queued place, until the DM's own read includes it; then the stored copy wins,
  // so a message its author edited or deleted since shows the new words (#1006), not the ones it was sent with.
  const shown = useMemo(() => merge(composer.sent.map((item) => item.message as DmMessage), messages), [messages, composer.sent]);
  const outbox = outboxView(shown, composer.pending, composer.sent, me.user.id);
  const refreshing = useRef(false);
  const refreshAgain = useRef(false);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  const navigate = useNavigate();
  const toast = useToast();
  const root = useRef<HTMLDivElement>(null);
  // #536: the open thread lives in the address (?thread=<root>), so reload and Back reflect the same state.
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const threadId = params.get('thread');
  const [refreshTick, setRefreshTick] = useState(0);
  const [receiptTick, setReceiptTick] = useState(0);
  const opener = useRef<string | null>(null);
  const [replyFocus, setReplyFocus] = useState(false);
  // A notice's or the Inbox's Reply (#1243, C-1) arrives asking to write: the composer takes focus, once per arrival, and keeps it from the
  // message the link names (`focusArrival`).
  useLayoutEffect(() => {
    if (!(location.state as { focusComposer?: boolean } | null)?.focusComposer) return undefined;
    return focusField('dm-composer');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);
  // Opening this conversation from anywhere (New message › "Message Piotr", a person's name, Home's "Say hello", the sidebar) on a computer
  // puts the cursor in its composer (`focusComposerOnArrival`, persona round 26 P2 #2): a sentence typed at once is the message, never
  // shortcuts. Not when a link names a message (it is marked and takes the focus), a thread is open, or the other person has left.
  useLayoutEffect(() => {
    if (touch || location.hash.startsWith('#message-') || threadId || (location.state as { focusComposer?: boolean } | null)?.focusComposer) return undefined;
    const left = initial.kind === 'pair' ? initial.counterpart : null;
    if (left && !initial.participants.some((person) => person.id === left.id)) return undefined;
    return focusComposerOnArrival('dm-composer');
    // Once, as the conversation opens (each conversation is its own screen).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // #537: the task copy being previewed. Nothing is written until it is confirmed there.
  const [copy, setCopy] = useState<{ message: DmMessage; excerpt: string | undefined } | null>(null);

  const title = dmTitle(dm, me.user.id);
  const others = othersIn(dm, me.user.id);
  // An author is named by their full name, the reader "Ada Kowalska (you)", never "You" alone (design §5 "Naming people"); someone who left the
  // company or was removed is "Stefan Kowal (removed)", as the server names them in `people` (#1424, 2026-11-17).
  const nameOf = (id: string) => id === me.user.id ? youLabel(me.user.name, true) : people.get(id)?.name ?? t('dm.conversation.former');

  const learn = useCallback((list: DmPerson[]) => setPeople((current) => {
    const next = new Map(current);
    for (const person of list) next.set(person.id, person);
    return next;
  }), []);

  const denied = useCallback((cause: unknown) => {
    if (cause instanceof ApiError && (cause.status === 404 || cause.status === 401)) { setGone(true); revalidator.revalidate(); return true; }
    return false;
  }, [revalidator]);

  const atBottom = () => { const el = feedRef.current; return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80; };
  const toBottom = () => requestAnimationFrame(() => { const el = feedRef.current; if (el) el.scrollTop = el.scrollHeight; });
  /**
   * A read that found the reader at the end keeps them there once what it brought is drawn, unless they scrolled up meanwhile: the
   * frame comes after the decision, and a reader who has just left the end is not pulled back to it (the "↓ N new" line counts for them).
   */
  const followEnd = () => {
    const top = feedRef.current?.scrollTop ?? 0;
    requestAnimationFrame(() => { const el = feedRef.current; if (el && el.scrollTop >= top - 1) el.scrollTop = el.scrollHeight; });
  };

  /** Fetches the newest window and any replies between it and what is on screen. */
  const refresh = useCallback(async () => {
    // A change that is told while a read is on its way asks for one more when it ends: that read may have been made before the change was stored.
    if (refreshing.current) { refreshAgain.current = true; return; }
    refreshing.current = true;
    try {
      do {
        refreshAgain.current = false;
        try {
          const latest = await getDm(initial.id);
          const follow = atBottom();
          const newestSeen = messagesRef.current.at(-1)?.sequence ?? 0;
          let incoming = latest.messages;
          let cursor = incoming[0]?.sequence;
          while (newestSeen > 0 && cursor && cursor > newestSeen + 1) {
            const page = await olderDmMessages(initial.id, cursor);
            if (!page.messages.length || page.messages[0]!.sequence >= cursor) break;
            incoming = merge(page.messages, incoming);
            learn(page.people);
            cursor = page.messages[0]?.sequence;
          }
          setDm(latest);
          learn(latest.people);
          setMessages((current) => merge(current, incoming));
          if (follow) followEnd();
        } catch (cause) { denied(cause); }
      } while (refreshAgain.current);
    } finally { refreshing.current = false; }
  }, [denied, initial.id, learn]);

  const { openConnectAi } = useShellActions();
  const assistant = useConversationAssistant({ meId: me.user.id, place: { kind: 'dm', dmId: initial.id, threadRootId: null }, onShown: () => { void refresh(); toBottom(); } });
  // A new answer, or the agent at work, comes into view at the end, also when the working line becomes the taller answer (#842).
  const privateItems = [...assistant.privateAnswers.map((item) => item.id), assistant.run?.id ?? ''].join(',');
  useFollowEnd(() => feedRef.current, privateItems.replaceAll(',', '') ? privateItems : '', assistant.run?.id ?? null);
  useStreamEvents(me.user.id, (event) => {
    // A notice (#1243) is for the notice card; the message it is about came as its own event.
    if (event.objectType !== 'dm' || event.objectId !== initial.id || event.kind === 'dm.notice.v1') return;
    // Someone saw a message: only the "Seen by" lines ask again, not the whole conversation.
    if (event.kind === 'dm.observed.v1') { setReceiptTick((tick) => tick + 1); return; }
    void refresh(); setRefreshTick((tick) => tick + 1);
  }, () => { void refresh(); setRefreshTick((tick) => tick + 1); });
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => { document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('focus', onVisible); };
  }, [refresh]);
  // A search result opens on that whole message when it is in the loaded window (#114); otherwise on the latest.
  const hash = location.hash;
  const arrived = hash.startsWith('#message-') ? hash.slice('#message-'.length) : null;
  const arrivedLoaded = !!arrived && messages.some((message) => message.id === arrived);
  // Coming back (#592): the message that was in view returns to where it was, read back to when it is older than the newest window.
  // A link that names a message wins; a reload or a first visit opens on the latest as always.
  const wanted = useLeftPlace('dm-stream', { skip: !!arrived });
  const seekPlace = useCallback(async (elementId: string) => {
    const target = /^message-(.+)$/.exec(elementId)?.[1];
    if (!target || !olderCursor) return false;
    const { pages, cursor, found } = await pageBackTo(target, olderCursor, (before, limit) => olderDmMessages(initial.id, before, undefined, limit));
    for (const page of pages) learn(page.people);
    setMessages((current) => pages.reduce((all, page) => merge(all, page.messages), current));
    setOlderCursor(cursor);
    return found;
  }, [initial.id, learn, olderCursor]);
  const returned = useReturnPlace({ wanted, loaded: true, have: (id) => messages.some((message) => `message-${message.id}` === id), hasOlder: olderCursor !== null, seek: seekPlace });
  useMessageReadingPosition(feedRef, returned.pending ? null : feedNode, !returned.pending, '', returned.restore, 'dm-stream');
  // A reader who comes back is on a screen they have seen, whatever their viewing receipts say (leaving a moment after a screen settles loses them):
  // a "New" divider that would stand inside that screen is not drawn, it would push down what they were reading (S23, nothing moves under you, #1335).
  // Above the screen or below it the divider moves nothing they look at, so it stays. The divider also gives the first new message its head again
  // (the author's name, after a run of one person's messages), so a first new message that is partly on that screen would grow under the reader:
  // the divider is judged from its own top to the end of that message, against the screen the reading place puts its message on: worked out from
  // where that message stands, whatever the feed's scroll is in this frame, and only once the reading position holds this feed. A commit that
  // suspends (the divider's words load as it first appears) is revealed with the feed's ref attached again but `feedNode` still the old one: the
  // reading position restores a commit later, and a judgement made then saw the feed's top, not the place, and dropped a divider far above it.
  // Taking it away shortens what stands above the screen, so the place's own message (the screen's first, the reading place's rule) keeps its top.
  const keepPlace = useRef<{ id: string; offset: number } | null>(null);
  const judged = useRef<typeof returned.restore>(null);
  useLayoutEffect(() => {
    const place = returned.restore;
    const feed = feedRef.current;
    if (!place || !unreadFrom || judged.current === place || !feed || feed !== feedNode) return;
    // Once per place: the divider is judged against the screen the reader comes back to.
    judged.current = place;
    const mark = feed.querySelector('[data-unread-start]');
    const rows = [...feed.querySelectorAll<HTMLElement>('[id^="message-"]')];
    const row = rows.find((item) => item.id === place.id);
    if (!mark || !row) return;
    const box = feed.getBoundingClientRect();
    const scrollTo = Math.min(Math.max(feed.scrollTop + row.getBoundingClientRect().top - box.top - place.offset, 0), feed.scrollHeight - feed.clientHeight);
    const shift = scrollTo - feed.scrollTop;
    const top = mark.getBoundingClientRect().top - shift;
    const first = rows.find((item) => item.id === `message-${unreadFrom}`) ?? mark;
    if (top < box.bottom && first.getBoundingClientRect().bottom - shift > box.top) {
      keepPlace.current = { id: place.id, offset: place.offset };
      setUnreadFrom(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returned.restore, feedNode]);
  useLayoutEffect(() => {
    const keep = keepPlace.current;
    keepPlace.current = null;
    const feed = feedRef.current;
    const row = keep ? document.getElementById(keep.id) : null;
    if (!feed || !keep || !row) return;
    feed.scrollTop += row.getBoundingClientRect().top - feed.getBoundingClientRect().top - keep.offset;
  }, [unreadFrom]);
  // Older than the loaded window: page back until the message is loaded, then show it. A link names a message; with none, the first new one does (#1246).
  const unreadWanted = !arrived && !wanted && !!unreadFrom;
  const seek = arrived ?? (unreadWanted ? unreadFrom : null);
  const [sought, setSought] = useState(false);
  useEffect(() => {
    if (!seek || messages.some((message) => message.id === seek) || !olderCursor) return;
    let cancelled = false;
    // The first new message is read back to a page or two at most (#862): beyond that all that is loaded is new, and the divider goes above the oldest of it.
    const forUnread = !arrived && seek === unreadFrom;
    void pageBackTo(seek, olderCursor, (before, limit) => olderDmMessages(initial.id, before, undefined, limit), forUnread ? UNREAD_READ_BACK : undefined).then(({ pages, cursor, found }) => {
      if (cancelled) return;
      for (const page of pages) learn(page.people);
      setMessages((current) => pages.reduce((all, page) => merge(all, page.messages), current));
      setOlderCursor(cursor);
      const oldest = pages.at(-1)?.messages[0];
      if (forUnread && !found && oldest) setUnreadFrom(oldest.id);
    }).catch((cause: unknown) => { denied(cause); }).finally(() => { if (!cancelled) setSought(true); });
    return () => { cancelled = true; };
    // Seek once per target; later pages come from "Show earlier messages".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seek]);
  // The divider is where the conversation opens once its message is loaded; until then (and when it never loads) it opens on the latest.
  const unreadLoaded = unreadWanted && messages.some((message) => message.id === unreadFrom);
  const waitingForUnread = unreadWanted && !unreadLoaded && olderCursor !== null && !sought;
  // Reading back to a linked message: the pages are its own, not the row's.
  const seeking = !!seek && !sought && olderCursor !== null && !messages.some((message) => message.id === seek);
  const columnRef = useRef<HTMLDivElement>(null);
  const unreadPlaced = useRef(false);
  const stopUnread = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const anchor = arrived ? document.getElementById(`message-${arrived}`) : null;
    if (anchor) { anchor.scrollIntoView({ block: 'start' }); focusArrival(anchor); return; }
    // A return positions itself, once its message is loaded; everything else opens on the latest, or on what is new.
    if (returned.pending || returned.restore || waitingForUnread) return;
    const el = feedRef.current;
    if (!el) return;
    if (unreadLoaded && !unreadPlaced.current) {
      unreadPlaced.current = true;
      stopUnread.current = openAtUnread(el, columnRef.current);
      if (stopUnread.current) return;
    }
    if (!stopUnread.current) el.scrollTop = el.scrollHeight;
  }, [arrived, arrivedLoaded, returned.pending, returned.restore, unreadLoaded, waitingForUnread]);
  useEffect(() => () => stopUnread.current?.(), []);

  function change(value: string) {
    setAskFailure('');
    typing.input(Boolean(value.trim()) && !/^\/ai(\s|$)/.test(value));
    composer.setBody(value);
  }

  /** `/ai …` asks the person's agent; the words are not a message (#842). */
  async function askAgent() {
    const prompt = draft.replace(/^\/ai\s*/, '').trim();
    const state = askState(assistant.status, false, workspace?.role === 'guest');
    // C-73 (#1591): while anyone here keeps AI off, no agent reads this conversation; the words stay in the field.
    if (dm.aiOff?.length) { setAskFailure(t('dm.ask.aiOff', { names: aiOffNames(dm.aiOff, me.user.id) })); return; }
    if (!prompt) { setAskFailure(t('dm.ask.sayWhatConversation')); return; }
    if (state.kind !== 'ready') { setAskFailure(state.note); if (state.action === 'connect') openConnectAi(); return; }
    const active = captureScope();
    setAskFailure('');
    noteAssistantUse(me.user.id);
    try {
      await assistant.ask(prompt);
      if (!active()) return;
      composer.setBody('');
      toBottom();
      void refresh();
    } catch (cause) { if (active()) setAskFailure(askError(cause)); }
  }

  async function send() {
    typing.stop();
    if (recipientGone) return;
    if (asking) { await askAgent(); return; }
    // The message shows at once at the end, marked "Sending…", and the field empties (#264).
    const outcome = composer.submit(shown.at(-1)?.sequence ?? 0);
    if (!outcome) return;
    const active = captureScope();
    toBottom();
    const result = await outcome;
    if (!active()) return;
    if (result.status === 'delivered') {
      setMessages((current) => merge(current, [result.message as DmMessage]));
      return;
    }
    if (result.status !== 'failed') return;
    const cause = result.cause;
    if (cause instanceof ApiError && (cause.code === 'DM_RECIPIENT_LEFT' || cause.code === 'DM_RECIPIENT_UNAVAILABLE')) {
      // The other person left meanwhile: nothing was stored. The text is back in the field; show why, refresh.
      setLeftNotice(cause.message); void refresh();
      return;
    }
    denied(cause);
  }

  function onKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (menu.onKeyDown(event)) return;
    if (sendsOnEnter(event, touch)) { event.preventDefault(); void send(); }
  }

  // Earlier messages join above the reader, who keeps their place (useKeepPlace); the row at the top asks for the next page by itself (#1654).
  async function loadOlder() {
    if (!olderCursor || olderBusy) return;
    setOlderBusy(true); setOlderFailed(false);
    try {
      const page = await olderDmMessages(initial.id, olderCursor);
      learn(page.people);
      setMessages((current) => merge(current, page.messages));
      setOlderCursor(page.messagePage.nextBeforeSequence);
    } catch (cause) { denied(cause); setOlderFailed(true); }
    finally { setOlderBusy(false); }
  }

  // Stored messages, then the ones being sent, grouped by day and author as one list.
  const lines = [...shown.map((message) => ({ message, item: null, authorId: message.notice ? `~${message.id}` : message.authorId, via: message.via ?? null, at: message.createdAt })),
    ...outbox.pending.map((item) => ({ message: null, item, authorId: me.user.id, at: item.at }))];
  const rows = groupRows(lines, (line) => !!line.message && line.message.id === unreadFrom);
  // A short conversation sits against its composer instead of at the top of a tall screen (ui/spareHeight.ts).
  const liftRef = useRef<HTMLDivElement>(null);
  useSpareHeight(feedRef, columnRef, liftRef, rows.length, feedNode);
  // What arrives while the person reads above the end is counted in "↓ N new" (#1246); nothing moves under them.
  const newBelow = useNewBelow(feedNode);
  const entryIds = [...shown.map((message) => `message-${message.id}`), ...outbox.pending.map((item) => `pending-${item.id}`)];
  useArrivals(feedRef, entryIds, (id) => document.getElementById(id), (arrivedIds, following) => {
    if (!following) newBelow.add(arrivedBelow(feedRef.current, arrivedIds, (id) => document.getElementById(id)));
  }, { animate: false });
  // #534: what this person observed, and who observed every message of their own whole runs.
  const feedBox = feedRef;
  // Nothing is seen while the feed is hidden for its read-back to the first new message.
  useObservation({ scope: dm.id, observe: (ids) => observeDmMessages(dm.id, ids), enabled: !gone && !returned.pending && !waitingForUnread, feed: feedBox,
    ids: shown.filter((m) => m.authorId !== me.user.id && !m.notice).map((m) => m.id), depend: shown.length });
  const runs = ownRuns(lines.map((line) => ({ id: line.message?.id ?? null, authorId: line.authorId, createdAt: line.at })), me.user.id);
  const seen = useReceipts({ scope: dm.id, fetchReceipts: (list, signal) => dmReceipts(dm.id, list, signal), fetchReaders: (list, run, after, signal) => dmReaders(dm.id, list, run, after, signal), runs, tick: receiptTick + refreshTick });

  function openThread(rootId: string, reply: boolean) {
    opener.current = rootId;
    // A thread is opened to reply: on a computer its field takes focus, so what is typed next is the reply, never a shortcut (C-1). On a
    // touch screen only Reply does, as a focused field would raise the keyboard over the thread being read.
    const write = reply || !touch;
    if (write) awaitField();
    setReplyFocus(write);
    const next = new URLSearchParams(params);
    next.set('thread', rootId);
    // Opening another thread replaces the open one, so closing is still one step back to the conversation.
    // The entry's state, with the origin the page was followed from, stays when a thread replaces a thread (#592).
    setParams(next, { replace: !!threadId, state: threadId ? { ...(location.state as object | null), dmThread: true } : { dmThread: true } });
  }
  function closeThread() {
    const target = opener.current ?? threadId;
    opener.current = null;
    if ((location.state as { dmThread?: boolean } | null)?.dmThread) navigate(-1);
    else { const next = new URLSearchParams(params); next.delete('thread'); setParams(next, { replace: true, state: location.state }); }
    setReplyFocus(false);
    // The message that opened it takes focus back, with the reading position where it was.
    requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById(`message-${target}`)?.focus({ preventScroll: true })));
  }
  const threadDenied = useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 404 && !denied(cause)) return;
    denied(cause);
  }, [denied]);
  const threadCount = useCallback((rootId: string, replies: number, lastReplyAt: string | null) => {
    setMessages((current) => current.some((m) => m.id === rootId && (m.replyCount !== replies || m.lastReplyAt !== lastReplyAt))
      ? current.map((m) => m.id === rootId ? { ...m, replyCount: replies, lastReplyAt } : m) : current);
  }, []);
  const copyTrigger = useRef<string | null>(null);
  function startCopy(message: DmMessage, excerpt: string | undefined) {
    copyTrigger.current = message.id;
    setCopy({ message, excerpt });
  }
  function stopCopy() {
    const target = copyTrigger.current;
    setCopy(null);
    requestAnimationFrame(() => (target ? document.getElementById(`message-${target}`) : null)?.focus({ preventScroll: true }));
  }
  function copied(result: DmTaskCopyResult) {
    stopCopy();
    toast({ message: t('dm.conversation.taskCreated', { project: result.project.name }), action: { label: t('dm.conversation.openTask'), onClick: () => navigate(`/projects/${result.project.id}/tasks?open=work:${result.task.id}`) } });
  }

  // A 1:1 whose other person left (or was removed) has nobody to send to: say so, disable sending.
  const counterpart = dm.kind === 'pair' ? dm.counterpart : null;
  const recipientGone = Boolean(counterpart && !dm.participants.some((p) => p.id === counterpart.id));
  // `/` lists the commands that apply here, in a space's words (#1419 item 11, #1424): `/file`, and `/ai` unless the person is a guest. A direct
  // message has no tasks or decisions to make from a draft, no suggestions (#1224) and no `@`, so the one composer behaves the same everywhere.
  // `/ai` is offered when it can do something (#1424): not to a guest, nor on a server that runs no AI; chosen without an assistant, it opens Connect AI.
  const menu = useAskMenu({ fieldId: 'dm-composer', draft, enabled: !recipientGone, suggestions: [], commands: workspace?.role === 'guest' || !canHaveAi(assistant.status) ? ['file'] : ['file', 'ai'],
    onDraft: (value) => change(value), onAsk: () => undefined,
    onCommand: (command) => { if (command === 'ai' && connectsFirst(askState(assistant.status))) openConnectAi(); } });
  const hintName = others.length === 1 ? others[0]!.name.split(/\s+/)[0] ?? title : title;
  const goneNotice = recipientGone
    // Someone no longer in the company cannot reopen it (personas-30): the notice says where they went, as a send would answer.
    ? leftNotice || t(dm.counterpartGone === 'company' ? 'dm.conversation.goneCompany' : 'dm.conversation.goneLeft', { name: counterpart!.name.split(/\s+/)[0] ?? counterpart!.name })
    : '';
  const typing = useTyping(me.user.id, !gone ? { kind: 'dm', id: dm.id } : null, !recipientGone);
  const threadOpen = !!threadId && !!messages.length && !gone;
  const originBack = useOriginPanelBack();
  const slot = useOwnedPanel(threadOpen ? { key: `dm-thread:${threadId}`, chip: t('dm.conversation.threadChip'), label: t('dm.conversation.repliesPanel'), ...(originBack ? { origin: originBack } : {}), onClose: closeThread } : null);
  // Files dropped anywhere on the conversation join its draft, as in a space (#348, #1438 point 10); a question to the agent takes none.
  const drop = useFileDrop(composer, !asking && !recipientGone);
  if (gone) return <DmUnavailable />;
  const canSend = composer.canSend && !recipientGone;
  return (
    <div className={`convo-split dm-split${drop.dropping ? ' is-dropping' : ''}`} {...drop.handlers}>
    <div className="convo-split__stream">
    <div ref={root} className="dm" data-dm-id={dm.id}>
      <div className="convo-stream">
      <div className={`dm__feed${returned.pending || waitingForUnread ? ' is-returning' : ''}`} ref={attachFeed}>
        <div className="dm__lift" aria-hidden="true" ref={liftRef} />
        <div className="dm__in" ref={columnRef}>
          {olderCursor ? null : (
            // The start of the conversation: who is in it. The top bar keeps the name and audience in view.
            <header className="dm__head">
              <span className="dm__faces" aria-hidden="true">
                {(others.length ? others : dm.counterpart ? [dm.counterpart] : [{ id: me.user.id, name: me.user.name }]).slice(0, 3).map((person) => <Avatar key={person.id} name={person.name} id={person.id} size="lg" />)}
              </span>
              <div className="dm__who">
                <h2>{title}</h2>
                {/* The header names who is in it ("Only you, Basia and Ola"); the start says what that means, without naming them again (round 15). */}
                <p><Icon name="lock" size={12} /> {t('dm.conversation.privacy')}</p>
              </div>
            </header>
          )}
          {olderCursor ? <div className="dm__older"><LoadEarlier label={t('dm.conversation.earlier')} busy={olderBusy} auto={!returned.pending && !waitingForUnread && !seeking && !olderFailed} onLoad={() => void loadOlder()} /></div> : null}
          {rows.length ? (
            <ol className="dm__list" aria-label={t('dm.conversation.list')}>
              {rows.flatMap(({ line, label, newDay, continued, groupLast }) => {
                if (!line.message) {
                  const item = line.item!;
                  return <DmBubble dmId={dm.id} key={`pending-${item.id}`} message={null} pending={item} mine name={me.user.name} continued={continued} groupLast={groupLast} day={newDay ? label : null}
                    writable={!recipientGone} arrived={false} observed={false} nav="stream"
                    onCreateTask={startCopy} onRetry={() => composer.retry(item.id)} onRemove={() => composer.remove(item.id)} />;
                }
                const message = line.message;
                const mine = message.authorId === me.user.id;
                // A message confirmed from its queued one keeps that list item: nothing moves (#264).
                const bubble = <DmBubble dmId={dm.id} key={outbox.keyOf(message.id)} message={message} mine={mine} name={mine ? me.user.name : nameOf(message.authorId)} continued={continued} groupLast={groupLast}
                  day={newDay && message.id !== unreadFrom ? label : null} writable={!recipientGone} arrived={arrived === message.id}
                  observed={!mine} receipt={seen.get(message.id)} nav="stream"
                  onReply={() => openThread(message.id, true)} onOpenThread={(root) => openThread(root.id, false)} onCreateTask={startCopy} />;
                // Where what is new begins (#1246): its day line first, then the divider, then the message.
                return message.id === unreadFrom ? [<UnreadDivider key="unread" day={newDay ? label : null} />, bubble] : bubble;
              })}
            </ol>
          ) : (
            <p className="dm__first">{t('dm.conversation.first', { hasName: others.length === 1 ? 'yes' : 'no', name: others.length === 1 ? others[0]!.name.split(/\s+/)[0] ?? '' : '' })}</p>
          )}
          {/* The person's own agent at work and what it answered them: theirs alone, at the end like a message about to be sent (#842). */}
          <PrivateAiLines own assistant={assistant} meId={me.user.id} meName={me.user.name} others={firstNames(others.map((person) => person.name))} composerId="dm-composer"
            lookups={{ projectId: '', messages: [], work: new Map(), author: nameOf, people: [...others, { name: me.user.name }].map((person) => ({ kind: 'human' as const, name: person.name })) }} />
        </div>
      </div>
      <NewBelow count={newBelow.count} onClick={newBelow.toEnd} />
      </div>
      <div className="composer dm__composer">
        <div className="composer__in">
          {goneNotice ? <p className="dm__notice" role="status"><Icon name="lock" size={13} />{goneNotice}</p> : null}
          <ConnectionLine />
          {asking || recipientGone ? null : <ComposerFiles state={composer} attach="none" />}
          <ComposerBox id="dm-composer" label={t('dm.conversation.composerLabel', { title })} fieldRef={textareaRef} value={draft} onChange={(value, position) => { menu.change(position); change(value); }}
            onSelect={menu.setCaret} onBlur={typing.stop} onKeyDown={onKey}
            disabled={recipientGone} boxDisabled={recipientGone} placeholder={recipientGone ? t('dm.conversation.nobody') : [t('dm.conversation.hintActions', { name: hintName }), t('dm.conversation.hintShort', { name: hintName }), t('dm.conversation.hintBare')]}
            fieldProps={{ 'aria-describedby': asking && !dm.aiOff?.length ? audienceId : undefined, 'aria-controls': menu.open ? 'dm-composer-menu' : undefined,
              'aria-activedescendant': menu.open ? `dm-composer-menu-${menu.options[menu.active]!.id}` : undefined }}
            menu={<ComposerMenu open={menu.open} id="dm-composer-menu" options={menu.options} active={menu.active} trigger="/" onPick={menu.pick} onHover={menu.setIndex} />}
            attach={asking || recipientGone ? null : composer}
            sendLabel={t(asking ? 'dm.conversation.askSend' : 'dm.conversation.send')} sendDisabled={!canSend} onSend={() => void send()} />
          {/* While AI is off here (C-73) nobody's agent answers, so there is no audience to name: the line under the field says why. */}
          {asking && !dm.aiOff?.length ? <p className="composer__audience" data-asking="true"><Icon name="lock" size={13} /><span id={audienceId}>{t('dm.ask.onlyYouSee', { names: firstNames(others.map((person) => person.name)).join(', ') || t('dm.ask.others'), count: others.length })}</span></p>
            : null}
          <TypingNotice {...typing} />
          <SendAnnouncer pending={composer.pending} />
          {askFailure ? <p className="dm__error" role="alert"><Icon name="alert" size={13} />{askFailure}</p> : null}
          {composer.error && composer.error !== goneNotice ? <p className="dm__error" role="alert"><Icon name="alert" size={13} />{composer.error}</p> : null}
          <p hidden className="composer__hint" ><span className="composer__keys">{t('dm.conversation.keys')}</span>{t('dm.conversation.unsent')}</p>
        </div>
      </div>
    </div>
    </div>
    {threadOpen && slot ? (
      <OwnedPanelContent slot={slot} className="thread" id="thread">
      <DmThreadPanel key={threadId} dmId={dm.id} rootId={threadId!} meId={me.user.id} meName={me.user.name} nameOf={nameOf}
        others={firstNames(others.map((person) => person.name))} writable={!recipientGone} refreshTick={refreshTick} receiptTick={receiptTick} focusComposer={replyFocus} canObserve
        onDenied={threadDenied} onCreateTask={startCopy} onCount={threadCount} />
      </OwnedPanelContent>) : null}
    {copy ? <DmTaskCopy dmId={dm.id} message={copy.message} excerpt={copy.excerpt} participants={dm.participants} onClose={() => stopCopy()}
      onCreated={copied} onUnavailable={(cause) => { setLeftNotice(cause instanceof ApiError && cause.code?.startsWith('DM_RECIPIENT') ? cause.message : leftNotice); void refresh(); denied(cause); }} /> : null}
    </div>
  );
}
