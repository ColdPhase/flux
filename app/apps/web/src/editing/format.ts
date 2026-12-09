import { EditorSelection, EditorState, type ChangeSpec, type Line, type TransactionSpec } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { markdownTree, previewFields } from './livePreview.js';

// The format bar's changes to a Wiki page (#1710, C-85 (12)): each press is one change of the page's Markdown, in one form each, and a pressed
// button takes off exactly the markers it put there. Pure: they read the editor's state and its Markdown tree and answer the change.

export type InlineFormat = 'bold' | 'italic' | 'strike' | 'code';
export type LineFormat = 'heading' | 'list';

const INLINE: Record<InlineFormat, { node: string; mark: string; marker: string }> = {
  bold: { node: 'StrongEmphasis', mark: 'EmphasisMark', marker: '**' },
  italic: { node: 'Emphasis', mark: 'EmphasisMark', marker: '*' },
  strike: { node: 'Strikethrough', mark: 'StrikethroughMark', marker: '~~' },
  code: { node: 'InlineCode', mark: 'CodeMark', marker: '`' },
};
const CODE_BLOCKS = new Set(['FencedCode', 'CodeBlock']);
/** What starts a line's block: a heading's, a list item's (with its box) or a quote's marker. Inline marks go after it. */
const BLOCK_PREFIX = /^\s{0,3}(?:#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d{1,9}[.)]\s+|>\s?)?/;
const HEADING = /^\s{0,3}#{1,6}\s+/;
const BULLET = /^\s{0,3}[-*+]\s+/;
const LINE_START = /^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d{1,9}[.)]\s+)?/;

export interface FormatState {
  bold: boolean; italic: boolean; strike: boolean; code: boolean; heading: boolean; list: boolean;
  /** The selection touches a code block: code is only text, so the bar has Comment only. */
  inCode: boolean;
}

interface Span { from: number; to: number }

/** The selection's words line by line: each line's part after its block marker, without spaces at its ends. */
function segments(state: EditorState, from: number, to: number): Span[] {
  const result: Span[] = [];
  for (let at = from; ;) {
    const line = state.doc.lineAt(at);
    let start = Math.max(from, line.from + (BLOCK_PREFIX.exec(line.text)?.[0].length ?? 0));
    let end = Math.min(to, line.to);
    while (start < end && /\s/.test(state.doc.sliceString(start, start + 1))) start += 1;
    while (end > start && /\s/.test(state.doc.sliceString(end - 1, end))) end -= 1;
    if (end > start) result.push({ from: start, to: end });
    if (line.to >= to || line.number === state.doc.lines) break;
    at = line.to + 1;
  }
  return result;
}

/** The nodes of one kind that share characters with `[from, to)` (or hold the caret at `from`). */
function nodesIn(state: EditorState, name: string, from: number, to: number): SyntaxNode[] {
  const found: SyntaxNode[] = [];
  markdownTree(state).iterate({
    from, to,
    enter: (ref) => { if (ref.name === name && (from === to ? ref.from < from && ref.to > from : ref.to > from && ref.from < to)) found.push(ref.node); },
  });
  return found;
}

const covers = (node: SyntaxNode, span: Span) => node.from <= span.from && node.to >= span.to;

/** A mark's own markers: its first and its last marker child. */
function markersOf(node: SyntaxNode, mark: string): Span[] {
  const marks = node.getChildren(mark);
  return marks.length >= 2 ? [marks[0]!, marks[marks.length - 1]!].map((child) => ({ from: child.from, to: child.to })) : [];
}

function touchesCode(state: EditorState, from: number, to: number) {
  let found = false;
  markdownTree(state).iterate({ from, to, enter: (ref) => { if (CODE_BLOCKS.has(ref.name) && ref.to >= from && ref.from <= to) found = true; return !found; } });
  return found;
}

function selectedLines(state: EditorState): Line[] {
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from).number, last = state.doc.lineAt(to).number;
  const lines: Line[] = [];
  for (let number = first; number <= last; number += 1) lines.push(state.doc.line(number));
  const written = lines.filter((line) => line.text.trim());
  return written.length ? written : lines.slice(0, 1);
}

function inlinePressed(state: EditorState, format: InlineFormat): boolean {
  const { from, to } = state.selection.main;
  const { node } = INLINE[format];
  if (from === to) return nodesIn(state, node, from, to).length > 0;
  const parts = segments(state, from, to);
  return parts.length > 0 && parts.every((part) => nodesIn(state, node, part.from, part.to).some((found) => covers(found, part)));
}

/** Which buttons are pressed for the selection, and whether it is in code. */
export function formatState(state: EditorState): FormatState {
  const { from, to } = state.selection.main;
  const lines = selectedLines(state);
  return {
    bold: inlinePressed(state, 'bold'), italic: inlinePressed(state, 'italic'), strike: inlinePressed(state, 'strike'), code: inlinePressed(state, 'code'),
    heading: lines.every((line) => HEADING.test(line.text)), list: lines.every((line) => BULLET.test(line.text)),
    inCode: touchesCode(state, from, to),
  };
}

/** Joins the changes that start at one place into one, so a marker put back where one was taken off is one replacement. */
function merged(changes: { from: number; to: number; insert: string }[]): ChangeSpec[] {
  const byStart = new Map<string, { from: number; to: number; insert: string }>();
  for (const change of changes) {
    const key = `${change.from}`;
    const kept = byStart.get(key);
    if (!kept) byStart.set(key, { ...change });
    else { kept.to = Math.max(kept.to, change.to); kept.insert = change.to > change.from ? kept.insert + change.insert : change.insert + kept.insert; }
  }
  return [...byStart.values()].sort((a, b) => a.from - b.from);
}

/**
 * Bold, italic, strikethrough or code over the selection. Pressed (every selected word already has it) takes off exactly its markers; otherwise
 * the words of each selected line get one pair, and marks of that kind inside or across them are joined into it. At a caret (the phone's bar)
 * a pressed mark is taken off the words around it, and otherwise an empty pair waits for the words.
 */
export function toggleInline(state: EditorState, format: InlineFormat): TransactionSpec | null {
  const { from, to } = state.selection.main;
  const spec = INLINE[format];
  const pressed = inlinePressed(state, format);
  const changes: { from: number; to: number; insert: string }[] = [];
  const taken = new Set<number>();
  const takeOff = (node: SyntaxNode) => {
    if (taken.has(node.from)) return;
    taken.add(node.from);
    for (const marker of markersOf(node, spec.mark)) changes.push({ ...marker, insert: '' });
  };
  if (from === to) {
    if (pressed) for (const node of nodesIn(state, spec.node, from, to)) takeOff(node);
    else return { changes: { from, insert: spec.marker + spec.marker }, selection: { anchor: from + spec.marker.length }, userEvent: 'input.format' };
  } else {
    const parts = segments(state, from, to);
    if (!parts.length) return null;
    for (const part of parts) {
      const nodes = nodesIn(state, spec.node, part.from, part.to);
      if (pressed) { takeOff(nodes.find((node) => covers(node, part))!); continue; }
      let start = part.from, end = part.to;
      for (const node of nodes) { start = Math.min(start, node.from); end = Math.max(end, node.to); takeOff(node); }
      changes.push({ from: start, to: start, insert: spec.marker }, { from: end, to: end, insert: spec.marker });
    }
  }
  const set = state.changes(merged(changes));
  const range = from === to ? EditorSelection.cursor(set.mapPos(from, 1)) : EditorSelection.range(set.mapPos(from, 1), set.mapPos(to, -1));
  return { changes: set, selection: EditorSelection.create([range]), userEvent: 'input.format' };
}

/**
 * Heading or list over the selected lines (or the caret's line). Pressed (every line already is one) turns them back into text; otherwise each
 * line becomes `## ` or `- `, in place of the heading or list marker it had.
 */
export function toggleLines(state: EditorState, format: LineFormat): TransactionSpec {
  const lines = selectedLines(state);
  const own = format === 'heading' ? HEADING : BULLET;
  const pressed = lines.every((line) => own.test(line.text));
  const changes = lines.map((line) => {
    if (pressed) return { from: line.from, to: line.from + own.exec(line.text)![0].length, insert: '' };
    // A heading takes the place of a list marker, and a list item keeps its own marker when it has one (a numbered or a checked one too).
    if (format === 'list' && /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s+/.test(line.text)) return null;
    return { from: line.from, to: line.from + (LINE_START.exec(line.text)?.[0].length ?? 0), insert: format === 'heading' ? '## ' : '- ' };
  }).filter((change): change is { from: number; to: number; insert: string } => change !== null);
  const set = state.changes(changes);
  const { anchor, head } = state.selection.main;
  return { changes: set, selection: EditorSelection.single(set.mapPos(anchor, 1), set.mapPos(head, 1)), userEvent: 'input.format' };
}

/** The unit tests' page (no browser): its text with the Markdown tree and a selection, and the state one press makes of it. */
export const pageForTest = (doc: string, anchor: number, head = anchor) =>
  EditorState.create({ doc, selection: EditorSelection.single(anchor, head), extensions: [previewFields] });
export const pressForTest = (state: EditorState, change: TransactionSpec | null) => (change ? state.update(change).state : null);
