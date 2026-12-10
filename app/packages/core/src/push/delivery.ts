import type { NotificationReason, PushPayload } from '@flux/contracts';
import { serverText } from '../i18n/index.js';
import { PUSH_CONTACT_FIX, pushEndpointViolation } from './config.js';
import { readsSource } from './notifications.js';
import type { NotificationRecord, NotificationSourceRef, ProviderDeliveryAdmission, PushDeliveryRepository, PushSender, PushSendJob, PushSendResult, SourceReadAuthorizer, SourceReadDecision } from './ports.js';

export type DeliveryOutcome =
  | { outcome: 'sent'; status: number; preview: PushPayload['preview'] }
  | { outcome: 'removed'; status: number | null; reason: string }
  | { outcome: 'rejected'; status: number | null; reason: string }
  | { outcome: 'skipped'; reason: string };

/** Thrown for 429, 5xx and network failures so the queue retries with bounded backoff. */
export class RetryableDeliveryError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
  }
}

/**
 * Lock-screen privacy rule: the notification's text leaves the server only when the recipient
 * can read its source right now. Otherwise the device gets a fixed title and an opaque id, and
 * the service worker asks the server (which rechecks) for details when the person taps it.
 */
export function buildPushPayload(notification: NotificationRecord, decision: SourceReadDecision, hide: { hidePreviews?: boolean; hiddenTitle?: string; language?: string | null } = {}): PushPayload {
  // The fixed title is written in the recipient's interface language (C-95); the service worker shows it as it shows a hidden preview's.
  const generic: PushPayload = { preview: 'generic', notificationId: notification.id, title: serverText(hide.language)('push.generic.title') };
  if (!readsSource(decision, notification.source)) return generic;
  // "Hide previews" (#1346): only who and where, in the one title the generator wrote from facts, and nothing else: no body, no link, and
  // nothing taken from the notification's own text. Without such a title there is no who and where to say, so the fixed text goes.
  if (hide.hidePreviews) {
    const title = typeof hide.hiddenTitle === 'string' ? hide.hiddenTitle.trim().slice(0, 200) : '';
    return title ? { preview: 'hidden', notificationId: notification.id, title } : generic;
  }
  return withinPushSize({ preview: 'full', notificationId: notification.id, title: notification.title, body: notification.body, url: notification.url ?? '/' });
}

/**
 * The most a push carries, as the JSON the sender encrypts. A push service takes 4,096 bytes of encrypted record (RFC 8030, RFC 8291), and a
 * body of up to 600 characters (`MESSAGE_WORDS`) written as control characters is 3,600 bytes of escapes alone: refused with a 413 (delta review
 * N-P3-7). This leaves room for the encryption's own bytes.
 */
export const PUSH_PAYLOAD_BYTES = 3_000;
const payloadBytes = (payload: PushPayload) => new TextEncoder().encode(JSON.stringify(payload)).length;

/** The payload with its body cut short, at a character and with "…", until the whole fits `PUSH_PAYLOAD_BYTES`. */
function withinPushSize(payload: Extract<PushPayload, { preview: 'full' }>): PushPayload {
  if (payloadBytes(payload) <= PUSH_PAYLOAD_BYTES) return payload;
  const chars = Array.from(payload.body);
  const cut = (length: number) => ({ ...payload, body: length ? `${chars.slice(0, length).join('').trimEnd()}…` : '' });
  let low = 0; let high = chars.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (payloadBytes(cut(middle)) <= PUSH_PAYLOAD_BYTES) low = middle; else high = middle - 1;
  }
  return cut(low);
}

/**
 * The notifications that are a message in a conversation: one that the person is reading is on their screen already (#1643). A call, a task given
 * to them, a review or an invitation is not a message, so it is sent wherever they are.
 */
export const SEEN_WHILE_READING: ReadonlySet<NotificationReason> = new Set<NotificationReason>(['message', 'reply', 'mention', 'question', 'dm']);

export interface DeliveryPorts {
  /** False when the operator has not configured VAPID keys: jobs complete as skipped. */
  available: boolean;
  targets: PushDeliveryRepository;
  authorizer: SourceReadAuthorizer;
  sender: PushSender;
  /** Last admission after async checks; starts the concrete sender while retaining current task lifecycle. */
  admitSend(notificationId: string, send: () => Promise<PushSendResult>): Promise<ProviderDeliveryAdmission<PushSendResult>>;
  /**
   * The recipient's current notification preferences (#116): false when push is now off for the
   * notification's reason or its place is muted. Absent for callers without preferences.
   */
  stillWanted?: (userId: string, notification: NotificationRecord) => Promise<boolean>;
  /**
   * Whether the recipient is looking at this place right now (#1643): a tab of theirs shows that space's conversation or that direct message in a
   * visible window. Safari has no invisible push, so the service worker cannot hide one: the server does not send it. Absent for callers without it.
   */
  reading?: (userId: string, source: NotificationSourceRef) => boolean;
  /** Whether the recipient's current quiet hours cover now: nothing is sent then, and nothing later (C-31). */
  quiet?: (userId: string) => Promise<boolean>;
  /** The recipient's "Hide previews" (#1346) right now: true sends only who and where. Absent for callers without preferences: previews show. */
  hidePreviews?: (userId: string) => Promise<boolean>;
  /** The recipient's interface language (C-95): the fixed text a push carries is written in it. English where absent. */
  language?: (userId: string) => Promise<string>;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

/**
 * Sends one notification to one subscription. Right before sending it rechecks, from current
 * rows, that the subscription and the notification still belong to the recipient, that the
 * subscribing session is still active and that the recipient may still see the source. A
 * device that moved to another account, a signed-out or revoked session and a recipient who
 * lost access receive nothing.
 */
export async function deliverPushJob(ports: DeliveryPorts, job: PushSendJob): Promise<DeliveryOutcome> {
  if (!ports.available) return { outcome: 'skipped', reason: 'push unavailable' };
  const target = await ports.targets.findTarget(job);
  if (!target) return { outcome: 'skipped', reason: 'recipient, subscription or notification no longer matches' };
  const { subscription, notification } = target;

  if (!target.sessionActive) {
    await ports.targets.deleteSubscription(subscription.id);
    return { outcome: 'removed', status: null, reason: 'the subscribing session has ended' };
  }
  if (subscription.expirationTime && subscription.expirationTime.getTime() <= Date.now()) {
    await ports.targets.deleteSubscription(subscription.id);
    return { outcome: 'removed', status: null, reason: 'subscription expired' };
  }
  const decision = await ports.authorizer.canRead(job.userId, notification.source);
  if (!decision.visible) return { outcome: 'skipped', reason: 'recipient can no longer see the notification source' };
  if (ports.stillWanted && !await ports.stillWanted(job.userId, notification)) return { outcome: 'skipped', reason: 'push turned off or place muted' };
  if (await ports.quiet?.(job.userId)) return { outcome: 'skipped', reason: 'quiet hours' };
  if (notification.reason && SEEN_WHILE_READING.has(notification.reason) && ports.reading?.(job.userId, notification.source)) return { outcome: 'skipped', reason: 'the recipient is reading this place' };
  const violation = pushEndpointViolation(subscription.endpoint);
  if (violation) {
    await ports.targets.recordFailure(subscription.id, null);
    return { outcome: 'rejected', status: null, reason: violation };
  }

  const payload = buildPushPayload(notification, decision, { hidePreviews: await ports.hidePreviews?.(job.userId), hiddenTitle: job.hiddenTitle, language: await ports.language?.(job.userId) });
  const admission = await ports.admitSend(notification.id, () => ports.sender.send(subscription, payload));
  if (admission.status === 'suppressed') return { outcome: 'skipped', reason: 'task creation was undone before delivery' };
  if (admission.status === 'unknown') return { outcome: 'skipped', reason: 'delivery outcome unknown after provider admission' };
  const result = admission.response;
  switch (result.kind) {
    case 'accepted':
      await ports.targets.recordSuccess(subscription.id);
      return { outcome: 'sent', status: result.status, preview: payload.preview };
    case 'refused':
      await ports.targets.recordFailure(subscription.id, null);
      return { outcome: 'rejected', status: null, reason: result.reason };
    case 'network':
      await ports.targets.recordFailure(subscription.id, null);
      throw new RetryableDeliveryError(`Push delivery failed: ${result.message}`, null);
    case 'http-error': {
      const { status, body } = result;
      if (status === 404 || status === 410) {
        // The push service says this subscription is gone for good.
        await ports.targets.deleteSubscription(subscription.id);
        return { outcome: 'removed', status, reason: 'push service reports the subscription is gone' };
      }
      await ports.targets.recordFailure(subscription.id, status);
      if (status === 429 || status >= 500) throw new RetryableDeliveryError(`Push service answered ${status}`, status);
      // 400/401/403/413: retrying cannot help. 403 usually means the VAPID key changed since
      // this browser subscribed; the client re-subscribes with the current key on next start.
      // Apple answers 403 BadJwtToken for a contact it cannot reach (#1471): the log says so and how to fix it, where an operator looks.
      const contact = status === 403 && body?.includes('BadJwtToken');
      ports.log?.(contact ? `The push service refused Flux's push contact (403 BadJwtToken), so this device gets no notifications. ${PUSH_CONTACT_FIX}` : 'Push rejected by push service', { status, subscriptionId: subscription.id });
      return { outcome: 'rejected', status, reason: contact ? 'push service refused the push contact (FLUX_VAPID_SUBJECT)' : `push service answered ${status}` };
    }
  }
}
