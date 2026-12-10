import { EditorSelection, EditorState, Facet, type SelectionRange, Prec, StateEffect, StateField, type Extension, type TransactionSpec } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import type { IconName } from '../ui/Icon.js';
import { markdownTree, stopUndoCapture } from './livePreview.js';
import { say } from './words.js';

// The "/" insert menu of a Wiki page (C-85, #1709). "/" typed at the start of a line or after a space opens it; the letters after it
// filter the rows; Enter or a click puts the row's one Markdown form in place of the "/" and its letters, in one change, so a co-editor's
// text around it is kept and one Undo gives back exactly what was typed. Esc, a filter with no match, a caret moved away or the "/"
// deleted close it and leave the typed text. The "/" and its letters are ordinary typing, which co-editors see like any typing.

export type InsertKind = 'heading' | 'subheading' | 'bullets' | 'numbers' | 'checklist' | 'table' | 'quote' | 'note' | 'warning' | 'code' | 'divider'
  | 'file' | 'task' | 'page';
export interface InsertRow { kind: InsertKind; name: string; icon: IconName; hint: string; group: 0 | 1 | 2 }

/** A row whose name is read in the language in use each time it is asked for (the "/" filter, the menu, the sheet). */
function row(kind: InsertKind, key: string, icon: IconName, hint: string, group: 0 | 1 | 2): InsertRow {
  return { kind, get name() { return say(key); }, icon, hint, group };
}

/**
 * The rows, their names, icons and Markdown hints, in the order of the computer's menu and the phone's sheet. "Image or file" is the first row
 * of the last group: it opens the system's file picker (on a phone Photos, Camera or Files) and puts `![caption](flux:file/<id>)` or
 * `[name](flux:file/<id>)` in once each file is stored (#1711, C-85).
 */
export const INSERT_ROWS: readonly InsertRow[] = [
  row('heading', 'editing.insert.heading', 'heading', '##', 0),
  row('subheading', 'editing.insert.subheading', 'subheading', '###', 0),
  row('bullets', 'editing.insert.bullets', 'list', '-', 0),
  row('numbers', 'editing.insert.numbers', 'numbers', '1.', 0),
  row('checklist', 'editing.insert.checklist', 'checklist', '[ ]', 0),
  row('table', 'editing.insert.table', 'table', '|', 1),
  row('quote', 'editing.insert.quote', 'quote', '>', 1),
  row('note', 'editing.insert.note', 'info', '> [!NOTE]', 1),
  row('warning', 'editing.insert.warning', 'warning', '> [!WARNING]', 1),
  row('code', 'editing.insert.code', 'code', '```', 1),
  row('divider', 'editing.insert.divider', 'divider', '---', 1),
  row('file', 'editing.insert.file', 'clip', '', 2),
  row('task', 'editing.insert.task', 'tasks', '', 2),
  row('page', 'editing.insert.page', 'doc', '⌘K', 2),
];

/** The rows a filter leaves: each word typed starts a word of the row's name ("/tab" leaves Table, "/num l" Numbered list). */
export function filterRows(query: string): InsertRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...INSERT_ROWS];
  return INSERT_ROWS.filter((row) => {
    const names = row.name.toLowerCase().split(/\s+/);
    return words.every((word) => names.some((name) => name.startsWith(word)));
  });
}

/** An open menu: where its "/" is, the letters typed after it, and the row chosen with the arrows. */
export interface Slash { from: number; query: string; active: number }

/** Whether "/" typed at `at` opens the menu: at the start of a line or after a space, never in a word, a code block or inline code. */
export function opensMenu(state: EditorState, at: number): boolean {
  const line = state.doc.lineAt(at);
  const before = state.doc.sliceString(Math.max(line.from, at - 1), at);
  if (before && !/[ \t]/.test(before)) return false;
  const code = (node: SyntaxNode | null): boolean => (node ? CODE.has(node.name) || code(node.parent) : false);
  const tree = markdownTree(state);
  return !code(tree.resolveInner(at, -1)) && !code(tree.resolveInner(at, 1));
}
/** Where a "/" is code, never the menu. */
const CODE = new Set(['FencedCode', 'CodeBlock', 'InlineCode', 'CodeText', 'CodeInfo', 'HTMLBlock', 'CommentBlock']);

const openSlash = StateEffect.define<number>();
const closeSlash = StateEffect.define<null>();
const moveSlash = StateEffect.define<number>();

/** The open menu, followed through every change: it closes when its "/" goes, the caret leaves its line or nothing matches. */
export const slash = StateField.define<Slash | null>({
  create: () => null,
  update(value, transaction) {
    let next = value;
    for (const effect of transaction.effects) {
      if (effect.is(openSlash)) next = { from: effect.value, query: '', active: 0 };
      else if (effect.is(closeSlash)) next = null;
    }
    // "/" typed as one key at the caret, where the menu opens: the typing itself opens it (no second transaction).
    if (!next && transaction.isUserEvent('input.type') && transaction.docChanged && transaction.startState.selection.ranges.length === 1) {
      let typed: number | null = null;
      let count = 0;
      transaction.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => { count++; if (fromA === toA && inserted.toString() === '/') typed = fromA; });
      const at = typed as number | null;
      if (count === 1 && at !== null && at === transaction.startState.selection.main.head && opensMenu(transaction.startState, at)) next = { from: at, query: '', active: 0 };
      return next;
    }
    if (!next) return null;
    const from = transaction.docChanged ? transaction.changes.mapPos(next.from, 1) : next.from;
    const doc = transaction.newDoc;
    const head = transaction.newSelection.main;
    if (doc.sliceString(from, from + 1) !== '/' || !head.empty || transaction.newSelection.ranges.length > 1 || head.head <= from
      || doc.lineAt(head.head).number !== doc.lineAt(from).number) return null;
    const query = doc.sliceString(from + 1, head.head);
    const rows = filterRows(query);
    if (!rows.length || query.length > 40) return null;
    let active = query === next.query ? next.active : 0;
    for (const effect of transaction.effects) if (effect.is(moveSlash)) active = effect.value;
    active = Math.max(0, Math.min(rows.length - 1, active));
    return from === next.from && query === next.query && active === next.active ? next : { from, query, active };
  },
});

export const slashOf = (state: EditorState) => state.field(slash, false) ?? null;
/** The rows the open menu shows, its chosen one and where its "/" and letters are. */
export function slashRows(state: EditorState) {
  const open = slashOf(state);
  if (!open) return null;
  const rows = filterRows(open.query);
  return { ...open, to: open.from + 1 + open.query.length, rows, row: rows[open.active] ?? rows[0]! };
}

/** What a chosen row does: a Markdown row is inserted here; the task and page rows open their pickers (the page provides them). */
export const insertChooser = Facet.define<(view: EditorView, row: InsertRow) => void>();

export function chooseRow(view: EditorView, row: InsertRow) {
  for (const choose of view.state.facet(insertChooser)) { choose(view, row); return true; }
  return false;
}
export function closeMenu(view: EditorView) { if (slashOf(view.state)) view.dispatch({ effects: closeSlash.of(null) }); }
/** Opens the menu (the phone bar's "+", #1710): a "/" is typed at the caret, as when the key is pressed. */
export function typeSlash(view: EditorView) {
  const range = view.state.selection.main;
  view.dispatch({ changes: { from: range.from, to: range.to, insert: '/' }, selection: { anchor: range.from + 1 }, userEvent: 'input.type' });
}

const TABLE = '| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |';
/** The Markdown of each row that is text, as one form (C-85); the caret goes where `|` stands in `caret` rows. */
export const ROW_MARKDOWN: Partial<Record<InsertKind, string>> = {
  heading: '## ', subheading: '### ', bullets: '- ', numbers: '1. ', checklist: '- [ ] ', quote: '> ',
  note: '> [!NOTE]\n> ', warning: '> [!WARNING]\n> ', code: '```text\n\n```', divider: '---\n', table: TABLE,
};
/** Rows that start a line of their own form (a prefix), and rows that are a block of lines. */
const PREFIX = new Set<InsertKind>(['heading', 'subheading', 'bullets', 'numbers', 'checklist', 'quote']);
/** Where the caret goes in a block, counted from the block's start. */
const CARET: Partial<Record<InsertKind, number>> = { note: '> [!NOTE]\n> '.length, warning: '> [!WARNING]\n> '.length, code: '```text\n'.length, divider: '---\n'.length, table: 0 };
/** Blocks that a line of text right above would join (a divider under text is the text's heading underline). */
const GAP_BEFORE = new Set<InsertKind>(['table', 'divider']);
/** Blocks that a line of text right under would join (a table's next row, a quote's lazy line). */
const GAP_AFTER = new Set<InsertKind>(['table', 'note', 'warning']);
/** A line that holds only a quote's marks and a list item's marker: the "/" is at the start of its words. */
const ONLY_MARKS = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?$/;

/**
 * The one change that puts `kind`'s Markdown in place of the "/" at `from` and its letters up to `to`, with the caret where writing goes
 * on. A row of words before the "/" starts its block on a new line; a table or a divider under a line of text gets a blank line before it,
 * a table or a callout above a line of text one after it. The rest of the line after the caret follows the block.
 */
export function insertion(state: EditorState, from: number, to: number, kind: InsertKind): { changes: { from: number; to: number; insert: string }; selection: SelectionRange; tableAt: number | null } | null {
  const markdown = ROW_MARKDOWN[kind];
  if (markdown === undefined) return null;
  const doc = state.doc;
  const line = doc.lineAt(from);
  const before = doc.sliceString(line.from, from);
  const after = doc.sliceString(to, line.to);
  // A prefix goes where the "/" is when only marks stand before it (`- `, `> `); a block when nothing does. Otherwise the row starts a new
  // line, and the spaces between the words and the "/" go.
  const inPlace = PREFIX.has(kind) ? ONLY_MARKS.test(before) : !before.trim();
  const start = inPlace ? from : from - (before.length - before.trimEnd().length);
  let lead = inPlace ? '' : '\n';
  if (PREFIX.has(kind)) return { changes: { from: start, to, insert: lead + markdown }, selection: EditorSelection.cursor(start + lead.length + markdown.length), tableAt: null };
  const above = inPlace ? (line.number > 1 ? doc.line(line.number - 1).text : '') : line.text;
  // A callout right under a quote's line would be read as more of that quote: a blank line keeps it its own.
  if ((GAP_BEFORE.has(kind) && above.trim() !== '') || ((kind === 'note' || kind === 'warning') && /^[ \t]*>/.test(above))) lead += '\n';
  const rest = after.trim() ? after.replace(/^[ \t]+/, '') : '';
  const next = line.number < doc.lines ? doc.line(line.number + 1).text : null;
  let body = markdown;
  let tail = '';
  let caret = CARET[kind] ?? markdown.length;
  if (rest) {
    // The words after the caret: a callout's or a code block's text, or a line of their own after the block.
    if (kind === 'note' || kind === 'warning' || kind === 'divider') body = markdown + rest;
    else if (kind === 'code') body = '```text\n' + rest + '\n```';
    else tail = '\n\n' + rest;
  } else if (kind === 'divider' && next !== null && !next.trim()) {
    // A divider over a blank line is its line alone; writing goes on in the blank line under it.
    body = '---';
    caret = body.length + 1;
  } else if (GAP_AFTER.has(kind) && next !== null && next.trim()) tail = '\n';
  const insert = lead + body + tail;
  const at = start + lead.length;
  return { changes: { from: start, to: rest ? line.to : to, insert }, selection: EditorSelection.cursor(at + caret), tableAt: kind === 'table' ? at : null };
}

/** Puts a Markdown row in, as one change and one Undo step; the menu closes. Returns where a new table starts, for its first cell. */
export function insertRow(view: EditorView, kind: InsertKind): { tableAt: number | null } | null {
  const open = slashRows(view.state);
  if (!open) return null;
  const spec = insertion(view.state, open.from, open.to, kind);
  if (!spec) return null;
  stopUndoCapture(view.state);
  const transaction: TransactionSpec = { changes: spec.changes, selection: spec.selection, effects: closeSlash.of(null), userEvent: 'input.insert', scrollIntoView: true };
  view.dispatch(transaction);
  stopUndoCapture(view.state);
  return { tableAt: spec.tableAt };
}

/** Replaces the "/" and its letters with `text` (a reference a picker chose), as one change and one Undo step. */
export function replaceSlash(view: EditorView, at: { from: number; to: number }, text: string) {
  stopUndoCapture(view.state);
  view.dispatch({ changes: { from: at.from, to: at.to, insert: text }, selection: { anchor: at.from + text.length }, effects: closeSlash.of(null), userEvent: 'input.insert', scrollIntoView: true });
  stopUndoCapture(view.state);
}

/** The keys of an open menu: ↑ ↓ choose, Enter (and Tab) insert, Esc closes and leaves the text. */
const menuKeys = Prec.highest(keymap.of([
  { key: 'ArrowDown', run: (view) => move(view, 1) },
  { key: 'ArrowUp', run: (view) => move(view, -1) },
  { key: 'Enter', run: (view) => { const open = slashRows(view.state); return open ? chooseRow(view, open.row) : false; } },
  { key: 'Tab', run: (view) => { const open = slashRows(view.state); return open ? chooseRow(view, open.row) : false; } },
  { key: 'Escape', run: (view) => { if (!slashOf(view.state)) return false; closeMenu(view); return true; } },
]));
function move(view: EditorView, step: number) {
  const open = slashRows(view.state);
  if (!open) return false;
  view.dispatch({ effects: moveSlash.of((open.active + step + open.rows.length) % open.rows.length) });
  return true;
}

/** The id of the menu's list and of its rows, which the page's text names while the menu is open (the focus stays in the text). */
export const MENU_ID = 'wiki-insert-menu';
export const rowId = (kind: InsertKind) => `${MENU_ID}-${kind}`;

/** "Type to filter" after a "/" that has no letters yet (board 1); the phone's sheet covers it. */
class SlashHint extends WidgetType {
  eq() { return true; }
  toDOM() { const span = document.createElement('span'); span.className = 'cm-md-slash-hint'; span.setAttribute('aria-hidden', 'true'); span.textContent = say('editing.insert.filterHint'); return span; }
  ignoreEvent() { return false; }
}
const hint = EditorView.decorations.compute([slash], (state) => {
  const open = slashOf(state);
  return open && !open.query ? Decoration.set([Decoration.widget({ widget: new SlashHint(), side: 1 }).range(open.from + 1)]) : Decoration.none;
});

/** The "/" menu's state, keys and the page text's listbox attributes. */
export function insertMenu(choose: (view: EditorView, row: InsertRow) => void): Extension {
  return [slash, menuKeys, hint, insertChooser.of(choose),
    EditorView.contentAttributes.compute([slash], (state) => {
      const open = slashRows(state);
      const attrs: Record<string, string> = open ? { 'aria-controls': MENU_ID, 'aria-expanded': 'true', 'aria-activedescendant': rowId(open.row.kind), 'aria-haspopup': 'listbox' } : {};
      return attrs;
    }),
  ];
}

/** For tests: a state with the page's parse and the menu. */
export const slashStateForTest = (doc: string, extensions: Extension = [], readOnly = false) => EditorState.create({ doc, extensions: [slash, extensions, EditorState.readOnly.of(readOnly)] });
export { openSlash as openSlashForTest };
