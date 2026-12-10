import { Fragment, type ReactNode } from 'react';
import { removedName, type SearchKind, type SearchPlace, type SearchResult, type SearchText } from '@flux/contracts';
import { formatDate, formatTime, Rich, useT, type T } from '../i18n';
import { Icon, Kreska, StatusGlyph, TASK_STATE_WORD, type IconName } from '../ui';
import { plainSnippet } from './plain';
import { useRouteLoaderData } from 'react-router';
import { SpaceFace } from '../ui/SpaceFace';
import { PersonPhoto } from '../ui/Avatar';
import { FileIcon } from '../composer/Attachments';
import type { ShellData } from '../app/data';

// One search result as Search.dc.html draws it (#870): a 28 px tile for what it is, the matching text with the matched
// words marked, and one line of where it lives, who wrote it and when. The groups are `groups.ts`.

const ICONS: Record<Exclude<SearchKind, 'project' | 'message' | 'dm_message' | 'file'>, IconName> = {
  work: 'tasks', doc: 'doc', comment: 'comment', decision: 'flag', person: 'people',
};

const DAY = { month: 'short', day: 'numeric' } as const;
const DAY_YEAR = { month: 'short', day: 'numeric', year: 'numeric' } as const;

export function when(iso: string) {
  const date = new Date(iso);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return formatTime(date);
  return date.getFullYear() === now.getFullYear() ? formatDate(date, DAY) : formatDate(date, DAY_YEAR);
}

export function Highlighted({ parts }: { parts: SearchText }) {
  return <>{parts.map((part, index) => (part.match ? <mark key={index} className="sr__hit">{part.text}</mark> : <span key={index}>{part.text}</span>))}</>;
}

/** Where a result lives, in a few plain words. */
export function placeText(t: T, place: SearchPlace) {
  switch (place.type) {
    case 'project': return place.name;
    case 'dm': return t('search.row.withName', { name: place.name });
    case 'workspace': return place.name;
    default: return t('search.row.onlyYou');
  }
}

/**
 * The server's own words for what a result is (`SearchResult.label`, written in English by the search service), by the words it writes: the
 * ones this list draws are shown in the language in use; any other label is shown as the server wrote it.
 */
const SERVER_LABELS: Record<string, string> = {
  'Comment on a Wiki page': 'search.label.comment', // i18n-skip: the server's own text, the key to its translation
  'Decision · Accepted': 'search.label.decisionAccepted', // i18n-skip: the server's own text, the key to its translation
  'Decision · Proposed': 'search.label.decisionProposed', // i18n-skip: the server's own text, the key to its translation
  'Decision · Replaced': 'search.label.decisionReplaced', // i18n-skip: the server's own text, the key to its translation
};
const kindLabel = (t: T, result: SearchResult) => (SERVER_LABELS[result.label] ? t(SERVER_LABELS[result.label]!) : result.label);

/** The initials of an author's name, for the tile of a message. */
function initials(author: string | null): string {
  const words = (author ?? '').split(/\s+/).filter(Boolean);
  return words.slice(0, 2).map((word) => word[0]!.toUpperCase()).join('');
}

function Tile({ result }: { result: SearchResult }) {
  const { task } = result;
  if (task) return <span className="sr__ic sr__ic--work" aria-hidden="true"><StatusGlyph status={task.status} size={14} /></span>;
  if (result.kind === 'project') return <span className="sr__ic sr__ic--project" aria-hidden="true"><ProjectFace result={result} /></span>;
  // A person found by name: their photo over their initials (F-039). A message names its author by name only, so it keeps the initials.
  if (result.kind === 'person') {
    return <span className="sr__ic sr__ic--person" aria-hidden="true">{initials(plainTitle(result))}<PersonPhoto id={result.target.type === 'person' ? result.target.userId : null} px={28} /></span>;
  }
  // A file found by what it says (C-63): its own page icon, as the message shows it, over the tile.
  if (result.kind === 'file') return <span className="sr__ic sr__ic--file" aria-hidden="true"><FileIcon name={plainTitle(result)} size={20} /></span>;
  if (result.kind === 'message' || result.kind === 'dm_message') {
    // An agent's message, or an agent's answer a person showed everyone, is its Kreska in its colour, as the message draws it (#1528).
    if (result.byAgent) {
      return <span className="sr__ic sr__ic--agent" aria-hidden="true"><Kreska size={28} {...(result.agentColour ? { hue: result.agentColour } : {})} /></span>;
    }
    const letters = initials(result.author);
    return <span className="sr__ic sr__ic--person" aria-hidden="true">{letters || <Icon name="chat" size={14} />}</span>;
  }
  return <span className={`sr__ic sr__ic--${result.kind}`} aria-hidden="true"><Icon name={ICONS[result.kind]} size={14} /></span>;
}

const plainTitle = (result: SearchResult) => result.title.map((part) => part.text).join('');

/**
 * The title as it reads: a message's matching words are a slice of its Markdown, so they read as the message does, a Wiki
 * page's `[[Opening checklist]]` as its title and no other mark (round 15 new k).
 */
const shownTitle = (result: SearchResult): SearchText => (result.kind === 'message' || result.kind === 'dm_message'
  ? plainSnippet(result.title) ?? result.title : result.title);

/** A space's tile in its result: the icon the shell knows for it (F-040), or its letter. */
function ProjectFace({ result }: { result: SearchResult }) {
  const shell = useRouteLoaderData('app') as ShellData | undefined;
  const projectId = result.target.type === 'project' ? result.target.projectId : null;
  const icon = shell?.reachableSpaces.find((space) => space.id === projectId)?.icon;
  return <SpaceFace name={plainTitle(result)} icon={icon} size={28} />;
}

/** One piece of a result's second line: a plain string, or what is drawn together with the same in words for the row's name. */
type Line = string | { text: string; node: ReactNode; quote?: boolean };
const lineText = (line: Line) => (typeof line === 'string' ? line : line.text);
const lineNode = (line: Line) => (typeof line === 'string' ? line : line.node);
const quoted = (t: T, snippet: SearchText): Line => {
  const text = t('search.row.quoteText', { words: snippet.map((part) => part.text).join('') });
  return { text, node: <span key="snip"><Rich area="search" k="search.row.quote" components={[<Highlighted parts={snippet} />]} /></span>, quote: true };
};
const isQuote = (line: Line) => typeof line !== 'string' && !!line.quote;
const written = (result: SearchResult): Line => ({ text: when(result.at), node: <time key="at" dateTime={result.at}>{when(result.at)}</time> });

/** The second line: the words the group does not already say, then where it lives and when it was written. */
function meta(t: T, result: SearchResult): Line[] {
  return pieces(t, result).filter((line): line is Line => !!line);
}

function pieces(t: T, result: SearchResult): Array<Line | null> {
  const place = result.place;
  // In a DM with the author, "With Ari · Ari" would say the same thing twice. The reader is "Kasia Wójcik (you)", as everywhere a person is
  // named as an author (design §5 "Naming people", personas-37).
  const author = result.author && !(place.type === 'dm' && (place.name === result.author || removedName(place.name) === result.author)) ? t('search.row.named', { name: result.author, mine: result.mine ? 'yes' : 'no' }) : null;
  const where = placeText(t, place);
  const { task } = result;
  if (task) return [`#${task.number}`, TASK_STATE_WORD[task.status], where];
  switch (result.kind) {
    // A pinned message carries "Pinned" first, with the pin glyph (C-74, #1615).
    case 'message': case 'dm_message': return [result.pinned ? { text: t('search.row.pinned'), node: <span key="pin" className="sr__pinned"><Icon name="pin" size={12} />{t('search.row.pinned')}</span> } : null, author, where, written(result)];
    case 'doc': {
      // A sub-page names the pages above it (C-83): "Tool library › Lending rules", or "Lending rules" before the matched words.
      const snippet = plainSnippet(result.snippet);
      const path = result.path?.length ? result.path.join(' › ') : null;
      return snippet ? [path, quoted(t, snippet)] : [path && where ? `${where} › ${path}` : path ?? where];
    }
    case 'file': {
      // Who sent it, where and when, as a file found by its name says, then what it says where it matched (led by the page, for a PDF): two
      // files of one name sent twice are told apart by their first words, never two identical rows (round 15 new P2-3).
      const snippet = plainSnippet(result.snippet);
      const page = result.target.type === 'file' || result.target.type === 'dm_file' || result.target.type === 'page_file' ? result.target.page : undefined;
      return snippet ? [author, where, written(result), page ? t('search.row.page', { page }) : null, quoted(t, snippet)] : [author, where, written(result)];
    }
    case 'project': return [];
    case 'person': return result.label.endsWith('Guest') ? [t('search.row.guest')] : [];
    default: return [kindLabel(t, result), where];
  }
}

/**
 * The row's accessible name: the title, then each piece of the second line, set apart by commas. The drawn " · " is hidden from a
 * screen reader, which would otherwise run the pieces together ("Ada KowalskaCommunity garden sensors18:45").
 */
export function resultName(t: T, result: SearchResult) {
  return [personTitle(t, result) ?? shownTitle(result).map((part) => part.text).join(''), ...meta(t, result).map(lineText)].join(', ');
}

/** A person found by name who is the reader: "Ana Costa (you)", as People names them (personas-37). */
const personTitle = (t: T, result: SearchResult) => (result.kind === 'person' && result.mine ? t('search.row.named', { name: plainTitle(result), mine: 'yes' }) : null);

const pieceNodes = (lines: Line[]) => lines.map((line, index) => <Fragment key={index}>{index ? <span aria-hidden="true"> · </span> : null}<span>{lineNode(line)}</span></Fragment>);

/** The body of a row; the caller supplies the option element. */
export function ResultBody({ result }: { result: SearchResult }) {
  const t = useT('search');
  const lines = meta(t, result);
  const plain = result.kind === 'message' || result.kind === 'dm_message';
  return (
    <>
      <Tile result={result} />
      <span className="sr__main">
        <span className={`sr__title${plain ? ' sr__title--text' : ''}`}><Highlighted parts={shownTitle(result)} />{personTitle(t, result) ? <span> {t('search.row.you')}</span> : null}</span>
        {lines.length > 1 && isQuote(lines[lines.length - 1]!) ? (
          // Who, where and when give way first, the quote with the matched words last (round 15 confirm S3: a long space name cut "Rye 720" out).
          <span className="sr__meta sr__meta--quote">
            <span className="sr__lead">{pieceNodes(lines.slice(0, -1))}</span><span className="sr__sep" aria-hidden="true"> · </span>
            <span className="sr__quote">{lineNode(lines[lines.length - 1]!)}</span>
          </span>
        ) : lines.length ? <span className="sr__meta">{pieceNodes(lines)}</span> : null}
      </span>
      <kbd className="sr__enter" aria-hidden="true">↵</kbd>
    </>
  );
}
