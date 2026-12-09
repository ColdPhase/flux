import type { DocMention, DocRefType, MessageFile, ObjectRef } from '@flux/contracts';
import type { Principal } from '../principal.js';
import type { ActorRef, Paged, PageWindow, WorkAccess, WorkRepository } from '../work/ports.js';
import type { DocLiveVersions } from '../editing/doc-ports.js';

/**
 * Ports of the project doc use cases (issue #112). Docs reuse the #36 material rows and their
 * immutable versions, the #101 typed links and the #101 access port. The server implements
 * them with the access policy (`evaluateProject`/`authorize`/`visibleFilter`), `@flux/db` rows,
 * `recordEvent` and a Markdown renderer; nothing in `packages/core/src/docs` imports them.
 */

export interface DocRecord {
  id: string;
  workspaceId: string;
  projectId: string;
  /** A person, or the agent that started the doc under a standing grant (#152). */
  createdBy: ActorRef;
  currentVersion: number;
  createdAt: Date;
  updatedAt: Date;
  /** The page it is under (C-83, #1649), null at the top level, and its place among its siblings. */
  parentId: string | null;
  position: number;
}

/** A page as the tree needs it (C-83): its current title, its parent and its place. */
export interface DocTreeRecord { id: string; title: string; parentId: string | null; position: number }

export interface DocVersionRecord {
  docId: string;
  projectId: string;
  version: number;
  title: string;
  body: string;
  /** A former saved source's link (#1508); the repository carries it to each next version. */
  url: string | null;
  reason: string;
  /** The actual author of this version: a person, or an agent writing under a standing grant (#152). */
  author: ActorRef;
  /** Immutable contributing humans of an explicit shared snapshot; the saver remains author. */
  contributors?: ActorRef[];
  liveSnapshot?: { generation: string; fromSequence: number; toSequence: number };
  createdAt: Date;
}

/** A doc with its current version (and its project's name, for lists). */
export interface DocWithCurrent {
  doc: DocRecord;
  current: DocVersionRecord;
  projectName: string;
}

export type NewDocVersion = Pick<DocVersionRecord, 'title' | 'body' | 'reason' | 'author'>;

/** #238: the complete graph/task fence a doc writer retains; `mark` only after the saved effect. */
export interface DocTaskUseFence { readonly ids: readonly string[]; mark(ids?: readonly string[]): Promise<void> }

/** Rows only; the repository makes no access decisions (the use cases ask {@link WorkAccess}). */
export interface DocRepository {
  /** Graph locks, then one sorted task pass over the doc's previous mentions and these references (#238). */
  prepareTaskUse(scope: { workspaceId: string; projectId: string }, docId: string, refs: readonly ObjectRef[], artifactVersion?: number): Promise<DocTaskUseFence>;
  /** Read-only check that the current previous/new task set is inside an already retained fence. */
  assertTaskUse(docId: string, refs: readonly ObjectRef[], retained: DocTaskUseFence): Promise<void>;
  /** The project of a doc, whoever may read it; callers must authorize before using it. */
  locate(id: string): Promise<{ projectId: string } | null>;
  /** Docs of a project, the most recently changed first. */
  list(projectId: string, page: PageWindow): Promise<Paged<DocWithCurrent>>;
  find(id: string, options?: { lock?: boolean }): Promise<DocWithCurrent | null>;
  version(id: string, version: number): Promise<DocVersionRecord | null>;
  /** Versions, newest first. */
  versions(id: string, page: PageWindow): Promise<Paged<DocVersionRecord>>;
  /** A new page after the last page of `parentId` (the top level when absent); the caller holds the tree lock and checked the parent. */
  insert(doc: { id: string; workspaceId: string; projectId: string; createdBy: ActorRef; parentId?: string | null }, first: NewDocVersion): Promise<DocWithCurrent>;
  /** Holds the space's page tree for the rest of the unit of work (C-83): taken before any page row lock by a create, a move and a delete. */
  lockTree(projectId: string): Promise<void>;
  /** Every page of the space, for the tree: id, current title, parent and place. */
  tree(projectId: string): Promise<DocTreeRecord[]>;
  /** Puts `ordered` under `parentId` in that order, places numbered from 0; nothing else of the pages changes. */
  arrange(projectId: string, parentId: string | null, ordered: readonly string[]): Promise<void>;
  /** Adds the next immutable version and makes it current; the caller holds the row lock. */
  append(id: string, next: NewDocVersion): Promise<DocWithCurrent>;
  /**
   * Takes the page away for everyone (#941): the page, its versions, its shared text, its links and search rows. What named it is
   * cleared by its own rule (suggestions and plan items about it go, a message that cited it says the page is deleted, a live
   * room on it ends). The caller holds the row lock and has checked the version.
   */
  remove(scope: { workspaceId: string; projectId: string }, docId: string): Promise<void>;
  /** Replaces the doc's `mentions` links with links to `targets`; other roles are kept. */
  replaceMentions(scope: { workspaceId: string; projectId: string }, docId: string, targets: ObjectRef[], by: ActorRef, retained?: DocTaskUseFence): Promise<void>;
}

/** A `flux:<type>/<id>` reference found in a Markdown text. */
export interface DocReference {
  type: DocRefType;
  id: string;
}

/**
 * Parses and renders the Markdown subset. `render` must escape raw HTML, allow only safe link
 * schemes, turn resolved `flux:` references into app links and missing ones into plain text,
 * and sanitize the result.
 */
export interface DocRenderer {
  references(markdown: string): DocReference[];
  render(markdown: string, mentions: Map<string, DocMention>): string;
}

export type DocEventKind = 'project.doc_created.v1' | 'project.doc_updated.v1' | 'project.doc_deleted.v1' | 'project.doc_moved.v1';

/** Records a versioned project event in the unit of work (identifiers only, never content). */
export interface DocEventLog {
  record(principal: Principal, workspaceId: string, kind: DocEventKind, projectId: string, data: Record<string, unknown>): Promise<void>;
}

export interface DocPorts {
  access: WorkAccess;
  docs: DocRepository;
  live: DocLiveVersions;
  /** The #101 rows: typed links, titles, names, and the decisions added to docs. */
  work: WorkRepository;
  events: DocEventLog;
  renderer: DocRenderer;
  /** C-85 (#1711): which `flux:file/<id>` references of a text are files of the space now (published, ready, no video's poster), in order. */
  files: { spaceFiles(projectId: string, ids: readonly string[]): Promise<MessageFile[]> };
}

/** Runs `work` in one transaction; on an open transaction (an idempotency scope) it nests. */
export interface DocUnitOfWork {
  run<T>(work: (ports: DocPorts) => Promise<T>): Promise<T>;
}
