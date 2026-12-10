import { randomUUID } from 'node:crypto';
import type { PgBoss } from 'pg-boss';
import { TASK_REMINDER_DUE_EVENT } from '@flux/contracts';
import { eventAudience, TASK_REMINDER_TICK_JOB } from '@flux/core';
import { taskReminderRows, type Database, type DbExecutor } from '@flux/db';
import { eventPorts } from '../events.js';

// Personal reminders on tasks (#1697, C-94). One singleton tick a minute fires what is due. A reminder is taken and removed in the transaction that
// records its event, to its person alone, so it fires once however often the tick runs; the notification generator then makes the Inbox item and
// the push (with the person's level, mutes and quiet hours) from that event. A person who can no longer read the task, and a task that was undone, make
// no event: the reminder is dropped.

const BATCH = 100;
export interface ReminderTickResult { fired: number; dropped: number }

/** Fires every reminder that is due at `now`, one transaction each. */
export async function fireDueReminders(db: Database, now: Date = new Date()): Promise<ReminderTickResult> {
  const result = { fired: 0, dropped: 0 };
  for (let count = 0; count < BATCH; count++) {
    const outcome = await db.transaction(async (tx) => {
      const rows = taskReminderRows(tx as unknown as DbExecutor);
      const due = await rows.takeDue(now);
      if (!due) return null;
      const person = `human:${due.userId}`;
      const ports = eventPorts(tx);
      const reads = (await eventAudience(ports, { kind: TASK_REMINDER_DUE_EVENT, workspaceId: due.workspaceId, objectId: due.projectId })).includes(person);
      if (!reads || !await rows.taskLives(due.workId)) return 'dropped' as const;
      await ports.repository.insert({ id: randomUUID(), kind: TASK_REMINDER_DUE_EVENT, objectId: due.projectId, actorId: person, data: { workId: due.workId },
        workspaceId: due.workspaceId }, [person]);
      return 'fired' as const;
    });
    if (!outcome) break;
    result[outcome]++;
  }
  return result;
}

/** The per-minute tick (`work.reminders.tick.v1`). */
export async function registerReminderTick(boss: PgBoss, db: Database, options: { log?: (line: Record<string, unknown>) => void } = {}) {
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  await boss.work(TASK_REMINDER_TICK_JOB, async () => {
    const result = await fireDueReminders(db);
    if (result.fired || result.dropped) log({ job: TASK_REMINDER_TICK_JOB, ...result });
  });
  await boss.schedule(TASK_REMINDER_TICK_JOB, '* * * * *');
}
