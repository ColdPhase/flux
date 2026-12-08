import { fromDrizzle, type PgBoss } from 'pg-boss';
import nodemailer from 'nodemailer';
import {
  assignmentDeliveryAdmission,
  notificationEmailRows,
  notificationFactRows,
  needsYouRows,
  notificationGeneratorRows,
  notificationPreferenceRows,
  pushSubscriptionRepository,
  sql,
  accessReader, eventRepository, type Database, type Transaction
} from '@flux/db';
import {
  NOTIFICATION_EMAIL_JOB,
  PUSH_SEND_JOB,
  channelOn,
  inQuietHours,
  noticeEventKind,
  policySourceReader,
  preferenceRepository,
  type EmailDeliveryUnitOfWork,
  type GeneratorPorts,
  type GeneratorUnitOfWork,
  type NotificationMailConfig,
  type NotificationMailer,
  type NotificationRecord,
} from '@flux/core';

// Worker adapters for notification generation and email (issue #116; #46: the rules live in
// core, the worker composes Drizzle rows, the access policy, pg-boss and SMTP).

function generatorPorts(tx: Transaction, boss: PgBoss): GeneratorPorts {
  const rows = notificationGeneratorRows(tx);
  // Jobs are sent in the generator's transaction, so they commit with their notification rows.
  const queueDb = fromDrizzle(tx as Parameters<typeof fromDrizzle>[0], sql);
  return {
    lockCursor: () => rows.lockCursor(),
    advanceCursor: (seq) => rows.advanceCursor(seq),
    eventsAfter: (seq, limit) => rows.eventsAfter(seq, limit),
    facts: notificationFactRows(tx),
    preferences: preferenceRepository(notificationPreferenceRows(tx)),
    authorizer: policySourceReader(accessReader(tx)),
    insertNotification: (notification) => rows.insertNotification(notification),
    runNotice: (userId, runId) => rows.runNotice(userId, runId),
    async regroupNotice(id, userId, words) {
      await rows.regroupNotice(id, words);
      await needsYouRows(tx).deleteStates(userId, [`note:${id}`]);
    },
    // A push job still queued (created, or waiting to be retried) reads the notification when it is sent (#1716). Its row is held until this
    // transaction commits the new words: pg-boss fetches with SKIP LOCKED, so it cannot be sent with the old ones in between, and one being
    // fetched right now is waited for and then no longer queued, so another is sent.
    pushWaiting: async (job) => (await tx.execute(sql`SELECT 1 FROM pgboss.job WHERE name = ${PUSH_SEND_JOB} AND state IN ('created', 'retry')
      AND data->>'notificationId' = ${job.notificationId} AND data->>'subscriptionId' = ${job.subscriptionId} LIMIT 1 FOR SHARE`)).rows.length > 0,
    followThread: (userId, conversationId) => rows.followThread(userId, conversationId),
    answeredBefore: (userId, notificationId) => needsYouRows(tx).answeredBefore(userId, notificationId),
    deliverableSubscriptions: (userId) => pushSubscriptionRepository(tx).deliverableIdsForUser(userId),
    emailedRecently: (userId, source, since) => rows.emailedRecently(userId, source, since),
    insertEmails: (row) => rows.insertEmails(row),
    enqueuePush: (job) => boss.send(PUSH_SEND_JOB, job, { db: queueDb, singletonKey: `${job.notificationId}:${job.subscriptionId}` }),
    enqueueEmail: (job) => boss.send(NOTIFICATION_EMAIL_JOB, job, { db: queueDb, singletonKey: job.emailId }),
    recordFailure: (eventId, error) => rows.recordFailure(eventId, error),
    deadLetter: (eventId) => rows.deadLetter(eventId),
    recordWait: (event) => rows.recordWait(event),
    eventById: (id) => rows.eventById(id),
    // One stream event per notice, for its person alone by name; its id is the notification's, which the tab then reads (#1243).
    async announceNotices(notices) {
      const events = eventRepository(tx);
      for (const notice of notices) {
        await events.insert({ id: notice.notificationId, kind: noticeEventKind(notice.source.type), objectId: notice.source.id, actorId: notice.actorId,
          data: {}, workspaceId: notice.workspaceId }, [`human:${notice.userId}`]);
      }
    },
    isolate: (work) => tx.transaction(() => work()),
  };
}

export function generatorUnitOfWork(db: Database, boss: PgBoss): GeneratorUnitOfWork {
  return { run: (work) => db.transaction((tx) => work(generatorPorts(tx, boss))) };
}

export function emailUnitOfWork(db: Database, boss: PgBoss): EmailDeliveryUnitOfWork {
  return {
    admitSend: (notificationId, send) => assignmentDeliveryAdmission(db, notificationId, send),
    run: (work) => db.transaction((tx) => {
      const rows = notificationEmailRows(tx);
      const queueDb = fromDrizzle(tx as Parameters<typeof fromDrizzle>[0], sql);
      return work({
        lockEmail: (id) => rows.lockEmail(id),
        mailboxClaimed: (notificationId, exceptId, address) => rows.mailboxClaimed(notificationId, exceptId, address),
        authorizer: policySourceReader(accessReader(tx)),
        preferences: preferenceRepository(notificationPreferenceRows(tx)),
        accountAddress: (userId) => rows.accountAddress(userId),
        extraAddress: (addressId) => rows.extraAddress(addressId),
        markSkipped: (id, reason) => rows.markSkipped(id, reason),
        markSending: (id, address, hash) => rows.markSending(id, address, hash),
        markSent: (id) => rows.markSent(id),
        requeue: (id, error) => rows.requeue(id, error),
        failPermanently: (id, reason, error) => rows.failPermanently(id, reason, error),
        promoteSkippedCopy: (notificationId, exceptId, skipReason) => rows.promoteSkippedCopy(notificationId, exceptId, skipReason),
        // A promoted copy is a new send of a row whose own job already completed (#329).
        enqueueEmail: (job) => boss.send(NOTIFICATION_EMAIL_JOB, job, { db: queueDb, singletonKey: `${job.emailId}:promoted` }),
      });
    }),
  };
}

/** The instance SMTP transport (nodemailer) as the core mail port. */
export function smtpNotificationMailer(config: Extract<NotificationMailConfig, { status: 'available' }>): NotificationMailer & { close(): void } {
  const transport = nodemailer.createTransport(config.smtpUrl);
  return {
    async send(mail) {
      try {
        await transport.sendMail({ from: config.from, to: mail.to, subject: mail.subject, text: mail.text, headers: mail.headers, messageId: mail.messageId });
        return { kind: 'accepted' };
      } catch (error) {
        return { kind: 'failed', message: (error as Error).message };
      }
    },
    close: () => transport.close(),
  };
}

/** Push rechecks the person's current preferences before sending (#116): muted place, push off. */
export function pushPreferenceCheck(db: Database) {
  const preferences = preferenceRepository(notificationPreferenceRows(db));
  return async (userId: string, notification: NotificationRecord) => {
    if (await preferences.quiet(userId, notification.source, notification.reason)) return false;
    return !notification.reason || channelOn(await preferences.get(userId), notification.reason, 'push');
  };
}

/** Push reads the person's "Hide previews" at the moment it sends (#1346), so a switch turned on also covers a push already waiting. */
export function pushHidePreviewsCheck(db: Database) {
  const preferences = preferenceRepository(notificationPreferenceRows(db));
  return async (userId: string) => (await preferences.get(userId)).hidePreviews;
}

/** Push rechecks the person's current quiet hours before sending (#116): inside them nothing is sent, and nothing later (C-31). */
export function pushQuietCheck(db: Database, now = () => new Date()) {
  const preferences = preferenceRepository(notificationPreferenceRows(db));
  return async (userId: string) => inQuietHours(await preferences.get(userId), now());
}
