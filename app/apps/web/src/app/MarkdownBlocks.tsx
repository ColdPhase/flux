import { Fragment, useMemo, type ReactNode } from 'react';
import { parser as commonMark, Strikethrough, TaskList } from '@lezer/markdown';
import type { SyntaxNode } from '@lezer/common';
import { CodeBlock } from './CodeBlock';
import { breakable, glue, mark, useReferenceChips, type NamedPerson } from './MessageText';
import './message-format.css';
import './markdown-blocks.css';

// A longer text written in Markdown, drawn as React elements (#1671, C-81): a task's description. It reads the text with the Markdown parser the
// editor already uses and builds elements from the parsed nodes, never HTML, so nothing typed can add a tag or an attribute: raw HTML shows
// as the text it was typed as, an image is a link, and a link goes only to http(s) and mail addresses. It draws headings, bold, italic,
// strikethrough, lists, checklists, quotes, links and code, keeps every line break as typed, and gives the references in the words the
// same chips as a message (`#4`, `[[Page]]`, people, addresses).

const markdown = commonMark.configure([Strikethrough, TaskList]);

/** Marks of a node's syntax: they are drawn by the elements, never as text. */
const MARKS = new Set(['EmphasisMark', 'CodeMark', 'HeaderMark', 'QuoteMark', 'ListMark', 'LinkMark', 'StrikethroughMark', 'TaskMarker', 'CodeInfo']);
const HEADING = /^(?:ATX|Setext)Heading([1-6])$/;
/** A link goes only where a person can reasonably follow it. */
const SAFE_LINK = /^(?:https?:\/\/|mailto:)/i;
const entity = (text: string) => { const probe = document.createElement('textarea'); probe.innerHTML = text; return probe.value; };
/**
 * How deep quotes, lists, emphasis and brackets are drawn as elements; deeper, the rest is the text as typed. Real text nests a few levels,
 * but 20,000 characters of `>`, `- ` or `*` nest thousands deep, and drawing each level would run the page out of stack: the panel would
 * not open for anyone, so nobody could fix the description there.
 */
const MAX_DEPTH = 16;

interface Draw {
  src: string;
  /** A run of words with its chips and links. */
  words(text: string, key: string): ReactNode[];
  /** Whether the nearest block above is a quote, whose lines begin with `>` marks that are not the words. */
  quoted: boolean;
  /** How many quotes, lists and inline marks this is inside. */
  depth: number;
}

const deeper = (draw: Draw, quoted = draw.quoted): Draw => ({ ...draw, quoted, depth: draw.depth + 1 });

/** Text with its line breaks kept: each newline is a break, and the references in it are chips. */
function lines(text: string, key: string, draw: Draw): ReactNode[] {
  const rows = (draw.quoted ? text.replace(/\n[ \t>]*/g, '\n') : text.replace(/\n[ \t]*/g, '\n')).split('\n');
  return rows.flatMap((row, index) => [...(index ? [<br key={`${key}b${index}`} />] : []), ...draw.words(row, `${key}r${index}-`)]);
}

/** What is drawn as an element of its own; every other inline node (raw HTML, an escape, a bracket that is no link) is text. */
const ELEMENTS = new Set(['Emphasis', 'StrongEmphasis', 'Strikethrough', 'InlineCode', 'Link', 'Image', 'Autolink', 'URL']);

/**
 * The words of an inline container (a paragraph, a heading, an emphasis, a link's label): its elements and the text between them. Text runs
 * are joined before their chips are found, so `[[Page]]` (which the parser reads as a bracket around a bracket) and an address stay whole.
 */
function inline(node: SyntaxNode, key: string, draw: Draw, from = node.from, to = node.to): ReactNode[] {
  const out: ReactNode[] = [];
  let pending = '';
  const flush = () => { if (pending) { out.push(...lines(pending, `${key}t${out.length}`, draw)); pending = ''; } };
  const walk = (parent: SyntaxNode, start: number, end: number, keepMarks: boolean, level: number) => {
    let at = start;
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.to <= start || child.from >= end) continue;
      if (child.from > at) pending += draw.src.slice(at, child.from);
      at = Math.max(at, child.from);
      if (MARKS.has(child.name)) { if (keepMarks) pending += draw.src.slice(at, child.to); at = Math.max(at, child.to); continue; }
      if (child.name === 'Escape') pending += draw.src.slice(child.from + 1, child.to);
      else if (child.name === 'Entity') pending += entity(draw.src.slice(child.from, child.to));
      else if (child.name === 'HardBreak') pending += '\n';
      else if ((child.name === 'Link' || child.name === 'Image') && !child.getChild('URL')) {
        if (draw.depth + level >= MAX_DEPTH) pending += draw.src.slice(child.from, child.to);
        else walk(child, child.from, child.to, true, level + 1);
      }
      // Too deep to draw as an element, or no element at all: the text as typed.
      else if (!ELEMENTS.has(child.name) || draw.depth >= MAX_DEPTH) pending += draw.src.slice(child.from, child.to);
      else { flush(); out.push(part(child, `${key}n${child.from}`, draw)); }
      at = Math.max(at, child.to);
    }
    if (end > at) pending += draw.src.slice(at, end);
  };
  walk(node, from, to, false, 0);
  // A heading's underline and a paragraph's last line end the text; the newline before them is not a break.
  pending = pending.replace(/\n+$/, '');
  flush();
  return glue(out, key);
}

function part(node: SyntaxNode, key: string, draw: Draw): ReactNode {
  switch (node.name) {
    case 'Emphasis': return <em key={key} className="msg-em">{inline(node, key, deeper(draw))}</em>;
    case 'StrongEmphasis': return <strong key={key} className="msg-strong">{inline(node, key, deeper(draw))}</strong>;
    case 'Strikethrough': return <s key={key}>{inline(node, key, deeper(draw))}</s>;
    case 'InlineCode': {
      const marks = node.getChildren('CodeMark');
      const raw = draw.src.slice(marks[0]?.to ?? node.from, marks[marks.length - 1]?.from ?? node.to);
      const padded = raw.length > 2 && raw.startsWith(' ') && raw.endsWith(' ') && raw.trim() !== '';
      return mark(<code key={key} className="msg-code">{padded ? raw.slice(1, -1) : raw}</code>);
    }
    case 'Link': case 'Image': {
      const marks = node.getChildren('LinkMark');
      const label = marks[1] ? inline(node, `${key}l`, deeper(draw), marks[0]!.to, marks[1].from) : [];
      const target = node.getChild('URL');
      const url = target ? draw.src.slice(target.from, target.to).replace(/^<|>$/g, '') : '';
      // An image is drawn as the link to it (nothing is fetched); a link to anything but a web or mail address is only its words.
      return SAFE_LINK.test(url) ? <a key={key} className="msg-link" href={url} target="_blank" rel="noopener noreferrer nofollow">{label.length ? label : breakable(url)}</a>
        : <Fragment key={key}>{label.length ? label : url}</Fragment>;
    }
    default: {
      const url = draw.src.slice(node.from, node.to).replace(/^<|>$/g, '');
      return SAFE_LINK.test(url) ? <a key={key} className="msg-link" href={url} target="_blank" rel="noopener noreferrer nofollow">{breakable(url)}</a> : <Fragment key={key}>{url}</Fragment>;
    }
  }
}

/** The checklist mark that begins a list item's words, and where those words begin. */
const CHECK = /^\[([ xX])\][ \t]+/;

function block(node: SyntaxNode, key: string, draw: Draw): ReactNode {
  // Nested deeper than any real text: the rest is the text as typed, with its lines.
  if (draw.depth >= MAX_DEPTH) return <p key={key} className="md-p md-raw">{lines(draw.src.slice(node.from, node.to), key, { ...draw, quoted: false })}</p>;
  const heading = HEADING.exec(node.name);
  if (heading) {
    const level = Number(heading[1]);
    const Tag = level <= 2 ? 'h4' : level === 3 ? 'h5' : 'h6';
    return <Tag key={key} className={`md-h md-h${level}`}>{inline(node, key, draw)}</Tag>;
  }
  switch (node.name) {
    case 'Paragraph': return <p key={key} className="md-p">{inline(node, key, draw)}</p>;
    case 'Blockquote': return <blockquote key={key} className="md-quote">{blocks(node, key, deeper(draw, true))}</blockquote>;
    case 'BulletList': case 'OrderedList': {
      const ordered = node.name === 'OrderedList';
      const items = node.getChildren('ListItem');
      const start = ordered ? Number.parseInt(draw.src.slice(items[0]?.from ?? node.from, items[0]?.to ?? node.to), 10) || 1 : 1;
      const checks = items.some((item) => CHECK.test(firstWords(item, draw.src)));
      const children = items.map((item, index) => listItem(item, `${key}i${index}`, deeper(draw)));
      return ordered ? <ol key={key} className="msg-list md-list" start={start}>{children}</ol>
        : <ul key={key} className={`msg-list md-list${checks ? ' md-list--checks' : ''}`}>{children}</ul>;
    }
    case 'FencedCode': case 'CodeBlock': {
      const text = node.getChild('CodeText');
      const info = node.getChild('CodeInfo');
      const lang = info ? /^[\w+#.-]{1,20}$/.exec(draw.src.slice(info.from, info.to).trim().split(/\s+/)[0] ?? '')?.[0] ?? null : null;
      const code = text ? draw.src.slice(text.from, text.to) : node.name === 'CodeBlock' ? draw.src.slice(node.from, node.to).replace(/^(?: {4}|\t)/gm, '') : '';
      return <CodeBlock key={key} code={code.replace(/\n$/, '')} lang={lang} />;
    }
    case 'HorizontalRule': return <hr key={key} className="md-rule" />;
    case 'LinkReference': return null;
    // Raw HTML, a comment: the text that was typed, with its lines.
    default: return <p key={key} className="md-p md-raw">{lines(draw.src.slice(node.from, node.to), key, draw)}</p>;
  }
}

/** The words a list item begins with, as typed. */
function firstWords(item: SyntaxNode, src: string): string {
  const first = item.getChild('Paragraph') ?? item.getChild('Task');
  return first ? src.slice(first.from, Math.min(first.to, first.from + 8)) : '';
}

function listItem(item: SyntaxNode, key: string, draw: Draw): ReactNode {
  const first = item.getChild('Paragraph') ?? item.getChild('Task');
  const check = first ? CHECK.exec(draw.src.slice(first.from, first.to)) : null;
  if (!check || !first) return <li key={key}>{blocks(item, key, draw)}</li>;
  const done = check[1] !== ' ';
  // The mark is drawn as a glyph; the words after it stay the item's first paragraph.
  const words = inline(first, `${key}c`, draw, first.from + check[0].length, first.to);
  const rest: ReactNode[] = [];
  for (let child = item.firstChild; child; child = child.nextSibling) {
    if (child === first || child.from === first.from || MARKS.has(child.name)) continue;
    rest.push(block(child, `${key}b${child.from}`, draw));
  }
  return <li key={key} className={`md-task${done ? ' md-task--done' : ''}`}>
    <span className="md-check" role="img" aria-label={done ? 'Checked off' : 'Not checked off'} />
    <div className="md-task__body"><p className="md-p">{words}</p>{rest}</div>
  </li>;
}

/** The blocks inside a container, in order; the marks and the blank lines between them are not drawn. */
function blocks(node: SyntaxNode, key: string, draw: Draw): ReactNode[] {
  const out: ReactNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (MARKS.has(child.name)) continue;
    out.push(block(child, `${key}b${child.from}`, draw));
  }
  return out;
}

/** The Markdown text as a document of blocks. Empty text draws nothing. */
export function MarkdownBlocks({ markdown: text, people = null, linked = true }: { markdown: string; people?: readonly NamedPerson[] | null; linked?: boolean }) {
  const source = useMemo(() => text.replace(/\r\n?/g, '\n'), [text]);
  const tree = useMemo(() => markdown.parse(source), [source]);
  const chips = useReferenceChips({ people, linked });
  const draw: Draw = { src: source, words: chips, quoted: false, depth: 0 };
  return <div className="md-doc">{blocks(tree.topNode, 'd', draw)}</div>;
}
