import type { AgentColour, SearchKind, SearchText } from '@flux/contracts';
import type { Principal } from '../principal.js';

/**
 * Ports of search (issue #114, foundation 8.12). Core states what it needs; the server implements
 * them with the access policy (`visibleFilter`, `authorize`) and the `@flux/db` rows. Nothing in
 * `packages/core/src/search` imports those adapters. `C` is the adapter's condition type (SQL):
 * core passes it through without looking inside.
 */

/** The object that carries the permission of a search row. */
export type SearchAudienceType = 'project' | 'dm' | 'members';

/** Audiences of one type in one workspace that the principal may read now, as the policy's list condition. */
export interface SearchAudience<C> {
  type: SearchAudienceType;
  workspaceId: string;
  condition: C | null;
}

export interface SearchAccess<C> {
  /** Every audience the principal may read now, across the workspaces they are active in. Fresh on every call. */
  audiences(principal: Principal): Promise<SearchAudience<C>[]>;
}

/** Where a page ended: the last visible result's rank, time and row. Only ever sent sealed. */
export interface SearchPosition { score: string; at: string; id: string }

export interface SearchPlan {
  text: string;
  prefix: string | null;
  fuzzy: boolean;
  /** The task number the query names on its own ("#12"); that task ranks first (#276). */
  number: number | null;
  /** The plain words of the prefix query (letters and digits), also looked up in the index. */
  words: string;
  kinds: SearchKind[] | null;
  place: { type: 'project' | 'dm'; id: string } | null;
  author: { kind: 'human' | 'agent'; id: string } | null;
  after: SearchPosition | null;
  limit: number;
  reader: string;
  /** Plain words (F-042, #1293): any of them matches. The encrypted workspaces' in-memory search follows it; the BM25 statement is chosen by the service. */
  anyWord?: boolean;
  /** People's search (⌘K, persona round 6): a hit that holds only the little words of a longer search (`isSearchStopWord`) is cut. An agent's search keeps every hit. */
  cutWeak?: boolean;
}

export interface SearchRow {
  position: SearchPosition;
  kind: SearchKind;
  workspaceId: string;
  workspaceName: string | null;
  objectId: string;
  parentId: string | null;
  projectId: string | null;
  projectName: string | null;
  /** The name of the DM of a DM message. */
  dmName: string | null;
  /** A task's number in its project (#514). */
  workNumber: number | null;
  version: number | null;
  currentVersion: number | null;
  status: string | null;
  /** A message's place in its conversation (or direct message): what `flux_read_around` reads from (#1290). */
  sequence?: number | null;
  /** A file's part of the text (C-63): the PDF page where the part begins, and the message the file was sent with. */
  page?: number | null;
  messageId?: string | null;
  /** A Wiki page's picture or file (C-85): its page. */
  docId?: string | null;
  title: SearchText;
  snippet: SearchText | null;
  hasBody: boolean;
  authorName: string | null;
  /** The author is a person who left the company of the row's workspace or was removed from it, and has not come back (#1424, 2026-11-17). */
  authorRemoved?: boolean;
  /** An agent author's owner, for its one label "Planner · Ada's agent". */
  agentOwnerName?: string | null;
  /** The client or assistant a message was posted through, for the author's line ("Ada · via Claude Code"). */
  via?: string | null;
  /** `via` names an agent whose answer its person showed everyone ("Ada's Assistant"), not a local client (#1424). */
  viaAgent?: boolean;
  /** The agent's colour when the author is an agent, or when the message is an agent's answer its person showed everyone (#1528). */
  agentColour?: AgentColour | null;
  author: { kind: 'human' | 'agent'; id: string } | null;
  at: Date;
}

/** What the statement of a search reads (EXPLAIN ANALYZE, BUFFERS): test support. */
export interface SearchWork {
  /** Table rows read by scan nodes, including rows a filter discarded. */
  rows: number;
  /** Row addresses produced by the search index scans. */
  indexRows: number;
  /** Buffers read by the scans of the search table and its index, index pages included. */
  searchBuffers: number;
  /** Buffers of the whole statements. */
  buffers: number;
  /** Index scans on the search table, and the index keys each one looks up. */
  indexScans: number;
  lookups: number;
  nodes: string[];
}

/** Rows only; the statement composes the audiences' conditions before ranking and limit. */
export interface SearchRepository<C> {
  /** The exact search: every word, the last as a prefix, the web search syntax (quotes, `or`, `-word`). */
  page(audiences: SearchAudience<C>[], plan: SearchPlan): Promise<SearchRow[]>;
  /** The BM25 search (F-042): any of the words, the company languages' stems (C-84), accents folded, ranked by how rare the words are. Same audiences, filters and cursor. */
  ranked(audiences: SearchAudience<C>[], plan: SearchPlan): Promise<SearchRow[]>;
  /** Test support: rows examined by the statement of a plan. */
  explain(audiences: SearchAudience<C>[], plan: SearchPlan): Promise<SearchWork>;
}

/** What the in-memory index of the unlocked encrypted workspaces answers (F-030 S2b): rows already past the cursor, best first. */
export interface SealedSearchAnswer {
  rows: SearchRow[];
  /** Encrypted workspaces too large to hold in memory. */
  unavailable: string[];
  /** Test support: postings read and documents examined. */
  work: { postings: number; terms: number; documents: number };
}

/** Search in the encrypted workspaces among the audiences. Access is decided already: only these audiences' partitions are read. */
export interface SealedSearchRepository<C> {
  search(audiences: SearchAudience<C>[], plan: SearchPlan): Promise<SealedSearchAnswer>;
}

/** Seals a position to one principal and one query; anything else opens to null. */
export interface SearchCursors {
  seal(principal: Principal, scope: string, position: SearchPosition): string;
  open(principal: Principal, scope: string, token: string): SearchPosition | null;
}

export interface SearchPorts<C> {
  access: SearchAccess<C>;
  rows: SearchRepository<C>;
  /** Absent when the deployment cannot open encrypted workspaces (nothing then to merge). */
  sealed?: SealedSearchRepository<C>;
  cursors: SearchCursors;
  /** C-74 (#1615): which of a page's messages are pinned in their conversation. Absent, no row is marked. */
  pins?: { pinnedAmong(messageIds: readonly string[]): Promise<Set<string>> };
  /** C-83 (#1649): the titles of the pages above each Wiki page found, the top first; a top-level page has none. Absent, no path is shown. */
  docPaths?: { pathsOf(pages: readonly { id: string; projectId: string }[]): Promise<Map<string, string[]>> };
}
