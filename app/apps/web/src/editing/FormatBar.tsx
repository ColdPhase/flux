import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { EditorView } from '@codemirror/view';
import { Icon, MEDIA, useMediaQuery, type IconName } from '../ui';
import { useT } from '../i18n';
import { formatState, type InlineFormat, type LineFormat } from './format';
import './format-bar.css';

// The format bar (#1710, C-85 (12), board 2): over selected words in a Wiki page on a computer, and on a phone the bar that rides on the
// keyboard (board 5), or stands at the bottom edge while words are selected and no keyboard is up. Formatting is there only for someone who may
// edit the page; Comment for everyone who may read it; inside a code block Comment alone. A press never takes the focus from the words.

const mac = typeof navigator !== 'undefined' && /Mac|iP(hone|ad|od)/.test(navigator.platform);
const key = (letter: string) => (mac ? `⌘${letter}` : `Ctrl+${letter}`);

/** `label` and `tip` are message keys; a tip with a shortcut takes it as `{key}`, from `letter`. */
interface Button { id: InlineFormat | LineFormat | 'link'; icon: IconName; label: string; tip: string; letter?: string }
const INLINE_BUTTONS: Button[] = [
  { id: 'bold', icon: 'bold', label: 'editing.format.bold', tip: 'editing.format.boldTip', letter: 'B' }, // i18n-skip: message keys
  { id: 'italic', icon: 'italic', label: 'editing.format.italic', tip: 'editing.format.italicTip', letter: 'I' }, // i18n-skip: message keys
  { id: 'strike', icon: 'strike', label: 'editing.format.strike', tip: 'editing.format.strike' }, // i18n-skip: message keys
  { id: 'code', icon: 'inlineCode', label: 'editing.format.code', tip: 'editing.format.code' }, // i18n-skip: message keys
];
const BLOCK_BUTTONS: Button[] = [
  { id: 'link', icon: 'link', label: 'editing.format.link', tip: 'editing.format.linkTip', letter: 'K' }, // i18n-skip: message keys
  { id: 'heading', icon: 'heading', label: 'editing.format.heading', tip: 'editing.format.heading' }, // i18n-skip: message keys
  { id: 'list', icon: 'list', label: 'editing.format.list', tip: 'editing.format.list' }, // i18n-skip: message keys
];

interface Props {
  view: EditorView;
  /** The person may edit the page now. */
  canFormat: boolean;
  /** The page has comments (its shared text is open). */
  canComment: boolean;
  /** Something else holds the place (the link picker, a new comment's panel). */
  hidden: boolean;
  /** Read again when the page's text or selection changed (a new value draws the bar again). */
  tick: number;
  onInline(format: InlineFormat): void;
  onLines(format: LineFormat): void;
  onLink(): void;
  onComment(): void;
  /** The phone bar's + at a caret (Insert, #1709), when the page has one. */
  onInsert?: () => void;
}

function selectionInside(view: EditorView) {
  const selection = document.getSelection();
  return !!selection && selection.rangeCount > 0 && !selection.isCollapsed && view.contentDOM.contains(selection.anchorNode) && view.contentDOM.contains(selection.focusNode);
}

export function FormatBar({ view, canFormat, canComment, hidden, onInline, onLines, onLink, onComment, onInsert }: Props) {
  const t = useT('editing');
  const phone = useMediaQuery(MEDIA.phone);
  const [, refresh] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const shownRef = useRef(false);

  const editable = view.state.facet(EditorView.editable);
  const selection = view.state.selection.main;
  const here = view.hasFocus || (!!bar.current && bar.current.contains(document.activeElement)) || (!editable && selectionInside(view));
  const spot = `${selection.from}:${selection.to}`;
  const state = formatState(view.state);
  const formats = canFormat && editable && !state.inCode;
  const end: 'comment' | 'insert' | null = !selection.empty ? (canComment ? 'comment' : null) : phone && onInsert && formats ? 'insert' : null;
  const shown = !hidden && here && !dragging && !view.composing && dismissed !== spot && (formats || end !== null)
    && (selection.empty ? phone && editable && view.hasFocus : true);
  shownRef.current = shown;

  useEffect(() => {
    const again = () => refresh((value) => value + 1);
    // Only a mouse drags a selection; a finger's selection has its handles and the system's own menu.
    const down = (event: PointerEvent) => { if (event.pointerType === 'mouse' && event.button === 0 && view.contentDOM.contains(event.target as Node)) setDragging(true); };
    const up = () => { setDragging(false); again(); };
    const scroller = view.dom.closest('.wiki-main');
    document.addEventListener('selectionchange', again);
    document.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('resize', again);
    scroller?.addEventListener('scroll', again, { passive: true });
    window.visualViewport?.addEventListener('resize', again);
    window.visualViewport?.addEventListener('scroll', again);
    // Esc puts the bar away and keeps the selection; Alt F10 goes into it (a toolbar: the arrows move along it).
    const keys = (event: globalThis.KeyboardEvent) => {
      if (!shownRef.current) return;
      if (event.key === 'Escape' && !bar.current?.contains(document.activeElement)) {
        const { from, to } = view.state.selection.main;
        setDismissed(`${from}:${to}`);
        event.stopPropagation();
      } else if (event.key === 'F10' && event.altKey) {
        event.preventDefault();
        bar.current?.querySelector<HTMLButtonElement>('button')?.focus();
      }
    };
    document.addEventListener('keydown', keys, true);
    document.addEventListener('focusin', again);
    document.addEventListener('focusout', again);
    return () => {
      document.removeEventListener('focusin', again);
      document.removeEventListener('focusout', again);
      document.removeEventListener('selectionchange', again);
      document.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('resize', again);
      scroller?.removeEventListener('scroll', again);
      window.visualViewport?.removeEventListener('resize', again);
      window.visualViewport?.removeEventListener('scroll', again);
      document.removeEventListener('keydown', keys, true);
    };
  }, [view]);
  // A new selection brings the bar back.
  useEffect(() => { if (dismissed !== null && dismissed !== spot) setDismissed(null); }, [dismissed, spot]);

  // On a computer it stands above the selection, centred on it, or under it when there is no room above; on a phone it rides on the keyboard.
  useLayoutEffect(() => {
    const element = bar.current;
    if (!shown || !element) return;
    if (phone) {
      const viewport = window.visualViewport;
      const keyboard = viewport ? Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height) : 0;
      // Above the home indicator when no keyboard is up.
      element.style.bottom = keyboard > 0 ? `${Math.round(keyboard)}px` : 'env(safe-area-inset-bottom)';
      return;
    }
    const host = element.offsetParent as HTMLElement | null;
    const start = view.coordsAtPos(selection.from, 1), finish = view.coordsAtPos(selection.to, -1);
    if (!host || !start || !finish) { element.style.visibility = 'hidden'; return; }
    element.style.visibility = '';
    const box = host.getBoundingClientRect(), content = view.contentDOM.getBoundingClientRect();
    const roof = (view.dom.closest('.wiki-main') ?? view.scrollDOM).getBoundingClientRect().top;
    const width = element.offsetWidth, height = element.offsetHeight;
    const centre = Math.abs(start.top - finish.top) < 4 ? (start.left + finish.right) / 2 : (content.left + content.right) / 2;
    let top = start.top - height - 8;
    if (top < roof + 4) top = finish.bottom + 8;
    const left = Math.max(box.left, Math.min(centre - width / 2, box.right - width));
    element.style.top = `${Math.round(top - box.top)}px`;
    element.style.left = `${Math.round(left - box.left)}px`;
  });

  if (!shown) return null;
  const pressed: Partial<Record<Button['id'], boolean>> = state;
  const run = (button: Button) => {
    if (button.id === 'link') onLink();
    else if (button.id === 'heading' || button.id === 'list') onLines(button.id);
    else onInline(button.id);
    refresh((value) => value + 1);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...(bar.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      buttons[(at + (event.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      buttons[event.key === 'Home' ? 0 : buttons.length - 1]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      if (editable) view.focus(); else (document.activeElement as HTMLElement | null)?.blur();
    }
  };
  const button = (item: Button, index: number) => (
    <button key={item.id} type="button" className="wiki-format__b" aria-label={t(item.label)} aria-pressed={item.id === 'link' ? undefined : !!pressed[item.id]}
      data-tip={phone ? undefined : t(item.tip, item.letter ? { key: key(item.letter) } : undefined)} tabIndex={index === 0 ? 0 : -1} onMouseDown={(event) => event.preventDefault()} onClick={() => run(item)}>
      <Icon name={item.icon} size={phone ? 20 : 16} />
    </button>
  );
  const bars = (
    <div ref={bar} className={`wiki-format${phone ? ' wiki-format--phone' : ''}`} role="toolbar" aria-label={t('editing.format.toolbar')} aria-orientation="horizontal"
      onKeyDown={onKeyDown} onMouseDown={(event) => event.preventDefault()}>
      {formats ? (
        <div className="wiki-format__scroll">
          <div className="wiki-format__group">{INLINE_BUTTONS.map(button)}</div>
          <span className="wiki-format__line" aria-hidden="true" />
          <div className="wiki-format__group">{BLOCK_BUTTONS.map((item, index) => button(item, index + INLINE_BUTTONS.length))}</div>
        </div>
      ) : null}
      {formats && end ? <span className="wiki-format__line" aria-hidden="true" /> : null}
      {end === 'comment' ? (
        <button type="button" className="wiki-format__b wiki-format__comment" tabIndex={formats ? -1 : 0} aria-label={phone ? t('editing.format.comment') : undefined}
          onMouseDown={(event) => event.preventDefault()} onClick={onComment}>
          <Icon name="comment" size={phone ? 20 : 16} />{phone ? null : <span>{t('editing.format.comment')}</span>}
        </button>
      ) : end === 'insert' ? (
        <button type="button" className="wiki-format__b" tabIndex={-1} aria-label={t('editing.format.insert')} onMouseDown={(event) => event.preventDefault()} onClick={onInsert}>
          <Icon name="plus" size={20} />
        </button>
      ) : null}
    </div>
  );
  return phone ? createPortal(bars, document.body) : bars;
}
