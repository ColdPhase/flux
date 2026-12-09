import { createHash } from 'node:crypto';
import {
  SEARCH_FILTER_TYPES, SEARCH_LIMITS, WORK_STATUSES, agentWords, joinHyphenatedWords, removedName, viaName,
  type SearchFilterType, type SearchQuery, type SearchResponse, type SearchResult,
} from '@flux/contracts';
import { InvalidInputError } from '../access/errors.js';
import type { Principal } from '../principal.js';
import { markSearchWords, type SearchMarks } from './marks.js';
import { isMessageKind, pinnedFirst } from './pinned.js';
import type { SearchPlan, SearchPorts, SearchRow } from './ports.js';
import { SEARCH_SOURCES, searchKindsOf, searchPlaceOf } from './sources.js';

// Search across Flux (issue #114, foundation 8.12). The access policy decides the audiences the
// reader may see now and the rows compose them into SQL before ranking, limits and
// highlighting, so no result, snippet or `next` cursor ever reflects a hidden object.
// The cursor is sealed to the reader and to the exact query, and carries only the position of
// the last visible result.
//
// Two ways to match (F-042, #1293). A query of plain words is answered by the BM25 index: any of the words, the company languages' stems (C-84),
// accents folded, the word being typed also as a prefix, a title also with a typo, ranked by how rare the words are. A query that uses
// the web search syntax (quotes, `or`, `-word`) asks for exactly what it says and is answered by the exact index, every word required.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORD = /[\p{L}\p{N}]+/gu;
const MAX_PREFIX_WORDS = 12;

export class CursorInvalidError extends InvalidInputError {
  constructor() { super('The cursor does not belong to this search; start again without it', 'CURSOR_INVALID'); }
}

function reader(principal: Principal) {
  if ((principal.kind !== 'human' && principal.kind !== 'agent') || !principal.id) throw new InvalidInputError('A signed-in person is required');
  return principal.id;
}

/**
 * The `to_tsquery` form of what the person is typing: every word, the last one as a prefix. Only
 * letters and digits reach it, so it cannot carry query operators. Queries that use the web
 * search syntax (quotes, `or`, `-word`) are left to `websearch_to_tsquery` alone.
 */
/** Whether the text uses web search syntax: quotes, `or` or `-word`. */
export function usesSearchSyntax(text: string) {
  return /["]|(^|\s)-|(^|\s)or(\s|$)/i.test(text);
}

/** The task number a query names on its own ("#12" or "12"), or null (#276). */
export function taskNumberQuery(text: string): number | null {
  const match = /^#?(\d{1,9})$/.exec(text.trim());
  return match ? Number(match[1]) : null;
}

export function prefixQuery(text: string): string | null {
  if (usesSearchSyntax(text)) return null;
  // A number names one task exactly: "#2" does not also mean #20 or #215.
  if (taskNumberQuery(text) !== null) return null;
  if (!/[\p{L}\p{N}]$/u.test(text)) return null;
  const words = (text.match(WORD) ?? []).slice(-MAX_PREFIX_WORDS).map((word) => word.toLowerCase());
  if (!words.length) return null;
  const last = words.pop()!;
  return [...words, `${last}:*`].join(' & ');
}

/**
 * What the query asks for, in web search syntax: whether it has a positive word (quoted words
 * count, a quoted `"or"` too), an exclusion (`-word`, `-"a phrase"`) and an unquoted `or`.
 */
export function searchGrammar(text: string) {
  let positive = false; let negation = false; let or = false;
  let quoted = false; let token = ''; let tokenNegated = false; let tokenQuoted = false;
  const flush = () => {
    if (token) {
      const word = /[\p{L}\p{N}]/u.test(token);
      if (!tokenQuoted && !tokenNegated && token.toLowerCase() === 'or') or = true;
      else if (tokenNegated) negation = true;
      else if (word) positive = true;
    }
    token = ''; tokenNegated = false; tokenQuoted = false;
  };
  for (const char of text) {
    if (char === '"') { quoted = !quoted; tokenQuoted = true; continue; }
    if (!quoted && /\s/u.test(char)) { flush(); continue; }
    if (!quoted && !token && !tokenQuoted && char === '-') { tokenNegated = true; continue; }
    token += char;
  }
  flush();
  return { positive, negation, or };
}

/** Unsupported grammar is refused rather than answered incompletely. */
export function checkSearchGrammar(text: string) {
  const grammar = searchGrammar(text);
  if (!grammar.positive && grammar.negation) throw new InvalidInputError('Search for at least one word, not only words to leave out', 'QUERY_NEEDS_WORD');
  if (grammar.or && grammar.negation) throw new InvalidInputError('Leaving words out (-word) cannot be combined with “or”', 'QUERY_UNSUPPORTED');
  return grammar;
}

export interface NormalizedSearch {
  text: string;
  type: SearchFilterType | null;
  place: SearchPlan['place'];
  author: SearchPlan['author'];
  cursor: string | null;
  limit: number;
}

export function normalizeSearch(query: Partial<SearchQuery> | null | undefined): NormalizedSearch {
  const raw = typeof query?.q === 'string' ? query.q : '';
  const text = raw.replace(/\s+/gu, ' ').trim();
  if (!text) throw new InvalidInputError('Type something to search for', 'QUERY_REQUIRED');
  if (text.length > SEARCH_LIMITS.query) throw new InvalidInputError(`A search is at most ${SEARCH_LIMITS.query} characters`, 'QUERY_TOO_LONG');
  checkSearchGrammar(text);
  let type: SearchFilterType | null = null;
  if (query?.type !== undefined && query.type !== null && (query.type as string) !== '') {
    if (!SEARCH_FILTER_TYPES.includes(query.type)) throw new InvalidInputError('Unknown result type', 'INVALID_TYPE');
    type = query.type;
  }
  let place: SearchPlan['place'] = null;
  if (query?.place) {
    const match = /^(project|dm):(.+)$/.exec(query.place);
    if (match && UUID.test(match[2]!)) place = { type: match[1] as 'project' | 'dm', id: match[2]!.toLowerCase() };
    else throw new InvalidInputError('Place must be project:<id> or dm:<id>', 'INVALID_PLACE');
  }
  let author: SearchPlan['author'] = null;
  if (query?.author) {
    const match = /^(human|agent):([A-Za-z0-9_-]{1,64})$/.exec(query.author);
    if (!match) throw new InvalidInputError('Author must be human:<id> or agent:<id>', 'INVALID_AUTHOR');
    author = { kind: match[1] as 'human' | 'agent', id: match[2]! };
  }
  const limit = query?.limit === undefined ? SEARCH_LIMITS.pageDefault : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMITS.pageMax) throw new InvalidInputError(`limit must be 1–${SEARCH_LIMITS.pageMax}`, 'INVALID_LIMIT');
  const cursor = typeof query?.cursor === 'string' && query.cursor ? query.cursor : null;
  return { text, type, place, author, cursor, limit };
}

/** What a cursor is sealed to besides the reader: the query and its filters, not the page size. */
function cursorScope(search: NormalizedSearch) {
  const place = search.place ? `${search.place.type}:${search.place.id}` : '';
  const author = search.author ? `${search.author.kind}:${search.author.id}` : '';
  return createHash('sha256').update(JSON.stringify([search.text, search.type ?? '', place, author])).digest('base64url');
}

/** A task's number and status for its row (#514), when the row has both. */
function taskOf(row: SearchRow): SearchResult['task'] {
  const status = WORK_STATUSES.find((known) => known === row.status);
  return row.kind === 'work' && row.workNumber !== null && status ? { number: row.workNumber, status } : undefined;
}

/** A person author as every view names them: "Stefan Kowal (removed)" once they left the company or were removed (#1424, 2026-11-17). */
const personName = (row: SearchRow) => (row.authorRemoved ? removedName(row.authorName ?? '') : row.authorName ?? '');

function toResult(row: SearchRow, marks: SearchMarks | null, reader: string): SearchResult {
  const source = SEARCH_SOURCES[row.kind];
  const task = taskOf(row);
  const marked = (text: SearchRow['title']) => (marks ? markSearchWords(text, marks) : text);
  const main = marked(source.textIsTitle && row.snippet ? row.snippet : row.title);
  return {
    id: `${row.kind}:${row.objectId}${row.version !== null && row.kind === 'doc' ? `:${row.version}` : ''}`,
    kind: row.kind,
    label: source.label(row),
    title: main.length ? main : [{ text: 'Untitled', match: false }],
    snippet: source.textIsTitle || !row.snippet ? null : marked(row.snippet),
    ...(task ? { task } : {}),
    place: searchPlaceOf(row),
    author: row.author?.kind === 'agent' ? agentWords(row.authorName ?? 'Agent', row.agentOwnerName) : row.via && row.authorName ? viaName(personName(row), row.via, row.viaAgent) : row.authorName === null ? null : personName(row),
    ...((row.kind === 'person' ? row.objectId === reader : row.author?.kind === 'human' && row.author.id === reader) ? { mine: true as const } : {}),
    ...(row.author?.kind === 'agent' || row.viaAgent ? { byAgent: true as const } : {}),
    ...(row.agentColour && (row.author?.kind === 'agent' || row.viaAgent) ? { agentColour: row.agentColour } : {}),
    at: row.at.toISOString(),
    target: source.target(row),
  };
}

const EMPTY: SearchResponse = { items: [], next: null };

/** A cursor position's instant in microseconds (PostgreSQL `timestamptz::text`), so two sources order equal instants alike. */
function microsOf(text: string): bigint {
  const match = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?([+-]\d\d)(?::?(\d\d))?$/.exec(text);
  if (!match) return 0n;
  const [, y, mo, d, h, mi, s, f = '', oh, om = '00'] = match;
  const offset = (Math.abs(Number(oh)) * 60 + Number(om)) * (oh!.startsWith('-') ? -1 : 1) * 60_000;
  return BigInt(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - offset) * 1000n + BigInt(f.padEnd(6, '0'));
}

/** Rank, then time, then row: the order both sources sort by. Negative when `a` comes first. */
function byPosition(a: SearchRow, b: SearchRow): number {
  const score = Number(b.position.score) - Number(a.position.score);
  if (score) return score;
  const at = microsOf(b.position.at) - microsOf(a.position.at);
  if (at) return at < 0n ? -1 : 1;
  const id = BigInt(b.position.id) - BigInt(a.position.id);
  return id === 0n ? 0 : id < 0n ? -1 : 1;
}

/** Two lists, each best first, as one (the SQL rows and the encrypted workspaces' rows, F-030 S2b). */
function mergeRows(a: SearchRow[], b: SearchRow[]): SearchRow[] {
  if (!b.length) return a;
  const out: SearchRow[] = [];
  let i = 0; let j = 0;
  while (i < a.length || j < b.length) out.push(j >= b.length || (i < a.length && byPosition(a[i]!, b[j]!) <= 0) ? a[i++]! : b[j++]!);
  return out;
}

const NO_SEALED = { rows: [], unavailable: [] as string[], work: { postings: 0, terms: 0, documents: 0 } };

export function createSearchUseCases<C>(ports: SearchPorts<C>) {
  async function prepare(principal: Principal, query: Partial<SearchQuery>) {
    const me = reader(principal);
    const search = normalizeSearch(query);
    const scope = cursorScope(search);
    const after = search.cursor ? ports.cursors.open(principal, scope, search.cursor) : null;
    if (search.cursor && !after) throw new CursorInvalidError();
    // A hyphenated word is one word ("mock-up" is "mockup"): the words and the word being typed are taken from the joined text.
    const joined = joinHyphenatedWords(search.text);
    const plan: SearchPlan = {
      text: search.text,
      prefix: prefixQuery(joined),
      fuzzy: !usesSearchSyntax(search.text),
      number: taskNumberQuery(search.text),
      words: (joined.match(WORD) ?? []).map((word) => word.toLowerCase()).join(' '),
      kinds: search.type ? searchKindsOf(search.type) : null,
      place: search.place,
      author: search.author,
      after,
      limit: search.limit,
      reader: me,
      anyWord: !usesSearchSyntax(search.text),
      cutWeak: !usesSearchSyntax(search.text),
    };
    // Access is decided now, on every request: a revocation applies to the very next search.
    const audiences = await ports.access.audiences(principal);
    const searchable = /[\p{L}\p{N}]/u.test(search.text);
    // Plain words go to the BM25 index; the web search syntax stays exact. The result text is marked by the words the index matched by.
    const ranked = !usesSearchSyntax(search.text);
    const words = plan.words ? plan.words.split(' ') : [];
    const marks: SearchMarks | null = ranked ? { words, typing: plan.prefix !== null ? words[words.length - 1] ?? null : null } : null;
    return { plan, scope, audiences, searchable, ranked, marks };
  }

  return {
    async search(principal: Principal, query: Partial<SearchQuery>): Promise<SearchResponse> {
      const { plan, scope, audiences, searchable, ranked, marks } = await prepare(principal, query);
      if (!searchable || !audiences.length) return EMPTY;
      const [sqlRows, sealed] = await Promise.all([
        ranked ? ports.rows.ranked(audiences, plan) : ports.rows.page(audiences, plan),
        ports.sealed ? ports.sealed.search(audiences, plan) : Promise.resolve(NO_SEALED),
      ]);
      // Encrypted workspaces answer from their in-memory index; both sources are already past the cursor, so the merge resumes after it.
      const rows = mergeRows(sqlRows, sealed.rows);
      const page = rows.slice(0, plan.limit);
      const more = rows.length > plan.limit;
      // A pinned message is marked and stands first among the page's messages (C-74); the cursor keeps the ranked order.
      const pinned = ports.pins ? await ports.pins.pinnedAmong(page.flatMap((row) => (isMessageKind(row.kind) ? [row.objectId] : []))) : new Set<string>();
      // A sub-page names the pages above it (C-83): "Lending rules › Deposits".
      const docs = page.flatMap((row) => (row.kind === 'doc' && row.projectId ? [{ id: row.objectId, projectId: row.projectId }] : []));
      const paths = ports.docPaths && docs.length ? await ports.docPaths.pathsOf(docs) : new Map<string, string[]>();
      const items = page.map((row) => {
        const path = row.kind === 'doc' ? paths.get(row.objectId) : undefined;
        return { ...toResult(row, marks, plan.reader), ...(isMessageKind(row.kind) && pinned.has(row.objectId) ? { pinned: true as const } : {}),
          ...(path?.length ? { path } : {}) };
      });
      return {
        items: pinnedFirst(items, (item) => isMessageKind(item.kind), (item) => item.pinned === true),
        next: more ? ports.cursors.seal(principal, scope, page[page.length - 1]!.position) : null,
        ...(sealed.unavailable.length ? { sealedUnavailable: sealed.unavailable } : {}),
      };
    },

    /** Test support (served only with test failure injection): rows examined by this search. */
    async explain(principal: Principal, query: Partial<SearchQuery>) {
      const { plan, audiences, searchable } = await prepare(principal, query);
      const none = { rows: 0, indexRows: 0, searchBuffers: 0, buffers: 0, indexScans: 0, lookups: 0, nodes: [] as string[] };
      const sealed = searchable && ports.sealed ? (await ports.sealed.search(audiences, plan)).work : { postings: 0, terms: 0, documents: 0 };
      return { ...(searchable ? await ports.rows.explain(audiences, plan) : none), sealed };
    },
  };
}
