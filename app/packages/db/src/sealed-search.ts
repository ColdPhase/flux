import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { isSearchStopWord, joinHyphenatedWords } from '@flux/contracts';
import { AUDIENCE_KEYS, type SearchAudienceRows, type SearchKindRow, type SearchPlanRows, type SearchRowRecord, type SearchTextRow } from './repositories/search.js';
import type { DbExecutor } from './repositories/push.js';
import { openRows, sealOf } from './sealing.js';
import { cleanName } from './display-name.js';
import { readChecklist } from './checklist.js';

/**
 * Search in an encrypted workspace (F-030, #655, S2b; docs/product/encrypted-workspaces.md#search). PostgreSQL cannot index
 * ciphertext, and the placeholder rows of `search_documents` hold no text. Each API process therefore keeps an in-memory
 * index per unlocked workspace, built from the opened content on the first search after an unlock and kept current from
 * `search_changes`. It is never written to disk, is dropped when the workspace locks or the process drops its keys, and a
 * workspace whose text exceeds `FLUX_SEALED_SEARCH_MAX_BYTES` is not indexed (it answers `unavailable`).
 *
 * The grammar and the refusals are the SQL path's (the core use case checks them first); matching is the `simple`
 * configuration's: lowercase, no stemming, the last word also as a prefix, websearch quotes, `or` and `-word`, and a title
 * trigram match that tolerates typos. Plain words (`plan.anyWord`, F-042, #1293) match as they do in a plain space, but without
 * stems and accents: any of the words, the word being typed also as a prefix, and a title with a typo in a word of four letters or
 * more; a document ranks first by how many of the words it holds, then by which, a rarer word (within the audience's own documents)
 * weighing more, a word in the title more than one in the body. Scores approximate `ts_rank` and `word_similarity`, so order between the two sources is
 * approximate. Access is decided before this runs: only the partitions of the audience keys the reader may see are read.
 */

/**
 * Bounds on the memory the indexes may take, as ESTIMATED HEAP bytes (not text bytes: each distinct term of a document costs a map entry,
 * a string and an array, so the heap measured 16 to 112 times the text on the test corpora). `tests/app/sealed-search-heap.test.ts`
 * measures the heap after a full GC against the estimate and fails when the estimate falls below it. Per workspace, and across every
 * workspace of the process: an out-of-memory kill of the API drops every key it holds and locks all its encrypted workspaces, so the
 * process total stays well inside the container's memory (`FLUX_API_MEMORY`, 1.5 GiB by default): at most a quarter of it, between
 * 64 MiB and 512 MiB, unless `FLUX_SEALED_SEARCH_PROCESS_MAX_BYTES` says otherwise.
 */
export const SEALED_SEARCH_DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
export const SEALED_SEARCH_DEFAULT_PROCESS_MAX_BYTES = 512 * 1024 * 1024;
const MIN_PROCESS_MAX_BYTES = 64 * 1024 * 1024;
/** An index nobody searched for this long (`FLUX_SEALED_SEARCH_IDLE_MS`) may be evicted to make room for another workspace's. */
const IDLE_EVICT_MS = 5 * 60_000;
/** How long a workspace that did not fit stays unavailable before the next attempt (too large for its own bound / no room in the process). */
const TOO_LARGE_RETRY_MS = 10 * 60_000;
const NO_ROOM_RETRY_MS = 60_000;
/** A row that does not decrypt makes every build fail; the failure is remembered this long instead of repeating the whole pass. */
const FAILURE_CACHE_MS = 15_000;
/**
 * Estimated heap, from measurements after a full GC (tests/app/sealed-search-heap.test.ts keeps them honest), rounded up:
 * a document's object, ids and map entries; a posting (an array element); a new term (map entry, string header, array).
 */
const DOC_OVERHEAD = 1000;
const POSTING_COST = 12;
const TERM_COST = 230;
/** `pg_trgm.word_similarity_threshold` (the `%>` operator the SQL path uses on titles). */
const SIMILARITY = 0.6;
const BODY_CHARS = 100_000;
const WHOLE = 240;
const CHUNK = 500;
/** `search_changes` older than this are pruned (hourly job); an index idle for longer is rebuilt rather than caught up. */
export const SEALED_SEARCH_CHANGE_RETENTION_MS = 24 * 3_600_000;
const REBUILD_AFTER_MS = 23 * 3_600_000;

const WORD = /[\p{L}\p{N}]+/gu;
const wordsOf = (text: string) => text.toLowerCase().match(WORD) ?? [];
/**
 * A hyphenated word's joined form ("mock-up" is also "mockup"), as the BM25 index's joined fields hold it (migration 0085). A match starts only
 * where a word starts: without the look-behind, a 100,000-letter word with no hyphen was tried from every letter to its end, seconds of the API's
 * time per message (pre-review P2-1); the matches are the same, since a match from inside a word would start at that word's beginning anyway.
 */
const HYPHENATED = /(?<![\p{L}\p{N}])[\p{L}\p{N}]+(?:[-\u2010\u2011]+[\p{L}\p{N}]+)+/gu;
export const joinedOf = (text: string) => (text.match(HYPHENATED) ?? []).map((word) => joinHyphenatedWords(word).toLowerCase());

/** Trigrams of `text` in order, with duplicates, as pg_trgm pads each word: two spaces before, one after. */
function trigramsOf(text: string): string[] {
  const out: string[] = [];
  for (const word of wordsOf(text)) {
    const chars = Array.from(`  ${word} `);
    for (let i = 0; i + 3 <= chars.length; i++) out.push(chars[i]! + chars[i + 1]! + chars[i + 2]!);
  }
  return out;
}

/** `word_similarity(query, title)`: the best share of the query's trigrams in a continuous extent of the title's. */
function wordSimilarity(query: ReadonlySet<string>, title: string[]): number {
  if (!query.size || !title.length) return 0;
  let best = 0;
  const reach = query.size * 3 + 8;
  for (let start = 0; start < title.length; start++) {
    if (!query.has(title[start]!)) continue;
    const seen = new Set<string>(); const extent = new Set<string>();
    let count = 0;
    for (let at = start; at < title.length && at - start < reach; at++) {
      const gram = title[at]!;
      extent.add(gram);
      if (query.has(gram) && !seen.has(gram)) { seen.add(gram); count++; }
      best = Math.max(best, count / (query.size + extent.size - count));
      if (count === query.size) break;
    }
  }
  return best;
}

export interface Clause { words: string[]; phrase: boolean }
export interface Group { positive: Clause[]; negative: Clause[] }

/** `websearch_to_tsquery` as groups joined by OR; inside a group every positive clause and no negative one must match. */
export function parseWebSearch(text: string): Group[] {
  const groups: Group[] = [{ positive: [], negative: [] }];
  const current = () => groups[groups.length - 1]!;
  let at = 0;
  while (at < text.length) {
    if (/\s/u.test(text[at]!)) { at++; continue; }
    let negated = false;
    if (text[at] === '-' && at + 1 < text.length && !/\s/u.test(text[at + 1]!)) { negated = true; at++; }
    const into = () => (negated ? current().negative : current().positive);
    if (text[at] === '"') {
      const end = text.indexOf('"', at + 1);
      const words = wordsOf(text.slice(at + 1, end < 0 ? text.length : end));
      at = end < 0 ? text.length : end + 1;
      if (words.length) into().push({ words, phrase: true });
      continue;
    }
    let end = at;
    while (end < text.length && !/\s/u.test(text[end]!)) end++;
    const raw = text.slice(at, end);
    at = end;
    if (!negated && raw.toLowerCase() === 'or') { if (current().positive.length) groups.push({ positive: [], negative: [] }); continue; }
    for (const word of wordsOf(raw)) into().push({ words: [word], phrase: false });
  }
  return groups.filter((group) => group.positive.length);
}

export interface Compiled {
  groups: Group[];
  /** The prefix query: every word, the last as a prefix. */
  prefix: { exact: string[]; last: string } | null;
  fuzzy: boolean;
  queryGrams: Set<string>;
  /** Plain words: any of them matches, and rarer words weigh more. */
  any: boolean;
  /** The trigrams a title is compared with: the whole query, or for plain words each word of four letters or more. */
  typoGrams: Set<string>[];
  /** Positive terms, for scoring and marking. */
  terms: { word: string; prefix: boolean }[];
}

/** A word of this many letters or more also matches a title with a typo (the BM25 statement's rule), for this many words at most. */
const TYPO_MIN_LETTERS = 4;
const TYPO_MAX_WORDS = 6;

export function compileSealedSearch(plan: SearchPlanRows): Compiled {
  const any = plan.anyWord === true;
  const words = any ? [...new Set(plan.words.split(' ').filter(Boolean))] : [];
  // Plain words: each word is a group of its own (any of them), and the word being typed is one more set, not joined to the others.
  const groups = any ? words.map((word): Group => ({ positive: [{ words: [word], phrase: false }], negative: [] })) : parseWebSearch(plan.text);
  let prefix: Compiled['prefix'] = null;
  if (plan.prefix) {
    const parts = plan.prefix.split(' & ');
    const last = parts.pop()!.replace(/:\*$/, '');
    prefix = { exact: any ? [] : parts, last };
  }
  const terms = new Map<string, boolean>();
  for (const group of groups) for (const clause of group.positive) for (const word of clause.words) if (!terms.has(word)) terms.set(word, false);
  if (prefix) { for (const word of prefix.exact) if (!terms.has(word)) terms.set(word, false); terms.set(prefix.last, true); }
  const queryGrams = new Set(trigramsOf(plan.text));
  // A task number names one task: it gets no typo.
  const typoGrams = !plan.fuzzy ? [] : !any ? [queryGrams]
    : plan.number !== null ? [] : words.filter((word) => [...word].length >= TYPO_MIN_LETTERS).slice(0, TYPO_MAX_WORDS).map((word) => new Set(trigramsOf(word)));
  return { groups, prefix, fuzzy: plan.fuzzy, queryGrams, any, typoGrams, terms: [...terms].map(([word, isPrefix]) => ({ word, prefix: isPrefix })) };
}

/** What a search read: postings entries and documents examined (the saturation test compares it with and without hidden matches). */
export interface SealedSearchWork { postings: number; terms: number; documents: number }

export interface IndexDoc {
  id: string;
  key: string;
  kind: SearchKindRow;
  audience: string;
  workspaceId: string;
  projectId: string | null;
  objectId: string;
  parentId: string | null;
  version: number | null;
  status: string | null;
  author: { kind: 'human' | 'agent'; id: string } | null;
  at: Date;
  /** `at::text`, the cursor's form; `atMicros` the same instant as microseconds. */
  atKey: string;
  atMicros: bigint;
  title: string;
  body: string;
  number: number | null;
  /** A reverted task creation: not found by search, still offered to the chooser (as the SQL path does). */
  hidden: boolean;
  /** Estimated heap of the document itself (object and strings), and of the postings it added. */
  cost: number;
  indexCost: number;
}

/** The estimated heap of a document's own object and strings (a string with a character above U+00FF takes two bytes a character). */
export const docHeapCost = (title: string, body: string) =>
  DOC_OVERHEAD + title.length * (WIDE.test(title) ? 2 : 1) + body.length * (WIDE.test(body) ? 2 : 1);
const WIDE = /[\u{100}-\u{10ffff}]/u;

export class Partition {
  docs: (IndexDoc | null)[] = [];
  live = 0;
  stale = 0;
  /** Estimated heap of the partition: live documents, and every posting including the ones of dropped documents until it is rebuilt. */
  cost = 0;
  /** The part of `cost` that belongs to dropped documents' postings. */
  wasted = 0;
  readonly title = new Map<string, number[]>();
  readonly body = new Map<string, number[]>();
  readonly grams = new Map<string, number[]>();

  add(doc: IndexDoc): number {
    const index = this.docs.push(doc) - 1;
    this.live++;
    let postings = 0;
    const post = (map: Map<string, number[]>, items: Iterable<string>) => {
      for (const item of new Set(items)) {
        const list = map.get(item);
        if (list) { list.push(index); postings += POSTING_COST; } else { map.set(item, [index]); postings += POSTING_COST + TERM_COST + 2 * item.length; }
      }
    };
    post(this.title, [...wordsOf(doc.title), ...joinedOf(doc.title)]);
    const body = doc.body.slice(0, BODY_CHARS);
    post(this.body, [...wordsOf(body), ...joinedOf(body)]);
    post(this.grams, trigramsOf(doc.title));
    doc.indexCost = postings;
    this.cost += doc.cost + postings;
    return index;
  }

  drop(index: number) {
    const doc = this.docs[index];
    if (!doc) return;
    this.docs[index] = null;
    this.live--;
    this.stale++;
    // The strings go at once; the postings stay (stale entries) until the partition is rebuilt.
    this.cost -= doc.cost;
    this.wasted += doc.indexCost;
  }
}

/** The postings one search reads from a partition, each term at most once. */
class Lookup {
  private readonly cache = new Map<string, Set<number>>();
  constructor(readonly part: Partition, private readonly work: SealedSearchWork) {}

  private read(map: Map<string, number[]>, word: string, prefix: boolean) {
    const found = new Set<number>();
    const take = (list: number[]) => { this.work.postings += list.length; for (const index of list) if (this.part.docs[index]) found.add(index); };
    if (!prefix) { const list = map.get(word); if (list) take(list); }
    else { this.work.terms += map.size; for (const [term, list] of map) if (term.startsWith(word)) take(list); }
    return found;
  }

  title(word: string, prefix: boolean) {
    const key = `t${prefix ? '*' : ' '}${word}`;
    let found = this.cache.get(key);
    if (!found) this.cache.set(key, found = this.read(this.part.title, word, prefix));
    return found;
  }

  both(word: string, prefix: boolean) {
    const key = `b${prefix ? '*' : ' '}${word}`;
    let found = this.cache.get(key);
    if (!found) {
      found = new Set(this.title(word, prefix));
      for (const index of this.read(this.part.body, word, prefix)) found.add(index);
      this.cache.set(key, found);
    }
    return found;
  }
}

const intersect = (sets: Set<number>[]): Set<number> => {
  if (!sets.length) return new Set();
  const [smallest, ...rest] = [...sets].sort((a, b) => a.size - b.size);
  return new Set([...smallest!].filter((index) => rest.every((set) => set.has(index))));
};

function hasPhrase(tokens: string[], phrase: string[]) {
  outer: for (let at = 0; at + phrase.length <= tokens.length; at++) {
    for (let offset = 0; offset < phrase.length; offset++) if (tokens[at + offset] !== phrase[offset]) continue outer;
    return true;
  }
  return false;
}

function clauseDocs(clause: Clause, lookup: Lookup): Set<number> {
  if (!clause.phrase || clause.words.length === 1) return lookup.both(clause.words[0]!, false);
  const candidates = intersect(clause.words.map((word) => lookup.both(word, false)));
  return new Set([...candidates].filter((index) => {
    const doc = lookup.part.docs[index]!;
    return hasPhrase(wordsOf(doc.title), clause.words) || hasPhrase(wordsOf(doc.body.slice(0, BODY_CHARS)), clause.words);
  }));
}

/** `whole`: it holds one of the words whole; `typoOnly`: only a typo in its title found it (shown only when no hit holds a word whole). */
interface Hit { doc: IndexDoc; score: number; whole?: boolean; typoOnly?: boolean }

/** The matches of a plan in one partition (before kinds and the cursor), with their scores. */
function searchPartition(part: Partition, compiled: Compiled, plan: SearchPlanRows, accept: (doc: IndexDoc) => boolean, work: SealedSearchWork): Hit[] {
  const lookup = new Lookup(part, work);
  const matched = new Set<number>();
  const similarity = new Map<number, number>();
  for (const group of compiled.groups) {
    const found = intersect(group.positive.map((clause) => clauseDocs(clause, lookup)));
    for (const clause of group.negative) for (const index of clauseDocs(clause, lookup)) found.delete(index);
    for (const index of found) matched.add(index);
  }
  const whole = new Set(compiled.any ? matched : []);
  const typoOnly = new Set<number>();
  if (compiled.prefix) {
    const sets = compiled.prefix.exact.map((word) => lookup.both(word, false));
    sets.push(lookup.both(compiled.prefix.last, true));
    for (const index of intersect(sets)) matched.add(index);
  }
  for (const grams of compiled.typoGrams) {
    if (!grams.size) continue;
    const shared = new Map<number, number>();
    for (const gram of grams) {
      const list = part.grams.get(gram);
      if (!list) continue;
      work.postings += list.length;
      for (const index of list) if (part.docs[index]) shared.set(index, (shared.get(index) ?? 0) + 1);
    }
    const needed = Math.ceil(SIMILARITY * grams.size - 1e-9);
    for (const [index, count] of shared) {
      if (count < needed || matched.has(index)) continue;
      const value = wordSimilarity(grams, trigramsOf(part.docs[index]!.title));
      if (value >= SIMILARITY) { matched.add(index); typoOnly.add(index); similarity.set(index, Math.max(similarity.get(index) ?? 0, value)); }
    }
  }
  // Plain words: a word's weight is how rare it is among this audience's documents (the BM25 idf), so a document with the rare word ranks first.
  const weights = new Map<string, number>();
  if (compiled.any) for (const term of compiled.terms) { const held = lookup.both(term.word, term.prefix).size; weights.set(term.word, Math.log(1 + (part.live - held + 0.5) / (held + 0.5))); }
  const hits: Hit[] = [];
  const at = new Map<Hit, number>();
  const queryGrams = compiled.queryGrams;
  // As in the BM25 statement, a hit that holds all the words ranks above one that holds fewer, whatever its kind (personas-37): the words that
  // are not little words count (all of them when every word is little), and the score is `(held + rank) / (counted + 1)`, in (0, 1).
  const content = compiled.terms.filter((term) => !isSearchStopWord(term.word));
  const counted = compiled.any ? (content.length ? content : compiled.terms) : [];
  for (const index of matched) {
    const doc = part.docs[index]!;
    if (!accept(doc)) continue;
    work.documents++;
    let rank = 0; let total = 0;
    for (const term of compiled.terms) {
      const weight = weights.get(term.word) ?? 1;
      total += weight;
      if (lookup.title(term.word, term.prefix).has(index)) rank += weight;
      else if (lookup.both(term.word, term.prefix).has(index)) rank += 0.4 * weight;
    }
    rank = total ? rank / total : 0;
    const closeness = similarity.get(index) ?? (doc.title ? Math.max(0, ...(compiled.any ? compiled.typoGrams : [queryGrams]).map((grams) => wordSimilarity(grams, trigramsOf(doc.title)))) : 0);
    const own = rank + 0.5 * closeness;
    const held = counted.filter((term) => lookup.both(term.word, term.prefix).has(index)).length;
    let score = Math.round((counted.length ? (held + Math.min(own / 1.5, 0.999999)) / (counted.length + 1) : own) * 1e6);
    if (plan.number !== null && doc.kind === 'work' && doc.body.split('\n', 1)[0] === `#${plan.number}`) score += 10 * 1e6;
    const hit: Hit = { doc, score, whole: whole.has(index), typoOnly: typoOnly.has(index) };
    hits.push(hit);
    at.set(hit, index);
  }
  // People's search cuts a hit that holds only the little words of the query while it has other words, as the BM25 statement does
  // (`isSearchStopWord`, persona round 6): a hit holding whole words must hold one of the others (the word being typed as its prefix).
  if (!plan.cutWeak || !compiled.any || !content.length || content.length === compiled.terms.length) return hits;
  const numbered = (hit: Hit) => plan.number !== null && hit.doc.kind === 'work' && hit.doc.body.split('\n', 1)[0] === `#${plan.number}`;
  return hits.filter((hit) => !hit.whole || numbered(hit) || content.some((term) => lookup.both(term.word, term.prefix).has(at.get(hit)!)));
}

function mark(text: string, compiled: Compiled, range?: [number, number]): SearchTextRow {
  const parts: SearchTextRow = [];
  const push = (value: string, match: boolean) => {
    if (!value) return;
    const last = parts[parts.length - 1];
    if (last && last.match === match) last.text += value; else parts.push({ text: value, match });
  };
  const [from, to] = range ?? [0, text.length];
  let cursor = from;
  for (const found of text.matchAll(WORD)) {
    const at = found.index!;
    if (at < from || at + found[0].length > to) continue;
    const word = found[0].toLowerCase();
    const hit = compiled.terms.some((term) => (term.prefix ? word.startsWith(term.word) : word === term.word));
    push(text.slice(cursor, at), false);
    push(found[0], hit);
    cursor = at + found[0].length;
  }
  push(text.slice(cursor, to), false);
  return parts;
}

/** The title whole, and a body shown whole when short or as a window around the first match when long (`ts_headline`'s shape). */
function headlines(doc: IndexDoc, compiled: Compiled): { title: SearchTextRow; snippet: SearchTextRow | null } {
  const title = mark(doc.title.slice(0, 20_000), compiled);
  if (!doc.body) return { title, snippet: null };
  if (doc.body.length <= WHOLE) return { title, snippet: mark(doc.body, compiled) };
  const text = doc.body.slice(0, 20_000);
  const found = [...text.matchAll(WORD)];
  const first = found.findIndex((word) => { const value = word[0].toLowerCase(); return compiled.terms.some((term) => (term.prefix ? value.startsWith(term.word) : value === term.word)); });
  const start = Math.max(0, (first < 0 ? 0 : first) - 6);
  const end = Math.min(found.length, start + 26);
  const range: [number, number] = [found[start]?.index ?? 0, end > 0 && found[end - 1] ? found[end - 1]!.index! + found[end - 1]![0].length : text.length];
  return { title, snippet: mark(text, compiled, range) };
}

/** One workspace's index. */
export class SealedSearchIndex {
  private readonly partitions = new Map<string, Partition>();
  private readonly byKey = new Map<string, { audience: string; index: number }>();
  /** Estimated heap of the whole index (see {@link docHeapCost}). */
  heap = 0;
  /** The first transaction id whose changes this index has not applied (`search_changes.xid`), and when it last caught up. */
  nextXid = '0';
  syncedAt = Date.now();

  constructor(readonly workspaceId: string) {}

  get size() { return this.byKey.size; }

  put(doc: IndexDoc) {
    this.remove(doc.key);
    let part = this.partitions.get(doc.audience);
    if (!part) this.partitions.set(doc.audience, part = new Partition());
    const before = part.cost;
    this.byKey.set(doc.key, { audience: doc.audience, index: part.add(doc) });
    this.heap += part.cost - before;
  }

  remove(key: string) {
    const old = this.byKey.get(key);
    if (!old) return;
    const part = this.partitions.get(old.audience)!;
    const before = part.cost;
    part.drop(old.index);
    this.heap += part.cost - before;
    this.byKey.delete(key);
    // Rebuild a partition once the postings of its dropped documents (over 64 KiB) outweigh the live ones (an edited long document leaves a lot).
    if (part.wasted > 64 * 1024 && part.wasted * 2 > part.cost) this.compact(old.audience, part);
  }

  private compact(audience: string, part: Partition) {
    const next = new Partition();
    for (const doc of part.docs) if (doc) this.byKey.set(doc.key, { audience, index: next.add(doc) });
    this.partitions.set(audience, next);
    this.heap += next.cost - part.cost;
  }

  doc(key: string) {
    const at = this.byKey.get(key);
    return at ? this.partitions.get(at.audience)!.docs[at.index] ?? null : null;
  }

  /** The chooser's text filter: the objects of one kind in a project whose title contains `q`, case-insensitively. */
  titleContains(projectId: string, kind: SearchKindRow, q: string): string[] {
    const part = this.partitions.get(`project:${projectId}`);
    const needle = q.toLowerCase();
    return part ? part.docs.flatMap((doc) => (doc && doc.kind === kind && doc.title.toLowerCase().includes(needle) ? [doc.objectId] : [])) : [];
  }

  /** Matches in the partitions of the visible audience keys only, newest version of each object kept. */
  search(visible: ReadonlySet<string>, plan: SearchPlanRows, compiled: Compiled) {
    const work: SealedSearchWork = { postings: 0, terms: 0, documents: 0 };
    const accept = (doc: IndexDoc) => {
      if (doc.hidden) return false;
      const place = plan.place;
      if (place?.type === 'project' && doc.projectId !== place.id) return false;
      if (place?.type === 'dm' && doc.audience !== `dm:${place.id}`) return false;
      if (plan.author && (doc.author?.kind !== plan.author.kind || doc.author.id !== plan.author.id)) return false;
      return true;
    };
    const hits: Hit[] = [];
    for (const [audience, part] of this.partitions) {
      if (!visible.has(audience) || !part.live) continue;
      hits.push(...searchPartition(part, compiled, plan, accept, work));
    }
    // A hit found only by a typo in its title is left out when another (of the kinds asked for) holds one of the words whole: the BM25
    // statement's rule ("price list" does not list "Kasia Lis", one edit from "list", beside the price list itself).
    const anyWhole = hits.some((hit) => hit.whole && (!plan.kinds?.length || plan.kinds.includes(hit.doc.kind)));
    return { hits: anyWhole ? hits.filter((hit) => !hit.typoOnly) : hits, work };
  }
}

/** `YYYY-MM-DD HH:MM:SS[.ffffff]+TZ` (PostgreSQL's `timestamptz::text`) as microseconds since the epoch. */
export function pgMicros(text: string): bigint {
  const match = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?([+-]\d\d)(?::?(\d\d))?$/.exec(text);
  if (!match) throw new Error('Unreadable search timestamp');
  const [, y, mo, d, h, mi, s, f = '', oh, om = '00'] = match;
  const millis = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  const offset = (Math.abs(Number(oh)) * 60 + Number(om)) * (oh!.startsWith('-') ? -1 : 1) * 60_000;
  return BigInt(millis - offset) * 1000n + BigInt(f.padEnd(6, '0'));
}

// ---- Loading: placeholder rows, then the opened content of each kind.

interface Placeholder {
  id: string; doc_key: string; kind: SearchKindRow; audience_key: string; project_id: string | null; object_id: string; parent_id: string | null;
  version: number | null; status: string | null; author_kind: 'human' | 'agent' | null; author_id: string | null; at: Date; at_key: string;
}
interface Content { title: string; body: string; number?: number | null; hidden?: boolean }
/** A page's text as search reads it (C-85): a picture's caption or a file's name, never its `flux:file/<id>` address (as migration 0117's trigger). */
const pageText = (body: string) => body.replace(/!?\[((?:[^\]\\]|\\.)*)\]\(\s*flux:file\/[0-9A-Fa-f-]{36}\s*\)/g, '$1');

const rowsOf = async (db: DbExecutor, table: string, statement: ReturnType<typeof sql>) =>
  openRows(db, table, (await db.execute(statement)).rows as Record<string, unknown>[]);
const uuids = (ids: string[]) => sql`${sql.param(ids)}::uuid[]`;

/** Content by `object_id` (or `object_id:version`) of each placeholder's source row, opened. A source that no longer qualifies is absent. */
async function contentOf(db: DbExecutor, kind: string, rows: Placeholder[]): Promise<Map<string, Content>> {
  const ids = [...new Set(rows.map((row) => row.object_id))];
  const found = new Map<string, Content>();
  const str = (value: unknown) => (typeof value === 'string' ? value : '');
  const joined = (...parts: unknown[]) => parts.filter((part): part is string => typeof part === 'string').join('\n');
  switch (kind) {
    case 'project':
      for (const r of await rowsOf(db, 'projects', sql`SELECT id, workspace_id, name FROM projects WHERE id = ANY(${uuids(ids)})`)) found.set(String(r.id), { title: str(r.name), body: '' });
      break;
    case 'message':
      for (const r of await rowsOf(db, 'project_messages', sql`SELECT m.id, m.workspace_id, m.body FROM project_messages m
        WHERE m.id = ANY(${uuids(ids)}) AND m.removed_at IS NULL`)) {
        const body = str(r.body);
        found.set(String(r.id), { title: body.trim() === '' ? 'Attached files' : '', body });
      }
      break;
    case 'dm_message':
      for (const r of await rowsOf(db, 'dm_messages', sql`SELECT id, workspace_id, body FROM dm_messages WHERE id = ANY(${uuids(ids)}) AND removed_at IS NULL`)) found.set(String(r.id), { title: '', body: str(r.body) });
      break;
    case 'doc': {
      const versions = rows.map((row) => row.version ?? 0);
      for (const r of await rowsOf(db, 'project_material_versions', sql`SELECT v.material_id, v.version, v.workspace_id, v.title, v.body, v.url
        FROM project_material_versions v JOIN unnest(${uuids(rows.map((row) => row.object_id))}, ${sql.param(versions)}::int[]) AS k(id, version)
        ON v.material_id = k.id AND v.version = k.version`)) found.set(`${r.material_id}:${r.version}`, { title: str(r.title), body: joined(pageText(str(r.body)), r.url) });
      break;
    }
    case 'work': {
      // C-89: a task is also found by the words of its checklist and the names of its labels, opened as its title is.
      const names = new Map<string, string[]>();
      for (const r of await rowsOf(db, 'project_labels', sql`SELECT wl.work_id, l.id, l.workspace_id, l.name FROM project_work_labels wl JOIN project_labels l ON l.id = wl.label_id
        WHERE wl.work_id = ANY(${uuids(ids)}) ORDER BY wl.position`)) names.set(String(r.work_id), [...(names.get(String(r.work_id)) ?? []), str(r.name)]);
      for (const r of await rowsOf(db, 'project_work_items', sql`SELECT id, workspace_id, number, title, outcome, blocker, criteria, creation_reverted_at IS NOT NULL AS reverted
        FROM project_work_items WHERE id = ANY(${uuids(ids)})`)) {
        const items = readChecklist(String(r.id), r.criteria).map((item) => item.text);
        found.set(String(r.id), { title: str(r.title), body: joined(`#${r.number}`, str(r.outcome) === '' ? null : r.outcome, r.blocker, items.length ? items.join('\n') : null,
          names.get(String(r.id))?.join('\n') ?? null), number: Number(r.number), hidden: r.reverted === true });
      }
      break;
    }
    case 'decision':
      for (const r of await rowsOf(db, 'project_decisions', sql`SELECT id, workspace_id, title, rationale FROM project_decisions WHERE id = ANY(${uuids(ids)})`)) found.set(String(r.id), { title: str(r.title), body: str(r.rationale) });
      break;
    // C-85: a comment's message, opened as a message's words are.
    case 'comment':
      for (const r of await rowsOf(db, 'doc_comment_messages', sql`SELECT id, workspace_id, body FROM doc_comment_messages WHERE id = ANY(${uuids(rows.map((row) => row.doc_key.slice('comment:'.length)))})`)) {
        found.set(`comment:${r.id}`, { title: '', body: str(r.body) });
      }
      break;
    // A file of an encrypted space is found by its name only (#1424 B, migration 0088): its row is the name's placeholder, never its text.
    case 'file':
      for (const r of await rowsOf(db, 'project_files', sql`SELECT id, workspace_id, name FROM project_files WHERE id = ANY(${uuids(ids)}) AND published_at IS NOT NULL`)) {
        found.set(String(r.id), { title: str(r.name), body: '' });
      }
      break;
    // A former map's `sketch` and `thought` rows (C-75) are never opened: the map is not searched, so they stay out of the index.
    default: break;
  }
  return found;
}

async function docsOf(db: DbExecutor, workspaceId: string, placeholders: Placeholder[]): Promise<IndexDoc[]> {
  const byKind = new Map<string, Placeholder[]>();
  for (const row of placeholders) { const list = byKind.get(row.kind); if (list) list.push(row); else byKind.set(row.kind, [row]); }
  const docs: IndexDoc[] = [];
  for (const [kind, rows] of byKind) {
    const content = await contentOf(db, kind, rows);
    for (const row of rows) {
      const found = content.get(kind === 'doc' ? `${row.object_id}:${row.version}` : kind === 'comment' ? row.doc_key : row.object_id);
      if (!found) continue;
      docs.push({ id: row.id, key: row.doc_key, kind: row.kind, audience: row.audience_key, workspaceId, projectId: row.project_id, objectId: row.object_id,
        parentId: row.parent_id, version: row.version, status: row.status,
        author: row.author_kind && row.author_id ? { kind: row.author_kind, id: row.author_id } : null,
        at: row.at instanceof Date ? row.at : new Date(row.at), atKey: row.at_key, atMicros: pgMicros(row.at_key), title: found.title, body: found.body,
        number: found.number ?? null, hidden: found.hidden === true, cost: docHeapCost(found.title, found.body), indexCost: 0 });
    }
  }
  return docs;
}

const PLACEHOLDERS = sql`id::text AS id, doc_key, kind, audience_key, project_id::text AS project_id, object_id, parent_id::text AS parent_id,
  version, status, author_kind, author_id, at, at::text AS at_key`;

/** The index does not fit: `retryAfterMs` says when to try again (its own bound is a longer wait than a busy process). */
class TooLargeError extends Error { constructor(readonly retryAfterMs: number) { super('The workspace is too large to search in memory'); } }

const positive = (value: string | undefined, fallback: number) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? n : fallback; };

/** The container's memory limit in bytes (cgroup v2, then v1), or null when there is none or it cannot be read. */
export function containerMemoryLimit(): number | null {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const n = Number(readFileSync(file, 'utf8').trim());
      if (Number.isFinite(n) && n > 0 && n < 2 ** 50) return n; // 'max' and the v1 "no limit" value are not limits
    } catch { /* not this cgroup version */ }
  }
  return null;
}

/**
 * The bounds in effect, read at every build so an operator's change applies at the next unlock. The default process bound is a quarter
 * of the container's memory limit between 64 and 512 MiB (512 MiB for the 2 GiB default and when the limit is unknown); the workspace
 * bound never exceeds it.
 */
export function sealedSearchLimits(env: NodeJS.ProcessEnv = process.env, memory: number | null = containerMemoryLimit()) {
  const derived = memory === null ? SEALED_SEARCH_DEFAULT_PROCESS_MAX_BYTES
    : Math.min(SEALED_SEARCH_DEFAULT_PROCESS_MAX_BYTES, Math.max(MIN_PROCESS_MAX_BYTES, Math.floor(memory / 4)));
  const processBound = positive(env.FLUX_SEALED_SEARCH_PROCESS_MAX_BYTES, derived);
  return { workspace: positive(env.FLUX_SEALED_SEARCH_MAX_BYTES, Math.min(SEALED_SEARCH_DEFAULT_MAX_BYTES, processBound)), process: processBound,
    idleMs: positive(env.FLUX_SEALED_SEARCH_IDLE_MS, IDLE_EVICT_MS) };
}

async function currentXmin(db: DbExecutor): Promise<string> {
  return String(((await db.execute(sql`SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin`)).rows[0] as { xmin: string }).xmin);
}

/** Lets the event loop serve other requests between chunks of a build. */
const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Entry {
  index: SealedSearchIndex | null;
  /** The index being built, counted in the process total while it grows. */
  partial: SealedSearchIndex | null;
  building: Promise<void> | null;
  /** Until then the workspace answers `unavailable` without a build (it did not fit). */
  unavailableUntil: number;
  /** Until then a build that failed on a row that does not decrypt is not repeated. */
  failure: { error: unknown; until: number } | null;
  lastUsed: number;
}
const entries = new Map<string, Entry>();

const heapOf = (entry: Entry) => (entry.index ?? entry.partial)?.heap ?? 0;
/** The estimated heap of every other workspace's index in this process. */
const othersHeap = (workspaceId: string) => [...entries].reduce((total, [id, entry]) => (id === workspaceId ? total : total + heapOf(entry)), 0);

/**
 * The heap this workspace's index may take now: its own bound, and what is left of the process bound after the other
 * workspaces. Indexes nobody searched for {@link IDLE_EVICT_MS} are evicted (oldest first) to make room.
 */
function budgetFor(workspaceId: string): { budget: number; busy: boolean } {
  const limits = sealedSearchLimits();
  if (othersHeap(workspaceId) + limits.workspace > limits.process) {
    const idle = [...entries].filter(([id, entry]) => id !== workspaceId && entry.index && !entry.building && Date.now() - entry.lastUsed > limits.idleMs)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [, entry] of idle) {
      entry.index = null;
      if (othersHeap(workspaceId) + limits.workspace <= limits.process) break;
    }
  }
  const room = limits.process - othersHeap(workspaceId);
  return { budget: Math.min(limits.workspace, room), busy: room < limits.workspace };
}

/** Fails a build or catch-up that grew past its workspace bound or past what the process has left. */
function checkBudget(index: SealedSearchIndex, process = true) {
  const limits = sealedSearchLimits();
  if (index.heap > limits.workspace) throw new TooLargeError(TOO_LARGE_RETRY_MS);
  if (process && index.heap + othersHeap(index.workspaceId) > limits.process) throw new TooLargeError(NO_ROOM_RETRY_MS);
}

let builds = 0;
/** Full builds this process has started (tests: a row that does not decrypt must not make every search build again). */
export const sealedSearchBuilds = () => builds;

async function build(db: DbExecutor, entry: Entry, workspaceId: string): Promise<SealedSearchIndex> {
  builds += 1;
  const index = new SealedSearchIndex(workspaceId);
  entry.partial = index;
  try {
    // Every transaction below this id has finished before the rows are read; later ones are applied again by the next catch-up.
    index.nextXid = await currentXmin(db);
    let after = 0n;
    for (;;) {
      const rows = (await db.execute(sql`SELECT ${PLACEHOLDERS} FROM search_documents WHERE workspace_id = ${workspaceId}::uuid AND sealed AND id > ${after.toString()}::bigint
        ORDER BY id LIMIT ${CHUNK}`)).rows as unknown as Placeholder[];
      if (!rows.length) break;
      for (const doc of await docsOf(db, workspaceId, rows)) { index.put(doc); checkBudget(index, false); }
      checkBudget(index);
      after = BigInt(rows[rows.length - 1]!.id);
      await yieldToLoop();
    }
    index.syncedAt = Date.now();
    return index;
  } finally { entry.partial = null; }
}

/** Applies the committed changes since the last catch-up: reloads each changed document, or removes it. */
async function catchUp(db: DbExecutor, index: SealedSearchIndex) {
  const result = (await db.execute(sql`WITH s AS (SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin)
    SELECT s.xmin::text AS xmin, c.doc_key FROM s LEFT JOIN search_changes c
      ON c.workspace_id = ${index.workspaceId}::uuid AND c.xid >= ${index.nextXid}::xid8 AND c.xid < s.xmin`)).rows as { xmin: string; doc_key: string | null }[];
  const keys = [...new Set(result.flatMap((row) => (row.doc_key ? [row.doc_key] : [])))];
  for (let from = 0; from < keys.length; from += CHUNK) {
    const slice = keys.slice(from, from + CHUNK);
    const rows = (await db.execute(sql`SELECT ${PLACEHOLDERS} FROM search_documents WHERE workspace_id = ${index.workspaceId}::uuid AND sealed
      AND doc_key = ANY(${sql.param(slice)}::text[])`)).rows as unknown as Placeholder[];
    const docs = await docsOf(db, index.workspaceId, rows);
    const present = new Set(docs.map((doc) => doc.key));
    for (const key of slice) if (!present.has(key)) index.remove(key);
    for (const doc of docs) { index.put(doc); checkBudget(index, false); }
    checkBudget(index);
  }
  if (result[0] && BigInt(result[0].xmin) > BigInt(index.nextXid)) index.nextXid = result[0].xmin;
  index.syncedAt = Date.now();
}

/** Drops the in-memory index of one workspace, or of all (null): on lock, and when the process drops its keys. */
export function dropSealedSearchIndex(workspaceId: string | null) {
  if (workspaceId === null) entries.clear(); else entries.delete(workspaceId);
}

/** Workspaces with an index in this process and the estimated heap of each (tests, diagnostics). */
export const sealedSearchIndexedWorkspaces = () => [...entries].filter(([, entry]) => entry.index).map(([id]) => id);
export const sealedSearchIndexHeap = () => Object.fromEntries([...entries].filter(([, entry]) => entry.index).map(([id, entry]) => [id, entry.index!.heap]));

/** The index of an unlocked encrypted workspace, built or caught up now; null when it does not fit in memory (its bound, or the process's). */
async function ensure(db: DbExecutor, workspaceId: string): Promise<SealedSearchIndex | null> {
  let entry = entries.get(workspaceId);
  if (!entry) entries.set(workspaceId, entry = { index: null, partial: null, building: null, unavailableUntil: 0, failure: null, lastUsed: 0 });
  const current = entry;
  current.lastUsed = Date.now();
  if (current.unavailableUntil > Date.now()) return null;
  if (current.failure && current.failure.until > Date.now()) throw current.failure.error;
  if (current.index && Date.now() - current.index.syncedAt > REBUILD_AFTER_MS) current.index = null;
  const work = async () => {
    try {
      if (!current.index) {
        const { budget, busy } = budgetFor(workspaceId);
        if (budget <= 0) throw new TooLargeError(busy ? NO_ROOM_RETRY_MS : TOO_LARGE_RETRY_MS);
        current.index = await build(db, current, workspaceId);
      } else {
        await catchUp(db, current.index);
      }
      current.failure = null;
    } catch (error) {
      current.index = null;
      if (error instanceof TooLargeError) current.unavailableUntil = Date.now() + error.retryAfterMs;
      else if ((error as { name?: unknown }).name === 'DecryptionFailedError') current.failure = { error, until: Date.now() + FAILURE_CACHE_MS };
      else { if (entries.get(workspaceId) === current) entries.delete(workspaceId); throw error; }
    }
  };
  // Concurrent searches of one workspace share one catch-up.
  if (!current.building) {
    const run = work().finally(() => { if (current.building === run) current.building = null; });
    current.building = run;
  }
  await current.building;
  if (current.failure && current.failure.until > Date.now()) throw current.failure.error;
  return current.index;
}

// ---- Rows for the page.

const comparePosition = (a: Hit, b: Hit) => (b.score - a.score) || (a.doc.atMicros === b.doc.atMicros ? 0 : a.doc.atMicros < b.doc.atMicros ? 1 : -1)
  || (BigInt(a.doc.id) === BigInt(b.doc.id) ? 0 : BigInt(a.doc.id) < BigInt(b.doc.id) ? 1 : -1);

const scoreText = (micros: number) => (micros / 1e6).toFixed(6);

async function hydrate(db: DbExecutor, index: SealedSearchIndex, hits: Hit[], compiled: Compiled, visible: ReadonlySet<string>, reader: string): Promise<SearchRowRecord[]> {
  if (!hits.length) return [];
  const ids = (pick: (doc: IndexDoc) => string | null | undefined) => [...new Set(hits.flatMap(({ doc }) => { const value = pick(doc); return value ? [value] : []; }))];
  const get = async <T>(statement: ReturnType<typeof sql>) => (await db.execute(statement)).rows as T[];
  const workspaceNames = new Map((await get<{ id: string; name: string }>(sql`SELECT id::text AS id, name FROM workspaces WHERE id = ${index.workspaceId}::uuid`)).map((r) => [r.id, r.name]));
  const humans = ids((doc) => (doc.author?.kind === 'human' ? doc.author.id : null));
  const people = humans.length ? new Map((await get<{ id: string; name: string }>(sql`SELECT id, ${cleanName(sql`name`)} AS name FROM auth_users WHERE id = ANY(${sql.param(humans)}::text[])`)).map((r) => [r.id, r.name])) : new Map<string, string>();
  // Who of them left the company or was removed, as the SQL path reads it (#1424, 2026-11-17): named "Stefan Kowal (removed)".
  const removed = humans.length ? new Set((await get<{ user_id: string }>(sql`SELECT r.user_id FROM workspaces w JOIN workspace_removed_people r
    ON r.workspace_id = coalesce(w.company_workspace_id, w.id) WHERE w.id = ${index.workspaceId}::uuid AND r.user_id = ANY(${sql.param(humans)}::text[])`)).map((r) => r.user_id)) : new Set<string>();
  const agentIds = ids((doc) => (doc.author?.kind === 'agent' ? doc.author.id : null)).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const agents = agentIds.length ? new Map((await get<{ id: string; name: string }>(sql`SELECT id::text AS id, ${cleanName(sql`name`)} AS name FROM agents WHERE id = ANY(${uuids(agentIds)})`)).map((r) => [r.id, r.name])) : new Map<string, string>();
  const materialIds = ids((doc) => (doc.kind === 'doc' ? doc.objectId : null));
  const versions = materialIds.length ? new Map((await get<{ id: string; current_version: number }>(sql`SELECT id::text AS id, current_version FROM project_materials WHERE id = ANY(${uuids(materialIds)})`)).map((r) => [r.id, Number(r.current_version)])) : new Map<string, number>();
  // A file hit opens its message, or its Wiki page (C-85) (the SQL path reads them beside the row).
  const fileIds = ids((doc) => (doc.kind === 'file' ? doc.objectId : null));
  const fileRows = fileIds.length ? await get<{ id: string; message_id: string | null; doc_id: string | null }>(sql`SELECT id::text AS id, message_id::text AS message_id,
    doc_id::text AS doc_id FROM project_files WHERE id = ANY(${uuids(fileIds)})`) : [];
  const fileMessages = new Map(fileRows.map((r) => [r.id, r.message_id]));
  const fileDocs = new Map(fileRows.map((r) => [r.id, r.doc_id]));
  // A DM is named by its title (sealed), else by the other people in it.
  const dmIds = ids((doc) => (doc.kind === 'dm_message' ? doc.parentId : null));
  const dmNames = new Map<string, string | null>();
  if (dmIds.length) {
    const dms = await rowsOf(db, 'dms', sql`SELECT id, workspace_id, kind, pair_key, title FROM dms WHERE id = ANY(${uuids(dmIds)})`);
    const bare = dms.filter((dm) => !dm.title);
    const members = bare.length ? await get<{ dm_id: string; id: string; name: string }>(sql`SELECT dp.dm_id::text AS dm_id, u.id, ${cleanName(sql`u.name`)} AS name FROM dm_participants dp JOIN auth_users u ON u.id = dp.user_id
      WHERE dp.dm_id = ANY(${uuids(bare.map((dm) => String(dm.id)))}) AND u.id <> ${reader}`) : [];
    const pairIds = bare.filter((dm) => dm.kind === 'pair').flatMap((dm) => String(dm.pair_key).split(':')).filter((id) => id !== reader);
    const pairNames = pairIds.length ? new Map((await get<{ id: string; name: string }>(sql`SELECT id, ${cleanName(sql`name`)} AS name FROM auth_users WHERE id = ANY(${sql.param(pairIds)}::text[])`)).map((r) => [r.id, r.name])) : new Map<string, string>();
    for (const dm of dms) {
      const id = String(dm.id);
      if (dm.title) dmNames.set(id, String(dm.title));
      else if (dm.kind === 'pair') dmNames.set(id, String(dm.pair_key).split(':').filter((user) => user !== reader).map((user) => pairNames.get(user)).find(Boolean) ?? null);
      else dmNames.set(id, members.filter((m) => m.dm_id === id).map((m) => m.name).sort().join(', ') || null);
    }
  }
  return hits.map(({ doc, score }) => {
    const { title, snippet } = headlines(doc, compiled);
    const dmId = doc.kind === 'dm_message' ? doc.parentId : null;
    const project = doc.projectId && visible.has(`project:${doc.projectId}`) ? index.doc(`project:${doc.projectId}`) : null;
    return {
      position: { score: scoreText(score), at: doc.atKey, id: doc.id },
      kind: doc.kind, workspaceId: doc.workspaceId, workspaceName: workspaceNames.get(doc.workspaceId) ?? null, objectId: doc.objectId, parentId: doc.parentId,
      projectId: doc.projectId, projectName: project?.title ?? null, dmName: dmId ? dmNames.get(dmId) ?? null : null,
      workNumber: doc.number, version: doc.version, currentVersion: versions.get(doc.objectId) ?? null, status: doc.status, title, snippet, hasBody: doc.body.length > 0,
      authorName: doc.author ? (doc.author.kind === 'human' ? people.get(doc.author.id) : agents.get(doc.author.id)) ?? null : null,
      authorRemoved: doc.author?.kind === 'human' && removed.has(doc.author.id),
      author: doc.author, at: doc.at,
      ...(doc.kind === 'file' ? { messageId: fileMessages.get(doc.objectId) ?? null, docId: fileDocs.get(doc.objectId) ?? null } : {}),
    };
  });
}

export interface SealedSearchResult {
  rows: SearchRowRecord[];
  /** Encrypted workspaces too large to hold in memory (`FLUX_SEALED_SEARCH_MAX_BYTES`). */
  unavailable: string[];
  work: SealedSearchWork;
}

/** Search across the unlocked encrypted workspaces among `audiences`. A locked workspace contributes nothing (and loses its index). */
export function sealedSearchRows(db: DbExecutor) {
  return {
    async search(audiences: SearchAudienceRows[], plan: SearchPlanRows): Promise<SealedSearchResult> {
      const result: SealedSearchResult = { rows: [], unavailable: [], work: { postings: 0, terms: 0, documents: 0 } };
      const compiled = compileSealedSearch(plan);
      const hits: Hit[] = [];
      const owners = new Map<Hit, SealedSearchIndex>();
      const visibleByIndex = new Map<SealedSearchIndex, Set<string>>();
      for (const workspaceId of new Set(audiences.map((audience) => audience.workspaceId))) {
        let index: SealedSearchIndex | null;
        try {
          if (!(await sealOf(db, workspaceId, { write: false })).sealed) continue;
          index = await ensure(db, workspaceId);
        } catch (error) {
          if ((error as { code?: unknown }).code === 'WORKSPACE_LOCKED') { dropSealedSearchIndex(workspaceId); continue; }
          throw error;
        }
        if (!index) { result.unavailable.push(workspaceId); continue; }
        const mine = audiences.filter((audience) => audience.workspaceId === workspaceId && audience.type !== 'members');
        if (!mine.length) continue;
        // Access before ranking: the keys the policy allows now; the index reads only those partitions.
        const keys = new Set(((await db.execute(sql`SELECT unnest(ARRAY(${sql.join(mine.map((audience) => AUDIENCE_KEYS[audience.type](audience)), sql` UNION ALL `)})) AS key`)).rows as { key: string }[]).map((row) => row.key));
        visibleByIndex.set(index, keys);
        const found = index.search(keys, plan, compiled);
        result.work.postings += found.work.postings; result.work.terms += found.work.terms; result.work.documents += found.work.documents;
        for (const hit of found.hits) { hits.push(hit); owners.set(hit, index); }
      }
      // One result per object: of several matching versions, the newest.
      const newest = new Map<string, Hit>();
      for (const hit of hits) {
        if (plan.kinds?.length && !plan.kinds.includes(hit.doc.kind)) continue;
        const id = `${hit.doc.kind}:${hit.doc.objectId}`;
        const old = newest.get(id);
        if (!old || (hit.doc.version ?? -1) > (old.doc.version ?? -1)) newest.set(id, hit);
      }
      const after = plan.after ? { score: Math.round(Number(plan.after.score) * 1e6), at: pgMicros(plan.after.at), id: BigInt(plan.after.id) } : null;
      const page = [...newest.values()].filter(({ doc, score }) => !after || score < after.score
        || (score === after.score && (doc.atMicros < after.at || (doc.atMicros === after.at && BigInt(doc.id) < after.id))))
        .sort(comparePosition).slice(0, plan.limit + 1);
      // Hydrate per index (one workspace each).
      for (const [index, keys] of visibleByIndex) {
        const mine = page.filter((hit) => owners.get(hit) === index);
        result.rows.push(...await hydrate(db, index, mine, compiled, keys, plan.reader));
      }
      result.rows.sort((a, b) => (Number(b.position.score) - Number(a.position.score)) || (pgMicros(b.position.at) === pgMicros(a.position.at) ? 0 : pgMicros(b.position.at) > pgMicros(a.position.at) ? 1 : -1)
        || (BigInt(b.position.id) > BigInt(a.position.id) ? 1 : -1));
      return result;
    },

    /** The chooser's title filter (a task or decision of one project whose title contains `q`): null when the workspace is plain, locked or too large. */
    async titleMatches(workspaceId: string, projectId: string, kind: 'work' | 'decision', q: string): Promise<{ ids: string[] } | { unavailable: true } | null> {
      try {
        if (!(await sealOf(db, workspaceId, { write: false })).sealed) return null;
        const index = await ensure(db, workspaceId);
        if (!index) return { unavailable: true };
        return { ids: index.titleContains(projectId, kind, q) };
      } catch (error) {
        if ((error as { code?: unknown }).code === 'WORKSPACE_LOCKED') { dropSealedSearchIndex(workspaceId); throw error; }
        throw error;
      }
    },
  };
}

/** Deletes the change log older than {@link SEALED_SEARCH_CHANGE_RETENTION_MS} (hourly job). An index idle for longer is rebuilt, not caught up. */
export async function pruneSearchChanges(db: DbExecutor): Promise<number> {
  const result = await db.execute(sql`DELETE FROM search_changes WHERE at < now() - ${SEALED_SEARCH_CHANGE_RETENTION_MS / 1000} * interval '1 second'`);
  return result.rowCount ?? 0;
}
