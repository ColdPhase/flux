import type { AssistantChange, NotificationLevel } from '@flux/contracts';
import type { Principal } from '../principal.js';
import type { DecisionRecord, WorkRepository } from '../work/ports.js';
import type { NotificationRecord } from '../push/ports.js';

/**
 * Ports of the Inbox "Needs you" queue (#342). Core states what it needs; the server implements
 * them with the access policy and the `@flux/db` rows. Nothing in `packages/core/src/needs-you`
 * imports those adapters.
 */

export type StoredNeedsYouState = 'done' | 'declined' | 'snoozed';

/**
 * What a Done that changed a task puts back (personas-33): the task, its version right after the Done, the state it returns to and what it
 * waited for. `wait`: the person it waited for said they were done, so it waits for them again. Ids and numbers only, never words.
 */
export interface NeedsYouRestore {
  workId: string;
  version: number;
  to: 'open' | 'blocked';
  waitingForUserId?: string;
  waitingOn?: { kind: 'decision' | 'task'; id: string };
  wait?: true;
}

export interface StoredNeedsYou {
  key: string;
  state: StoredNeedsYouState;
  until: Date | null;
  untilWorkId: string | null;
  restore?: NeedsYouRestore | null;
  updatedAt: Date;
}

export interface NeedsYouRepository {
  states(userId: string): Promise<StoredNeedsYou[]>;
  putState(userId: string, key: string, value: { state: StoredNeedsYouState; until: Date | null; untilWorkId: string | null; restore?: NeedsYouRestore | null }): Promise<void>;
  deleteStates(userId: string, keys: string[]): Promise<void>;
  /** Proposed decisions of exactly these (already readable) projects, newest first. */
  proposedDecisions(projectIds: string[], limit: number): Promise<DecisionRecord[]>;
  /** Open agent suggestions of agents the person connected, in exactly these readable projects (#661). */
  agentProposals(userId: string, projectIds: string[], limit: number): Promise<{
    id: string; projectId: string; agentId: string; agentName: string; fact: string; interpretation: string; suggestedAction: string;
    source: { materialId: string; title: string; version: number }; createdAt: Date;
  }[]>;
  /**
   * Agent questions with ready-made answers asked of this person in exactly these readable projects (S14, #763): every
   * open one, and those answered since `since` (so their notifications are not listed as questions), newest first.
   */
  agentQuestions(userId: string, projectIds: string[], since: Date, limit: number): Promise<{
    id: string; projectId: string; conversationId: string; messageId: string; taskId: string | null;
    agent: { id: string; name: string }; question: string; options: string[]; createdAt: Date; answered: boolean;
  }[]>;
  /** Sets or clears the read time of the person's own notification; false when it is not theirs. */
  setNotificationRead(userId: string, id: string, read: boolean): Promise<boolean>;
  /** When each of these tasks last changed status, by id; a task that never changed status since it was made is absent (C11). */
  statusChangedAt(ids: string[]): Promise<Map<string, Date>>;
  /** The status of each task that exists, by id. */
  workStatuses(ids: string[]): Promise<Map<string, string>>;
}

/** Adapter over the core access policy. It never reveals what the principal cannot read. */
export interface NeedsYouAccess {
  /** The workspaces the principal belongs to. */
  workspaceIds(principal: Principal): Promise<string[]>;
  /** Projects of the workspace that pass the policy's list filter (`visibleFilter`) for the principal now. */
  visibleProjects(principal: Principal, workspaceId: string): Promise<Set<string>>;
  /** Whether the principal may accept a decision in the project (current write access, O-009 DA-2). */
  canAccept(principal: Principal, projectId: string): Promise<boolean>;
  /** Up to `limit` people who may accept a decision in the project now, with their names. */
  accepters(projectId: string, limit: number): Promise<{ id: string; name: string }[]>;
  projectNames(ids: string[]): Promise<Map<string, string>>;
}

export interface NeedsYouInbox {
  /**
   * Of the recipient's notifications whose source they may still read, newest first and however many other notifications are newer
   * (sweep-34 C1): `items`, at most `limit` that can be items of the queue, with who each comes from and the task an `assigned` one gave
   * (mentions and invitations since `since` that are unread or whose ids are in `keep`, questions since `since` read or not, `assigned` ones
   * unread or in `keep`, with the read ones that gave the same task later); `unreadNewest`, their newest `newest` unread ones, however many
   * read ones are newer.
   */
  needs(userId: string, options: { since: Date; keep: readonly string[]; limit: number; newest: number }): Promise<{
    items: NotificationRecord[]; unreadNewest: Pick<NotificationRecord, 'reason' | 'url'>[];
  }>;
}

/** The owner's undecided waiting assistant changes that belong in Inbox now (F-027 AST-5.6). */
export interface NeedsYouAssistant {
  waiting(userId: string): Promise<AssistantChange[]>;
}

/**
 * The task changes the Inbox's Done makes for the person (personas-33), through the work use cases with every check they make. Each returns the
 * task's version after the change; `putBack` answers a conflict when the task changed since `restore.version`.
 */
export interface NeedsYouTasks {
  /** The task to Done, as the person's own change. */
  finish(principal: Principal, workId: string, version: number): Promise<{ version: number }>;
  /** The person a blocked task waits for is done: the task resumes (`waiting-done`). */
  waitDone(principal: Principal, workId: string, version: number): Promise<{ version: number }>;
  /** Undo of either, `since` the time of the Done. */
  putBack(principal: Principal, restore: NeedsYouRestore, since: Date): Promise<void>;
  /** "Remind me later" (#1697): the person's own reminder on the task, set again to `at`. */
  remind(principal: Principal, workId: string, at: Date): Promise<void>;
}

export interface NeedsYouPorts {
  access: NeedsYouAccess;
  tasks?: NeedsYouTasks;
  assistant?: NeedsYouAssistant;
  /** F-029: whether AI may be shown in this project; agent suggestions of a blocked workspace are left out. */
  aiAllowed?(projectId: string): Promise<boolean>;
  repository: NeedsYouRepository;
  inbox: NeedsYouInbox;
  /** The person's notification level, for `notifying` (#1243); without it every unread reason that needs you counts. */
  level?(userId: string): Promise<NotificationLevel>;
  /** Of these conversations, the decisions' discussions (#1424): which decision each is about, with its title. */
  decisionsDiscussed?(conversationIds: string[]): Promise<Map<string, { decisionId: string; title: string }>>;
  /** Of these decisions, how many messages each one's discussion holds (a decision nobody discussed is absent). */
  discussionReplies?(decisionIds: string[]): Promise<Map<string, number>>;
  /**
   * Of these notifications (each an answer to the person's question, with the address of the message that answers), what the person asked:
   * their own message in that conversation just before the answer, as the words it was written in, by notification id. A conversation whose
   * words are sealed (an encrypted space) and a person who wrote nothing before it are absent.
   */
  askedBefore?(userId: string, answers: { id: string; url: string | null }[]): Promise<Map<string, string>>;
  /** Of these calls, the ones still on with someone in them (F-041): a call's notice asks nothing once it is over. */
  runningCalls?(sessionIds: string[]): Promise<Set<string>>;
  work: Pick<WorkRepository, 'listAssignedVisible' | 'listBlockedFor' | 'links' | 'titles' | 'names' | 'findWork' | 'findWorks' | 'findDecision' | 'taskPlans'>;
}
