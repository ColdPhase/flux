import { createHash, randomUUID } from 'node:crypto';
import {
  CHECKLIST_LIMITS,
  REMINDER_LIMITS,
  LABEL_LIMITS,
  labelKey,
  removedName,
  WORK_LIMITS,
  waitingPhrase,
  type AddChecklistItemCommand,
  type PlaceTaskCommand,
  type TaskListFilters,
  type ChangeChecklistItemCommand,
  type CreateLabelCommand,
  type SetTaskReminderCommand,
  type SpaceLabel,
  type TaskReminderResponse,
  type SpaceLabels,
  type TaskLabel,
  type UpdateLabelCommand,
  type CreateObjectLinkCommand,
  type CreateWorkCommand,
  type Decision,
  type NamedPrincipal,
  type ObjectLink,
  type ObjectRef,
  type Page,
  type PageQuery,
  type ProposeDecisionCommand,
  type UpdateWorkCommand,
  type WaitingOn,
  type WorkItem,
  type WorkObjectType,
  type TaskActivityPage,
  type TaskActivityQuery,
  type AgentProjectOwner,
  type ObjectNotice,
  type TaskCreationNotice,
  type TaskCreationUndoEligibility,
  type UndoTaskCreationCommand,
  type UndoTaskCreationResult,
} from '@flux/contracts';
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError, RuleViolationError, VersionConflictError, SpaceAiOffError } from '../access/errors.js';
import type { Principal } from '../principal.js';
import type { ActorRef, ChecklistRecord, DecisionRecord, LabelRecord, NativeCommandReceipt, NoticeReach, ObjectLinkRecord, NewObjectLink, TaskChangeVia, TaskPlanRecord, WorkChanges, WorkPorts, WorkRecord, WorkRepository, WorkUnitOfWork } from './ports.js';
import { assertNoDependencyCycle, assertPrerequisitesMet, creationFingerprint, decidePlanIntent, directPrerequisiteIds, ELIGIBLE_STATUSES, ownersFingerprint,
  lockProjectGraphs, sortedIds } from './task-graph.js';
import * as valid from './validation.js';
import { creationUndoEligibility, mayUndoTaskCreation, type TaskCreationUndoFacts } from './creation-undo.js';
import { presentGithubRule, type GithubRuleReading } from '../github/rules.js';
import { readTaskActivity } from './task-activity.js';

// Work and decision use cases (issue #101). Each runs in one unit of work: it asks the
// access port first (reads: project read; changes: project write with the access rows locked),
// then checks versions and references, changes rows and records exactly one project event, so
// the decision, the change and the stream event commit together.
//
// Rules: agents act through their #29 project grants and may create work and
// propose decisions; only a person accepts a decision. Accepting a decision that replaces an
// earlier one only marks the earlier one superseded (kept, with its reason). Flux never moves or
// parks work because a decision changed: people decide about the tasks themselves (#871).
//
// Task plans (#152): a task carries a checklist (C-89; first its "Done when" criteria), direct same-project prerequisites and an optional
// immutable plan intent. Writers that touch the graph or an intent take their locks in one order:
// project access rows -> the plan material row -> the command identity -> the project task-graph lock
// -> the complete task rows in ascending id -> everything else. Starting or finishing a task needs every
// prerequisite done. Nothing infers that ticked items finish a task, nor that finishing a task ticks its items.
//
// Explicit effects on a task's canonical thread (#154): an explicitly saved nonempty blocker and the
// "what came of it" line contribute through the mandatory `ports.contributions` hook, inside the same unit
// of work, in that same order: the command's durable identity is the native receipt and then every
// derived message identity (sorted), before the graph lock; the complete sorted task set (the linked
// tasks together with the prerequisites a finishing task reads, in ONE ascending pass) precedes the
// domain writes, the canonical appends, the receipt, and the events last (one final batch owned by the
// caller's unit of work).

const LABEL: Record<WorkObjectType, string> = { work: 'Work item', decision: 'Decision' };
const CODE: Record<WorkObjectType, string> = { work: 'WORK_NOT_FOUND', decision: 'DECISION_NOT_FOUND' };
const FINISHED = new Set(['done']);

const iso = (date: Date) => date.toISOString();
const key = (actor: ActorRef) => `${actor.kind}:${actor.id}`;

function actor(principal: Principal): ActorRef {
  if (principal.kind === 'fixture' || !principal.id) throw new InvalidInputError('A signed-in person or agent is required');
  return { kind: principal.kind, id: principal.id };
}

/** A reminder is a person's own: only a signed-in person has one (an agent sets its owner's through the owner's rights). */
function reminderPerson(principal: Principal): string {
  if (principal.kind !== 'human' || !principal.id) throw new ForbiddenError('A reminder is a person\'s own', 'REMINDER_NOT_YOURS');
  return principal.id;
}

const REMINDER_MOMENT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
/** The moment a reminder is set for: ISO 8601 with its offset (never the server's own clock), a minute to a year ahead. */
function reminderMoment(value: unknown, now: Date): Date {
  const at = typeof value === 'string' && REMINDER_MOMENT.test(value.trim()) ? new Date(value.trim()) : null;
  if (!at || Number.isNaN(at.getTime())) throw new InvalidInputError('at must be a moment with its offset, such as 2026-12-11T09:00:00+01:00', 'INVALID_REMINDER');
  const ahead = at.getTime() - now.getTime();
  if (ahead < REMINDER_LIMITS.minAheadMs) throw new InvalidInputError('Choose a moment at least a minute ahead', 'REMINDER_IN_THE_PAST');
  if (ahead > REMINDER_LIMITS.maxDays * 86_400_000) throw new InvalidInputError(`Choose a moment within ${REMINDER_LIMITS.maxDays} days`, 'REMINDER_TOO_FAR');
  return at;
}

function notFound(type: WorkObjectType) {
  return new NotFoundError(LABEL[type], CODE[type]);
}

/**
 * The links from or to `ids`, with the current titles of both ends, as a lookup per id. Titles
 * come only from each link's own project, so a link never shows something outside it.
 */
export async function linkReader(repo: Pick<WorkRepository, 'links' | 'titles'>, ids: string[]): Promise<(id: string) => ObjectLink[]> {
  const links = ids.length ? await repo.links(ids) : [];
  const target = (link: ObjectLinkRecord): ObjectRef =>
    (link.toType === 'material' ? { type: 'material', id: link.toId, version: link.toVersion! } : { type: link.toType, id: link.toId }) as ObjectRef;
  const byProject = new Map<string, ObjectRef[]>();
  for (const link of links) {
    const refs = byProject.get(link.projectId) ?? [];
    refs.push({ type: link.fromType, id: link.fromId } as ObjectRef, target(link));
    byProject.set(link.projectId, refs);
  }
  const titles = new Map<string, { title: string; conversationId?: string }>();
  for (const [projectId, refs] of byProject) for (const [ref, title] of await repo.titles(projectId, refs)) titles.set(ref, title);
  return (id: string): ObjectLink[] => links.filter((link) => link.fromId === id || link.toId === id).map((link) => {
    const to = target(link);
    const toTitle = titles.get(valid.refKey(to));
    return {
      id: link.id, projectId: link.projectId, role: link.role, from: { type: link.fromType, id: link.fromId }, to,
      fromTitle: titles.get(`${link.fromType}:${link.fromId}`)?.title ?? '', toTitle: toTitle?.title ?? '',
      conversationId: toTitle?.conversationId ?? null, createdAt: iso(link.createdAt),
    };
  });
}

const NO_PLAN: TaskPlanRecord = { prerequisites: [], planIntent: null };

/** Links and names needed to present a set of records to one reader. `plans` adds the task graph of work. */
async function presenter(ports: WorkPorts, ids: string[], actors: (ActorRef | null)[], plans = false, waits: readonly { kind: 'decision' | 'task'; id: string }[] = [],
  records: readonly { workspaceId: string }[] = []) {
  const rules = plans && ids.length ? await ports.work.githubRules(ids) : new Map<string, GithubRuleReading>();
  const ruleAuthors = [...rules.values()].flatMap((rule): ActorRef[] => rule.authorUserId ? [{ kind: 'human', id: rule.authorUserId }] : []);
  // Everyone a task or a decision names (its owner, the person it waits for, who made, proposed or accepted it) who is no longer in the company
  // says so where their name is shown: "Tomek Nowak (removed)" (personas-33; founder decision, Hubert, 2026-11-17, #1424).
  const humans = [...actors, ...ruleAuthors].filter((ref): ref is ActorRef => ref?.kind === 'human');
  const [linksOf, names, planOf, waitingOn, gone, labelsOf] = await Promise.all([
    linkReader(ports.work, ids),
    ports.work.names([...actors.filter((item): item is ActorRef => item !== null), ...ruleAuthors]),
    plans && ids.length ? ports.work.taskPlans(ids) : Promise.resolve(new Map<string, TaskPlanRecord>()),
    waits.length ? ports.work.waitingTargets(waits) : Promise.resolve(new Map<string, WaitingOn>()),
    humans.length && records.length && ports.work.formerMembers ? ports.work.formerMembers(records.map((record) => record.workspaceId), humans.map((ref) => ref.id)) : Promise.resolve(new Set<string>()),
    plans && ids.length ? ports.work.labelsOf(ids) : Promise.resolve(new Map<string, TaskLabel[]>()),
  ]);
  /** A person who left the company of `workspaceId` or was removed from it is "Tomek Nowak (removed)" (`removedName`), so nothing is left with nobody. */
  const named = (ref: ActorRef, workspaceId?: string): NamedPrincipal => {
    const name = names.get(key(ref));
    if (name === undefined) return { ...ref, name: ref.kind === 'agent' ? 'Agent' : 'Former member' };
    return { ...ref, name: ref.kind === 'human' && workspaceId && gone.has(`${workspaceId}:${ref.id}`) ? removedName(name) : name };
  };
  const assignee = named;
  const base = (record: { id: string; projectId: string; workspaceId: string; createdAt: Date }) => ({
    id: record.id, projectId: record.projectId, workspaceId: record.workspaceId,
    audience: { kind: 'project' as const, projectId: record.projectId }, links: linksOf(record.id), createdAt: iso(record.createdAt),
  });
  const githubRule = (record: WorkRecord): WorkItem['githubRule'] => {
    const rule = rules.get(record.id);
    return rule ? { ...presentGithubRule(rule, record),
      setUpBy: rule.authorUserId ? named({ kind: 'human', id: rule.authorUserId }, record.workspaceId) : null } : null;
  };
  return {
    work: (record: WorkRecord): WorkItem => {
      const plan = planOf.get(record.id) ?? NO_PLAN;
      return {
        ...base(record), number: record.number, title: record.title, outcome: record.outcome, status: record.status, blocker: record.blocker,
        checklist: record.checklist.map((item) => ({ id: item.id, text: item.text, done: item.done, doneBy: item.doneBy ? assignee(item.doneBy, record.workspaceId) : null, doneAt: item.doneAt })),
        priority: record.priority, labels: labelsOf.get(record.id) ?? [],
        waitingFor: record.waitingFor ? assignee(record.waitingFor, record.workspaceId) : null,
        waitingOn: record.waitingOn ? waitingOn.get(`${record.waitingOn.kind}:${record.waitingOn.id}`) ?? null : null,
        dropped: record.dropped, cameOfIt: record.cameOfIt,
        dueOn: record.dueOn, repeat: record.repeat,
        dependencyIds: plan.prerequisites.map((item) => item.id),
        prerequisites: plan.prerequisites.map((item) => ({ ...item, met: item.status === 'done' })),
        planIntent: plan.planIntent,
        owners: record.owners.map((owner) => assignee(owner, record.workspaceId)),
        lifecycle: record.creationRevertedAt && record.creationRevertedBy && record.creationReversionNoticeId
          ? { state: 'creation_reverted', noticeId: record.creationReversionNoticeId, revertedAt: iso(record.creationRevertedAt), revertedBy: named(record.creationRevertedBy, record.workspaceId) } : { state: 'active' },
        createdBy: named(record.createdBy, record.workspaceId), githubRule: githubRule(record), version: record.version, updatedAt: iso(record.updatedAt),
      };
    },
    decision: (record: DecisionRecord): Decision => ({
      ...base(record), title: record.title, rationale: record.rationale, status: record.status,
      proposedBy: named(record.proposedBy, record.workspaceId), decidedBy: record.decidedBy ? named({ kind: 'human', id: record.decidedBy }, record.workspaceId) : null,
      decidedAt: record.decidedAt ? iso(record.decidedAt) : null, supersedes: record.supersedesId, supersededBy: record.supersededById,
      supersededAt: record.supersededAt ? iso(record.supersededAt) : null, version: record.version, updatedAt: iso(record.updatedAt),
    }),
  };
}

const waitsOf = (records: WorkRecord[]) => records.flatMap((record) => record.waitingOn ? [record.waitingOn] : []);
const workActors = (records: WorkRecord[]) => records.flatMap((record) => [...record.owners, record.waitingFor, record.createdBy, record.creationRevertedBy ?? null, ...record.checklist.map((item) => item.doneBy)]);
const decisionActors = (records: DecisionRecord[]) => records.flatMap((record) => [record.proposedBy, record.decidedBy ? { kind: 'human' as const, id: record.decidedBy } : null]);

async function presentWork(ports: WorkPorts, record: WorkRecord) {
  return (await presenter(ports, [record.id], workActors([record]), true, waitsOf([record]), [record])).work(record);
}
async function presentDecision(ports: WorkPorts, record: DecisionRecord) {
  return (await presenter(ports, [record.id], decisionActors([record]), false, [], [record])).decision(record);
}

/**
 * Finds the project of an object and asks the policy. An object in a project the caller cannot
 * see is reported exactly like a missing one, so its existence never leaks.
 */
async function authorized(ports: WorkPorts, principal: Principal, type: WorkObjectType, objectId: unknown, action: 'read' | 'write') {
  if (!valid.isId(objectId)) throw notFound(type);
  const located = await ports.work.locate(type, objectId.toLowerCase());
  if (!located) throw notFound(type);
  try {
    const { workspaceId } = await ports.access.requireProject(principal, action, located.projectId, { lock: action === 'write' });
    return { id: objectId.toLowerCase(), projectId: located.projectId, workspaceId };
  } catch (error) {
    if (error instanceof NotFoundError) throw notFound(type);
    throw error;
  }
}

/**
 * Whether the cited objects exist in this project. Every write that cites one calls it again right after taking the project graph
 * lock: the assistant's Undo of a decision or message it made holds that lock while it looks for use and removes the
 * object, so a citation is either committed before that look or finds the object gone (#68). No row is locked for this, so it cannot
 * cross a writer that locks the object's own row first.
 */
async function requireTargets(ports: WorkPorts, projectId: string, targets: ObjectRef[]) {
  for (const target of targets) {
    if (!(await ports.work.targetExists(projectId, target)))
      throw new RuleViolationError(`The linked ${target.type} is not part of this space`, 'LINK_TARGET_NOT_FOUND');
  }
}

/**
 * C-81: what a subtask may be part of. One level, so the parent is a live task of this space that is not itself a subtask, and a task with
 * subtasks of its own cannot become one; never itself or its own subtask. Called under the project graph lock.
 */
async function requireParent(ports: WorkPorts, projectId: string, taskId: string | null, parentId: string) {
  if (taskId === parentId) throw new RuleViolationError('A task cannot be part of itself', 'TASK_PART_OF_ITSELF');
  const parent = await ports.work.findWork(parentId);
  if (!parent || parent.projectId !== projectId || parent.creationRevertedAt) throw new RuleViolationError('The linked work is not part of this space', 'LINK_TARGET_NOT_FOUND');
  const above = await ports.work.parentOf(parentId);
  if (above) {
    if (above === taskId) throw new RuleViolationError('A task cannot be part of its own subtask', 'TASK_PART_OF_CYCLE');
    throw new RuleViolationError('A subtask cannot have subtasks of its own', 'TASK_SUBTASK_DEPTH');
  }
  if (taskId && await ports.work.hasSubtasks(taskId)) throw new RuleViolationError('A task with subtasks cannot become a subtask', 'TASK_SUBTASK_DEPTH');
}

/**
 * The labels a task is to have (#1694): every one is a label of this space, held with a share lock so that its deletion waits for the task's
 * change (or the change finds it gone). A label of another space is exactly as missing as one that never was.
 */
async function requireLabels(ports: WorkPorts, projectId: string, ids: readonly string[]) {
  if (!ids.length) return;
  const found = await ports.work.labelsIn(projectId, ids, { lock: true });
  if (found.length !== ids.length) throw new RuleViolationError('A label of this task is not part of this space', 'LABEL_NOT_FOUND');
}

/** Under the retained project graph: do not lock a guessed or foreign prerequisite. */
async function requireDependencyTargets(ports: WorkPorts, projectId: string, ids: readonly string[]) {
  for (const id of ids) {
    if ((await ports.work.locate('work', id))?.projectId !== projectId)
      throw new RuleViolationError('Every prerequisite must be a task of this space', 'TASK_DEPENDENCY_NOT_FOUND');
  }
}

/** Revalidate the current scope returned by the ONE complete sorted task pass. */
function requireDependencyScope(projectIds: readonly string[], projectId: string) {
  if (projectIds.some((id) => id !== projectId))
    throw new RuleViolationError('Every prerequisite must be a task of this space', 'TASK_DEPENDENCY_NOT_FOUND');
}

/** The owners a change adds (#1669): each is checked as one owner was; those the task keeps were checked when they were added. */
async function requireOwners(ports: WorkPorts, projectId: string, added: readonly ActorRef[], by: Principal) {
  for (const owner of added) {
    // F-029: no task is handed to an agent while AI is off in the workspace (people stay assignable).
    if (owner.kind === 'agent' && !(await ports.access.aiAllowed(projectId))) throw new SpaceAiOffError();
    // #904 (AG-5): a task is given to your own agent, never to someone else's. Another person's agent takes it only through that person.
    if (owner.kind === 'agent' && !(await ports.access.ownsAgent?.(by, owner.id)))
      throw new RuleViolationError('Give a task to one of your own agents. To reach another person\'s agent, give the task to that person.', 'OWNER_NOT_YOUR_AGENT');
    if (!(await ports.access.canRead(owner, projectId)))
      throw new RuleViolationError('The owner needs current access to this space', 'OWNER_WITHOUT_ACCESS');
  }
}

const sameActor = (a: ActorRef, b: ActorRef) => a.kind === b.kind && a.id === b.id;
/** The owners in `next` that `current` does not have (#1669). */
const addedOwners = (current: readonly ActorRef[], next: readonly ActorRef[]) => next.filter((owner) => !current.some((had) => sameActor(had, owner)));
/** The people among `owners`, by id. */
const people = (owners: readonly ActorRef[]) => owners.filter((owner) => owner.kind === 'human').map((owner) => owner.id);

/** The one person a blocked task waits for: a person who can read the project (#550). */
async function requireWaitingFor(ports: WorkPorts, projectId: string, waitingFor: ActorRef | null) {
  if (waitingFor && !(await ports.access.canRead(waitingFor, projectId)))
    throw new RuleViolationError('The person waited on needs current access to this space', 'WAITING_FOR_WITHOUT_ACCESS');
}

/**
 * What a blocked task waits for besides a person (#868): a decision still proposed, or a task not yet done, of the same space; never the
 * task itself and never a task that already waits for it, however far round. Read under the project's graph lock, so a decision that is
 * accepted or a task that is done meanwhile is either seen here or resumes this task after it.
 */
async function requireWaitingOn(ports: WorkPorts, projectId: string, taskId: string | null, on: { kind: 'decision' | 'task'; id: string }) {
  if (on.kind === 'decision') {
    const decision = await ports.work.findDecision(on.id);
    if (!decision || decision.projectId !== projectId) throw new RuleViolationError('The decision is not part of this space', 'WAITING_ON_NOT_FOUND');
    if (decision.status !== 'proposed') throw new RuleViolationError('That decision is already decided; there is nothing to wait for', 'WAITING_ON_RESOLVED');
    return;
  }
  if (taskId && on.id === taskId) throw new RuleViolationError('A task cannot wait for itself', 'WAITING_ON_ITSELF');
  const task = await ports.work.findWork(on.id);
  if (!task || task.projectId !== projectId || task.creationRevertedAt) throw new RuleViolationError('The task is not part of this space', 'WAITING_ON_NOT_FOUND');
  if (task.status === 'done') throw new RuleViolationError('That task is already done; there is nothing to wait for', 'WAITING_ON_RESOLVED');
  // What that task waits for in turn, as far as the chain goes: back at this one would leave both blocked for good.
  if (taskId && await ports.work.waitsFor(task.id, taskId)) throw new RuleViolationError('That task is waiting for this one', 'WAITING_ON_CYCLE');
}

const waitingForOf = (value: unknown): ActorRef | null => {
  const person = valid.principal(value ?? null, 'waitingFor');
  if (person && person.kind !== 'human') throw new InvalidInputError('Only a person can be waited for');
  return person;
};

/**
 * What was waited for is resolved (#868): each blocked task that still waits for it goes back to Doing by itself (To do when a prerequisite is
 * still open, since Doing needs every prerequisite done), the stream says "#4 can continue: the decision was accepted", and each of its owners
 * is told once: a person in their Inbox, an agent by taking the task up again. `ids` are the tasks found under the graph lock, locked by the
 * caller; each is read again, locked, and left alone if it no longer waits. Every path that finishes a task goes through here: a person's change,
 * a decision's acceptance and a pull request's rule (#1055).
 */
export async function resumeWaiting(ports: Pick<WorkPorts, 'work' | 'events'>, principal: Principal, by: ActorRef, ids: readonly string[], stillWaits: (task: WorkRecord) => boolean,
  because: { said: string; token: 'decision' | 'work' | 'person'; taskId?: string }): Promise<{ task: WorkRecord; blocker: string | null }[]> {
  // Each task resumed, as it is now, with the reason it waited with (an acceptance's Undo puts that back, #1424 round 8).
  const resumed: { task: WorkRecord; blocker: string | null }[] = [];
  for (const id of ids) {
    const task = await ports.work.findWork(id, { lock: true });
    if (!task || task.creationRevertedAt || task.status !== 'blocked' || !stillWaits(task)) continue;
    let status: 'in_progress' | 'open' = 'in_progress';
    try { await assertPrerequisitesMet(ports.work, task.workspaceId, id); } catch (error) { if (!(error instanceof ConflictError)) throw error; status = 'open'; }
    // Leaving Blocked also clears why it was blocked (a blocker is for blocked work only).
    const record = await ports.work.updateWork(id, { status, blocker: null }, by, 'wait_resolved');
    await ports.work.insertTaskUpdate(record, { kind: 'task.resumed', by, waitingFor: null, reason: because.said });
    await ports.events.record(principal, task.workspaceId, 'project.work_updated.v1', task.projectId, { workId: id,
      ...(people(task.owners).length ? { resumedFor: people(task.owners), reason: because.token, ...(because.taskId ? { taskId: because.taskId } : {}) } : {}) });
    resumed.push({ task: record, blocker: task.blocker });
  }
  return resumed;
}

/**
 * What a change of status does to a repeating task (#1698, C-94), in the same transaction: finished (not dropped), it makes its next task, one for each
 * task however many times Done is sent (the finished task is held, and the next one is keyed to it); opened again, it takes back the next one it made
 * while nobody has touched it. The one rule is {@link nextRepeatDay}'s in the contracts.
 */
export async function repeatAfter(ports: Pick<WorkPorts, 'work' | 'events'>, principal: Principal, by: ActorRef, before: WorkRecord, after: WorkRecord, now: Date = new Date()): Promise<void> {
  if (before.status !== 'done' && after.status === 'done' && !after.dropped && after.repeat) {
    const next = await ports.work.repeatNext(after, await ports.work.actorDay(by, now));
    if (next) await ports.events.record(principal, after.workspaceId, 'project.work_created.v1', after.projectId, { workId: next });
  } else if (before.status === 'done' && after.status !== 'done' && before.repeat) {
    await ports.work.repeatRetire(after.id);
  }
}

/**
 * How long after an acceptance, or a proposal, its Undo can take it back (#1424 round 8 and L): the toast's 10 s, paused while pointed at
 * or focused. An Undo is not a way to change direction later.
 */
export const DECISION_UNDO_MS = 10 * 60 * 1000;

function linkRows(scope: { workspaceId: string; projectId: string }, from: NewObjectLink['from'], role: NewObjectLink['role'], targets: ObjectRef[], by: ActorRef): NewObjectLink[] {
  return targets.map((to) => ({ id: randomUUID(), ...scope, role, from, to, createdBy: by }));
}

const workRefs = (ids: string[]): ObjectRef[] => ids.map((id) => ({ type: 'work', id }));

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** A retry of the same client command: the same intent returns its stored outcome, another intent conflicts. */
function sameCommand(earlier: NativeCommandReceipt, fingerprint: string) {
  if (earlier.fingerprint !== fingerprint) throw new ConflictError('This clientCommandId was used for another command', 'IDEMPOTENCY_CONFLICT');
}
const stale = () => new ConflictError('The result of this command changed afterwards; review the current state', 'COMMAND_POSTSTATE_STALE');
const invalidPostState = () => new ConflictError('The stored outcome of this command is no longer intact', 'COMMAND_POSTSTATE_INVALID');

/** The facts of {@link creationUndoEligibility} for one task record; `lock` retains the creator agent's owner row. */
async function undoFacts(ports: WorkPorts, record: WorkRecord, lock = false): Promise<TaskCreationUndoFacts> {
  const nativeAgent = record.creationOrigin === 'native_agent' && record.createdBy.kind === 'agent';
  const prerequisites = (await ports.work.taskPlans([record.id])).get(record.id)?.prerequisites.length ?? 0;
  return { reverted: !!record.creationRevertedAt, origin: record.creationOrigin ?? null, baselineVersion: record.creationBaselineVersion ?? null,
    version: record.version, used: !!record.firstPersistedUseAt, baselineMatches: await ports.work.creationBaselineMatches(record.id), prerequisites,
    createdBy: record.createdBy, owners: record.owners, creatorAgentOwnerUserId: nativeAgent ? await ports.work.creatorAgentOwner(record.createdBy.id, { lock }) : null };
}
async function undoEligibility(ports: WorkPorts, principal: Principal, record: WorkRecord): Promise<TaskCreationUndoEligibility> {
  let canWrite = true;
  try { await ports.access.requireProject(principal, 'write', record.projectId); }
  catch (error) { if (error instanceof ForbiddenError || error instanceof NotFoundError) canWrite = false; else throw error; }
  return creationUndoEligibility(await undoFacts(ports, record), principal, canWrite);
}

/**
 * An agent a notice names carries its owner as every reader of the project gets it (#339 AC-2, the boundary of a task row and a message's
 * author): "Planner · Ada's agent" on the created-task and proposed-decision lines for everyone, not only for the owner (v0.2.1 release gate).
 */
async function noticeOwners(ports: WorkPorts, first: { projectId: string; workspaceId: string } | undefined, actors: ActorRef[]) {
  const agents = [...new Set(actors.filter((who) => who.kind === 'agent').map((who) => who.id))];
  const owners = first && agents.length && ports.work.agentOwners ? await ports.work.agentOwners(first.projectId, first.workspaceId, agents) : new Map<string, AgentProjectOwner>();
  return <P extends ActorRef>(who: P): P => {
    const projectOwner = who.kind === 'agent' ? owners.get(who.id) : undefined;
    return projectOwner ? { ...who, projectOwner } : who;
  };
}

/** A label whose name another label of the space has: the one that has it is named, so a caller can use it. */
function labelNameTaken(taken: LabelRecord) {
  const error = new ConflictError('A label of this space has this name', 'LABEL_NAME_TAKEN');
  error.details = { labelId: taken.id, name: taken.name };
  return error;
}

/** The label and its space's admin right: a label of a space the caller cannot see is as missing as one that never was. */
async function managedLabel(ports: WorkPorts, principal: Principal, labelId: unknown) {
  const missing = () => new NotFoundError('Label', 'LABEL_NOT_FOUND');
  if (!valid.isId(labelId)) throw missing();
  const found = await ports.work.findLabel(labelId.toLowerCase());
  if (!found) throw missing();
  let workspaceId: string;
  try {
    ({ workspaceId } = await ports.access.requireProject(principal, 'manage', found.projectId, { lock: true }));
  } catch (error) {
    if (error instanceof NotFoundError) throw missing();
    throw error;
  }
  // The space's labels are taken in one order, so a rename and a create of the same space never wait on each other's names.
  await ports.work.lockLabels(found.projectId);
  const label = await ports.work.findLabel(found.id, { lock: true });
  if (!label) throw missing();
  return { label, workspaceId };
}

/**
 * The names of the people and agents a page of notices names, the person who left the company or was removed as "Tomek Nowak (removed)"
 * (founder decision, Hubert, 2026-11-17, #1424), and anyone the server has no name for as a former member or "Agent".
 */
async function noticeNames(ports: WorkPorts, first: { workspaceId: string } | undefined, actors: ActorRef[]) {
  const { names, gone } = first && ports.work.namesIn ? await ports.work.namesIn(actors, first.workspaceId) : { names: await ports.work.names(actors), gone: new Set<string>() };
  return (who: ActorRef): string => {
    const name = names.get(key(who));
    if (name === undefined) return who.kind === 'agent' ? 'Agent' : 'Former member';
    return gone.has(key(who)) ? removedName(name) : name;
  };
}

export function createWorkUseCases(uow: WorkUnitOfWork, clock: () => Date = () => new Date()) {
  async function list<T, R>(principal: Principal, projectId: string, query: PageQuery | undefined,
    read: (ports: WorkPorts, projectId: string, page: ReturnType<typeof valid.page>) => Promise<{ items: R[]; total: number }>,
    present: (ports: WorkPorts, items: R[]) => Promise<T[]>): Promise<Page<T>> {
    const window = valid.page(query);
    const project = valid.id(projectId, 'projectId');
    return uow.run(async (ports) => {
      await ports.access.requireProject(principal, 'read', project);
      const { items, total } = await read(ports, project, window);
      // A page that reaches back further than its limit (`NoticeReach`) says how many it holds.
      return { items: await present(ports, items), total, ...window, limit: Math.max(window.limit, items.length) };
    });
  }
  /**
   * One change of a task's checklist, in the task's unit of work: the project's graph lock and the task row come first, as for every change
   * of a task, then `change` computes the list from the one held. It returns null for a change that changes nothing, and nothing is written.
   */
  async function changeChecklist(principal: Principal, workId: string, change: (items: ChecklistRecord[]) => { items: ChecklistRecord[] } | null): Promise<WorkItem> {
    const by = actor(principal);
    return uow.run(async (ports) => {
      const { id, projectId, workspaceId } = await authorized(ports, principal, 'work', workId, 'write');
      await lockProjectGraphs(ports.work, [projectId]);
      const fence = await ports.work.lockPreparedTaskUse([id]);
      const current = (await ports.work.findWork(id, { lock: true }))!;
      const next = change(current.checklist);
      if (!next) return presentWork(ports, current);
      const record = await ports.work.updateWork(id, { checklist: next.items }, by);
      await fence.mark([id]);
      await ports.events.record(principal, workspaceId, 'project.work_updated.v1', projectId, { workId: id });
      return presentWork(ports, record);
    });
  }

  const presentWorks = async (ports: WorkPorts, items: WorkRecord[]) => { const view = await presenter(ports, items.map((i) => i.id), workActors(items), true, waitsOf(items), items); return items.map(view.work); };
  const presentDecisions = async (ports: WorkPorts, items: DecisionRecord[]) => { const view = await presenter(ports, items.map((i) => i.id), decisionActors(items), false, [], items); return items.map(view.decision); };

  return {
    listWork: (principal: Principal, projectId: string, query?: PageQuery) =>
      list(principal, projectId, query, (ports, project, window) => ports.work.listWork(project, window), presentWorks),
    /** The tasks the toolbar's filters keep, in the order of the columns (C-93, #1756): what an agent lists with the same filters as the Tasks tab. */
    listTasks: (principal: Principal, projectId: string, query: PageQuery | undefined, filters: TaskListFilters) =>
      list(principal, projectId, query, (ports, project, window) => ports.work.listTasks(project, window, { actor: actor(principal), filters }), presentWorks),
    listDecisions: (principal: Principal, projectId: string, query?: PageQuery) =>
      list(principal, projectId, query, (ports, project, window) => ports.work.listDecisions(project, window), presentDecisions),
    listTaskNotices: (principal: Principal, projectId: string, query?: PageQuery, reach?: NoticeReach): Promise<Page<TaskCreationNotice>> =>
      list(principal, projectId, query, (ports, project, window) => ports.work.listTaskNotices(project, window, reach), async (ports, items) => {
        const actors = [...items.map((item) => item.createdBy), ...items.flatMap((item) => item.waitingFor ? [item.waitingFor] : []), ...items.flatMap((item) => item.reverted ? [item.reverted.by] : [])];
        const nameOf = await noticeNames(ports, items[0], actors);
        const scoped = await noticeOwners(ports, items[0], actors);
        return items.map((item) => {
          const { waitingFor, reason, reverted, ...notice } = item;
          return { ...notice, createdAt: iso(item.createdAt),
            ...(item.kind === 'task.blocked' ? { reason: reason ?? null, waitingFor: waitingFor ? scoped({ ...waitingFor, name: nameOf(waitingFor) }) : null }
              : item.kind === 'task.resumed' || item.kind === 'task.unblocked' ? { reason: reason ?? null } : {}),
            lifecycle: reverted
              ? { state: 'creation_reverted' as const, noticeId: reverted.noticeId, revertedAt: iso(reverted.at),
                revertedBy: scoped({ ...reverted.by, name: nameOf(reverted.by) }) }
              : { state: 'active' as const },
            createdBy: scoped({ ...item.createdBy, name: nameOf(item.createdBy) }) };
        });
      }),

    /** What the conversation says about decisions (#694): the project's audience reads it, no one else. */
    listObjectNotices: (principal: Principal, projectId: string, query?: PageQuery, reach?: NoticeReach): Promise<Page<ObjectNotice>> =>
      list(principal, projectId, query, (ports, project, window) => ports.work.listObjectNotices(project, window, reach), async (ports, items) => {
        const actors = [...items.map((item) => item.by), ...items.flatMap((item) => item.decided ? [item.decided.by] : [])];
        const nameOf = await noticeNames(ports, items[0], actors);
        const scoped = await noticeOwners(ports, items[0], actors);
        const named = (who: ActorRef) => scoped({ ...who, name: nameOf(who) });
        return items.map((item) => ({ ...item, createdAt: iso(item.createdAt), by: named(item.by),
          decided: item.decided ? { by: named(item.decided.by), at: iso(item.decided.at) } : null,
          discussion: item.discussion ? { ...item.discussion, lastReplyAt: iso(item.discussion.lastReplyAt) } : null }));
      }),

    /** The caller's unfinished work across the projects of a workspace they can currently read. */
    async listAssigned(principal: Principal, workspaceId: string, query?: PageQuery): Promise<Page<WorkItem>> {
      const window = valid.page(query);
      const workspace = valid.id(workspaceId, 'workspaceId');
      const owner = actor(principal);
      return uow.run(async (ports) => {
        await ports.access.requireWorkspace(principal, workspace);
        const { items, total } = await ports.work.listAssignedVisible(principal, workspace, owner, window);
        return { items: await presentWorks(ports, items), total, ...window };
      });
    },

    /**
     * The unfinished work the caller made for someone else (#1519, "tasks I gave others"): created by them, owned by another person, not done, in
     * the projects of the workspace they can currently read. A task they made for themselves, for their own agent or for no one is not on it.
     */
    async listGiven(principal: Principal, workspaceId: string, query?: PageQuery): Promise<Page<WorkItem>> {
      const window = valid.page(query);
      const workspace = valid.id(workspaceId, 'workspaceId');
      const creator = actor(principal);
      return uow.run(async (ports) => {
        await ports.access.requireWorkspace(principal, workspace);
        const { items, total } = await ports.work.listGivenVisible(principal, workspace, creator, window);
        return { items: await presentWorks(ports, items), total, ...window };
      });
    },

    getWork: (principal: Principal, workId: string) => uow.run(async (ports) => {
      const { id } = await authorized(ports, principal, 'work', workId, 'read');
      const record = (await ports.work.findWork(id))!;
      return { ...await presentWork(ports, record), creationUndo: await undoEligibility(ports, principal, record) };
    }),
    /**
     * The history of a task's status, owner, due date and title (#488), newest first: who changed it and when. It is
     * readable by exactly those who can read the task, including a task whose creation was undone.
     */
    getTaskActivity: (principal: Principal, workId: string, query?: TaskActivityQuery): Promise<TaskActivityPage> => uow.run(async (ports) => {
      const task = await authorized(ports, principal, 'work', workId, 'read');
      return readTaskActivity(ports, task, query);
    }),
    getDecision: (principal: Principal, decisionId: string) => uow.run(async (ports) => {
      const { id } = await authorized(ports, principal, 'decision', decisionId, 'read');
      return presentDecision(ports, (await ports.work.findDecision(id))!);
    }),

    async undoTaskCreation(principal: Principal, workId: string, command: UndoTaskCreationCommand): Promise<UndoTaskCreationResult> {
      const by = actor(principal);
      const commandId = valid.id(command?.clientCommandId, 'clientCommandId');
      const version = valid.expectedVersion(command?.expectedVersion);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, 'work', workId, 'write');
        const located = (await ports.work.findWork(id))!;
        await undoFacts(ports, located, true); // Retain the current creator-agent ownership before graph/task locks.
        const fingerprint = sha256({ operation: 'work.creation.revert', workId: id, expectedVersion: version });
        const earlier = await ports.work.creationUndoReceipt(projectId, by, commandId);
        if (earlier && (earlier.fingerprint !== fingerprint || earlier.workId !== id)) throw new ConflictError('This clientCommandId was used for another creation Undo', 'IDEMPOTENCY_CONFLICT');
        // Same graph/task serialization point as every first persisted use. No use latch on Undo or replay.
        await lockProjectGraphs(ports.work, [projectId]);
        await ports.work.lockTasks(workspaceId, [id]);
        const current = (await ports.work.findWork(id))!;
        if (!mayUndoTaskCreation(await undoFacts(ports, current), principal)) throw new ForbiddenError('You cannot undo this task creation', 'TASK_CREATION_UNDO_FORBIDDEN');
        if (earlier) {
          if (!current.creationRevertedAt || current.creationReversionNoticeId !== earlier.noticeId) throw invalidPostState();
          return { work: await presentWork(ports, current), noticeId: earlier.noticeId, clientCommandId: commandId };
        }
        const eligibility = await undoEligibility(ports, principal, current);
        if (!eligibility.eligible) throw new ConflictError('Task creation cannot be undone', eligibility.reason === 'eligibility_unknown' ? 'TASK_CREATION_ELIGIBILITY_UNKNOWN' : 'TASK_CREATION_UNDO_REFUSED');
        if (current.version !== version) throw new VersionConflictError(current.version, await presentWork(ports, current));
        const result = await ports.work.revertCreation(current, by, commandId, fingerprint);
        await ports.events.record(principal, workspaceId, 'project.work_updated.v1', projectId, { workId: id, taskNoticeId: result.noticeId, lifecycle: 'creation_reverted' });
        return { work: await presentWork(ports, result.work), noticeId: result.noticeId, clientCommandId: commandId };
      });
    },

    /**
     * Creates work in one action, e.g. from a message; the source is linked and stays where it is. With
     * a `checklist`, `priority`, `labelIds`, `dependencyIds` and a `planIntent` it is the one native planning command for people,
     * the API and (later) agents; see the lock order at the top of this file.
     */
    async createWork(principal: Principal, projectId: string, command: CreateWorkCommand): Promise<WorkItem> {
      const by = actor(principal);
      if (!command || typeof command !== 'object') throw new InvalidInputError('Work item is required');
      const project = valid.id(projectId, 'projectId');
      const title = valid.title(command.title);
      const outcome = valid.text(command.outcome, 'outcome', WORK_LIMITS.outcome);
      const status = command.status === undefined ? 'open' : valid.status(command.status);
      const blocker = command.blocker === undefined || command.blocker === '' ? null : valid.text(command.blocker, 'blocker', WORK_LIMITS.blocker) || null;
      if (blocker && status !== 'blocked') throw new InvalidInputError('A blocker applies to blocked work only');
      let owners = command.owners === undefined ? [] : valid.owners(command.owners);
      const waitingFor = waitingForOf(command.waitingFor);
      if (waitingFor && status !== 'blocked') throw new InvalidInputError('A person to wait for applies to blocked work only');
      const waitingOn = command.waitingOn === undefined ? null : valid.waitingOn(command.waitingOn);
      if (waitingOn && waitingFor) throw new InvalidInputError('A task waits for one thing');
      if (waitingOn && status !== 'blocked') throw new InvalidInputError('Something to wait for applies to blocked work only');
      let dueOn = valid.dueOn(command.dueOn ?? null);
      const repeat = command.repeat === undefined ? null : valid.repeatRule(command.repeat);
      const sources = valid.refs(command.sources, valid.SOURCE_TYPES, 'sources');
      const related = valid.refs(command.related, valid.ANY_TYPES, 'related');
      const checklist = valid.checklist(command.checklist);
      const priority = command.priority === undefined ? 'normal' as const : valid.priority(command.priority);
      const labelIds = valid.labelIds(command.labelIds);
      const dependencyIds = valid.dependencyIds(command.dependencyIds);
      const planIntent = valid.planIntent(command.planIntent);
      // #841: a subtask is part of one task of this space; the parent does not wait for it.
      const parent: ObjectRef[] = command.parentId === undefined ? [] : [{ type: 'work', id: valid.id(command.parentId, 'parentId') }];
      const clientCommandId = command.clientCommandId === undefined ? undefined : valid.id(command.clientCommandId, 'clientCommandId');
      // The retry fingerprint holds the plan fields only when present. The intent fingerprint is the canonical creation,
      // without retry identity.
      const plan = { ...(checklist.length ? { checklist } : {}), ...(priority !== 'normal' ? { priority } : {}), ...(labelIds.length ? { labelIds } : {}), ...(dependencyIds.length ? { dependencyIds } : {}), ...(planIntent ? { planIntent } : {}), ...(parent.length ? { parentId: parent[0]!.id } : {}) };
      const requestFingerprint = clientCommandId ? createHash('sha256').update(JSON.stringify({ title, outcome, status, blocker, ...ownersFingerprint(owners), ...(waitingFor ? { waitingFor } : {}), ...(waitingOn ? { waitingOn } : {}), ...(dueOn ? { dueOn } : {}), ...(repeat ? { repeat } : {}), sources, related, ...plan })).digest('hex') : undefined;
      const intentFingerprint = planIntent ? creationFingerprint({ title, outcome, status, blocker, owners, dueOn, sources, related, checklist, dependencyIds, priority, labelIds }) : undefined;
      return uow.run(async (ports) => {
        const { workspaceId } = await ports.access.requireProject(principal, 'write', project, { lock: true });
        // The plan material's row lock precedes the command identity and the graph lock, like every source.
        if (planIntent) {
          const source = await ports.work.lockPlanSource(workspaceId, project, planIntent.materialId);
          if (!source) throw new RuleViolationError('The plan source is not part of this space', 'PLAN_SOURCE_NOT_FOUND');
          if (source.currentVersion !== planIntent.version) {
            const error = new ConflictError('The plan changed since this revision; read it again before creating tasks', 'SOURCE_VERSION_CONFLICT');
            error.details = { materialId: planIntent.materialId, requestedVersion: planIntent.version, currentVersion: source.currentVersion };
            throw error;
          }
        }
        if (clientCommandId) {
          const earlier = await ports.work.createdWork(project, by, clientCommandId);
          if (earlier) {
            if (earlier.fingerprint !== requestFingerprint) throw new ConflictError('This clientCommandId was used for another task creation', 'IDEMPOTENCY_CONFLICT');
            if (earlier.work.creationRevertedAt) throw new ConflictError('Task creation was undone; open its history', 'TASK_CREATION_REVERTED');
            return presentWork(ports, earlier.work);
          }
        }
        // A task a person makes from their own message is theirs (#1424 M) unless the command names its owners (or `[]`, nobody).
        // A task made from someone else's message keeps the plain rule: nobody owns it until someone is chosen.
        const fromOwnMessage = command.owners === undefined && by.kind === 'human'
          && await ports.work.messageWrittenBy(project, sources.filter((source) => source.type === 'message').map((source) => source.id), by.id);
        if (fromOwnMessage) owners = [by];
        await requireOwners(ports, project, owners, principal);
        await requireWaitingFor(ports, project, waitingFor);
        await requireTargets(ports, project, [...sources, ...related, ...parent]);
        await lockProjectGraphs(ports.work, [project]);
        await requireTargets(ports, project, [...sources, ...related, ...parent]);
        if (parent.length) await requireParent(ports, project, null, parent[0]!.id);
        if (waitingOn) await requireWaitingOn(ports, project, null, waitingOn);
        if (planIntent) {
          const existing = await ports.work.findPlanIntent(project, planIntent);
          const produced = existing ? await ports.work.findWork(existing.taskId, { lock: true }) : null;
          const decision = decidePlanIntent(existing, intentFingerprint!, produced);
          // The same canonical creation of an unchanged task: the original task, actor and times, no new notice or event.
          if (decision.kind === 'replay') return presentWork(ports, produced!);
        }
        await requireDependencyTargets(ports, project, dependencyIds);
        await requireLabels(ports, project, labelIds);
        // A task that something waits for is in use (#868): its creation can no longer be undone from under the one that waits.
        const existingTargets = [...new Set([...dependencyIds, ...(waitingOn?.kind === 'task' ? [waitingOn.id] : []), ...await ports.work.taskUseTargets([...sources, ...related, ...parent])])].sort();
        const useFence = await ports.work.lockPreparedTaskUse(existingTargets);
        requireDependencyScope(useFence.projectIds, project);

        // A repeating task needs a due day: a repeat without one makes the maker's today the due day (#1698).
        if (repeat && !dueOn) dueOn = await ports.work.actorDay(by, new Date());
        const scope = { workspaceId, projectId: project };
        const record = await ports.work.insertWork({ id: randomUUID(), ...scope, title, outcome, status, blocker, waitingFor, waitingOn, dueOn, owners, createdBy: by, checklist: checklist.map((text) => ({ id: randomUUID(), text, done: false, doneBy: null, doneAt: null })), priority, repeat, clientCommandId, requestFingerprint });
        if (labelIds.length) await ports.work.attachTaskLabels(scope, record.id, labelIds);
        // A brand-new task cannot be anyone's prerequisite yet, so these edges cannot close a cycle.
        if (dependencyIds.length) {
          await ports.work.replaceDependencies(scope, record.id, dependencyIds);
          if (ELIGIBLE_STATUSES.has(status)) await assertPrerequisitesMet(ports.work, workspaceId, record.id);
        }
        if (planIntent) await ports.work.insertPlanIntent(scope, planIntent, { taskId: record.id, fingerprint: intentFingerprint!, taskVersion: record.version });
        const from = { type: 'work' as const, id: record.id };
        await ports.work.insertLinks([...linkRows(scope, from, 'source', sources, by), ...linkRows(scope, from, 'related', related, by), ...linkRows(scope, from, 'part_of', parent, by)]);
        if (parent.length) await ports.work.noteSubtaskCreated(scope, record.id, parent[0]!.id, by);
        await ports.work.insertCreationNotice(record, sources);
        // Making a task from a question answers it (personas-28): it leaves the maker's Inbox, as a reply in its conversation would.
        const fromMessages = sources.filter((source) => source.type === 'message').map((source) => source.id);
        if (by.kind === 'human' && fromMessages.length && ports.inbox) await ports.inbox.answerWithTask(by.id, project, fromMessages);
        await useFence.mark();
        await ports.work.recordCreationBaseline(record);
        const fresh = (await ports.work.findWork(record.id))!;
        const view = { ...await presentWork(ports, fresh), creationUndo: await undoEligibility(ports, principal, fresh) };
        // `assignedTo` names each person given this work by someone else (notifications, #116; several owners, #1669).
        const assignedTo = people(owners).filter((id) => id !== by.id);
        await ports.events.record(principal, workspaceId, 'project.work_created.v1', project, { workId: record.id, ...(assignedTo.length ? { assignedTo } : {}), ...(waitingFor ? { waitingFor: waitingFor.id } : {}) });
        return view;
      });
    },

    /**
     * Changes a task at the version its author saw. A nonempty explicitly saved blocker is also one authored
     * contribution to the task's canonical thread, with exactly the saved text, in the same unit; clearing a
     * blocker or changing only status/owners/text contributes nothing. With `clientCommandId` an exact retry
     * returns the original outcome without contributing again.
     */
    async updateWork(principal: Principal, workId: string, command: UpdateWorkCommand, expected: number | undefined, via?: TaskChangeVia,
      /** `endsClientHold`: a person's change of Owners in Details that removes a local client also ends the units it held on the task (#985). */
      options: { endsClientHold?: boolean } = {}): Promise<WorkItem> {
      const by = actor(principal);
      if (!command || typeof command !== 'object') throw new InvalidInputError('Change is required');
      if ((command as { planIntent?: unknown }).planIntent !== undefined) throw new InvalidInputError('A task keeps the plan intent it was created with', 'PLAN_INTENT_IMMUTABLE');
      const version = valid.expectedVersion(expected);
      const clientCommandId = command.clientCommandId === undefined ? undefined : valid.id(command.clientCommandId, 'clientCommandId');
      const changes: WorkChanges = {};
      if (command.title !== undefined) changes.title = valid.title(command.title);
      if (command.outcome !== undefined) changes.outcome = valid.text(command.outcome, 'outcome', WORK_LIMITS.outcome);
      if (command.status !== undefined) changes.status = valid.status(command.status);
      if (command.owners !== undefined) changes.owners = valid.owners(command.owners);
      if (command.blocker !== undefined) changes.blocker = command.blocker === null || command.blocker === '' ? null : valid.text(command.blocker, 'blocker', WORK_LIMITS.blocker) || null;
      if (command.waitingFor !== undefined) changes.waitingFor = waitingForOf(command.waitingFor);
      if (command.waitingOn !== undefined) changes.waitingOn = valid.waitingOn(command.waitingOn);
      if (changes.waitingFor && changes.waitingOn) throw new InvalidInputError('A task waits for one thing');
      if (command.dropped !== undefined) {
        if (typeof command.dropped !== 'boolean') throw new InvalidInputError('dropped must be true or false');
        changes.dropped = command.dropped;
      }
      if (command.cameOfIt !== undefined) changes.cameOfIt = valid.cameOfIt(command.cameOfIt);
      if (command.dueOn !== undefined) changes.dueOn = valid.dueOn(command.dueOn);
      if (command.repeat !== undefined) changes.repeat = valid.repeatRule(command.repeat);
      if (command.restore !== undefined && command.restore !== true) throw new InvalidInputError('restore can only be true');
      if (command.priority !== undefined) changes.priority = valid.priority(command.priority);
      // The labels the task is to have, as a whole (#1694); the items of its checklist change one at a time, never here (C-89).
      const labelIds = command.labelIds === undefined ? undefined : valid.labelIds(command.labelIds);
      const dependencyIds = command.dependencyIds === undefined ? undefined : valid.dependencyIds(command.dependencyIds);
      // C-81: the task it is part of; null makes it a task of its own.
      const parentId = command.parentId === undefined ? undefined : command.parentId === null ? null : valid.id(command.parentId, 'parentId');
      if (!Object.keys(changes).length && dependencyIds === undefined && parentId === undefined && labelIds === undefined) throw new InvalidInputError('Nothing to change');
      // Status and blocker are what a GitHub rule moves; changing either, also to the same value, overrides it.
      const overrides = command.status !== undefined || command.blocker !== undefined;
      const ruleRevision = command.expectedGithubRuleRevision;
      if (ruleRevision !== undefined && (!Number.isSafeInteger(ruleRevision) || ruleRevision < 0)) throw new InvalidInputError('expectedGithubRuleRevision must be a non-negative integer');
      // The exact text the person explicitly saved; undefined/cleared/empty contribute nothing.
      // An Undo puts back what was there: it never authors the same blocker again.
      const savedBlocker = command.restore ? null : changes.blocker || null;
      // The one line at Done is also written in the task's discussion, as what came of it (#868); an Undo puts the line back without writing it again.
      const savedCameOfIt = command.restore ? null : changes.cameOfIt || null;
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, 'work', workId, 'write');
        if (dependencyIds?.includes(id)) throw new RuleViolationError('A task cannot depend on itself', 'TASK_SELF_DEPENDENCY');
        // Prerequisites are a set: their order is not part of the intent.
        const fingerprint = sha256({ operation: 'work.update', workId: id, expectedVersion: version, changes, ...(command.restore ? { restore: true } : {}),
          ...(ruleRevision !== undefined ? { expectedGithubRuleRevision: ruleRevision } : {}),
          ...(dependencyIds !== undefined ? { dependencyIds: [...dependencyIds].sort() } : {}), ...(parentId !== undefined ? { parentId } : {}), ...(labelIds !== undefined ? { labelIds } : {}) });
        if (clientCommandId) {
          // The command identity precedes every other lock below. An exact retry rechecks the current
          // authorization (above), the produced task state and the stored contributions, and writes nothing.
          const earlier = await ports.work.nativeCommand(projectId, by, 'work.update', clientCommandId);
          if (earlier) {
            sameCommand(earlier, fingerprint);
            const current = await ports.work.findWork(id);
            if (!current || earlier.object.type !== 'work' || current.version !== earlier.object.version) throw stale();
            if (!await ports.contributions.confirm(principal, projectId, earlier.messageIds)) throw invalidPostState();
            return presentWork(ports, current);
          }
        }
        // A blocker is for blocked work and the line for done work, so a command has at most one of the two.
        const contribution = savedBlocker || savedCameOfIt ? await ports.contributions.prepare(principal, projectId,
          { operation: 'work.update', commandId: clientCommandId ?? randomUUID() },
          [savedBlocker ? { workId: id, kind: 'blocker', body: savedBlocker } : { workId: id, kind: 'came_of_it', body: savedCameOfIt! }]) : null;
        // A person taking the task from an agent also ends a local client's hold (#936, #985): each agent the change removes from its owners
        // (#1669). Claims take the agent's connection slots before the graph and the task, so they are taken first here too, in one order. The
        // owners are read without a lock: if they change before the task is locked, the version check below refuses the change.
        const takenFrom = options.endsClientHold && by.kind === 'human' && changes.owners !== undefined && ports.work.lockAgentSlots
          ? (await ports.work.findWork(id))?.owners ?? [] : [];
        const heldBy = takenFrom.filter((owner) => owner.kind === 'agent' && !changes.owners!.some((kept) => sameActor(kept, owner))).map((owner) => owner.id).sort();
        for (const agentId of heldBy) await ports.work.lockAgentSlots!(workspaceId, agentId);
        // Replacing prerequisites, or starting/finishing a task, is a graph writer: graph lock (after the command
        // and message identities above), then every task it reads in one ascending pass (itself and the
        // prerequisites it will have).
        await lockProjectGraphs(ports.work, [projectId]);
        if (dependencyIds !== undefined) await requireDependencyTargets(ports, projectId, dependencyIds);
        if (parentId) await requireParent(ports, projectId, id, parentId);
        if (labelIds !== undefined) await requireLabels(ports, projectId, labelIds);
        const previous = await directPrerequisiteIds(ports.work, workspaceId, [id]);
        // Finishing a task resumes the tasks that wait for it (#868): they are found under the graph lock and locked with it.
        const waiters = changes.status === 'done' ? await ports.work.waiters({ kind: 'task', id }) : [];
        // A task that something waits for is in use (#868). One that is not a task of this space is left out here and refused below, with its own reason.
        const waitTarget = changes.waitingOn?.kind === 'task' ? await ports.work.findWork(changes.waitingOn.id) : null;
        const waitedFor = waitTarget && waitTarget.projectId === projectId && !waitTarget.creationRevertedAt ? [waitTarget.id] : [];
        const used = [...new Set([id, ...previous, ...(dependencyIds ?? []), ...waitedFor, ...(parentId ? [parentId] : [])])].sort();
        const useFence = await ports.work.lockPreparedTaskUse([...new Set([...used, ...waiters])].sort());
        requireDependencyScope(useFence.projectIds, projectId);
        const current = contribution ? (await ports.contributions.lockTasks(contribution))[0]! : (await ports.work.findWork(id))!;
        if (current.version !== version) throw new VersionConflictError(current.version, await presentWork(ports, current));
        if (ruleRevision !== undefined && ((await ports.work.githubRules([id])).get(id)?.revision ?? 0) !== ruleRevision)
          throw new VersionConflictError(current.version, await presentWork(ports, current));
        // A repeating task needs a due day (#1698, C-94): a repeat on a task without one gives it the changer's today, and clearing the due day of a repeating task clears the repeat.
        if (changes.dueOn === null && changes.repeat) throw new InvalidInputError('A repeating task needs a due day', 'REPEAT_NEEDS_DUE');
        if (changes.dueOn === null && changes.repeat === undefined && current.repeat) changes.repeat = null;
        if (changes.repeat && !(changes.dueOn ?? current.dueOn)) changes.dueOn = await ports.work.actorDay(by, new Date());
        const nextStatus = changes.status ?? current.status;
        if (nextStatus !== 'blocked') {
          if (changes.blocker) throw new InvalidInputError('A blocker applies to blocked work only');
          changes.blocker = null;
          if (changes.waitingFor || changes.waitingOn) throw new InvalidInputError('Something to wait for applies to blocked work only');
          changes.waitingFor = null;
          changes.waitingOn = null;
        } else if (changes.waitingFor !== undefined || changes.waitingOn !== undefined) {
          // A task waits for one thing: naming one clears the other, and clearing one leaves what the task still waits for.
          const person = changes.waitingFor !== undefined ? changes.waitingFor : changes.waitingOn ? null : current.waitingFor;
          const thing = changes.waitingOn !== undefined ? changes.waitingOn : changes.waitingFor ? null : current.waitingOn;
          changes.waitingFor = person;
          changes.waitingOn = thing;
        }
        if (nextStatus !== 'done') {
          if (changes.dropped || changes.cameOfIt) throw new InvalidInputError('"Dropped" and "what came of it" apply to done work only');
          delete changes.dropped;
          delete changes.cameOfIt;
        }
        if (changes.owners !== undefined) await requireOwners(ports, projectId, addedOwners(current.owners, changes.owners), principal);
        if (changes.waitingFor) await requireWaitingFor(ports, projectId, changes.waitingFor);
        if (changes.waitingOn && !(current.waitingOn?.kind === changes.waitingOn.kind && current.waitingOn.id === changes.waitingOn.id))
          await requireWaitingOn(ports, projectId, id, changes.waitingOn);
        if (dependencyIds !== undefined) await assertNoDependencyCycle(ports.work, workspaceId, id, dependencyIds);
        const record = await ports.work.updateWork(id, changes, by, via, command.restore ? { undoes: true } : {});
        await repeatAfter(ports, principal, by, current, record);
        for (const agentId of heldBy) {
          if (!current.owners.some((owner) => owner.kind === 'agent' && owner.id === agentId)) continue;
          const ended = await ports.work.endAgentHold?.({ workspaceId, projectId, taskId: id, agentId, stoppedBy: principal.id });
          // As for Stop: the project's readers and the agent's owner are told who stopped it (AG-5).
          if (ended) await ports.events.record(principal, workspaceId, 'project.agent_stopped.v1', projectId, { stopId: ended.stopId, taskId: id, agentId });
        }
        // A person's override suspends the task's rule now, not at the next delivery. Finishing work leaves it: a rule
        // never acts on finished work, and its one-tap Done is how "Ready to close" ends.
        if (overrides && !FINISHED.has(nextStatus)) await ports.work.suspendGithubRule({ id, fromStatus: current.status, status: record.status, version: record.version });
        if (dependencyIds !== undefined) await ports.work.replaceDependencies({ workspaceId, projectId }, id, dependencyIds);
        if (parentId !== undefined) await ports.work.setParent({ workspaceId, projectId }, id, parentId, by);
        if (labelIds !== undefined) await ports.work.setTaskLabels({ workspaceId, projectId }, id, labelIds, by);
        // The tasks that waited for this one can continue now that it is done (#868).
        if (record.status === 'done' && current.status !== 'done' && waiters.length)
          await resumeWaiting(ports, principal, by, waiters, (task) => task.waitingOn?.kind === 'task' && task.waitingOn.id === id,
            { said: `#${record.number} ${record.dropped ? 'was dropped' : 'is done'}`, token: 'work', taskId: id });
        // It starts or finishes only with every prerequisite done, and keeps that while it
        // is active. The check reads the edges as just replaced; a failure rolls back the whole change.
        if (ELIGIBLE_STATUSES.has(nextStatus) && (dependencyIds !== undefined || nextStatus !== current.status)) await assertPrerequisitesMet(ports.work, workspaceId, id);
        await useFence.mark(used);
        const view = await presentWork(ports, record);
        // Each person the change adds as an owner, but not whoever made it, is told (#1669).
        const assignedTo = changes.owners === undefined ? [] : people(addedOwners(current.owners, changes.owners)).filter((id) => id !== principal.id);
        // Naming a person to wait for tells them once; an Undo that puts the same name back does not tell them again.
        const newlyWaitedOn = record.waitingFor && record.waitingFor.id !== current.waitingFor?.id && !command.restore ? record.waitingFor.id : undefined;
        await ports.events.record(principal, workspaceId, 'project.work_updated.v1', projectId, { workId: id, ...(assignedTo.length ? { assignedTo } : {}), ...(newlyWaitedOn ? { waitingFor: newlyWaitedOn } : {}) });
        // One short line in the project conversation when a task becomes blocked or unblocked; not for edits of the reason alone.
        if ((current.status === 'blocked') !== (record.status === 'blocked')) {
          // A task that waits for a decision or a task says so in the line, as the card does: "waiting for #7".
          const waitedOn = record.status === 'blocked' && record.waitingOn ? (await ports.work.waitingTargets([record.waitingOn])).get(`${record.waitingOn.kind}:${record.waitingOn.id}`) : undefined;
          // A blocked task moved straight to Done is done, not "unblocked" (personas-26): the line says how it ended.
          await ports.work.insertTaskUpdate(record, { kind: record.status === 'blocked' ? 'task.blocked' : 'task.unblocked', by,
            waitingFor: record.waitingFor, reason: record.status === 'blocked' ? (waitedOn ? `waiting for ${waitingPhrase(waitedOn)}` : record.blocker)
              : record.status === 'done' ? (record.dropped ? 'dropped' : 'done') : null, ...(command.restore ? { undoes: true } : {}) });
        }
        const messageIds = contribution ? await ports.contributions.append(contribution) : [];
        if (clientCommandId) await ports.work.recordNativeCommand({ workspaceId, projectId }, by,
          { operation: 'work.update', commandId: clientCommandId, fingerprint, object: { type: 'work', id, version: record.version }, messageIds });
        return view;
      });
    },

    /**
     * The signed-in person's own reminder on a task (#1697, C-94): nobody else reads, sets or clears it, and it needs only the right to read the task.
     * A task whose creation was undone has none. The worker's tick fires it; see `fireDueReminders`.
     */
    async getReminder(principal: Principal, workId: string): Promise<TaskReminderResponse> {
      const userId = reminderPerson(principal);
      return uow.run(async (ports) => {
        const { id } = await authorized(ports, principal, 'work', workId, 'read');
        const at = await ports.work.reminderAt(userId, id);
        return { reminder: at ? { at: at.toISOString() } : null };
      });
    },
    async setReminder(principal: Principal, workId: string, command: SetTaskReminderCommand): Promise<TaskReminderResponse> {
      const userId = reminderPerson(principal);
      const at = reminderMoment(command?.at, clock());
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, 'work', workId, 'read');
        const task = await ports.work.findWork(id);
        if (!task || task.creationRevertedAt) throw notFound('work');
        await ports.work.putReminder({ workspaceId, projectId }, userId, id, at);
        return { reminder: { at: at.toISOString() } };
      });
    },
    async clearReminder(principal: Principal, workId: string): Promise<TaskReminderResponse> {
      const userId = reminderPerson(principal);
      return uow.run(async (ports) => {
        const { id } = await authorized(ports, principal, 'work', workId, 'read');
        await ports.work.removeReminder(userId, id);
        return { reminder: null };
      });
    },

    /**
     * The checklist of a task changes one item at a time (#1692, C-89), never with the task's version: two people ticking two items at once
     * both land, each on the list as it is when the task row is held. Ticking writes no line in the discussion; the history records it.
     */
    async addChecklistItem(principal: Principal, workId: string, command: AddChecklistItemCommand): Promise<WorkItem> {
      if (!command || typeof command !== 'object') throw new InvalidInputError('Item is required');
      const text = valid.checklistText(command.text);
      const itemId = command.id === undefined ? randomUUID() : valid.id(command.id, 'id');
      if (command.at !== undefined && (!Number.isInteger(command.at) || command.at < 0)) throw new InvalidInputError('at must be a place in the list');
      return changeChecklist(principal, workId, (items) => {
        const same = items.find((item) => item.id === itemId);
        // A retry of the same add (the same id and words) adds once; the same id with other words is another item's.
        if (same) {
          if (same.text !== text) throw new ConflictError('This item id is used by another item', 'CHECKLIST_ITEM_ID_TAKEN');
          return null;
        }
        if (items.length >= CHECKLIST_LIMITS.items) throw new RuleViolationError(`A checklist has at most ${CHECKLIST_LIMITS.items} items`, 'CHECKLIST_FULL');
        const place = Math.min(command.at ?? items.length, items.length);
        return { items: [...items.slice(0, place), { id: itemId, text, done: false, doneBy: null, doneAt: null }, ...items.slice(place)] };
      });
    },

    /** Changes the words of an item, or ticks it as the caller (an agent is named as its ticker) or unticks it. */
    async changeChecklistItem(principal: Principal, workId: string, itemId: unknown, command: ChangeChecklistItemCommand): Promise<WorkItem> {
      if (!command || typeof command !== 'object') throw new InvalidInputError('Change is required');
      const wanted = valid.id(itemId, 'itemId');
      const text = command.text === undefined ? undefined : valid.checklistText(command.text);
      if (command.done !== undefined && typeof command.done !== 'boolean') throw new InvalidInputError('done must be true or false');
      if (text === undefined && command.done === undefined) throw new InvalidInputError('Nothing to change');
      const by = actor(principal);
      return changeChecklist(principal, workId, (items) => {
        const at = items.findIndex((item) => item.id === wanted);
        if (at < 0) throw new NotFoundError('Checklist item', 'CHECKLIST_ITEM_NOT_FOUND');
        const item = items[at]!;
        const next: ChecklistRecord = {
          ...item, ...(text !== undefined ? { text } : {}),
          // Ticking a ticked item keeps its first ticker and time.
          ...(command.done === true && !item.done ? { done: true, doneBy: by, doneAt: new Date().toISOString() } : {}),
          ...(command.done === false && item.done ? { done: false, doneBy: null, doneAt: null } : {}),
        };
        return next.text === item.text && next.done === item.done ? null : { items: items.map((one, index) => index === at ? next : one) };
      });
    },

    async removeChecklistItem(principal: Principal, workId: string, itemId: unknown): Promise<WorkItem> {
      const wanted = valid.id(itemId, 'itemId');
      return changeChecklist(principal, workId, (items) => {
        if (!items.some((item) => item.id === wanted)) throw new NotFoundError('Checklist item', 'CHECKLIST_ITEM_NOT_FOUND');
        return { items: items.filter((item) => item.id !== wanted) };
      });
    },

    /**
     * Puts a task above or below another of its column, or at the top or the bottom (C-93, #1695). The order is the space's, so it carries no version and
     * changes nothing else of the task: its version, its history and its owners' notices stay. A drag onto a card that left the column meanwhile is refused
     * (`TASK_ORDER_TARGET_MOVED`) and the Board shows the column as it is.
     */
    async placeTask(principal: Principal, workId: string, command: PlaceTaskCommand): Promise<WorkItem> {
      const placement = valid.placement(command);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, 'work', workId, 'write');
        await ports.work.lockTaskOrder(projectId);
        const current = (await ports.work.findWork(id, { lock: true }))!;
        if (current.creationRevertedAt) throw new ConflictError('Task creation was undone; open its history', 'TASK_CREATION_REVERTED');
        const target = 'before' in placement ? placement.before : 'after' in placement ? placement.after : null;
        if (target !== id) {
          if (!(await ports.work.placeTask({ id, projectId, status: current.status }, placement)))
            throw new ConflictError('That task is no longer in this column', 'TASK_ORDER_TARGET_MOVED');
          await ports.events.record(principal, workspaceId, 'project.work_updated.v1', projectId, { workId: id });
        }
        return presentWork(ports, (await ports.work.findWork(id))!);
      });
    },

    /** The labels of a space with how many tasks carry each, in the order they were made (#1694). */
    async listLabels(principal: Principal, projectId: string): Promise<SpaceLabels> {
      return uow.run(async (ports) => {
        const project = valid.id(projectId, 'projectId');
        await ports.access.requireProject(principal, 'read', project);
        const [labels, counts] = await Promise.all([ports.work.listLabels(project), ports.work.labelCounts(project)]);
        return { labels: labels.map((label) => ({ id: label.id, name: label.name, colour: label.colour, tasks: counts.get(label.id) ?? 0 })) };
      });
    },

    /** Anyone who can change the space's tasks makes a label, a guest of the company not (#1694). Names are unique, whatever their case. */
    async createLabel(principal: Principal, projectId: string, command: CreateLabelCommand): Promise<SpaceLabel> {
      if (!command || typeof command !== 'object') throw new InvalidInputError('Label is required');
      const name = valid.labelName(command.name);
      const colour = valid.labelColour(command.colour);
      const by = actor(principal);
      return uow.run(async (ports) => {
        const project = valid.id(projectId, 'projectId');
        const { workspaceId, guest } = await ports.access.requireProject(principal, 'write', project, { lock: true });
        if (guest) throw new ForbiddenError('A guest cannot create labels', 'LABEL_GUEST_FORBIDDEN');
        // Names are compared in the application (an encrypted space's cannot be compared in SQL), under one lock per space.
        await ports.work.lockLabels(project);
        const labels = await ports.work.listLabels(project);
        const taken = labels.find((label) => labelKey(label.name) === labelKey(name));
        if (taken) throw labelNameTaken(taken);
        if (labels.length >= LABEL_LIMITS.perSpace) throw new RuleViolationError(`A space has at most ${LABEL_LIMITS.perSpace} labels`, 'LABEL_LIMIT');
        const label = await ports.work.insertLabel({ id: randomUUID(), workspaceId, projectId: project, name, colour, createdBy: by });
        await ports.events.record(principal, workspaceId, 'project.work_updated.v1', project, { labelId: label.id });
        return { id: label.id, name: label.name, colour: label.colour, tasks: 0 };
      });
    },

    /** Renames or recolours a label (the space's admins, #1694): every task that carries it shows the new name. */
    async updateLabel(principal: Principal, labelId: string, command: UpdateLabelCommand): Promise<SpaceLabel> {
      if (!command || typeof command !== 'object') throw new InvalidInputError('Change is required');
      const name = command.name === undefined ? undefined : valid.labelName(command.name);
      const colour = command.colour === undefined ? undefined : valid.labelColour(command.colour);
      if (name === undefined && colour === undefined) throw new InvalidInputError('Nothing to change');
      return uow.run(async (ports) => {
        const { label, workspaceId } = await managedLabel(ports, principal, labelId);
        const labels = await ports.work.listLabels(label.projectId);
        const taken = name === undefined ? undefined : labels.find((other) => other.id !== label.id && labelKey(other.name) === labelKey(name));
        if (taken) throw labelNameTaken(taken);
        const next = await ports.work.updateLabel(label.id, { ...(name !== undefined ? { name } : {}), ...(colour !== undefined ? { colour } : {}) });
        await ports.events.record(principal, workspaceId, 'project.work_updated.v1', label.projectId, { labelId: label.id });
        return { id: next.id, name: next.name, colour: next.colour, tasks: (await ports.work.labelCounts(label.projectId)).get(label.id) ?? 0 };
      });
    },

    /** Deletes a label of the space (its admins): every task that had it loses it, and their versions do not move (#1694). */
    async deleteLabel(principal: Principal, labelId: string): Promise<void> {
      return uow.run(async (ports) => {
        const { label, workspaceId } = await managedLabel(ports, principal, labelId);
        await ports.work.deleteLabel(label.id);
        await ports.events.record(principal, workspaceId, 'project.work_updated.v1', label.projectId, { labelId: label.id });
      });
    },

    /**
     * The person a blocked task waits for says they are done (#868): the task goes back to Doing by itself, the stream says "#4 can continue:
     * Jonas is done" and its owner is told. Only that person can, and reading the space is enough: they may be asked for something without
     * being able to change the task otherwise. A stale version is a conflict, and a task that no longer waits for them is a 409.
     */
    async resolveWaiting(principal: Principal, workId: string, expected: number | undefined): Promise<WorkItem> {
      const by = actor(principal);
      if (by.kind !== 'human') throw new ForbiddenError('Only the person a task waits for can say they are done', 'WAITING_DONE_NEEDS_PERSON');
      const version = valid.expectedVersion(expected);
      return uow.run(async (ports) => {
        const { id, projectId } = await authorized(ports, principal, 'work', workId, 'read');
        await lockProjectGraphs(ports.work, [projectId]);
        await ports.work.lockPreparedTaskUse([id]);
        const current = await ports.work.findWork(id, { lock: true });
        if (!current) throw notFound('work');
        if (current.version !== version) throw new VersionConflictError(current.version, await presentWork(ports, current));
        if (current.status !== 'blocked' || current.waitingFor?.id !== by.id) throw new ConflictError('This task no longer waits for you', 'NOT_WAITING_FOR_YOU');
        const name = (await ports.work.names([by])).get(key(by)) ?? 'Someone';
        await resumeWaiting(ports, principal, by, [id], (task) => task.waitingFor?.id === by.id, { said: `${name} is done`, token: 'person' });
        return presentWork(ports, (await ports.work.findWork(id))!);
      });
    },

    /**
     * The Undo of the Inbox's Done for the person a task waited for (personas-33): the task waits for them again, Blocked with the reason it
     * had, without its "can continue" line, activity entry and the owner's notification since `since`. Only that person, as reading the space
     * was enough for their Done, and only while the task is unchanged since (`expected`, the version their Done left).
     */
    async undoWaitingDone(principal: Principal, workId: string, expected: number, since: Date): Promise<WorkItem> {
      const by = actor(principal);
      if (by.kind !== 'human') throw new ForbiddenError('Only the person a task waited for can take back that they are done', 'WAITING_DONE_NEEDS_PERSON');
      const version = valid.expectedVersion(expected);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, 'work', workId, 'read');
        await lockProjectGraphs(ports.work, [projectId]);
        await ports.work.lockPreparedTaskUse([id]);
        const current = await ports.work.findWork(id, { lock: true });
        if (!current) throw notFound('work');
        if (current.version !== version || current.creationRevertedAt || (current.status !== 'in_progress' && current.status !== 'open'))
          throw new VersionConflictError(current.version, await presentWork(ports, current));
        const blocker = await ports.work.reasonLeftBlockedWith(id);
        const back = await ports.work.updateWork(id, { status: 'blocked', blocker, waitingFor: by, waitingOn: null }, by, undefined, { undoes: true });
        await ports.work.takeBackResumption(back, by, since);
        await ports.events.record(principal, workspaceId, 'project.work_updated.v1', projectId, { workId: id });
        return presentWork(ports, back);
      });
    },

    /** The reason a task had when it last left Blocked, for an Undo that puts it back (personas-33); reading the task is enough. */
    reasonLeftBlockedWith: (principal: Principal, workId: string): Promise<string | null> => uow.run(async (ports) => {
      const { id } = await authorized(ports, principal, 'work', workId, 'read');
      return ports.work.reasonLeftBlockedWith(id);
    }),

    /** People and agents may propose; the proposal names its sources and the work it affects. */
    async proposeDecision(principal: Principal, projectId: string, command: ProposeDecisionCommand): Promise<Decision> {
      const by = actor(principal);
      if (!command || typeof command !== 'object') throw new InvalidInputError('Decision is required');
      const project = valid.id(projectId, 'projectId');
      const title = valid.title(command.title);
      const rationale = valid.text(command.rationale, 'rationale', WORK_LIMITS.rationale);
      const supersedes = command.supersedes === undefined ? null : valid.id(command.supersedes, 'supersedes');
      const sources = valid.refs(command.sources, valid.SOURCE_TYPES, 'sources');
      const affects = workRefs(valid.ids(command.affects, 'affects'));
      return uow.run(async (ports) => {
        const { workspaceId } = await ports.access.requireProject(principal, 'write', project, { lock: true });
        if (supersedes) {
          const earlier = await ports.work.findDecision(supersedes);
          if (!earlier || earlier.projectId !== project || earlier.status !== 'accepted')
            throw new RuleViolationError('Only an accepted decision of this space can be superseded', 'SUPERSEDES_NOT_CURRENT');
        }
        await requireTargets(ports, project, [...sources, ...affects]);
        await lockProjectGraphs(ports.work, [project]);
        await requireTargets(ports, project, [...sources, ...affects]);
        const useFence = await ports.work.lockPreparedTaskUse(sortedIds([...affects.map((ref) => ref.id), ...await ports.work.taskUseTargets(sources)], 'taskIds'));
        const scope = { workspaceId, projectId: project };
        const record = await ports.work.insertDecision({ id: randomUUID(), ...scope, title, rationale, proposedBy: by, supersedesId: supersedes });
        const from = { type: 'decision' as const, id: record.id };
        await ports.work.insertLinks([...linkRows(scope, from, 'source', sources, by), ...linkRows(scope, from, 'affects', affects, by)]);
        await ports.work.artifactUsed?.(scope,{kind:'decision',id:record.id,revision:`${record.version}:${record.status}`},useFence);
        await useFence.mark();
        const view = await presentDecision(ports, record);
        await ports.events.record(principal, workspaceId, 'project.decision_proposed.v1', project, { decisionId: record.id });
        return view;
      });
    },

    /**
     * A person with write access accepts a proposal. If it replaces an accepted decision, the earlier one is
     * marked superseded (kept, with its rationale). Nothing else changes: no task is moved (#871).
     */
    async acceptDecision(principal: Principal, decisionId: string, expected: number | undefined): Promise<Decision> {
      const by = actor(principal);
      const version = valid.expectedVersion(expected);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, 'decision', decisionId, 'write');
        if (by.kind !== 'human') throw new ForbiddenError('Only a person can accept a decision; agents can propose', 'DECISION_NEEDS_PERSON');
        // The assistant's Undo may take back a proposal it made, until it is accepted: gone before or while this waits for the graph is a 404.
        const located = await ports.work.findDecision(id);
        if (!located) throw notFound('decision');
        await lockProjectGraphs(ports.work, [projectId]);
        // The tasks that wait for this decision (#868) go back to Doing below: found under the graph lock, locked with the others.
        const waiters = await ports.work.waiters({ kind: 'decision', id });
        const used = sortedIds(await ports.work.taskUseTargets([{ type: 'decision', id },...(located.supersedesId?[{type:'decision' as const,id:located.supersedesId}]:[])]), 'taskIds');
        const useFence = await ports.work.lockPreparedTaskUse(sortedIds([...used, ...waiters], 'taskIds'));
        const decisionRows = new Map<string, DecisionRecord>();
        for (const decisionId of [...new Set([id, ...(located.supersedesId ? [located.supersedesId] : [])])].sort()) {
          const retained = await ports.work.findDecision(decisionId, { lock: true });
          if (retained) decisionRows.set(decisionId, retained);
        }
        const current = decisionRows.get(id);
        if (!current) throw notFound('decision');
        if (current.version !== version) throw new VersionConflictError(current.version, await presentDecision(ports, current));
        if (current.status !== 'proposed') throw new ConflictError('This decision is no longer a proposal', 'DECISION_NOT_PROPOSED');
        const now = new Date();
        if (current.supersedesId) {
          const earlier = decisionRows.get(current.supersedesId);
          if (!earlier || earlier.status !== 'accepted')
            throw new ConflictError('The decision this one replaces has changed; check it again', 'SUPERSEDED_DECISION_CHANGED');
          const superseded=await ports.work.updateDecision(earlier.id, { status: 'superseded', supersededById: id, supersededAt: now });
          await ports.work.artifactUsed?.({workspaceId,projectId},{kind:'decision',id:superseded.id,revision:`${superseded.version}:${superseded.status}`},useFence);
        }
        const record = await ports.work.updateDecision(id, { status: 'accepted', decidedBy: by.id, decidedAt: now });
        const scope = { workspaceId, projectId };
        await ports.work.artifactUsed?.(scope,{kind:'decision',id:record.id,revision:`${record.version}:${record.status}`},useFence);
        await useFence.mark(used);
        const resumed = await resumeWaiting(ports, principal, by, waiters, (task) => task.waitingOn?.kind === 'decision' && task.waitingOn.id === id, { said: 'the decision was accepted', token: 'decision' });
        // Its Undo puts back exactly these, while none of them changed since (#1424 round 8).
        await ports.work.recordResumptions(scope, id, resumed.map(({ task, blocker }) => ({ id: task.id, version: task.version, blocker })));
        const view = await presentDecision(ports, record);
        await ports.events.record(principal, workspaceId, 'project.decision_accepted.v1', projectId, { decisionId: id });
        return view;
      });
    },

    /**
     * The accepter's Undo takes an acceptance back (founder decision, Hubert, 2026-11-15, round 8, #1424): Accept works at once with a 10 s
     * Undo. Only the person who accepted it, with write access now, while it is accepted and unchanged (`If-Match`), within
     * {@link DECISION_UNDO_MS} of the acceptance and while nothing rests on it: a task it resumed changed since, or a newer proposal names it
     * as the decision it replaces (`DECISION_IN_USE`). The decision is proposed again, a decision it replaced is accepted again, and the tasks
     * it resumed wait for it again as they were (the reason from their last move into Blocked), without their "can continue" line and
     * notification. Under the project's graph lock and the decision rows in id order, as Accept takes them.
     */
    async unacceptDecision(principal: Principal, decisionId: string, expected: number | undefined): Promise<Decision> {
      const by = actor(principal);
      const version = valid.expectedVersion(expected);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, 'decision', decisionId, 'write');
        const located = await ports.work.findDecision(id);
        if (!located) throw notFound('decision');
        if (by.kind !== 'human' || (located.decidedBy !== null && located.decidedBy !== by.id)) throw new ForbiddenError('Only the person who accepted it can take it back', 'DECISION_NOT_YOURS');
        await lockProjectGraphs(ports.work, [projectId]);
        const resumed = await ports.work.resumptions(id);
        const used = sortedIds(await ports.work.taskUseTargets([{ type: 'decision', id }, ...(located.supersedesId ? [{ type: 'decision' as const, id: located.supersedesId }] : [])]), 'taskIds');
        const useFence = await ports.work.lockPreparedTaskUse(sortedIds([...new Set([...used, ...resumed.map((task) => task.workId)])], 'taskIds'));
        const decisionRows = new Map<string, DecisionRecord>();
        for (const rowId of [...new Set([id, ...(located.supersedesId ? [located.supersedesId] : [])])].sort()) {
          const retained = await ports.work.findDecision(rowId, { lock: true });
          if (retained) decisionRows.set(rowId, retained);
        }
        const current = decisionRows.get(id);
        if (!current) throw notFound('decision');
        if (current.version !== version) throw new VersionConflictError(current.version, await presentDecision(ports, current));
        if (current.status !== 'accepted' || current.decidedBy !== by.id || !current.decidedAt) throw new ConflictError('This decision is not accepted now', 'DECISION_NOT_ACCEPTED');
        if (Date.now() - current.decidedAt.getTime() > DECISION_UNDO_MS) throw new ConflictError('It was accepted too long ago to undo; propose a new decision to change direction', 'DECISION_UNDO_ENDED');
        const inUse = () => new ConflictError('Something rests on this acceptance now, so it stays accepted', 'DECISION_IN_USE');
        if (await ports.work.namedAsReplaced(id)) throw inUse();
        const earlier = current.supersedesId ? decisionRows.get(current.supersedesId) : undefined;
        if (current.supersedesId && (!earlier || earlier.status !== 'superseded' || earlier.supersededById !== id)) throw inUse();
        const tasks: { task: WorkRecord; blocker: string | null }[] = [];
        for (const entry of resumed) {
          const task = await ports.work.findWork(entry.workId, { lock: true });
          if (!task) continue;
          if (task.version !== entry.version || task.creationRevertedAt) throw inUse();
          tasks.push({ task, blocker: entry.blocker });
        }
        const scope = { workspaceId, projectId };
        if (earlier) {
          const restored = await ports.work.updateDecision(earlier.id, { status: 'accepted', supersededById: null, supersededAt: null });
          await ports.work.artifactUsed?.(scope, { kind: 'decision', id: restored.id, revision: `${restored.version}:${restored.status}` }, useFence);
        }
        const record = await ports.work.updateDecision(id, { status: 'proposed', decidedBy: null, decidedAt: null });
        await ports.work.artifactUsed?.(scope, { kind: 'decision', id: record.id, revision: `${record.version}:${record.status}` }, useFence);
        await useFence.mark(used);
        for (const { task, blocker } of tasks) {
          // The reason it waited with, as the acceptance kept it.
          const back = await ports.work.updateWork(task.id, { status: 'blocked', blocker, waitingFor: null, waitingOn: { kind: 'decision', id } }, by, undefined, { undoes: true });
          await ports.work.takeBackResumption(back, by, current.decidedAt);
          await ports.events.record(principal, workspaceId, 'project.work_updated.v1', projectId, { workId: task.id });
        }
        await ports.work.resumptions(id, { clear: true });
        const view = await presentDecision(ports, record);
        await ports.events.record(principal, workspaceId, 'project.decision_unaccepted.v1', projectId, { decisionId: id });
        return view;
      });
    },

    /**
     * Its proposer withdraws a proposal with Undo (#1424 L): a proposal reaches everyone at once, so Undo takes it back for everyone.
     * Only the person who proposed it, within {@link DECISION_UNDO_MS} of proposing it, while it is still proposed, unchanged (`If-Match`)
     * and nothing else names it; an agent's
     * proposal goes back only through its run's Undo. The decision, its own links, its notifications and the Inbox choices made on
     * it are gone, and one `project.decision_withdrawn.v1` tells the readers to refetch. Under the project's graph lock, as Accept
     * takes it, so a withdrawal and an acceptance serialize: the later one finds the decision decided (409) or gone (404).
     */
    async withdrawDecision(principal: Principal, decisionId: string, expected: number | undefined): Promise<void> {
      const by = actor(principal);
      const version = valid.expectedVersion(expected);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, 'decision', decisionId, 'write');
        const located = await ports.work.findDecision(id);
        if (!located) throw notFound('decision');
        if (by.kind !== 'human' || located.proposedBy.kind !== 'human' || located.proposedBy.id !== by.id)
          throw new ForbiddenError('Only the person who proposed it can take it back', 'DECISION_NOT_YOURS');
        await lockProjectGraphs(ports.work, [projectId]);
        const current = await ports.work.findDecision(id, { lock: true });
        if (!current) throw notFound('decision');
        if (current.version !== version) throw new VersionConflictError(current.version, await presentDecision(ports, current));
        if (current.status !== 'proposed') throw new ConflictError('This decision is no longer a proposal', 'DECISION_NOT_PROPOSED');
        if (Date.now() - current.createdAt.getTime() > DECISION_UNDO_MS) throw new ConflictError('It was proposed too long ago to take back; propose a new decision to change direction', 'DECISION_UNDO_ENDED');
        if (await ports.work.withdrawDecision(id) === 'used') throw new ConflictError('Something else names this decision now, so it stays', 'DECISION_IN_USE');
        await ports.events.record(principal, workspaceId, 'project.decision_withdrawn.v1', projectId, { decisionId: id });
      });
    },

    /** Connects a work item or decision to anything else in the project. */
    async createLink(principal: Principal, projectId: string, command: CreateObjectLinkCommand): Promise<ObjectLink> {
      const by = actor(principal);
      if (!command || typeof command !== 'object') throw new InvalidInputError('Link is required');
      const project = valid.id(projectId, 'projectId');
      const from = valid.ref(command.from, ['work', 'decision'], 'from') as { type: WorkObjectType; id: string };
      const to = valid.ref(command.to, valid.ANY_TYPES, 'to');
      if (from.type === to.type && from.id === to.id) throw new InvalidInputError('An object cannot link to itself');
      return uow.run(async (ports) => {
        const { workspaceId } = await ports.access.requireProject(principal, 'write', project, { lock: true });
        await requireTargets(ports, project, [from, to]);
        await lockProjectGraphs(ports.work, [project]);
        await requireTargets(ports, project, [from, to]);
        const useFence = await ports.work.lockPreparedTaskUse(await ports.work.taskUseTargets([from, to]));
        const inserted = await ports.work.insertLinks(linkRows({ workspaceId, projectId: project }, from, 'related', [to], by));
        const link = (await ports.work.links([from.id])).find((item) => item.fromId === from.id && item.role === 'related' && item.toId === to.id
          && (to.type !== 'material' || item.toVersion === to.version));
        if (!link) throw new Error('Link was not stored');
        if (inserted.length) await useFence.mark();
        const titles = await ports.work.titles(project, [from, to]);
        if (inserted.length) await ports.events.record(principal, workspaceId, 'project.link_created.v1', project, { from: from.id });
        return { id: link.id, projectId: project, role: link.role, from, to, fromTitle: titles.get(valid.refKey(from))?.title ?? '',
          toTitle: titles.get(valid.refKey(to))?.title ?? '', conversationId: titles.get(valid.refKey(to))?.conversationId ?? null,
          createdAt: iso(link.createdAt) };
      });
    },
  };
}
