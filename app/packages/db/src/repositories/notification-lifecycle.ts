import { GIVEN_TASKS_URL } from '@flux/contracts';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';
import { taskGraphRows } from './task-graph.js';
import type { createDatabase } from '../index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface AssignmentNote { id?: string; reason: string | null; eventId: string | null; url?: string | null }

/** An agent run's one notification of the tasks it gave a person, once they are more than one (#1716). */
export const givenGroup = (note: { reason: string | null; url?: string | null }) => note.reason === 'assigned' && note.url === GIVEN_TASKS_URL;

/**
 * The tasks each of these grouped notifications (#1716) stands for, by notification id, in the order the run made them: every task its run
 * made that is now the notification's person's, undone ones too. The run is the one whose `work.create` change made the task of the
 * notification's own event. One read for any number of notifications.
 */
export async function runGroupTasks(db: DbExecutor, notes: readonly { id?: string; reason: string | null; url?: string | null }[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(notes.flatMap((note) => (note.id && givenGroup(note) && UUID.test(note.id) ? [note.id] : [])))];
  const found = new Map<string, string[]>();
  if (!ids.length) return found;
  const rows = (await db.execute(sql`SELECT n.id AS note, made.scope_id AS work FROM notifications n
    JOIN events e ON e.id = n.event_id AND e.kind = 'project.work_created.v1'
    JOIN assistant_changes c ON c.project_id = e.object_id AND c.scope_id = (e.data->>'workId')::uuid AND c.operation = 'work.create'
      AND c.run_id IS NOT NULL
    JOIN assistant_changes made ON made.run_id = c.run_id AND made.operation = 'work.create' AND made.scope_id IS NOT NULL
      AND made.state IN ('applied', 'applied_after_wait', 'undone')
    JOIN project_work_items w ON w.id = made.scope_id AND w.owner_user_id = n.user_id
    WHERE n.id = ANY(${sql.param(ids)}::uuid[])
    ORDER BY made.created_at, made.id`)).rows as { note: string; work: string }[];
  for (const row of rows) found.set(row.note, [...(found.get(row.note) ?? []), row.work]);
  return found;
}

/**
 * The task each assignment notification points at, by event id: two reads for any number of notifications (a page of the Inbox, #828),
 * one for their events and one for the tasks those name. A notification that is not an assignment, has no event, or whose event names
 * no task that exists is absent. A run's group (#1716) stands for its tasks: it is undone when every one of them is.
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
  const groups = notifications.filter((note) => note.eventId && givenGroup(note));
  const tasks = groups.length ? await runGroupTasks(db, groups) : new Map<string, string[]>();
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
      if (givenGroup(notification)) {
        // A run's group of tasks (#1716) is sent while one of its tasks still stands, read with the task graph held as for one task.
        const tasks = (await runGroupTasks(tx, [notification])).get(notification.id) ?? [];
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
