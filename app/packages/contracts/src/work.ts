import type { PrincipalRef, VersionPrecondition } from './access.js';
import type { AgentProjectOwner, SendMessageCommand } from './conversation.js';
import type { GithubTaskRule } from './github.js';
import type { ChecklistItem, TaskLabel, TaskPriority } from './task-fields.js';
import type { TaskRepeat } from './task-repeat.js';

/**
 * Work items and decisions of a project (issue #101, foundation 8.5/8.6).
 * They are distinct objects with stable ids, connected to each other and to conversation
 * messages and material versions by many-to-many links. Everything is visible exactly to the
 * people and agents with current access to the project; there is no second audience.
 */
export const projectWorkPath = (projectId: string) => `/api/v1/projects/${projectId}/work`;
export const projectTaskNoticesPath = (projectId: string) => `/api/v1/projects/${projectId}/task-notices`;
/** The decisions a project's conversation announces (#694), newest first. */
export const projectObjectNoticesPath = (projectId: string) => `/api/v1/projects/${projectId}/object-notices`;
export const taskDiscussionPath = (workId: string) => `/api/v1/work/${workId}/discussion`;
/** The history of a task's status, owners, due date and title (#488), newest first. */
export const taskActivityPath = (workId: string) => `/api/v1/work/${workId}/activity`;

/**
 * A direct public contribution to a task thread. `handoff` marks an explicit public instruction to the next
 * person or agent; it carries no authority by itself. Blocker and "what came of it" contributions are never sent
 * this way: they come from saving a blocker or finishing a task with a line.
 */
export interface TaskContributionCommand extends SendMessageCommand {
  kind?: 'text' | 'handoff';
}

/** Explicit canonical root, also returned outside the bounded newest-message window. */
export interface TaskDiscussion {
  workId: string;
  workspaceId: string;
  projectId: string;
  conversationId: string | null;
  rootMessageId: string | null;
  root: import('./conversation.js').ConversationMessage | null;
  messages: import('./conversation.js').ConversationMessage[];
  messagePage: import('./conversation.js').Conversation['messagePage'];
}
/** The person a blocked task waits for says they are done (#868): the task goes back to Doing by itself. */
export const taskWaitingDonePath = (workId: string) => `/api/v1/work/${workId}/waiting-done`;
export const taskCreationUndoPath = (workId: string) => `/api/v1/work/${workId}/creation-undo`;
export interface UndoTaskCreationCommand { clientCommandId: string; expectedVersion: number }
/** `own_creation` (#763 B1): a person's own unchanged, unused task, which the toast after creating it offers to undo. */
export type TaskCreationUndoReason = 'eligible' | 'own_creation' | 'not_ai_origin' | 'eligibility_unknown' | 'task_used' | 'creation_changed' | 'not_authorized' | 'already_reverted';
export interface TaskCreationUndoEligibility { eligible: boolean; reason: TaskCreationUndoReason }
export type TaskLifecycle = { state: 'active' } | { state: 'creation_reverted'; noticeId: string; revertedAt: string; revertedBy: NamedPrincipal };
export interface UndoTaskCreationResult { work: WorkItem; noticeId: string; clientCommandId: string }

export const workItemPath = (workId: string) => `/api/v1/work/${workId}`;
export const projectDecisionsPath = (projectId: string) => `/api/v1/projects/${projectId}/decisions`;
export const decisionPath = (decisionId: string) => `/api/v1/decisions/${decisionId}`;
export const decisionAcceptPath = (decisionId: string) => `${decisionPath(decisionId)}/accept`;
/**
 * Its proposer takes a proposal back with Undo (founder decision L, #1424, 2026-11-15): a proposal reaches everyone at once, and
 * withdrawing it removes it for everyone with its notifications and Inbox items. `If-Match` is the proposal's version; 204.
 */
export const decisionWithdrawPath = (decisionId: string) => `${decisionPath(decisionId)}/withdraw`;
/**
 * Its accepter takes an acceptance back with Undo (founder decision, Hubert, 2026-11-15, round 8, #1424): Accept works at once, and Undo
 * makes the decision proposed again, brings back a decision it replaced and puts the tasks it resumed back to waiting. `If-Match` is the
 * version the accept returned; 200 with the decision. Refused once something rests on the acceptance (`409 DECISION_IN_USE`).
 */
export const decisionUnacceptPath = (decisionId: string) => `${decisionPath(decisionId)}/unaccept`;
/**
 * A decision's one discussion (founder decision, Hubert, 2026-11-15, #1424): a thread on its card in the space's conversation, which its
 * panel shows too. `GET` reads its messages, `POST` (a `SendMessageCommand`) writes one; the first creates the thread.
 */
export const decisionDiscussionPath = (decisionId: string) => `${decisionPath(decisionId)}/discussion`;
/** `GET /decisions/:id/discussion`: the newest messages oldest first; `conversationId` is null until someone has written. */
export interface DecisionDiscussion {
  decisionId: string;
  workspaceId: string;
  projectId: string;
  conversationId: string | null;
  messages: import('./conversation.js').ConversationMessage[];
  messagePage: import('./conversation.js').Conversation['messagePage'];
}
export const projectLinksPath = (projectId: string) => `/api/v1/projects/${projectId}/links`;
/** Work owned by the caller across every project of the workspace they can currently read. */
export const workspaceAssignedWorkPath = (workspaceId: string) => `/api/v1/workspaces/${workspaceId}/work/assigned`;
/** Unfinished work the caller created for another person, across every project of the workspace they can currently read (#1519, "tasks I gave others"). */
export const workspaceGivenWorkPath = (workspaceId: string) => `/api/v1/workspaces/${workspaceId}/work/given`;

/** A task has four states (#868). A task that was dropped is `done` with `dropped` set and, when someone said so, a `cameOfIt` line. */
export const WORK_STATUSES = ['open', 'in_progress', 'blocked', 'done'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];
export type DecisionStatus = 'proposed' | 'accepted' | 'superseded';
export type WorkObjectType = 'work' | 'decision';
/** Objects that own links: work objects and project docs (#112). */
export type LinkOwnerType = WorkObjectType | 'doc';

/**
 * `dependencies` and `intentKey` bound a native task's plan fields (#152): at most 50 same-project prerequisites and a trimmed 1-120
 * character plan intent key. `owners` bounds a task's owners (#1669, C-76): at most 20 distinct people and agents. A checklist and a
 * task's labels are bounded by `CHECKLIST_LIMITS` and `LABEL_LIMITS` (task-fields.ts).
 */
export const WORK_LIMITS = { title: 200, outcome: 20_000, blocker: 2000, rationale: 20_000, links: 50,
  dependencies: 50, intentKey: 120, cameOfIt: 500, owners: 20 } as const;

/** A page of a task's activity (#488): `limit` 1-`max`, `default` when omitted. */
export const TASK_ACTIVITY_PAGE = { default: 30, max: 50 } as const;

/** A stable reference to something in the same project. Material references pin a version. */
export type ObjectRef =
  | { type: 'message'; id: string }
  /**
   * A thought or a map of the project (#69), linked before the map was removed (C-75). Nothing links one now: a link kept from then is read
   * as its title in plain words, with nothing to open.
   */
  | { type: 'thought'; id: string }
  | { type: 'material'; id: string; version: number }
  /** A project doc (#112) as it currently reads. */
  | { type: 'doc'; id: string }
  | { type: 'sketch'; id: string }
  | { type: WorkObjectType; id: string };
/** What a new link or source may name: anything an {@link ObjectRef} names but a former map's thought or map (C-75). */
export type LinkableRef = Exclude<ObjectRef, { type: 'thought' | 'sketch' }>;

/**
 * `source`: created from, or based on, a message or material version (the source stays in place).
 * `affects`: a decision concerns this work.
 * `related`: any other connection.
 * `mentions`: the current text of a doc refers to it (#112); rewritten with each doc version.
 */
export type LinkRole = 'source' | 'affects' | 'related' | 'mentions' | 'part_of';

/** The task this one is part of (C-81), on a subtask's detail: enough to name it and open it. */
export interface TaskParent {
  id: string;
  number: number;
  title: string;
  status: WorkStatus;
}

/** One task that is part of another (#841): its state in words, and who has it. */
export interface TaskSubtask {
  id: string;
  number: number;
  title: string;
  status: WorkStatus;
  /** Its owners in the order they were added (#1669); empty for "No owner". */
  owners: NamedPrincipal[];
}

export interface ObjectLink {
  id: string;
  projectId: string;
  role: LinkRole;
  from: { type: LinkOwnerType; id: string };
  to: ObjectRef;
  /** Current titles of both ends (a message's opening words), so a reader can follow the link. */
  fromTitle: string;
  toTitle: string;
  /** The conversation of a message target, else null. */
  conversationId: string | null;
  createdAt: string;
}

/** A person or an agent (#29 principal) with its display name. */
export interface NamedPrincipal {
  kind: 'human' | 'agent';
  id: string;
  name: string;
  /**
   * Agents only, on native work rows and task details (#339 AC-2): the owner from the current
   * authorized project audience, the same boundary as `ConversationMessage` authors. Absent when
   * the owner is hidden or the agent is not in the audience; the browser never infers it otherwise.
   */
  projectOwner?: AgentProjectOwner;
  /** Agents only: the agent's own colour (final design §2), the same for every reader everywhere; absent for an agent with none (a local client's), which is ink. */
  colour?: import('./agents.js').AgentColour;
}

interface ProjectObject {
  id: string;
  projectId: string;
  workspaceId: string;
  audience: { kind: 'project'; projectId: string };
  /** Every link from or to this object, oldest first. */
  links: ObjectLink[];
  createdAt: string;
}

/**
 * The exact plan revision a task was created for, and a key within that revision (#152). It is an immutable
 * correlation shared by people and agents: it neither instructs nor authorizes anything, and an ordinary
 * material or wiki page never becomes approved policy through it.
 */
export interface TaskPlanIntent {
  materialId: string;
  version: number;
  intentKey: string;
}

/** The current state of a direct prerequisite. It is met only while it is `done`. */
export interface TaskPrerequisite {
  id: string;
  title: string;
  status: WorkStatus;
  met: boolean;
}

/**
 * What a blocked task waits for besides a person (#868): one decision or one other task of the same space. When the decision is accepted
 * or the task is done, the task goes back to Doing by itself.
 */
export type WaitingOn =
  | { kind: 'decision'; id: string; title: string }
  | { kind: 'task'; id: string; number: number; title: string };

/** What a task waits for, as a phrase after "waiting for": "the decision Use LoRa for the far beds" or "#7" (#868). */
export const waitingPhrase = (on: WaitingOn): string => on.kind === 'decision' ? `the decision ${on.title}` : `#${on.number}`;

/**
 * A task's owners named in one line where their faces do not show, as the Inbox's "Ada and Jonas are waiting for you" says them (#1669, C-89): up to
 * three are all named ("Ana", "Ana and Jonas", "Ana, Jonas and Kai"); with more, two are named and the rest counted ("Ana, Jonas and 2 more"; a count
 * is never "1 more", which would hide a name the line has room for). The cards show the same owners as up to three faces and "+2".
 */
export function ownerList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

/** A blocked task with nothing written about why, said one way everywhere (personas-27; return-view.md). */
export const NO_BLOCK_REASON = 'No reason was recorded.';

/**
 * What a blocked task waits for, said one way on the board, the panel, the List, Home's My tasks and the Inbox (personas-28): "Waiting for
 * Jonas", "Waiting for the decision Use LoRa for the far beds", "Waiting for #7", each with the reason after " · " when one was written too.
 * A reason alone reads as written when it is a sentence ("Needs the gateway first.") and after "Waiting for" when it is the thing waited for
 * ("the sensor delivery"); never "Waiting for Needs …". Nothing written is {@link NO_BLOCK_REASON}.
 */
export function blockedWords(item: { blocker: string | null; waitingFor?: { name: string } | null; waitingOn?: WaitingOn | null }): string {
  const reason = item.blocker?.trim() || null;
  const what = item.waitingFor?.name ?? (item.waitingOn ? waitingPhrase(item.waitingOn) : null);
  if (what) return `Waiting for ${what}${reason ? ` · ${reason}` : ''}`;
  if (!reason) return NO_BLOCK_REASON;
  // A reason that already says "waiting for …" is not said twice.
  if (/^waiting for\b/i.test(reason)) return `W${reason.slice(1)}`;
  return /^\p{Ll}/u.test(reason) ? `Waiting for ${reason}` : reason;
}

export interface WorkItem extends ProjectObject {
  lifecycle?: TaskLifecycle;
  creationUndo?: TaskCreationUndoEligibility;
  /** The task's number in its project, shown as "#12" (#276): given at creation, never reused or changed. */
  number: number;
  title: string;
  /** What finishing it should achieve; may be empty for small tasks. */
  outcome: string;
  /**
   * What is to be done, as items someone ticks (#1692, C-89), at most 20, in their order; empty for a task without one. It replaces
   * "Done when" (`criteria`), which Flux never checked off. Ticking every item does not finish the task.
   */
  checklist: ChecklistItem[];
  /** Urgent, High, Normal or Low (#1693); Normal for a task nobody gave one. A mark and a filter, never the order of a column. */
  priority: TaskPriority;
  /** The space's labels this task has (#1694), in the order they were added; at most 10. */
  labels: TaskLabel[];
  /** Direct prerequisites in this project, ascending; none for tasks that never named any. */
  dependencyIds: string[];
  /** The same prerequisites with their current state, so one task shows what it is waiting for. */
  prerequisites: TaskPrerequisite[];
  /** Task detail only (#841): the tasks that are part of this one, by number. An agent or a person splits a task into these. */
  subtasks?: TaskSubtask[];
  /** Task detail only (C-81): the task this one is part of; absent for a task of its own. One level: a subtask has no subtasks. */
  parent?: TaskParent;
  /** Null for tasks created without a plan intent, including every task from before this existed. */
  planIntent: TaskPlanIntent | null;
  status: WorkStatus;
  /** Only while blocked. */
  blocker: string | null;
  /** Only while blocked: the one person it waits for (#550), a member of the project; null for no one. */
  waitingFor: NamedPrincipal | null;
  /** Only while blocked: the one decision or task it waits for (#868); never together with `waitingFor`. */
  waitingOn: WaitingOn | null;
  /** Only while done: the task was dropped, not finished (#868: "Not pursued" is Done with a "dropped" note). */
  dropped: boolean;
  /** Only while done: the one optional line, "what came of it" (#868); it was also written in the task's discussion. */
  cameOfIt: string | null;
  /**
   * The calendar day it is due (#488): `YYYY-MM-DD`, with no time zone and no time, so it is the same day for everyone;
   * null for none. Years 1970-9999.
   */
  dueOn: string | null;
  /** How the task repeats (#1698, C-94); null for a task that does not. A repeating task has a due day. Done makes the next one. */
  repeat: TaskRepeat | null;
  /**
   * Everyone who is to do it (#1669, C-76): people of the space and their own agents, in the order they were added; empty for "No owner".
   * Every owner has the same rights and gets the same things: the task is in each one's My tasks, each gets its notices, and each can
   * change its status, set it Done, hand it off or leave it. Done is the task's one state.
   */
  owners: NamedPrincipal[];
  createdBy: NamedPrincipal;
  /** "Let linked PRs move this task" (#74 G-1a); null when nobody turned it on. */
  githubRule: GithubTaskRule | null;
  version: number;
  updatedAt: string;
}

/**
 * Where a decision opens, from everywhere (Search, the Inbox, a notification, its push and email, a Wiki reference, Discuss): in the one
 * panel over its space's Conversation, where its one card is (F-026 P4, #1424). Tasks lists no decisions (#342), so a decision never
 * opens over Tasks; an old `/projects/<id>/tasks?open=decision:<id>` address is sent here by the web (its Tasks loader).
 */
export const decisionAppPath = (projectId: string, decisionId: string) => `/projects/${projectId}?open=decision:${decisionId}`;

export interface Decision extends ProjectObject {
  title: string;
  rationale: string;
  status: DecisionStatus;
  proposedBy: NamedPrincipal;
  /** The person who accepted it. Agents can propose but never accept. */
  decidedBy: NamedPrincipal | null;
  decidedAt: string | null;
  /** The earlier decision this one replaces once accepted. History is never rewritten. */
  supersedes: string | null;
  supersededBy: string | null;
  supersededAt: string | null;
  version: number;
  updatedAt: string;
}

export interface CreateWorkCommand {
  /** Durable domain retry identity, reused by every entry point for this exact creation. */
  clientCommandId?: string;
  title: string;
  outcome?: string;
  /**
   * Who is to do it (#1669): at most {@link WORK_LIMITS}`.owners` distinct people of the space and the caller's own agents, in this order.
   * Omitted: nobody, except that a task a person makes from their own message is theirs (#1424 M); `[]` is nobody.
   */
  owners?: PrincipalRef[];
  status?: WorkStatus;
  blocker?: string;
  /** Who a blocked task waits for (#550): a person with access to the project. Applies to blocked work only. */
  waitingFor?: PrincipalRef | null;
  /** A decision or a task of this space a blocked task waits for (#868); not together with `waitingFor`. */
  waitingOn?: { kind: 'decision' | 'task'; id: string } | null;
  /** The calendar day it is due (#488), `YYYY-MM-DD`; omitted or null for none. */
  dueOn?: string | null;
  /** How it repeats (#1698); omitted or null: never. A repeat without a due day makes today (the maker's) the due day. */
  repeat?: TaskRepeat | null;
  /** Messages or material versions the work comes from. They are linked, never moved or copied. */
  sources?: LinkableRef[];
  /** Other objects of the project to connect (decisions, messages). */
  related?: LinkableRef[];
  /** The words of up to 20 unticked checklist items of 1-1,000 characters each (#1692); later items are added, ticked and changed one at a time. */
  checklist?: string[];
  /** Urgent, High, Normal or Low (#1693); omitted: Normal. */
  priority?: TaskPriority;
  /** The space's labels, up to 10 (#1694); omitted: none. A label of the list keeps its place, the others go after the ones the task had. A label of another space is not found. */
  labelIds?: string[];
  /** At most 50 distinct tasks of the same project that must be done first. */
  dependencyIds?: string[];
  /** #841: the task of this project this one is a subtask of. It is part of it; the parent does not wait for it. */
  parentId?: string;
  /**
   * Correlates this creation with one revision of a plan material. The revision must be the material's
   * current version. The same canonical creation returns the same task; another payload for the same
   * intent is 409 TASK_INTENT_CONFLICT and an edited task 409 TASK_INTENT_STALE.
   */
  planIntent?: TaskPlanIntent | null;
}

/** Creation activity is separate from any canonical discussion message/root. */
export interface TaskCreationNotice {
  id: string;
  workspaceId: string;
  projectId: string;
  workId: string;
  kind: 'task.created' | 'task.creation_reverted' | 'task.blocked' | 'task.unblocked' | 'task.resumed';
  /** For a blocked line (#550): who the task waits for and the reason, as the line said them. */
  waitingFor?: NamedPrincipal | null;
  /**
   * For a blocked line, the reason; for a resumed line (#868), what was resolved: "the decision was accepted"; for an unblocked line, how it
   * ended when it went straight to Done: `done` or `dropped` ("#6 done", never "#6 unblocked"), and null otherwise.
   */
  reason?: string | null;
  /** Current lifecycle; original notice identity and actor remain unchanged. */
  lifecycle?: TaskLifecycle;
  /** Current task label; the exact historical identity/creator/sources below are retained. */
  workTitle: string;
  /** The task's number in its project, "#12" (#276), so the announcement names it from the start. */
  workNumber: number;
  createdBy: NamedPrincipal;
  sources: ObjectRef[];
  createdAt: string;
}

/**
 * What the conversation says about a decision (#694, F-026 P5): its one card, with one line of who proposed it and where it came
 * from, that opens in Details. Like a task notice it is information, never a message. A decision has one notice, when it was
 * proposed: accepting it changes that card in place (`status`, `decided`), with no second line (founder decision D, #1424,
 * 2026-11-15). `title` and the state are the object's current ones; `by` and `createdAt` are who proposed it and when. A proposal
 * its proposer withdrew with Undo has no notice (it is gone). The audience is the project's: only people who can read the project
 * read these.
 */
interface ObjectNoticeBase {
  /** Stable per object, `<id>:proposed`. */
  id: string;
  workspaceId: string;
  projectId: string;
  title: string;
  by: NamedPrincipal;
  /** What it was made from, in the order it was linked: messages, material versions, docs (and a former map's thoughts, C-75). */
  sources: ObjectRef[];
  /** The conversation (root or thread) of the first message source, so a thread shows what came of it; null for none. */
  conversationId: string | null;
  createdAt: string;
}
export type ObjectNotice = ObjectNoticeBase & { kind: 'decision.proposed'; decisionId: string; status: DecisionStatus;
  /** Who accepted it and when, shown on the card itself; null while it is proposed. */
  decided: { by: NamedPrincipal; at: string } | null;
  /** Its one discussion (#1424): the thread on the card, how many messages it has and when the newest came; null before anyone wrote. */
  discussion: { conversationId: string; replyCount: number; lastReplyAt: string } | null };

export interface UpdateWorkCommand extends VersionPrecondition {
  /**
   * Durable domain retry identity of this exact change (#154). A retry with the same UUID returns the original
   * outcome and never contributes the saved blocker twice; a changed payload conflicts. Without it the
   * version precondition alone fences a stale identical retry.
   */
  clientCommandId?: string;
  /**
   * Optional second precondition for a change of status, blocker or parking on a task with a GitHub rule: the rule
   * `revision` the person saw (0: no rule). A mismatch is a 409 with the current task and rule, so a person overrides
   * the state they saw, not a newer automatic change. Without it the change is an explicit manual override.
   */
  expectedGithubRuleRevision?: number;
  title?: string;
  outcome?: string;
  /**
   * Replaces the whole list of owners (#1669), in this order; `[]` is nobody. Owners kept from the current list keep their place. Only the
   * people and agents added are checked: a person of the space, or one of the caller's own agents. Leaving is this list without yourself.
   */
  owners?: PrincipalRef[];
  status?: WorkStatus;
  blocker?: string | null;
  /** Who a blocked task waits for (#550); `null` clears it. It also clears when the task leaves Blocked. */
  waitingFor?: PrincipalRef | null;
  /**
   * A decision still proposed, or a task not yet done, of this space that a blocked task waits for (#868); `null` clears it. A task waits
   * for one thing: naming one clears the other. It also clears when the task leaves Blocked.
   */
  waitingOn?: { kind: 'decision' | 'task'; id: string } | null;
  /** `true` with Done: the task was dropped, not finished (#868). It clears when the task leaves Done. */
  dropped?: boolean;
  /** One optional line at Done, "what came of it" (#868); a nonempty line is also written in the task's discussion. `null` clears it. */
  cameOfIt?: string | null;
  /** The calendar day it is due (#488), `YYYY-MM-DD`; `null` clears it. Changing only the due date is an ordinary versioned change. */
  dueOn?: string | null;
  /**
   * How the task repeats (#1698, C-94); `null` makes it never repeat. A repeat on a task without a due day gives it today's (the one who changes it, in their
   * time zone); clearing the due day clears the repeat. An ordinary versioned change, in the history as `repeat`.
   */
  repeat?: TaskRepeat | null;
  /**
   * The task of this space this one is part of (C-81); `null` makes it a task of its own. A task is never part of itself, of its own
   * subtask, of another space's task or of a task that is itself a subtask (one level), and a task with subtasks cannot become a subtask.
   */
  parentId?: string | null;
  /**
   * An Undo: this change puts back what an earlier one replaced. It contributes no blocker message, so Undo never
   * posts the same blocker twice (#550).
   */
  restore?: boolean;
  /** Urgent, High, Normal or Low (#1693). An ordinary versioned change, in the history as `priority`. */
  priority?: TaskPriority;
  /**
   * Replaces the whole set of the task's labels (#1694); `[]` takes them all off. Labels the task has keep their place and new ones go after them. The history says which were added and taken off.
   * A label of another space is not found.
   */
  labelIds?: string[];
  /**
   * Replaces the whole set. A task that is in progress or done keeps every prerequisite done;
   * cycles, itself and tasks of other projects are rejected. A plan intent can never be changed here.
   */
  dependencyIds?: string[];
}

/**
 * What a task's activity keeps (#488): one entry per changed field; a change of owners is one `owner` entry naming each person added and
 * removed (#1669). Creation is not an entry; readers derive it from `createdBy`/`createdAt`.
 */
export type TaskActivityKind = 'status' | 'owner' | 'due' | 'title' | 'description' | 'priority' | 'repeat' | 'labels' | 'checklist' | 'parent' | 'subtask';

/** A task a history line names (C-89 (6)): its id, with the number and title it has now. */
export interface TaskActivityTask { id: string; number: number; title: string }

export interface TaskActivityEntry {
  id: string;
  kind: TaskActivityKind;
  /** When the change was committed. */
  at: string;
  /** Who made it: the person or agent that acted, named as the task names its owner and creator. */
  actor: NamedPrincipal;
  /**
   * Set when the change was made by a task rule of a linked pull request on its author's behalf (`actor` is that author),
   * so a reader never mistakes it for the author's own action. `agent_deleted`: the owner deleted the agent that held the task
   * and it came back to them (#1003). `agent_unable`: the agent could not take or work on it (it needs a connection, it is paused, or it gave
   * up) and it came back to its owner (#1424); `agent_rule` is the agent's own hand-back when it finished; `agent_stopped`: a person stopped the
   * agent, so it came back to its owner ("Ada stopped Planner; the task is back with Kai", v0.2.1 release gate).
   */
  automation?: 'github_rule' | 'agent_rule' | 'agent_unable' | 'agent_stopped' | 'agent_deleted' | 'wait_resolved';
  /**
   * `kind: 'status'`. `blocker`, `waitingFor` and `waitingOn` (a decision's or task's name, as the line said it) are what a move into Blocked said;
   * null for any other `to`. `dropped` is for a move into Done.
   */
  status?: { from: WorkStatus; to: WorkStatus; blocker: string | null; waitingFor: NamedPrincipal | null; waitingOn?: string | null; dropped?: boolean };
  /** `kind: 'owner'` (#1669): who one change added as owners and who it removed, each in the task's order; either may be empty. */
  owner?: { added: NamedPrincipal[]; removed: NamedPrincipal[] };
  /** `kind: 'due'`. Calendar dates, `YYYY-MM-DD`, or null for none. */
  due?: { from: string | null; to: string | null };
  /** `kind: 'title'`. */
  title?: { from: string; to: string };
  /** `kind: 'description'` carries no text: it says that the description changed and by whom (C-81). */
  /** `kind: 'priority'` (#1693). */
  priority?: { from: TaskPriority; to: TaskPriority };
  /** `kind: 'repeat'` (#1698): the rule before and after; null for never. */
  repeat?: { from: TaskRepeat | null; to: TaskRepeat | null };
  /** `kind: 'labels'` (#1694): which labels one change added and which it took off, as they were named then. */
  labels?: { added: TaskLabel[]; removed: TaskLabel[] };
  /**
   * `kind: 'checklist'` (#1692): one item added, ticked, unticked, changed (`from` is its earlier words), or deleted. Ticking is in the
   * history, never in the discussion.
   */
  checklist?: { change: 'added' | 'ticked' | 'unticked' | 'changed' | 'removed'; itemId: string; text: string; from?: string };
  /**
   * `kind: 'parent'` (C-81, C-89 (6)), on the subtask: the task it was part of and the one it is part of now; null for none. Absent when
   * the task has been removed since.
   */
  parent?: { from: TaskActivityTask | null; to: TaskActivityTask | null };
  /** `kind: 'subtask'`, on the parent: the subtask that was added or removed. */
  subtask?: { change: 'added' | 'removed'; task: TaskActivityTask };
}

/** One newest-first page of a task's activity. Pass `nextBefore` as `before` for the next older page; null at the end. */
export interface TaskActivityPage {
  workId: string;
  items: TaskActivityEntry[];
  nextBefore: string | null;
}

/** Query of `GET /api/v1/work/:workId/activity`. `before` is the opaque cursor of an earlier page. */
export interface TaskActivityQuery {
  limit?: number;
  before?: string;
}

export interface ProposeDecisionCommand {
  title: string;
  rationale?: string;
  /** An accepted decision of the same project that this one replaces when accepted. */
  supersedes?: string;
  /** The messages and material versions the decision is based on. */
  sources?: LinkableRef[];
  /** Work items the decision affects. */
  affects?: string[];
}

/**
 * Accepting a decision that replaces another marks the earlier one superseded. Nothing else changes:
 * Flux does not move or park tasks when a decision changes (#871).
 */
export type AcceptDecisionCommand = VersionPrecondition;

export interface CreateObjectLinkCommand {
  from: { type: WorkObjectType; id: string };
  to: LinkableRef;
}
