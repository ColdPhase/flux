import type { PgBoss } from 'pg-boss';
import { PUSH_SEND_JOB, loadPushSenderConfig, vapidSubjectWarning, type PushSendJob } from '@flux/core';
import type { Database } from '@flux/db';
import { createPushAgent, deliverPush, type VapidAuthorizer } from './deliver.js';
import type { ReadingBoard } from './reading.js';

export { createVapidAuthorizer, deliverPush, type VapidAuthorizer } from './deliver.js';
export { RetryableDeliveryError, type DeliveryOutcome } from '@flux/core';

/**
 * Consumes push.send jobs. Without VAPID configuration jobs complete as skipped and the
 * notification stays in the inbox; misconfiguration (partial or mismatched keys) stops startup.
 * `vapid` is the worker's one VAPID authorizer, so every delivery reuses its JWT per push service. `reading` says who looks at what, so a
 * message in the place a person is reading is not pushed to them (#1643).
 */
export async function registerPushWorker(boss: PgBoss, db: Database, vapid: VapidAuthorizer, env: NodeJS.ProcessEnv = process.env, reading?: ReadingBoard['reading']) {
  const config = loadPushSenderConfig(env);
  if (config.status === 'unavailable') console.warn(`${config.reason}; notifications stay in the in-app inbox`);
  const subjectWarning = config.status === 'available' ? vapidSubjectWarning(config.subject) : null;
  if (subjectWarning) console.warn(subjectWarning);
  const agent = config.status === 'available' ? createPushAgent(config) : undefined;
  const log = (message: string, details?: Record<string, unknown>) => console.warn(message, details ?? {});
  await boss.work<PushSendJob>(PUSH_SEND_JOB, async (jobs) => {
    for (const job of jobs) {
      const result = await deliverPush({ db, config, agent, vapid, log, reading }, job.data);
      console.log(JSON.stringify({ job: PUSH_SEND_JOB, id: job.id, subscriptionId: job.data.subscriptionId, ...result }));
    }
  });
  return config.status;
}
