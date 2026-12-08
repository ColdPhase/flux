import type { NotificationReason, NotificationSourceRef, NotificationSourceType, PushPayload } from '@flux/contracts';

/**
 * Ports of the notification and Web Push use cases (issues #41, #46). Core defines what it
 * needs; the server and worker implement these with Drizzle, pg-boss, the access policy and
 * web-push, and pass them in. Nothing in `packages/core/src/push` imports those libraries.
 */

export type { NotificationSourceRef, NotificationSourceType };

/** Names the source object; the workspace is taken from the object itself, not from the caller. */
export interface SourceLookup {
  type: NotificationSourceType;
  id: string;
}

/** The access policy's answer for `<source.type>.read` by a person, read from current rows. */
export interface SourceReadDecision {
  visible: boolean;
  allowed: boolean;
  /** The workspace the source lives in, or null when it is not visible. */
  workspaceId: string | null;
}

/** Adapter over the core access policy (`authorize`). */
export interface SourceReadAuthorizer {
  canRead(userId: string, source: SourceLookup): Promise<SourceReadDecision>;
}

export interface NotificationRecord {
  id: string;
  userId: string;
  source: NotificationSourceRef;
  title: string;
  body: string;
  url: string | null;
  createdAt: Date;
  readAt: Date | null;
  /** Why it exists (#116); null for notifications created directly through `createNotification`. */
  reason: NotificationReason | null;
  /** Set when it tells the asker that their question was answered (#1424 decision 1), as the generator recorded it. */
  answer?: boolean;
  /** Who it comes from (#1243, #1424): the actor of the event it was made from, with its id, so an agent gets its colour (#1528). */
  from?: { kind: 'human' | 'agent'; id: string; name: string } | null;
  /**
   * The task this `assigned` notification gave its recipient (#1424 C): its event named them as `assignedTo`. Absent on every other
   * notification, a "waiting for you" or "can continue" one included. Read with `from` only.
   */
  given?: string;
  /**
   * An agent run's one notification of the tasks it gave its recipient (#1716): those tasks, in the order the run made them, every one the run
   * made that is now theirs (undone ones too). Absent on every other notification. Read with `from` only.
   */
  group?: string[];
}

/** `aiOrigin` (F-029) is required of every writer: whether the notification came from AI work, by its actor or source. */
export type NewNotification = Omit<NotificationRecord, 'createdAt' | 'readAt' | 'reason'> & { aiOrigin: boolean };

export interface NotificationRepository {
  insert(notification: NewNotification): Promise<void>;
  /** The recipient's own row by id, without any access decision. */
  findForRecipient(userId: string, id: string): Promise<NotificationRecord | null>;
  /**
   * Newest first, only rows whose source the recipient may currently read, filtered with the
   * access policy's list conditions before the limit and in the unread count.
   */
  listReadable(userId: string, limit: number, options?: { from?: boolean }): Promise<{ items: NotificationRecord[]; unread: number }>;
  /** Sets read_at once; returns the stored time, or null when the row is not the recipient's. */
  markRead(userId: string, id: string): Promise<Date | null>;
  /** Marks every unread inbox row of the recipient read (#116); returns how many changed. */
  markAllRead(userId: string): Promise<number>;
}

export interface PushSubscriptionRecord {
  id: string;
  userId: string;
  /** The auth session that subscribed. Ending it deletes the subscription. */
  sessionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  expirationTime: Date | null;
  deviceLabel: string | null;
  userAgent: string | null;
  createdAt: Date;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastFailureStatus: number | null;
}

export interface PushSubscriptionValues {
  userId: string;
  sessionId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  expirationTime: Date | null;
  deviceLabel: string | null;
  userAgent: string | null;
}

export interface PushSubscriptionRepository {
  listForUser(userId: string): Promise<PushSubscriptionRecord[]>;
  countForUser(userId: string): Promise<number>;
  endpointExists(endpoint: string): Promise<boolean>;
  /**
   * Insert, or move the endpoint's row to these values (new session; a new user only with the same browser keys); `created` tells which.
   * Null when the endpoint's row is another account's and the keys differ (#1347).
   */
  upsertByEndpoint(id: string, values: PushSubscriptionValues): Promise<{ record: PushSubscriptionRecord; created: boolean } | null>;
  deleteForUser(userId: string, id: string): Promise<boolean>;
  /** Subscriptions of the user whose session is still active. */
  deliverableIdsForUser(userId: string): Promise<string[]>;
}

/** One job per (notification, subscription). */
export interface PushSendJob {
  notificationId: string;
  subscriptionId: string;
  /** The recipient at enqueue time; the worker rechecks ownership, session and source access. */
  userId: string;
  /**
   * What "Hide previews" sends (#1346): who and where in fixed words ("Ada mentioned you in Tool library"), written by the generator
   * from facts it already read, never content. Absent for a notification made without a reason or person: it then sends the fixed text.
   */
  hiddenTitle?: string;
}

/**
 * The background job queue, bound to the caller's transaction: a job commits with the rows that
 * describe it, or not at all. Each use case depends on the jobs it sends (#87).
 */
export interface JobQueue {
  /** Enqueues in the unit of work's transaction; returns the job id (null when deduplicated). */
  enqueuePushSend(job: PushSendJob): Promise<string | null>;
}

export interface NotificationPorts {
  authorizer: SourceReadAuthorizer;
  notifications: NotificationRepository;
  subscriptions: PushSubscriptionRepository;
  queue: Pick<JobQueue, 'enqueuePushSend'>;
}

/** Runs `work` in one transaction: the inbox row and its push jobs commit together or not at all. */
export interface NotificationUnitOfWork {
  run<T>(work: (ports: NotificationPorts) => Promise<T>): Promise<T>;
}

/** What the worker needs about one job, read from current rows. */
export interface PushDeliveryTarget {
  subscription: PushSubscriptionRecord;
  notification: NotificationRecord;
  /** The subscribing session exists and has not expired. */
  sessionActive: boolean;
}

export interface PushDeliveryRepository {
  /** The subscription and notification of the job, both still owned by `job.userId`, or null. */
  findTarget(job: PushSendJob): Promise<PushDeliveryTarget | null>;
  deleteSubscription(id: string): Promise<void>;
  recordSuccess(id: string): Promise<void>;
  recordFailure(id: string, status: number | null): Promise<void>;
}

export type PushSendResult =
  | { kind: 'accepted'; status: number }
  /** `body`: the start of the push service's answer, which names the cause for some (Apple: `{"reason":"BadJwtToken"}`). */
  | { kind: 'http-error'; status: number; body?: string }
  /** Refused before any request, e.g. the endpoint resolves to a private address. */
  | { kind: 'refused'; reason: string }
  | { kind: 'network'; message: string };

/** A concrete provider call starts under a current lifecycle fence; response awaits happen after release. */
export type ProviderDeliveryAdmission<T> = { status: 'suppressed' } | { status: 'started'; response: T } | { status: 'unknown' };

/** Encrypts and signs the payload and POSTs it to the push service (web-push adapter). */
export interface PushSender {
  send(subscription: PushSubscriptionRecord, payload: PushPayload): Promise<PushSendResult>;
}
