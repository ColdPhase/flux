import { diffWordsWithSpace } from 'diff';
import { plainOf, type MdBlock, type MdChange, type MdInline, type MdItem } from './markdownDocument.js';

// What changed between two versions of a page, as the page reads (#511 AC-1, #1663): the two versions' Markdown read as the one
// document renderer reads it (markdownDocument), and compared as that data. The top-level blocks are aligned; a block only in the
// newer version is added, one only in the older is removed. A changed block of the same kind keeps its structure and marks the words:
// added words as `ins`, removed words as `del` where they stood. Lists, quotes, callouts and tables are compared item by item and row by
// row, so one changed cell does not replace a table. Nothing of the text is ever read as markup: the result is the same plain data.

/** Above this many pairs a full alignment is too costly; the comparison falls back to remove-all, add-all. */
const MAX_PAIRS = 250_000;
/** Below this share of words in common, two blocks read better as one removed and one added. */
const MIN_COMMON = 0.3;

const keyOf = (value: unknown) => JSON.stringify(value);

/** Longest common subsequence of two key lists, as aligned operations. */
function align<T>(before: T[], after: T[], key: (item: T) => string): { kind: 'same' | 'added' | 'removed'; a?: T; b?: T }[] {
  const keysA = before.map(key);
  const keysB = after.map(key);
  const n = keysA.length;
  const m = keysB.length;
  if (n * m > MAX_PAIRS) return [...before.map((a) => ({ kind: 'removed' as const, a })), ...after.map((b) => ({ kind: 'added' as const, b }))];
  const lengths = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lengths[i]![j] = keysA[i] === keysB[j] ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const ops: { kind: 'same' | 'added' | 'removed'; a?: T; b?: T }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (keysA[i] === keysB[j]) ops.push({ kind: 'same', a: before[i++], b: after[j++] });
    else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) ops.push({ kind: 'removed', a: before[i++] });
    else ops.push({ kind: 'added', b: after[j++] });
  }
  while (i < n) ops.push({ kind: 'removed', a: before[i++] }); // i18n-skip: code, not words
  while (j < m) ops.push({ kind: 'added', b: after[j++] });
  return ops;
}

/** Pairs runs of removed and added things of the same kind in order; everything else stays marked whole. */
function pairRuns<T>(ops: { kind: 'same' | 'added' | 'removed'; a?: T; b?: T }[], same: (a: T, b: T) => boolean, mark: (item: T, kind: MdChange) => T,
  merge: (a: T, b: T) => T[]): T[] {
  const out: T[] = [];
  for (let index = 0; index < ops.length;) {
    const op = ops[index]!;
    if (op.kind === 'same') { out.push(op.b!); index++; continue; }
    const removed: T[] = [];
    const added: T[] = [];
    while (index < ops.length && ops[index]!.kind !== 'same') {
      const item = ops[index++]!;
      if (item.kind === 'removed') removed.push(item.a!); else added.push(item.b!);
    }
    let r = 0;
    for (const block of added) {
      const match = removed.findIndex((old, k) => k >= r && same(old, block));
      if (match === -1) { out.push(mark(block, 'added')); continue; }
      for (; r < match; r++) out.push(mark(removed[r]!, 'removed'));
      out.push(...merge(removed[r]!, block));
      r++;
    }
    for (; r < removed.length; r++) out.push(mark(removed[r]!, 'removed'));
  }
  return out;
}

/** A leaf of inline text: words (a string), code, or a line break; each with its place in the joined text. */
type Leaf = { node: string | { tag: 'code'; text: string } | { tag: 'br' }; text: string };
function leaves(nodes: MdInline[], out: Leaf[] = []): Leaf[] {
  for (const node of nodes) {
    if (typeof node === 'string') out.push({ node, text: node });
    else if (node.tag === 'code') out.push({ node, text: node.text });
    else if (node.tag === 'br') out.push({ node, text: '\n' });
    else leaves(node.children, out);
  }
  return out;
}

interface Change { value: string; added?: boolean; removed?: boolean }

/**
 * A run of changed words reads as one phrase: spaces between two changes join them, so "Two sensors reached the gateway" is one added
 * phrase, not five words with gaps between their marks.
 */
function phrases(changes: Change[]): Change[] {
  const out: Change[] = [];
  let run: { removed: string; added: string; space: string } | null = null;
  const close = () => {
    if (!run) return;
    if (run.removed) out.push({ value: run.removed, removed: true });
    if (run.added) out.push({ value: run.added, added: true });
    if (run.space) out.push({ value: run.space });
    run = null;
  };
  for (const change of changes) {
    if (change.added || change.removed) {
      run ??= { removed: '', added: '', space: '' };
      if (run.space) { run.removed += run.space; run.added += run.space; run.space = ''; }
      if (change.removed) run.removed += change.value; else run.added += change.value;
    } else if (run && !change.value.trim()) run.space += change.value;
    else { close(); out.push(change); }
  }
  close();
  return out;
}

/**
 * The newer inline nodes with their added words wrapped in `ins` and the removed words put back as `del` where they stood. Null when
 * the two share too little to read as one changed block.
 */
function wordMerge(before: MdInline[], after: MdInline[]): MdInline[] | null {
  const oldText = leaves(before).map((leaf) => leaf.text).join('');
  const newText = leaves(after).map((leaf) => leaf.text).join('');
  const changes = phrases(diffWordsWithSpace(oldText, newText));
  const common = changes.filter((change) => !change.added && !change.removed && change.value.trim()).reduce((total, change) => total + change.value.length, 0);
  const longest = Math.max(oldText.replace(/\s+/g, '').length, newText.replace(/\s+/g, '').length);
  if (!longest || common / longest < MIN_COMMON) return null;
  // Positions in the newer text: added ranges (without their edge spaces), and removed runs put in at an offset.
  const added: [number, number][] = [];
  const removed: { at: number; text: string }[] = [];
  let at = 0;
  for (const change of changes) {
    const text = change.value.trim();
    if (change.removed) { if (text) removed.push({ at, text }); continue; }
    if (change.added && text) {
      const lead = change.value.length - change.value.trimStart().length;
      added.push([at + lead, at + lead + text.length]);
    }
    at += change.value.length;
  }
  const total = leaves(after).length;
  let start = 0;
  let index = 0;
  const del = (text: string): MdInline => ({ tag: 'del', children: [text] });
  const rebuild = (nodes: MdInline[]): MdInline[] => {
    const out: MdInline[] = [];
    for (const node of nodes) {
      if (typeof node !== 'string' && node.tag !== 'code' && node.tag !== 'br') { out.push({ ...node, children: rebuild(node.children) }); continue; }
      const text = typeof node === 'string' ? node : node.tag === 'code' ? node.text : '\n';
      const end = start + text.length;
      const last = ++index === total;
      // A removed run at a leaf's edge belongs to the leaf that starts there, or to the last leaf.
      const owns = (offset: number) => offset >= start && (offset < end || (last && offset === end));
      const removedAt = (offset: number) => { for (const run of removed) if (run.at === offset && owns(offset)) out.push(del(run.text)); };
      if (typeof node !== 'string' && node.tag === 'br') {
        removedAt(start);
        out.push(added.some(([a, b]) => start >= a && end <= b) ? { tag: 'ins', children: [node] } : node);
        if (last) removedAt(end);
        start = end;
        continue;
      }
      const cuts = new Set<number>([start, end]);
      for (const [from, to] of added) { if (from > start && from < end) cuts.add(from); if (to > start && to < end) cuts.add(to); }
      for (const run of removed) if (owns(run.at)) cuts.add(run.at);
      const points = [...cuts].sort((a, b) => a - b);
      const piece = (part: string): MdInline => (typeof node === 'string' ? part : { tag: 'code', text: part });
      for (let k = 0; k < points.length - 1; k++) {
        const from = points[k]!;
        const to = points[k + 1]!;
        removedAt(from);
        const part = text.slice(from - start, to - start);
        if (!part) continue;
        if (added.some(([a, b]) => from >= a && to <= b)) {
          // Removed words then added words read as two phrases, not one run-on word.
          const previous = out[out.length - 1];
          if (previous && typeof previous !== 'string' && previous.tag === 'del') out.push(' ');
          out.push({ tag: 'ins', children: [piece(part)] });
        } else out.push(piece(part));
      }
      if (last) removedAt(end);
      start = end;
    }
    return out;
  };
  const result = rebuild(after);
  // Inline nodes with no text have nowhere to hold removed words: they go at the end.
  if (!total) for (const run of removed) result.push(del(run.text));
  return result;
}

const markBlock = (block: MdBlock, change: MdChange): MdBlock => ({ ...block, change });
const markItem = (item: MdItem, change: MdChange): MdItem => ({ ...item, change });

function mergeItems(before: MdItem, after: MdItem): MdItem[] {
  // A box ticked or unticked is the item once as it was and once as it is (C-85).
  if (before.task !== after.task) return [markItem(before, 'removed'), markItem(after, 'added')];
  const [a] = before.children, [b] = after.children;
  if (before.children.length === 1 && after.children.length === 1 && a?.tag === 'p' && b?.tag === 'p') {
    const words = wordMerge(a.children, b.children);
    return words ? [{ ...after, children: [{ tag: 'p', children: words }] }] : [markItem(before, 'removed'), markItem(after, 'added')];
  }
  return [{ ...after, children: diffBlocks(before.children, after.children) }];
}

function mergeCells(before: MdInline[][], after: MdInline[][]): MdInline[][] {
  return after.map((cell, index) => {
    const old = before[index] ?? [];
    if (keyOf(old) === keyOf(cell)) return cell;
    const words = wordMerge(old, cell);
    if (words) return words;
    // A cell rewritten completely: its old text struck, then its new text.
    const out: MdInline[] = [];
    if (plainOf(old)) out.push({ tag: 'del', children: [plainOf(old)] });
    if (out.length && plainOf(cell)) out.push(' ');
    if (plainOf(cell)) out.push({ tag: 'ins', children: [plainOf(cell)] });
    return out;
  });
}

/** One changed pair of blocks of the same kind: compared item by item, row by row, cell by cell or word by word. */
function merge(before: MdBlock, after: MdBlock): MdBlock[] {
  const whole = () => [markBlock(before, 'removed'), markBlock(after, 'added')];
  if ((after.tag === 'ul' || after.tag === 'ol') && before.tag === after.tag) {
    const items = pairRuns(align(before.items, after.items, keyOf), () => true, markItem, mergeItems);
    return [{ ...after, items }];
  }
  if ((after.tag === 'blockquote' && before.tag === 'blockquote') || (after.tag === 'callout' && before.tag === 'callout' && before.kind === after.kind)) {
    return [{ ...after, children: diffBlocks(before.children, after.children) }];
  }
  if (after.tag === 'table' && before.tag === 'table') {
    if (before.head.length !== after.head.length) return whole();
    type Row = { cells: MdInline[][]; change: MdChange | null };
    const rows = pairRuns<Row>(align(before.rows.map((cells) => ({ cells, change: null })), after.rows.map((cells) => ({ cells, change: null })), (row) => keyOf(row.cells)),
      () => true, (row, change) => ({ ...row, change }), (a, b) => [{ cells: mergeCells(a.cells, b.cells), change: null }]);
    const head = keyOf(before.head) === keyOf(after.head) ? after.head : mergeCells(before.head, after.head);
    return [{ ...after, head, rows: rows.map((row) => row.cells), changes: rows.map((row) => row.change) }];
  }
  if (after.tag === 'pre' && before.tag === 'pre') {
    const marked = wordMerge([before.text], [after.text]);
    return marked ? [{ ...after, marked }] : whole();
  }
  if ('children' in after && 'children' in before && after.tag !== 'callout' && after.tag !== 'blockquote' && before.tag === after.tag) {
    const words = wordMerge(before.children as MdInline[], after.children as MdInline[]);
    return words ? [{ ...after, children: words } as MdBlock] : whole();
  }
  return whole();
}

function sameKind(a: MdBlock, b: MdBlock) {
  return a.tag === b.tag && (a.tag !== 'callout' || (b.tag === 'callout' && a.kind === b.kind));
}

function diffBlocks(before: MdBlock[], after: MdBlock[]): MdBlock[] {
  return pairRuns(align(before, after, keyOf), sameKind, markBlock, merge);
}

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** All the words of a block, an item or inline nodes, as one text. */
function textOf(value: MdBlock | MdItem): string {
  if (!('tag' in value)) return value.children.map(textOf).join(' ');
  switch (value.tag) {
    case 'ul': case 'ol': return value.items.map(textOf).join(' ');
    case 'blockquote': case 'callout': return value.children.map(textOf).join(' ');
    case 'pre': return value.text;
    case 'hr': return '';
    case 'table': return [...value.head, ...value.rows.flat()].map(plainOf).join(' ');
    default: return plainOf(value.children);
  }
}

/** The words the comparison marks: inside `ins` and `del`, and in whole blocks, items and rows marked added or removed. */
function markedWords(blocks: MdBlock[]) {
  let added = 0;
  let removed = 0;
  let marks = 0;
  const inline = (nodes: MdInline[]) => {
    for (const node of nodes) {
      if (typeof node === 'string') continue;
      if (node.tag === 'ins') { marks++; added += wordCount(plainOf(node.children)); }
      else if (node.tag === 'del') { marks++; removed += wordCount(plainOf(node.children)); }
      else if (node.tag !== 'code' && node.tag !== 'br') inline(node.children);
    }
  };
  const whole = (change: MdChange | null | undefined, text: string) => {
    if (change) marks++;
    if (change === 'added') added += wordCount(text); else if (change === 'removed') removed += wordCount(text);
    return !!change;
  };
  const walk = (list: MdBlock[]) => {
    for (const block of list) {
      if (whole(block.change, textOf(block))) continue;
      switch (block.tag) {
        case 'ul': case 'ol': for (const item of block.items) if (!whole(item.change, textOf(item))) walk(item.children); break;
        case 'blockquote': case 'callout': walk(block.children); break;
        case 'pre': if (block.marked) inline(block.marked); break;
        case 'hr': break;
        case 'table':
          block.head.forEach(inline);
          block.rows.forEach((row, index) => { if (!whole(block.changes?.[index], row.map(plainOf).join(' '))) row.forEach(inline); });
          break;
        default: inline(block.children);
      }
    }
  };
  walk(blocks);
  return { added, removed, marks };
}

/** What changed between two versions' blocks, as the page reads them, with the number of words it marks added and removed. */
export function markdownDiff(before: MdBlock[], after: MdBlock[]): { blocks: MdBlock[]; changed: boolean; words: { added: number; removed: number } } {
  const blocks = diffBlocks(before, after);
  const { added, removed, marks } = markedWords(blocks);
  return { blocks, changed: marks > 0, words: { added, removed } };
}
