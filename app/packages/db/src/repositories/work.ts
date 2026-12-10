import { and, asc, desc, eq, getTableColumns, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { ObjectRef, PrincipalRef, TaskListFilters } from '@flux/contracts';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';
import { referencedTaskIds } from './task-targets.js';
import { taskUseRows } from './task-use.js';
import { taskGraphRows } from './task-graph.js';
import { taskLabelRows } from './task-labels.js';
import { taskOrderRows } from './task-order.js';
import { ownedByActor, taskFilters, workRank } from './work-read-keys.js';
import { taskReminderRows } from './task-reminders.js';
import { readChecklist, type StoredChecklistItem } from '../checklist.js';
import { readRepeat } from '../repeat.js';
import { dayInZone, nextRepeatDay, sameRepeat, type TaskRepeat } from '@flux/contracts';
import { agentTaskRows } from './agent-tasks.js';
import { openField, openRows, openRow, sealFor, sealOf, sealRow, sealsOf, type FieldSeal } from '../sealing.js';

/**
 * Drizzle rows for work items, decisions and their links (issues #101, #46). They
 * satisfy the `WorkRepository` port of `packages/core/src/work/ports.ts` structurally (this
 * package does not depend on core) and make no access decisions: the core use cases ask the
 * access policy first, and list filters come from the policy's `visibleFilter`.
 */

type Actor = { kind: 'human' | 'agent'; id: string };
/** A task row with its owners (#1669), read in the same statement by {@link workColumns}. */
type WorkRow = typeof schema.projectWorkItems.$inferSelect & { owners: Actor[] };
type DecisionRow = typeof schema.projectDecisions.$inferSelect;
type LinkRow = typeof schema.projectObjectLinks.$inferSelect;
type Ref = { type: 'message' | 'thought' | 'work' | 'decision' | 'doc' | 'sketch'; id: string } | { type: 'material'; id: string; version: number };
type Window = { limit: number; offset: number };
type NoticeReach = { since: Date | null; most: number };
/**
 * The window of a first page that reaches back to `since` (#1429): the `within` announcements at or after it and the first one before it
 * (or all `total` when `since` is null), never fewer than the window's limit and never more than `most`.
 */
function reached(window: Window, reach: NoticeReach | undefined, total: number, within: number): Window {
  if (!reach || window.offset !== 0) return window;
  return { offset: 0, limit: Math.min(reach.most, Math.max(window.limit, reach.since === null ? total : within + 1)) };
}

const w = schema.projectWorkItems;
const d = schema.projectDecisions;
const l = schema.projectObjectLinks;
const o = schema.projectWorkOwners;

/**
 * A task's owners in the order they were added (#1669, C-76), as one value of the row that reads the task: no second round trip. The task
 * table is named in full, never aliased, where this is selected.
 */
export const ownersOfRow = sql<Actor[]>`(SELECT coalesce(jsonb_agg(CASE WHEN wo.user_id IS NOT NULL THEN jsonb_build_object('kind', 'human', 'id', wo.user_id)
  ELSE jsonb_build_object('kind', 'agent', 'id', wo.agent_id) END ORDER BY wo.position), '[]'::jsonb)
  FROM project_work_owners wo WHERE wo.work_id = "project_work_items"."id")`;
/** Every column of a task and its owners: what {@link toWorkRecord} reads. */
export const workColumns = { ...getTableColumns(w), owners: ownersOfRow };
/** People and agents keyed the one way, for comparing lists of owners. */
const actorKey = (actor: Actor) => `${actor.kind}:${actor.id}`;

export function toWorkRecord(row: WorkRow) {
  return {
    id: row.id, workspaceId: row.workspaceId, projectId: row.projectId, number: row.number, title: row.title, outcome: row.outcome,
    status: row.status, blocker: row.blocker,
    waitingFor: row.waitingForUserId ? { kind: 'human' as const, id: row.waitingForUserId } : null,
    waitingOn: row.waitingForDecisionId ? { kind: 'decision' as const, id: row.waitingForDecisionId }
      : row.waitingForWorkId ? { kind: 'task' as const, id: row.waitingForWorkId } : null,
    dropped: row.dropped, cameOfIt: row.cameOfIt,
    dueOn: row.dueOn, repeat: readRepeat(row.repeat), repeatsFrom: row.repeatsFrom,
    creationOrigin: row.creationOrigin, creationBaselineVersion: row.creationBaselineVersion, firstPersistedUseAt: row.firstPersistedUseAt,
    creationRevertedAt: row.creationRevertedAt, creationReversionNoticeId: row.creationReversionNoticeId,
    creationRevertedBy: row.creationRevertedByKind && row.creationRevertedById ? { kind: row.creationRevertedByKind, id: row.creationRevertedById } : null,
    owners: row.owners.map((owner) => ({ kind: owner.kind, id: owner.id })),
    checklist: readChecklist(row.id, row.criteria),
    priority: row.priority,
    createdBy: { kind: row.createdByKind, id: row.createdById }, version: row.version, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

export function toDecisionRecord(row: DecisionRow) {
  return {
    id: row.id, workspaceId: row.workspaceId, projectId: row.projectId, title: row.title, rationale: row.rationale, status: row.status,
    proposedBy: { kind: row.proposedByKind, id: row.proposedById }, decidedBy: row.decidedBy, decidedAt: row.decidedAt,
    supersedesId: row.supersedesId, supersededById: row.supersededById, supersededAt: row.supersededAt,
    version: row.version, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function toLinkRecord(row: LinkRow) {
  return { id: row.id, projectId: row.projectId, role: row.role, fromType: row.fromType, fromId: row.fromId, toType: row.toType, toId: row.toId, toVersion: row.toVersion, createdAt: row.createdAt };
}

/** A message's opening words: its first line, at most 120 characters. */
function excerpt(body: string) {
  const line = body.trim().split('\n', 1)[0] ?? '';
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** Sketches shared with the project; a private sketch's thoughts are never linkable to project work. */
function projectSketch(projectId: string) {
  return and(eq(schema.sketches.projectId, projectId), eq(schema.sketches.scope, 'project'));
}

/** Who a change of owners adds and removes (#1669), each in the order of its list. */
function ownersChange(before: readonly Actor[], after: readonly Actor[]) {
  const was = new Set(before.map(actorKey)); const now = new Set(after.map(actorKey));
  return { added: after.filter((owner) => !was.has(actorKey(owner))), removed: before.filter((owner) => !now.has(actorKey(owner))) };
}

/**
 * Writes a task's owners as `next` (#1669): the ones it no longer has go, the new ones come after the rest in `next`'s order, and the ones it
 * keeps keep their place. The caller holds the task row.
 */
async function writeOwners(db: DbExecutor, work: { id: string; workspaceId: string; projectId: string }, before: readonly Actor[], next: readonly Actor[]) {
  const { added, removed } = ownersChange(before, next);
  for (const owner of removed)
    await db.delete(o).where(and(eq(o.workId, work.id), owner.kind === 'human' ? eq(o.userId, owner.id) : eq(o.agentId, owner.id)));
  if (!added.length) return;
  const [last] = await db.select({ position: sql<number | null>`max(${o.position})` }).from(o).where(eq(o.workId, work.id));
  const start = (last?.position ?? -1) + 1;
  await db.insert(o).values(added.map((owner, index) => ({ workspaceId: work.workspaceId, projectId: work.projectId, workId: work.id, position: start + index,
    userId: owner.kind === 'human' ? owner.id : null, agentId: owner.kind === 'agent' ? owner.id : null })));
}

type ActivityRow = typeof schema.projectTaskActivity.$inferSelect;
type LabelEntry = { id: string; name: string; colour: typeof schema.projectLabels.$inferSelect['colour'] };

type ActivityEntry = { kind: ActivityRow['kind']; detail: Record<string, unknown> };
type ActivityVia = 'github_rule' | 'agent_rule' | 'agent_unable' | 'agent_stopped' | 'agent_deleted' | 'wait_resolved';
/** The kinds an Undo can take back when its change is the line's reverse (`from` and `to` that mirror each other). */
const TAKEN_BACK = new Set<ActivityRow['kind']>(['status', 'owner', 'due', 'title', 'priority']);

/** What one change of a task's checklist did to each item, one entry for every item that differs (C-89): added, ticked, unticked, changed, removed. */
function checklistEntries(before: readonly StoredChecklistItem[], after: readonly StoredChecklistItem[]): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  const was = new Map(before.map((item) => [item.id, item]));
  const now = new Set(after.map((item) => item.id));
  for (const item of after) {
    const earlier = was.get(item.id);
    if (!earlier) entries.push({ kind: 'checklist', detail: { change: 'added', itemId: item.id, text: item.text } });
    else if (earlier.text !== item.text) entries.push({ kind: 'checklist', detail: { change: 'changed', itemId: item.id, text: item.text, from: earlier.text } });
    if (earlier && earlier.done !== item.done) entries.push({ kind: 'checklist', detail: { change: item.done ? 'ticked' : 'unticked', itemId: item.id, text: item.text } });
  }
  for (const item of before) if (!now.has(item.id)) entries.push({ kind: 'checklist', detail: { change: 'removed', itemId: item.id, text: item.text } });
  return entries;
}

/** One entry for each of status, owner, due date, title, description, priority and checklist item that differs between the task before and after a change (#488). */
async function recordTaskActivity(db: DbExecutor, before: ReturnType<typeof toWorkRecord> | null, after: ReturnType<typeof toWorkRecord>, by: Actor, via?: ActivityVia, undoes = false) {
  if (!before) return;
  const entries: ActivityEntry[] = [];
  if (before.status !== after.status) {
    // What a move into Blocked said: the reason and the person waited for; nothing for any other state.
    const blocked = after.status === 'blocked';
    entries.push({ kind: 'status', detail: { from: before.status, to: after.status, blocker: blocked ? after.blocker : null, waitingForUserId: blocked ? after.waitingFor?.id ?? null : null,
      waitingOn: blocked ? await waitingLabel(db, after.waitingOn) : null, dropped: after.status === 'done' && after.dropped,
      // The reason it had as it leaves Blocked, so the Inbox's Undo of a Done puts that one back (personas-33); never shown.
      ...(before.status === 'blocked' && !blocked && before.blocker ? { wasBlocker: before.blocker } : {}) } });
  }
  const owners = ownersChange(before.owners, after.owners);
  if (owners.added.length || owners.removed.length) entries.push({ kind: 'owner', detail: owners });
  if (before.dueOn !== after.dueOn) entries.push({ kind: 'due', detail: { from: before.dueOn, to: after.dueOn } });
  if (before.title !== after.title) entries.push({ kind: 'title', detail: { from: before.title, to: after.title } });
  // That it changed, never the text: a description is long, and an encrypted space stores nothing more than before (C-81).
  if (before.outcome !== after.outcome) entries.push({ kind: 'description', detail: {} });
  if (before.priority !== after.priority) entries.push({ kind: 'priority', detail: { from: before.priority, to: after.priority } });
  if (!sameRepeat(before.repeat, after.repeat)) entries.push({ kind: 'repeat', detail: { from: before.repeat, to: after.repeat } });
  entries.push(...checklistEntries(before.checklist, after.checklist));
  await writeActivity(db, after, entries, by, via, undoes);
}

/** Keeps the entries of one change of a task (#488), sealed in an encrypted space, in the caller's transaction. */
async function writeActivity(db: DbExecutor, task: { id: string; workspaceId: string; projectId: string }, entries: readonly ActivityEntry[], by: Actor, via?: ActivityVia, undoes = false) {
  const seal = entries.length ? await sealOf(db, task.workspaceId, { write: true }) : null;
  for (const entry of entries) {
    // An Undo takes back the task's latest line of that kind when it is the change it undoes, by the same hand, as the conversation does with
    // its moves (personas-28): the change came to nothing, so the history keeps no "marked it done" and "marked it to do" for it.
    if (undoes && TAKEN_BACK.has(entry.kind) && await tookBack(db, task.id, entry, by)) continue;
    const id = randomUUID();
    const detail = sealRow('project_task_activity', { id, detail: via ? { ...entry.detail, automation: via } : entry.detail }, seal!).detail;
    // clock_timestamp() (not the transaction's now()) keeps entries of one change in order and entries of changes that wait
    // for the same task row in the order they committed.
    await db.insert(schema.projectTaskActivity).values({ id, workspaceId: task.workspaceId, projectId: task.projectId, workId: task.id,
      kind: entry.kind, actorKind: by.kind, actorId: by.id, detail, createdAt: sql`clock_timestamp()` });
  }
}

/**
 * A change of a task's "Part of" (C-81, C-89 (6)): the subtask's history says what it was part of and what it is now, the history of the task
 * it left says it took it out and the history of the task it joined says it added it. Ids only; the number and title are read with the line.
 */
async function recordParentChange(db: DbExecutor, scope: { workspaceId: string; projectId: string }, taskId: string, from: string | null, to: string | null, by: Actor) {
  if (from === to) return;
  await writeActivity(db, { id: taskId, ...scope }, [{ kind: 'parent', detail: { from, to } }], by);
  if (from) await writeActivity(db, { id: from, ...scope }, [{ kind: 'subtask', detail: { change: 'removed', taskId } }], by);
  if (to) await writeActivity(db, { id: to, ...scope }, [{ kind: 'subtask', detail: { change: 'added', taskId } }], by);
}

/** Removes the task's latest activity line of `entry`'s kind when it is by `by` and went from what `entry` goes to, to what it comes from. */
async function tookBack(db: DbExecutor, workId: string, entry: { kind: ActivityRow['kind']; detail: Record<string, unknown> }, by: Actor): Promise<boolean> {
  const a = schema.projectTaskActivity;
  const [latest] = await openRows(db, 'project_task_activity', await db.select().from(a).where(and(eq(a.workId, workId), eq(a.kind, entry.kind)))
    .orderBy(desc(a.createdAt), desc(a.id)).limit(1));
  if (!latest || latest.actorKind !== by.kind || latest.actorId !== by.id) return false;
  const same = (one: unknown, other: unknown) => JSON.stringify(one ?? null) === JSON.stringify(other ?? null);
  if (entry.kind === 'owner') {
    // A change of owners undone adds back whom it removed and removes whom it added.
    const was = ownerDetail(latest.detail);
    const keys = (list: readonly Actor[]) => list.map(actorKey).sort();
    const now = entry.detail as { added: Actor[]; removed: Actor[] };
    if (!same(keys(was.added), keys(now.removed)) || !same(keys(was.removed), keys(now.added))) return false;
  } else {
    const was = latest.detail as { from?: unknown; to?: unknown };
    if (!same(was.from, entry.detail.to) || !same(was.to, entry.detail.from)) return false;
  }
  await db.delete(a).where(eq(a.id, latest.id));
  return true;
}

/** What a blocked task waits for besides a person, as the activity line says it: "the decision Use LoRa" or "#7" (#868). */
async function waitingLabel(db: DbExecutor, on: { kind: 'decision' | 'task'; id: string } | null): Promise<string | null> {
  if (!on) return null;
  if (on.kind === 'task') {
    const [task] = await db.select({ number: w.number }).from(w).where(eq(w.id, on.id));
    return task ? `#${task.number}` : null;
  }
  const decision = await opened(db, 'project_decisions', (await db.select().from(d).where(eq(d.id, on.id)))[0]);
  return decision ? `the decision ${decision.title}` : null;
}

/**
 * Who a history line of a change of owners added and removed (#1669). A line of a sealed space written before migration 0121 could not be
 * converted by it (the database cannot open it): its one `from` and `to` are read as one removed and one added, as 0121 converts a plain line.
 */
function ownerDetail(detail: unknown): { added: Actor[]; removed: Actor[] } {
  const value = detail as { added?: Actor[]; removed?: Actor[]; from?: Actor | null; to?: Actor | null };
  const actor = (who: Actor) => ({ kind: who.kind, id: who.id });
  if (Array.isArray(value.added) || Array.isArray(value.removed)) return { added: (value.added ?? []).map(actor), removed: (value.removed ?? []).map(actor) };
  return { added: value.to ? [actor(value.to)] : [], removed: value.from ? [actor(value.from)] : [] };
}

function toActivityRecord(row: ActivityRow, position: string) {
  const detail = row.detail as { from: unknown; to: unknown; blocker?: string | null; waitingForUserId?: string | null; waitingOn?: string | null; dropped?: boolean; automation?: 'github_rule' | 'agent_rule' | 'agent_unable' | 'agent_stopped' | 'agent_deleted' | 'wait_resolved' };
  const common = { id: row.id, workId: row.workId, at: row.createdAt, position, by: { kind: row.actorKind, id: row.actorId } as Actor, automation: detail.automation ?? null };
  switch (row.kind) {
    case 'status': return { ...common, kind: 'status' as const, from: detail.from as WorkRow['status'], to: detail.to as WorkRow['status'], blocker: detail.blocker ?? null, waitingForUserId: detail.waitingForUserId ?? null, waitingOn: detail.waitingOn ?? null, dropped: detail.dropped === true };
    case 'owner': return { ...common, kind: 'owner' as const, ...ownerDetail(row.detail) };
    case 'due': return { ...common, kind: 'due' as const, from: detail.from as string | null, to: detail.to as string | null };
    case 'title': return { ...common, kind: 'title' as const, from: detail.from as string, to: detail.to as string };
    case 'description': return { ...common, kind: 'description' as const };
    case 'priority': return { ...common, kind: 'priority' as const, from: detail.from as WorkRow['priority'], to: detail.to as WorkRow['priority'] };
    case 'repeat': return { ...common, kind: 'repeat' as const, from: readRepeat(detail.from), to: readRepeat(detail.to) };
    case 'labels': { const labels = row.detail as { added?: LabelEntry[]; removed?: LabelEntry[] };
      return { ...common, kind: 'labels' as const, added: labels.added ?? [], removed: labels.removed ?? [] }; }
    case 'checklist': { const item = row.detail as { change: 'added' | 'ticked' | 'unticked' | 'changed' | 'removed'; itemId: string; text: string; from?: string };
      return { ...common, kind: 'checklist' as const, change: item.change, itemId: item.itemId, text: item.text, ...(item.from !== undefined ? { from: item.from } : {}) }; }
    // The tasks of a "Part of" line are ids: their number and title are read when the history is (C-89 (6)).
    case 'parent': return { ...common, kind: 'parent' as const, from: (row.detail as { from?: string | null }).from ?? null, to: (row.detail as { to?: string | null }).to ?? null };
    case 'subtask': { const line = row.detail as { change: 'added' | 'removed'; taskId: string }; return { ...common, kind: 'subtask' as const, change: line.change, taskId: line.taskId }; }
  }
}

/** A task row opened (F-030); the same object for a plain workspace. */
async function openedWork<Row extends WorkRow>(db: DbExecutor, row: Row): Promise<Row> {
  const seal = await sealOf(db, row.workspaceId, { write: false });
  return seal.sealed ? openRow('project_work_items', row, seal) : row;
}
/** Several rows opened with one lookup of each workspace's seal. */
async function openedWorks(db: DbExecutor, rows: WorkRow[]): Promise<WorkRow[]> {
  const seals = new Map<string, Awaited<ReturnType<typeof sealOf>>>();
  const opened: WorkRow[] = [];
  for (const row of rows) {
    const seal = seals.get(row.workspaceId) ?? await sealOf(db, row.workspaceId, { write: false });
    seals.set(row.workspaceId, seal);
    opened.push(seal.sealed ? openRow('project_work_items', row, seal) : row);
  }
  return opened;
}
/** The opened row of a task in a sealed workspace, or null for a plain one (whose baseline stays in SQL as before). */
async function sealedWork(db: DbExecutor, id: string): Promise<WorkRow | null> {
  const [row] = await db.select(workColumns).from(w).where(eq(w.id, id));
  if (!row) return null;
  const seal = await sealOf(db, row.workspaceId, { write: false });
  return seal.sealed ? openRow('project_work_items', row, seal) : null;
}
/**
 * The creation baseline as `jsonb_build_object` builds it (keys and values; timestamps as PostgreSQL's ISO text). Owners are not in it (#1669):
 * a change of them changes the version, which an Undo of the creation compares first.
 */
const BASELINE_KEYS = ['title', 'outcome', 'status', 'blocker', 'criteria'] as const;
function baselineOf(row: WorkRow) {
  return { title: row.title, outcome: row.outcome, status: row.status, blocker: row.blocker, criteria: readChecklist(row.id, row.criteria) };
}
const canonical = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
/** Whether an opened sealed task still equals its opened baseline (the application's form of the SQL comparison). */
function baselineMatches(row: WorkRow): boolean {
  if (row.creationBaseline === null || typeof row.creationBaseline !== 'object') return false;
  // A sealed baseline written before 0121 still holds the owner, which that migration could not remove (it cannot open it): only the
  // keys a baseline has now are compared.
  const stored = row.creationBaseline as Record<string, unknown>;
  // A baseline of an encrypted space written before 0122 holds its checklist as statements: read as items with the same ids, as the row is.
  const earlier: Record<string, unknown> = { ...stored, criteria: readChecklist(row.id, stored.criteria) };
  return canonical(Object.fromEntries(BASELINE_KEYS.map((key) => [key, earlier[key]]))) === canonical(baselineOf(row));
}

const TABLE_NAMES = new Map<unknown, string>([[w, 'project_work_items'], [d, 'project_decisions']]);

async function paged<Row, T>(db: DbExecutor, table: typeof w | typeof d, where: SQL, window: Window, map: (row: Row) => T, inColumnOrder = false) {
  const [counted] = await db.select({ total: sql<number>`count(*)::int` }).from(table).where(where);
  const found: { workspaceId: string }[] = table === w
    ? await db.select(workColumns).from(w).where(where).orderBy(...(inColumnOrder ? [workRank, sql`${w.orderKey} COLLATE "C"`, w.id] : [desc(w.createdAt), desc(w.id)]))
      .limit(window.limit).offset(window.offset)
    : await db.select().from(d).where(where).orderBy(desc(d.createdAt), desc(d.id)).limit(window.limit).offset(window.offset);
  const rows = await openRows(db, TABLE_NAMES.get(table)!, found);
  return { items: (rows as Row[]).map(map), total: counted?.total ?? 0 };
}

/** One opened row of a sealed table (F-030): the row as stored in a plain workspace. */
const opened = async <T extends { workspaceId: string }>(db: DbExecutor, table: string, row: T | undefined) =>
  (row ? openRow(table, row, await sealOf(db, row.workspaceId, { write: false })) : row);
const projectSeal = async (db: DbExecutor, projectId: string): Promise<FieldSeal | null> => {
  const [row] = await db.select({ workspaceId: schema.projects.workspaceId }).from(schema.projects).where(eq(schema.projects.id, projectId));
  return row ? sealOf(db, row.workspaceId, { write: false }) : null;
};

/**
 * The names of `refs`, and which of the people are no longer in the company of `workspaceId` (left or removed, and not back; the same
 * rule as `formerMembers`) as `human:<id>` keys, read in the same statement as their names, so a read that names a task's owner pays no
 * extra round trip for saying "(removed)" (personas-33).
 */
async function namesIn(db: DbExecutor, refs: Actor[], workspaceId: string | null) {
  const names = new Map<string, string>();
  const gone = new Set<string>();
  const users = [...new Set(refs.filter((ref) => ref.kind === 'human').map((ref) => ref.id))];
  const agents = [...new Set(refs.filter((ref) => ref.kind === 'agent').map((ref) => ref.id))];
  if (users.length) {
    const u = schema.authUsers;
    // The outer row's id written out in full: a column inside a selected expression is rendered bare ("id"), which in the subquery would be
    // the workspace's own id.
    const removed = workspaceId ? sql<boolean>`EXISTS (SELECT 1 FROM workspaces w JOIN workspace_removed_people r ON r.workspace_id = coalesce(w.company_workspace_id, w.id)
      WHERE w.id = ${workspaceId}::uuid AND r.user_id = "auth_users"."id")` : sql<boolean>`false`;
    for (const row of await db.select({ id: u.id, name: u.name, removed }).from(u).where(inArray(u.id, users))) {
      names.set(`human:${row.id}`, row.name);
      if (row.removed) gone.add(`human:${row.id}`);
    }
  }
  if (agents.length) {
    for (const row of await db.select({ id: schema.agents.id, name: schema.agents.name }).from(schema.agents).where(inArray(schema.agents.id, agents)))
      names.set(`agent:${row.id}`, row.name);
  }
  return { names, gone };
}

/** A task one of whose owners is the person or one of their own agents (#865, #1669): "Mine" and My tasks. */
function ownedBy(userId: string) {
  return sql`EXISTS (SELECT 1 FROM ${o} WHERE ${o.workId} = ${w.id} AND (${o.userId} = ${userId}
    OR ${o.agentId} IN (SELECT ${schema.agents.id} FROM ${schema.agents} WHERE ${schema.agents.ownerUserId} = ${userId})))`;
}

export function workRows(db: DbExecutor) {
  return {
    ...taskGraphRows(db),
    ...taskLabelRows(db),
    ...taskOrderRows(db),
    reminderAt: (userId: string, workId: string) => taskReminderRows(db).find(userId, workId),
    putReminder: (scope: { workspaceId: string; projectId: string }, userId: string, workId: string, at: Date) => taskReminderRows(db).put(scope, userId, workId, at),
    removeReminder: (userId: string, workId: string) => taskReminderRows(db).remove(userId, workId),
    taskUseTargets: (refs: readonly { type: string; id: string }[]) => referencedTaskIds(db, refs),
    prepareTaskUse: taskUseRows(db).prepare,
    lockPreparedTaskUse: taskUseRows(db).lockPrepared,
    async creatorAgentOwner(agentId: string, options: { lock?: boolean } = {}) {
      const query = db.select({ ownerId: schema.agents.ownerUserId }).from(schema.agents).where(eq(schema.agents.id, agentId));
      const [row] = options.lock ? await query.for('share') : await query;
      return row?.ownerId ?? null;
    },
    async creationBaselineMatches(workId: string) {
      const sealedRow = await sealedWork(db, workId);
      if (sealedRow) return baselineMatches(sealedRow);
      const [row] = await db.select({ matches: sql<boolean>`${w.creationBaseline} = jsonb_build_object(
        'title', ${w.title}, 'outcome', ${w.outcome}, 'status', ${w.status}, 'blocker', ${w.blocker},
        'criteria', ${w.criteria})` }).from(w).where(eq(w.id, workId));
      return row?.matches === true;
    },
    async recordCreationBaseline(work: ReturnType<typeof toWorkRecord>) {
      const origin = work.createdBy.kind === 'agent' ? 'native_agent' as const : 'human' as const;
      const sealedRow = await sealedWork(db, work.id);
      if (sealedRow) {
        // F-030: the baseline of a sealed task is built from the opened row in the application and sealed, never in SQL.
        const seal = await sealOf(db, work.workspaceId, { write: true });
        await db.update(w).set({ creationOrigin: origin, creationBaselineVersion: work.version,
          creationBaseline: sealRow('project_work_items', { id: work.id, creationBaseline: baselineOf(sealedRow) }, seal).creationBaseline })
          .where(and(eq(w.id, work.id), isNull(w.creationBaselineVersion)));
        return;
      }
      await db.update(w).set({ creationOrigin: origin,
        creationBaselineVersion: work.version, creationBaseline: sql`jsonb_build_object(
          'title', ${w.title}, 'outcome', ${w.outcome}, 'status', ${w.status}, 'blocker', ${w.blocker},
          'criteria', ${w.criteria})` }).where(and(eq(w.id, work.id), isNull(w.creationBaselineVersion)));
    },
    /** #238: the facts a reader's Undo eligibility is decided from, in one read; no lock and no use mark. */
    async creationUndoFacts(workId: string) {
      const dependencies = schema.projectTaskDependencies;
      const [row] = await db.select({ work: workColumns,
        baselineMatches: sql<boolean>`COALESCE(${w.creationBaseline} = jsonb_build_object(
          'title', ${w.title}, 'outcome', ${w.outcome}, 'status', ${w.status}, 'blocker', ${w.blocker},
          'criteria', ${w.criteria}), false)`,
        prerequisites: sql<number>`(SELECT count(*)::int FROM ${dependencies} WHERE ${dependencies.taskId} = ${w.id})`,
        creatorAgentOwnerUserId: sql<string | null>`(SELECT ${schema.agents.ownerUserId} FROM ${schema.agents}
          WHERE ${w.createdByKind} = 'agent' AND ${schema.agents.id}::text = ${w.createdById})` }).from(w).where(eq(w.id, workId));
      if (!row) return null;
      const opened = await openedWork(db, row.work);
      if (opened !== row.work) row.baselineMatches = baselineMatches(opened);
      const record = toWorkRecord(opened);
      return { reverted: !!record.creationRevertedAt, origin: record.creationOrigin, baselineVersion: record.creationBaselineVersion,
        version: record.version, used: !!record.firstPersistedUseAt, baselineMatches: row.baselineMatches, prerequisites: Number(row.prerequisites),
        createdBy: record.createdBy, owners: record.owners, creatorAgentOwnerUserId: record.creationOrigin === 'native_agent' ? row.creatorAgentOwnerUserId : null };
    },
    async creationUndoReceipt(projectId: string, by: Actor, commandId: string) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`task-creation-undo:${projectId}:${by.kind}:${by.id}:${commandId}`}))`);
      const n = schema.taskCreationUndoReceipts;
      const [row] = await db.select().from(n).where(and(eq(n.projectId, projectId), eq(n.actorKind, by.kind), eq(n.actorId, by.id), eq(n.clientCommandId, commandId)));
      if (!row) return null;
      const opened = openRow('task_creation_undo_receipts', row, await sealOf(db, row.workspaceId, { write: false }));
      return { workId: opened.workId, fingerprint: opened.requestFingerprint, noticeId: opened.noticeId };
    },
    async revertCreation(work: ReturnType<typeof toWorkRecord>, by: Actor, commandId: string, fingerprint: string) {
      const noticeId = randomUUID();
      const now = new Date();
      const [updated] = await db.update(w).set({ creationRevertedAt: now, creationRevertedByKind: by.kind, creationRevertedById: by.id,
        creationReversionNoticeId: noticeId, version: sql`${w.version} + 1`, updatedAt: now }).where(eq(w.id, work.id)).returning();
      // A subtask taken back is no longer part of its parent: the parent's history says so (C-89 (6)).
      const [part] = await db.select({ parent: l.toId }).from(l).where(and(eq(l.fromType, 'work'), eq(l.fromId, work.id), eq(l.role, 'part_of'), eq(l.toType, 'work'))).limit(1);
      if (part) await writeActivity(db, { id: part.parent, workspaceId: work.workspaceId, projectId: work.projectId }, [{ kind: 'subtask', detail: { change: 'removed', taskId: work.id } }], by);
      await db.insert(schema.projectTaskNotices).values({ id: noticeId, workspaceId: work.workspaceId, projectId: work.projectId,
        workId: work.id, kind: 'task.creation_reverted', createdByKind: by.kind, createdById: by.id, sources: [], createdAt: now });
      await db.insert(schema.taskCreationUndoReceipts).values(await sealFor(db, 'task_creation_undo_receipts', work.workspaceId, { workspaceId: work.workspaceId,
        projectId: work.projectId, actorKind: by.kind, actorId: by.id, clientCommandId: commandId, requestFingerprint: fingerprint, workId: work.id, noticeId }));
      return { work: toWorkRecord(await openedWork(db, { ...updated!, owners: work.owners })), noticeId };
    },
    async locate(type: 'work' | 'decision', id: string) {
      const table = type === 'work' ? w : d;
      const [row] = await db.select({ projectId: table.projectId }).from(table).where(eq(table.id, id));
      return row ?? null;
    },

    listWork: (projectId: string, window: Window) => paged(db, w, and(eq(w.projectId, projectId), isNull(w.creationRevertedAt))!, window, toWorkRecord),
    /** The tasks of a space the toolbar's filters keep, in the order of its columns (C-93, #1756): the same predicates the Tasks tab reads with. */
    listTasks: (projectId: string, window: Window, read: { actor: PrincipalRef; filters: TaskListFilters }) => {
      const { mine, priorities, labelIds, people, due, today } = read.filters;
      const selection = { purpose: 'tasks' as const, group: 'all' as const, mine: !!mine, workOnly: true, priorities, labelIds, people, due, today };
      return paged(db, w, and(eq(w.projectId, projectId), isNull(w.creationRevertedAt), sql`(${ownedByActor(read.actor, selection.mine)})`, sql`(${taskFilters(selection)})`)!, window, toWorkRecord, true);
    },
    listDecisions: (projectId: string, window: Window) => paged(db, d, eq(d.projectId, projectId), window, toDecisionRecord),

    /** Blocked work that concerns `userId` (#550): theirs, waiting for them, or held by an agent they own. */
    async listBlockedFor(workspaceId: string, userId: string, visibleProjects: SQL, window: Window) {
      const where = and(
        eq(w.workspaceId, workspaceId), eq(w.status, 'blocked'), isNull(w.creationRevertedAt),
        or(ownedBy(userId), eq(w.waitingForUserId, userId)),
        sql`${w.projectId} IN (SELECT ${schema.projects.id} FROM ${schema.projects} WHERE ${visibleProjects})`,
      )!;
      return paged(db, w, where, window, toWorkRecord);
    },

    /** The blocked tasks that wait for this decision or task (#868), ascending by id; the caller holds the project's graph lock. */
    async waiters(target: { kind: 'decision' | 'task'; id: string }) {
      const rows = await db.select({ id: w.id }).from(w)
        // A task whose creation was undone is read-only history and waits for nothing: it must not hold what it waited for (#868).
        .where(and(eq(w.status, 'blocked'), isNull(w.creationRevertedAt), eq(target.kind === 'decision' ? w.waitingForDecisionId : w.waitingForWorkId, target.id))).orderBy(asc(w.id));
      return rows.map((row) => row.id);
    },
    /**
     * Whether `start` waits, however far round, for `target`: the chain of tasks each one waits for (#868), followed in one recursive query that
     * ends at a loop (`UNION` drops repeats). A task whose creation was undone holds nothing, so it is not part of a chain.
     */
    async waitsFor(start: string, target: string) {
      const result = await db.execute(sql`WITH RECURSIVE chain(id) AS (
          SELECT waiting_for_work_id FROM project_work_items WHERE id = ${start}::uuid AND waiting_for_work_id IS NOT NULL AND creation_reverted_at IS NULL
          UNION
          SELECT w.waiting_for_work_id FROM project_work_items w JOIN chain c ON w.id = c.id
            WHERE w.waiting_for_work_id IS NOT NULL AND w.creation_reverted_at IS NULL
        ) SELECT EXISTS (SELECT 1 FROM chain WHERE id = ${target}::uuid) AS found`);
      return (result.rows[0] as { found: boolean } | undefined)?.found === true;
    },
    /** What a task or a row names it waits for, by `kind:id`: a decision's title, a task's number and title (#868). */
    async waitingTargets(refs: readonly { kind: 'decision' | 'task'; id: string }[]) {
      const found = new Map<string, { kind: 'decision'; id: string; title: string } | { kind: 'task'; id: string; number: number; title: string }>();
      const tasks = [...new Set(refs.filter((ref) => ref.kind === 'task').map((ref) => ref.id))];
      const decisions = [...new Set(refs.filter((ref) => ref.kind === 'decision').map((ref) => ref.id))];
      for (const row of await openedWorks(db, tasks.length ? await db.select(workColumns).from(w).where(inArray(w.id, tasks)) : []))
        found.set(`task:${row.id}`, { kind: 'task', id: row.id, number: row.number, title: row.title });
      for (const row of await openRows(db, 'project_decisions', decisions.length ? await db.select().from(d).where(inArray(d.id, decisions)) : []))
        found.set(`decision:${row.id}`, { kind: 'decision', id: row.id, title: row.title });
      return found;
    },

    /** Unfinished work of `owner` in projects matching `visibleProjects` (a condition over `projects`). */
    async listAssigned(workspaceId: string, owner: Actor, visibleProjects: SQL, window: Window) {
      // F-030 (AC-6): a locked encrypted workspace answers 423 even when nothing is assigned.
      await sealOf(db, workspaceId, { write: false });
      // A person's tasks include those owned by their own agents (#865).
      const where = and(
        eq(w.workspaceId, workspaceId),
        owner.kind === 'human' ? ownedBy(owner.id)
          : sql`EXISTS (SELECT 1 FROM ${o} WHERE ${o.workId} = ${w.id} AND ${o.agentId} = ${owner.id}::uuid)`,
        isNull(w.creationRevertedAt), notInArray(w.status, ['done']),
        sql`${w.projectId} IN (SELECT ${schema.projects.id} FROM ${schema.projects} WHERE ${visibleProjects})`,
      )!;
      return paged(db, w, where, window, toWorkRecord);
    },

    /** Unfinished work `creator` made for another person (#1519): created by them, with a person among its owners who is not them (#1669), in projects matching `visibleProjects`. */
    async listGiven(workspaceId: string, creator: Actor, visibleProjects: SQL, window: Window) {
      await sealOf(db, workspaceId, { write: false });
      const where = and(
        eq(w.workspaceId, workspaceId), eq(w.createdByKind, creator.kind), eq(w.createdById, creator.id),
        sql`EXISTS (SELECT 1 FROM ${o} WHERE ${o.workId} = ${w.id} AND ${o.userId} IS NOT NULL AND ${o.userId} <> ${creator.id})`,
        isNull(w.creationRevertedAt), notInArray(w.status, ['done']),
        sql`${w.projectId} IN (SELECT ${schema.projects.id} FROM ${schema.projects} WHERE ${visibleProjects})`,
      )!;
      return paged(db, w, where, window, toWorkRecord);
    },

    async findWork(id: string, options: { lock?: boolean } = {}) {
      // Locked by a statement of its own, and read by the next (#1669): a statement that waits for the lock gets the task row as it is now
      // but the owners rows as they were when it began, so a change of owners that committed meanwhile would be missing from the list.
      if (options.lock) await db.select({ id: w.id }).from(w).where(eq(w.id, id)).for('update');
      const [row] = await db.select(workColumns).from(w).where(eq(w.id, id));
      return row ? toWorkRecord(await openedWork(db, row)) : null;
    },
    async findWorks(ids: readonly string[]) {
      const unique = [...new Set(ids)];
      if (!unique.length) return new Map<string, ReturnType<typeof toWorkRecord>>();
      const rows = await openedWorks(db, await db.select(workColumns).from(w).where(inArray(w.id, unique)));
      return new Map(rows.map((row) => [row.id, toWorkRecord(row)]));
    },
    async insertWork(work: { id: string; workspaceId: string; projectId: string; title: string; outcome: string; status: WorkRow['status']; blocker: string | null; waitingFor?: Actor | null; waitingOn?: { kind: 'decision' | 'task'; id: string } | null; dueOn?: string | null; owners: readonly Actor[]; createdBy: Actor; checklist?: StoredChecklistItem[]; priority?: WorkRow['priority']; repeat?: TaskRepeat | null; repeatsFrom?: string | null; clientCommandId?: string; requestFingerprint?: string },
      options: { startAgents?: boolean } = {}) {
      const [row] = await db.insert(w).values(await sealFor(db, 'project_work_items', work.workspaceId, {
        id: work.id, workspaceId: work.workspaceId, projectId: work.projectId, title: work.title, outcome: work.outcome,
        status: work.status, blocker: work.blocker, waitingForUserId: work.waitingFor?.id ?? null,
        waitingForDecisionId: work.waitingOn?.kind === 'decision' ? work.waitingOn.id : null, waitingForWorkId: work.waitingOn?.kind === 'task' ? work.waitingOn.id : null, dueOn: work.dueOn ?? null, createdByKind: work.createdBy.kind, createdById: work.createdBy.id,
        criteria: work.checklist ?? [], priority: work.priority ?? 'normal', repeat: work.repeat ?? null, repeatsFrom: work.repeatsFrom ?? null, clientCommandId: work.clientCommandId ?? null, requestFingerprint: work.requestFingerprint ?? null,
      })).returning();
      await writeOwners(db, work, [], work.owners);
      // A task made for an agent is the server's to act on (#856): each agent among its owners takes it (#1669).
      // The next task of a repeating one does not start its agent owners at once, whatever its due day (C-94).
      if (options.startAgents !== false) for (const owner of work.owners) await agentTaskRows(db).noteAssigned(work.id, owner, work.createdBy);
      return toWorkRecord(await openedWork(db, { ...row!, owners: [...work.owners] }));
    },
    /** The durable native-command lock, then the earlier receipt of this exact actor, project, operation and command. */
    async nativeCommand(projectId: string, by: Actor, operation: 'work.update', commandId: string) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`native-command:${projectId}:${by.kind}:${by.id}:${operation}:${commandId}`}))`);
      const n = schema.nativeCommandReceipts;
      const [row] = await db.select().from(n).where(and(eq(n.projectId, projectId), eq(n.actorKind, by.kind), eq(n.actorId, by.id),
        eq(n.operation, operation), eq(n.clientCommandId, commandId)));
      if (!row) return null;
      row.requestFingerprint = openRow('native_command_receipts', row, await sealOf(db, row.workspaceId, { write: false })).requestFingerprint;
      const object = { type: 'work' as const, id: row.workId, version: row.workVersion };
      return { operation: row.operation, commandId: row.clientCommandId, fingerprint: row.requestFingerprint, object, messageIds: row.messageIds };
    },
    async recordNativeCommand(scope: { workspaceId: string; projectId: string }, by: Actor,
      receipt: { operation: 'work.update'; commandId: string; fingerprint: string;
        object: { type: 'work'; id: string; version: number }; messageIds: string[] }) {
      await db.insert(schema.nativeCommandReceipts).values({ ...scope, actorKind: by.kind, actorId: by.id, operation: receipt.operation,
        clientCommandId: receipt.commandId, requestFingerprint: (await sealFor(db, 'native_command_receipts', scope.workspaceId,
          { projectId: scope.projectId, actorKind: by.kind, actorId: by.id, operation: receipt.operation, clientCommandId: receipt.commandId, requestFingerprint: receipt.fingerprint })).requestFingerprint,
        workId: receipt.object.id, workVersion: receipt.object.version, messageIds: receipt.messageIds });
    },
    async createdWork(projectId: string, by: Actor, commandId: string) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`work-create:${projectId}:${by.kind}:${by.id}:${commandId}`}))`);
      const [row] = await db.select(workColumns).from(w).where(and(eq(w.projectId, projectId), eq(w.createdByKind, by.kind),
        eq(w.createdById, by.id), eq(w.clientCommandId, commandId)));
      if (!row) return null;
      const opened = await openedWork(db, row);
      return { work: toWorkRecord(opened), fingerprint: opened.requestFingerprint! };
    },
    async insertCreationNotice(work: ReturnType<typeof toWorkRecord>, sources: ObjectRef[]) {
      await db.insert(schema.projectTaskNotices).values({ id: randomUUID(), workspaceId: work.workspaceId,
        projectId: work.projectId, workId: work.id, kind: 'task.created', createdByKind: work.createdBy.kind,
        createdById: work.createdBy.id, sources, createdAt: work.createdAt });
    },
    async insertTaskUpdate(work: ReturnType<typeof toWorkRecord>, update: { kind: 'task.blocked' | 'task.unblocked' | 'task.resumed'; by: Actor; waitingFor: Actor | null; reason: string | null; undoes?: boolean }) {
      // An Undo takes back the task's latest line when it is the move it undoes, by the same hand: the move changed nothing, so the
      // conversation does not keep it (personas-26: the fold showed moves that were undone).
      if (update.undoes && update.kind !== 'task.resumed') {
        const u = schema.projectTaskUpdates;
        const [latest] = await db.select({ id: u.id, kind: u.kind, byKind: u.createdByKind, byId: u.createdById }).from(u)
          .where(eq(u.workId, work.id)).orderBy(desc(u.createdAt), desc(u.id)).limit(1);
        const opposite = update.kind === 'task.blocked' ? 'task.unblocked' : 'task.blocked';
        if (latest && latest.kind === opposite && latest.byKind === update.by.kind && latest.byId === update.by.id) {
          await db.delete(u).where(eq(u.id, latest.id));
          return;
        }
      }
      const id = randomUUID();
      await db.insert(schema.projectTaskUpdates).values({ id, workspaceId: work.workspaceId, projectId: work.projectId,
        workId: work.id, kind: update.kind, createdByKind: update.by.kind, createdById: update.by.id,
        waitingForUserId: update.waitingFor?.id ?? null, reason: (await sealFor(db, 'project_task_updates', work.workspaceId, { id, reason: update.reason })).reason });
    },
    /** Creation notices and blocked/unblocked lines (#550) as one stream, newest first. */
    async listTaskNotices(projectId: string, window: Window, reach?: NoticeReach) {
      const n = schema.projectTaskNotices;
      const u = schema.projectTaskUpdates;
      const since = reach?.since ?? null;
      const [count] = await db.select({ total: sql<number>`(SELECT count(*) FROM ${n} WHERE ${n.projectId} = ${projectId}) + (SELECT count(*) FROM ${u} WHERE ${u.projectId} = ${projectId})`,
        within: since ? sql<number>`(SELECT count(*) FROM ${n} WHERE ${n.projectId} = ${projectId} AND ${n.createdAt} >= ${since})
          + (SELECT count(*) FROM ${u} WHERE ${u.projectId} = ${projectId} AND ${u.createdAt} >= ${since})` : sql<number>`0` }).from(sql`(SELECT 1) AS one`);
      window = reached(window, reach, Number(count?.total ?? 0), Number(count?.within ?? 0));
      const result = await db.execute(sql`
        SELECT e.*, w.title AS work_title, w.number AS work_number, w.creation_reverted_at, w.creation_reverted_by_kind, w.creation_reverted_by_id,
          w.creation_reversion_notice_id FROM (
          SELECT n.id, n.workspace_id, n.project_id, n.work_id, n.kind, n.created_by_kind, n.created_by_id, n.sources, NULL::text AS waiting_for_user_id, NULL::text AS reason, n.created_at, false AS is_update
            FROM project_task_notices n WHERE n.project_id = ${projectId}
          UNION ALL
          SELECT u.id, u.workspace_id, u.project_id, u.work_id, u.kind, u.created_by_kind, u.created_by_id, '[]'::jsonb AS sources, u.waiting_for_user_id, u.reason, u.created_at, true
            FROM project_task_updates u WHERE u.project_id = ${projectId}
        ) e JOIN project_work_items w ON w.id = e.work_id AND w.project_id = e.project_id AND w.workspace_id = e.workspace_id
        ORDER BY e.created_at DESC, e.id DESC LIMIT ${window.limit} OFFSET ${window.offset}`);
      const rows = result.rows as { id: string; workspace_id: string; project_id: string; work_id: string; kind: 'task.created' | 'task.creation_reverted' | 'task.blocked' | 'task.unblocked' | 'task.resumed';
        created_by_kind: 'human' | 'agent'; created_by_id: string; sources: import('@flux/contracts').ObjectRef[]; waiting_for_user_id: string | null; reason: string | null;
        created_at: Date | string; work_title: string; work_number: number; is_update: boolean;
        creation_reverted_at: Date | string | null; creation_reverted_by_kind: 'human' | 'agent' | null; creation_reverted_by_id: string | null; creation_reversion_notice_id: string | null }[];
      const seals = await sealsOf(db, rows.map((row) => row.workspace_id), { write: false });
      for (const row of rows) {
        const seal = seals.get(row.workspace_id)!;
        row.work_title = openField('project_work_items', 'title', [row.work_id], row.work_title, seal)!;
        if (row.is_update) row.reason = openField('project_task_updates', 'reason', [row.id], row.reason, seal) ?? null;
      }
      return { total: Number(count?.total ?? 0), items: rows.map((row) => ({ id: row.id,
        workspaceId: row.workspace_id, projectId: row.project_id, workId: row.work_id, workTitle: row.work_title, workNumber: row.work_number, kind: row.kind,
        createdBy: { kind: row.created_by_kind, id: row.created_by_id }, sources: row.sources,
        ...(row.kind === 'task.blocked' ? { waitingFor: row.waiting_for_user_id ? { kind: 'human' as const, id: row.waiting_for_user_id } : null, reason: row.reason } : {}),
        ...(row.kind === 'task.resumed' || row.kind === 'task.unblocked' ? { reason: row.reason } : {}),
        // An undone creation (#238), as the task's own row says it.
        reverted: row.creation_reverted_at && row.creation_reverted_by_kind && row.creation_reverted_by_id && row.creation_reversion_notice_id
          ? { at: new Date(row.creation_reverted_at), by: { kind: row.creation_reverted_by_kind, id: row.creation_reverted_by_id }, noticeId: row.creation_reversion_notice_id } : null,
        createdAt: new Date(row.created_at) })) };
    },
    /**
     * The decisions the conversation announces (#694), newest first: one card each, where and when it was proposed. Accepting it
     * changes that card in place (#1424 D): its state and who accepted it when are read with it, and there is no second line.
     * Derived from the objects themselves, so a state change shows at once and a withdrawn proposal (#1424 L) is simply gone;
     * `sources` and the conversation of the first message source come from the object's own `source` links.
     */
    async listObjectNotices(projectId: string, window: Window, reach?: NoticeReach) {
      const since = reach?.since ?? null;
      const [count] = await db.select({ total: sql<number>`(SELECT count(*) FROM ${d} WHERE ${d.projectId} = ${projectId})`,
        within: since ? sql<number>`(SELECT count(*) FROM ${d} WHERE ${d.projectId} = ${projectId} AND ${d.createdAt} >= ${since})` : sql<number>`0` })
        .from(sql`(SELECT 1) AS one`);
      window = reached(window, reach, Number(count?.total ?? 0), Number(count?.within ?? 0));
      const result = await db.execute(sql`
        SELECT d.id::text || ':proposed' AS id, d.workspace_id, d.project_id, d.id AS object_id, d.title, d.status,
          d.proposed_by_kind AS by_kind, d.proposed_by_id AS by_id, d.decided_by, d.decided_at,
          COALESCE((SELECT jsonb_agg(CASE WHEN l.to_type = 'material'
            THEN jsonb_build_object('type', l.to_type, 'id', l.to_id, 'version', l.to_version) ELSE jsonb_build_object('type', l.to_type, 'id', l.to_id) END
            ORDER BY l.created_at, l.id) FROM project_object_links l WHERE l.from_type = 'decision' AND l.from_id = d.id AND l.role = 'source'), '[]'::jsonb) AS sources,
          (SELECT m.conversation_id FROM project_object_links l JOIN project_messages m ON m.id = l.to_id
            WHERE l.from_type = 'decision' AND l.from_id = d.id AND l.role = 'source' AND l.to_type = 'message' ORDER BY l.created_at, l.id LIMIT 1) AS conversation_id,
          d.created_at AS at, dd.conversation_id AS discussion_id,
          (SELECT count(*)::int FROM project_messages m WHERE m.conversation_id = dd.conversation_id) AS discussion_count,
          (SELECT max(m.created_at) FROM project_messages m WHERE m.conversation_id = dd.conversation_id) AS discussion_at
        FROM project_decisions d LEFT JOIN project_decision_discussions dd ON dd.decision_id = d.id WHERE d.project_id = ${projectId}
        ORDER BY d.created_at DESC, d.id DESC LIMIT ${window.limit} OFFSET ${window.offset}`);
      const rows = result.rows as { id: string; workspace_id: string; project_id: string; object_id: string; title: string;
        status: 'proposed' | 'accepted' | 'superseded'; by_kind: 'human' | 'agent'; by_id: string; decided_by: string | null; decided_at: Date | string | null;
        sources: import('@flux/contracts').ObjectRef[]; conversation_id: string | null; at: Date | string;
        discussion_id: string | null; discussion_count: number | null; discussion_at: Date | string | null }[];
      // F-030: the titles come through raw SQL; they are opened here, not in SQL (#696).
      const seals = await sealsOf(db, rows.map((row) => row.workspace_id), { write: false });
      for (const row of rows) {
        row.title = openField('project_decisions', 'title', [row.object_id], row.title, seals.get(row.workspace_id)!)!;
      }
      return { total: Number(count?.total ?? 0), items: rows.map((row) => ({ id: row.id, workspaceId: row.workspace_id, projectId: row.project_id,
        title: row.title, by: { kind: row.by_kind, id: row.by_id }, sources: row.sources, conversationId: row.conversation_id, createdAt: new Date(row.at),
        kind: 'decision.proposed' as const, decisionId: row.object_id, status: row.status,
        decided: row.decided_by && row.decided_at ? { by: { kind: 'human' as const, id: row.decided_by }, at: new Date(row.decided_at) } : null,
        // Its one discussion (#1424): every message of the thread answers the card.
        discussion: row.discussion_id && row.discussion_at ? { conversationId: row.discussion_id, replyCount: Number(row.discussion_count ?? 0), lastReplyAt: new Date(row.discussion_at) } : null })) };
    },
    async withdrawDecision(id: string): Promise<'withdrawn' | 'used'> {
      const named = await db.execute(sql`SELECT (
        EXISTS (SELECT 1 FROM project_object_links WHERE to_id = ${id})
        OR EXISTS (SELECT 1 FROM project_decisions o WHERE o.id <> ${id} AND (o.supersedes_id = ${id} OR o.superseded_by_id = ${id}))
        OR EXISTS (SELECT 1 FROM project_work_items WHERE waiting_for_decision_id = ${id} AND creation_reverted_at IS NULL)
        -- Someone wrote about it (#1424): what was said stays, so does the decision.
        OR EXISTS (SELECT 1 FROM project_decision_discussions WHERE decision_id = ${id})
      ) AS found`);
      if ((named.rows[0] as { found: boolean } | undefined)?.found) return 'used';
      const [row] = await db.select({ projectId: d.projectId }).from(d).where(eq(d.id, id));
      if (!row) return 'withdrawn';
      await db.execute(sql`DELETE FROM project_object_links WHERE from_id = ${id}`);
      // A task whose creation was undone may still name it as history; that name goes (ON DELETE SET NULL).
      await db.execute(sql`DELETE FROM project_decisions WHERE id = ${id}`);
      // What told people about it goes with it: its notifications (with their queued emails) and the Inbox choices made on it.
      await db.execute(sql`DELETE FROM notifications WHERE source_type = 'project' AND source_id = ${row.projectId} AND url LIKE ${`%${id}%`}`);
      await db.execute(sql`DELETE FROM needs_you_states WHERE item_key = ${`decision:${id}`}`);
      return 'withdrawn';
    },
    async recordResumptions(scope: { workspaceId: string; projectId: string }, decisionId: string, tasks: readonly { id: string; version: number; blocker: string | null }[]) {
      const r = schema.projectDecisionResumptions;
      await db.delete(r).where(eq(r.decisionId, decisionId));
      if (!tasks.length) return;
      // The reason each task waited with is its content: sealed in an encrypted space, as the task's own blocker is.
      const seal = await sealOf(db, scope.workspaceId, { write: true });
      await db.insert(r).values(tasks.map((task) => sealRow('project_decision_resumptions', { decisionId, workId: task.id, ...scope, version: task.version, blocker: task.blocker }, seal)));
    },
    async resumptions(decisionId: string, options: { clear?: boolean } = {}) {
      const r = schema.projectDecisionResumptions;
      const columns = { decisionId: r.decisionId, workId: r.workId, workspaceId: r.workspaceId, version: r.version, blocker: r.blocker };
      const rows = options.clear ? await db.delete(r).where(eq(r.decisionId, decisionId)).returning(columns)
        : await db.select(columns).from(r).where(eq(r.decisionId, decisionId));
      return (await openRows(db, 'project_decision_resumptions', rows)).map((row) => ({ workId: row.workId, version: row.version, blocker: row.blocker }))
        .sort((a, b) => a.workId.localeCompare(b.workId));
    },
    async namedAsReplaced(id: string) {
      const found = await db.select({ id: d.id }).from(d).where(and(eq(d.supersedesId, id), sql`${d.id} <> ${id}`)).limit(1);
      return found.length > 0;
    },
    async takeBackResumption(work: ReturnType<typeof toWorkRecord>, by: Actor, since: Date) {
      const u = schema.projectTaskUpdates;
      const [latest] = await db.select({ id: u.id }).from(u)
        .where(and(eq(u.workId, work.id), eq(u.kind, 'task.resumed'), eq(u.createdByKind, by.kind), eq(u.createdById, by.id)))
        .orderBy(desc(u.createdAt), desc(u.id)).limit(1);
      if (latest) await db.delete(u).where(eq(u.id, latest.id));
      // The owners' "#4 can continue: the decision was accepted", made from the resumption's own event (its queued email goes with it).
      const people = work.owners.filter((owner) => owner.kind === 'human').map((owner) => owner.id);
      if (people.length) await db.execute(sql`DELETE FROM notifications n WHERE n.user_id IN (${sql.join(people.map((id) => sql`${id}`), sql`, `)}) AND n.reason = 'assigned'
        AND n.source_type = 'project' AND n.source_id = ${work.projectId} AND n.created_at >= ${since}
        AND n.url = ${`/projects/${work.projectId}/tasks?open=work:${work.id}`}
        AND n.event_id IN (SELECT e.id FROM events e WHERE e.kind = 'project.work_updated.v1' AND e.object_id = ${work.projectId}
          AND e.data ? 'resumedFor')`);
    },
    async reasonLeftBlockedWith(workId: string) {
      const a = schema.projectTaskActivity;
      const [latest] = await openRows(db, 'project_task_activity', await db.select().from(a).where(and(eq(a.workId, workId), eq(a.kind, 'status')))
        .orderBy(desc(a.createdAt), desc(a.id)).limit(1));
      const detail = latest?.detail as { from?: string; wasBlocker?: string } | undefined;
      return detail?.from === 'blocked' && typeof detail.wasBlocker === 'string' ? detail.wasBlocker : null;
    },
    async messageWrittenBy(projectId: string, messageIds: readonly string[], userId: string) {
      if (!messageIds.length) return false;
      const m = schema.projectMessages;
      const found = await db.select({ id: m.id }).from(m)
        .where(and(eq(m.projectId, projectId), inArray(m.id, [...messageIds]), eq(m.authorId, userId), isNull(m.authorAgentId), isNull(m.removedAt))).limit(1);
      return found.length > 0;
    },
    async updateWork(id: string, changes: { title?: string; outcome?: string; status?: WorkRow['status']; blocker?: string | null; waitingFor?: Actor | null; waitingOn?: { kind: 'decision' | 'task'; id: string } | null; dropped?: boolean; cameOfIt?: string | null; dueOn?: string | null; repeat?: TaskRepeat | null; owners?: readonly Actor[]; checklist?: StoredChecklistItem[]; priority?: WorkRow['priority'] },
      by: Actor, via?: ActivityVia, options: { undoes?: boolean } = {}) {
      // Every path that changes a task ends here, so this is the one place its activity (#488) is kept: the row as it was,
      // then the change, then one entry per field that really differs, all in the caller's transaction. The caller holds the row.
      const [stored] = await db.select(workColumns).from(w).where(eq(w.id, id)).for('update');
      const previous = stored && await openedWork(db, stored);
      const seal = await sealOf(db, stored!.workspaceId, { write: true });
      const text = sealRow('project_work_items', {
        ...(changes.title !== undefined ? { title: changes.title } : {}),
        ...(changes.outcome !== undefined ? { outcome: changes.outcome } : {}),
        ...(changes.checklist !== undefined ? { criteria: changes.checklist } : {}),
        ...(changes.blocker !== undefined ? { blocker: changes.blocker } : {}),
        ...(changes.cameOfIt !== undefined ? { cameOfIt: changes.cameOfIt } : {}),
      }, seal, { id });
      const [row] = await db.update(w).set({
        ...text,
        ...(changes.status !== undefined ? { status: changes.status } : {}),
        // Whoever moves a task out of Blocked, a person or a GitHub rule, also ends the wait. A wait is one thing (#868): the use case
        // gives both the person and the decision or task, and the database refuses two.
        ...(changes.status !== undefined && changes.status !== 'blocked' ? { waitingForUserId: null, waitingForDecisionId: null, waitingForWorkId: null }
          : {
            ...(changes.waitingFor !== undefined ? { waitingForUserId: changes.waitingFor?.id ?? null } : {}),
            ...(changes.waitingOn !== undefined ? { waitingForDecisionId: changes.waitingOn?.kind === 'decision' ? changes.waitingOn.id : null,
              waitingForWorkId: changes.waitingOn?.kind === 'task' ? changes.waitingOn.id : null } : {}),
          }),
        // A task that is not Done was not dropped and has nothing come of it.
        ...(changes.status !== undefined && changes.status !== 'done' ? { dropped: false, cameOfIt: null } : changes.dropped !== undefined ? { dropped: changes.dropped } : {}),
        ...(changes.dueOn !== undefined ? { dueOn: changes.dueOn } : {}),
        ...(changes.priority !== undefined ? { priority: changes.priority } : {}),
        ...(changes.repeat !== undefined ? { repeat: changes.repeat } : {}),
        version: sql`${w.version} + 1`, updatedAt: new Date(),
      }).where(eq(w.id, id)).returning();
      // The owners are written with the task's version above, so a change of them alone is a versioned change of the task (#1669).
      const before = previous?.owners ?? [];
      const owners = changes.owners !== undefined ? [...before.filter((owner) => changes.owners!.some((kept) => actorKey(kept) === actorKey(owner))),
        ...ownersChange(before, changes.owners).added] : before;
      if (changes.owners !== undefined) await writeOwners(db, stored!, before, owners);
      const next = toWorkRecord(openRow('project_work_items', { ...row!, owners }, seal));
      await recordTaskActivity(db, previous ? toWorkRecord(previous) : null, next, by, via, options.undoes === true);
      const { added, removed } = ownersChange(before, owners);
      // Taken away from an agent that is working on it by someone else (not by one of its own rules): the run has to stop (#856).
      for (const was of removed)
        if (was.kind === 'agent' && via !== 'agent_rule' && via !== 'agent_unable' && via !== 'agent_stopped' && via !== 'agent_deleted') await agentTaskRows(db).noteReleased(id, was.id, by);
      for (const owner of added) await agentTaskRows(db).noteAssigned(id, owner, by);
      // A blocked task an agent holds goes back to Doing (#868): what it waited for is resolved, or a person resolves it by moving it to Doing.
      // Each agent that still holds it picks it up again, as when it was given the task. One just added has queued its own event above.
      if (previous && previous.status === 'blocked' && (via === 'wait_resolved' || (by.kind === 'human' && next.status === 'in_progress')))
        for (const owner of owners) if (owner.kind === 'agent' && !added.some((one) => actorKey(one) === actorKey(owner))) await agentTaskRows(db).noteAssigned(id, owner, by);
      return next;
    },
    /**
     * The day it is for the one who acts (#1698): on the clocks of their time zone (a person's own, an agent's its owner's), UTC until one is known.
     * The next occurrence of a repeating task is never before it.
     */
    async actorDay(by: Actor, now: Date): Promise<string> {
      const [row] = by.kind === 'human'
        ? await db.select({ zone: schema.authUsers.timeZone }).from(schema.authUsers).where(eq(schema.authUsers.id, by.id))
        : await db.select({ zone: schema.authUsers.timeZone }).from(schema.agents).innerJoin(schema.authUsers, eq(schema.authUsers.id, schema.agents.ownerUserId)).where(eq(schema.agents.id, by.id));
      try { return dayInZone(now, row?.zone ?? 'UTC'); } catch { return dayInZone(now, 'UTC'); }
    },
    /**
     * Done made the next task of a repeating one (#1698, C-94), in the caller's transaction while it holds the finished task: the same title, description,
     * owners, labels, priority and rule, the checklist unticked, due on the rule's next day after both its due day and `today`, in To do, and nothing
     * else (no subtasks, links, parent or prerequisites). One next task for each task: a task that has one makes no other. Returns its id, or null.
     */
    async repeatNext(done: ReturnType<typeof toWorkRecord>, today: string): Promise<string | null> {
      if (!done.repeat || !done.dueOn) return null;
      const [taken] = await db.select({ id: w.id }).from(w).where(eq(w.repeatsFrom, done.id));
      if (taken) return null;
      const self = workRows(db);
      const next = await self.insertWork({ id: randomUUID(), workspaceId: done.workspaceId, projectId: done.projectId, title: done.title, outcome: done.outcome, status: 'open',
        blocker: null, dueOn: nextRepeatDay(done.repeat, done.dueOn, today), owners: done.owners, createdBy: done.createdBy, priority: done.priority, repeat: done.repeat, repeatsFrom: done.id,
        checklist: done.checklist.map((item) => ({ id: randomUUID(), text: item.text, done: false, doneBy: null, doneAt: null })) }, { startAgents: false });
      const labels = await db.select({ id: schema.projectWorkLabels.labelId }).from(schema.projectWorkLabels).where(eq(schema.projectWorkLabels.workId, done.id)).orderBy(asc(schema.projectWorkLabels.position));
      if (labels.length) await self.attachTaskLabels({ workspaceId: done.workspaceId, projectId: done.projectId }, next.id, labels.map((label) => label.id));
      await self.recordCreationBaseline(next);
      return next.id;
    },
    /** The next task a finished repeating task made, if it has one. */
    async repeatSuccessor(doneId: string): Promise<string | null> {
      const [row] = await db.select({ id: w.id }).from(w).where(eq(w.repeatsFrom, doneId));
      return row?.id ?? null;
    },
    /**
     * A finished repeating task that is opened again (an Undo of its Done, or a person moving it back) takes back the next task it made, so the
     * two are not both open: while nobody has touched that one (still in To do, never changed, and `first_persisted_use_at` unset: no message, link, call or
     * anything else has used it, the one rule that Undo of a task's creation uses). A touched one stays,
     * and the task finished again makes no second one. Returns whether it was removed.
     */
    async repeatRetire(doneId: string): Promise<boolean> {
      const removed = await db.execute(sql`DELETE FROM project_work_items n WHERE n.repeats_from = ${doneId} AND n.status = 'open' AND n.updated_at = n.created_at
        AND n.creation_reverted_at IS NULL AND n.first_persisted_use_at IS NULL
        RETURNING n.id`);
      return removed.rows.length > 0;
    },
    /** A task's activity (#488), newest first, by (time, id) so a page boundary never repeats or skips an entry. */
    async listTaskActivity(workId: string, window: { limit: number; before: { position: string; id: string } | null }) {
      const a = schema.projectTaskActivity;
      const position = sql<string>`to_char(${a.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
      const rows = await db.select({ row: a, position }).from(a)
        .where(and(eq(a.workId, workId), window.before ? sql`(${a.createdAt}, ${a.id}) < (${window.before.position}::timestamptz, ${window.before.id}::uuid)` : undefined))
        .orderBy(desc(a.createdAt), desc(a.id)).limit(window.limit + 1);
      const page = rows.slice(0, window.limit);
      const opened = await openRows(db, 'project_task_activity', page.map(({ row }) => row));
      return { hasMore: rows.length > window.limit, items: page.map(({ position }, index) => toActivityRecord(opened[index]!, position)) };
    },

    async findDecision(id: string, options: { lock?: boolean } = {}) {
      const query = db.select().from(d).where(eq(d.id, id));
      const row = await opened(db, 'project_decisions', (options.lock ? await query.for('update') : await query)[0]);
      return row ? toDecisionRecord(row) : null;
    },
    async insertDecision(decision: { id: string; workspaceId: string; projectId: string; title: string; rationale: string; proposedBy: Actor; supersedesId: string | null }) {
      const [row] = await db.insert(d).values(await sealFor(db, 'project_decisions', decision.workspaceId, {
        id: decision.id, workspaceId: decision.workspaceId, projectId: decision.projectId, title: decision.title, rationale: decision.rationale,
        proposedByKind: decision.proposedBy.kind, proposedById: decision.proposedBy.id, supersedesId: decision.supersedesId,
      })).returning();
      return toDecisionRecord({ ...row!, title: decision.title, rationale: decision.rationale });
    },
    async updateDecision(id: string, changes: { status?: DecisionRow['status']; decidedBy?: string | null; decidedAt?: Date | null; supersededById?: string | null; supersededAt?: Date | null }) {
      const [row] = await db.update(d).set({ ...changes, version: sql`${d.version} + 1`, updatedAt: new Date() }).where(eq(d.id, id)).returning();
      return toDecisionRecord((await opened(db, 'project_decisions', row))!);
    },

    async links(ids: string[]) {
      if (!ids.length) return [];
      const rows = await db.select().from(l).where(or(inArray(l.fromId, ids), inArray(l.toId, ids))).orderBy(asc(l.createdAt), asc(l.id));
      return rows.map(toLinkRecord);
    },
    /** The task this one is part of (C-81): its `part_of` link's target, or null for a task of its own. */
    async parentOf(taskId: string) {
      const [row] = await db.select({ id: l.toId }).from(l).where(and(eq(l.fromType, 'work'), eq(l.fromId, taskId), eq(l.role, 'part_of'), eq(l.toType, 'work'))).limit(1);
      return row?.id ?? null;
    },
    /** Whether a task of which the creation was not undone is part of this one. */
    async hasSubtasks(taskId: string) {
      const [row] = await db.select({ id: l.id }).from(l).innerJoin(w, eq(w.id, l.fromId))
        .where(and(eq(l.role, 'part_of'), eq(l.toType, 'work'), eq(l.toId, taskId), isNull(w.creationRevertedAt))).limit(1);
      return !!row;
    },
    /** Makes the task part of `parentId`, or a task of its own (null): its one `part_of` link is replaced. */
    async setParent(scope: { workspaceId: string; projectId: string }, taskId: string, parentId: string | null, by: Actor) {
      const [was] = await db.select({ parent: l.toId }).from(l).where(and(eq(l.fromType, 'work'), eq(l.fromId, taskId), eq(l.role, 'part_of'), eq(l.toType, 'work'))).limit(1);
      await db.delete(l).where(and(eq(l.fromType, 'work'), eq(l.fromId, taskId), eq(l.role, 'part_of')));
      if (parentId) await db.insert(l).values({ id: randomUUID(), ...scope, role: 'part_of', fromType: 'work', fromId: taskId, toType: 'work', toId: parentId, createdByKind: by.kind, createdById: by.id });
      await recordParentChange(db, scope, taskId, was?.parent ?? null, parentId, by);
    },
    /** The number and title (as they are now, opened) of these tasks: what a "Part of" line of the history names by id. */
    async taskLines(ids: readonly string[]) {
      const unique = [...new Set(ids)];
      if (!unique.length) return new Map<string, { id: string; number: number; title: string }>();
      const rows = await openRows(db, 'project_work_items', await db.select({ id: w.id, workspaceId: w.workspaceId, number: w.number, title: w.title }).from(w).where(inArray(w.id, unique)));
      return new Map(rows.map((row) => [row.id, { id: row.id, number: row.number, title: row.title }]));
    },
    /** A task made as a subtask (its link is written with its other links): the parent's history and its own say so, as a change of "Part of" does. */
    async noteSubtaskCreated(scope: { workspaceId: string; projectId: string }, taskId: string, parentId: string, by: Actor) {
      await recordParentChange(db, scope, taskId, null, parentId, by);
    },
    /** Gives the task exactly these labels (#1694); the history says which were added and taken off. The caller holds the task row. */
    async setTaskLabels(scope: { workspaceId: string; projectId: string }, taskId: string, labelIds: readonly string[], by: Actor) {
      const change = await taskLabelRows(db).replaceTaskLabels(scope, taskId, labelIds);
      if (change.added.length || change.removed.length) await writeActivity(db, { id: taskId, ...scope }, [{ kind: 'labels', detail: { ...change } }], by);
    },
    /** Gives a task made with labels those labels, without a history line (creation is not an entry). */
    async attachTaskLabels(scope: { workspaceId: string; projectId: string }, taskId: string, labelIds: readonly string[]) {
      await taskLabelRows(db).replaceTaskLabels(scope, taskId, labelIds);
    },
    async insertLinks(links: { id: string; workspaceId: string; projectId: string; role: LinkRow['role']; from: { type: LinkRow['fromType']; id: string }; to: Ref; createdBy: Actor }[]) {
      if (!links.length) return [];
      const inserted = await db.insert(l).values(links.map((link) => ({
        id: link.id, workspaceId: link.workspaceId, projectId: link.projectId, role: link.role, fromType: link.from.type, fromId: link.from.id,
        toType: link.to.type, toId: link.to.id, toVersion: link.to.type === 'material' ? link.to.version : null,
        createdByKind: link.createdBy.kind, createdById: link.createdBy.id,
      }))).onConflictDoNothing().returning({ id: l.id });
      return inserted.map((row) => row.id);
    },

    async targetExists(projectId: string, ref: Ref) {
      let found: unknown[];
      switch (ref.type) {
        case 'message':
          // A message the assistant's Undo took back (#68) cannot be cited.
          found = await db.select({ id: schema.projectMessages.id }).from(schema.projectMessages)
            .where(and(eq(schema.projectMessages.projectId, projectId), eq(schema.projectMessages.id, ref.id), isNull(schema.projectMessages.removedAt)));
          break;
        // C-75 (#1688): the map was removed, so nothing new links to a thought or a map.
        case 'thought': case 'sketch':
          found = [];
          break;
        case 'doc':
          found = await db.select({ id: schema.projectMaterials.id }).from(schema.projectMaterials)
            .where(and(eq(schema.projectMaterials.projectId, projectId), eq(schema.projectMaterials.id, ref.id)));
          break;
        case 'material':
          found = await db.select({ id: schema.projectMaterialVersions.materialId }).from(schema.projectMaterialVersions)
            .where(and(eq(schema.projectMaterialVersions.projectId, projectId), eq(schema.projectMaterialVersions.materialId, ref.id), eq(schema.projectMaterialVersions.version, ref.version)));
          break;
        default: {
          const table = ref.type === 'work' ? w : d;
          found = await db.select({ id: table.id }).from(table).where(and(eq(table.projectId, projectId), eq(table.id, ref.id)));
        }
      }
      return found.length > 0;
    },

    /** Titles keyed like core's `refKey`: `<type>:<id>`, or `material:<id>:<version>`. */
    async titles(projectId: string, refs: Ref[]) {
      const titles = new Map<string, { title: string; conversationId?: string }>();
      const of = (type: Ref['type']) => [...new Set(refs.filter((ref) => ref.type === type).map((ref) => ref.id))];
      if (!refs.length) return titles;
      // F-030: one project, so one workspace and one seal; every title below is opened before it is used.
      const seal = await projectSeal(db, projectId);
      if (!seal) return titles;
      const open = (table: string, column: string, identity: string[], value: string) => openField(table, column, identity, value, seal)!;
      const messages = of('message');
      if (messages.length) {
        const m = schema.projectMessages;
        for (const row of await db.select({ id: m.id, body: m.body, conversationId: m.conversationId }).from(m).where(and(eq(m.projectId, projectId), inArray(m.id, messages), isNull(m.removedAt))))
          titles.set(`message:${row.id}`, { title: excerpt(open('project_messages', 'body', [row.id], row.body)), conversationId: row.conversationId });
      }
      const thoughts = of('thought');
      if (thoughts.length) {
        const t = schema.sketchThoughts;
        const rows = await db.select({ id: t.id, text: t.text }).from(t).innerJoin(schema.sketches, eq(schema.sketches.id, t.sketchId))
          .where(and(projectSketch(projectId), inArray(t.id, thoughts)));
        for (const row of rows) titles.set(`thought:${row.id}`, { title: excerpt(open('sketch_thoughts', 'text', [row.id], row.text)) });
      }
      const materials = refs.filter((ref): ref is Extract<Ref, { type: 'material' }> => ref.type === 'material');
      if (materials.length) {
        const v = schema.projectMaterialVersions;
        const rows = await db.select({ id: v.materialId, version: v.version, title: v.title }).from(v)
          .where(and(eq(v.projectId, projectId), inArray(v.materialId, [...new Set(materials.map((ref) => ref.id))])));
        for (const row of rows) titles.set(`material:${row.id}:${row.version}`, { title: open('project_material_versions', 'title', [row.id, String(row.version)], row.title) });
      }
      const docs = of('doc');
      if (docs.length) {
        const m = schema.projectMaterials;
        const v = schema.projectMaterialVersions;
        const rows = await db.select({ id: m.id, version: v.version, title: v.title }).from(m)
          .innerJoin(v, and(eq(v.materialId, m.id), eq(v.version, m.currentVersion)))
          .where(and(eq(m.projectId, projectId), inArray(m.id, docs)));
        for (const row of rows) titles.set(`doc:${row.id}`, { title: open('project_material_versions', 'title', [row.id, String(row.version)], row.title) });
      }
      const sketchIds = of('sketch');
      if (sketchIds.length) {
        for (const row of await db.select({ id: schema.sketches.id, title: schema.sketches.title }).from(schema.sketches).where(and(projectSketch(projectId), inArray(schema.sketches.id, sketchIds))))
          titles.set(`sketch:${row.id}`, { title: open('sketches', 'title', [row.id], row.title) });
      }
      for (const [type, table] of [['work', w], ['decision', d]] as const) {
        const wanted = of(type);
        if (!wanted.length) continue;
        if (type === 'work') {
          for (const row of await db.select({ id: w.id, title: w.title, reverted: w.creationRevertedAt }).from(w).where(and(eq(w.projectId, projectId), inArray(w.id, wanted))))
            titles.set(`work:${row.id}`, { title: row.reverted ? `${open('project_work_items', 'title', [row.id], row.title)} · creation undone` : open('project_work_items', 'title', [row.id], row.title) });
        } else {
          for (const row of await db.select({ id: table.id, title: table.title }).from(table).where(and(eq(table.projectId, projectId), inArray(table.id, wanted))))
            titles.set(`${type}:${row.id}`, { title: open('project_decisions', 'title', [row.id], row.title) });
        }
      }
      return titles;
    },

    /**
     * Who of `userIds` is no longer in the company of each of `workspaceIds` (left or removed, and not back): `<workspaceId>:<userId>`. An
     * encrypted space's own workspace asks its company's list only: someone taken out of that space alone is still in the company, so they
     * keep their plain name there, as someone taken out of a plain space does ("(removed)" is for the company, #1424, 2026-11-17).
     */
    async formerMembers(workspaceIds: string[], userIds: string[]) {
      const spaces = [...new Set(workspaceIds)];
      const people = [...new Set(userIds)];
      if (!spaces.length || !people.length) return new Set<string>();
      const rows = (await db.execute(sql`SELECT w.id::text AS workspace_id, r.user_id FROM workspaces w
        JOIN workspace_removed_people r ON r.workspace_id = coalesce(w.company_workspace_id, w.id)
        WHERE w.id = ANY(${sql.param(spaces)}::uuid[]) AND r.user_id = ANY(${sql.param(people)}::text[])`)).rows as { workspace_id: string; user_id: string }[];
      return new Set(rows.map((row) => `${row.workspace_id}:${row.user_id}`));
    },

    async names(refs: Actor[]) {
      return (await namesIn(db, refs, null)).names;
    },
    namesIn: (refs: Actor[], workspaceId: string | null) => namesIn(db, refs, workspaceId),
  };
}
