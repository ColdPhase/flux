import type { AgentProjectOwner, DecisionStatus, LabelColour, WaitingOn, LinkOwnerType, LinkRole, ObjectRef, TaskLabel, TaskPlanIntent, TaskListFilters, TaskPriority, TaskRepeat, WorkStatus } from '@flux/contracts';
import type { Principal } from '../principal.js';
import type { PlanIntentRecord, TaskGraphReader } from './task-graph.js';
import type { GithubRuleReading } from '../github/rules.js';

/**
 * Ports of the work and decision use cases (issues #101, #46). Core states what it
 * needs; the server implements them with the access policy (`authorize`, `evaluateProject`,
 * `visibleFilter`), the `@flux/db` work rows and `recordEvent`, and passes them in. Nothing in
 * `packages/core/src/work` imports those adapters.
 */

/** A person or an agent as stored on a row. */
export interface ActorRef {
  kind: 'human' | 'agent';
  id: string;
}

export interface WorkRecord {
  id: string;
  workspaceId: string;
  projectId: string;
  /** The task's number in its project, "#12" (#276). */
  number: number;
  title: string;
  outcome: string;
  status: WorkStatus;
  blocker: string | null;
  /** The person a blocked task waits for (#550); null unless blocked. */
  waitingFor: ActorRef | null;
  /** The decision or task a blocked task waits for (#868); null unless blocked, and never together with `waitingFor`. */
  waitingOn: { kind: 'decision' | 'task'; id: string } | null;
  /** Done and dropped, not finished (#868). */
  dropped: boolean;
  /** The one optional line at Done, "what came of it" (#868). */
  cameOfIt: string | null;
  /** The calendar day it is due (#488), `YYYY-MM-DD`; null for none. */
  dueOn: string | null;
  /** How it repeats (#1698, C-94); null for a task that does not. Only with a due day. */
  repeat: TaskRepeat | null;
  /** The task whose Done made this one the next of a repeating task; null for any other. */
  repeatsFrom: string | null;
  /** Everyone who is to do it (#1669), in the order they were added; empty for nobody. */
  owners: ActorRef[];
  /** The task's checklist (#1692, C-89), in its order; `[]` for a task without one. */
  checklist: ChecklistRecord[];
  /** Urgent, High, Normal or Low (#1693). */
  priority: TaskPriority;
  createdBy: ActorRef;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  creationOrigin?: 'native_agent' | 'ai_proposal' | 'human' | null;
  creationBaselineVersion?: number | null;
  firstPersistedUseAt?: Date | null;
  creationRevertedAt?: Date | null;
  creationRevertedBy?: ActorRef | null;
  creationReversionNoticeId?: string | null;
}

/** One item of a task's checklist as it is stored: who ticked it by id, and when (ISO 8601). */
export interface ChecklistRecord { id: string; text: string; done: boolean; doneBy: ActorRef | null; doneAt: string | null }

/** A label of a space (#1694); `createdBy` is who made it. */
export interface LabelRecord { id: string; workspaceId: string; projectId: string; name: string; colour: LabelColour; createdBy: ActorRef; createdAt: Date }

export interface DecisionRecord {
  id: string;
  workspaceId: string;
  projectId: string;
  title: string;
  rationale: string;
  status: DecisionStatus;
  proposedBy: ActorRef;
  decidedBy: string | null;
  decidedAt: Date | null;
  supersedesId: string | null;
  supersededById: string | null;
  supersededAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ObjectLinkRecord {
  id: string;
  projectId: string;
  role: LinkRole;
  fromType: LinkOwnerType;
  fromId: string;
  toType: ObjectRef['type'];
  toId: string;
  toVersion: number | null;
  createdAt: Date;
}

/** A task to insert; its number is given by the database (#276). */
export type NewWork = Omit<WorkRecord, 'number' | 'version' | 'createdAt' | 'updatedAt' | 'checklist' | 'priority' | 'dropped' | 'cameOfIt' | 'repeat' | 'repeatsFrom'> & {
  checklist?: ChecklistRecord[];
  priority?: TaskPriority;
  repeat?: TaskRepeat | null;
  clientCommandId?: string;
  requestFingerprint?: string;
};
export interface TaskCreationNoticeRecord {
  id: string;
  workspaceId: string;
  projectId: string;
  workId: string;
  workTitle: string;
  kind: 'task.created' | 'task.creation_reverted' | 'task.blocked' | 'task.unblocked' | 'task.resumed';
  workNumber: number;
  createdBy: ActorRef;
  sources: ObjectRef[];
  /** For a blocked line (#550): who the task waits for and the reason, as the line said them. */
  waitingFor?: ActorRef | null;
  reason?: string | null;
  /** The task's creation was undone (#238): when, by whom, and the notice that says so; read with the line (#1429), not task by task. */
  reverted: { at: Date; by: ActorRef; noticeId: string } | null;
  createdAt: Date;
}
/** A decision as the conversation announces it (#694): one card, its title and state current, and who accepted it on the card (#1424 D). */
export type ObjectNoticeRecord = {
  id: string;
  workspaceId: string;
  projectId: string;
  title: string;
  by: ActorRef;
  sources: ObjectRef[];
  conversationId: string | null;
  createdAt: Date;
} & { kind: 'decision.proposed'; decisionId: string; status: DecisionStatus; decided: { by: ActorRef; at: Date } | null;
  /** Its one discussion (#1424): the thread on its card, its size and its newest message's time. */
  discussion: { conversationId: string; replyCount: number; lastReplyAt: Date } | null };
/** The native command that keeps a durable retry receipt (#154); creation keeps its own identity on the task row. */
export type NativeOperation = 'work.update';
export interface NativeCommandReceipt {
  operation: NativeOperation;
  commandId: string;
  fingerprint: string;
  /** The produced object: a task and its produced version. */
  object: { type: 'work'; id: string; version: number };
  /** Contribution messages this command made on canonical task threads. */
  messageIds: string[];
}
export type WorkChanges = Partial<Pick<WorkRecord, 'title' | 'outcome' | 'status' | 'blocker' | 'waitingFor' | 'waitingOn' | 'dropped' | 'cameOfIt' | 'dueOn' | 'repeat' | 'owners' | 'checklist' | 'priority'>>;

/** What one change of a task's status, owners, due date, title or description kept (#488); the repository records it with the change. */
export type TaskActivityDetail =
  | { kind: 'status'; from: WorkStatus; to: WorkStatus; blocker: string | null; waitingForUserId: string | null; waitingOn: string | null; dropped: boolean }
  /** Who one change added as owners and who it removed (#1669). */
  | { kind: 'owner'; added: ActorRef[]; removed: ActorRef[] }
  | { kind: 'due'; from: string | null; to: string | null }
  | { kind: 'title'; from: string; to: string }
  | { kind: 'description' }
  | { kind: 'priority'; from: TaskPriority; to: TaskPriority }
  /** The repeat rule before and after (#1698); null for never. */
  | { kind: 'repeat'; from: TaskRepeat | null; to: TaskRepeat | null }
  /** Which labels one change added and took off, as they were named then (#1694). */
  | { kind: 'labels'; added: TaskLabel[]; removed: TaskLabel[] }
  /** One checklist item added, ticked, unticked, changed (`from` its earlier words) or removed (#1692). */
  | { kind: 'checklist'; change: 'added' | 'ticked' | 'unticked' | 'changed' | 'removed'; itemId: string; text: string; from?: string }
  /** On the subtask: the task it was part of and the one it is part of now, by id; null for none (C-89 (6)). */
  | { kind: 'parent'; from: string | null; to: string | null }
  /** On the parent: a subtask added or removed, by id. */
  | { kind: 'subtask'; change: 'added' | 'removed'; taskId: string };
export type TaskActivityRecord = TaskActivityDetail & {
  id: string;
  workId: string;
  at: Date;
  /** The microsecond-exact instant the entry sorts by, UTC ISO 8601: what a paging cursor is made of. */
  position: string;
  by: ActorRef;
  /** The change was made by a linked pull request's task rule on its author's behalf. */
  automation: TaskChangeVia | null;
};
/** Where an older page of activity starts: strictly before this entry in (time, id) order. */
export interface TaskActivityPosition { position: string; id: string }
/** Who a change is made by when it is a task rule acting for its author. */
export type TaskChangeVia = 'github_rule' | 'agent_rule' | 'agent_unable' | 'agent_stopped' | 'agent_deleted' | 'wait_resolved';
export type NewDecision = Pick<DecisionRecord, 'id' | 'workspaceId' | 'projectId' | 'title' | 'rationale' | 'proposedBy' | 'supersedesId'>;
export type DecisionChanges = Partial<Pick<DecisionRecord, 'status' | 'decidedBy' | 'decidedAt' | 'supersededById' | 'supersededAt'>>;
export interface NewObjectLink {
  id: string;
  workspaceId: string;
  projectId: string;
  role: LinkRole;
  from: { type: LinkOwnerType; id: string };
  to: ObjectRef;
  createdBy: ActorRef;
}

/** What a task presents of its plan: its direct prerequisites with their current state and its intent. */
export interface TaskPlanRecord {
  /** Ascending by id. */
  prerequisites: { id: string; title: string; status: WorkStatus }[];
  planIntent: TaskPlanIntent | null;
}

export interface Paged<T> { items: T[]; total: number }
export interface PageWindow { limit: number; offset: number }
/**
 * A first page of announcements that reaches back to `since` (#1429): every one at or after it and the first one before it, so a reader
 * that shows them beside messages from `since` on needs no further page; `null` asks for all of them. Never more than `most`, never
 * fewer than the window's limit.
 */
export interface NoticeReach { since: Date | null; most: number }

/** Adapter over the core access policy. It never reveals objects the principal cannot see. */
export interface WorkAccess {
  /**
   * Throws NotFoundError when the project is invisible to the principal and ForbiddenError when
   * `write` is not allowed. Inside a change pass `lock` so a concurrent revocation waits or is
   * seen. Returns the project's workspace.
   */
  requireProject(principal: Principal, action: 'read' | 'write' | 'manage', projectId: string, options?: { lock?: boolean }): Promise<{ workspaceId: string; guest?: boolean }>;
  /** Throws NotFoundError unless the principal is active in the workspace. */
  requireWorkspace(principal: Principal, workspaceId: string): Promise<void>;
  /** Whether a prospective owner can currently read the project. */
  canRead(candidate: ActorRef, projectId: string): Promise<boolean>;
  /** F-029: whether AI is on in the project's workspace (the policy row is held `FOR SHARE`). */
  aiAllowed(projectId: string): Promise<boolean>;
  /**
   * #904 (AG-5): whether the agent is one of the acting person's own agents, the person being the principal (or, for an agent, the
   * agent's owner). A task is given to your own agent and to nobody else's. Without it no task can be given to an agent.
   */
  ownsAgent?(principal: Principal, agentId: string): Promise<boolean>;
}

/** Rows only; the repository makes no access decisions (the use cases ask {@link WorkAccess}). */
export interface WorkRepository extends TaskGraphReader {
  /** The project of an object, whoever may read it; callers must authorize before using it. */
  locate(type: 'work' | 'decision', id: string): Promise<{ projectId: string } | null>;
  listWork(projectId: string, page: PageWindow): Promise<Paged<WorkRecord>>;
  /** The tasks of a space the toolbar's filters keep (C-93, #1756), in the order of its columns; the filter is the Tasks tab's own. */
  listTasks(projectId: string, page: PageWindow, read: { actor: ActorRef; filters: TaskListFilters }): Promise<Paged<WorkRecord>>;
  /**
   * Unfinished work owned by `owner` in the projects of `workspaceId` that pass the
   * policy's list filter (`visibleFilter`) for `principal`, applied before the page and the total.
   */
  listAssignedVisible(principal: Principal, workspaceId: string, owner: ActorRef, page: PageWindow): Promise<Paged<WorkRecord>>;
  /** Unfinished work `creator` made for another person, in the projects of the workspace the principal can currently read (#1519). */
  listGivenVisible(principal: Principal, workspaceId: string, creator: ActorRef, page: PageWindow): Promise<Paged<WorkRecord>>;
  findWork(id: string, options?: { lock?: boolean }): Promise<WorkRecord | null>;
  /** Several tasks in one read, by id; a missing id is absent from the map (a page of notices needs its tasks, #828). */
  findWorks(ids: readonly string[]): Promise<Map<string, WorkRecord>>;
  insertWork(work: NewWork): Promise<WorkRecord>;
  /** Acquires the durable retry lock before looking up an earlier creation. */
  createdWork(projectId: string, by: ActorRef, commandId: string): Promise<{ work: WorkRecord; fingerprint: string } | null>;
  /** Called in the same transaction as the work row, links and stream event. */
  insertCreationNotice(work: WorkRecord, sources: ObjectRef[]): Promise<void>;
  listTaskNotices(projectId: string, page: PageWindow, reach?: NoticeReach): Promise<Paged<TaskCreationNoticeRecord>>;
  /** The decisions of the project, one card each, newest first (#694, #1424 D). */
  listObjectNotices(projectId: string, page: PageWindow, reach?: NoticeReach): Promise<Paged<ObjectNoticeRecord>>;
  /**
   * Takes a proposal back (#1424 L), under the project's graph lock and the decision's row lock: `used` when something else names it
   * (a link to it, a task that waits for it, a decision that replaces it); otherwise the row, its own links, the notifications about
   * it and the Inbox choices made on it are deleted.
   */
  withdrawDecision(id: string): Promise<'withdrawn' | 'used'>;
  /**
   * The tasks an acceptance resumed (#1424 round 8), each with its version right after: kept by the accept (replacing what an earlier
   * acceptance of the same decision kept), read by its Undo, and cleared by `resumptions(id, { clear: true })`.
   */
  recordResumptions(scope: { workspaceId: string; projectId: string }, decisionId: string, tasks: readonly { id: string; version: number; blocker: string | null }[]): Promise<void>;
  resumptions(decisionId: string, options?: { clear?: boolean }): Promise<{ workId: string; version: number; blocker: string | null }[]>;
  /** Whether a decision other than `replacing` (proposed or accepted) names this one as the decision it replaces (#1424 round 8). */
  namedAsReplaced(id: string): Promise<boolean>;
  /**
   * An acceptance's Undo takes back what its resumption of this task left (#1424 round 8): the task's "can continue" line by `by` in the
   * conversation, and the "can continue" notifications its owner got from it since `since` (with their queued emails).
   */
  takeBackResumption(work: WorkRecord, by: ActorRef, since: Date): Promise<void>;
  /** The reason the task had when its latest change of state took it out of Blocked, or null (personas-33: the Inbox's Undo of a Done). */
  reasonLeftBlockedWith(workId: string): Promise<string | null>;
  /** Whether one of these messages of the project was written by this person (#1424 M: a task made from your own message is yours). */
  messageWrittenBy(projectId: string, messageIds: readonly string[], userId: string): Promise<boolean>;
  /**
   * One "blocked" or "unblocked" line of the conversation (#550), in the transaction of the change. `undoes`: the change is an Undo, which
   * takes back the task's latest line instead when that line is the move it undoes, by the same actor.
   */
  insertTaskUpdate(work: WorkRecord, update: { kind: 'task.blocked' | 'task.unblocked' | 'task.resumed'; by: ActorRef; waitingFor: ActorRef | null; reason: string | null; undoes?: boolean }): Promise<void>;
  /** The blocked tasks that wait for this decision or task (#868), ascending by id. Read under the project's graph lock. */
  waiters(target: { kind: 'decision' | 'task'; id: string }): Promise<string[]>;
  /** Whether `start` waits, however far round, for the task `target` (#868): the chain of waits, followed to its end or to a loop. */
  waitsFor(start: string, target: string): Promise<boolean>;
  /** What tasks wait for besides a person, by `kind:id` (#868): a decision's title, a task's number and title. A missing one is absent. */
  waitingTargets(refs: readonly { kind: 'decision' | 'task'; id: string }[]): Promise<Map<string, WaitingOn>>;
  /**
   * Blocked, unfinished work in visible projects that concerns `userId`: they own it, it waits for
   * them, or an agent they own holds it (#550).
   */
  listBlockedFor(principal: Principal, workspaceId: string, userId: string, page: PageWindow): Promise<Paged<WorkRecord>>;
  /**
   * Acquires the durable native-command lock before looking up an earlier command of this exact actor,
   * project, operation and client command UUID. Taken before any task lock.
   */
  nativeCommand(projectId: string, by: ActorRef, operation: NativeOperation, commandId: string): Promise<NativeCommandReceipt | null>;
  /** Called in the same transaction as the command's effects, after its contributions. */
  recordNativeCommand(scope: { workspaceId: string; projectId: string }, by: ActorRef, receipt: NativeCommandReceipt): Promise<void>;
  /** Same task-use fence as every persisted writer; no independently owned transaction. */
  taskUseTargets(refs: readonly ObjectRef[]): Promise<readonly string[]>;
  prepareTaskUse(ids: readonly string[]): Promise<{ ids: readonly string[]; mark(ids?: readonly string[]): Promise<void> }>;
  lockPreparedTaskUse(ids: readonly string[]): Promise<{ ids: readonly string[]; projectIds: readonly string[]; mark(ids?: readonly string[]): Promise<void> }>;
  /** Optional for pure domain compositions; the production adapter marks the tasks a decision is about as used (#394). */
  artifactUsed?(scope:{workspaceId:string;projectId:string},boundary:{kind:'decision';id:string;revision:string},
    retained:{readonly ids:readonly string[];mark(ids?:readonly string[]):Promise<void>}):Promise<void>;
  creatorAgentOwner(agentId: string, options?: { lock?: boolean }): Promise<string | null>;
  creationUndoReceipt(projectId: string, by: ActorRef, commandId: string): Promise<{ workId: string; fingerprint: string; noticeId: string } | null>;
  revertCreation(work: WorkRecord, by: ActorRef, commandId: string, fingerprint: string): Promise<{ work: WorkRecord; noticeId: string }>;
  creationBaselineMatches(workId: string): Promise<boolean>;
  recordCreationBaseline(work: WorkRecord): Promise<void>;
  /** The signed-in person's own reminder on a task (#1697), when it comes; null for none. */
  reminderAt(userId: string, workId: string): Promise<Date | null>;
  putReminder(scope: { workspaceId: string; projectId: string }, userId: string, workId: string, at: Date): Promise<void>;
  removeReminder(userId: string, workId: string): Promise<boolean>;
  /** The day it is for `by` (their time zone's; an agent's is its owner's): what a repeat counts from and what "a repeat without a due day" sets (#1698). */
  actorDay(by: ActorRef, now: Date): Promise<string>;
  /** Done made the next task of the repeating `done` (#1698, C-94), in the caller's transaction: its id; null when it has one already or does not repeat. */
  repeatNext(done: WorkRecord, today: string): Promise<string | null>;
  /** The next task a finished repeating task made, if any. */
  repeatSuccessor(doneId: string): Promise<string | null>;
  /** A finished repeating task opened again takes back the next one it made while nobody has touched it; whether it did. */
  repeatRetire(doneId: string): Promise<boolean>;
  /**
   * Applies the changes and increments the version; the caller has checked the version. In the same transaction it
   * keeps one activity entry (#488) per field of status, owner, due date and title that really changed, made by `by`
   * (`via`: on behalf of that person by a task rule). A change that leaves them as they were keeps none.
   */
  /** `undoes`: the change is an Undo, which takes back the history's latest line of each kind it changes when that line is the change it undoes. */
  updateWork(id: string, changes: WorkChanges, by: ActorRef, via?: TaskChangeVia, options?: { undoes?: boolean }): Promise<WorkRecord>;
  /**
   * Optional for pure domain compositions; the production adapter supplies both (#985). A person taking a task from an agent also ends
   * a local client's hold on it. `lockAgentSlots` takes the agent's co-work connection slots, before any graph or task lock, as claims and
   * Stop do, so the two never wait on each other; `endAgentHold` ends every unfinished unit of the agent's connections on the task
   * (state `stopped`, lease cleared) and, when there was one, keeps Stop's own record of who did it ("Stopped by Ada"): its id, or
   * null when the agent held no unit.
   */
  lockAgentSlots?(workspaceId: string, agentId: string): Promise<void>;
  endAgentHold?(by: { workspaceId: string; projectId: string; taskId: string; agentId: string; stoppedBy: string }): Promise<{ stopId: string } | null>;
  /** The activity of a task, newest first, `limit` entries from after `before`, plus whether older ones exist. */
  listTaskActivity(workId: string, window: { limit: number; before: TaskActivityPosition | null }): Promise<{ items: TaskActivityRecord[]; hasMore: boolean }>;
  /**
   * Optional for pure domain compositions; the production adapter supplies it. The owner an agent shows to this
   * project's readers (#339 AC-2), for these agent ids, as the task detail's authors carry it.
   */
  agentOwners?(projectId: string, workspaceId: string, agentIds: readonly string[]): Promise<ReadonlyMap<string, AgentProjectOwner>>;
  /**
   * Locks the task rows of the workspace in ascending id order and returns those that exist with their
   * project. Callers hold the project graph locks first; this is the complete sorted task pass.
   */
  lockTasks(workspaceId: string, ids: readonly string[]): Promise<{ id: string; projectId: string }[]>;
  /** Replaces the direct prerequisites of one task. Ids are validated, locked and cycle-checked by the caller. */
  replaceDependencies(scope: { workspaceId: string; projectId: string }, taskId: string, prerequisiteIds: readonly string[]): Promise<void>;
  /** Prerequisites with their state and the plan intent of each task; tasks with neither are absent. */
  taskPlans(taskIds: readonly string[]): Promise<Map<string, TaskPlanRecord>>;
  /** "Let linked PRs move this task" rules of these tasks (#74 G-1a); tasks without one are absent. */
  githubRules(taskIds: readonly string[]): Promise<Map<string, GithubRuleReading>>;
  /**
   * A person's explicit change of status, blocker or parking is a manual override: suspends the task's active rule in the
   * same transaction (task row already locked), keeping one history line and growing its revision. False without a rule.
   */
  suspendGithubRule(task: { id: string; fromStatus: WorkStatus; status: WorkStatus; version: number }): Promise<boolean>;
  /** Share-locks the plan material of the project and returns its current version, or null when it is not there. */
  lockPlanSource(workspaceId: string, projectId: string, materialId: string): Promise<{ currentVersion: number } | null>;
  findPlanIntent(projectId: string, intent: TaskPlanIntent): Promise<PlanIntentRecord | null>;
  insertPlanIntent(scope: { workspaceId: string; projectId: string }, intent: TaskPlanIntent, record: PlanIntentRecord): Promise<void>;
  listDecisions(projectId: string, page: PageWindow): Promise<Paged<DecisionRecord>>;
  findDecision(id: string, options?: { lock?: boolean }): Promise<DecisionRecord | null>;
  insertDecision(decision: NewDecision): Promise<DecisionRecord>;
  updateDecision(id: string, changes: DecisionChanges): Promise<DecisionRecord>;
  /** Links from or to any of these ids, oldest first. */
  links(ids: string[]): Promise<ObjectLinkRecord[]>;
  /** Inserts links; an identical existing link is kept. */
  /** IDs of newly inserted links only; an exact existing link is an observation. */
  insertLinks(links: NewObjectLink[]): Promise<string[]>;
  /** The labels of these tasks in the order they were added (#1694); a task with none is absent. */
  labelsOf(workIds: readonly string[]): Promise<Map<string, TaskLabel[]>>;
  /** Those of these ids that are labels of the space, in the order of `ids` (a label of another space is not one). */
  labelsIn(projectId: string, ids: readonly string[], options?: { lock?: boolean }): Promise<TaskLabel[]>;
  /** Gives the task exactly these labels (#1694) and keeps one history line of who was added and taken off. The caller holds the task row. */
  setTaskLabels(scope: { workspaceId: string; projectId: string }, taskId: string, labelIds: readonly string[], by: ActorRef): Promise<void>;
  /** Gives a task made with labels those labels; creation is not a history line. */
  attachTaskLabels(scope: { workspaceId: string; projectId: string }, taskId: string, labelIds: readonly string[]): Promise<void>;
  /** The labels of a space in the order they were made; with how many tasks carry each from `labelCounts`. */
  listLabels(projectId: string): Promise<LabelRecord[]>;
  labelCounts(projectId: string): Promise<Map<string, number>>;
  /** The one lock under which a space's task order is written (C-93): two drags at once read each other's result. */
  lockTaskOrder(projectId: string): Promise<void>;
  /** Puts the task where `placement` says in the column it is in; false when the card it names is not in that column (C-93, #1695). */
  placeTask(task: { id: string; projectId: string; status: string }, placement: { edge: 'top' | 'bottom' } | { before: string } | { after: string }): Promise<boolean>;
  findLabel(id: string, options?: { lock?: boolean }): Promise<LabelRecord | null>;
  /** The one lock under which a space's label names are compared (ciphertext cannot be compared in SQL). */
  lockLabels(projectId: string): Promise<void>;
  insertLabel(label: { id: string; workspaceId: string; projectId: string; name: string; colour: LabelColour; createdBy: ActorRef }): Promise<LabelRecord>;
  updateLabel(id: string, changes: { name?: string; colour?: LabelColour }): Promise<LabelRecord>;
  /** Removes the label from every task and deletes it; the tasks' versions do not move. */
  deleteLabel(id: string): Promise<void>;
  /** A task made as a subtask: the parent's history and its own say so, as a change of "Part of" does (C-89 (6)). */
  noteSubtaskCreated(scope: { workspaceId: string; projectId: string }, taskId: string, parentId: string, by: ActorRef): Promise<void>;
  /** The number and title (now) of these tasks, for a history line that names them by id; a task that is gone is absent. */
  taskLines(ids: readonly string[]): Promise<Map<string, { id: string; number: number; title: string }>>;
  /** The task this one is part of (C-81), or null for a task of its own. */
  parentOf(taskId: string): Promise<string | null>;
  /** Whether a task of which the creation was not undone is part of this one. */
  hasSubtasks(taskId: string): Promise<boolean>;
  /** Makes the task part of `parentId`, or a task of its own (null); its one `part_of` link is replaced. */
  setParent(scope: { workspaceId: string; projectId: string }, taskId: string, parentId: string | null, by: ActorRef): Promise<void>;
  /** Whether the referenced message, material version or object exists in the project. */
  targetExists(projectId: string, ref: ObjectRef): Promise<boolean>;
  /**
   * Titles of linked objects keyed by `<type>:<id>` (a message's opening words and its
   * conversation, a material version's title, a doc's current title, and for a link made before C-75 a project sketch's or
   * thought's title, shown as plain text). Only for references inside `projectId`; private sketches and their thoughts are never included.
   */
  titles(projectId: string, refs: ObjectRef[]): Promise<Map<string, { title: string; conversationId?: string }>>;
  /** Display names keyed by `<kind>:<id>`. */
  names(refs: ActorRef[]): Promise<Map<string, string>>;
  /** People no longer in the company of each workspace (left or removed, not back), keyed `<workspaceId>:<userId>`; absent in plain fakes. */
  formerMembers?(workspaceIds: string[], userIds: string[]): Promise<Set<string>>;
  /** `names`, with the people no longer in the company of `workspaceId` as `human:<id>` keys, read together; absent in plain fakes. */
  namesIn?(refs: ActorRef[], workspaceId: string | null): Promise<{ names: Map<string, string>; gone: Set<string> }>;
}

export type WorkEventKind =
  | 'project.work_created.v1'
  | 'project.work_updated.v1'
  | 'project.decision_proposed.v1'
  | 'project.decision_accepted.v1'
  /** Its proposer withdrew a proposal with Undo (#1424 L): readers refetch, and the card is gone. */
  | 'project.decision_withdrawn.v1'
  /** Its accepter took an acceptance back with Undo (#1424 round 8): readers refetch, and the card reads Proposed again. */
  | 'project.decision_unaccepted.v1'
  | 'project.link_created.v1'
  /** A person's change of Owner ended a local client's hold (#985); the same event as a Stop. */
  | 'project.agent_stopped.v1';

/** Records a versioned project event in the unit of work (identifiers only, never content). */
export interface WorkEventLog {
  record(principal: Principal, workspaceId: string, kind: WorkEventKind, projectId: string, data: Record<string, unknown>): Promise<void>;
}

/**
 * What an explicit native effect contributes to a task's canonical thread (#154). The command identity is
 * the stable domain command (a client UUID, or a freshly generated one when the caller gave none); every
 * message identity is derived from it plus the exact task, so a retry or replay can never append a second message.
 */
export type ContributionAnchor = { operation: 'work.update'; commandId: string };
export interface ContributionDraft {
  workId: string;
  kind: 'blocker' | 'came_of_it';
  /** The exact authored text: the saved blocker or the "what came of it" line. */
  body: string;
}
/** An opaque handle that moves through prepare, lockTasks and append, in that order only. */
export interface PreparedContributions {
  /** The task set in lock order (sorted). */
  readonly workIds: readonly string[];
}
/**
 * Mandatory hook of the work use cases. The caller has already established current project write
 * authority (locked access rows). The implementation joins the same transaction and event session as
 * the work use cases: it opens no unit of work, commits nothing and never flushes events. No work
 * command can run without it, so an effect can never be skipped by a missing or no-op adapter.
 */
export interface WorkContributions {
  /**
   * Locks every derived message command identity, sorted. Called after the caller's own command
   * identity and before ANY task lock.
   */
  prepare(principal: Principal, projectId: string, anchor: ContributionAnchor, drafts: readonly ContributionDraft[]): Promise<PreparedContributions>;
  /** Locks the complete sorted task set (and no other task) and returns the locked rows in that order. */
  lockTasks(prepared: PreparedContributions): Promise<WorkRecord[]>;
  /** Appends the canonical messages, binding the thread on first use, and queues their events. Needs lockTasks first. Returns the message ids. */
  append(prepared: PreparedContributions): Promise<string[]>;
  /** Whether every stored contribution message still exists for this actor and project; checked before an exact replay. */
  confirm(principal: Principal, projectId: string, messageIds: readonly string[]): Promise<boolean>;
}

export interface WorkPorts {
  access: WorkAccess;
  work: WorkRepository;
  events: WorkEventLog;
  contributions: WorkContributions;
  /** A task a person makes from messages answers what those messages asked of them (personas-28): their Inbox items of them are done. */
  inbox?: { answerWithTask(userId: string, projectId: string, messageIds: string[]): Promise<string[]> };
}

/**
 * Runs `work` in one transaction: the decision, the change and its event commit together or not
 * at all. Called on an open transaction (such as an idempotency scope) it nests in it.
 */
export interface WorkUnitOfWork {
  run<T>(work: (ports: WorkPorts) => Promise<T>): Promise<T>;
}
