import { Fragment, useMemo, type ReactNode } from 'react';
import { useT, type T } from '../i18n';
import { Icon } from '../ui';
import { CodeBlock } from '../app/CodeBlock';
import { headingsOf, markdownDocument, plainOf, type MdBlock, type MdChange, type MdInline, type MdItem } from './markdownDocument';
import './docs.css';

// A Markdown document drawn as the Wiki page reads (#1663, C-85): the Wiki's prose (`.doc-prose`) from the plain data of markdownDocument,
// as React elements and text only, never HTML (C-60). It is the one renderer of what is not being written: a Markdown file, an earlier
// version of a page and History's comparison. A web address opens in a new tab with no opener or referrer; a table is the Wiki's card,
// which scrolls inside itself when it is wider than the page; a checklist's boxes are read here, never ticked; a code block is a message's,
// with Copy; a page's `flux:` references are drawn by the caller (`reference`), as the page's chips. A task's description is drawn here
// too (C-81), with two options a file has no use for: `words` gives its text the chips of a message (`#4`, `[[Page]]`, people, an address
// of this Flux), and `headingLevel` puts its `#` under the panel's own headings.

/** A `flux:` reference of a page: its kind, its id, its words, and whether it stands alone in its paragraph (a decision's card). */
export interface MdReference { type: string; id: string; label: ReactNode; text: string; solo: boolean }

/**
 * A picture or file of a page (C-85, #1711): a picture is `![caption](flux:file/<id>)`; a link alone on its line is the file's card; one inside a
 * sentence is a link. `label` is the caption or name the text gives it.
 */
export interface MdFile { id: string; kind: 'picture' | 'card' | 'link'; label: string }

/** A run of plain text as the caller draws it (its chips); never called inside a link or code. */
export type MarkdownWords = (text: string, key: string) => ReactNode[];
interface Draw { t: T; reference?: (ref: MdReference, key: string) => ReactNode; file?: (file: MdFile, key: string) => ReactNode; ids: Map<MdBlock, string>; words?: MarkdownWords; headingLevel: number }

const changed = (change: MdChange | null | undefined) => (change ? `wiki-chg wiki-chg--${change}` : undefined);

/** Whether a node ends or starts a line of its paragraph: the paragraph's edge or a line break. */
const lineEdge = (node: MdInline | undefined) => node === undefined || (typeof node !== 'string' && node.tag === 'br');

/** `paragraph`: these nodes are a paragraph's own, so a file link alone on one of its lines is a card. */
function inline(nodes: MdInline[], key: string, draw: Draw, solo = false, paragraph = false): ReactNode[] {
  return nodes.flatMap((node, index): ReactNode[] => {
    const at = `${key}.${index}`;
    if (typeof node === 'string') return draw.words ? draw.words(node, at) : [node];
    switch (node.tag) {
      case 'br': return [<br key={at} />];
      case 'code': return [<code key={at}>{node.text}</code>];
      case 'a': {
        const own = !/^(https?:|mailto:)/i.test(node.href);
        if (own) return [<a key={at} href={node.href}>{inline(node.children, at, { ...draw, words: undefined })}</a>];
        // A bare address is the caller's to draw (an address of this Flux is its chip); a link's words have no chips (no link in a link).
        if (draw.words && node.children.length === 1 && node.children[0] === node.href) return draw.words(node.href, at);
        return [<a key={at} href={node.href} target="_blank" rel="noopener noreferrer nofollow">{inline(node.children, at, { ...draw, words: undefined })}</a>];
      }
      case 'ref': {
        const label = inline(node.children, at, { ...draw, words: undefined });
        return [draw.reference ? <Fragment key={at}>{draw.reference({ type: node.type, id: node.id, label, text: plainOf(node.children), solo }, at)}</Fragment>
          : <span key={at} className="doc-ref doc-ref--missing" data-missing={draw.t('docs.file.notAvailableInline')}>{label}</span>];
      }
      case 'file': {
        const label = inline(node.children, at, { ...draw, words: undefined });
        if (!draw.file) return label;
        const kind = node.picture ? 'picture' : paragraph && lineEdge(nodes[index - 1]) && lineEdge(nodes[index + 1]) ? 'card' : 'link';
        return [<span key={at} className={`doc-file doc-file--${kind}`} data-file-id={node.id}>{draw.file({ id: node.id, kind, label: plainOf(node.children) }, at)}</span>];
      }
      case 'strong': return [<strong key={at}>{inline(node.children, at, draw)}</strong>];
      case 'em': return [<em key={at}>{inline(node.children, at, draw)}</em>];
      case 's': return [<s key={at}>{inline(node.children, at, draw)}</s>];
      case 'ins': return [<ins key={at}>{inline(node.children, at, draw)}</ins>];
      case 'del': return [<del key={at}>{inline(node.children, at, draw)}</del>];
    }
  });
}

/** A paragraph that is one reference and nothing else: a decision there is its card (F-034). */
const alone = (nodes: MdInline[]) => {
  const parts = nodes.filter((node) => typeof node !== 'string' || node.trim());
  return parts.length === 1 && typeof parts[0] !== 'string' && parts[0]!.tag === 'ref';
};

/** A tight item (one paragraph, maybe a list under it) is its words, as a Wiki list is drawn; a loose one keeps its paragraphs. */
function item(entry: MdItem, key: string, draw: Draw): ReactNode {
  const paragraphs = entry.children.filter((block) => block.tag === 'p').length;
  const body = entry.children.map((block, index) => (block.tag === 'p' && paragraphs === 1 && !block.change
    ? <span key={`${key}.${index}`}>{inline(block.children, `${key}.${index}`, draw, false, true)}</span> : block_(block, `${key}.${index}`, draw)));
  if (entry.task === null) return <li key={key} className={changed(entry.change)}>{body}</li>;
  // A checklist item read here, never ticked (C-85): its box in the bullet's place, named by its words, its state said.
  const first = entry.children.find((block) => block.tag === 'p');
  const words = first?.tag === 'p' ? plainOf(first.children).replace(/\s+/g, ' ').trim() : '';
  return <li key={key} className={['doc-check', changed(entry.change)].filter(Boolean).join(' ')} data-done={entry.task ? 'true' : undefined}>
    <span className="doc-check__box" role="checkbox" aria-checked={entry.task} aria-disabled="true" aria-label={words || (entry.task ? draw.t('docs.md.done') : draw.t('docs.md.notDone'))}>
      {entry.task ? <Icon name="check" size={14} /> : null}
    </span>{body}
  </li>;
}

const CALLOUT_WORD = { note: 'docs.md.note', warning: 'docs.md.warning' } as const;

function block_(block: MdBlock, key: string, draw: Draw): ReactNode {
  const className = changed(block.change);
  switch (block.tag) {
    case 'p': return <p key={key} className={className}>{inline(block.children, key, draw, alone(block.children), true)}</p>;
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const Heading = `h${Math.min(6, Number(block.tag[1]) + draw.headingLevel - 1)}` as 'h1';
      const id = draw.ids.get(block);
      return <Heading key={key} className={className} id={id} tabIndex={id ? -1 : undefined}>{inline(block.children, key, draw)}</Heading>;
    }
    case 'blockquote': return <blockquote key={key} className={className}>{block.children.map((child, index) => block_(child, `${key}.${index}`, draw))}</blockquote>;
    case 'callout': {
      // A Note or a Warning (C-85): its icon and word, its words under the word; no colour, the surface tells them apart.
      const word = draw.t(CALLOUT_WORD[block.kind]);
      return <div key={key} className={['doc-callout', `doc-callout--${block.kind}`, className].filter(Boolean).join(' ')} role="note" aria-label={word}>
        <Icon name={block.kind === 'note' ? 'info' : 'warning'} size={18} className="doc-callout__ic" />
        <div className="doc-callout__b">
          <p className="doc-callout__w" aria-hidden="true">{word}</p>
          {block.children.map((child, index) => block_(child, `${key}.${index}`, draw))}
        </div>
      </div>;
    }
    case 'ul': return <ul key={key} className={[block.items.some((entry) => entry.task !== null) ? 'doc-checks' : '', className].filter(Boolean).join(' ') || undefined}>
      {block.items.map((entry, index) => item(entry, `${key}.${index}`, draw))}</ul>;
    case 'ol': return <ol key={key} className={className} start={block.start === 1 ? undefined : block.start}>{block.items.map((entry, index) => item(entry, `${key}.${index}`, draw))}</ol>;
    case 'pre': return <div key={key} className={className}><CodeBlock code={block.text} lang={block.lang}>{block.marked ? inline(block.marked, key, draw) : null}</CodeBlock></div>;
    case 'hr': return <hr key={key} className={className} />;
    case 'table': {
      const style = (index: number) => (block.align[index] ? { textAlign: block.align[index] } : undefined);
      return <div key={key} className={['doc-table', className].filter(Boolean).join(' ')} role="region" aria-label={draw.t('docs.md.table')} tabIndex={0}>
        <table>
          <thead><tr>{block.head.map((cell, index) => <th key={index} style={style(index)}>{inline(cell, `${key}.h${index}`, draw)}</th>)}</tr></thead>
          {block.rows.length ? <tbody>{block.rows.map((row, at) => <tr key={at} className={changed(block.changes?.[at])}>
            {row.map((cell, index) => <td key={index} style={style(index)}>{inline(cell, `${key}.${at}.${index}`, draw)}</td>)}</tr>)}</tbody> : null}
        </table>
      </div>;
    }
  }
}

/**
 * The Markdown as a formatted document, inside the caller's `.doc-prose` box: a file's `text`, or a page's (`wiki`, with its references
 * drawn by `reference` and its headings' `section-N` anchors), or `blocks` already read (History's comparison). `headingLevel` is the
 * level a `#` heading is drawn at (1 in a file; a panel whose own headings are h3 and h4 passes 4), and deeper headings follow it, to
 * h6 at most.
 */
export function MarkdownDocument({ text, blocks: given, wiki = false, reference, file, words, headingLevel = 1 }: {
  text?: string; blocks?: MdBlock[]; wiki?: boolean; reference?: (ref: MdReference, key: string) => ReactNode; file?: (file: MdFile, key: string) => ReactNode;
  words?: MarkdownWords; headingLevel?: number;
}) {
  const t = useT('docs');
  const blocks = useMemo(() => given ?? markdownDocument(text ?? '', { wiki }), [given, text, wiki]);
  const ids = useMemo(() => new Map(wiki ? headingsOf(blocks).map((heading) => [heading.block, heading.id]) : []), [blocks, wiki]);
  const draw: Draw = { t, reference, file, ids, words, headingLevel };
  return <>{blocks.map((block, index) => block_(block, `b${index}`, draw))}</>;
}
