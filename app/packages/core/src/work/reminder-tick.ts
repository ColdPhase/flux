// The per-minute tick of personal reminders (#1697, C-94). Every minute one worker runs it (pg-boss gives the scheduled job a singleton slot per
// minute), and it is also safe if two do or if it is sent twice: a reminder is taken with FOR UPDATE SKIP LOCKED and removed in the same transaction that
// records its event, so it fires once, and a transaction that fails gives it back. Nothing is lost by a worker that was down: what came due meanwhile
// fires at the next tick (once each), and a clock set back fires nothing twice because a fired reminder no longer exists.

export const TASK_REMINDER_TICK_JOB = 'work.reminders.tick.v1';
/** One active tick at a time across workers; never retried, a lost tick is simply the next minute's. */
export const TASK_REMINDER_TICK_RETRY = { retryLimit: 0, expireInSeconds: 300, heartbeatSeconds: 30, deleteAfterSeconds: 24 * 3600 };
export const TASK_REMINDER_TICK_QUEUE = { policy: 'singleton' as const, ...TASK_REMINDER_TICK_RETRY };
