import { createHash, randomBytes } from 'node:crypto';
import { NOTIFICATION_UNSUBSCRIBE_PATH } from '@flux/contracts';
import { serverText } from '../i18n/index.js';
import { readsSource } from '../push/notifications.js';
import type { EmailDeliveryUnitOfWork, EmailJob, NotificationMailer, OutgoingMail } from './ports.js';
import { NOTIFICATION_EMAIL_QUEUE } from './generate.js';
import { channelOn, inQuietHours } from './preferences.js';

// Notification email (issue #116, founder direction on #44). Email is a channel above the same
// permissioned inbox as push: every message is the same generic notice with an authorized link,
// so it never carries project, person or DM text — not even to someone removed since.

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');

/** Where the one-click unsubscribe goes (RFC 8058) and the page linked from the body. */
export function unsubscribeLinks(origin: string, token: string) {
  const query = `token=${encodeURIComponent(token)}`;
  return { oneClick: `${origin}${NOTIFICATION_UNSUBSCRIBE_PATH}?${query}`, page: `${origin}/unsubscribe?${query}` };
}

/** The whole email: a fixed subject and body in the recipient's interface language (C-95), an in-app link that rechecks access, and unsubscribe. */
export function buildNotificationEmail(input: { origin: string; to: string; emailId: string; notificationId: string; token: string; company?: string | null; language?: string | null }): OutgoingMail {
  const { origin, to, emailId, notificationId, token, company } = input;
  const text = serverText(input.language);
  const links = unsubscribeLinks(origin, token);
  const host = new URL(origin).hostname || 'flux.invalid';
  const body = [
    text('email.notification.intro', { company: company || 'none' }),
    '',
    text('email.notification.open'),
    `${origin}/inbox/${notificationId}`,
    '',
    text('email.notification.privacy'),
    `${origin}/settings/notifications`,
    '',
    // Each email's link switches off the address it came to (C-49); the person's other addresses keep their own switches.
    text('email.notification.stop'),
    links.page,
    '',
  ].join('\n');
  return {
    to,
    subject: text('email.notification.subject'),
    text: body,
    messageId: `<notification-${emailId}@${host}>`,
    headers: {
      'List-Unsubscribe': `<${links.oneClick}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Auto-Submitted': 'auto-generated',
      'X-Auto-Response-Suppress': 'All',
    },
  };
}

/** Why a copy was not sent: another copy of the notification already goes to this mailbox. */
export const SAME_MAILBOX_SKIP = 'this mailbox already gets this notification';
/** Why a copy ended unsent after its last SMTP attempt failed. */
export const PERMANENT_FAILURE_SKIP = 'delivery failed permanently';

export type EmailOutcome =
  | { outcome: 'sent'; addressKind: 'account' | 'extra' }
  | { outcome: 'skipped'; reason: string }
  /** The last attempt failed; `promoted` is the same-mailbox copy queued in its place, if any (#329). */
  | { outcome: 'failed'; reason: string; promoted: string | null }
  /** Provider handoff occurred but its admission transaction is uncertain; retain the sending mailbox claim. */
  | { outcome: 'unknown'; reason: string };

/** Thrown when SMTP did not accept the message, so the queue retries with bounded backoff. */
export class RetryableEmailError extends Error {}

export interface EmailDeliveryOptions {
  /** False without SMTP: queued rows are skipped. */
  available: boolean;
  origin: string;
  uow: EmailDeliveryUnitOfWork;
  mailer: NotificationMailer;
  /** The company's name for the email (the guide), or null while it has the name setup gave it. */
  company?: () => Promise<string | null>;
  /** The recipient's interface language (C-95): the email is written in it. English where absent. */
  language?: (userId: string) => Promise<string>;
  now?: () => Date;
  /** SMTP attempts per row before a failure is permanent: the queue's retries plus the first try. */
  maxAttempts?: number;
}

/**
 * Sends one queued notification email at most once. In a first transaction it locks the row,
 * rechecks that the recipient can read the source now, that their preferences still want email
 * for this reason and place and that the address is still theirs and switched on (and verified, for an extra one),
 * and marks the row `sending` with a fresh unsubscribe token. Only then does it talk to SMTP. A
 * row that is not `queued` is never sent again, so a retry after an uncertain send (the process
 * died after SMTP accepted) cannot duplicate it; a failure SMTP reports puts it back to queued,
 * until the last attempt, which ends the row and promotes a same-mailbox copy that was skipped.
 */
export async function deliverNotificationEmail(options: EmailDeliveryOptions, job: EmailJob): Promise<EmailOutcome> {
  const claim = await options.uow.run(async (ports) => {
    const row = await ports.lockEmail(job.emailId);
    if (!row) return { skip: 'email no longer exists' } as const;
    if (row.status !== 'queued') return { skip: `already ${row.status}` } as const;
    const skip = async (reason: string) => { await ports.markSkipped(row.id, reason); return { skip: reason } as const; };
    if (row.lifecycleActive === false) return skip('task creation was undone');
    if (row.aiOff) return skip('AI is off in this space');
    if (!options.available) return skip('email is not configured');
    const { notification } = row;
    if (!readsSource(await ports.authorizer.canRead(row.userId, notification.source), notification.source)) return skip('recipient can no longer read the source');
    const preferences = await ports.preferences.get(row.userId);
    if (notification.reason && !channelOn(preferences, notification.reason, 'email')) return skip('email turned off for this reason');
    if (await ports.preferences.quiet(row.userId, notification.source, notification.reason)) return skip('place muted');
    let address: string | null;
    if (row.addressKind === 'account') {
      if (!preferences.accountEnabled) return skip('address switched off');
      address = await ports.accountAddress(row.userId);
    } else {
      const extra = row.addressId ? await ports.extraAddress(row.addressId) : null;
      if (!extra) return skip('address removed');
      if (!extra.verified) return skip('no verified address');
      if (!extra.enabled) return skip('address switched off');
      address = extra.email;
    }
    if (!address) return skip('no verified address');
    // One message per actual mailbox: the account and the extra address can be the same one,
    // including after an identity email change between queueing and sending (#113).
    if (await ports.mailboxClaimed(notification.id, row.id, address)) return skip(SAME_MAILBOX_SKIP);
    // Quiet hours are the person's current choice, not the one at enqueue time: inside them nothing is sent, and nothing later (C-31).
    if (inQuietHours(preferences, options.now?.() ?? new Date())) return skip('quiet hours');
    const token = newToken();
    await ports.markSending(row.id, address, hashToken(token));
    return { row, address, token } as const;
  });
  if ('skip' in claim) return { outcome: 'skipped', reason: claim.skip! };

  const { row, address, token } = claim;
  const company = await options.company?.() ?? null;
  const mail = buildNotificationEmail({ origin: options.origin, to: address, emailId: row.id, notificationId: row.notification.id, token, company, language: await options.language?.(row.userId) });
  const admission = await options.uow.admitSend(row.notification.id, () => options.mailer.send(mail));
  if (admission.status === 'unknown') {
    // SMTP may already have accepted it. A skipped row would free its mailbox for another copy.
    // The sending claim is terminal here: no requeue, promotion or second provider handoff.
    return { outcome: 'unknown', reason: 'delivery outcome unknown after provider admission' };
  }
  if (admission.status === 'suppressed') {
    const reason = 'task creation was undone before delivery';
    await options.uow.run((ports) => ports.markSkipped(row.id, reason));
    return { outcome: 'skipped', reason };
  }
  const result = admission.response;
  if (result.kind === 'failed') {
    const maxAttempts = options.maxAttempts ?? NOTIFICATION_EMAIL_QUEUE.retryLimit + 1;
    if (row.attempts + 1 < maxAttempts) {
      await options.uow.run((ports) => ports.requeue(row.id, result.message));
      throw new RetryableEmailError(`SMTP did not accept the notification email: ${result.message}`);
    }
    // The last attempt failed, so this copy is never sent. A copy of the same notification that
    // was skipped because this one had the mailbox is queued in its place (#329), exactly once:
    // both rows are locked, and only the row still `sending` can end and promote. The promoted
    // copy goes through the whole claim again, so access, preferences and address are rechecked.
    const promoted = await options.uow.run(async (ports) => {
      await ports.lockEmail(row.id);
      if (!(await ports.failPermanently(row.id, PERMANENT_FAILURE_SKIP, result.message))) return null;
      const sibling = await ports.promoteSkippedCopy(row.notification.id, row.id, SAME_MAILBOX_SKIP);
      if (sibling) await ports.enqueueEmail({ emailId: sibling });
      return sibling;
    });
    return { outcome: 'failed', reason: PERMANENT_FAILURE_SKIP, promoted };
  }
  await options.uow.run((ports) => ports.markSent(row.id));
  return { outcome: 'sent', addressKind: row.addressKind };
}
