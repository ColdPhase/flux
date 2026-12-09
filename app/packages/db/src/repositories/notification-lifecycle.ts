import { GIVEN_TASKS_URL, GIVEN_TASKS_WINDOW_MS, WAITING_TASKS_URL } from '@flux/contracts';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';
import { taskGraphRows } from './task-graph.js';
import type { createDatabase } from '../index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface AssignmentNote { id?: string; reason: string | null; eventId: string | null; url?: string | null }

/** What a window of one giver's tasks to one person is made of: tasks it gave them (#1716), or tasks it made wait for them (#1727). */
export type TasksWindow = 'given' | 'waiting';

/**
 * The events of `alias` that belong to a window of this kind for this person: a task created for them (they are its owner), or a task made
 * wait for them by a creation or an update, whose event does not also make them its owner (that one tells them as a given task). The two
 * kinds never share an event, so a notification is the notice of one kind only.
 */
export function windowEvents(kind: TasksWindow, alias: string, userId: string | SQL) {
  const e = sql.raw(alias);
  // `assignedTo` is a list of the people the event gave the task to (#1669).
  return kind === 'given' ? sql`${e}.kind = 'project.work_created.v1' AND ${e}.data->'assignedTo' @> to_jsonb(${userId}::text)`
    : sql`${e}.kind IN ('project.work_created.v1', 'project.work_updated.v1') AND ${e}.data->>'waitingFor' = ${userId}
      AND NOT coalesce(${e}.data->'assignedTo' @> to_jsonb(${userId}::text), false)`;
}

type GroupNote = { id?: string; reason: string | null; url?: string | null };

/** A giver's one notification of the tasks it gave a person within 10 minutes, once they are more than one (#1716). */
export const givenGroup = (note: GroupNote) => note.reason === 'assigned' && note.url === GIVEN_TASKS_URL;
/** A giver's one notification of the tasks it made wait for a person within 10 minutes, once they are more than one (#1727). */
export const waitingGroup = (note: GroupNote) => note.reason === 'assigned' && note.url === WAITING_TASKS_URL;
/** A group of either kind. */
export const noticeGroup = (note: GroupNote) => givenGroup(note) || waitingGroup(note);

/**
 * The tasks each of these grouped notifications of one kind stands for, by notification id, in the order they were made: every task its
 * giver (the agent of the notification's own event, a server agent or a local client's) made for the notification's person of that kind from
 * that event, by the order the events were committed (the order the generator reads them in), to 10 minutes after it, from any run or
 * client action. For given tasks (#1716) those that are theirs now, undone ones too; for waiting ones (#1727) every one, whatever it waits for
 * now, so that a task that was answered does not make the group look empty. One read for any number of notifications, through the
 * company's events around those 10 minutes (`events_workspace_idx`).
 */
async function groupTasks(db: DbExecutor, kind: TasksWindow, notes: readonly GroupNote[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(notes.flatMap((note) => (note.id && (kind === 'given' ? givenGroup(note) : waitingGroup(note)) && UUID.test(note.id) ? [note.id] : [])))];
  const found = new Map<string, string[]>();
  if (!ids.length) return found;
  const window = sql`(${GIVEN_TASKS_WINDOW_MS} * interval '1 millisecond')`;
  const owned = kind === 'given' ? sql` AND EXISTS (SELECT 1 FROM project_work_owners o WHERE o.work_id = w.id AND o.user_id = n.user_id)` : sql``;
  const rows = (await db.execute(sql`SELECT n.id AS note, w.id AS work FROM notifications n
    JOIN events e ON e.id = n.event_id AND ${windowEvents(kind, 'e', sql`n.user_id`)} AND e.actor_id LIKE 'agent:%' AND e.workspace_id IS NOT NULL
    JOIN events g ON g.workspace_id = e.workspace_id AND g.seq >= e.seq AND g.created_at >= e.created_at - ${window} AND g.created_at <= e.created_at + ${window}
      AND ${windowEvents(kind, 'g', sql`n.user_id`)} AND g.actor_id = e.actor_id
    JOIN project_work_items w ON w.id = (g.data->>'workId')::uuid${owned}
    WHERE n.id = ANY(${sql.param(ids)}::uuid[])
    GROUP BY n.id, w.id ORDER BY min(g.created_at), min(g.seq)`)).rows as { note: string; work: string }[];
  for (const row of rows) found.set(row.note, [...(found.get(row.note) ?? []), row.work]);
  return found;
}

/** The tasks of each of these giver's groups of given tasks (#1716), see `groupTasks`. */
export const givenGroupTasks = (db: DbExecutor, notes: readonly GroupNote[]) => groupTasks(db, 'given', notes);

/** The tasks of each of these notifications, whichever kind of group (given, #1716, or waiting, #1727) it is. */
export async function noticeGroupTasks(db: DbExecutor, notes: readonly GroupNote[]): Promise<Map<string, string[]>> {
  return new Map([...await groupTasks(db, 'given', notes), ...await groupTasks(db, 'waiting', notes)]);
}

/**
 * The task each assignment notification points at, by event id: two reads for any number of notifications (a page of the Inbox, #828),
 * one for their events and one for the tasks those name. A notification that is not an assignment, has no event, or whose event names
 * no task that exists is absent. A giver's group (#1716, #1727) stands for its tasks: it is undone when every one of them is.
 */
async function assignmentWorks(db: DbExecutor, notifications: readonly AssignmentNote[]) {
  const works = new Map<string, { reverted: Date | null }>();
  const eventIds = [...new Set(notifications.flatMap((item) => item.reason === 'assigned' && item.eventId ? [item.eventId] : []))];
  if (!eventIds.length) return works;
  const events = await db.select({ id: schema.events.id, data: schema.events.data }).from(schema.events).where(inArray(schema.events.id, eventIds));
  const workOf = new Map<string, string>();
  for (const event of events) {
    const workId = (event.data as { workId?: unknown } | undefined)?.workId;
    if (typeof workId === 'string' && UUID.test(workId)) workOf.set(event.id, workId);
  }
  if (!workOf.size) return works;
  const rows = await db.select({ id: schema.projectWorkItems.id, reverted: schema.projectWorkItems.creationRevertedAt }).from(schema.projectWorkItems)
    .where(inArray(schema.projectWorkItems.id, [...new Set(workOf.values())]));
  const reverted = new Map(rows.map((row) => [row.id, row.reverted]));
  for (const [eventId, workId] of workOf) if (reverted.has(workId)) works.set(eventId, { reverted: reverted.get(workId) ?? null });
  const groups = notifications.filter((note) => note.eventId && noticeGroup(note));
  const tasks = groups.length ? await noticeGroupTasks(db, groups) : new Map<string, string[]>();
  const all = [...new Set([...tasks.values()].flat())];
  const states = all.length ? new Map((await db.select({ id: schema.projectWorkItems.id, reverted: schema.projectWorkItems.creationRevertedAt })
    .from(schema.projectWorkItems).where(inArray(schema.projectWorkItems.id, all))).map((row) => [row.id, row.reverted])) : new Map<string, Date | null>();
  for (const group of groups) {
    const of = (tasks.get(group.id!) ?? []).filter((id) => states.has(id));
    if (!of.length) continue;
    const undone = of.map((id) => states.get(id) ?? null);
    works.set(group.eventId!, { reverted: undone.some((at) => at === null) ? null : undone.reduce((last, at) => (at! > last! ? at : last))! });
  }
  return works;
}

/** Assignment deliveries recheck the typed event target; sent history is retained. */
export async function assignmentNotificationActive(db: DbExecutor, notification: AssignmentNote) {
  if (notification.reason !== 'assigned') return true;
  const work = notification.eventId ? (await assignmentWorks(db, [notification])).get(notification.eventId) : undefined;
  return !!work && work.reverted === null;
}

/** The event ids, among these notifications', whose assignment target had its creation undone; two reads for the whole set (#828). */
export async function assignmentNotificationsReverted(db: DbExecutor, notifications: readonly AssignmentNote[]) {
  const works = await assignmentWorks(db, notifications);
  return new Set([...works].flatMap(([eventId, work]) => work.reverted ? [eventId] : []));
}

type Database = Pick<ReturnType<typeof createDatabase>['db'], 'transaction'>;
/** The callback must synchronously initiate the concrete provider operation, with no preflight await. */
export async function assignmentDeliveryAdmission<T>(db: Database, notificationId: string, send: () => Promise<T>): Promise<
  { status: 'suppressed' } | { status: 'started'; response: T } | { status: 'unknown' }> {
  let initiated = false;
  let admitted: { response: Promise<T> } | null;
  try {
    admitted = await db.transaction(async (tx) => {
      const [notification] = await tx.select({ id: schema.notifications.id, reason: schema.notifications.reason, eventId: schema.notifications.eventId,
        url: schema.notifications.url }).from(schema.notifications).where(eq(schema.notifications.id, notificationId));
      if (!notification) return null;
      if (noticeGroup(notification)) {
        // A giver's group of tasks (#1716, #1727) is sent while one of its tasks still stands, read with the task graph held as for one task.
        const tasks = (await noticeGroupTasks(tx, [notification])).get(notification.id) ?? [];
        if (!tasks.length) return null;
        const located = await tx.selectDistinct({ projectId: schema.projectWorkItems.projectId }).from(schema.projectWorkItems)
          .where(inArray(schema.projectWorkItems.id, tasks));
        await taskGraphRows(tx).lockTaskGraphs(located.map((row) => row.projectId));
        const standing = await tx.select({ id: schema.projectWorkItems.id }).from(schema.projectWorkItems)
          .where(and(inArray(schema.projectWorkItems.id, tasks), isNull(schema.projectWorkItems.creationRevertedAt))).for('share');
        if (!standing.length) return null;
      } else if (notification.reason === 'assigned') {
        if (!notification.eventId) return null;
        const [event] = await tx.select({ data: schema.events.data }).from(schema.events).where(eq(schema.events.id, notification.eventId));
        const workId = (event?.data as { workId?: unknown } | undefined)?.workId;
        if (typeof workId !== 'string') return null;
        const [located] = await tx.select({ projectId: schema.projectWorkItems.projectId }).from(schema.projectWorkItems)
          .where(eq(schema.projectWorkItems.id, workId));
        if (!located) return null;
        await taskGraphRows(tx).lockTaskGraphs([located.projectId]);
        const [work] = await tx.select({ revertedAt: schema.projectWorkItems.creationRevertedAt }).from(schema.projectWorkItems)
          .where(eq(schema.projectWorkItems.id, workId)).for('share');
        if (!work || work.revertedAt) return null;
      }
      initiated = true;
      const response = send();
      // Observe immediately: response rejection can precede the SQL commit. Await only after release.
      void response.catch(() => undefined);
      return { response };
    });
  } catch (error) {
    if (initiated) return { status: 'unknown' };
    throw error;
  }
  if (!admitted) return { status: 'suppressed' };
  // A confirmed SQL transaction must not erase the concrete provider's exception. Only an
  // uncertain transaction after handoff is the typed unknown outcome; the caller owns transport failures.
  return { status: 'started', response: await admitted.response };
}
