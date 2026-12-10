import type { ProjectAccess } from './access.js';
import type { ChecklistCounts, TaskLabel, TaskPriority } from './task-fields.js';
import type { TaskRepeat } from './task-repeat.js';
import type { Decision, NamedPrincipal, ObjectLink, TaskLifecycle, WaitingOn, WorkItem, WorkObjectType, WorkStatus } from './work.js';

/** Bounded native reads (#155/#151/#136). These projections are NOT full WorkItem DTOs. */
export const projectWorkSummaryPath = (projectId: string) => `/api/v1/projects/${projectId}/work-summary`;
export const projectWorkViewPath = (projectId: string) => `/api/v1/projects/${projectId}/work-view`;
export const projectWorkAssociationsPath = (projectId: string) => `/api/v1/projects/${projectId}/work-associations`;
export const projectWorkRelationsPath = (projectId: string) => `/api/v1/projects/${projectId}/work-relations`;
export const projectWorkReferenceRowsPath = (projectId: string) => `/api/v1/projects/${projectId}/work-reference-rows`;
export const projectWorkDetailPath = (projectId: string, kind: WorkObjectType, id: string) =>
  `/api/v1/projects/${projectId}/work-objects/${kind}/${id}`;

export const WORK_GROUPS = ['needs', 'in_progress', 'blocked', 'open', 'finished', 'rules'] as const;
export type WorkGroup = typeof WORK_GROUPS[number];
export type WorkCounts = Record<WorkGroup, number>;
/** What a task's due day is read against by the Due filter (#1696). */
export const TASK_DUE_FILTERS = ['overdue', 'today', 'week', 'none'] as const;
export type TaskDueFilter = (typeof TASK_DUE_FILTERS)[number];
/** A person or agent in the People filter, or "no owner". */
export const NO_OWNER_FILTER = 'none';
export const WORK_READ_LIMITS = { defaultPage: 50, page: 100, sourceIds: 100, relationObjects: 100, edges: 100, query: 200, cursor: 512 } as const;

export interface WorkReadQuery {
  /** 1..100, default 50. A row page never hydrates implicit unlimited links. */
  limit?: number;
  /** Closed, scope-bound bidirectional keyset; not an authority capability. */
  cursor?: string;
}

/** Flat URL fields are closed: combinations not in this union are invalid. */
export type ProjectWorkViewQuery = WorkReadQuery & (
  /** `kinds: 'work'` lists only tasks: the Tasks tab shows tasks, decisions wait in the Inbox (#342). */
  | { purpose?: 'tasks'; group?: 'all' | WorkGroup; mine?: boolean; kinds?: 'work';
      /**
       * The tasks a filter keeps (C-89, C-93; #1693, #1694, #1696): each is a comma-separated list, a task matches ONE of its entries, and every filter given
       * must match (the sections of the Filter sheet). `priority`: urgent,high,normal,low. `labelIds`: labels of the space. `people`: `human:<id>`, `agent:<id>`
       * or `none` (no owner); a task with several owners matches any of them. `due`: overdue,today,week,none, read against `today`
       * (`YYYY-MM-DD`, the reader's own day) which `due` needs; "week" is today to the coming Sunday.
       */
      priority?: string; labelIds?: string; people?: string; due?: string; today?: string }
  | { purpose: 'choices'; choice: 'accepted_decisions'; q?: string }
  | { purpose: 'choices'; choice: 'open_work'; q?: string; selected?: string }
  | { purpose: 'choices'; choice: 'doc_refs'; kind: WorkObjectType; q?: string }
);

/** Exactly one source selector. messageIds is a comma-separated, normalized set of UUIDs. */
export type WorkAssociationQuery = WorkReadQuery & {
  relation?: 'source' | 'any';
  /** Continuation only within the current selected object window; it also binds that window. */
  edgeCursor?: string;
} & (
  | { messageIds: string; conversationId?: never; sourceCursor?: never }
  | { conversationId: string; messageIds?: never; sourceCursor?: string }
);

/** objects is a comma-separated set of native work:<id>,decision:<id> refs. */
export interface WorkRelationQuery extends WorkReadQuery {
  objects: string;
  /** Default all; a specific role selects that complete native relation subset. */
  role?: ObjectLink['role'];
}

export interface WorkReadRef { kind: WorkObjectType; id: string; title: string }
export interface WorkRelationCounts {
  /** Visible native edges; distinct objects are counted separately below. */
  edges: number;
  sourceMessages: number;
  sourceMaterials: number;
  decisions: number;
}

interface NativeRowBase {
  id: string;
  projectId: string;
  workspaceId: string;
  audience: { kind: 'project'; projectId: string };
  title: string;
  createdAt: string;
  relations: WorkRelationCounts;
}

export interface WorkRowProjection extends NativeRowBase {
  kind: 'work';
  /** The task's number in its project, "#12" (#276). */
  number: number;
  /** Direct native task prerequisites only; page rows never hydrate the graph. */
  prerequisiteCounts: { total: number; unmet: number };
  status: WorkStatus;
  /** Its owners in the order they were added (#1669); empty for "No owner". */
  owners: NamedPrincipal[];
  /** Urgent, High, Normal or Low (#1693): the card's and the List row's mark; Normal has none. */
  priority: TaskPriority;
  /** Its labels in the order they were added (#1694). */
  labels: TaskLabel[];
  /** How many checklist items are ticked of all (#1692), "2/5" on the card; `total` 0 for a task without a checklist. The items are on the task's detail. */
  checklistCounts: ChecklistCounts;
  /** How many of its subtasks (C-81) are Done of all (#1696): `1/3` on the card and the List row; `total` 0 for a task without subtasks. A subtask whose creation was undone is not counted. */
  subtaskCounts: ChecklistCounts;
  /** How many messages its discussion holds (#1696), the speech bubble and the number on the card and the List row; 0 for none. A message the assistant's Undo took back is not counted. */
  messageCount: number;
  blocker: string | null;
  /** The one person a blocked task waits for (#550). */
  waitingFor: NamedPrincipal | null;
  /** The one decision or task a blocked task waits for (#868), never together with `waitingFor`. */
  waitingOn: WaitingOn | null;
  /** A Done task that was dropped (#868): "Done · dropped". */
  dropped: boolean;
  /** A Done task's one line, "what came of it" (#868); null for none. */
  cameOfIt: string | null;
  /** The calendar day it is due (#488), `YYYY-MM-DD`; null for none. */
  dueOn: string | null;
  /** How it repeats (#1698): the card and the List row show ↻ when this is set. */
  repeat: TaskRepeat | null;
  rule: WorkReadRef | null;
  /** #238: a task whose creation was undone appears only as history (direct reads and existing references). */
  lifecycle?: TaskLifecycle;
  version: number;
  updatedAt: string;
}

export interface DecisionRowProjection extends NativeRowBase {
  kind: 'decision';
  status: Decision['status'];
  /** F-034: the decision's short reason, the first sentence of its rationale (at most 160 characters; empty for none). */
  reason: string;
  proposedBy: NamedPrincipal;
  decidedBy: NamedPrincipal | null;
  decidedAt: string | null;
  supersedes: string | null;
  supersededAt: string | null;
  supersededBy: string | null;
  version: number;
  updatedAt: string;
}

export type NativeWorkRow = WorkRowProjection | DecisionRowProjection;

/** One exact selected-identity observation; rows + opaque markers total <=100.
 * Missing and foreign identities are indistinguishable. This is not a collection API.
 */
export interface WorkReferenceRows {
  projectId: string;
  observedAt: string;
  access: ProjectAccess;
  items: NativeWorkRow[];
  unavailable: { kind: WorkObjectType; id: string }[];
}

export interface ProjectWorkSummary {
  projectId: string;
  /** Per-request coherent native DB observation, not a durable snapshot or permissions proof. */
  observedAt: string;
  /** Final current-policy access; counts/refs below describe the data observation. */
  access: ProjectAccess;
  all: WorkCounts;
  mine: WorkCounts;
  workTotal: number;
  /** Open, in-progress and blocked work; the Tasks tab count. */
  unfinishedTotal: number;
}

export interface WorkPage<T> {
  items: T[];
  total: number;
  limit: number;
  /** Number of currently selected objects preceding the first displayed item in this observation. */
  before: number;
  nextCursor: string | null;
  previousCursor: string | null;
}

export interface ProjectWorkView extends WorkPage<NativeWorkRow> {
  /** Atomic combined page + summary from the same native read transaction. */
  summary: ProjectWorkSummary;
  /** open_work only: explicit deep selection, outside eligible total/page, at most 1 additional row. */
  selected: NativeWorkRow | null;
  /**
   * F-030: a chooser search in an encrypted workspace uses the in-memory search index of the workspace. Present (true) when
   * the workspace is too large to hold in memory (`FLUX_SEALED_SEARCH_MAX_BYTES`): the search then finds nothing.
   */
  searchUnavailable?: true;
}

export interface SourceAssociationCounts {
  messageId: string;
  /** Distinct native object identities; relation edge counts are separate. */
  work: number;
  decisions: number;
  edges: number;
}

export interface WorkAssociations extends WorkPage<NativeWorkRow> {
  observedAt: string;
  /** Exact scoped totals per selected message (or per returned conversation message window). */
  sources: SourceAssociationCounts[];
  sourceTotal: number;
  /** Conversation scopes page their message-count window independently; at most 100 entries. */
  sourceNextCursor: string | null;
  sourcePreviousCursor: string | null;
  /** One GLOBAL matched-edge window for the current object page, at most 100 edges. */
  edges: WorkPage<ObjectLink>;
  /** Exact matching edges across the entire native source scope, not only the current object window. */
  edgeTotal: number;
}

export interface WorkRelations extends WorkPage<ObjectLink> { observedAt: string }

export type WorkDetailObject =
  | ({ kind: 'work' } & Omit<WorkItem, 'links'>)
  | ({ kind: 'decision' } & Omit<Decision, 'links'>);

export interface WorkDetailProjection {
  observedAt: string;
  access: ProjectAccess;
  object: WorkDetailObject;
  relations: WorkRelationCounts;
  /** At most 3 actual native earlier/later decision references. */
  context: WorkReadRef[];
}

/** Private, documented cursor envelope; wire clients treat it as opaque. */
export interface WorkReadCursor {
  v: 1;
  direction: 'next' | 'previous';
  /** SHA-256 of normalized project/principal/endpoint/selector/window; not raw source lists. */
  scope: string;
  /** Rank includes native kind/status bands; timestamps preserve PostgreSQL precision. */
  boundary: { rank: number; createdAt: string; id: string; /** A task read in its column's order (C-93): its place key, which then orders the page. */ key?: string };
}
