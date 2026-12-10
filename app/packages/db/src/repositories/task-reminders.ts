import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';

/**
 * A person's own reminders on tasks (#1697, C-94, migration 0126): one for each person and task. These rows make no access decisions: the use
 * cases check that the person reads the task, and the worker's tick checks it again when the reminder is due.
 */
const r = schema.taskReminders;

export interface DueReminder { userId: string; workId: string; workspaceId: string; projectId: string; remindAt: Date }

export function taskReminderRows(db: DbExecutor) {
  return {
    async find(userId: string, workId: string): Promise<Date | null> {
      const [row] = await db.select({ at: r.remindAt }).from(r).where(and(eq(r.userId, userId), eq(r.workId, workId)));
      return row?.at ?? null;
    },
    /** Sets or moves the person's reminder on the task: one row for each person and task. */
    async put(scope: { workspaceId: string; projectId: string }, userId: string, workId: string, at: Date): Promise<void> {
      await db.insert(r).values({ userId, workId, workspaceId: scope.workspaceId, projectId: scope.projectId, remindAt: at })
        .onConflictDoUpdate({ target: [r.userId, r.workId], set: { remindAt: at } });
    },
    async remove(userId: string, workId: string): Promise<boolean> {
      const removed = await db.delete(r).where(and(eq(r.userId, userId), eq(r.workId, workId))).returning({ id: r.workId });
      return removed.length > 0;
    },
    /**
     * Takes one reminder that is due at `now`, the earliest first, removing it: held by this transaction, so a second worker (or the same tick sent
     * twice) skips it and takes the next, and a transaction that fails afterwards gives it back. `null` when none is due.
     */
    async takeDue(now: Date): Promise<DueReminder | null> {
      const taken = await db.execute(sql`DELETE FROM task_reminders WHERE (user_id, work_id) IN (
          SELECT user_id, work_id FROM task_reminders WHERE remind_at <= ${now.toISOString()}::timestamptz ORDER BY remind_at, user_id, work_id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING user_id, work_id, workspace_id, project_id, remind_at`);
      const row = taken.rows[0] as { user_id: string; work_id: string; workspace_id: string; project_id: string; remind_at: Date | string } | undefined;
      return row ? { userId: row.user_id, workId: row.work_id, workspaceId: row.workspace_id, projectId: row.project_id, remindAt: new Date(row.remind_at) } : null;
    },
    /** Whether the task still exists and has not been undone (a reminder on one is dropped). */
    async taskLives(workId: string): Promise<boolean> {
      const [row] = await db.select({ id: schema.projectWorkItems.id }).from(schema.projectWorkItems)
        .where(and(eq(schema.projectWorkItems.id, workId), sql`${schema.projectWorkItems.creationRevertedAt} IS NULL`));
      return !!row;
    },
  };
}
