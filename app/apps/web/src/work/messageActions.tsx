import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { filePath, messagePreview, type ConversationMessage, type MessageFile, type PinPart } from '@flux/contracts';
import { Icon, useMediaQuery, usePop, useToast, type IconName } from '../ui';
import { plainWords } from './messageWords';
import { MessageSheet } from './MessageSheet';
import { swallowReleaseClick } from './releaseClick';
import { isTyping } from '../ui/keys';
import './message-actions.css';
import { useBackLayer } from '../ui/backLayer';
import { usePins } from '../pins/pins';
import { useT } from '../i18n';

// Actions on one message (F-026 S6, #867). On a computer they appear on hover and focus: Reply in thread, Create task and ⋯. On a phone
// they are two gestures, a long press (the message menu) and a swipe right (Reply in thread), plus the same menu for keyboards and
// screen readers (founder direction 2026-10-16 on #343). A message has no done or snooze state, so nothing swipes left.
// The ⋯ menu is one level, in the same order everywhere: Copy link, Copy text, Download (a video's: its frame has no button of its own,
// #1761), Pin (or Unpin, key P), then (on your own messages) Edit and Delete. Copy text is on every message that has words and was not deleted (founder direction 2026-11-08). Pin is on every message
// of a conversation the person may write in (C-74, #1615): a pin is the conversation's, so Unpin is everyone's too.
// The phone's list starts with the two actions the computer shows beside the message, and opens as one bottom sheet with the message
// at the top (MessageSheet, #1013): the list is this file's, so the computer's menu and the phone's sheet never differ.

/**
 * A private direct-message bubble (#536, #537): reply in its thread, create a task from an excerpt and copy its link or words. Nothing
 * else is offered, because nothing else exists for a private message.
 */
export interface DmActionOptions {
  kind: 'dm';
  dmId: string;
  messageId?: string;
  /** The root a reply belongs to: a reply's link opens its thread, at the reply. */
  threadRootId?: string | null;
  /** The message text, for Copy text. */
  body: string;
  /** False when the conversation takes no new messages (a 1:1 whose other person left). */
  writable: boolean;
  /** Creating a task needs a project the person can change; the preview says so when there is none. */
  onCreateWork: () => void;
  onReply?: () => void;
  /** Edit and Delete, only on a message the signed-in person wrote and that is not deleted (#1006). */
  onEdit?: () => void;
  onDelete?: () => void;
  /** The author deleted it: only Reply in thread (a root) and Copy link remain. */
  removed?: boolean;
  /** The message's files: a video's Download is in the menu. */
  files?: readonly MessageFile[];
}

/**
 * A line of a person's chat with their own agent (C-74): its owner's request, the agent's answer or one of its own lines. Only Copy text
 * and Pin exist for it.
 */
export interface AgentChatActionOptions {
  kind: 'agent';
  messageId: string;
  /** A run is the request and its answer: which of the two this is. Absent for one of the agent's own lines. */
  part?: PinPart;
  body: string;
  writable: true;
  /** The files of the message (its owner's, or the agent's answer): a video's Download is in the menu. */
  files?: readonly MessageFile[];
  onCreateWork?: undefined; onReply?: undefined; onEdit?: undefined; onDelete?: undefined; removed?: undefined;
}

export interface MessageActionOptions {
  kind?: 'project';
  projectId: string;
  message: ConversationMessage;
  writable: boolean;
  /** Makes a task from the message and opens it in Details. */
  onCreateWork: () => void;
  /** Opens the thread beside the stream for a reply, or focuses the reply field. */
  onReply?: () => void;
  /** Edit and Delete, only on a message the signed-in person wrote and that is not deleted (#1006). */
  onEdit?: () => void;
  onDelete?: () => void;
  /** The author deleted it: only Reply in thread and Copy link remain. */
  removed?: boolean;
}

/** `secondary` items sit below a line, apart from the rest (Edit and Delete, on a person's own messages). */
/** `stays`: choosing it leaves the person where they were (a copy), so focus goes back to ⋯, never to the page's body. */
/** `keys`: the key that does it while focus is in the message (Pin's P), shown at the row's end on a computer. */
export interface MenuItem { id: string; label: string; icon: IconName; run: () => void; disabled?: boolean; secondary?: boolean; stays?: boolean; keys?: string }

type AnyActionOptions = MessageActionOptions | DmActionOptions | AgentChatActionOptions;

/** The message a pin names: its id and, in an agent's chat, the run's part. */
const pinTarget = (options: AnyActionOptions): { id: string; part?: PinPart } | null => options.kind === 'agent' ? { id: options.messageId, ...(options.part ? { part: options.part } : {}) }
  : options.kind === 'dm' ? (options.messageId ? { id: options.messageId } : null) : { id: options.message.id };

/** The videos of the message: each plays in its frame, which has no Download of its own (#1761), so the menu holds it. */
const videosOf = (options: AnyActionOptions): MessageFile[] => ((options.kind === 'dm' || options.kind === 'agent' ? options.files : options.message.files) ?? []).filter((file) => !!file.video);

/** The words Copy text puts on the clipboard: the message's body as plain text. */
const wordsOf = (options: AnyActionOptions) => plainWords(options.kind === 'dm' || options.kind === 'agent' ? options.body : options.message.body);

/** A message's own address: a project's message opens in its thread, a private one in its conversation. */
const linkOf = (options: MessageActionOptions | DmActionOptions) => `${window.location.origin}${options.kind === 'dm'
  ? options.messageId && options.threadRootId ? `/dm/${options.dmId}?thread=${options.threadRootId}#thread-message-${options.messageId}`
    : `/dm/${options.dmId}${options.messageId ? `#message-${options.messageId}` : ''}`
  : `/projects/${options.projectId}/messages/${options.message.id}`}`;

/**
 * The menu's items, in the one order: Reply in thread and Create task (only where the message has no toolbar beside it, that is on a
 * phone), then Copy link, Copy text and Pin. The same list on every device and for every kind of message.
 */
function useMenuItems(options: AnyActionOptions | null, touch: boolean): MenuItem[] {
  const t = useT('work');
  const toast = useToast();
  const pins = usePins();
  if (!options) return [];
  const copyToClipboard = (what: 'link' | 'text', value: string) => {
    const done = () => toast({ message: what === 'link' ? t('work.msg.linkCopied') : t('work.msg.textCopied'), timeout: 2000 });
    const failed = () => toast({ message: t('work.msg.copyFailed', { what }), tone: 'danger' });
    if (!navigator.clipboard) { failed(); return; }
    navigator.clipboard.writeText(value).then(done, failed);
  };
  const words = wordsOf(options);
  const videos = videosOf(options);
  // The file itself, under its name, through the access-checked route: the same bytes the old row's button gave.
  const download: MenuItem[] = videos.map((file) => ({ id: `download-${file.id}`, label: videos.length > 1 ? t('work.msg.downloadFile', { name: file.name }) : t('work.msg.download'), icon: 'download' as const, stays: true,
    run: () => { const link = document.createElement('a'); link.href = filePath(file.id); link.download = file.name; document.body.append(link); link.click(); link.remove(); } }));
  // Pin is the conversation's (C-74): whoever may write in it, on a message that is still there. Before its list is read it says Pin; pinning a
  // pinned message changes nothing, so the moment cannot do harm.
  const target = pinTarget(options);
  const pinned = target ? pins.pinOf(target.id, target.part) : null;
  const pin: MenuItem[] = target && options.writable && pins.canPin && !options.removed && pins.place ? [{ id: 'pin', label: pinned ? t('work.msg.unpin') : t('work.msg.pin'), icon: 'pin', keys: 'P', stays: true,
    run: () => pins.toggle(target.id, target.part) }] : [];
  if (options.kind === 'agent') return [...(words ? [{ id: 'text', label: t('work.msg.copyText'), icon: 'copy' as const, run: () => copyToClipboard('text', words), stays: true }] : []), ...download, ...pin];
  const { writable, onCreateWork, onReply, onEdit, onDelete, removed } = options;
  return [
    ...(touch && writable && onReply ? [{ id: 'reply', label: t('work.msg.reply'), icon: 'reply' as const, run: onReply }] : []),
    ...(touch && writable && !removed ? [{ id: 'task', label: t('work.msg.createTask'), icon: 'tasks' as const, run: onCreateWork }] : []),
    { id: 'link', label: t('work.msg.copyLink'), icon: 'link' as const, run: () => copyToClipboard('link', linkOf(options)), stays: true },
    // Every message a person can read, not only their own; a deleted one has no words, and a message of files alone has none to copy.
    ...(words && !removed ? [{ id: 'text', label: t('work.msg.copyText'), icon: 'copy' as const, run: () => copyToClipboard('text', words), stays: true }] : []),
    ...download,
    ...pin,
    // Below a line, after Copy link, on the person's own messages only (#1006).
    ...(onEdit && !removed ? [{ id: 'edit', label: t('work.msg.edit'), icon: 'edit' as const, run: onEdit, secondary: true }] : []),
    ...(onDelete && !removed ? [{ id: 'delete', label: t('work.msg.delete'), icon: 'trash' as const, run: onDelete, secondary: true }] : []),
  ];
}

/** The computer's menu under its anchor: arrow keys, Escape and a click outside close or move; focus returns to the opener. */
function MessageMenu({ items, anchor, onClose, label, popProps }: { items: MenuItem[]; anchor: HTMLElement; onClose: (restoreFocus: boolean) => void; label: string; popProps: ReturnType<typeof usePop>['props'] }) {
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>({ top: 0, left: 0, opacity: 0 });
  useLayoutEffect(() => {
    const node = menu.current;
    if (!node) return;
    const { offsetWidth: width, offsetHeight: height } = node;
    const box = anchor.getBoundingClientRect();
    // It opens away from the message it acts on (visual review 2026-11-17: it covered the words): from the toolbar's far edge, under it,
    // to the right of someone else's message and to the left of one's own, as the toolbar itself sits.
    const pill = (anchor.closest('.msg-acts') ?? anchor).getBoundingClientRect();
    const mine = !!anchor.closest('.is-mine');
    const left = Math.max(12, Math.min(mine ? pill.right - width : pill.left, window.innerWidth - width - 12));
    const below = box.bottom + 8;
    // Under the button, else over it; never past the window: taller than the room on its side, it scrolls (a large text size).
    const room = { below: window.innerHeight - 12 - below, above: box.top - 8 - 12 };
    const side = height <= room.below || room.below >= room.above ? 'below' : 'above';
    const maxHeight = Math.max(120, side === 'below' ? room.below : room.above);
    const shown = Math.min(height, maxHeight);
    const top = side === 'below' ? below : Math.max(12, box.top - shown - 8);
    setPlace({ top, left, ...(height > maxHeight ? { maxHeight, overflowY: 'auto' as const } : {}) });
  }, [anchor, items.length]);
  useEffect(() => { menu.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true }); }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...menu.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) => { event.preventDefault(); buttons[(to + buttons.length) % buttons.length]?.focus(); };
    if (event.key === 'ArrowDown') move(at + 1);
    else if (event.key === 'ArrowUp') move(at < 0 ? -1 : at - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(-1);
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); }
    else if (event.key === 'Tab') { event.preventDefault(); onClose(true); }
  };
  const primary = items.filter((item) => !item.secondary);
  const secondary = items.filter((item) => item.secondary);
  const render = (item: MenuItem) => (
    <button key={item.id} type="button" role="menuitem" className="msg-menu__item" data-action={item.id} disabled={item.disabled} onClick={() => { onClose(item.stays === true); item.run(); }}>
      <Icon name={item.icon} size={18} />{item.label}{item.keys ? <kbd aria-hidden="true" data-key={item.keys} /> : null}
    </button>
  );
  return createPortal(
    <>
      <div {...popProps} data-pop-fade="" className="msg-menu__scrim" onPointerDown={() => onClose(false)} />
      <div {...popProps} ref={menu} className="msg-menu" role="menu" aria-label={label} style={place} onKeyDown={onKeyDown}>
        {primary.map(render)}
        {secondary.length && primary.length ? <div className="msg-menu__sep" role="separator" /> : null}
        {secondary.map(render)}
      </div>
    </>,
    document.body,
  );
}

/**
 * The menu and its scrim leave as they came (#593 AC-1): the opener keeps the last anchor and says whether the menu is `open`; a
 * closed menu stays mounted for --dur-out, inert, while focus is already back on its opener.
 */
function MessageMenuHost({ open, ...props }: { open: boolean; items: MenuItem[]; anchor: HTMLElement; onClose: (restoreFocus: boolean) => void; label: string }) {
  const pop = usePop(open);
  useBackLayer(open, () => props.onClose(false));
  return pop.mounted ? <MessageMenu {...props} popProps={pop.props} /> : null;
}

/** How long the pill stays after the pointer leaves its message: time to travel to it, short enough not to stay over the next one. */
const LINGER_MS = 300;
let lingering: { pill: HTMLElement; timer: number } | null = null;
/** Ends the pill's moment after the pointer left (when the pointer enters any message, or the time is up). */
function endLinger() {
  if (!lingering) return;
  window.clearTimeout(lingering.timer);
  delete lingering.pill.dataset.linger;
  lingering = null;
}
function linger(pill: HTMLElement) {
  endLinger();
  pill.dataset.linger = '';
  lingering = { pill, timer: window.setTimeout(endLinger, LINGER_MS) };
}

/**
 * The computer's actions on one message: reply in thread, create a task and a menu. They appear over the
 * message's corner on hover and focus and take no room in the stream; a phone has gestures instead.
 */
export function MessageActions(options: AnyActionOptions) {
  const t = useT('work');
  const touch = useMediaQuery('(hover: none)');
  const items = useMenuItems(options, touch);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const { writable, onCreateWork, onReply, removed } = options;
  const pin = items.find((item) => item.id === 'pin') ?? null;
  // Guide §4: R replies in the thread, T makes a task and P pins or unpins (C-74) while focus is inside this message (not in a field).
  useEffect(() => {
    const row = group.current?.parentElement;
    if (!row) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat || event.defaultPrevented) return;
      if (isTyping(event.target) || (event.target as Element | null)?.closest?.('[role="menu"]')) return;
      const key = event.key.toLowerCase();
      if (key === 'r' && writable && onReply) { event.preventDefault(); onReply(); }
      else if (key === 't' && writable && !removed && onCreateWork) { event.preventDefault(); onCreateWork(); }
      else if (key === 'p' && pin) { event.preventDefault(); pin.run(); }
    };
    row.addEventListener('keydown', onKey);
    return () => row.removeEventListener('keydown', onKey);
  }, [touch, writable, onReply, onCreateWork, removed, pin]);
  // The pill stays a moment after the pointer leaves its message (founder check, Hubert 2026-11-17: it went before the pointer reached it), so a
  // pointer on its way to it, past the bubble's edge or through the room between two messages, still finds it. One pill lingers at a time, and
  // another message under the pointer takes the toolbar at once (message-actions.css), so two never show.
  useEffect(() => {
    const pill = group.current;
    const host = pill?.parentElement?.closest<HTMLElement>('.project-convo__message, .dm-msg');
    if (touch || !pill || !host) return;
    const enter = () => endLinger();
    const leave = (event: globalThis.PointerEvent) => { if (event.pointerType === 'mouse' || event.pointerType === 'pen') linger(pill); };
    host.addEventListener('pointerenter', enter);
    host.addEventListener('pointerleave', leave);
    return () => { if (lingering?.pill === pill) endLinger(); host.removeEventListener('pointerenter', enter); host.removeEventListener('pointerleave', leave); };
  }, [touch]);
  if (touch) return null;
  return (
    <div ref={group} className="msg-acts ui-reveal" role="group" aria-label={options.kind === 'dm' ? t('work.msg.actionsOn') : t('work.sheet.actions')}>
      {writable && onReply ? <button type="button" className="msg-acts__b" aria-label={t('work.msg.reply')} data-tip={t('work.msg.replyTip')} aria-keyshortcuts="R" onClick={onReply}><Icon name="reply" size={16} /></button> : null}
      {writable && !removed && onCreateWork ? <button type="button" className="msg-acts__b" aria-label={t('work.msg.createTask')} data-tip={t('work.msg.createTaskTip')} aria-keyshortcuts="T" onClick={onCreateWork}><Icon name="plus-circle" size={16} /></button> : null}
      <button ref={more} type="button" className="msg-acts__b" aria-label={t('work.msg.more')} data-tip={t('work.msg.more')} aria-haspopup="menu" aria-expanded={open} onClick={(event) => { if (open) setOpen(false); else { setAnchor(event.currentTarget); setOpen(true); } }}><Icon name="more" size={16} /></button>
      {anchor ? <MessageMenuHost open={open} items={items} anchor={anchor} label={t('work.sheet.actions')}
        onClose={(restore) => { setOpen(false); if (restore) more.current?.focus(); }} /> : null}
    </div>
  );
}

/** A swipe right this far replies in the thread; the row follows the finger up to REPLY_MAX and springs back. */
const REPLY_AT = 64;
const REPLY_MAX = 88;
const HOLD_MS = 450;
const MOVE_SLOP = 10;

interface TouchProps<E extends HTMLElement> {
  ref: RefObject<E | null>;
  className: string;
  style?: CSSProperties;
  onPointerDown?: (event: ReactPointerEvent<E>) => void;
  onPointerMove?: (event: ReactPointerEvent<E>) => void;
  onPointerUp?: (event: ReactPointerEvent<E>) => void;
  onPointerCancel?: () => void;
  onContextMenu?: (event: MouseEvent<E>) => void;
  onClickCapture?: (event: MouseEvent<E>) => void;
}

/**
 * The phone's gestures on one message (S6, founder direction 2026-10-16): a swipe right opens Reply in thread
 * (the WhatsApp, Telegram and iMessage habit) and a long press opens the message sheet. Both belong to the touch
 * pointer only; nothing swipes left. The returned props go on the message's list item and `node` inside it.
 * A visible ⋯ (`dots`, beside the bubble) opens the same sheet for keyboards and screen readers, who cannot long press, and a
 * computer's Reply button does the same as the swipe, so a gesture is never the only way to an action.
 */
export function useTouchActions<E extends HTMLElement = HTMLLIElement>(options: AnyActionOptions | null): { props: TouchProps<E>; node: ReactNode; dots: ReactNode } {
  const t = useT('work');
  const touch = useMediaQuery('(hover: none)');
  const items = useMenuItems(options, touch);
  const ref = useRef<E>(null);
  // The sheet stays mounted (inert) while it leaves; `menu` is how the open one was opened, if any.
  const [last, setLast] = useState<'press' | 'button' | null>(null);
  const [shown, setShown] = useState(false);
  const menu = shown ? last : null;
  const setMenu = (next: 'press' | 'button' | null) => { if (next) { setLast(next); setShown(true); } else setShown(false); };
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<{ x: number; y: number; mode: 'idle' | 'swipe' | 'dead'; timer: number; interactive: boolean } | null>(null);
  const swallow = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const { onReply, writable } = options ?? { onReply: undefined, writable: false };
  const replies = !!(writable && onReply);

  // A gesture's own timer is cancelled before the gesture is dropped, and a timer only acts for the gesture that set it.
  const clearTimer = (g = gesture.current) => { if (g) window.clearTimeout(g.timer); };
  useEffect(() => () => clearTimer(), []);

  if (!touch || !options) return { props: { ref, className: '' }, node: null, dots: null };

  const openPress = (row: HTMLElement) => {
    opener.current = row;
    setMenu('press');
    // The finger is still down: its release must not tap the sheet that just opened under it.
    swallowReleaseClick();
    try { navigator.vibrate?.(8); } catch { /* optional */ }
  };
  const props = {
    ref,
    className: `msg-touch${dragging ? ' is-dragging' : ''}${offset ? ' is-swiped' : ''}`,
    style: offset ? { transform: `translateX(${offset}px)` } : undefined,
    onPointerDown: (event: ReactPointerEvent<E>) => {
      swallow.current = false;
      // The sheet is a portal: its touches bubble through React to this row, but they are not on the message.
      if (event.pointerType !== 'touch' || !event.currentTarget.contains(event.target as Node)) return;
      const row = event.currentTarget;
      const interactive = !!(event.target as Element).closest('a, button, input, textarea, select, [role="button"]');
      clearTimer();
      const g: NonNullable<typeof gesture.current> = { x: event.clientX, y: event.clientY, mode: 'idle', timer: 0, interactive };
      if (!interactive) g.timer = window.setTimeout(() => {
        if (gesture.current === g && g.mode === 'idle') { g.mode = 'dead'; openPress(row); }
      }, HOLD_MS);
      gesture.current = g;
    }, // i18n-skip: a type or a handler, not text
    onPointerMove: (event: ReactPointerEvent<E>) => {
      const g = gesture.current;
      if (!g || g.mode === 'dead' || event.pointerType !== 'touch') return;
      const dx = event.clientX - g.x;
      const dy = event.clientY - g.y;
      if (g.mode === 'idle') {
        if (Math.abs(dy) > MOVE_SLOP && Math.abs(dy) > Math.abs(dx)) { clearTimer(); g.mode = 'dead'; return; }
        if (replies && dx > MOVE_SLOP && Math.abs(dx) > Math.abs(dy) * 1.5) { clearTimer(); g.mode = 'swipe'; setDragging(true); }
        else { if (Math.abs(dx) > MOVE_SLOP) clearTimer(); return; }
      }
      // Only rightwards, and only as far as the hint needs.
      setOffset(Math.max(0, Math.min(REPLY_MAX, dx)));
    }, // i18n-skip: a type or a handler, not text
    onPointerUp: (event: ReactPointerEvent<E>) => {
      const g = gesture.current;
      gesture.current = null;
      if (!g) return;
      clearTimer(g);
      if (g.mode !== 'swipe') return;
      setDragging(false);
      swallow.current = true;
      setOffset(0);
      if (event.clientX - g.x >= REPLY_AT) onReply?.();
    },
    onPointerCancel: () => { clearTimer(); gesture.current = null; if (dragging) { setDragging(false); setOffset(0); } }, // i18n-skip: a type or a handler, not text
    // Android raises a context menu after a long press: the message menu is the answer, not the browser's.
    onContextMenu: (event: MouseEvent<E>) => { if (!event.currentTarget.contains(event.target as Node)) return; event.preventDefault(); if (!menu) openPress(event.currentTarget); }, // i18n-skip: a type or a handler, not text
    onClickCapture: (event: MouseEvent<E>) => { if (swallow.current) { swallow.current = false; event.preventDefault(); event.stopPropagation(); } },
  };
  const node = (
    <>
      <span className={`msg-swipe${offset >= REPLY_AT ? ' is-ready' : ''}`} aria-hidden="true" hidden={!offset}><Icon name="reply" size={20} /></span>
      {last ? <MessageSheet open={shown} focusFirst={last === 'button'} items={items} preview={options.kind === 'dm' || options.kind === 'agent' ? messagePreview(options.body) : messagePreview(options.message.body, options.message.files?.length)}
        onClose={(restore) => { setMenu(null); if (restore) opener.current?.focus({ preventScroll: true }); }} /> : null}
    </>
  );
  // The visible ⋯ (#763 FT-4, #1357): a 44 px target in the lane beside the message's bubble, where the message puts it (its bubble column
  // in a direct message, the row itself in a space), so it never covers the words.
  const dots = (
    <button type="button" className="msg-touch__sr" aria-haspopup="menu" aria-expanded={menu === 'button'} onClick={(event) => { opener.current = event.currentTarget; setMenu('button'); }}><Icon name="more" size={16} /><span className="msg-touch__label">{t('work.sheet.actions')}</span></button>
  );
  return { props, node, dots };
}
