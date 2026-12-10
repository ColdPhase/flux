import { Autolink, Strikethrough, Table, TaskList, parser as commonMark } from '@lezer/markdown';
import { TreeFragment, type ChangedRange, type Input, type SyntaxNode, type Tree } from '@lezer/common';
import { EditorState, Facet, StateEffect, StateField, type ChangeSpec, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { DocMention, NativeWorkRow } from '@flux/contracts';
import { fencedCode, withoutOwnNumber } from '../docs/markdownDocument.js';
import { say } from './words.js';

// The Wiki page edited where it is read (#869). The text stays Markdown, the one shared Y.Text that live co-editing,
// import, export and the saved versions use; this extension only draws it as the page. Headings, emphasis, lists,
// quotes, code, rules, links and tables look as they read, and the marks that make them appear on the line (or inside
// the span) where the caret is, so they can be changed by typing. A reference to a task, decision or page is the same
// chip or card the reader shows. A checklist's box, a Note's and a Warning's head and a code block's bar (C-85) are drawn
// here too; the box ticks by changing the one character between its brackets. Nothing else here changes the text.

const markdown = commonMark.configure([Table, Strikethrough, Autolink, TaskList]);

/** Where one change ends for Undo: the page's source closes its Undo step here (`Y.UndoManager.stopCapturing`). */
export const undoStop = Facet.define<() => void>();
export function stopUndoCapture(state: EditorState) { for (const stop of state.facet(undoStop)) stop(); }

/** The editor's text as the parser reads it, without copying the whole document. */
class TextInput implements Input {
  constructor(private readonly text: Text) {}
  get length() { return this.text.length; }
  get lineChunks() { return false; }
  chunk(from: number) { return this.text.sliceString(from, Math.min(this.text.length, from + 4096)); }
  read(from: number, to: number) { return this.text.sliceString(from, to); }
}

interface Parsed { tree: Tree; fragments: readonly TreeFragment[] }
function parse(doc: Text, fragments: readonly TreeFragment[] = []): Parsed {
  const tree = markdown.parse(new TextInput(doc), fragments);
  return { tree, fragments: TreeFragment.addTree(tree) };
}
/** The Markdown tree of the text, parsed again only around a change. */
export const syntax = StateField.define<Parsed>({
  create: (state) => parse(state.doc),
  update(value, transaction) {
    if (!transaction.docChanged) return value;
    const changed: ChangedRange[] = [];
    transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => { changed.push({ fromA, toA, fromB, toB }); });
    return parse(transaction.newDoc, TreeFragment.applyChanges(value.fragments, changed));
  },
});
export const markdownTree = (state: EditorState) => state.field(syntax).tree;

export const setFocus = StateEffect.define<boolean>();
/** Marks show only while the person is writing here: an editor without focus is the page as it reads. */
const focused = StateField.define<boolean>({
  create: () => false,
  update: (value, transaction) => transaction.effects.reduce((current, effect) => (effect.is(setFocus) ? effect.value : current), value),
});

/** What the references in the text lead to: tasks and decisions as the reader sees them now, and the server's mentions. */
export interface RefData { rows: ReadonlyMap<string, NativeWorkRow>; read: boolean; mentions: ReadonlyMap<string, DocMention> }
export const setRefData = StateEffect.define<RefData>();
export const refData = StateField.define<RefData>({
  create: () => ({ rows: new Map(), read: false, mentions: new Map() }),
  update: (value, transaction) => transaction.effects.reduce((current, effect) => (effect.is(setRefData) ? effect.value : current), value),
});

/** What a table's ⋯ does (C-78): it is drawn by React too, in the place its table gives it. */
export interface TableControls { addRow(): void; addColumn(): void; writeAsMarkdown(): void }
/** A reference's chip or card is drawn by React (the reader's own marks); the widget gives it a place. */
export type RefMarkSpec = { kind: 'glyph' | 'word'; row: NativeWorkRow } | { kind: 'decision'; row: NativeWorkRow } | { kind: 'page' }
  | { kind: 'table'; controls: TableControls }
  /** A code block's bar (C-85): its language and Copy, which reads the code when pressed. */
  | { kind: 'code'; lang: string | null; code: () => string; select: () => void };
export class RefHosts {
  private hosts = new Map<HTMLElement, { key: string; mark: RefMarkSpec }>();
  private listeners = new Set<() => void>();
  private snapshot: { key: string; host: HTMLElement; mark: RefMarkSpec }[] = [];
  private next = 0;
  add(host: HTMLElement, mark: RefMarkSpec) { this.hosts.set(host, { key: `r${this.next++}`, mark }); this.emit(); }
  remove(host: HTMLElement) { if (this.hosts.delete(host)) this.emit(); }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get = () => this.snapshot;
  private emit() {
    this.snapshot = [...this.hosts].map(([host, value]) => ({ host, ...value }));
    for (const listener of this.listeners) listener();
  }
}

export const REF = /^flux:(doc|work|decision|result|message|thought|sketch)\/([0-9a-f-]{36})$/i;
const KIND_WORD: Record<string, string> = { decision: 'editing.ref.decision', work: 'editing.ref.task', doc: 'editing.ref.page', message: 'editing.ref.message', thought: 'editing.ref.thought', sketch: 'editing.ref.map' }; // i18n-skip: message keys

/** The reference's target while its line is written: the label stays text, the target reads as its kind (CW-4). */
class KindWord extends WidgetType {
  /** `word` is a message key: it is read in the language in use when the widget is drawn. */
  constructor(readonly word: string) { super(); }
  eq(other: KindWord) { return other.word === this.word; }
  toDOM() { const span = document.createElement('span'); const word = say(this.word); span.className = 'editing-ref'; span.textContent = word; span.setAttribute('aria-label', `(${word})`); return span; }
  ignoreEvent() { return false; }
}

export interface RefTarget { type: string; id: string; label: string; card: boolean }
/** A reference as the page shows it: a task chip, a page chip, a decision card, or the plain link the server would write. */
export class RefChip extends WidgetType {
  constructor(readonly target: RefTarget, readonly row: NativeWorkRow | undefined, readonly mention: DocMention | undefined, readonly missing: boolean, readonly hosts: RefHosts) { super(); }
  eq(other: RefChip) {
    return other.target.type === this.target.type && other.target.id === this.target.id && other.target.label === this.target.label && other.target.card === this.target.card
      && other.row === this.row && other.mention?.path === this.mention?.path && other.missing === this.missing;
  }
  toDOM() {
    const { type, id, label, card } = this.target;
    if (this.missing) {
      const span = document.createElement('span');
      span.className = 'doc-ref doc-ref--missing';
      span.textContent = label;
      return span;
    }
    const link = document.createElement('a');
    link.className = 'doc-ref';
    link.dataset.refType = type; link.dataset.refId = id;
    const path = this.mention?.path;
    if (path) link.href = path;
    const host = (className: string, at: 'start' | 'end', mark: RefMarkSpec) => {
      const span = document.createElement('span');
      span.className = className;
      if (at === 'start') link.prepend(span); else link.append(span);
      this.hosts.add(span, mark);
    };
    if (this.row?.kind === 'work') {
      link.classList.add('doc-task');
      // The chip says the task's `#number` itself, so a link text that starts with it (`[#14 Two drills]`) is not read twice.
      link.textContent = withoutOwnNumber(label, this.row.number);
      host('doc-task__mark', 'start', { kind: 'glyph', row: this.row });
      host('doc-task__word', 'end', { kind: 'word', row: this.row });
    } else if (this.row?.kind === 'decision' && card) {
      link.classList.add('doc-decision');
      link.setAttribute('aria-label', label);
      host('doc-decision__body', 'start', { kind: 'decision', row: this.row });
    } else if (type === 'doc') {
      link.classList.add('doc-page');
      link.textContent = label;
      host('doc-page__icon', 'start', { kind: 'page' });
    } else link.textContent = label;
    return link;
  }
  destroy(dom: HTMLElement) { for (const span of dom.querySelectorAll('span')) this.hosts.remove(span); }
  /** A click opens the reference (the page handles it); the keyboard reaches its text by moving onto its line. */
  ignoreEvent() { return true; }
}

class Bullet extends WidgetType {
  constructor(readonly ordinal: string | null) { super(); }
  eq(other: Bullet) { return other.ordinal === this.ordinal; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-md-bullet';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = this.ordinal ?? '•';
    return span;
  }
}

/** The open or done state of the checklist item on the line at `at`, and the one character that ticks it (between its brackets). */
export function taskAt(state: EditorState, at: number): { done: boolean; mark: number } | null {
  const line = state.doc.lineAt(at);
  let found: { done: boolean; mark: number } | null = null;
  state.field(syntax).tree.iterate({
    from: line.from, to: line.to,
    enter(node) {
      if (found) return false;
      if (node.name === 'TaskMarker' && state.doc.lineAt(node.from).number === line.number) {
        found = { done: /x/i.test(state.doc.sliceString(node.from + 1, node.to - 1)), mark: node.from + 1 };
        return false;
      }
      return true;
    },
  });
  return found;
}
/** Ticking a checklist item (C-85): only the character between its brackets changes, ` ` to `x` or back. */
export function tickChange(state: EditorState, at: number): ChangeSpec | null {
  const task = taskAt(state, at);
  return task ? { from: task.mark, to: task.mark + 1, insert: task.done ? ' ' : 'x' } : null;
}
/** Ticks the item on the line at `at`, as one step of Undo; never on a page that can only be read. */
export function tick(view: EditorView, at: number) {
  if (view.state.readOnly || !view.state.facet(EditorView.editable)) return false;
  const changes = tickChange(view.state, at);
  if (!changes) return false;
  stopUndoCapture(view.state);
  view.dispatch({ changes, userEvent: 'input.tick' });
  stopUndoCapture(view.state);
  return true;
}

/** A 16 × 16 line icon drawn for a widget, as the app's icons are drawn. */
function icon(size: number, stroke: number, parts: [string, Record<string, string>][]) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  for (const [name, value] of Object.entries({ width: String(size), height: String(size), viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    'stroke-width': String(stroke), 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(name, value);
  for (const [tag, attributes] of parts) {
    const part = document.createElementNS(NS, tag);
    for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
    svg.append(part);
  }
  return svg;
}

/** A checklist item's box in place of its `- [ ] ` (C-85): a checkbox named by the item's words; a click or Space ticks it. */
class CheckBox extends WidgetType {
  constructor(readonly done: boolean, readonly words: string, readonly locked: boolean) { super(); }
  eq(other: CheckBox) { return other.done === this.done && other.words === this.words && other.locked === this.locked; }
  toDOM(view: EditorView) {
    const slot = document.createElement('span');
    slot.className = 'cm-md-check-slot';
    const box = document.createElement('span');
    box.className = 'cm-md-check';
    box.setAttribute('role', 'checkbox');
    box.setAttribute('aria-checked', String(this.done));
    box.setAttribute('aria-label', this.words || say(this.done ? 'editing.check.done' : 'editing.check.notDone'));
    if (this.locked) box.setAttribute('aria-disabled', 'true');
    else box.tabIndex = 0;
    if (this.done) box.append(icon(12, 2.2, [['path', { d: 'M3.5 8.5l3 3 6-7' }]]));
    const run = () => { if (slot.isConnected) tick(view, view.posAtDOM(slot)); };
    // The press keeps the caret and the focus where they are; the click ticks.
    slot.addEventListener('mousedown', (event) => event.preventDefault());
    slot.addEventListener('click', (event) => { event.preventDefault(); run(); });
    box.addEventListener('keydown', (event) => { if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); run(); } });
    slot.append(box);
    return slot;
  }
  ignoreEvent() { return true; }
}

/** A Note's or a Warning's first line, `> [!NOTE]`, while it is not written: its icon and its word (C-85). */
class CalloutHead extends WidgetType {
  constructor(readonly kind: 'note' | 'warning') { super(); }
  eq(other: CalloutHead) { return other.kind === this.kind; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-md-callout-head';
    span.setAttribute('aria-hidden', 'true');
    // The `info` and `warning` icons of the app's set (ui/Icon.tsx).
    span.append(icon(18, 1.5, this.kind === 'note'
      ? [['circle', { cx: '8', cy: '8', r: '6' }], ['path', { d: 'M8 7.3v3.7' }], ['circle', { cx: '8', cy: '5.1', r: '.8', fill: 'currentColor', stroke: 'none' }]]
      : [['path', { d: 'M8 2.4l6.2 10.8H1.8z' }], ['path', { d: 'M8 6.6v3' }], ['circle', { cx: '8', cy: '11.4', r: '.8', fill: 'currentColor', stroke: 'none' }]]));
    const word = document.createElement('span');
    word.className = 'cm-md-callout-word';
    word.textContent = say(this.kind === 'note' ? 'editing.callout.note' : 'editing.callout.warning');
    span.append(word);
    return span;
  }
}

/** The code of the fenced block whose opening fence is at `at`, as Copy gives it: without its fences, its quote marks or its indent. */
export function codeAt(state: EditorState, at: number): string {
  let fence: SyntaxNode | null = null;
  state.field(syntax).tree.iterate({ from: at, to: at, enter(node) { if (node.name === 'FencedCode' && node.from <= at) { fence = node.node; return false; } return true; } });
  const found = fence as SyntaxNode | null;
  if (!found) return '';
  const line = state.doc.lineAt(found.from);
  return fencedCode(found, state.doc.sliceString(line.from, found.from), (from, to) => state.doc.sliceString(from, to));
}

/** A code block's bar, while its opening fence is not written: React draws its language and Copy in the place it gives (`hosts`). */
class CodeBarWidget extends WidgetType {
  constructor(readonly lang: string | null, readonly hosts: RefHosts) { super(); }
  eq(other: CodeBarWidget) { return other.lang === this.lang; }
  toDOM(view: EditorView) {
    const bar = document.createElement('span');
    bar.className = 'cm-md-codebar msg-codeblock__bar';
    const at = () => (bar.isConnected ? view.posAtDOM(bar) : -1);
    this.hosts.add(bar, { kind: 'code', lang: this.lang, code: () => (at() < 0 ? '' : codeAt(view.state, at())), select: () => {
      const from = at();
      const fence = from < 0 ? null : view.state.doc.lineAt(from);
      const end = fence && fence.number < view.state.doc.lines ? view.state.doc.line(fence.number + 1) : null;
      if (end) { view.focus(); view.dispatch({ selection: { anchor: end.from, head: Math.max(end.from, codeEnd(view.state, from)) } }); }
    } });
    return bar;
  }
  destroy(dom: HTMLElement) { this.hosts.remove(dom); }
  ignoreEvent() { return true; }
}
function codeEnd(state: EditorState, at: number) {
  let end = at;
  state.field(syntax).tree.iterate({ from: at, to: at, enter(node) { if (node.name === 'FencedCode') { end = node.node.getChildren('CodeText').pop()?.to ?? at; return false; } return true; } });
  return end;
}

class Rule extends WidgetType {
  eq() { return true; }
  toDOM() { const span = document.createElement('span'); span.className = 'cm-md-rule'; span.setAttribute('role', 'separator'); return span; }
}

/** A callout's first line (C-85): GitHub's alert marker alone on it. The other kinds (`[!TIP]`…) stay quotes. */
export const CALLOUT_LINE = /^\[!(NOTE|WARNING)\][ \t]*$/i;
/** Whether a quote is a Note or a Warning: its first block is a paragraph whose first line is the marker. */
function calloutKind(state: EditorState, quote: SyntaxNode): 'note' | 'warning' | null {
  let first = quote.firstChild;
  while (first?.name === 'QuoteMark') first = first.nextSibling;
  if (first?.name !== 'Paragraph') return null;
  const line = state.doc.lineAt(first.from);
  const kind = CALLOUT_LINE.exec(state.doc.sliceString(first.from, Math.min(line.to, first.to)))?.[1];
  return kind ? (kind.toLowerCase() as 'note' | 'warning') : null;
}

/** Whether a selection range touches [from, to] while the person writes here. */
function touches(state: EditorState, from: number, to: number) {
  if (!state.field(focused)) return false;
  return state.selection.ranges.some((range) => range.from <= to && range.to >= from);
}
function lineTouched(state: EditorState, position: number) {
  const line = state.doc.lineAt(position);
  return touches(state, line.from, line.to);
}

const HEADINGS: Record<string, number> = { ATXHeading1: 1, ATXHeading2: 2, ATXHeading3: 3, ATXHeading4: 4, ATXHeading5: 4, ATXHeading6: 4, SetextHeading1: 1, SetextHeading2: 2 };
const INLINE: Record<string, string> = { Emphasis: 'cm-md-em', StrongEmphasis: 'cm-md-strong', Strikethrough: 'cm-md-s', InlineCode: 'cm-md-code' };
const MARKS = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark']);

/** The page's drawing of the text in `ranges` (the view's visible part). */
function build(state: EditorState, ranges: readonly { from: number; to: number }[], hosts: RefHosts): { all: DecorationSet; atomic: DecorationSet } {
  const tree = state.field(syntax).tree;
  const refs = state.field(refData);
  const all: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const lineClass = (position: number, className: string, style?: string) => {
    all.push(Decoration.line({ class: className, ...(style ? { attributes: { style } } : {}) }).range(state.doc.lineAt(position).from));
  };
  const hide = (from: number, to: number) => { if (to > from) all.push(Decoration.replace({}).range(from, to)); };
  /** The first lines of the callouts drawn as their heads: their quote mark is in the head. */
  const heads = new Set<number>();
  const spaceAfter = (to: number) => (/[ \t]/.test(state.doc.sliceString(to, to + 1)) ? to + 1 : to);
  for (const { from, to } of ranges) {
    tree.iterate({
      from, to,
      enter(node) {
        const name = node.name;
        const level = HEADINGS[name];
        if (level) {
          for (let line = state.doc.lineAt(node.from); ; line = state.doc.line(line.number + 1)) {
            lineClass(line.from, `cm-md-h cm-md-h${level}`);
            if (line.to >= node.to || line.number >= state.doc.lines) break;
          }
          // The blank line after a heading is a short step, so the heading sits with its text, as the reader draws it (founder direction 2026-11-17 visual review).
          const next = state.doc.lineAt(node.to).number + 1;
          if (next <= state.doc.lines && !state.doc.line(next).text.trim()) lineClass(state.doc.line(next).from, 'cm-md-after-h');
          return true;
        }
        if (name === 'HeaderMark') {
          const parent = node.node.parent;
          if (parent?.name.startsWith('Setext')) { lineClass(node.from, 'cm-md-setext'); return false; }
          if (!lineTouched(state, node.from)) {
            // The opening marks and their space; a closing sequence with the space before it.
            if (parent && node.from === parent.from) hide(node.from, spaceAfter(node.to));
            else hide(/[ \t]/.test(state.doc.sliceString(node.from - 1, node.from)) ? node.from - 1 : node.from, node.to);
          }
          return false;
        }
        const inline = INLINE[name];
        if (inline) {
          all.push(Decoration.mark({ class: inline }).range(node.from, node.to));
          if (!touches(state, node.from, node.to)) {
            for (let child = node.node.firstChild; child; child = child.nextSibling) if (MARKS.has(child.name)) hide(child.from, child.to);
          }
          return name !== 'InlineCode';
        }
        if (name === 'Link') { link(node.node); return false; }
        if (name === 'Autolink') {
          all.push(Decoration.mark({ class: 'cm-md-link' }).range(node.from, node.to));
          if (!touches(state, node.from, node.to)) { hide(node.from, node.from + 1); hide(node.to - 1, node.to); }
          return false;
        }
        if (name === 'URL') { all.push(Decoration.mark({ class: 'cm-md-link' }).range(node.from, node.to)); return false; }
        if (name === 'Escape') { if (!touches(state, node.from, node.to)) hide(node.from, node.from + 1); return false; }
        if (name === 'Blockquote') {
          // A Note or a Warning (C-85) is its own block: its head line reads as its icon and word until the caret is on it.
          const kind = calloutKind(state, node.node);
          const head = state.doc.lineAt(node.from), end = state.doc.lineAt(node.to);
          for (let line = head; ; line = state.doc.line(line.number + 1)) {
            lineClass(line.from, kind ? `cm-md-callout cm-md-callout--${kind}${line.number === head.number ? ' cm-md-callout--first' : ''}${line.number === end.number ? ' cm-md-callout--last' : ''}` : 'cm-md-quote');
            if (line.to >= node.to || line.number >= state.doc.lines) break;
          }
          if (kind && !lineTouched(state, head.from)) { heads.add(head.from); all.push(Decoration.replace({ widget: new CalloutHead(kind) }).range(head.from, head.to)); }
          return true;
        }
        if (name === 'QuoteMark') { if (!lineTouched(state, node.from) && !heads.has(state.doc.lineAt(node.from).from)) hide(node.from, spaceAfter(node.to)); return false; }
        if (name === 'ListMark') {
          const item = node.node.parent;
          let depth = 0;
          for (let up = item; up; up = up.parent) if (up.name === 'ListItem') depth++;
          const line = state.doc.lineAt(node.from);
          const ordered = item?.parent?.name === 'OrderedList';
          // A list inside a quote (#1664) starts after the quote's `> ` marks, which hide on their own: its "•" or number takes the place
          // of the marker and the indent after those marks, so it hangs at the quote's text edge like any list at its column's.
          const before = state.doc.sliceString(line.from, node.from);
          const quoted = /^(?:[ \t]*>[ \t]?)*/.exec(before)![0].length;
          const marker = item?.getChild('Task')?.getChild('TaskMarker');
          if (marker && state.doc.lineAt(marker.from).number === line.number && /^\s*$/.test(before.slice(quoted))) {
            // A checklist item (C-85): its box stands for `- [ ] `, always, so it can be ticked while the item is written; the marks show
            // only when the caret is before its words (Home, or a step left from them), where they can be changed by typing.
            const done = /x/i.test(state.doc.sliceString(marker.from + 1, marker.to - 1));
            const start = line.from + quoted, end = spaceAfter(marker.to);
            lineClass(line.from, `cm-md-li cm-md-task${done ? ' cm-md-task--done' : ''}`, `--md-depth:${depth}`);
            const writing = state.field(focused) && state.selection.ranges.some((range) => range.from < end && range.to >= start);
            if (!writing) {
              const words = state.doc.sliceString(end, line.to).replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '').trim();
              const box = Decoration.replace({ widget: new CheckBox(done, words, state.readOnly) });
              all.push(box.range(start, end)); atomic.push(box.range(start, end));
            }
            return false;
          }
          lineClass(line.from, 'cm-md-li', `--md-depth:${depth}`);
          if (!lineTouched(state, node.from) && /^\s*$/.test(before.slice(quoted))) {
            all.push(Decoration.replace({ widget: new Bullet(ordered ? state.doc.sliceString(node.from, node.to) : null) }).range(line.from + quoted, spaceAfter(node.to)));
          }
          return false;
        }
        if (name === 'FencedCode' || name === 'CodeBlock') {
          const first = state.doc.lineAt(node.from), last = state.doc.lineAt(node.to);
          for (let number = first.number; number <= last.number; number++) {
            const line = state.doc.line(number);
            const edge = name === 'FencedCode' && (number === first.number || (number === last.number && /^\s*(`{3,}|~{3,})\s*$/.test(line.text)));
            // The fences read as the block's edges until the caret is on them; the opening one is the bar with the language and Copy (C-85).
            const quiet = edge && !lineTouched(state, line.from);
            const bar = quiet && name === 'FencedCode' && number === first.number;
            lineClass(line.from, `cm-md-pre${number === first.number ? ' cm-md-pre--first' : ''}${number === last.number ? ' cm-md-pre--last' : ''}${edge ? ' cm-md-fence' : ''}${bar ? ' cm-md-fence--bar' : quiet ? ' cm-md-fence--quiet' : ''}`);
            if (bar) {
              const info = node.node.getChild('CodeInfo');
              const lang = info ? state.doc.sliceString(info.from, info.to).trim().split(/\s+/)[0]!.slice(0, 32) || null : null;
              all.push(Decoration.replace({ widget: new CodeBarWidget(lang, hosts) }).range(line.from, line.to));
            } else if (quiet) hide(line.from, line.to);
          }
          return false;
        }
        if (name === 'HorizontalRule') {
          lineClass(node.from, 'cm-md-hr');
          if (!lineTouched(state, node.from)) all.push(Decoration.replace({ widget: new Rule() }).range(node.from, node.to));
          return false;
        }
        // A table is drawn and edited cell by cell by its own extension (tables.ts, C-78).
        if (name === 'Table') return false;
        if (name === 'HTMLBlock' || name === 'HTMLTag' || name === 'Image' || name === 'Comment' || name === 'CommentBlock') return false;
        return true;
      },
    });
  }

  function link(node: SyntaxNode) {
    const marks: SyntaxNode[] = [];
    let url: SyntaxNode | null = null;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === 'LinkMark') marks.push(child);
      else if (child.name === 'URL') url = child;
    }
    const open = marks[0], close = marks[1];
    // `[words]` with no address is its own text, brackets and all (`[!TIP]` stays as written, C-85).
    if (!open || !close || open.from !== node.from || !url) return;
    const href = url ? state.doc.sliceString(url.from, url.to) : '';
    // A page's picture or file (C-85) is drawn by its own extension (wikiFiles.ts).
    if (/^flux:file\//i.test(href)) return;
    const ref = REF.exec(href);
    const active = touches(state, node.from, node.to);
    if (ref) {
      const type = ref[1]!.toLowerCase(), id = ref[2]!.toLowerCase();
      if (active) {
        // The label is text; its target is one unit that reads as its kind.
        const target = Decoration.replace({ widget: new KindWord(cardLine(node) && type === 'decision' ? 'editing.ref.decisionCard' : KIND_WORD[type] ?? 'editing.ref.link') });
        all.push(target.range(close.to, node.to)); atomic.push(target.range(close.to, node.to));
        return;
      }
      const key = `${type}:${id}`;
      const row = refs.rows.get(key);
      const mention = refs.mentions.get(key);
      const missing = (type === 'work' || type === 'decision') ? refs.read && !row : !!mention && !mention.path;
      const label = state.doc.sliceString(open.to, close.from).replace(/\\(.)/g, '$1');
      const card = type === 'decision' && cardLine(node);
      if (card) lineClass(node.from, 'cm-md-card');
      const chip = Decoration.replace({ widget: new RefChip({ type, id, label, card }, row, mention, missing, hosts) });
      all.push(chip.range(node.from, node.to)); atomic.push(chip.range(node.from, node.to));
      return;
    }
    all.push(Decoration.mark({ class: 'cm-md-link', attributes: href ? { title: href } : {} }).range(open.to, close.from));
    if (!active) { hide(open.from, open.to); hide(close.from, node.to); }
    else all.push(Decoration.mark({ class: 'cm-md-mark' }).range(close.from, node.to));
  }
  /** A decision alone on its line is a card (F-034), as the reader draws it. */
  function cardLine(node: SyntaxNode) {
    const line = state.doc.lineAt(node.from);
    return line.text.trim() === state.doc.sliceString(node.from, node.to).trim() && node.parent?.name === 'Paragraph';
  }
  return { all: Decoration.set(all, true), atomic: Decoration.set(atomic, true) };
}

function preview(hosts: RefHosts) {
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    atomic: DecorationSet;
    constructor(view: EditorView) { ({ all: this.decorations, atomic: this.atomic } = build(view.state, view.visibleRanges, hosts)); }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged || update.startState.readOnly !== update.state.readOnly
        || update.startState.field(refData) !== update.state.field(refData) || update.startState.field(focused) !== update.state.field(focused)) {
        ({ all: this.decorations, atomic: this.atomic } = build(update.state, update.view.visibleRanges, hosts));
      }
    }
  }, {
    decorations: (plugin) => plugin.decorations,
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none),
  });
}

/**
 * The Markdown of the page drawn as the page. `hosts` receives the places of the reference chips and cards, which the
 * page fills with the reader's own marks.
 */
export function livePreview(hosts: RefHosts): Extension {
  return [
    syntax, focused, refData, preview(hosts),
    EditorView.focusChangeEffect.of((_state, focusing) => setFocus.of(focusing)),
  ];
}

/** The fields the drawing reads, and the drawing of a whole text: what the tables and the tests build on. */
export const previewFields: Extension = [syntax, focused, refData];
/** For tests: every drawing of the whole text, in order. */
export function previewDecorations(state: EditorState, hosts: RefHosts): { from: number; to: number; value: Decoration }[] {
  const found: { from: number; to: number; value: Decoration }[] = [];
  for (let cursor = build(state, [{ from: 0, to: state.doc.length }], hosts).all.iter(); cursor.value; cursor.next()) found.push({ from: cursor.from, to: cursor.to, value: cursor.value });
  return found;
}

export interface Heading { id: string; text: string; level: number; at: number }
/** The page's headings (levels 1–3), for Contents. */
export function headingsOf(state: EditorState): Heading[] {
  const found: Heading[] = [];
  const tree = state.field(syntax, false)?.tree;
  if (!tree) return found;
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    const level = HEADINGS[node.name];
    if (!level || level > 3) continue;
    let text = '';
    for (let line = state.doc.lineAt(node.from); ; line = state.doc.line(line.number + 1)) {
      const body = node.name.startsWith('Setext') && line.to >= node.to && line.from !== state.doc.lineAt(node.from).from ? '' : line.text;
      text += `${text && body ? ' ' : ''}${body}`;
      if (line.to >= node.to || line.number >= state.doc.lines) break;
    }
    text = text.replace(/^\s*#{1,6}\s*/, '').replace(/\s+#+\s*$/, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '').trim();
    if (text) found.push({ id: `section-${found.length + 1}`, text, level, at: node.from });
  }
  return found;
}

/** The `flux:` references of the text whose state the page reads: tasks and decisions. */
export function workRefs(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/\]\(flux:(work|decision)\/([0-9a-f-]{36})\)/gi)) found.add(`${match[1]!.toLowerCase()}:${match[2]!.toLowerCase()}`);
  return [...found];
}
