import type { SyntaxNode } from '@lezer/common';
import { Annotation, EditorSelection, EditorState, Facet, Prec, StateEffect, StateField, Transaction, type ChangeSpec, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, drawSelection, keymap, runScopeHandlers, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { say } from './words.js';
import { REF, RefChip, RefHosts, previewFields, refData, syntax, type RefData, type RefTarget, type TableControls } from './livePreview.js';

// A Wiki table is edited where it is read, cell by cell (C-78, #1666; its cells' marks drawn, #1646). The page's text stays the plain GFM table
// that agents, export, history and search read: a cell is written in a small editor of its own whose every change is the same change to the
// cell's characters in the shared text, so a co-editor's change in another cell (or the same one) merges, undo is the page's, and nothing
// else of the table is rewritten. The table never turns into its source under a click; ⋯ › Edit as Markdown shows the source until the
// caret leaves the table.

type Align = '' | 'left' | 'right' | 'center';
/** A cell of the text: what it holds (`from`–`to`, without the spaces around it) between its pipes (`inner`). */
interface Cell { from: number; to: number; inner: readonly [number, number]; node: SyntaxNode | null }
interface Row { from: number; to: number; cells: Cell[]; closed: boolean; prefix: string }
interface Table { from: number; to: number; rows: Row[]; align: Align[]; columns: number; delimiter: { from: number; to: number; closed: boolean } }

/** A change this extension made (a cell's typing, a new row): the guards below let it through. */
const own = Annotation.define<boolean>();

function readRow(doc: Text, node: SyntaxNode): Row {
  const pipes: number[] = [];
  const cells = new Map<number, SyntaxNode>();
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'TableDelimiter') pipes.push(child.from);
    else if (child.name === 'TableCell') cells.set(child.from, child);
  }
  const line = doc.lineAt(node.from);
  const leading = pipes[0] === node.from;
  const closed = pipes.length > (leading ? 1 : 0) && !/\S/.test(doc.sliceString(pipes[pipes.length - 1]! + 1, line.to));
  const inner: [number, number][] = [];
  let start = leading ? node.from + 1 : node.from;
  for (const pipe of pipes) {
    if (leading && pipe === node.from) continue;
    inner.push([start, pipe]);
    start = pipe + 1;
  }
  if (!closed) inner.push([start, line.to]);
  return {
    from: line.from, to: line.to, closed, prefix: doc.sliceString(line.from, node.from),
    cells: inner.map(([a, b]) => {
      const text = doc.sliceString(a, b);
      const lead = text.length - text.trimStart().length;
      if (lead === text.length) return { from: a + Math.min(1, b - a), to: a + Math.min(1, b - a), inner: [a, b], node: null };
      const from = a + lead, to = b - (text.length - text.trimEnd().length);
      let node: SyntaxNode | null = null;
      for (const [at, cell] of cells) if (at >= a && at < b) node = cell;
      return { from, to, inner: [a, b], node };
    }),
  };
}

function readTable(doc: Text, node: SyntaxNode): Table {
  const rows: Row[] = [];
  let align: Align[] = [];
  let delimiter = { from: 0, to: 0, closed: true };
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'TableHeader' || child.name === 'TableRow') rows.push(readRow(doc, child));
    else if (child.name === 'TableDelimiter') {
      const text = doc.sliceString(child.from, child.to);
      const line = doc.lineAt(child.from);
      delimiter = { from: line.from, to: line.to, closed: /\|\s*$/.test(text) };
      align = text.split('|').map((part) => part.trim()).filter(Boolean)
        .map((part) => (part.startsWith(':') && part.endsWith(':') ? 'center' : part.endsWith(':') ? 'right' : part.startsWith(':') ? 'left' : ''));
    }
  }
  return { from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to, rows, align, columns: rows[0]?.cells.length ?? 0, delimiter };
}

const read = new WeakMap<Text, Table[]>();
/** The tables of the text, read once per version of it. */
function tablesOf(state: EditorState): Table[] {
  let found = read.get(state.doc);
  if (!found) {
    const tables: Table[] = [];
    state.field(syntax).tree.iterate({
      enter(node) {
        if (node.name === 'Table') { tables.push(readTable(state.doc, node.node)); return false; }
        return node.name === 'Document' || node.name === 'Blockquote' || node.name === 'ListItem' || node.name.endsWith('List');
      },
    });
    read.set(state.doc, found = tables);
  }
  return found;
}
const tableAt = (state: EditorState, at: number) => tablesOf(state).find((table) => table.from <= at && at <= table.to) ?? null;
function place(table: Table, at: number): { row: number; column: number } | null {
  for (let row = 0; row < table.rows.length; row++) {
    const cells = table.rows[row]!.cells;
    for (let column = 0; column < cells.length; column++) if (cells[column]!.inner[0] <= at && at <= cells[column]!.inner[1]) return { row, column };
  }
  return null;
}

/** The cell being written: its characters in the text. */
interface Writing { from: number; to: number }
const setWriting = StateEffect.define<Writing | null>();
/** The written range follows the text; a co-editor's characters at its edges inside the same cell join it, and a cell that is gone ends it. */
function settle(state: EditorState, from: number, to: number): Writing | null {
  const table = tableAt(state, from);
  const at = table && place(table, from);
  const cell = at ? table.rows[at.row]!.cells[at.column]! : null;
  if (!cell || to > cell.inner[1]) return null;
  return cell.from === cell.to && !state.doc.sliceString(cell.inner[0], cell.inner[1]).trim() ? { from, to } : { from: Math.min(from, cell.from), to: Math.max(to, cell.to) };
}
const writing = StateField.define<Writing | null>({
  create: () => null,
  update(value, transaction) {
    if (value && transaction.docChanged) value = settle(transaction.state, transaction.changes.mapPos(value.from, -1), transaction.changes.mapPos(value.to, 1));
    for (const effect of transaction.effects) if (effect.is(setWriting)) value = effect.value;
    return value && transaction.state.facet(EditorView.editable) ? value : null;
  },
});

/** Tables shown as their Markdown (⋯ › Edit as Markdown), by where they start, until the caret leaves them. */
const setSource = StateEffect.define<number>();
const source = StateField.define<readonly number[]>({
  create: () => [],
  update(value, transaction) {
    let next = transaction.docChanged ? value.map((at) => transaction.changes.mapPos(at, 1)) : value;
    for (const effect of transaction.effects) if (effect.is(setSource)) next = [...next, effect.value];
    if (!next.length) return value.length ? next : value;
    const head = transaction.state.selection.main.head;
    next = next.filter((at) => { const table = tableAt(transaction.state, at); return !!table && table.from <= head && head <= table.to; });
    return next.length === value.length && next.every((at, index) => at === value[index]) ? value : next;
  },
});
const asSource = (state: EditorState, table: Table) => state.field(source).some((at) => table.from <= at && at <= table.to);
/** The tables drawn as tables: their text is changed only cell by cell. */
const drawnTables = (state: EditorState) => tablesOf(state).filter((table) => !asSource(state, table));

const hostsFacet = Facet.define<RefHosts, RefHosts | null>({ combine: (values) => values[0] ?? null });

// ——— The drawing of a cell's marks: the same marks as a line of the page (#1646), never the text of the marks.

type Part = { text: string; at: number } | { tag: 'strong' | 'em' | 's' | 'code'; parts: Part[] } | { link: string; parts: Part[] } | { ref: RefTarget };
const TAGS: Record<string, 'strong' | 'em' | 's'> = { StrongEmphasis: 'strong', Emphasis: 'em', Strikethrough: 's' };
const CLASSES = { strong: 'cm-md-strong', em: 'cm-md-em', s: 'cm-md-s', code: 'cm-md-code' } as const;
const SAFE_LINK = /^(https?:\/\/|mailto:|\/(?!\/)|#)/i;

function partsOf(doc: Text, node: SyntaxNode | null, from: number, to: number): Part[] {
  const out: Part[] = [];
  let at = from;
  const text = (a: number, b: number) => { if (b > a) out.push({ text: doc.sliceString(a, b), at: a }); };
  for (let child = node?.firstChild ?? null; child; child = child.nextSibling) {
    if (child.to <= from || child.from >= to) continue;
    text(at, child.from);
    at = child.to;
    const marks: SyntaxNode[] = [];
    for (let mark = child.firstChild; mark; mark = mark.nextSibling) if (/Mark$/.test(mark.name)) marks.push(mark);
    const tag = TAGS[child.name];
    if (tag && marks.length >= 2) out.push({ tag, parts: partsOf(doc, child, marks[0]!.to, marks[marks.length - 1]!.from) });
    else if (child.name === 'InlineCode' && marks.length >= 2) out.push({ tag: 'code', parts: codeParts(doc, marks[0]!.to, marks[marks.length - 1]!.from) });
    else if (child.name === 'Link' && marks.length >= 2 && marks[0]!.from === child.from) {
      const url = child.getChild('URL');
      const href = url ? doc.sliceString(url.from, url.to) : '';
      const label = partsOf(doc, child, marks[0]!.to, marks[1]!.from);
      const ref = REF.exec(href);
      if (ref) out.push({ ref: { type: ref[1]!.toLowerCase(), id: ref[2]!.toLowerCase(), label: doc.sliceString(marks[0]!.to, marks[1]!.from).replace(/\\(.)/g, '$1'), card: false } });
      else if (SAFE_LINK.test(href)) out.push({ link: href, parts: label });
      else out.push(...label);
    } else if (child.name === 'Autolink' || child.name === 'URL') {
      const inner = child.name === 'Autolink' ? doc.sliceString(child.from + 1, child.to - 1) : doc.sliceString(child.from, child.to);
      out.push(SAFE_LINK.test(inner) ? { link: inner, parts: [{ text: inner, at: child.name === 'Autolink' ? child.from + 1 : child.from }] } : { text: doc.sliceString(child.from, child.to), at: child.from });
    } else if (child.name === 'Escape') out.push({ text: doc.sliceString(child.from + 1, child.to), at: child.from + 1 });
    else text(child.from, child.to);
  }
  text(at, to);
  return out;
}

/** A cell's code as the reader shows it: a `|` in it is written `\|` (GFM) and read as `|`; each piece keeps where it is in the text. */
function codeParts(doc: Text, from: number, to: number): Part[] {
  const parts: Part[] = [];
  let at = from;
  for (const match of doc.sliceString(from, to).matchAll(/\\\|/g)) {
    const pipe = from + match.index;
    if (pipe > at) parts.push({ text: doc.sliceString(at, pipe), at });
    parts.push({ text: '|', at: pipe + 1 });
    at = pipe + 2;
  }
  if (to > at) parts.push({ text: doc.sliceString(at, to), at });
  return parts;
}

/** Where each drawn text of a cell starts in the cell's own text, so a click puts the caret where it was pressed. */
const sourceAt = new WeakMap<Node, number>();
function drawParts(parts: Part[], parent: HTMLElement, cellFrom: number, refs: RefData, hosts: RefHosts) {
  for (const part of parts) {
    if ('text' in part) { const node = document.createTextNode(part.text); sourceAt.set(node, part.at - cellFrom); parent.append(node); }
    else if ('tag' in part) { const element = document.createElement(part.tag); element.className = CLASSES[part.tag]; drawParts(part.parts, element, cellFrom, refs, hosts); parent.append(element); }
    else if ('link' in part) { const element = document.createElement('span'); element.className = 'cm-md-link'; element.title = part.link; drawParts(part.parts, element, cellFrom, refs, hosts); parent.append(element); }
    else {
      const { type, id } = part.ref;
      const key = `${type}:${id}`;
      const row = refs.rows.get(key), mention = refs.mentions.get(key);
      const missing = type === 'work' || type === 'decision' ? refs.read && !row : !!mention && !mention.path;
      parent.append(new RefChip(part.ref, row, mention, missing, hosts).toDOM());
    }
  }
}
/** The chips' places inside an element leave the page with it. */
function release(element: Element, hosts: RefHosts) { for (const span of element.querySelectorAll('span')) hosts.remove(span); }

// ——— The table as drawn.

interface CellView { source: string; from: number; parts: Part[] }
interface TableView { key: string; rows: CellView[][]; align: Align[]; columns: number }
function viewOf(doc: Text, table: Table): TableView {
  const rows = table.rows.map((row) => Array.from({ length: table.columns }, (_, column): CellView => {
    const cell = row.cells[column];
    return cell ? { source: doc.sliceString(cell.from, cell.to), from: cell.from, parts: partsOf(doc, cell.node, cell.from, cell.to) } : { source: '', from: row.to, parts: [] };
  }));
  return { key: JSON.stringify([rows.map((cells) => cells.map((cell) => cell.source)), table.align]), rows, align: table.align, columns: table.columns };
}

const drawnCells = new WeakMap<HTMLElement, { source: string; refs: RefData }>();
const menuHosts = new WeakMap<HTMLElement, HTMLElement>();

class TableWidget extends WidgetType {
  constructor(readonly table: TableView, readonly at: { row: number; column: number } | null, readonly editable: boolean, readonly refs: RefData, readonly hosts: RefHosts) { super(); }
  eq(other: TableWidget) {
    return other.table.key === this.table.key && other.at?.row === this.at?.row && other.at?.column === this.at?.column
      && other.editable === this.editable && other.refs === this.refs && other.hosts === this.hosts;
  }
  get estimatedHeight() { return 12 + this.table.rows.length * 46; }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-table';
    // Not part of the page's editable text: the cell's own editor is the editable place inside it.
    wrap.contentEditable = 'false';
    const region = document.createElement('div');
    region.className = 'doc-table cm-md-table-card';
    region.setAttribute('role', 'region');
    region.setAttribute('aria-label', say('editing.table.region'));
    region.tabIndex = 0;
    region.append(document.createElement('table'));
    wrap.append(region);
    listen(view, wrap, region);
    this.fill(view, wrap);
    return wrap;
  }
  updateDOM(dom: HTMLElement, view: EditorView) { this.fill(view, dom); return true; }
  /** The table takes its own clicks and keys: a click writes in a cell, a drag selects text to copy. */
  ignoreEvent() { return true; }
  destroy(dom: HTMLElement) {
    release(dom, this.hosts);
    const menu = menuHosts.get(dom);
    if (menu) this.hosts.remove(menu);
  }

  private fill(view: EditorView, wrap: HTMLElement) {
    const table = wrap.querySelector('table')!;
    const head = table.tHead ?? table.createTHead();
    const body = table.tBodies[0] ?? table.createTBody();
    const editor = view.plugin(cellEditors)?.editor ?? null;
    const focused = !!editor?.hasFocus;
    this.table.rows.forEach((cells, index) => this.row(index === 0 ? head : body, index === 0 ? 0 : index - 1, cells, index, editor));
    while (head.rows.length > 1) { release(head.rows[1]!, this.hosts); head.deleteRow(1); }
    while (body.rows.length > this.table.rows.length - 1) { release(body.rows[body.rows.length - 1]!, this.hosts); body.deleteRow(-1); }
    // The cell's editor moved with its row (a row added above it): it keeps the keyboard.
    if (focused && editor && !editor.hasFocus) editor.focus();
    let menu = menuHosts.get(wrap);
    if (this.editable && !menu) {
      menu = document.createElement('span');
      menu.className = 'cm-md-table__menu';
      wrap.append(menu);
      menuHosts.set(wrap, menu);
      this.hosts.add(menu, { kind: 'table', controls: controls(view, wrap) });
    } else if (!this.editable && menu) {
      this.hosts.remove(menu);
      menu.remove();
      menuHosts.delete(wrap);
    }
    wrap.classList.toggle('cm-md-table--menu', this.editable);
  }

  private row(section: HTMLTableSectionElement, index: number, cells: CellView[], row: number, editor: EditorView | null) {
    const line = section.rows[index] ?? section.insertRow();
    const tag = row === 0 ? 'TH' : 'TD';
    cells.forEach((cell, column) => {
      let element = line.cells[column];
      if (!element || element.tagName !== tag) {
        const made = document.createElement(tag.toLowerCase()) as HTMLTableCellElement;
        if (element) { release(element, this.hosts); element.replaceWith(made); } else line.append(made);
        element = made;
      }
      element.style.textAlign = this.table.align[column] ?? '';
      element.dataset.row = String(row);
      element.dataset.column = String(column);
      const active = this.at?.row === row && this.at.column === column && editor;
      if (active) {
        if (editor.dom.parentElement !== element) { release(element, this.hosts); element.replaceChildren(editor.dom); }
        element.classList.add('cm-md-cell--writing');
        drawnCells.delete(element);
        return;
      }
      element.classList.remove('cm-md-cell--writing');
      const drawn = drawnCells.get(element);
      if (drawn && drawn.source === cell.source && drawn.refs === this.refs && !(editor && element.contains(editor.dom))) return;
      release(element, this.hosts);
      element.replaceChildren();
      drawParts(cell.parts, element, cell.from, this.refs, this.hosts);
      drawnCells.set(element, { source: cell.source, refs: this.refs });
    });
    while (line.cells.length > cells.length) { release(line.cells[line.cells.length - 1]!, this.hosts); line.deleteCell(-1); }
  }
}

const drawn = StateField.define<DecorationSet>({
  create: (state) => draw(state),
  update(value, transaction) {
    const { startState: before, state } = transaction;
    if (transaction.docChanged || transaction.reconfigured || before.field(writing) !== state.field(writing) || before.field(source) !== state.field(source)
      || before.field(refData, false) !== state.field(refData, false)) return draw(state);
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
const NO_REFS: RefData = { rows: new Map(), read: false, mentions: new Map() };
function draw(state: EditorState): DecorationSet {
  const found: Range<Decoration>[] = [];
  const hosts = state.facet(hostsFacet) ?? new RefHosts();
  const editable = state.facet(EditorView.editable);
  const refs = state.field(refData, false) ?? NO_REFS;
  const cell = state.field(writing);
  for (const table of tablesOf(state)) {
    if (asSource(state, table)) {
      // Edit as Markdown: the table is its monospace text while the caret is in it.
      for (let line = state.doc.lineAt(table.from); ; line = state.doc.line(line.number + 1)) {
        found.push(Decoration.line({ class: 'cm-md-table-source' }).range(line.from));
        if (line.to >= table.to || line.number >= state.doc.lines) break;
      }
      continue;
    }
    const at = cell && cell.from >= table.from && cell.to <= table.to ? place(table, cell.from) : null;
    found.push(Decoration.replace({ widget: new TableWidget(viewOf(state.doc, table), at, editable, refs, hosts), block: true }).range(table.from, table.to));
  }
  return Decoration.set(found, true);
}

// ——— Writing in a cell.

/** Lines as one line: each line break, with the spaces around it and any empty lines, is one space (WebKit pasted `\r\n` with a space of
 * its own, "three  four", #1715 review). */
function flatten(text: string): string {
  const lines = text.split(/\r\n?|\n/);
  if (lines.length === 1) return text;
  const last = lines.length - 1;
  return lines.map((line, index) => { const start = index ? line.trimStart() : line; return index < last ? start.trimEnd() : start; })
    .filter((line, index) => line || index === 0 || index === last).join(' ');
}

/** A cell holds one line of a row: a line break becomes a space and a `|` is written escaped, so the row keeps its columns. */
const oneLine = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged) return transaction;
  let changed = false;
  const specs: ChangeSpec[] = [];
  transaction.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    const text = inserted.toString();
    const before = transaction.startState.doc.sliceString(Math.max(0, from - 1), from);
    const clean = flatten(text).replace(/(\\*)\|/g, (whole, slashes: string, offset: number) =>
      ((slashes.length + (offset === 0 && before === '\\' ? 1 : 0)) % 2 ? whole : `${slashes}\\|`));
    if (clean !== text) changed = true;
    specs.push({ from, to, insert: clean });
  });
  if (!changed) return transaction;
  const changes = transaction.startState.changes(specs);
  return { changes, selection: transaction.startState.selection.map(changes, 1), userEvent: transaction.annotation(Transaction.userEvent) ?? 'input', scrollIntoView: true };
});

function wrapWith(mark: string) {
  return (editor: EditorView) => {
    const range = editor.state.selection.main;
    editor.dispatch({ changes: [{ from: range.from, insert: mark }, { from: range.to, insert: mark }],
      selection: range.empty ? { anchor: range.from + mark.length } : { anchor: range.from + mark.length, head: range.to + mark.length }, userEvent: 'input' });
    return true;
  };
}

/**
 * The start or the end of the cell, and Select all, come from the cell's state: the browser's own Ctrl+End and Ctrl+A left the cell's
 * editor for the page around it (its caret landed in another cell or under the table).
 */
function cellBoundary(end: boolean, extend: boolean) {
  return (editor: EditorView) => {
    const at = end ? editor.state.doc.length : 0;
    editor.dispatch({ selection: extend ? EditorSelection.range(editor.state.selection.main.anchor, at) : EditorSelection.cursor(at), userEvent: 'select' });
    return true;
  };
}
function selectCell(editor: EditorView) {
  editor.dispatch({ selection: EditorSelection.range(0, editor.state.doc.length), userEvent: 'select' });
  return true;
}
/** Nothing lies past the cell's edge for a deletion or a selection made by the keyboard: the key does nothing there (else the browser's). */
function atEdge(editor: EditorView, direction: 1 | -1, selecting = false) {
  const range = editor.state.selection.main;
  return range.head === (direction < 0 ? 0 : editor.state.doc.length) && (selecting || range.empty);
}
function extendVertically(editor: EditorView, direction: 1 | -1) {
  const range = editor.state.selection.main;
  let head = editor.moveVertically(range, direction > 0).head;
  if (head === range.head) head = direction < 0 ? 0 : editor.state.doc.length;
  editor.dispatch({ selection: EditorSelection.range(range.anchor, head), userEvent: 'select' });
  return true;
}
function deleteWord(editor: EditorView, direction: 1 | -1) {
  const range = editor.state.selection.main;
  const end = range.empty ? editor.moveByGroup(range, direction > 0).head : direction < 0 ? range.to : range.from;
  const [from, to] = range.empty ? [Math.min(end, range.head), Math.max(end, range.head)] : [range.from, range.to];
  if (to > from) editor.dispatch({ changes: { from, to }, selection: { anchor: from }, userEvent: direction < 0 ? 'delete.backward' : 'delete.forward' }); // i18n-skip: code, not words
  return true;
}

/** The one change that turns `before` into `after`. */
function difference(before: string, after: string) {
  let from = 0;
  while (from < before.length && from < after.length && before.charCodeAt(from) === after.charCodeAt(from)) from++;
  let endBefore = before.length, endAfter = after.length;
  while (endBefore > from && endAfter > from && before.charCodeAt(endBefore - 1) === after.charCodeAt(endAfter - 1)) { endBefore--; endAfter--; }
  return { from, to: endBefore, insert: after.slice(from, endAfter) };
}

/** The editor of the cell being written: one at a time, inside its cell. */
class CellEditors {
  editor: EditorView | null = null;
  private quiet = false;
  constructor(readonly view: EditorView) {}

  update(update: ViewUpdate) {
    const cell = update.state.field(writing);
    if (!cell) { this.close(); return; }
    const text = update.state.doc.sliceString(cell.from, cell.to);
    const opened = update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(setWriting) && effect.value));
    if (opened || !this.editor) this.open(text, Math.max(0, Math.min(text.length, update.state.selection.main.head - cell.from)));
    else if (this.editor.state.doc.toString() !== text) this.take(text);
  }
  destroy() { this.close(); }

  private open(text: string, caret: number) {
    this.close(false);
    const table = tableAt(this.view.state, this.view.state.field(writing)!.from);
    const at = table && place(table, this.view.state.field(writing)!.from);
    const heading = table && at ? this.view.state.doc.sliceString(table.rows[0]!.cells[at.column]?.from ?? 0, table.rows[0]!.cells[at.column]?.to ?? 0).replace(/[*_`~\\]/g, '').trim() : '';
    const column = heading || say('editing.table.column', { number: (at?.column ?? 0) + 1 });
    const label = at ? say(at.row ? 'editing.table.cellRow' : 'editing.table.cellHeading', { column, row: at.row }) : say('editing.table.cell');
    const editor = new EditorView({
      state: EditorState.create({ doc: text, selection: { anchor: caret }, extensions: this.extensions(label) }),
      dispatchTransactions: (transactions, target) => this.written(transactions, target),
    });
    editor.contentDOM.addEventListener('focusout', () => {
      // The person went elsewhere (not a move of the cell, which keeps the keyboard): the cell reads as the page again.
      window.setTimeout(() => {
        if (this.editor !== editor || editor.hasFocus || !document.hasFocus() || !this.view.dom.isConnected) return;
        if (this.view.state.field(writing)) this.view.dispatch({ effects: setWriting.of(null), annotations: own.of(true) });
      }, 0);
    });
    this.editor = editor;
    // The cell is drawn with its editor at the end of this update; the keyboard goes to it then.
    queueMicrotask(() => { if (this.editor === editor && editor.dom.isConnected && !editor.hasFocus) editor.focus(); });
  }
  /** The cell reads as the page again; the keyboard it had goes back to the page (after this update, which may not be interrupted). */
  private close(keyboardBack = true) {
    const editor = this.editor;
    this.editor = null;
    if (!editor) return;
    const keyboard = editor.hasFocus;
    editor.destroy();
    if (keyboard && keyboardBack) queueMicrotask(() => { if (!this.editor && this.view.dom.isConnected && (!document.activeElement || document.activeElement === document.body)) this.view.focus(); });
  }
  /** Text that reached the cell from elsewhere (a co-editor, undo) or that the page refused: the editor shows the page's. */
  private take(text: string) {
    const editor = this.editor!;
    this.quiet = true;
    try { editor.dispatch({ changes: difference(editor.state.doc.toString(), text), annotations: Transaction.addToHistory.of(false) }); } finally { this.quiet = false; }
  }
  /** A change in the cell's editor is the same change to the cell's characters in the page, with the caret in the same place. */
  private written(transactions: readonly Transaction[], editor: EditorView) {
    editor.update(transactions);
    if (this.quiet || this.editor !== editor) return;
    for (const transaction of transactions) {
      if (!transaction.docChanged && !transaction.selection) continue;
      const cell = this.view.state.field(writing);
      if (!cell) return;
      const changes: ChangeSpec[] = [];
      transaction.changes.iterChanges((from, to, _fromB, _toB, inserted) => changes.push({ from: cell.from + from, to: cell.from + to, insert: inserted.toString() }));
      // A cell that ends in a backslash right before its pipe (a compact table, `|a\|b|`) would escape the pipe and lose a column: a
      // space goes between them, which the table does not show (#1715 review).
      if (transaction.docChanged && /(^|[^\\])(\\\\)*\\$/.test(transaction.state.doc.toString()) && this.view.state.doc.sliceString(cell.to, cell.to + 1) === '|') changes.push({ from: cell.to, insert: ' ' });
      const range = transaction.state.selection.main;
      this.view.dispatch({ changes, selection: EditorSelection.range(cell.from + range.anchor, cell.from + range.head), annotations: own.of(true),
        userEvent: transaction.annotation(Transaction.userEvent) ?? (transaction.docChanged ? 'input' : 'select') });
    }
    const cell = this.view.state.field(writing);
    if (cell && this.editor === editor) { const text = this.view.state.doc.sliceString(cell.from, cell.to); if (text !== editor.state.doc.toString()) this.take(text); }
  }

  private extensions(label: string): Extension {
    const outer = this.view;
    return [
      EditorView.lineWrapping, drawSelection(), oneLine,
      EditorView.editable.of(true),
      EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'true' }),
      Prec.highest(keymap.of([
        { key: 'Tab', run: () => this.step(1), shift: () => this.step(-1) },
        { key: 'Enter', run: () => this.nextRow() },
        { key: 'Escape', run: () => this.leave(1) },
        { key: 'ArrowUp', run: (editor) => this.vertical(editor, -1), shift: (editor) => extendVertically(editor, -1) },
        { key: 'ArrowDown', run: (editor) => this.vertical(editor, 1), shift: (editor) => extendVertically(editor, 1) },
        { key: 'ArrowLeft', run: (editor) => this.across(editor, -1), shift: (editor) => atEdge(editor, -1, true) },
        { key: 'ArrowRight', run: (editor) => this.across(editor, 1), shift: (editor) => atEdge(editor, 1, true) },
        { key: 'Mod-ArrowLeft', mac: 'Alt-ArrowLeft', run: (editor) => this.byWord(editor, -1, false), shift: (editor) => this.byWord(editor, -1, true) },
        { key: 'Mod-ArrowRight', mac: 'Alt-ArrowRight', run: (editor) => this.byWord(editor, 1, false), shift: (editor) => this.byWord(editor, 1, true) },
        { key: 'Mod-Backspace', mac: 'Alt-Backspace', run: (editor) => deleteWord(editor, -1) },
        { key: 'Mod-Delete', mac: 'Alt-Delete', run: (editor) => deleteWord(editor, 1) },
        { key: 'Backspace', run: (editor) => atEdge(editor, -1) },
        { key: 'Delete', run: (editor) => atEdge(editor, 1) },
        { key: 'Mod-b', run: wrapWith('**') }, { key: 'Mod-i', run: wrapWith('*') },
        { key: 'Mod-Home', mac: 'Cmd-ArrowUp', run: cellBoundary(false, false), shift: cellBoundary(false, true) },
        { key: 'Mod-End', mac: 'Cmd-ArrowDown', run: cellBoundary(true, false), shift: cellBoundary(true, true) },
        { key: 'Mod-a', run: selectCell },
      ])),
      // Undo, redo and the link picker are the page's: one history for the whole page.
      EditorView.domEventHandlers({
        keydown: (event) => {
          if (!(event.metaKey || event.ctrlKey) || !/^[zyk]$/i.test(event.key)) return false;
          if (runScopeHandlers(outer, event, 'editor')) { event.preventDefault(); return true; }
          return false;
        },
        beforeinput: (event) => {
          if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false;
          event.preventDefault();
          outer.contentDOM.dispatchEvent(new InputEvent('beforeinput', { inputType: event.inputType, bubbles: true, cancelable: true }));
          return true;
        },
      }),
    ];
  }

  private where() {
    const cell = this.view.state.field(writing);
    const table = cell && tableAt(this.view.state, cell.from);
    const at = table && cell && place(table, cell.from);
    return table && at ? { table, ...at } : null;
  }
  /** Tab and Shift+Tab: the next or the previous cell, row by row; Tab in the last cell adds a row. */
  private step(direction: 1 | -1) {
    const here = this.where();
    if (!here) return false;
    const { table, row, column } = here;
    const next = row * table.columns + column + direction;
    if (next < 0) return true;
    if (next >= table.rows.length * table.columns) { addRow(this.view, table); return true; }
    goTo(this.view, Math.floor(next / table.columns), next % table.columns, direction > 0 ? 'start' : 'end');
    return true;
  }
  /** Enter: the same column of the next row; in the last row, a new row. */
  private nextRow() {
    const here = this.where();
    if (!here) return false;
    if (here.row + 1 >= here.table.rows.length) addRow(this.view, here.table, here.column);
    else goTo(this.view, here.row + 1, here.column, 'end');
    return true;
  }
  private vertical(editor: EditorView, direction: 1 | -1) {
    const range = editor.state.selection.main;
    const here = this.where();
    if (!range.empty || !here) return false;
    const edge = editor.coordsAtPos(direction < 0 ? 0 : editor.state.doc.length), now = editor.coordsAtPos(range.head);
    if (edge && now && Math.abs(edge.top - now.top) > 2) return false;
    const row = here.row + direction;
    if (row < 0 || row >= here.table.rows.length) return this.leave(direction);
    goTo(this.view, row, here.column, direction > 0 ? 'start' : 'end');
    return true;
  }
  /** A word to the left or the right; past the cell's edge it is the next cell, as an arrow is. */
  private byWord(editor: EditorView, direction: 1 | -1, extend: boolean) {
    const range = editor.state.selection.main;
    if (range.empty && range.head === (direction < 0 ? 0 : editor.state.doc.length)) return extend || this.across(editor, direction) || true;
    const head = editor.moveByGroup(range, direction > 0).head;
    editor.dispatch({ selection: extend ? EditorSelection.range(range.anchor, head) : EditorSelection.cursor(head), userEvent: 'select' });
    return true;
  }
  private across(editor: EditorView, direction: 1 | -1) {
    const range = editor.state.selection.main;
    if (!range.empty || range.head !== (direction < 0 ? 0 : editor.state.doc.length)) return false;
    const here = this.where();
    if (!here) return false;
    const next = here.row * here.table.columns + here.column + direction;
    if (next < 0 || next >= here.table.rows.length * here.table.columns) return this.leave(direction);
    goTo(this.view, Math.floor(next / here.table.columns), next % here.table.columns, direction > 0 ? 'start' : 'end');
    return true;
  }
  /** Out of the table, onto the line before or after it; a table at the edge of the page gets a line there. */
  leave(direction: 1 | -1) {
    const here = this.where();
    if (!here) return false;
    const { table } = here;
    const doc = this.view.state.doc;
    const spec = direction < 0
      ? (table.from > 0 ? { selection: { anchor: table.from - 1 } } : { changes: { from: 0, insert: '\n' }, selection: { anchor: 0 } })
      : (table.to < doc.length ? { selection: { anchor: table.to + 1 } } : { changes: { from: table.to, insert: '\n' }, selection: { anchor: table.to + 1 } });
    this.view.dispatch({ ...spec, effects: setWriting.of(null), annotations: own.of(true), userEvent: 'changes' in spec ? 'input' : 'select', scrollIntoView: true });
    this.view.focus();
    return true;
  }
}
const cellEditors = ViewPlugin.fromClass(CellEditors);

/** Start writing in a cell; a cell the row does not have yet (a short row) is given to it first, empty. */
function goTo(view: EditorView, row: number, column: number, caret: 'start' | 'end' | number, table = tableAt(view.state, view.state.field(writing)?.from ?? -1)) {
  if (!table || !view.state.facet(EditorView.editable)) return;
  const line = table.rows[row];
  if (!line || column >= table.columns) return;
  if (column >= line.cells.length) {
    view.dispatch({ changes: { from: line.to, insert: `${line.closed ? '' : ' |'}${'  |'.repeat(column - line.cells.length + 1)}` }, annotations: own.of(true), userEvent: 'input' });
    table = tableAt(view.state, line.from);
    if (!table) return;
  }
  const cell = table.rows[row]!.cells[column]!;
  const anchor = caret === 'start' ? cell.from : caret === 'end' ? cell.to : Math.min(cell.to, cell.from + caret);
  view.dispatch({ effects: setWriting.of({ from: cell.from, to: cell.to }), selection: { anchor }, annotations: own.of(true), userEvent: 'select' });
}

/** A new empty row at the end of the table, and the caret in it. */
function addRow(view: EditorView, table: Table, column = 0) {
  const last = table.rows[table.rows.length - 1]!;
  view.dispatch({ changes: { from: table.to, insert: `\n${last.prefix}|${'  |'.repeat(table.columns)}` }, annotations: own.of(true), userEvent: 'input' });
  const grown = tableAt(view.state, table.from);
  if (grown) goTo(view, grown.rows.length - 1, Math.min(column, grown.columns - 1), 'start', grown);
}
/** A new empty column at the right end of every row, and the caret in its heading. */
function addColumn(view: EditorView, table: Table) {
  const changes: ChangeSpec[] = table.rows.map((row, index) => ({
    from: row.to, insert: `${row.closed ? '' : ' |'}${'  |'.repeat(index === 0 ? 1 : table.columns + 1 - Math.min(row.cells.length, table.columns))}`,
  }));
  changes.push({ from: table.delimiter.to, insert: `${table.delimiter.closed ? '' : ' |'} --- |` });
  view.dispatch({ changes, annotations: own.of(true), userEvent: 'input' });
  const grown = tableAt(view.state, table.from);
  if (grown) goTo(view, 0, grown.columns - 1, 'start', grown);
}

/** What the table's ⋯ does, for the table that is at this place of the page when it is pressed. */
function controls(view: EditorView, wrap: HTMLElement): TableControls {
  const table = () => (wrap.isConnected ? tableAt(view.state, view.posAtDOM(wrap)) : null);
  return {
    addRow: () => { const found = table(); if (found) addRow(view, found); },
    addColumn: () => { const found = table(); if (found) addColumn(view, found); },
    writeAsMarkdown: () => {
      const found = table();
      if (!found) return;
      view.dispatch({ effects: [setWriting.of(null), setSource.of(found.from)], selection: { anchor: found.rows[0]!.cells[0]?.from ?? found.from }, annotations: own.of(true), userEvent: 'select', scrollIntoView: true });
      view.focus();
    },
  };
}

/** Where in its cell's text a press landed, from the drawn text under the pointer; the end of the cell when it is not over text. */
function caretFromPoint(cell: HTMLElement, x: number, y: number): number | null {
  const doc = cell.ownerDocument as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
  let node: Node | null = null, offset = 0;
  if (doc.caretPositionFromPoint) { const found = doc.caretPositionFromPoint(x, y); if (found) { node = found.offsetNode; offset = found.offset; } }
  else if (doc.caretRangeFromPoint) { const found = doc.caretRangeFromPoint(x, y); if (found) { node = found.startContainer; offset = found.startOffset; } }
  const start = node && cell.contains(node) ? sourceAt.get(node) : undefined;
  return start === undefined ? null : start + offset;
}

function listen(view: EditorView, wrap: HTMLElement, region: HTMLElement) {
  const writable = () => view.state.facet(EditorView.editable);
  region.addEventListener('click', (event) => {
    const target = event.target as Element;
    const cell = target.closest<HTMLElement>('td, th');
    // A chip opens what it names; the cell being written takes its own clicks.
    if (!writable() || !cell || !region.contains(cell) || target.closest('a.doc-ref, .cm-md-cell--writing')) return;
    // A drag that selected text is reading, not writing: the text stays selected to copy.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && region.contains(selection.anchorNode)) return;
    const table = tableAt(view.state, view.posAtDOM(wrap));
    if (!table) return;
    goTo(view, Number(cell.dataset.row), Number(cell.dataset.column), caretFromPoint(cell, event.clientX, event.clientY) ?? 'end', table);
  });
  region.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.target !== region || !writable()) return;
    event.preventDefault();
    const table = tableAt(view.state, view.posAtDOM(wrap));
    if (table) goTo(view, 0, 0, 'end', table);
  });
}

/**
 * The table's text is changed only through its cells (and its ⋯): a change from the page that would reach into a drawn table keeps to its
 * edge, so typing, Backspace or a paste at its border never merges a line into a row. A change that takes the whole table goes as asked.
 */
const guard = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged || transaction.annotation(own) || !(transaction.isUserEvent('input') || transaction.isUserEvent('delete') || transaction.isUserEvent('move'))) return transaction;
  const tables = drawnTables(transaction.startState);
  if (!tables.length) return transaction;
  const cell = transaction.startState.field(writing);
  // From a caret (nothing selected), a change never takes a whole table: that is the browser removing the drawn table as one character.
  const caret = transaction.startState.selection.ranges.every((range) => range.empty);
  let touched = false;
  const kept: ChangeSpec[] = [];
  transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    let from = fromA, to = toA;
    for (const table of tables) {
      if (to < table.from || from > table.to || (!caret && from <= table.from && to >= table.to)) continue;
      // The cell being written (the link picker's insertion lands there).
      if (cell && cell.from <= from && to <= cell.to) continue;
      touched = true;
      if (from < table.from) to = Math.max(from, table.from - 1);
      if (to > table.to) from = Math.max(from, Math.min(to, table.to + 1));
      if (from >= table.from && to <= table.to) { from = -1; break; }
    }
    if (from >= 0) kept.push({ from, to, insert: inserted });
  });
  return touched ? { changes: kept, userEvent: transaction.annotation(Transaction.userEvent) ?? 'input', scrollIntoView: transaction.scrollIntoView } : transaction;
});

/** The blank line right under a drawn table that `at` is on, if it is one. */
function blankUnder(state: EditorState, at: number, tables = drawnTables(state)) {
  const line = state.doc.lineAt(at);
  return !line.text.trim() && tables.some((table) => table.to + 1 === line.from) ? line : null;
}

/**
 * Words typed on the blank line right under a drawn table start a paragraph of their own: a blank line stays between them and the table.
 * In GFM a line right under a table is one more row of it, so without it the first letter became a row and the caret (inside the table
 * now) went on in its first cell (review of #1715: ArrowDown, Esc or a click under a table, then typing). An IME's composition is never
 * changed under it: its line is made ready at the key that starts it (`beforeComposing`).
 */
const apart = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged || transaction.annotation(own) || !transaction.isUserEvent('input') || transaction.isUserEvent('input.type.compose')) return transaction;
  const { startState } = transaction;
  const tables = drawnTables(startState);
  if (!tables.length) return transaction;
  const opened = new Set<number>();
  const specs: ChangeSpec[] = [];
  transaction.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    const line = blankUnder(startState, from, tables);
    if (line && /^[^\n]/.test(inserted.toString()) && to <= line.to && !opened.has(line.from)) {
      opened.add(line.from);
      specs.push({ from: line.from, insert: '\n' });
    }
    specs.push({ from, to, insert: inserted });
  });
  if (!opened.size) return transaction;
  const changes = startState.changes(specs);
  return { changes, selection: startState.selection.map(changes, 1), userEvent: transaction.annotation(Transaction.userEvent) ?? 'input', scrollIntoView: true };
});
/** The key that starts an IME's composition (229) on the blank line under a table: the blank line is kept and the words go on the next one. */
const beforeComposing = EditorView.domEventHandlers({
  keydown(event, view) {
    const range = view.state.selection.main;
    if (event.keyCode !== 229 || view.composing || !range.empty || view.state.selection.ranges.length > 1 || !view.state.facet(EditorView.editable)) return false;
    const line = blankUnder(view.state, range.head);
    if (line) view.dispatch({ changes: { from: line.from, insert: '\n' }, selection: { anchor: line.from + 1 + (range.head - line.from) }, userEvent: 'input' });
    return false;
  },
});

/** A caret that moves into a drawn table goes into its first cell (from above) or its last (from below), and writes there. */
const enter = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.selection || transaction.annotation(own) || !(transaction.isUserEvent('select') || transaction.isUserEvent('input') || transaction.isUserEvent('delete'))) return transaction;
  const range = transaction.newSelection.main;
  if (!range.empty || transaction.newSelection.ranges.length > 1) return transaction;
  const { state } = transaction;
  if (!state.facet(EditorView.editable) || state.field(writing)) return transaction;
  const table = drawnTables(state).find((found) => found.from <= range.head && range.head <= found.to);
  if (!table) return transaction;
  const before = transaction.changes.mapPos(transaction.startState.selection.main.head);
  const back = range.head === table.to && (range.head < before || transaction.isUserEvent('select.pointer'));
  const row = back ? table.rows[table.rows.length - 1]! : table.rows[0]!;
  const cell = back ? row.cells[Math.min(row.cells.length, table.columns) - 1] : row.cells[0];
  if (!cell) return transaction;
  return [transaction, { effects: setWriting.of({ from: cell.from, to: cell.to }), selection: { anchor: back ? cell.to : cell.from }, annotations: own.of(true), sequential: true }];
});

/** ArrowDown on the last line above a table, or ArrowUp on the first line below it, goes into its first or last row. */
function into(direction: 1 | -1) {
  return (view: EditorView) => {
    const range = view.state.selection.main;
    if (!range.empty || !view.state.facet(EditorView.editable)) return false;
    const line = view.state.doc.lineAt(range.head);
    const number = line.number + direction;
    if (number < 1 || number > view.state.doc.lines) return false;
    const next = view.state.doc.line(number);
    const table = drawnTables(view.state).find((found) => (direction > 0 ? found.from === next.from : found.to === next.to));
    if (!table) return false;
    const moved = view.moveVertically(range, direction > 0);
    if (moved.head >= line.from && moved.head <= line.to && moved.head !== range.head) return false;
    goTo(view, direction > 0 ? 0 : table.rows.length - 1, 0, direction > 0 ? 'start' : 'end', table);
    return true;
  };
}

/**
 * Backspace at the start of the line after a table, or Delete at the end of the line before it, goes into the table's nearest cell: the
 * line never joins a row (a line right after a table would read as one more row).
 */
function besideTable(direction: 1 | -1) {
  return (view: EditorView) => {
    const range = view.state.selection.main;
    if (!range.empty || view.state.selection.ranges.length > 1 || !view.state.facet(EditorView.editable)) return false;
    const table = drawnTables(view.state).find((found) => (direction < 0 ? found.to + 1 === range.head : found.from - 1 === range.head));
    if (!table) return false;
    if (direction < 0) { const row = table.rows.length - 1; goTo(view, row, Math.max(0, Math.min(table.rows[row]!.cells.length, table.columns) - 1), 'end', table); }
    else goTo(view, 0, 0, 'start', table);
    return true;
  };
}

/** Puts the caret in a cell of the table that starts at `at` (a table just inserted from "/", C-85: its first empty cell). */
export function writeInCell(view: EditorView, at: number, row: number, column: number) {
  const table = tableAt(view.state, at);
  if (table) goTo(view, row, column, 'start', table);
}

/** Whether the person is writing in one of this page's table cells (their caret is shown to the others then too). */
export const writingInCell = (view: EditorView) => !!view.plugin(cellEditors)?.editor?.hasFocus;

/** The page's tables, drawn and edited cell by cell. `hosts` receives the places of their ⋯ and of the chips in their cells. */
export function tableEditing(hosts: RefHosts): Extension {
  // Transaction filters run from the last to the first: `apart` sees the typing before `enter` could take its caret into the table.
  return [hostsFacet.of(hosts), writing, source, drawn, cellEditors, guard, enter, apart, beforeComposing, keymap.of([
    { key: 'ArrowDown', run: into(1) }, { key: 'ArrowUp', run: into(-1) }, { key: 'Backspace', run: besideTable(-1) }, { key: 'Delete', run: besideTable(1) },
  ])];
}

/** For tests: a page's state with the Wiki's drawing and, unless asked not to, its tables written cell by cell; no view. */
export const pageStateForTest = (doc: string, tables = true) => EditorState.create({ doc, extensions: tables ? [previewFields, tableEditing(new RefHosts())] : previewFields });

/** For tests: the tables of a text as the editor reads them, each cell's text and where it is. */
export function tablesForTest(state: EditorState) {
  return tablesOf(state).map((table) => ({ from: table.from, to: table.to, columns: table.columns, align: table.align,
    rows: table.rows.map((row) => row.cells.map((cell) => ({ text: state.doc.sliceString(cell.from, cell.to), from: cell.from, to: cell.to }))) }));
}
export { flatten as flattenForTest };
