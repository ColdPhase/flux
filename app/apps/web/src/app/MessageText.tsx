import { Fragment, isValidElement, useMemo, type ReactNode } from 'react';
import { useInRouterContext } from 'react-router';
import { LINK_URL_SOURCE, messageLinkUrls, parseMessage, webSourcesStart, type MessageInline, type ProjectPerson } from '@flux/contracts';
import { Icon, Kreska, initials } from '../ui';
import { CodeBlock } from './CodeBlock';
import { useLinkPreviews } from './linkPreviews';
import { OwnChip, OwnKind, ownAddress } from './ownLinks';
import { oldMapAddress } from './oldMapAddress';
import { RefLink } from '../place/origin';
import { useT } from '../i18n';
import { RefChipOpen } from './refChips';
import { WebSources } from './WebSources';
import '../composer/attachments.css';
import './message-format.css';

// The one renderer of a message's text (#348, F-026 §6, #1247): reusable wherever Markdown-subset text is shown (a message, a direct
// message, a reply, a task's discussion, an agent's chat and answer). It reads the stored body and builds React elements, never HTML, so
// no text can add a tag or an attribute. The text may carry `**bold**`, `*italic*`, `inline code`, fenced code, `- `/`1. ` lists and `>`
// quotes (`parseMessage` in @flux/contracts is the one parser); anything else stays as typed. Inline references are chips on the text
// baseline: `@person`, `#4`, a Wiki page `[[Title]]` and any other address of this Flux (#1647: a Wiki page, a task, a decision, a message,
// a space, as Copy link gives them; a former map address is plain text, C-75); any other web address is a link with a preview card under the text. The stored body is
// unchanged: this only reads it. With the project's people, a known name (also one with a space, such as "Jonas Berg") is one chip, and
// an agent's chip carries the Kreska mark.

/** What a mention chip needs of a person: the name to match, and whether it is an agent. A space's people are this, and so are a chat's known names. */
export type NamedPerson = Pick<ProjectPerson, 'kind' | 'name'> & { colour?: ProjectPerson['colour'] };

const URL_TOKEN = LINK_URL_SOURCE;

/**
 * A long address breaks after its separators (`/`, `_`, `#`, `?`, `&`, `=`, `.`, `-`), never inside a word ("Soil_m / oisture"; visual
 * review 2026-11-17). `<wbr>` adds no character, so copying the link copies the address as written.
 */
function breakable(url: string): ReactNode {
  const parts = url.split(/(?<=[/_#?&=.-])(?=[^/_#?&=.-])/u);
  return parts.length < 2 ? url : parts.map((part, index) => <Fragment key={index}>{index ? <wbr /> : null}{part}</Fragment>);
}
const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The inline references in a body, longest known names first; a web address is always group `url`; `[3]` is group `cite` when asked for. */
function tokens(names: string[], cites = false): RegExp {
  const known = names.length ? String.raw`|(?<klead>^|[\s(])(?<known>@(?:${names.map(escapeRe).join('|')}))(?![\p{L}\p{N}])` : '';
  const cite = cites ? String.raw`|\[(?<cite>\d{1,3})\]` : '';
  return new RegExp(String.raw`(?<url>${URL_TOKEN})${known}|(?<mlead>^|[\s(])(?<mention>@[\p{L}][\p{L}\p{M}'-]*(?:(?<=['’]s) assistant\b)?)|(?<tlead>^|[\s(\-\u2013\u2014/,])#(?<task>\d{1,6})\b|\[\[(?<wiki>[^\]\n]{1,120})\]\]${cite}`, 'gu');
}

/** What may not stand alone at a line's edge next to a chip or a code span: the punctuation after it, and an opening bracket before it. */
const TRAILING = /^[.,;:!?)\]}…”’"']+/u;
const OPENING = /[([{“‘"']$/u;
/**
 * A chip or a code span keeps the punctuation it touches on its line (round 15: "Volunteer rota" with ";" alone at the next line's start, and
 * "(" left at the end of a line before "#2"): the pair is one unbreakable run, while the words inside a long code span still wrap.
 */
export function glue(parts: ReactNode[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!isValidElement(part) || !gluable.has(part)) { out.push(part); continue; }
    const before = out[out.length - 1];
    const lead = typeof before === 'string' ? OPENING.exec(before)?.[0] ?? '' : '';
    const next = parts[index + 1];
    const tail = typeof next === 'string' ? TRAILING.exec(next)?.[0] ?? '' : '';
    if (!lead && !tail) { out.push(part); continue; }
    if (lead) out[out.length - 1] = (before as string).slice(0, -lead.length);
    out.push(<span key={`${keyPrefix}g${index}`} className="msg-glue">{lead}{part}{tail}</span>);
    if (tail) { parts[index + 1] = (next as string).slice(tail.length); }
  }
  return out.filter((part) => part !== '');
}
/** The elements `glue` keeps together with their punctuation: the chips and the code spans of a text. */
const gluable = new WeakSet<object>();
const mark = <T extends object>(element: T): T => { gluable.add(element); return element; };

/**
 * What turns a run of plain text into its chips and links: `@person`, `#4`, `[[Page]]`, a web address and, when asked, `[3]` (#1671: a task's description
 * draws its Markdown with these same chips). `linked={false}` keeps an address as plain text, for a surface that is itself a link.
 */
export function useReferenceChips({ people = null, linked = true, cite }: { people?: readonly NamedPerson[] | null; linked?: boolean; cite?: (index: number) => ReactNode | null }) {
  const inRouter = useInRouterContext();
  const opens = inRouter && linked;
  const names = [...(people ?? [])].sort((a, b) => b.name.length - a.name.length);
  const reference = tokens(names.map((person) => person.name), cite !== undefined);
  /** A run of plain text: the references in it as chips and links. */
  return (text: string, keyPrefix: string): ReactNode[] => {
    const parts: ReactNode[] = [];
    let last = 0;
    let key = 0;
    for (const match of text.matchAll(reference)) {
      const groups = match.groups!;
      const lead = groups.mlead ?? groups.klead ?? groups.tlead ?? '';
      const start = match.index! + lead.length;
      if (start > last) parts.push(text.slice(last, start));
      // A former map or thought address (C-75) is the plain text it was written as: the place it named is gone.
      const old = groups.url ? oldMapAddress(groups.url) : false;
      const own = groups.url && !old ? ownAddress(groups.url) : null;
      if (old) parts.push(<span key={`${keyPrefix}${key++}`} data-ref="old-map">{groups.url}</span>);
      // Any other address of this same Flux opens inside it, with no web card (#1647): what it names is a chip, any other page a plain link.
      else if (own && own.kind === 'page') parts.push(opens ? <RefLink key={`${keyPrefix}${key++}`} className="msg-link" data-ref="own" to={own.path}>{breakable(groups.url!)}</RefLink> : <span key={`${keyPrefix}${key++}`}>{groups.url}</span>);
      else if (own) parts.push(mark(inRouter ? <OwnChip key={`${keyPrefix}${key++}`} link={own} linked={linked} /> : <OwnKind key={`${keyPrefix}${key++}`} link={own} />));
      else if (groups.url) parts.push(linked ? <a key={`${keyPrefix}${key++}`} className="msg-link" href={groups.url} target="_blank" rel="noopener noreferrer nofollow">{breakable(groups.url)}</a> : <span key={`${keyPrefix}${key++}`}>{groups.url}</span>);
      else if (groups.known || groups.mention) {
        const name = (groups.known ?? groups.mention!).slice(1);
        const named = names.find((person) => person.name === name);
        const agent = named?.kind === 'agent' || /['’]s assistant$/.test(name);
        parts.push(mark(<span key={`${keyPrefix}${key++}`} className={`ref-chip ref-chip--person${agent ? ' ref-chip--agent' : ''}`} data-ref="person">
          {agent ? <Kreska size={12} className="ref-chip__k" {...(named?.colour ? { hue: named.colour } : {})} /> : <span className="ref-chip__face" aria-hidden="true" data-initials={initials(name)} />}
          <span className="ui-vh">@</span>{name}</span>));
      }
      // A task's and a page's chip opens what it names (train 37 row 9), except on a surface that is itself a link or outside the app's pages.
      else if (groups.task) parts.push(mark(opens
        ? <RefChipOpen key={`${keyPrefix}${key++}`} kind="task" value={groups.task} className="ref-chip ref-chip--task"><Icon name="tasks" size={12} />#{groups.task}</RefChipOpen>
        : <span key={`${keyPrefix}${key++}`} className="ref-chip ref-chip--task" data-ref="task"><Icon name="tasks" size={12} />#{groups.task}</span>));
      else if (groups.wiki) parts.push(mark(opens
        ? <RefChipOpen key={`${keyPrefix}${key++}`} kind="wiki" value={groups.wiki} className="ref-chip ref-chip--wiki"><Icon name="doc" size={12} />{groups.wiki}</RefChipOpen>
        : <span key={`${keyPrefix}${key++}`} className="ref-chip ref-chip--wiki" data-ref="wiki"><Icon name="doc" size={12} />{groups.wiki}</span>));
      else if (groups.cite) {
        const source = cite?.(Number(groups.cite)) ?? null;
        parts.push(source === null ? match[0] : <Fragment key={`${keyPrefix}${key++}`}>{source}</Fragment>);
      }
      last = match.index! + match[0].length;
      // The composer adds a space after a picked mention and a person types one more out of habit: a mention is followed by one space, never a wide gap.
      if (groups.known || groups.mention) while (text[last] === ' ' && text[last + 1] === ' ') last += 1;
    }
    if (last < text.length) parts.push(text.slice(last));
    return parts;
  };
}

/**
 * The body as formatted text with inline chips and links. `linked={false}` keeps a web address as plain text, for a surface that is
 * itself a link (a nested anchor is invalid); its preview card still comes from LinkPreviews. `cite` turns a `[3]` of an assistant's answer
 * into what the caller draws for source 3 (null leaves the text as it is).
 */
export function MessageText({ body, linked = true, people = null, cite }: { body: string; linked?: boolean; people?: readonly NamedPerson[] | null; cite?: (index: number) => ReactNode | null }) {
  const t = useT('stream');
  // The list Flux appended to an agent's web answer is its own quiet "Sources (N)" disclosure, never raw addresses under the words
  // (founder check, Hubert 2026-11-17).
  const sourcesAt = useMemo(() => webSourcesStart(body), [body]);
  const blocks = useMemo(() => parseMessage(sourcesAt < body.length ? body.slice(0, sourcesAt) : body), [body, sourcesAt]);
  const chips = useReferenceChips({ people, linked, cite });
  /** Text with its marks: bold, italic and code, the references inside them kept (code is the exception: it is only text). */
  const inline = (nodes: MessageInline[], keyPrefix: string): ReactNode[] => glue(nodes.flatMap<ReactNode>((node, index): ReactNode[] => {
    const key = `${keyPrefix}${index}`;
    switch (node.kind) {
      case 'text': return chips(node.text, `${key}-`);
      case 'bold': return [<strong key={key} className="msg-strong">{inline(node.children, `${key}-`)}</strong>];
      case 'italic': return [<em key={key} className="msg-em">{inline(node.children, `${key}-`)}</em>];
      case 'code': return [mark(<code key={key} className="msg-code">{node.text}</code>)];
    }
  }), keyPrefix);
  return <>{blocks.map((block, index) => {
    switch (block.kind) {
      case 'text': return <Fragment key={`p${index}`}>{inline(block.inline, `p${index}-`)}</Fragment>;
      case 'quote': return <blockquote key={`q${index}`} className="msg-quote" aria-label={block.author ? t('stream.quote.from', { author: block.author }) : t('stream.quote.plain')}>
        {block.author ? <cite className="msg-quote__author">{block.author}</cite> : null}
        <span className="msg-quote__text">{inline(block.inline, `q${index}-`)}</span>
      </blockquote>;
      case 'list': {
        const items = block.items.map((item, at) => <li key={at}>{inline(item, `l${index}-${at}-`)}</li>);
        return block.ordered ? <ol key={`l${index}`} className="msg-list" start={block.start}>{items}</ol> : <ul key={`l${index}`} className="msg-list">{items}</ul>;
      }
      case 'code': return <CodeBlock key={`c${index}`} code={block.text} lang={block.lang} />;
    }
  })}{sourcesAt < body.length ? <WebSources block={body.slice(sourcesAt)} linked={linked} /> : null}</>;
}

/** A readable title from a web address alone: the reader's browser fetches no page. */
function addressTitle(url: URL) {
  const segment = url.pathname.split('/').filter(Boolean).pop();
  if (!segment) return url.hostname.replace(/^www\./, '');
  try { return decodeURIComponent(segment).replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[-_+]+/g, ' ').trim() || url.hostname; } catch { return segment; }
}

/**
 * A preview card for each web address in the text (at most three): the site, its domain, a title and three lines under it. With the
 * page's own title and description (fetched by the server when the operator allows it, #469) those are shown; until then, and for
 * a page that says nothing, the title is read from the address and the third line is the address.
 */
export function LinkPreviews({ body, projectId, messageId }: { body: string; projectId: string; messageId: string | null }) {
  const t = useT('stream');
  const fetched = useLinkPreviews(projectId, messageId, body);
  // The addresses of the message that get a card: the one rule the server shares, which leaves out what Flux's own list holds (#1222)
  // and this Flux's own addresses, which are chips in the text (#1647); a former map address is one of them, plain text with no card (C-75).
  const urls = messageLinkUrls(body, typeof window === 'undefined' ? null : window.location.origin);
  const cards = urls.flatMap((raw) => { try { return [{ raw, url: new URL(raw) }]; } catch { return []; } });
  if (!cards.length) return null;
  return <ul className="link-previews" aria-label={cards.length === 1 ? t('stream.preview.one') : t('stream.preview.many')}>{cards.map(({ raw, url }) => {
    const page = fetched.get(raw);
    return <li key={raw}>
      <a className="link-preview" href={raw} target="_blank" rel="noopener noreferrer nofollow" data-page={page?.description ? 'described' : page?.title ? 'titled' : 'address'}>
        <span className="link-preview__site"><Icon name="link" size={12} />{url.hostname.replace(/^www\./, '')}</span>
        <strong>{page?.title ?? addressTitle(url)}</strong>
        <small>{page?.description ?? (url.pathname.length > 1 ? breakable(`${url.hostname}${url.pathname}`) : t('stream.preview.newTab'))}</small>
      </a>
    </li>;
  })}</ul>;
}
