import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import type { InboxItem, StreamEvent } from '@flux/contracts';
import { useStreamEvents } from '../api/stream';
import { anchorPath } from '../live/anchors';
import { getSession } from '../live/api';
import { useLive } from '../live/LiveProvider';
import { Avatar, Button, IconButton, Kreska, MEDIA, duration, settle, useMediaQuery } from '../ui';
import { useT, type T } from '../i18n';
import { announceInboxChange, getInboxItem, markInboxRead } from './api';
import { playSound, soundPreferences, soundsOn } from './sound';
import { markPushOfferReady } from './PushOffer';
import { NOTICE_EVENT, STALE_MS, eventAge } from './noticeEvents';
import { awaitField } from '../ui/keys';
import './notices.css';

/**
 * In-app notices (#1243; docs/design/final/README.md "Notices", docs/product/mobile-pwa.md "While Flux is open"). The server decides
 * which notifications interrupt a person (their level, quiet hours, mutes) and announces each on the live stream as a
 * `project.notice.v1` or `dm.notice.v1` event whose id is the notification's; this card reads that one item and shows it. It decides
 * only where the person is: nothing for the place on screen, and nothing that arrived while the tab was hidden.
 */

/** How long a notice stays (a call's stays until the call ends). */
export const NOTICE_MS = 6000;
const MESSAGE_REASONS = new Set(['dm', 'mention', 'question', 'reply', 'message']);
/** The messages that sound: direct messages, mentions and questions to you; a reply in a thread does not (#1243, #1419 item 18). */
const SOUNDED_MESSAGES = new Set(['dm', 'mention', 'question']);
const LIVE_URL = /^\/projects\/[0-9a-f-]+\/live\/([0-9a-f-]+)/i;

type Family = 'message' | 'call' | 'other';
const callSession = (item: InboxItem) => (item.url ? LIVE_URL.exec(item.url)?.[1] ?? null : null);
const familyOf = (item: InboxItem): Family => callSession(item) ? 'call' : MESSAGE_REASONS.has(item.reason ?? '') ? 'message' : 'other';
const placeOf = (item: InboxItem) => `${item.source.type}:${item.source.id}`;

interface Notice { serial: number; place: string; family: Family; items: InboxItem[] }

/** Whether the place an event is about is the one on screen: its space (any view of it) or its direct message. */
function looksAt(pathname: string, type: string, id: string) {
  return type === 'dm' ? pathname === `/dm/${id}` || pathname.startsWith(`/dm/${id}/`) : pathname === `/projects/${id}` || pathname.startsWith(`/projects/${id}/`);
}

/**
 * What the Inbox lists as an item of its own (needs-you: a question, a mention or an answer, a task given to you, a decision, a call to join,
 * an agent's run): a person on the Inbox sees it arrive there, so no notice repeats it over the list (personas-33). A plain direct message
 * or a reply in a thread is no Inbox item, so its notice still shows there.
 */
const INBOX_REASONS = new Set(['mention', 'question', 'assigned', 'review', 'invitation', 'approval']);
const onInbox = (pathname: string) => pathname === '/inbox' || pathname.startsWith('/inbox/');
const inInboxView = (pathname: string, item: InboxItem) => onInbox(pathname) && INBOX_REASONS.has(item.reason ?? '');

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A preview that opens by naming the reader ("@Ada Kowalska the east bed…") says the rest: the card is already theirs. */
function withoutReader(body: string, meName: string) {
  return meName ? body.replace(new RegExp(`^@${escape(meName)}[,:]?\\s+`, 'i'), '') : body;
}

/**
 * The title and preview of a notice: the one item's own, or the group's ("3 new messages in Tool library", "Maja: I moved…"). A call
 * invitation names the place it is in.
 */
export function noticeWords(t: T, notice: Pick<Notice, 'family' | 'items'>, placeName: (projectId: string) => string | null, meName = ''): { title: string; body: string } {
  const newest = notice.items.at(-1)!;
  const count = notice.items.length;
  const body = withoutReader(newest.body, meName);
  const space = newest.source.type === 'project' ? placeName(newest.source.id) : null;
  if (count === 1) {
    const title = notice.family === 'call' && newest.reason === 'invitation' && newest.from && space ? t('notifications.notice.invited', { name: newest.from.name, space }) : newest.title;
    return { title, body };
  }
  const senders = new Set(notice.items.map((item) => item.from?.name ?? ''));
  const kind = notice.family === 'message' ? 'messages' : 'updates';
  const where = newest.source.type === 'project' ? 'space' : senders.size === 1 && newest.from ? 'sender' : 'none';
  // In a space the newest preview always says whose it is, as drawn; a direct message's group already names its one sender.
  const named = body && newest.from && (newest.source.type === 'project' || senders.size > 1) ? `${firstName(newest.from.name)}: ${body}` : body;
  return { title: t('notifications.notice.group', { count, kind, where, space: space ?? '', name: newest.from?.name ?? '', hasSpace: space ? 'yes' : 'no' }), body: named };
}

/** A docked panel (from 1001 px; below it a panel lies over the work, `--float`): the notice keeps to the work beside it (audit P3 17). */
const DOCKED_PANEL = '.ui-panel--docked:not(.is-leaving):not(.ui-panel--float)';

/**
 * Where the card stands on a computer: 8 px above whatever reaches its corner (a composer or a toast), and over the work, never
 * over a docked panel: its right edge 20 px left of the panel (`right`, null when no panel is docked).
 *
 * The card is never drawn anywhere else, whatever comes first: when it appears it is placed before it is first painted (in the layout
 * effect), and when the page changes under it (a panel that docks, floats or leaves, a composer, a resize) it is placed again in the next
 * frame, before that frame is painted (`flushSync`). A placement left to React's own schedule could be painted a frame late, and a card
 * that came in on a busy page stood over the panel until its entrance had ended (test_notices test_12, Chromium, full suite).
 */
function useLift(active: boolean, card: React.RefObject<HTMLElement | null>, phone: boolean): { lift: number; right: number | null } {
  const [place, setPlace] = useState<{ lift: number; right: number | null }>({ lift: 0, right: null });
  useLayoutEffect(() => {
    if (!active || phone) return undefined;
    const where = (): { lift: number; right: number | null } | null => {
      const box = card.current?.getBoundingClientRect();
      if (!box) return null;
      const width = document.documentElement.clientWidth;
      const docked = [...document.querySelectorAll<HTMLElement>(DOCKED_PANEL)].find((element) => element.getBoundingClientRect().width > 0);
      const panel = docked?.getBoundingClientRect();
      // Where the panel stands once it has come in: its entrance slides it, which the box would include.
      const transform = docked ? getComputedStyle(docked).transform : 'none';
      const shift = transform === 'none' ? 0 : Number(/^matrix\((?:[^,]+,){4}\s*([-\d.e]+)/.exec(transform)?.[1] ?? 0);
      const right = panel && panel.width ? Math.round(width - (panel.left - shift) + 20) : null;
      // Where the card is about to stand, so what it avoids is what is under it there.
      const cardRight = width - (right ?? 20);
      const cardLeft = cardRight - box.width;
      let lift = 0;
      for (const node of document.querySelectorAll<HTMLElement>('.composer__box, .ui-toast, [data-notice-avoid]')) {
        if (node.closest(DOCKED_PANEL)) continue;
        const rect = node.getBoundingClientRect();
        if (!rect.height || rect.right <= cardLeft || rect.left >= cardRight || rect.top < window.innerHeight / 2) continue;
        lift = Math.max(lift, Math.round(window.innerHeight - rect.top + 8));
      }
      return { lift, right };
    };
    const keep = (next: { lift: number; right: number | null }) => setPlace((now) => (now.lift === next.lift && now.right === next.right ? now : next));
    let frame = 0;
    // One measure in the next frame for all that changed before it: a page that changes every frame (a panel coming in, a live line)
    // must not put the measure off frame after frame, which left the card where it stood before the panel was there (WebKit).
    const measure = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const next = where();
        if (next) flushSync(() => keep(next));
      });
    };
    // The card has just appeared: placed now, before it is painted.
    const first = where();
    if (first) keep(first);
    const observer = new MutationObserver(measure);
    // A panel that docks, floats or leaves changes its class, not the page's children.
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', measure);
    return () => { cancelAnimationFrame(frame); frame = 0; observer.disconnect(); window.removeEventListener('resize', measure); };
  }, [active, phone, card]);
  return active && !phone ? place : { lift: 0, right: null };
}

/** Whether a dialog, a sheet or a menu (any open pop surface, ui/pop.ts) is open: a notice waits for it to close, never covering it. */
function useModalOpen(active: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active) return undefined;
    const check = () => setOpen(!!document.querySelector('[aria-modal="true"], [data-pop="open"]'));
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal', 'data-pop'] });
    check();
    return () => observer.disconnect();
  }, [active]);
  return active && open;
}

/**
 * `first` is what the stream announced before this code had arrived (`DeferredNotices` holds it and hands it over, #1428): the card judges
 * those events once, exactly as it judges the ones it hears itself.
 */
export function Notices({ identity, meName, placeName, first }: { identity: string; meName: string; placeName: (projectId: string) => string | null; first?: readonly StreamEvent[] }) {
  const t = useT('notifications');
  const location = useLocation();
  const navigate = useNavigate();
  const live = useLive();
  const phone = useMediaQuery(MEDIA.phone);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [held, setHeld] = useState({ hover: false, focus: false });
  const returnTo = useRef<HTMLElement | null>(null);
  const serial = useRef(0);
  const here = useRef(location.pathname);
  useEffect(() => { here.current = location.pathname; }, [location.pathname]);
  const card = useRef<HTMLDivElement>(null);
  const shown = useRef<Notice | null>(null);
  useEffect(() => { shown.current = leaving ? null : notice; }, [notice, leaving]);

  const leavingNow = useRef(false);
  useEffect(() => { leavingNow.current = leaving; }, [leaving]);
  const entered = useRef<number | null>(null);

  const add = useCallback((item: InboxItem) => {
    const family = familyOf(item);
    const place = placeOf(item);
    // A notice that arrives while the last one leaves enters again from where that one is.
    if (leavingNow.current) entered.current = null;
    // A new card may sound once (a burst that joins the card shown, or a message under a call's card, does not).
    const showing = shown.current;
    const fresh = !(showing?.family === 'call' && family !== 'call')
      && !(showing && family !== 'call' && showing.family === family && showing.place === place);
    // Someone wrote to, mentioned or asked the person: Home may now offer to turn notifications on (#1243).
    if (SOUNDED_MESSAGES.has(item.reason ?? '')) markPushOfferReady(identity);
    const sound = item.reason === 'invitation' ? 'call' : SOUNDED_MESSAGES.has(item.reason ?? '') ? 'message' : null;
    if (fresh && sound) {
      void soundPreferences(identity).then((switches) => { if (switches && soundsOn(switches)) playSound(sound); });
    }
    setLeaving(false);
    // The card shown is read from `shown` and written back at once, not left to the render's effect: a burst read together (the events
    // handed over when this code arrives, #1428) adds several items before React renders, and each must join the card the last one made.
    // A call stays until it ends or is closed; only another call takes its place (the rest is in the Inbox).
    if (showing?.family === 'call' && family !== 'call') return;
    const next = showing && family !== 'call' && showing.family === family && showing.place === place && !showing.items.some((known) => known.id === item.id)
      // Each item is fetched on its own, so a burst's answers can come back out of order: the group is kept in the order the items were
      // made, and its preview is the newest one, not the last answer to arrive.
      ? { ...showing, items: [...showing.items, item].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(-99) }
      : { serial: ++serial.current, place, family, items: [item] };
    shown.current = next;
    setNotice(next);
  }, [identity]);

  const dismiss = useCallback(() => setLeaving(true), []);

  // Events held while the tab was hidden are delivered when it shows again, before this listener hears that it shows (the stream's own
  // listener runs first): they were for push and the Inbox, not for a card now.
  const hidden = useRef(typeof document !== 'undefined' && document.visibilityState === 'hidden');
  useEffect(() => {
    const onVisibility = () => { hidden.current = document.visibilityState === 'hidden'; };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const hear = (event: StreamEvent) => {
    const age = eventAge(event.createdAt);
    if (NOTICE_EVENT.test(event.kind)) {
      if (hidden.current || age > STALE_MS) return;
      if (looksAt(here.current, event.objectType, event.objectId)) return;
      void getInboxItem(event.id).then((item) => {
        if (item.readAt || looksAt(here.current, item.source.type, item.source.id) || inInboxView(here.current, item)) return;
        add(item);
      }, () => undefined);
      return;
    }
    // A call notice leaves when its call ends.
    const current = shown.current;
    const session = current?.family === 'call' ? callSession(current.items.at(-1)!) : null;
    if (session && event.kind === 'project.live_changed.v1' && current!.items.at(-1)!.source.id === event.objectId) {
      void getSession(session).then((state) => { if (state.state === 'ended' || state.state === 'ending') dismiss(); }, () => dismiss());
    }
  };
  useStreamEvents(identity, hear);
  const handedOver = useRef(false);
  useEffect(() => {
    if (handedOver.current) return;
    handedOver.current = true;
    for (const event of first ?? []) hear(event);
    // Once, when the code has arrived: `hear` is a fresh closure on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Going to the place a notice is about answers it.
  useEffect(() => {
    const current = shown.current;
    const newest = current?.items.at(-1);
    if (newest && (looksAt(location.pathname, newest.source.type, newest.source.id) || current!.items.every((item) => inInboxView(location.pathname, item)))) dismiss();
  }, [location.pathname, dismiss]);

  const modal = useModalOpen(!!notice);
  const visible = !!notice && !modal;
  const { lift, right } = useLift(visible, card, phone);

  // Enters once per notice; a newer one that replaces or joins it changes the text in place (docs/design/motion.md).
  useLayoutEffect(() => {
    if (!visible || leaving) { if (!visible) entered.current = null; return; }
    if (entered.current !== null) return;
    entered.current = notice!.serial;
    void settle(card.current, { opacity: 1, transform: 'none' }, duration('--dur-in'), '--ease-out',
      { from: { opacity: 0, transform: `translateY(${phone ? -8 : 8}px)` } });
  }, [visible, leaving, notice, phone]);

  useEffect(() => {
    if (!leaving) return;
    let gone = false;
    void settle(card.current, { opacity: 0, transform: `translateY(${phone ? -8 : 8}px)` }, duration('--dur-out'), '--ease-in', { from: { opacity: 1, transform: 'none' }, fill: 'forwards' })
      .then(() => { if (!gone) { setNotice(null); setLeaving(false); setHeld({ hover: false, focus: false }); entered.current = null; } });
    return () => { gone = true; };
  }, [leaving, phone]);

  // About 6 s, paused while hovered or focused or while a dialog holds it; a call's stays.
  const timed = visible && !leaving && notice!.family !== 'call' && !held.hover && !held.focus;
  const count = notice?.items.length ?? 0;
  useEffect(() => {
    if (!timed) return undefined;
    const timer = window.setTimeout(dismiss, NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [timed, dismiss, notice?.serial, count]);

  const readAll = useCallback((items: InboxItem[]) => {
    for (const item of items.slice(0, -1)) void markInboxRead(item.id).then(announceInboxChange, () => undefined);
  }, []);
  const open = useCallback((focusComposer = false) => {
    if (!notice) return;
    const newest = notice.items.at(-1)!;
    readAll(notice.items);
    dismiss();
    // `/inbox/:id` reads the item and goes where it points, as a push's tap does; the state reaches the place (Reply focuses its composer).
    if (focusComposer) awaitField();
    navigate(`/inbox/${newest.id}`, focusComposer ? { state: { focusComposer: true } } : undefined);
  }, [notice, readAll, dismiss, navigate]);
  const join = useCallback(async () => {
    if (!notice) return;
    const newest = notice.items.at(-1)!;
    const id = callSession(newest);
    dismiss();
    void markInboxRead(newest.id).then(announceInboxChange, () => undefined);
    if (!id) return;
    try {
      const session = await getSession(id);
      if (session.state === 'ended' || session.state === 'ending') { navigate(`/inbox/${newest.id}`); return; }
      navigate(anchorPath(session));
      await live.join(session);
    } catch {
      navigate(`/inbox/${newest.id}`);
    }
  }, [notice, dismiss, navigate, live]);

  const newest = notice?.items.at(-1) ?? null;
  const words = notice ? noticeWords(t, notice, placeName, meName) : null;
  return createPortal(
    <div className="ui-notices" role="status" aria-live="polite" aria-atomic="true"
      style={lift || right !== null ? { ...(lift ? { '--notice-lift': `${lift}px` } : {}), ...(right !== null ? { '--notice-right': `${right}px` } : {}) } as CSSProperties : undefined}>
      {visible && newest && words ? (
        <div ref={card} className="ui-notice" data-family={notice!.family} data-count={notice!.items.length}
          onMouseEnter={() => setHeld((value) => ({ ...value, hover: true }))} onMouseLeave={() => setHeld((value) => ({ ...value, hover: false }))}
          onFocus={(event) => {
            setHeld((value) => ({ ...value, focus: true }));
            // Where focus came from, so Escape can give it back.
            const from = event.relatedTarget as HTMLElement | null;
            if (from && !event.currentTarget.contains(from)) returnTo.current = from;
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            const back = returnTo.current;
            dismiss();
            if (back?.isConnected) back.focus({ preventScroll: true }); else (document.activeElement as HTMLElement | null)?.blur();
          }}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld((value) => ({ ...value, focus: false })); }}>
          <span className="ui-notice__face" aria-hidden="true">
            {newest.from?.kind === 'agent' || (!newest.from && newest.reason === 'approval') ? <Kreska size={32} hue={newest.from?.colour} /> : <Avatar name={newest.from?.name ?? ''} size="lg" />}
          </span>
          <div className="ui-notice__text">
            <p className="ui-notice__title">{words.title}</p>
            {words.body ? <p className="ui-notice__body">{words.body}</p> : null}
          </div>
          {/* The actions come before Close in the reading and Tab order; the grid still draws Close at the top right. */}
          <div className="ui-notice__actions">
            {notice!.family === 'call' ? <Button variant="primary" onClick={() => void join()}>{t('notifications.notice.join')}</Button>
              // Anything said in a direct message (a message, or a question asked there) can be answered there: Reply follows the place.
              : notice!.family === 'message' && newest.source.type === 'dm' ? <><Button variant="outline" onClick={() => open(true)}>{t('notifications.notice.reply')}</Button><Button variant="secondary" onClick={() => open()}>{t('notifications.notice.open')}</Button></>
                : <Button variant="outline" onClick={() => open()}>{t('notifications.notice.open')}</Button>}
          </div>
          <IconButton icon="x" label={t('notifications.notice.close')} className="ui-notice__close" onClick={dismiss} />
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
