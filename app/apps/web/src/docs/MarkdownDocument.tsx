import { useMemo, type ReactNode } from 'react';
import { Icon } from '../ui';
import { markdownDocument, type MdBlock, type MdInline, type MdItem } from './markdownDocument';
import './docs.css';

// A Markdown document drawn as the Wiki page reads (#1663): the Wiki's prose (`.doc-prose`) from the plain data of markdownDocument, as
// React elements and text only, never HTML (C-60). A web address opens in a new tab with no opener or referrer; a table is the Wiki's
// card, which scrolls inside itself when it is wider than the page. A task's description is drawn here too (C-81), with two options a
// file has no use for: `words` gives its text the chips of a message (`#4`, `[[Page]]`, people, an address of this Flux), and
// `headingLevel` puts its `#` under the panel's own headings.

/** A run of plain text as the caller draws it (its chips); never called inside a link or code. */
export type MarkdownWords = (text: string, key: string) => ReactNode[];
interface Draw { words: MarkdownWords | undefined; headingLevel: number }

function inline(nodes: MdInline[], key: string, how: Draw): ReactNode[] {
  return nodes.flatMap((node, index): ReactNode[] => {
    const at = `${key}.${index}`;
    if (typeof node === 'string') return how.words ? how.words(node, at) : [node];
    switch (node.tag) {
      case 'br': return [<br key={at} />];
      case 'code': return [<code key={at}>{node.text}</code>];
      case 'a': {
        // A bare address is the caller's to draw (an address of this Flux is its chip); a link's words have no chips (no link in a link).
        if (how.words && node.children.length === 1 && node.children[0] === node.href) return how.words(node.href, at);
        return [<a key={at} href={node.href} target="_blank" rel="noopener noreferrer nofollow">{inline(node.children, at, { ...how, words: undefined })}</a>];
      }
      case 'strong': return [<strong key={at}>{inline(node.children, at, how)}</strong>];
      case 'em': return [<em key={at}>{inline(node.children, at, how)}</em>];
      case 's': return [<s key={at}>{inline(node.children, at, how)}</s>];
    }
  });
}

/** A tight item (one paragraph, maybe a list under it) is its words, as a Wiki list is drawn; a loose one keeps its paragraphs. */
function item(entry: MdItem, key: string, how: Draw): ReactNode {
  const paragraphs = entry.children.filter((block) => block.tag === 'p').length;
  const body = entry.children.map((block, index) => (block.tag === 'p' && paragraphs === 1 ? <span key={`${key}.${index}`}>{inline(block.children, `${key}.${index}`, how)}</span> : draw(block, `${key}.${index}`, how)));
  if (entry.task === null) return <li key={key}>{body}</li>;
  // The file is read here, never ticked: a quiet box in the bullet's place, its state said to a screen reader.
  return <li key={key} className="doc-check">
    <span className="doc-check__box" role="checkbox" aria-checked={entry.task} aria-disabled="true" aria-label={entry.task ? 'Done' : 'Not done'}>
      {entry.task ? <Icon name="check" size={12} /> : null}
    </span>{body}
  </li>;
}

function draw(block: MdBlock, key: string, how: Draw): ReactNode {
  switch (block.tag) {
    case 'p': return <p key={key}>{inline(block.children, key, how)}</p>;
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const Heading = `h${Math.min(6, Number(block.tag[1]) + how.headingLevel - 1)}` as 'h1';
      return <Heading key={key}>{inline(block.children, key, how)}</Heading>;
    }
    case 'blockquote': return <blockquote key={key}>{block.children.map((child, index) => draw(child, `${key}.${index}`, how))}</blockquote>;
    case 'ul': return <ul key={key} className={block.items.some((entry) => entry.task !== null) ? 'doc-checks' : undefined}>{block.items.map((entry, index) => item(entry, `${key}.${index}`, how))}</ul>;
    case 'ol': return <ol key={key} start={block.start === 1 ? undefined : block.start}>{block.items.map((entry, index) => item(entry, `${key}.${index}`, how))}</ol>;
    case 'pre': return <pre key={key}><code className={block.lang ? `language-${block.lang.replace(/[^a-z0-9_+-]/gi, '')}` : undefined}>{block.text}</code></pre>;
    case 'hr': return <hr key={key} />;
    case 'table': {
      const style = (index: number) => (block.align[index] ? { textAlign: block.align[index] } : undefined);
      return <div key={key} className="doc-table" role="region" aria-label="Table" tabIndex={0}>
        <table>
          <thead><tr>{block.head.map((cell, index) => <th key={index} style={style(index)}>{inline(cell, `${key}.h${index}`, how)}</th>)}</tr></thead>
          {block.rows.length ? <tbody>{block.rows.map((row, at) => <tr key={at}>{row.map((cell, index) => <td key={index} style={style(index)}>{inline(cell, `${key}.${at}.${index}`, how)}</td>)}</tr>)}</tbody> : null}
        </table>
      </div>;
    }
  }
}

/**
 * The Markdown text as a formatted document, inside the caller's `.doc-prose` box. `headingLevel` is the level a `#` heading is drawn at
 * (1 in a file; a panel whose own headings are h3 and h4 passes 4), and deeper headings follow it, to h6 at most.
 */
export function MarkdownDocument({ text, words, headingLevel = 1 }: { text: string; words?: MarkdownWords; headingLevel?: number }) {
  const blocks = useMemo(() => markdownDocument(text), [text]);
  const how: Draw = { words, headingLevel };
  return <>{blocks.map((block, index) => draw(block, `b${index}`, how))}</>;
}
