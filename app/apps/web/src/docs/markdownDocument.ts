import { Autolink, Strikethrough, Table, TaskList, parser as commonMark } from '@lezer/markdown';
import type { SyntaxNode } from '@lezer/common';

// A Markdown document as plain data (#1663, C-60): headings, paragraphs, emphasis, strikethrough, code, lists and task lists, quotes,
// rules, tables and links, read with the Wiki page's own parser and dialect (@lezer/markdown with its tables, strikethrough and
// addresses; task lists too, which files written elsewhere carry). It returns only the nodes below and their text, so what it returns
// is all a renderer can draw: no tag or attribute of the text reaches the page. Raw HTML is its own text, an image is a link to it (no
// picture is fetched), and only http(s) and mailto addresses are links. A line break is a line, as the Wiki keeps it. A bracket that
// links nowhere (`[note]`, `[[Page]]`) is the text typed, and one whose reference the text defines (`[map][1]`, `[1]: https://…`) is that link.
// A task's description is read here too (C-81), so it is bounded: past MD_MAX_DEPTH levels of quotes, lists, marks and links the rest is
// its text as typed, because 20,000 characters of `>` or `- ` nest thousands deep and reading or drawing each level runs out of stack.

export type MdInline = string
  | { tag: 'strong' | 'em' | 's'; children: MdInline[] }
  | { tag: 'code'; text: string }
  | { tag: 'a'; href: string; children: MdInline[] }
  | { tag: 'br' };
export type MdAlign = 'left' | 'center' | 'right' | null;
export type MdBlock =
  | { tag: 'p'; children: MdInline[] }
  | { tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'; children: MdInline[] }
  | { tag: 'ul'; items: MdItem[] }
  | { tag: 'ol'; start: number; items: MdItem[] }
  | { tag: 'blockquote'; children: MdBlock[] }
  | { tag: 'pre'; lang: string | null; text: string }
  | { tag: 'hr' }
  | { tag: 'table'; align: MdAlign[]; head: MdInline[][]; rows: MdInline[][][] };
/** A list item: its blocks, and its box when it is a task (`- [ ]`, `- [x]`). */
export interface MdItem { task: boolean | null; children: MdBlock[] }

const parser = commonMark.configure([Table, Strikethrough, Autolink, TaskList]);
/** How many quotes, lists, marks and links inside one another are read as such; deeper, the rest is the text as typed. */
export const MD_MAX_DEPTH = 16;
/** A reference's label as CommonMark matches it: case and runs of spaces do not count. */
const referenceKey = (label: string) => label.replace(/^\[|\]$/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
const SAFE = /^(https?:\/\/|mailto:)/i;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–' };

/** Only an http(s) or mailto address is a link; a bare `www.` address is read as https. */
function safeHref(raw: string): string | null {
  const href = raw.trim().replace(/^<|>$/g, '');
  if (/^www\./i.test(href)) return `https://${href}`;
  return SAFE.test(href) ? href : null;
}

function entity(raw: string): string {
  const numeric = /^&#(x[0-9a-f]{1,6}|[0-9]{1,7});$/i.exec(raw);
  if (numeric) {
    const code = numeric[1]![0]!.toLowerCase() === 'x' ? parseInt(numeric[1]!.slice(1), 16) : Number(numeric[1]);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '�';
  }
  return ENTITIES[raw.slice(1, -1)] ?? raw;
}

/** Plain text pieces joined: adjacent strings become one, so the data stays small. */
function push(out: MdInline[], part: MdInline) {
  if (typeof part === 'string' && typeof out[out.length - 1] === 'string') out[out.length - 1] = (out[out.length - 1] as string) + part;
  else if (part !== '') out.push(part);
}

class Reader {
  /** How many quotes, lists, marks and links the reader is inside now. */
  private depth = 0;
  constructor(readonly text: string, readonly references: ReadonlyMap<string, string>) {}
  slice(from: number, to: number) { return this.text.slice(from, to); }

  /** One level further in; at MD_MAX_DEPTH the callers take the rest as text. */
  nested<T>(read: () => T): T {
    this.depth += 1;
    try { return read(); } finally { this.depth -= 1; }
  }
  get tooDeep() { return this.depth >= MD_MAX_DEPTH; }

  /** The text as typed between `from` and `to`, with its lines. */
  raw(from: number, to: number): MdInline[] {
    const out: MdInline[] = [];
    this.gap(out, from, to, { value: true });
    trimEnd(out);
    return out;
  }

  /** Text between nodes: a line break is a line, and a continuation line's indentation and quote marks are not words. */
  gap(out: MdInline[], from: number, to: number, lineStart: { value: boolean }) {
    const lines = this.slice(from, to).split('\n');
    lines.forEach((line, index) => {
      if (index > 0) { trimEnd(out); push(out, { tag: 'br' }); lineStart.value = true; }
      const text = lineStart.value ? line.replace(/^[ \t]+/, '') : line;
      if (text) { push(out, text); lineStart.value = false; }
    });
  }

  /** The inline content of `node` between `from` and `to`, its marks left out. */
  inline(node: SyntaxNode, from = node.from, to = node.to): MdInline[] {
    const out: MdInline[] = [];
    const lineStart = { value: true };
    let at = from;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.to <= from || child.from >= to) continue;
      if (child.from > at) this.gap(out, at, child.from, lineStart);
      at = Math.max(at, child.to);
      if (child.name === 'QuoteMark') { lineStart.value = true; continue; }
      this.one(out, child);
      lineStart.value = false;
    }
    if (at < to) this.gap(out, at, to, lineStart);
    trimEnd(out);
    if (typeof out[0] === 'string') { out[0] = out[0].replace(/^[ \t]+/, ''); if (!out[0]) out.shift(); }
    return out;
  }

  one(out: MdInline[], node: SyntaxNode) {
    switch (node.name) {
      case 'StrongEmphasis': case 'Emphasis': case 'Strikethrough': {
        if (this.tooDeep) { push(out, this.slice(node.from, node.to)); return; }
        const marks = node.getChildren(node.name === 'Strikethrough' ? 'StrikethroughMark' : 'EmphasisMark');
        const tag = node.name === 'StrongEmphasis' ? 'strong' : node.name === 'Emphasis' ? 'em' : 's';
        push(out, { tag, children: this.nested(() => this.inline(node, marks[0]?.to ?? node.from, marks[marks.length - 1]?.from ?? node.to)) });
        return;
      }
      case 'InlineCode': {
        const marks = node.getChildren('CodeMark');
        let text = this.slice(marks[0]?.to ?? node.from, marks[marks.length - 1]?.from ?? node.to).replace(/\n/g, ' ');
        // In a table a `|` of code is written `\|` (GFM) and read as `|`, as the Wiki's reader shows it.
        for (let up = node.parent; up; up = up.parent) if (up.name === 'TableCell') { text = text.replace(/\\\|/g, '|'); break; }
        if (/^ .*[^ ].* $/.test(text)) text = text.slice(1, -1);
        push(out, { tag: 'code', text });
        return;
      }
      case 'Link': case 'Image': {
        if (this.tooDeep) { push(out, this.slice(node.from, node.to)); return; }
        const marks = node.getChildren('LinkMark');
        const url = node.getChild('URL');
        const labelFrom = marks[0]?.to ?? node.from;
        const labelTo = marks[1]?.from ?? node.to;
        const label = this.nested(() => this.inline(node, labelFrom, labelTo));
        if (!url) {
          // `[words][ref]`, `[words][]` or `[words]`: the link its reference defines, or else the brackets and words as typed.
          const named = node.getChild('LinkLabel');
          const key = referenceKey(named && named.to - named.from > 2 ? this.slice(named.from, named.to) : this.slice(labelFrom, labelTo));
          const defined = this.references.get(key);
          if (defined === undefined) {
            push(out, this.slice(node.from, labelFrom));
            for (const part of label) push(out, part);
            push(out, this.slice(labelTo, node.to));
            return;
          }
          const href = safeHref(defined);
          if (href) push(out, { tag: 'a', href, children: label.length ? label : [defined] });
          else for (const part of label) push(out, part);
          return;
        }
        const href = safeHref(this.slice(url.from, url.to));
        // An image is a link to its picture, by its description or its address; nothing is fetched.
        const children = label.length ? label : url ? [this.slice(url.from, url.to)] : [];
        if (href) push(out, { tag: 'a', href, children });
        else for (const part of children) push(out, part);
        return;
      }
      case 'Autolink': {
        const url = node.getChild('URL');
        const raw = url ? this.slice(url.from, url.to) : this.slice(node.from + 1, node.to - 1);
        const href = safeHref(raw) ?? (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(raw) ? `mailto:${raw}` : null);
        push(out, href ? { tag: 'a', href, children: [raw] } : this.slice(node.from, node.to));
        return;
      }
      case 'URL': {
        const raw = this.slice(node.from, node.to);
        const href = safeHref(raw);
        push(out, href ? { tag: 'a', href, children: [raw] } : raw);
        return;
      }
      case 'Escape': push(out, this.slice(node.from + 1, node.to)); return;
      case 'Entity': push(out, entity(this.slice(node.from, node.to))); return;
      case 'HardBreak': trimEnd(out); push(out, { tag: 'br' }); return;
      // Raw HTML, a comment and anything else of the text are its own words.
      default: push(out, this.slice(node.from, node.to));
    }
  }

  blocks(parent: SyntaxNode): MdBlock[] {
    const out: MdBlock[] = [];
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      const block = this.block(node);
      if (block) out.push(block);
    }
    return out;
  }

  block(node: SyntaxNode): MdBlock | null {
    const name = node.name;
    // Deeper than any real text nests: the rest of it is a paragraph of the text as typed (a quote's or a list's own marks are not blocks).
    if (this.tooDeep && !name.endsWith('Mark') && name !== 'LinkReference') return { tag: 'p', children: this.raw(node.from, node.to) };
    const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
    if (heading) {
      const marks = node.getChildren('HeaderMark');
      const setext = name.startsWith('Setext');
      const from = setext ? node.from : (marks[0]?.to ?? node.from);
      const to = setext ? (marks[0]?.from ?? node.to) : marks.length > 1 ? marks[marks.length - 1]!.from : node.to;
      return { tag: `h${heading[1]}` as 'h1', children: this.inline(node, from, to) };
    }
    switch (name) {
      case 'Paragraph': return { tag: 'p', children: this.inline(node) };
      case 'Blockquote': return { tag: 'blockquote', children: this.nested(() => this.blocks(node)) };
      case 'BulletList': return { tag: 'ul', items: this.nested(() => this.items(node)) };
      case 'OrderedList': {
        const mark = node.firstChild?.getChild('ListMark');
        const start = mark ? Number.parseInt(this.slice(mark.from, mark.to), 10) : 1;
        return { tag: 'ol', start: Number.isFinite(start) ? start : 1, items: this.nested(() => this.items(node)) };
      }
      case 'FencedCode': {
        const info = node.getChild('CodeInfo');
        const code = node.getChild('CodeText');
        const lang = info ? this.slice(info.from, info.to).trim().split(/\s+/)[0]!.slice(0, 32) || null : null;
        return { tag: 'pre', lang, text: code ? this.codeText(node, code) : '' };
      }
      case 'CodeBlock': {
        const lineStart = this.text.lastIndexOf('\n', node.from - 1) + 1;
        const text = this.slice(lineStart, node.to).split('\n').map((line) => line.replace(/^(?: {1,4}|\t)/, '')).join('\n');
        return { tag: 'pre', lang: null, text };
      }
      case 'HorizontalRule': return { tag: 'hr' };
      case 'Table': return this.table(node);
      case 'HTMLBlock': case 'CommentBlock': case 'ProcessingInstructionBlock':
        return { tag: 'p', children: this.inline(node, node.from, node.to) };
      default: return null;
    }
  }

  /** A fenced block's lines as written, without the quote marks or the list indentation they sit in. */
  codeText(fence: SyntaxNode, code: SyntaxNode): string {
    const lineStart = this.text.lastIndexOf('\n', fence.from - 1) + 1;
    const indent = fence.from - lineStart;
    const prefix = this.slice(lineStart, fence.from);
    const quoted = /^(?:[ \t]*>[ \t]?)+/.exec(prefix)?.[0].length ?? 0;
    return this.slice(code.from, code.to).split('\n').map((line, index) => {
      if (index === 0) return line;
      if (quoted) return line.replace(/^(?:[ \t]*>[ \t]?)+/, '');
      return line.slice(Math.min(indent, /^[ \t]*/.exec(line)![0].length));
    }).join('\n');
  }

  items(list: SyntaxNode): MdItem[] {
    const items: MdItem[] = [];
    for (let item = list.firstChild; item; item = item.nextSibling) {
      if (item.name !== 'ListItem') continue;
      let task: boolean | null = null;
      const children: MdBlock[] = [];
      for (let node = item.firstChild; node; node = node.nextSibling) {
        if (node.name === 'Task') {
          const marker = node.getChild('TaskMarker');
          task = marker ? /x/i.test(this.slice(marker.from, marker.to)) : false;
          children.push({ tag: 'p', children: this.inline(node, marker?.to ?? node.from, node.to) });
        } else {
          const block = this.block(node);
          if (block) children.push(block);
        }
      }
      items.push({ task, children });
    }
    return items;
  }

  /** A row's cells between its pipes: an empty cell is there too, so every row keeps its columns. */
  cells(row: SyntaxNode): MdInline[][] {
    const pipes = row.getChildren('TableDelimiter');
    const bounds: [number, number][] = [];
    const lineFrom = row.from, lineTo = row.to;
    let at = lineFrom;
    const leading = pipes[0] && !this.slice(lineFrom, pipes[0].from).trim();
    for (const [index, pipe] of pipes.entries()) {
      if (!(index === 0 && leading)) bounds.push([at, pipe.from]);
      at = pipe.to;
    }
    if (this.slice(at, lineTo).trim()) bounds.push([at, lineTo]);
    return bounds.map(([from, to]) => {
      const cell = row.getChildren('TableCell').find((found) => found.from >= from && found.to <= to);
      return cell ? this.inline(cell) : [];
    });
  }

  table(node: SyntaxNode): MdBlock {
    const header = node.getChild('TableHeader');
    const head = header ? this.cells(header) : [];
    const delimiter = node.getChildren('TableDelimiter').find((found) => /-/.test(this.slice(found.from, found.to)));
    const align: MdAlign[] = delimiter ? this.slice(delimiter.from, delimiter.to).replace(/^\s*\||\|\s*$/g, '').split('|').map((part) => {
      const cell = part.trim();
      return cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : null;
    }) : [];
    const columns = head.length;
    const rows = node.getChildren('TableRow').map((row) => {
      const cells = this.cells(row).slice(0, columns);
      while (cells.length < columns) cells.push([]);
      return cells;
    });
    return { tag: 'table', align: Array.from({ length: columns }, (_, index) => align[index] ?? null), head, rows };
  }
}

function trimEnd(out: MdInline[]) {
  const last = out[out.length - 1];
  if (typeof last === 'string') { const trimmed = last.replace(/[ \t]+$/, ''); if (trimmed) out[out.length - 1] = trimmed; else out.pop(); }
}

/** The document's blocks, as plain data. */
export function markdownDocument(text: string): MdBlock[] {
  const tree = parser.parse(text);
  // The references the text defines (`[1]: https://…`), the first of each label: read without recursion, wherever they stand.
  const references = new Map<string, string>();
  tree.iterate({ enter: (node) => {
    if (node.name !== 'LinkReference') return undefined;
    const label = node.node.getChild('LinkLabel');
    const url = node.node.getChild('URL');
    const key = label ? referenceKey(text.slice(label.from, label.to)) : '';
    if (key && url && !references.has(key)) references.set(key, text.slice(url.from, url.to));
    return false;
  } });
  return new Reader(text, references).blocks(tree.topNode);
}
