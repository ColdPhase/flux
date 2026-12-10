import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate, useRevalidator, useSearchParams } from 'react-router';
import * as Y from 'yjs';
import { ChangeSet, Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField, type Extension, type Range, type TransactionSpec } from '@codemirror/state';
import { Decoration, Direction, EditorView, RectangleMarker, drawSelection, keymap, layer, placeholder, type DecorationSet, type LayerMarker } from '@codemirror/view';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { DOC_COMMENT_LIMITS, DOC_LIMITS, docRef, textChanges, type Doc, type DocCommentAnchor, type DocMention, type DocVersion, type LiveDocBootstrap, type Project } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Rich, t as say, useT } from '../i18n';
import { Button, MEDIA, useMediaQuery, useToast } from '../ui';
import { CodeBar } from '../app/CodeBlock';
import { useShellData } from '../app/data';
import { createWork } from '../work/api';
import { useAgentOwners } from '../agents/owners';
import { LinkPicker, type PickedRef } from '../docs/LinkPicker';
import { docUrl, getVersion } from '../docs/api';
import { ago } from '../docs/format';
import type { PageMode } from '../docs/DocViews';
import { Faces, PageFrame, TableMenu, hereToo, scrollPage, useNow, useReferenceClicks } from '../docs/WikiParts';
import { RefMark, readReferences } from '../docs/WikiRead';
import { EditorFileMarks, useEditorPageFiles } from '../docs/WikiFiles';
import { PageGone, usePageGone } from '../docs/page-gone';
import { takeHeldTyping } from '../docs/typeAhead';
import { COLLABORATION_INK, shapeOfSlot, type PeerShape } from './color';
import { RefHosts, headingsOf, livePreview, setRefData, undoStop, workRefs } from './livePreview';
import { tableEditing, writeInCell, writingInCell } from './tables';
import { FileHosts, PageUploads, pickFilesForPage, wikiFiles } from './wikiFiles';
import { closeMenu, insertMenu, insertRow, opensMenu, replaceSlash, slashRows, typeSlash, type InsertRow } from './insertMenu';
import { InsertMenu, InsertSheet, TaskPicker, type PickedTask } from './InsertMenu';
import { LocalWiki, needsSavedLook, settleKeptCopy } from './local-wiki';
import { SharedWiki, type Problem } from './wiki';
import { readEditorWordsWith } from './words';
import { decode64, encode64 } from './wire';
import { useRegisterLiveHere } from '../live/LiveProvider';
import { toggleInline, toggleLines, type InlineFormat, type LineFormat } from './format';
import { FormatBar } from './FormatBar';
import { COMMENT_OPEN, commentMarks, placeComments, type CommentPlace } from '../comments/marks';
import { CommentPanel, type CommentView } from '../comments/CommentPanel';
import { useDocComments } from '../comments/useDocComments';
import { replyToComment, resolveComment, startComment } from '../comments/api';
import './editing.css';

// The editor's widgets and menus read their words outside React (`./words`): through the app's text function.
readEditorWordsWith(say);

/** How long a follower's page waits for a heading the presenter just typed (C-87). */
const HEADING_WAIT_MS = 3000;

/**
 * The page's shared room (#228). A native write elsewhere (an agent, Add to docs) can start a new generation; with
 * nothing of this editor pending, the room is opened afresh (`stale`) instead of keeping text privately.
 */
export function useSharedWiki(id: string | null, userId: string, writer = true, head: LiveDocBootstrap | null = null) {
  const [client, setClient] = useState<SharedWiki | null>(null);
  const [round, setRound] = useState(0);
  const [, refresh] = useState(0);
  const first = useRef(head);
  useEffect(() => {
    if (!id) return;
    // The head the page was read with serves the first room only; a renewed room reads its own.
    const next = new SharedWiki(id, userId, writer, round === 0 ? first.current : null);
    const unsubscribe = next.subscribe(() => {
      if (next.stale) { setRound((value) => value + 1); return; }
      setClient(next); refresh((value) => value + 1);
    });
    return () => { unsubscribe(); next.destroy(); };
  }, [id, userId, writer, round]);
  return client?.id === id && client.userId === userId && client.writer === writer && !client.stale ? client : null;
}

/** The page's text where live editing is off (#239): this tab's own copy, saved as versions. */
function useLocalWiki(doc: Doc | null, userId: string) {
  const [local, setLocal] = useState<LocalWiki | null>(null);
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!doc) return;
    const controller = new AbortController();
    let next: LocalWiki | null = null;
    let unsubscribe = () => { /* not open yet */ };
    const open = () => {
      if (controller.signal.aborted) return;
      next = new LocalWiki(doc, userId);
      // The copy is an external resource made for this page; React holds it for the editor.
      setLocal(next);
      unsubscribe = next.subscribe(() => refresh((value) => value + 1));
    };
    // A copy kept from before, older than the page: first ask whether a later save of the person's own already holds it (#982).
    if (needsSavedLook(doc, userId)) void settleKeptCopy(doc, userId, controller.signal).then(open, open); else open();
    return () => { controller.abort(); unsubscribe(); next?.destroy(); };
    // One copy per page and person; the page's later reads do not replace text being written.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.id, userId]);
  return doc && local ? local : null;
}

/**
 * A collaborator's named caret is drawn in its own layer, like the local selection, never as an inline widget: a
 * widget at the same position as the local cursor became a cursor stop, so Shift+ArrowLeft at the end of the text
 * stepped over the other person's caret instead of selecting the last character. Its small name tag sits above the
 * caret (as drawn, #869); the tag is `aria-hidden`, the caret names its person.
 */
class NamedCaret implements LayerMarker {
  constructor(readonly name: string, readonly ink: string, readonly shape: PeerShape, readonly left: number, readonly top: number, readonly height: number) {}
  eq(other: LayerMarker): boolean {
    return other instanceof NamedCaret && other.name === this.name && other.ink === this.ink && other.shape === this.shape
      && other.left === this.left && other.top === this.top && other.height === this.height;
  }
  draw() {
    const element = document.createElement('div'); element.className = 'editing-caret';
    element.setAttribute('aria-label', `${this.name}'s cursor`); element.dataset.shape = this.shape;
    const label = document.createElement('span'); label.textContent = this.name; element.append(label);
    const tag = document.createElement('span'); tag.className = 'editing-caret__tag'; tag.setAttribute('aria-hidden', 'true');
    tag.textContent = this.name.split(' ')[0]!;
    element.append(tag);
    this.place(element); return element;
  }
  update(element: HTMLElement, previous: LayerMarker): boolean {
    if (!(previous instanceof NamedCaret) || previous.name !== this.name || previous.shape !== this.shape) return false;
    this.place(element); return true;
  }
  private place(element: HTMLElement) {
    element.style.left = `${this.left}px`; element.style.top = `${this.top}px`; element.style.height = `${this.height}px`;
    element.style.borderColor = this.ink;
  }
}
interface RemoteCaret { head: number; name: string; ink: string; shape: PeerShape }
const remoteCaretsChanged = StateEffect.define<RemoteCaret[]>();
const remoteCarets = StateField.define<RemoteCaret[]>({
  create: () => [],
  update(value, transaction) {
    if (transaction.docChanged) value = value.map((caret) => ({ ...caret, head: transaction.changes.mapPos(caret.head, 1) }));
    for (const effect of transaction.effects) if (effect.is(remoteCaretsChanged)) value = effect.value;
    return value;
  },
});
const remoteCaretLayer = layer({
  above: true, class: 'editing-carets',
  update: (update) => update.docChanged || update.geometryChanged || update.viewportChanged
    || update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(remoteCaretsChanged))),
  markers: (view) => view.state.field(remoteCarets).flatMap((caret) => {
    const rect = RectangleMarker.forRange(view, 'editing-caret', EditorSelection.cursor(Math.min(caret.head, view.state.doc.length)))[0];
    return rect ? [new NamedCaret(caret.name, caret.ink, caret.shape, rect.left, rect.top, rect.height)] : [];
  }),
});
/**
 * Moving to the start or end of the text comes from the editor state, not the browser. CodeMirror draws a line longer
 * than 20,000 characters only around the view and the selection; after native Ctrl+End its end was not drawn yet, so
 * Shift+ArrowLeft selected nothing (#228 Gate 4). A dispatched selection is drawn and placed exactly.
 */
function toDocumentBoundary(end: boolean, extend: boolean) {
  return (view: EditorView) => {
    const at = end ? view.state.doc.length : 0;
    view.dispatch({ selection: extend ? EditorSelection.range(view.state.selection.main.anchor, at) : EditorSelection.cursor(at), scrollIntoView: true, userEvent: 'select' });
    return true;
  };
}
/**
 * A move by one character stays with the browser where CodeMirror has drawn the whole line. On a line it draws only in
 * part, or next to text it has not drawn, it comes from the state: WebKit's own move there left the selection collapsed
 * at the start of the line (#228 Gate 4).
 */
function byCharacter(right: boolean, extend: boolean) {
  return (view: EditorView) => {
    const head = view.state.selection.main.head;
    const forward = right === (view.textDirectionAt(head) === Direction.LTR);
    const from = forward ? head : head - 1, to = forward ? head + 1 : head;
    const drawn = (position: number) => { const line = view.lineBlockAt(position); return view.visibleRanges.some((range) => range.from <= line.from && line.to <= range.to); };
    if (from < 0 || to > view.state.doc.length || (drawn(from) && drawn(to))) return false;
    const selection = EditorSelection.create(view.state.selection.ranges.map((range) => {
      if (extend) { const moved = view.moveByChar(range, forward); return EditorSelection.range(range.anchor, moved.head, moved.goalColumn, moved.bidiLevel ?? undefined); }
      return range.empty ? view.moveByChar(range, forward) : EditorSelection.cursor(forward ? range.to : range.from);
    }), view.state.selection.mainIndex);
    if (selection.eq(view.state.selection)) return false;
    view.dispatch({ selection, scrollIntoView: true, userEvent: 'select' });
    return true;
  };
}
const stateMovement = keymap.of([
  { key: 'Mod-Home', mac: 'Cmd-ArrowUp', run: toDocumentBoundary(false, false), shift: toDocumentBoundary(false, true) },
  { key: 'Mod-End', mac: 'Cmd-ArrowDown', run: toDocumentBoundary(true, false), shift: toDocumentBoundary(true, true) },
  { key: 'ArrowLeft', run: byCharacter(false, false), shift: byCharacter(false, true) },
  { key: 'ArrowRight', run: byCharacter(true, false), shift: byCharacter(true, true) },
]);

/**
 * Enter continues a list or a quote, as a page would; on an empty item it ends the list. Any other Enter is one new line, made here and
 * not by the browser: WebKit's own line break at the end of the text was read back as two (a page saved an empty last line in Safari).
 */
function newLine(view: EditorView) {
  if (view.state.readOnly) return false;
  view.dispatch(view.state.replaceSelection('\n'), { userEvent: 'input', scrollIntoView: true });
  return true;
}
const LIST_LINE = /^(\s*)(?:([-*+])|(\d+)([.)]))(\s+)(\[[ xX]\]\s+)?|^(\s*>\s?)/;
function continueBlock(view: EditorView) {
  const { state } = view;
  const range = state.selection.main;
  if (state.readOnly || !range.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(range.head);
  const match = LIST_LINE.exec(line.text);
  if (!match || range.head < line.from + match[0].length) return false;
  if (!line.text.slice(match[0].length).trim()) {
    view.dispatch({ changes: { from: line.from, to: line.to, insert: '' }, userEvent: 'input' });
    return true;
  }
  // A checklist item goes on with an open box (C-85), whatever the state of the one before.
  const prefix = match[7] ?? `${match[1]}${match[2] ?? `${Number(match[3]) + 1}${match[4]}`}${match[5]}${match[6] ? '[ ] ' : ''}`;
  const insert = `\n${prefix}`;
  view.dispatch({ changes: { from: range.head, insert }, selection: { anchor: range.head + insert.length }, userEvent: 'input', scrollIntoView: true });
  return true;
}
/**
 * One press of the format bar, ⌘B or ⌘I (#1710): one change of the page's text, and so one Undo step of its own (the undo manager stops
 * gathering before and after it). Only where the page can be written.
 */
function applyFormat(view: EditorView, change: TransactionSpec | null, undo: Y.UndoManager | null) {
  if (view.state.readOnly || !change) return false;
  undo?.stopCapturing();
  view.dispatch({ ...change, scrollIntoView: true });
  undo?.stopCapturing();
  return true;
}

const remoteMarks = StateEffect.define<DecorationSet>();
const marked = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) { value = value.map(transaction.changes); for (const effect of transaction.effects) if (effect.is(remoteMarks)) value = effect.value; return value; },
  provide: (field) => EditorView.decorations.from(field),
});
function relativeIndex(client: SharedWiki, encoded: string, followUndone = true) {
  try {
    const position = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(decode64(encoded)), client.document, followUndone);
    return position?.type === client.text ? position.index : null;
  }
  catch { return null; }
}
/**
 * Where a comment's passage is in the open room's text, or null: on removed text, or not of this generation. Read as every replica reads it
 * (C-85 (17)): words an Undo brings back are new characters to the others, so no replica follows them and the thread stays on removed text.
 */
function passageOf(client: SharedWiki, anchor: DocCommentAnchor | null): { from: number; to: number } | null {
  if (!anchor || anchor.generation !== client.head?.generation) return null;
  const from = relativeIndex(client, anchor.start, false), to = relativeIndex(client, anchor.end, false);
  return from !== null && to !== null && to > from ? { from, to } : null;
}
function marks(client: SharedWiki) {
  const ranges: Range<Decoration>[] = [];
  const shape = shapes(client);
  for (const writer of client.writers) {
    const anchor = relativeIndex(client, writer.anchor), head = relativeIndex(client, writer.head);
    if (anchor === null || head === null || anchor === head) continue;
    ranges.push(Decoration.mark({ attributes: { style: `text-decoration:underline;text-decoration-color:${COLLABORATION_INK};text-underline-offset:3px`, title: say('editing.mark.writtenBy', { name: writer.actor.name }) } }).range(Math.min(anchor, head), Math.max(anchor, head)));
  }
  for (const peer of client.peers.values()) {
    if (!peer.cursor) continue;
    const anchor = relativeIndex(client, peer.cursor.anchor), head = relativeIndex(client, peer.cursor.head);
    if (anchor === null || head === null) continue;
    // Besides the fill, a person's selection carries a line style that goes with their shape, readable without colour.
    if (anchor !== head) ranges.push(Decoration.mark({ class: 'editing-selection', attributes: { 'data-shape': shape.get(peer.actor.id) ?? 'circle', title: say('editing.mark.selectedBy', { name: peer.actor.name }) } }).range(Math.min(anchor, head), Math.max(anchor, head)));
  }
  return Decoration.set(ranges, true);
}
/** The same shape per person on every viewer's screen: it comes from the person's server-assigned slot in this room. */
function shapes(client: SharedWiki): Map<string, PeerShape> {
  return new Map([...client.peers.values()].map((peer) => [peer.actor.id, shapeOfSlot(peer.slot)]));
}
function carets(client: SharedWiki): RemoteCaret[] {
  const result: RemoteCaret[] = [];
  const shape = shapes(client);
  for (const peer of client.peers.values()) {
    const head = peer.cursor ? relativeIndex(client, peer.cursor.head) : null;
    if (head !== null) result.push({ head, name: peer.actor.name, ink: COLLABORATION_INK, shape: shape.get(peer.actor.id)! });
  }
  return result;
}

type Source = SharedWiki | LocalWiki;

/** The one change that turns `before` into `after`: what lies between their common start and end. */
function difference(before: string, after: string) {
  if (before === after) return null;
  let from = 0;
  while (from < before.length && from < after.length && before.charCodeAt(from) === after.charCodeAt(from)) from++;
  let endBefore = before.length, endAfter = after.length;
  while (endBefore > from && endAfter > from && before.charCodeAt(endBefore - 1) === after.charCodeAt(endAfter - 1)) { endBefore--; endAfter--; }
  return { from, to: endBefore, insert: after.slice(from, endAfter) };
}

/** What binds the page's text to its source: the shared room, or this tab's own copy. */
function binding(source: Source): Extension {
  const history = (run: ((view: EditorView) => boolean) | undefined, view: EditorView) => {
    // A peer can fill space left by our old deletion. Undo/redo is synchronous: if its result exceeds the body quota,
    // reverse it before this fixed batch seals or a browser paint occurs. Only the final valid merged update leaves.
    if (!run || !source.writable || source.pendingBytes + DOC_LIMITS.body * 8 + 65536 > 1024 * 1024) return false;
    const undos = source.undo.undoStack.length, redos = source.undo.redoStack.length;
    const result = run(view);
    if (source.text.length > DOC_LIMITS.body) {
      if (source.undo.undoStack.length < undos) source.undo.redo();
      else if (source.undo.redoStack.length < redos) source.undo.undo();
      source.refuseInput({ key: 'editing.problem.inverseLimit' });
    }
    return result;
  };
  const shared = source instanceof SharedWiki ? source : null;
  return [
    Prec.high(EditorView.domEventHandlers({ beforeinput: (event, view) => { if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') { event.preventDefault(); const found = yUndoManagerKeymap.find((item) => item.key === (event.inputType === 'historyUndo' ? 'Mod-z' : 'Mod-y')); history(found?.run, view); return true; } return false; } })),
    yCollab(source.text, null, { undoManager: source.undo }),
    // An insert from "/" and a tick are each their own step of Undo (C-85).
    undoStop.of(() => source.undo.stopCapturing()),
    keymap.of(yUndoManagerKeymap.map((item) => ({ ...item,
      run: (view: EditorView) => history(item.run, view),
      shift: item.shift ? (view: EditorView) => history(item.shift, view) : undefined,
    }))),
    EditorState.transactionFilter.of((transaction) => {
      if (transaction.isUserEvent('input') || transaction.isUserEvent('delete') || transaction.isUserEvent('undo') || transaction.isUserEvent('redo')) {
        if (!source.writable) return [];
        if (transaction.newDoc.length > DOC_LIMITS.body) { source.refuseInput({ key: 'editing.problem.textLimit' }); return []; }
        let units = 0;
        transaction.changes.iterChanges((from, to, _fromNew, _toNew, insert) => { units += to - from + insert.length; });
        if (source.pendingBytes + 4 * units + 65536 > 1024 * 1024) { source.refuseInput({ key: 'editing.problem.largerEdit' }); return []; }
      }
      return transaction;
    }),
    shared ? [
      marked, remoteCarets, remoteCaretLayer,
      // Only a person writing here has a caret others see: a page that is open but not in use publishes none.
      EditorView.updateListener.of((update) => {
        if ((update.view.hasFocus || writingInCell(update.view)) && (update.selectionSet || update.docChanged || update.focusChanged)) { const selection = update.state.selection.main; shared.setCursor(selection.anchor, selection.head); }
      }),
      EditorView.domEventHandlers({ blur: () => { shared.blur(); return false; } }),
    ] : [],
  ];
}

/** How long text waits for its save before the row above the title says "Saving…" (founder check, Hubert 2026-11-17). */
const SLOW_SAVE_MS = 1000;

/**
 * Whether a save is slow: something has waited `SLOW_SAVE_MS` and no save finished meanwhile (`progress`, the last saved
 * moment, moves on each one). Typing with quick saves never turns it on, however long it goes on.
 */
function useSlowSave(waiting: boolean, progress: number | null) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setSlow(true), SLOW_SAVE_MS);
    // A finished save, or nothing waiting any more, starts the wait afresh.
    return () => { window.clearTimeout(timer); setSlow(false); };
  }, [waiting, progress]);
  return waiting && slow;
}

interface PageEditorProps { doc: Doc; project: Project; userId: string; mode: PageMode }

/**
 * The Wiki page, edited where it is read (#869). The text is the page's Markdown, drawn as the page (livePreview);
 * with live editing it is the shared room's Y.Text (#228), typing is seen as it happens and versions save by
 * themselves; without it, this tab's copy saves as the next version a moment after typing rests.
 */
export function PageEditor({ doc, project, userId, mode }: PageEditorProps) {
  const t = useT('editing');
  const shared = useSharedWiki(mode.live ? doc.id : null, userId, true, mode.live ? mode.head : null);
  const ordinary = !mode.live || shared?.status === 'unavailable';
  const local = useLocalWiki(ordinary ? doc : null, userId);
  const source: Source | null = ordinary ? local : shared?.text ? shared : null;
  const navigate = useNavigate();
  const location = useLocation();
  const revalidator = useRevalidator();
  const toast = useToast();
  const onClick = useReferenceClicks();
  const now = useNow();
  const [title, setTitle] = useState(doc.title);
  const [view, setView] = useState<EditorView | null>(null);
  const [revision, setRevision] = useState(0);
  const [picker, setPicker] = useState<{ top: number; left: number; slash?: { from: number; to: number } } | null>(null);
  const phone = useMediaQuery(MEDIA.phone);
  const { me } = useShellData();
  /** The open "/" menu as the page draws it (C-85): its rows, the chosen one, and where it stands under its "/". */
  const [menu, setMenu] = useState<{ rows: InsertRow[]; row: InsertRow; top: number; left: number } | null>(null);
  /** Task from "/": its picker, where the "/" and its letters are, and the words of their line. */
  const [taskPick, setTaskPick] = useState<{ top: number; left: number; from: number; to: number; words: string; busy: boolean; error: string | null } | null>(null);
  const chooseRef = useRef<(target: EditorView, row: InsertRow) => void>(() => undefined);
  const [sources, setSources] = useState<Map<string, string>>(new Map());
  const [compare, setCompare] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parent = useRef<HTMLDivElement>(null);
  const comparison = useRef<HTMLTextAreaElement>(null);
  const hosts = useMemo(() => new RefHosts(), []);
  const placed = useSyncExternalStore(hosts.subscribe, hosts.get);
  // The page's pictures and files (C-85): their places, and the files on their way in. A reference is one Undo step of the text's own history.
  const fileHosts = useMemo(() => new FileHosts(), []);
  const uploads = useMemo(() => new PageUploads(doc.id), [doc.id]);
  useEffect(() => () => uploads.destroy(), [uploads]);
  // Agent owners name an agent on a decision card only; the space's people are read (and re-read on its events) only
  // while the page shows one (#950: a save made every open page read them).
  const owners = useAgentOwners(placed.some(({ mark }) => mark.kind === 'decision') ? project : null);
  const collab = useMemo(() => new Compartment(), []);
  const editability = useMemo(() => new Compartment(), []);
  const landing = useRef<() => void>(() => undefined);
  const changed = useRef<() => void>(() => undefined);
  // A new page opens with the caret in its text, once its text can be written.
  const writeAtStart = (location.state as { writeAt?: string } | null)?.writeAt === 'start';
  const wantsCaret = useRef(writeAtStart);
  /**
   * A new page takes typing from its first frame (#1171): its room (or this tab's copy) needs a moment to open, and the text typed
   * meanwhile was lost. Until the source can be written, the view keeps what is typed (`changes`, from the text it was made with, `base`);
   * then that goes into the source after whatever the source holds that the page was not read with.
   */
  const early = useRef<{ base: string; changes: ChangeSet | null } | null>(null);
  /** What was typed after Create page and before this editor was there (`typeAhead`), taken once for the life of the page. */
  const ahead = useRef<string | null>(null);
  const [earlyTyped, setEarlyTyped] = useState(false);
  const [sourceTick, setSourceTick] = useState(0);

  // ⌘K and the format bar's Link: the link picker under the selection.
  const openPicker = (target: EditorView) => {
    if (!target.state.facet(EditorView.editable)) return false;
    const at = target.coordsAtPos(target.state.selection.main.head);
    const box = parent.current?.getBoundingClientRect();
    setPicker(at && box ? { top: at.bottom - box.top + 6, left: Math.max(0, Math.min(at.left - box.left, box.width - 440)) } : { top: 0, left: 0 });
    return true;
  };
  const undoRef = useRef<Y.UndoManager | null>(null);
  useEffect(() => { undoRef.current = source?.undo ?? null; });

  // The view is made once, with the text the page was read with; its source is bound when it is ready.
  useEffect(() => {
    if (!parent.current) return;
    let timer = 0;
    changed.current = () => { window.clearTimeout(timer); timer = window.setTimeout(() => setRevision((value) => value + 1), 300); };
    const initial = mode.live ? mode.head?.body ?? doc.body : doc.body;
    // Only a person who may write it: the room's head says so with the page, and this tab's own copy is always writable.
    const opensWriting = writeAtStart && (!mode.live || mode.head?.canWrite === true);
    if (opensWriting) early.current = { base: initial, changes: null };
    const writes = [EditorView.editable.of(true), EditorState.readOnly.of(false)];
    const reads = [EditorView.editable.of(false), EditorState.readOnly.of(true)];
    const created = new EditorView({
      parent: parent.current,
      state: EditorState.create({
        doc: initial,
        extensions: [
          livePreview(hosts), tableEditing(hosts), wikiFiles(fileHosts, uploads), commentMarks, EditorView.lineWrapping,
          // The phone's format bar stands over the page's bottom: the caret is kept above it.
          EditorView.scrollMargins.of(() => ({ bottom: window.matchMedia(MEDIA.phone).matches ? 64 : 0 })), drawSelection(), placeholder(say('editing.placeholder')), stateMovement,
          keymap.of([{ key: 'Enter', run: (target) => continueBlock(target) || newLine(target), shift: newLine }, { key: 'Mod-b', run: (target) => applyFormat(target, toggleInline(target.state, 'bold'), undoRef.current) },
            { key: 'Mod-i', run: (target) => applyFormat(target, toggleInline(target.state, 'italic'), undoRef.current) }, { key: 'Mod-k', run: openPicker }]),
          insertMenu((target, row) => chooseRef.current(target, row)),
          EditorView.updateListener.of((update) => {
            const before = slashRows(update.startState), after = slashRows(update.state);
            if (before?.from === after?.from && before?.query === after?.query && before?.active === after?.active && !update.geometryChanged) return;
            if (!after) { setMenu(null); return; }
            const at = update.view.coordsAtPos(after.from);
            const box = parent.current?.getBoundingClientRect();
            setMenu({ rows: after.rows, row: after.row, top: at && box ? at.bottom - box.top + 6 : 0, left: at && box ? Math.max(-12, Math.min(at.left - box.left - 12, box.width - 300)) : 0 });
          }),
          EditorView.contentAttributes.of({ 'aria-label': say('editing.pageText'), role: 'textbox', 'aria-multiline': 'true', spellcheck: 'true' }),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            changed.current();
            const typed = early.current;
            if (typed) { typed.changes = typed.changes ? typed.changes.compose(update.changes) : update.changes; setEarlyTyped(true); }
          }),
          collab.of([]), editability.of(opensWriting ? writes : reads),
        ],
      }),
    });
    setView(created);
    uploads.attach(created);
    ahead.current ??= writeAtStart ? takeHeldTyping() : '';
    if (opensWriting) {
      wantsCaret.current = false; created.focus();
      // The keys typed before the page was there come first, as typed: the early-typing buffer above keeps them with the rest.
      const typed = ahead.current, at = created.state.selection.main.head;
      if (typed) created.dispatch({ changes: { from: at, insert: typed }, selection: { anchor: at + typed.length }, userEvent: 'input.type', scrollIntoView: true });
    }
    return () => { window.clearTimeout(timer); uploads.attach(null); created.destroy(); };
    // One view for the life of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Bind the source: the view takes its text (unchanged when the read text is already it) and edits it from now on.
  const text = source?.text;
  // Uploads are anchored in the shared text by Yjs relative positions; their reference is one step of its Undo history.
  useEffect(() => { uploads.bind(text ?? null, () => source?.undo.stopCapturing()); }, [uploads, source, text]);
  // Read again whenever the page renders with other references (`revision` follows the text).
  useEditorPageFiles(view, doc.id);
  // Someone deleted the page while it was open (#941): the room closes, what this person typed stays in this tab.
  const { gone, checking } = usePageGone(project.id, doc.id, userId, shared?.accessEnded === true || local?.missing === true);
  useEffect(() => { if (gone) shared?.pageDeleted(); }, [gone, shared]);
  // The room of a new page could not be opened (or was closed) for this person: the page stops taking the text it could not keep.
  const roomRefused = writeAtStart && shared?.status === 'private';
  useEffect(() => {
    if (!view) return;
    const typed = early.current;
    if (typed) {
      const refused = roomRefused || (source instanceof SharedWiki && source.head?.canWrite === false);
      if (refused && (typed.changes || !source || !text)) {
        // The room could not be opened for writing: what was typed stays on the page, read only, beside the problem it names.
        early.current = null; setEarlyTyped(false);
        view.dispatch({ effects: editability.reconfigure([EditorView.editable.of(false), EditorState.readOnly.of(true)]) });
        return;
      }
      // A new page keeps taking input until its source can be written (#1171).
      if (!refused && (!source || !text)) return;
      if (!refused && source && !source.writable) return source.subscribe(() => { if (source.writable || source.status === 'private') setSourceTick((value) => value + 1); });
    }
    const refocus = view.hasFocus;
    early.current = null;
    // A new page whose source can be written now goes on taking input without a pause.
    const writing = !!typed && !!source?.writable;
    // What was typed before the source could take it, after what the source holds that the page was not read with.
    const mine = writing && text ? typed?.changes ?? null : null;
    let typedLate: { changes: ChangeSet; selection: EditorSelection } | null = null;
    if (typed && text && mine && !mine.empty) {
      const theirs = ChangeSet.of(difference(typed.base, text.toString()) ?? [], typed.base.length);
      typedLate = { changes: mine.map(theirs), selection: view.state.selection.map(theirs.map(mine, true)) };
    }
    view.dispatch({ effects: writing ? collab.reconfigure([]) : [collab.reconfigure([]), editability.reconfigure([EditorView.editable.of(false), EditorState.readOnly.of(true)])] });
    if (!source || !text) return;
    // Only what differs is replaced, so the caret keeps its place when a room is opened afresh.
    const change = difference(view.state.doc.toString(), text.toString());
    if (change) view.dispatch({ changes: change });
    view.dispatch({ effects: collab.reconfigure(binding(source)) });
    if (typedLate) view.dispatch({ changes: typedLate.changes, selection: typedLate.selection, userEvent: 'input', scrollIntoView: true });
    if (typed) setEarlyTyped(false);
    let scheduled = false, gone = false, editable: boolean | null = null, hadFocus = refocus;
    const update = () => {
      if (scheduled) return;
      scheduled = true;
      // y-sync can report a local transaction from inside a CodeMirror update: never reenter dispatch.
      queueMicrotask(() => {
        scheduled = false;
        if (gone) return;
        const effects: StateEffect<unknown>[] = [];
        if (editable !== source.writable) {
          // Focus the page had when it stopped taking input comes back with the input (an ended reconnect, a reopened room).
          if (!source.writable && view.hasFocus) hadFocus = true;
          editable = source.writable;
          effects.push(editability.reconfigure([EditorView.editable.of(editable), EditorState.readOnly.of(!editable)]));
        }
        if (source instanceof SharedWiki) effects.push(remoteMarks.of(marks(source)), remoteCaretsChanged.of(carets(source)));
        if (effects.length) view.dispatch({ effects });
        if (editable && (wantsCaret.current || (hadFocus && (!document.activeElement || document.activeElement === document.body)))) {
          wantsCaret.current = false; hadFocus = false; view.focus();
        }
      });
    };
    // Focus the person moved elsewhere on purpose is theirs: what the page was holding when this started (`refocus`) is handed back only when it
    // was lost with the input above, never because the next change of the text found it on the page, as it would for any change another person
    // makes (#1298).
    const left = () => { if (editable) hadFocus = false; };
    view.contentDOM.addEventListener('focusout', left);
    const unsubscribe = source.subscribe(update); update();
    return () => { gone = true; unsubscribe(); view.contentDOM.removeEventListener('focusout', left); };
  }, [view, source, text, collab, editability, sourceTick, roomRefused]);


  // What the references in the text lead to, read again when they change and when the window gets focus.
  const mentions: DocMention[] = shared?.mentions.length ? shared.mentions : doc.mentions;
  const mentionKey = mentions.map((item) => `${item.type}:${item.id}:${item.path ?? ''}`).join();
  const mentionsRef = useRef(mentions);
  useEffect(() => { mentionsRef.current = mentions; });
  const rowsRef = useRef<{ key: string; rows: Map<string, import('@flux/contracts').NativeWorkRow>; read: boolean }>({ key: '', rows: new Map(), read: false });
  const push = useCallback(() => {
    if (!view) return;
    view.dispatch({ effects: setRefData.of({ rows: rowsRef.current.rows, read: rowsRef.current.read, mentions: new Map(mentionsRef.current.map((item) => [`${item.type}:${item.id}`, item])) }) });
    // The mentions change with the shared preview; `mentionKey` says when they did.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, mentionKey]);
  const [focusTick, setFocusTick] = useState(0);
  const readTick = useRef(0);
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') setFocusTick((value) => value + 1); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  useEffect(() => {
    if (!view) return;
    const refs = workRefs(view.state.doc.toString());
    const key = refs.join();
    if (!refs.length) { rowsRef.current = { key, rows: new Map(), read: true }; push(); return; }
    if (key === rowsRef.current.key && focusTick === readTick.current && rowsRef.current.read) { push(); return; }
    readTick.current = focusTick;
    const controller = new AbortController();
    let retry = 0;
    const load = () => readReferences(project.id, refs, controller.signal).then(({ rows, sources: found }) => {
      if (controller.signal.aborted) return;
      rowsRef.current = { key, rows, read: true };
      setSources(found);
      push();
    }, () => { if (!controller.signal.aborted) retry = window.setTimeout(() => void load(), 5000); });
    // Until this read answers, nothing is called missing: a read cut short by the next change starts again.
    rowsRef.current = { key, rows: rowsRef.current.rows, read: false };
    void load();
    return () => { controller.abort(); window.clearTimeout(retry); };
  }, [view, revision, focusTick, project.id, push]);

  // The view's state is outside React: `revision` says when its text changed.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const headings = useMemo(() => (view ? headingsOf(view.state) : []), [view, revision]);
  const go = (id: string) => {
    const heading = headings.find((item) => item.id === id);
    const scroller = parent.current?.closest<HTMLElement>('.wiki-main');
    if (!heading || !view || !scroller) return;
    landing.current();
    // The page scrolls (smoothly unless motion is reduced); it lands through the editor, which draws the heading's lines before it
    // scrolls to them, so the page is not moved off them while they are drawn (WebKit, 2026-11-17).
    landing.current = scrollPage(scroller, () => {
      if (!view.dom.isConnected) return null;
      const block = view.lineBlockAt(Math.min(heading.at, view.state.doc.length));
      return scroller.scrollTop + view.documentTop + block.top - scroller.getBoundingClientRect().top - 24;
    }, () => view.dispatch({ effects: EditorView.scrollIntoView(Math.min(heading.at, view.state.doc.length), { y: 'start', yMargin: 24 }) }));
  };
  useEffect(() => () => landing.current(), []);
  // A section an answer cited (C-62) opens at its heading: the current version's address opens this page with its `#section-N` (round 15
  // new P2-4), once the text has that heading; each address lands once, so the reader's own scrolling stays theirs.
  const landed = useRef('');
  const cited = /^#section-\d{1,3}$/.test(location.hash) ? location.hash.slice(1) : '';
  useEffect(() => {
    if (!cited || landed.current === `${location.key}${cited}` || !headings.some((item) => item.id === cited) || !view || !parent.current?.closest('.wiki-main')) return;
    landed.current = `${location.key}${cited}`;
    go(cited);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cited, location.key, headings, view]);
  // Following a Show of this page (C-79, #1662): a Show of its top brings the page to its top; a heading that is no longer there (the page
  // changed since) opens the nearest one, and the page says so in one line.
  const followed = (location.state as { liveFollow?: boolean } | null)?.liveFollow === true;
  // A Show names a heading the presenter may have typed seconds ago, and this copy of the page may not have it yet (C-87, the #1720 review): it
  // waits for it, up to HEADING_WAIT_MS, and lands on the heading when it arrives; only then does the nearest heading and its line say it is gone.
  const [gaveUp, setGaveUp] = useState('');
  const waitingSince = useRef<{ key: string; at: number } | null>(null);
  useEffect(() => {
    if (!followed || !cited || !view) return undefined;
    const key = `${location.key}${cited}`;
    if (headings.some((item) => item.id === cited)) return undefined;
    if (waitingSince.current?.key !== key) waitingSince.current = { key, at: Date.now() };
    const timer = window.setTimeout(() => setGaveUp(key), Math.max(0, HEADING_WAIT_MS - (Date.now() - waitingSince.current.at)));
    return () => window.clearTimeout(timer);
  }, [followed, cited, location.key, headings, view]);
  useEffect(() => {
    const scroller = parent.current?.closest<HTMLElement>('.wiki-main');
    if (!followed || !view || !scroller || landed.current === `${location.key}${cited}`) return;
    if (cited && headings.some((item) => item.id === cited)) return;
    if (cited && gaveUp !== `${location.key}${cited}`) return;
    landed.current = `${location.key}${cited}`;
    const nearest = cited ? headings[Math.min(Number(cited.slice('section-'.length)), headings.length) - 1] : undefined;
    if (nearest) go(nearest.id);
    else { landing.current(); landing.current = scrollPage(scroller, () => 0); }
    if (cited) toast({ message: say('editing.heading.gone') });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followed, cited, location.key, headings, view, gaveUp]);

  // The heading in view is this page's place in a Show (C-79): Show this sends it, and a Show that is on moves with it. It is the last
  // heading above the upper third of the page (at its end, the last one on screen), counted as the Contents counts them (`section-N`);
  // the page not scrolled is its top (0).
  const [inView, setInView] = useState(0);
  useEffect(() => {
    const scroller = parent.current?.closest<HTMLElement>('.wiki-main');
    if (!view || !scroller) return undefined;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (!view.dom.isConnected) return;
      // Not scrolled: the top of the page, with its title, is the place (a follower opens the page as it opens for anyone).
      if (scroller.scrollTop < 8) { setInView(0); return; }
      const box = scroller.getBoundingClientRect();
      const atEnd = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      const line = atEnd ? box.bottom - 24 : box.top + scroller.clientHeight / 3;
      let found = 0;
      headings.forEach((heading, index) => {
        if (view.documentTop + view.lineBlockAt(Math.min(heading.at, view.state.doc.length)).top <= line) found = index + 1;
      });
      setInView(found);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(measure); };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    measure();
    return () => { scroller.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame); };
  }, [view, headings]);
  useRegisterLiveHere(null, { ref: { type: 'material', id: doc.id, version: doc.version, section: inView }, label: title, what: 'Wiki page' }); // i18n-skip: the live area's own word for what a person looks at, written the same way by `live/anchors.ts`

  // Someone renamed the page: its title follows the saved version, which the room names with each save (#950: no read).
  const savedVersion = shared?.head?.savedVersion ?? doc.version;
  const savedTitle = shared?.savedTitle ?? null;
  const [followedTitle, setFollowedTitle] = useState<string | null>(null);
  if (savedTitle !== null && savedTitle !== followedTitle) { setFollowedTitle(savedTitle); setTitle(savedTitle); }

  const rename = async (next: string) => {
    if (local) { await local.rename(next); setTitle(local.title); }
    else if (shared) {
      const receipt = await shared.saveVersion({ title: next });
      setTitle(receipt.savedDoc?.title ?? next);
    } else throw new Error('The page is still opening');
    revalidator.revalidate();
  };

  // History's Restore: the earlier version becomes the page again, for everyone writing here, as the next version.
  // It comes in the navigation's state (a button's action), never in an address.
  const restoreWanted = (location.state as { restore?: number } | null)?.restore;
  const [restore, setRestore] = useState<DocVersion | null>(null);
  useEffect(() => {
    if (!restoreWanted || !Number.isInteger(restoreWanted) || restoreWanted < 1) return;
    const controller = new AbortController();
    getVersion(doc.id, restoreWanted, controller.signal).then(setRestore, () => { if (!controller.signal.aborted) setError(say('editing.restore.unreadable')); });
    return () => controller.abort();
  }, [restoreWanted, doc.id]);
  const restoring = useRef<number | null>(null);
  useEffect(() => {
    if (!restore || restoring.current === restore.version || !source?.editable) return;
    restoring.current = restore.version;
    const base = docUrl(project.id, doc.id);
    const done = (message: string) => { toast({ message }); navigate(base, { replace: true, state: null }); };
    void (async () => {
      try {
        if (source instanceof LocalWiki) await source.restore(restore);
        else {
          // Only what differs is replaced (C-85 (18)): a commented passage the earlier version shares keeps its place, and its thread its marker.
          const changes = textChanges(source.text.toString(), restore.body);
          source.document.transact(() => {
            for (const change of [...changes].reverse()) {
              if (change.to > change.from) source.text.delete(change.from, change.to - change.from);
              if (change.insert) source.text.insert(change.from, change.insert);
            }
          }, 'restore');
          const receipt = await source.saveVersion({ ...(restore.title !== title ? { title: restore.title } : {}), cause: { kind: 'restore', version: restore.version } });
          if (receipt.savedDoc) setTitle(receipt.savedDoc.title);
        }
        done(say('editing.restore.done', { number: restore.version }));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : say('editing.restore.failed'));
        navigate(base, { replace: true, state: null });
      }
    })();
  }, [restore, source, source?.editable, project.id, doc.id, navigate, toast, title]);

  const insert = (ref: PickedRef | { address: string }) => {
    const slash = picker?.slash;
    setPicker(null);
    if (!view) return;
    const escape = (text: string) => text.replace(/([[\]\\])/g, '\\$1');
    const href = 'address' in ref ? ref.address.replace(/[()\s]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`) : docRef(ref.type, ref.id);
    // From the "/" menu the typed "/…" is what the link replaces, a web address typed in the picker too.
    if (slash) { replaceSlash(view, slash, `[${escape(('address' in ref ? ref.address : ref.title) || 'link')}](${href})`); view.focus(); return; }
    const range = view.state.selection.main;
    const link = `[${escape(view.state.sliceDoc(range.from, range.to).trim() || ('address' in ref ? ref.address : ref.title) || 'link')}](${href})`;
    view.dispatch({ changes: { from: range.from, to: range.to, insert: link }, selection: { anchor: range.from + link.length }, userEvent: 'input' });
    view.focus();
  };

  // What a row of the "/" menu does (C-85): its Markdown goes in at once; the page and task rows open their pickers first.
  const placeUnder = (target: EditorView, at: number, width: number) => {
    const coords = target.coordsAtPos(at);
    const box = parent.current?.getBoundingClientRect();
    return coords && box ? { top: coords.bottom - box.top + 6, left: Math.max(0, Math.min(coords.left - box.left, box.width - width)) } : { top: 0, left: 0 };
  };
  chooseRef.current = (target, row) => {
    const open = slashRows(target.state);
    if (!open) return;
    if (row.kind === 'page') { closeMenu(target); setPicker({ ...placeUnder(target, open.from, 440), slash: { from: open.from, to: open.to } }); return; }
    if (row.kind === 'task') {
      const line = target.state.doc.lineAt(open.from);
      const words = (target.state.sliceDoc(line.from, open.from) + target.state.sliceDoc(open.to, line.to)).replace(/^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?|^#{1,6}[ \t]+/, '').replace(/[*_`~]/g, '').trim();
      closeMenu(target);
      setTaskPick({ ...placeUnder(target, open.from, 440), from: open.from, to: open.to, words, busy: false, error: null });
      return;
    }
    if (row.kind === 'file') {
      // "/" and its letters go, and the system's file picker opens at that place; each file chosen goes in there on a line of its own once it is stored.
      replaceSlash(target, { from: open.from, to: open.to }, '');
      pickFilesForPage(target);
      return;
    }
    const done = insertRow(target, row.kind);
    if (done?.tableAt !== null && done?.tableAt !== undefined) writeInCell(target, done.tableAt, 1, 0);
    else target.focus();
  };
  const pickTask = async (picked: PickedTask) => {
    if (!view || !taskPick) return;
    const at = { from: taskPick.from, to: taskPick.to };
    const reference = (number: number, name: string, id: string) => `[#${number} ${name.replace(/([[\]\\])/g, '\\$1')}](${docRef('work', id)})`;
    if (picked.kind === 'task') { setTaskPick(null); replaceSlash(view, at, reference(picked.row.number, picked.row.title, picked.row.id)); view.focus(); return; }
    // A task made here is made as Create makes it (C-85): its owner is the person who makes it, and its card is posted in the space's conversation.
    setTaskPick({ ...taskPick, busy: true, error: null });
    try {
      const key = crypto.randomUUID();
      const made = await createWork(project.id, { title: picked.title, owners: [{ kind: 'human', id: me.user.id }] }, key);
      setTaskPick(null);
      // The "/" and its letters may have moved while the task was made: they are found again where the text now has them.
      const shift = view.state.sliceDoc(at.from, at.from + 1) === '/' ? at : null;
      if (shift) replaceSlash(view, shift, reference(made.number, made.title, made.id));
      else view.dispatch({ changes: { from: view.state.selection.main.head, insert: reference(made.number, made.title, made.id) }, userEvent: 'input.insert' });
      view.focus();
      toast({ message: say('editing.task.created', { number: made.number }) });
    } catch (cause) {
      setTaskPick((current) => current && { ...current, busy: false, error: cause instanceof ApiError && cause.status === 403 ? say('editing.task.cannotAdd') : say('editing.task.createFailed') });
    }
  };
  // Comments on a passage (C-85, #1648): they need the page's shared text, so a page without live editing has none.
  const commenting = mode.live && !ordinary;
  const room = commenting && shared?.text ? shared : null;
  const generation = shared?.head?.generation ?? null;
  const comments = useDocComments(project.id, doc.id, userId, commenting, generation);
  const [search, setSearch] = useSearchParams();
  const openId = commenting ? search.get('comment') : null;
  const [listOpen, setListOpen] = useState(false);
  const [fromList, setFromList] = useState(false);
  const [draft, setDraft] = useState<{ anchor: DocCommentAnchor; quote: string } | null>(null);
  const showThread = useCallback((id: string | null) => {
    setSearch((current) => {
      const next = new URLSearchParams(current);
      if (id) next.set('comment', id); else next.delete('comment');
      return next;
    }, { replace: true, preventScrollReset: true });
  }, [setSearch]);
  const openThread = useCallback((id: string, list = false) => { setDraft(null); setListOpen(false); setFromList(list); showThread(id); }, [showThread]);
  // The passages are read from the room's text (their Yjs positions) whenever the text or the threads change; between two reads they move with
  // each change. A passage whose words are all gone has no place: its thread is on removed text, also after an Undo (C-85 (17)).
  // The room's text is outside React: `revision` says when it changed.
  const { places, placedIds } = useMemo(() => {
    const list: CommentPlace[] = [];
    const found = new Set<string>();
    if (room) {
      for (const thread of comments.threads ?? []) {
        const range = passageOf(room, thread.anchor);
        if (!range) continue;
        found.add(thread.id);
        const active = thread.id === openId;
        if (thread.resolved && !active) continue;
        list.push({ id: thread.id, ...range, count: thread.messages.length, active, marker: !thread.resolved });
      }
      const drafted = draft ? passageOf(room, draft.anchor) : null;
      if (drafted) list.push({ id: 'new', ...drafted, count: 0, active: true, marker: false });
    }
    return { places: list, placedIds: found as ReadonlySet<string> };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, comments.threads, openId, draft, revision]);
  useEffect(() => { view?.dispatch({ effects: placeComments.of(places) }); }, [view, places]);
  // A click on a commented passage (with nothing selected) or on its marker opens its thread.
  useEffect(() => {
    const host = parent.current;
    if (!host || !commenting) return;
    const marker = (event: Event) => { const id = (event as CustomEvent<string>).detail; if (id && id !== 'new') openThread(id); };
    const click = (event: MouseEvent) => {
      const mark = event.target instanceof Element ? event.target.closest('.wiki-comment[data-comment]') : null;
      const id = mark?.getAttribute('data-comment');
      if (id && id !== 'new' && document.getSelection()?.isCollapsed !== false) openThread(id);
    };
    host.addEventListener(COMMENT_OPEN, marker);
    host.addEventListener('click', click);
    return () => { host.removeEventListener(COMMENT_OPEN, marker); host.removeEventListener('click', click); };
  }, [commenting, openThread]);
  const passageAt = (id: string) => {
    const thread = comments.threads?.find((item) => item.id === id);
    return room && thread ? passageOf(room, thread.anchor) : null;
  };
  const showPassage = (id: string) => {
    const range = passageAt(id);
    if (view && range) view.dispatch({ effects: EditorView.scrollIntoView(range.from, { y: 'center' }) });
  };
  // A thread the address names (a notice, a link) shows its passage once; one that is not there any more says so and closes.
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!openId || !comments.threads || shownFor.current === openId) return;
    if (!comments.threads.some((thread) => thread.id === openId)) {
      shownFor.current = openId;
      toast({ message: say('editing.comment.gone') });
      showThread(null);
      return;
    }
    if (!placedIds.has(openId) && !room) return;
    shownFor.current = openId;
    showPassage(openId);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId, comments.threads, placedIds, room]);
  // The phone bar's + at a caret (Insert, #1709): a "/" is typed there, which opens the Insert sheet; inside a word a space comes first, as "/" opens nothing there.
  const insertHere = () => {
    if (!view) return;
    const at = view.state.selection.main.head;
    if (!opensMenu(view.state, at)) view.dispatch({ changes: { from: at, insert: ' ' }, selection: { anchor: at + 1 }, userEvent: 'input.type' });
    typeSlash(view);
    view.focus();
  };
  // Comment: the selected words (without spaces at their ends) become the new thread's passage, quoted at the top of its panel.
  const comment = () => {
    if (!view || !room?.head) return;
    let { from, to } = view.state.selection.main;
    const words = view.state.sliceDoc(from, to);
    from += words.length - words.trimStart().length;
    to -= words.length - words.trimEnd().length;
    if (to <= from) return;
    const at = (index: number, assoc: number) => encode64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(room.text, index, assoc)));
    setDraft({ anchor: { generation: room.head.generation, start: at(from, 0), end: at(to, -1) }, quote: view.state.sliceDoc(from, to).slice(0, DOC_COMMENT_LIMITS.quote) });
    setListOpen(false);
    showThread(null);
  };
  const shownThread = openId ? comments.threads?.find((thread) => thread.id === openId) ?? null : null;
  const commentView: CommentView | null = draft ? { kind: 'draft', quote: draft.quote }
    : shownThread ? { kind: 'thread', thread: shownThread, removed: shownThread.removed || (!!room && !placedIds.has(shownThread.id)), fromList }
      : listOpen ? { kind: 'list' } : null;
  const closeComments = () => { setDraft(null); setListOpen(false); setFromList(false); showThread(null); };

  const people = shared ? [...new Map([...shared.peers.values()].filter((peer) => peer.actor.id !== userId).map((peer) => [peer.actor.id, { id: peer.actor.id, name: peer.actor.name }])).values()] : [];
  const docTime = Date.parse(doc.createdAt);
  const at = (time: number | null) => ago(t, new Date(time ?? docTime).toISOString(), now);
  // The row above the title stays calm while the person writes (founder check, Hubert 2026-11-17): what is typed is kept in this
  // tab from the first key, so a save that is quick never shows; "Saving…" is said only once text has waited a second with no
  // save finished. Text typed on a new page before its source could take it waits too (#1171). A problem shows at once.
  const savedAt = local?.savedAt ?? shared?.savedAt ?? null;
  const slow = useSlowSave(earlyTyped || (local ? local.saving : (shared?.pendingCount ?? 0) > 0), savedAt);
  const state = local?.conflict ? t('editing.state.conflict')
    : local?.problem ? t('editing.state.notSaved')
      : shared?.status === 'reconnecting' ? t('editing.state.reconnecting')
        : shared?.status === 'private' ? t('editing.state.private')
          : slow ? t('editing.state.saving') : t('editing.state.saved', { when: at(savedAt) });
  const legacy = useMemo(() => {
    try { const value = JSON.parse(sessionStorage.getItem(`flux:doc-edit:${userId}:${doc.id}`) ?? 'null') as { body?: string } | null; return typeof value?.body === 'string' && value.body.length <= DOC_LIMITS.body ? value.body : null; }
    catch { return null; }
  }, [userId, doc.id]);
  const privateText = shared ? shared.privateBody ?? legacy : null;
  // While the page is asked whether it was deleted, the wording for lost access is not said yet.
  const raised: Problem | null = checking ? null : shared?.problem ?? local?.problem ?? null;
  const problem = error ?? (raised ? ('key' in raised ? t(raised.key) : raised.text) : null);
  const conflict = local?.conflict ?? null;

  const notices = <>
    {problem ? <p className="doc-notice" role="alert">{problem}</p> : null}
    {local?.restored && !conflict ? <p className="doc-notice" role="status">{t('editing.notice.restored')}</p> : null}
    {conflict ? (
      <div className="doc-notice doc-conflict" role="alert">
        {/* The person's own earlier save (a tab that closed while it ran, #967) is not "theirs". */}
        {conflict.author.id === userId
          ? <p>{t('editing.conflict.ownSave', { version: conflict.version })}</p>
          : <p><Rich area="editing" k="editing.conflict.theirSave" values={{ name: conflict.author.name }} components={[<b key="name" />]} /></p>}
        <p><Rich area="editing" k="editing.conflict.keep" values={{ whose: conflict.author.id === userId ? 'own' : 'other' }}
          components={[<Link key="change" to={`${docUrl(project.id, doc.id)}/history?from=${local?.base ?? conflict.version - 1}&to=${conflict.version}`} />]} /></p>
        <Button variant="secondary" onClick={() => local?.keepMine()}>{t('editing.conflict.keepMine')}</Button>
        <Button variant="quiet" onClick={() => local?.takeTheirs()}>{t('editing.conflict.use', { whose: conflict.author.id === userId ? 'own' : 'other' })}</Button>
      </div>
    ) : null}
    {privateText ? (
      <section className="doc-notice">
        <span>{t('editing.private.available')}</span>
        <Button type="button" variant="secondary" onClick={() => setCompare(!compare)}>{t('editing.private.compare', { open: compare ? 'yes' : 'no' })}</Button>
        {compare ? <>
          <textarea ref={comparison} aria-label={t('editing.private.label')} readOnly value={privateText} />
          <p>{t('editing.private.select')}</p>
          <Button type="button" disabled={!shared?.editable} onClick={() => {
            const area = comparison.current;
            if (!area || area.selectionStart === area.selectionEnd || !view) { setError(t('editing.private.selectFirst')); return; }
            const range = view.state.selection.main;
            view.dispatch({ changes: { from: range.from, to: range.to, insert: privateText.slice(area.selectionStart, area.selectionEnd) }, userEvent: 'input' });
          }}>{t('editing.private.insert')}</Button>
          {shared?.hasPrivateArchive ? <Button type="button" variant="quiet" onClick={() => shared.discardPrivateArchive()}>{t('editing.private.discard')}</Button> : null}
        </> : null}
      </section>
    ) : null}
  </>;

  if (gone) {
    const typed = shared ? shared.inputRevision > 0 || shared.privatePending.length > 0 : !!local?.typed;
    return <PageGone projectId={project.id} projectName={project.name} title={title} mine={typed ? text?.toString() || null : null} />;
  }
  return (
    <PageFrame docId={doc.id} title={title} headings={headings} onHeading={go} rename={rename} notices={notices} onBodyClick={onClick}
      onComments={commenting ? () => { setDraft(null); setFromList(false); showThread(null); setListOpen(true); } : undefined}
      meta={<>{state}<span role="status">{people.length ? ` · ${hereToo(people)}` : ''}</span></>}
      metaData={{ 'data-live-status': shared?.status ?? (ordinary ? 'ordinary' : 'connecting'), 'data-live-pending': (shared?.pendingCount ?? (local?.dirty ? 1 : 0)) + (earlyTyped ? 1 : 0) }}
      faces={<Faces people={people} />}
      shown={{ title, body: () => view?.state.doc.toString() ?? doc.body, version: savedVersion, current: true, url: doc.url }}>
      <div ref={parent} className="doc-prose wiki-editor" data-live-wiki-editor={shared ? '' : undefined}
        data-live-generation={shared?.head?.generation} data-live-sequence={shared?.head?.sequence} data-live-command={shared?.lastLocalCommand ?? undefined}
        data-live-input-revision={shared?.inputRevision} data-live-command-revision={shared?.sealedRevision}
        data-live-command-batches={shared ? JSON.stringify(shared.sealedBatches) : undefined} />
      {placed.map(({ key, host, mark }) => createPortal(mark.kind === 'table' ? <TableMenu controls={mark.controls} />
        : mark.kind === 'code' ? <CodeBar lang={mark.lang} code={mark.code} select={mark.select} />
          : <RefMark mark={mark.kind === 'decision' ? { ...mark, source: sources.get(mark.row.id) } : mark} owners={owners} />, host, key))}
      <EditorFileMarks hosts={fileHosts} uploads={uploads} />
      {menu && view && !phone ? <InsertMenu rows={menu.rows} active={menu.row} top={menu.top} left={menu.left} onChoose={(row) => chooseRef.current(view, row)} /> : null}
      {/* On the phone the sheet takes the place of the menu; while it is open the keyboard hides, and it comes back with the caret. */}
      {view && phone ? <InsertSheet open={!!menu} onChoose={(row) => chooseRef.current(view, row)} onClose={() => closeMenu(view)} /> : null}
      {taskPick && view ? (
        <div className="wiki-picker" style={{ top: taskPick.top, left: taskPick.left }} ref={(node) => { node?.scrollIntoView({ block: 'nearest' }); }}>
          <TaskPicker projectId={project.id} lineWords={taskPick.words} busy={taskPick.busy} error={taskPick.error} onPick={(picked) => void pickTask(picked)}
            onClose={() => { setTaskPick(null); view.focus(); }} />
        </div>
      ) : null}
      {picker ? (
        <div className="wiki-picker" style={{ top: picker.top, left: picker.left }} ref={(node) => { node?.scrollIntoView({ block: 'nearest' }); }}>
          <LinkPicker projectId={project.id} workspaceId={project.workspaceId} selfId={doc.id} onPick={insert} onAddress={(address) => insert({ address })}
            onClose={() => { setPicker(null); view?.focus(); }} />
        </div>
      ) : null}
      {view ? (
        <FormatBar view={view} canFormat={!!source?.writable} canComment={!!room} hidden={!!picker || !!draft || (phone && !!commentView)} tick={revision}
          onInline={(format: InlineFormat) => applyFormat(view, toggleInline(view.state, format), source?.undo ?? null)}
          onLines={(format: LineFormat) => applyFormat(view, toggleLines(view.state, format), source?.undo ?? null)}
          onLink={() => openPicker(view)} onComment={comment} onInsert={source?.writable ? insertHere : undefined} />
      ) : null}
      <CommentPanel docId={doc.id} pageTitle={title} meId={userId} view={commentView} threads={comments.threads} placed={placedIds}
        onOpen={openThread} onList={() => { showThread(null); setListOpen(true); }} onClose={closeComments} onQuote={showPassage}
        onStart={async (body) => {
          if (!draft) return;
          const made = await startComment(doc.id, { anchor: draft.anchor, quote: draft.quote, body });
          comments.put(made);
          openThread(made.id);
        }}
        onReply={async (id, body) => { comments.put(await replyToComment(id, body)); }}
        onResolve={async (id, resolved) => { comments.put(await resolveComment(id, resolved)); }} />
    </PageFrame>
  );
}
