import type { NotificationReason } from '@flux/contracts';
import type { NotificationSourceRef, PushSendJob, SourceLookup, SourceReadAuthorizer } from '../push/ports.js';
import type { StoredPreferences } from './preferences.js';

/**
 * Ports of notification generation, preferences, delivery addresses and email (issue #116).
 * Core declares them; `@flux/db` rows, the access policy, pg-boss and SMTP implement them in the
 * worker and server. Nothing in `packages/core/src/notifications` imports those libraries.
 */

/** A committed event as the generator reads it: identifiers only, as recorded. */
export interface GeneratorEvent {
  id: string;
  seq: number;
  kind: string;
  workspaceId: string;
  objectId: string;
  /** `<kind>:<id>` of the principal that caused it. */
  actorId: string;
  data: Record<string, unknown>;
}

export interface DocCommentMessageFacts {
  messageId: string; commentId: string; docId: string; projectId: string; projectName: string; workspaceId: string;
  /** The person who wrote it (null once deleted) and the local client that posted it for them (LC-2). */
  authorId: string | null; via: string | null; body: string;
  /** The passage's words, the thread's starter and who wrote in the thread before this message. */
  quote: string; starterId: string | null; earlierAuthors: string[];
  pageTitle: string; pageAuthorId: string | null;
}

export interface ProjectMessageFacts {
  attachmentCount?: number;
  id: string;
  workspaceId: string;
  projectId: string;
  projectName: string;
  conversationId: string;
  /** The conversation's opening message, its stable label. */
  opening: string;
  conversationCreatedBy: { kind: 'human' | 'agent'; id: string };
  author: { kind: 'human' | 'agent'; id: string };
  authorName: string | null;
  /** An agent author's owner, for its one label "Planner · Ada's agent" (#1364). */
  authorOwnerId?: string | null;
  /** That owner left the company or was removed, and has not come back: "Planner · Stefan Kowal (removed)'s agent" (#1424, 2026-11-17). */
  authorOwnerRemoved?: boolean;
  /** The name of the local client or assistant that posted for its author (LC-2, AG-4 Show everyone): the author stays the person, and the notice says so. */
  via?: string | null;
  /** `via` names an agent whose answer the author showed everyone (the message has its colour), not a local client (#1424). */
  viaAgent?: boolean;
  body: string;
  sequence: number;
  /** People who wrote in the conversation before this message. */
  earlierAuthors: string[];
  /**
   * What people chose for this thread (#1249): `true` follows it, `false` unfollows it, whatever the defaults say (the starter and earlier
   * writers follow). Absent for a person who made no choice. Absent altogether when the store has none.
   */
  threadFollows?: { userId: string; following: boolean }[];
  /**
   * The decision this conversation is the one discussion of (#1424): its title (for the notice's words) and who a question that names
   * nobody asks, its proposer or an agent proposer's owner (persona round 8 P2 3). Absent for any other conversation.
   */
  decision?: { title: string; askee: string | null } | null;
  /** This conversation is a task's one discussion (#868): on the task's card, never a message of the space's stream. Absent for any other conversation. */
  inTask?: boolean;
  /** Set when the message carries an agent's question card (#347 S14): the one person asked and the question text. */
  asked?: { userId: string; question: string } | null;
  /**
   * What other people wrote at this message's level after its author last wrote there (a space's conversation; a direct message's roots
   * or one of its threads), newest first and at most 20, each with whether it reached the author's Inbox as a question to them
   * (`askedAuthor`): such a question is answered by this message, so its asker is told (#1424 decision 1). Absent when the store does not read it.
   */
  since?: { authorId: string; askedAuthor: boolean }[];
  /**
   * For a line a server agent wrote (an assistant run's blocker or result, a task's report): its owner, the only person it may notify
   * (#1089, F-036 AG-4: an agent sends no message to another person by itself). The line still shows in the discussion. Absent for a
   * person's line and for a local client's, which writes as its person (LC-2).
   */
  onlyNotifies?: string | null;
}

/** A person's message in a space that may still ask someone who joins later (personas-27): newest first, see `joinQuestions`. */
export interface JoinQuestionFacts {
  id: string;
  projectId: string;
  projectName: string;
  conversationId: string;
  authorId: string;
  via?: string | null;
  viaAgent?: boolean;
  body: string;
  attachmentCount?: number;
}

export interface DmMessageFacts {
  id: string;
  workspaceId: string;
  dmId: string;
  kind: 'pair' | 'group';
  title: string | null;
  authorId: string;
  /** The assistant whose answer the author posted with Show everyone (#842). */
  via?: string | null;
  /** `via` names an agent (the message has its colour), as `ProjectMessageFacts.viaAgent` (#1424). */
  viaAgent?: boolean;
  body: string;
  participantIds: string[];
  /**
   * What other people wrote at this message's level after its author last wrote there (a space's conversation; a direct message's roots
   * or one of its threads), newest first and at most 20, each with whether it reached the author's Inbox as a question to them
   * (`askedAuthor`): such a question is answered by this message, so its asker is told (#1424 decision 1). Absent when the store does not read it.
   */
  since?: { authorId: string; askedAuthor: boolean }[];
}

/** `ownerUserIds`: the people among its owners (#1669), in the order they were added. */
export interface WorkFacts { id: string; projectId: string; projectName: string; title: string; number: number; ownerUserIds: string[]; waitingForUserId: string | null; status: string; blocker: string | null; dropped: boolean }

export interface ReviewFacts {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  by: { kind: 'human' | 'agent'; id: string };
  /** People who own work this decision affects. */
  workOwners: string[];
  /** The person who owns the agent that produced it, when an agent did. */
  agentOwner: string | null;
}

/**
 * A live invitation that still asks something of its recipient: it exists, is `pending`, and
 * its session is `available` (#62). The anchor label is project-level text the recipient could
 * read when invited (a conversation's opening message, a work item or doc title).
 */
export interface LiveInvitationFacts {
  id: string;
  sessionId: string;
  projectId: string;
  projectName: string;
  inviterId: string;
  recipientId: string;
  anchor: { type: 'space' | 'conversation' | 'work' | 'doc'; label: string };
}

export interface LiveSessionFacts {
  id: string;
  projectId: string;
  projectName: string;
  startedBy: string;
  anchor: LiveInvitationFacts['anchor'];
}

/**
 * A change an agent prepared that still waits for its owner's OK (#1186), with what the notification says about it: the agent's name,
 * the first waiting change in words ("Add “Order probes”") and the group the Inbox shows it in (the run, or the local client).
 */
export interface WaitingChangeFacts {
  id: string;
  projectId: string;
  projectName: string;
  ownerUserId: string;
  agentName: string;
  group: string;
  words: string;
}

/**
 * The tasks one giver gave a person (#1716), or made wait for them (#1727), within 10 minutes (`GIVEN_TASKS_WINDOW_MS`). The giver is the
 * agent that made the task, a server agent or the agent behind a local client's connection. It comes with its name and owner (marked when
 * removed from the company), the person's notification whose window this task is in, if there is one, and how many of that window's tasks
 * are the person's now (theirs, or still waiting for them) and not undone. The window starts at that notification's event, or at this
 * task's when there is none.
 */
export interface GivenTasksFacts {
  agentName: string;
  ownerId: string;
  ownerRemoved: boolean;
  count: number;
  notice: { id: string; title: string; body: string; url: string | null } | null;
}

/** Current domain rows the generator needs to explain an event. No access decisions. */
export interface NotificationFacts {
  /** Human user ids in the event's recorded audience (`event_audience`, decided at write time). */
  audience(eventId: string): Promise<string[]>;
  projectMessage(messageId: string): Promise<ProjectMessageFacts | null>;
  /** A message of a comment thread on a Wiki page (C-85 (21)); null once it is gone. */
  docCommentMessage?(messageId: string): Promise<DocCommentMessageFacts | null>;
  dmMessage(dmId: string, messageId: string): Promise<DmMessageFacts | null>;
  work(workId: string): Promise<WorkFacts | null>;
  decision(decisionId: string): Promise<ReviewFacts | null>;
  /** Null unless the invitation is still pending and its session still available. */
  liveInvitation(invitationId: string): Promise<LiveInvitationFacts | null>;
  /** A call that is still on (F-041), with who started it and its place; null once it ended. */
  liveSession(sessionId: string): Promise<LiveSessionFacts | null>;
  /** Null unless the change still waits for its owner's OK (#1186). */
  waitingChange(changeId: string): Promise<WaitingChangeFacts | null>;
  /** The tasks the agent `agentId` gave `userId` in the 10 minutes this task's creation event is in (#1716). Absent: no task is grouped. */
  givenTasks?(eventId: string, agentId: string, userId: string): Promise<GivenTasksFacts | null>;
  /**
   * The same for the tasks the agent made wait for `userId` (#1727, a group of its own): the notice is their notification of such a task, and
   * the count is those that still wait for them now (blocked, waiting for them, not undone).
   */
  waitingTasks?(eventId: string, agentId: string, userId: string): Promise<GivenTasksFacts | null>;
  names(userIds: string[]): Promise<Map<string, string>>;
  /**
   * Of these people, who chose the level "Everything": only they get a `message` notification (C-65, #1550), which `channelsOf` gives no
   * channel to at any other level. Asked once for a message's whole audience, so a space of hundreds is not read one person at a time.
   * Absent when the store does not read it: every person is then a candidate and `deliver` decides.
   */
  everythingLevel?(userIds: string[]): Promise<Set<string>>;
  /** F-030: the workspace's visible name when it is encrypted, else null. */
  sealedWorkspace?(workspaceId: string): Promise<{ name: string } | null>;
  /**
   * For someone who joined a space (`projectId`) or the company (its open spaces, `workspaceId`) (personas-27): people's messages there of the last
   * `days` days, newest first (at most 200), that are still open (nobody but their author wrote in their thread after them), not removed, not
   * the joiner's own, and of which the joiner was not told yet (no notification of theirs opens them). The generator picks a question naming them.
   */
  joinQuestions?(userId: string, place: { projectId: string } | { workspaceId: string }, days: number): Promise<JoinQuestionFacts[]>;
}

export type EmailAddressKind = 'account' | 'extra';

/** Stored rows only; `find` answers null for someone who never changed anything. */
export interface PreferenceStore {
  find(userId: string): Promise<StoredPreferences | null>;
  save(userId: string, preferences: StoredPreferences): Promise<void>;
  isMuted(userId: string, source: { type: string; id: string }): Promise<boolean>;
  mutes(userId: string): Promise<{ type: 'project' | 'dm'; id: string }[]>;
  setMuted(userId: string, source: { type: 'project' | 'dm'; id: string }, muted: boolean): Promise<void>;
  /**
   * Reads the person's row locked (creating it with the defaults if missing), applies `change`
   * and writes the result, in one transaction, so concurrent partial changes never overwrite
   * each other. Returns what was stored.
   */
  modify?(userId: string, change: (current: StoredPreferences) => StoredPreferences): Promise<StoredPreferences>;
}

export interface PreferenceRepository {
  /** Stored preferences, or the defaults for someone who never changed them. */
  get(userId: string): Promise<StoredPreferences>;
  save(userId: string, preferences: StoredPreferences): Promise<void>;
  isMuted(userId: string, source: { type: string; id: string }): Promise<boolean>;
  /**
   * Whether the person's mute keeps a notice of this reason from them (#1249): the place is muted and the reason is an ordinary message (a
   * reply or a direct message), not something that needs them. The one place that decides, for the notice, the push and the email alike.
   */
  quiet(userId: string, source: { type: string; id: string }, reason: NotificationReason | null | undefined): Promise<boolean>;
  mutes(userId: string): Promise<{ type: 'project' | 'dm'; id: string }[]>;
  setMuted(userId: string, source: { type: 'project' | 'dm'; id: string }, muted: boolean): Promise<void>;
  /** Atomic read-change-write of the person's preferences (see `PreferenceStore.modify`). */
  modify(userId: string, change: (current: StoredPreferences) => StoredPreferences): Promise<StoredPreferences>;
}

export interface GeneratedNotification {
  id: string;
  userId: string;
  source: NotificationSourceRef;
  reason: NotificationReason;
  eventId: string;
  title: string;
  body: string;
  url: string;
  inInbox: boolean;
  /** F-029: from AI work, by the event's actor or the source's author. */
  aiOrigin: boolean;
  /** The notice tells the asker that their question was answered (#1424 decision 1): the Inbox names it a Reply. */
  answer?: boolean;
  /** Who it comes from, the one its title names (`human:<id>`, `agent:<id>`): the Inbox's face and name for it. */
  from: string;
}

export interface EmailJob { emailId: string }

export interface GeneratorPorts {
  /** Locks the generator's position for this transaction and returns it. */
  lockCursor(): Promise<number>;
  advanceCursor(seq: number): Promise<void>;
  eventsAfter(seq: number, limit: number): Promise<GeneratorEvent[]>;
  facts: NotificationFacts;
  preferences: PreferenceRepository;
  authorizer: SourceReadAuthorizer;
  /** Inserts once per (recipient, event); false when it already exists. */
  insertNotification(notification: GeneratedNotification): Promise<boolean>;
  /**
   * Writes the new words of the one notification of the tasks a giver gave a person (#1716, `GivenTasksFacts.notice`): it is unread and the newest again, and the person's Done or Not now of its Inbox item is
   * forgotten, so the item is there again with the new task.
   */
  regroupNotice?(id: string, userId: string, words: { title: string; body: string; url: string }): Promise<void>;
  /** Whether a push of this notification to this subscription is queued and not sent yet: it will say the notification's words as they are then. */
  pushWaiting?(job: PushSendJob): Promise<boolean>;
  deliverableSubscriptions(userId: string): Promise<string[]>;
  /** Whether an email about the same source was queued for this person since `since`. */
  emailedRecently(userId: string, source: SourceLookup, since: Date): Promise<boolean>;
  /**
   * Queues one copy of the notification for each address that is switched on: the sign-in address when `account` is true, and every
   * confirmed extra address whose switch is on. Returns the ids of the copies it inserted (none that already exist).
   */
  insertEmails(row: { notificationId: string; userId: string; account: boolean }): Promise<string[]>;
  enqueuePush(job: PushSendJob): Promise<string | null>;
  enqueueEmail(job: EmailJob): Promise<string | null>;
  /**
   * A person mentioned or asked in a thread follows it, unless they already chose either way (#1249). Absent for callers without
   * follow storage.
   */
  followThread?(userId: string, conversationId: string): Promise<void>;
  /**
   * A question or mention stored after its person already wrote in the same place after its message (founder check, Hubert 2026-11-18):
   * read and marked done, as their reply would have taken it. True when it was taken out. Absent for callers without the Inbox's state.
   */
  answeredBefore?(userId: string, notificationId: string): Promise<boolean>;
  /** Counts a failed generation of the event (outside its savepoint) and returns the attempts so far. */
  recordFailure(eventId: string, error: string): Promise<number>;
  /** Marks the event as given up on, for operators to inspect. */
  deadLetter(eventId: string): Promise<void>;
  /**
   * F-030: an event of a sealed workspace that is locked here waits (`sealed_job_waits`, ids only) so the cursor moves
   * on and other workspaces never wait; `workspace-encryption.resume.v1` replays it after unlock.
   */
  recordWait?(event: GeneratorEvent): Promise<void>;
  /** The event of a wait, to replay it. */
  eventById?(id: string): Promise<GeneratorEvent | null>;
  /**
   * Announces notifications that interrupt their person on the live stream (#1243): one `<source>.notice.v1` event each, whose id is
   * the notification's, for that person alone. Called once per batch, last, so the events' sequence lock is held only for these inserts.
   */
  announceNotices?(notices: readonly NoticeAnnouncement[]): Promise<void>;
  /** Runs `work` in a savepoint so one event that fails does not undo the batch. */
  isolate<T>(work: () => Promise<T>): Promise<T>;
}

/** A stored notification that interrupts its person now: its level lets the reason through, and it is not quiet hours (#1243). */
export interface NoticeAnnouncement {
  notificationId: string;
  userId: string;
  workspaceId: string;
  source: SourceLookup;
  /** The actor of the event it came from (`human:<id>`, `agent:<id>`). */
  actorId: string;
}

/** The stream event kind that announces a notice about a source of this type. */
export const noticeEventKind = (type: SourceLookup['type']) => `${type}.notice.v1`;

export interface GeneratorUnitOfWork {
  run<T>(work: (ports: GeneratorPorts) => Promise<T>): Promise<T>;
}

/** The email row and its notification, read from current rows. */
export interface ClaimableEmail {
  lifecycleActive?: boolean;
  /** F-029: an AI-origin notification of a workspace whose AI is off now; it is not e-mailed. */
  aiOff?: boolean;
  id: string;
  userId: string;
  addressKind: EmailAddressKind;
  /** The extra address this copy is for; null for the sign-in address, or once that address was removed. */
  addressId: string | null;
  status: 'queued' | 'sending' | 'sent' | 'skipped';
  /** SMTP attempts made so far (counted when the row is marked `sending`). */
  attempts: number;
  notification: { id: string; source: NotificationSourceRef; reason: NotificationReason | null };
}

export interface EmailDeliveryPorts {
  /**
   * Locks every email row of the same notification (FOR UPDATE, in id order) and returns this one,
   * so the account and extra copies of one notification are claimed one after the other.
   */
  lockEmail(id: string): Promise<ClaimableEmail | null>;
  /** Whether another copy of this notification is already sending or sent to the same mailbox. */
  mailboxClaimed(notificationId: string, exceptId: string, address: string): Promise<boolean>;
  authorizer: SourceReadAuthorizer;
  preferences: PreferenceRepository;
  /** The sign-in address, or null when the account is gone. */
  accountAddress(userId: string): Promise<string | null>;
  /** An extra address by id, or null once it is gone. */
  extraAddress(addressId: string): Promise<{ email: string; verified: boolean; enabled: boolean } | null>;
  markSkipped(id: string, reason: string): Promise<void>;
  markSending(id: string, address: string, unsubscribeHash: string): Promise<void>;
  markSent(id: string): Promise<void>;
  /** Back to queued after a send that failed before SMTP accepted it, so the retry may send. */
  requeue(id: string, error: string): Promise<void>;
  /** Ends a `sending` row that will not be retried (skipped, with the error); false if it was not sending. */
  failPermanently(id: string, reason: string, error: string): Promise<boolean>;
  /**
   * Back to queued: one other copy of this notification skipped with `skipReason` (the same
   * mailbox), so it can be sent instead. Returns its id, or null when there is none.
   */
  promoteSkippedCopy(notificationId: string, exceptId: string, skipReason: string): Promise<string | null>;
  /** Queues the email job in this transaction, so it commits with the promoted row. */
  enqueueEmail(job: EmailJob): Promise<unknown>;
}

export interface EmailDeliveryUnitOfWork {
  run<T>(work: (ports: EmailDeliveryPorts) => Promise<T>): Promise<T>;
  /** Called after the sending claim commits and all async checks finish; never awaits SMTP inside SQL. */
  admitSend(notificationId: string, send: () => Promise<MailResult>): Promise<import('../push/ports.js').ProviderDeliveryAdmission<MailResult>>;
}

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  headers: Record<string, string>;
  messageId: string;
}

export type MailResult = { kind: 'accepted' } | { kind: 'failed'; message: string };

export interface NotificationMailer {
  send(mail: OutgoingMail): Promise<MailResult>;
}

export interface AddressRecord {
  id: string;
  userId: string;
  email: string;
  enabled: boolean;
  verifiedAt: Date | null;
  lastSentAt: Date | null;
}

export interface AddressRepository {
  /** The person's extra addresses, in the order added. */
  list(userId: string): Promise<AddressRecord[]>;
  /** One of the person's addresses, or null. */
  find(userId: string, id: string): Promise<AddressRecord | null>;
  /** Adds an unverified address, switched on; null when the person already has it. */
  add(userId: string, id: string, email: string): Promise<AddressRecord | null>;
  setEnabled(userId: string, id: string, enabled: boolean): Promise<AddressRecord | null>;
  remove(userId: string, id: string): Promise<boolean>;
  /** Stores a new token hash for the address, removing earlier ones, and records the send time. */
  issueToken(addressId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  /** Consumes a token that belongs to `userId`'s address and has not expired; marks it verified. */
  consumeToken(userId: string, tokenHash: string): Promise<AddressRecord | null>;
  /** Atomically reserves one verification send within the limits, or says how long to wait. */
  reserveVerificationSend(userId: string, limits: { cooldownSeconds: number; perWindow: number; windowSeconds: number }):
    Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
  /** The same for the address a link goes to, whichever account asks (#1056); `addressHash` is a hash of the limiter's key for the address. */
  reserveAddressSend(addressHash: string, limits: { perWindow: number; windowSeconds: number }):
    Promise<{ allowed: true; window: string } | { allowed: false; retryAfterSeconds: number }>;
  /**
   * Gives back one slot of `reserveAddressSend` when the send it was for did not happen (the person's own limit refused it, #1070).
   * `window` is the one the reservation answered with: a slot of a window that has ended since is not the new window's to give back (#1110).
   */
  releaseAddressSend(addressHash: string, window: string): Promise<void>;
}

export interface VerificationMailer {
  /** False when SMTP is not configured. */
  available: boolean;
  send(to: string, link: string): Promise<void>;
}

export interface UnsubscribeRepository {
  /** The email the token was placed in: its recipient, address kind, the extra address's id and the exact address used. */
  findByToken(tokenHash: string): Promise<{ userId: string; addressKind: EmailAddressKind; addressId: string | null; address: string | null } | null>;
  /** The current sign-in address. */
  accountAddress(userId: string): Promise<string | null>;
  /** The latest SMTP failure of an email to this person that is still unsent, since `since`. */
  lastFailure(userId: string, since: Date): Promise<Date | null>;
}
