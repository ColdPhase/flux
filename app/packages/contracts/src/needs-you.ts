// "Needs you" (#342, F-026 S1/S11): the one queue of what asks something of the signed-in person.
// It is computed for the person from current access rows, never stored; only what the person did
// with an item (done, not now, declined) is stored, per person.
import type { LockedWorkspaceRef } from './encryption.js';
import type { AssistantWaitReason } from './assistant.js';

export const NEEDS_YOU_PATH = '/api/v1/needs-you';
/** `GET`: the items put off for later and those done today, the two lists the Inbox's "2 for later · 4 done today" open (#1424 E). */
export const NEEDS_YOU_ASIDE_PATH = `${NEEDS_YOU_PATH}/aside`;
export const needsYouItemPath = (key: string) => `${NEEDS_YOU_PATH}/${encodeURIComponent(key)}`;

/**
 * What kind of need an item is. `question` is a notification asking the person to respond, and an agent's open question with ready-made answers
 * (`question:<id>`, F-026 S14): it is read from the question itself, so it leaves the queue once it is answered anywhere.
 */
export const NEEDS_YOU_KINDS = ['decision', 'question', 'blocked', 'mention', 'task', 'reminder'] as const;
export type NeedsYouKind = typeof NEEDS_YOU_KINDS[number];

/** A task a "when it is done" snooze can wait for. */
export interface NeedsYouTaskRef {
  id: string;
  number: number;
  title: string;
}

/**
 * Who may still accept a proposed decision. Acceptance is one person's act (O-009 DA-2): the first
 * person with write access who accepts decides, so the others are "waiting" only until then.
 */
export interface NeedsYouAccepter {
  id: string;
  name: string;
  you: boolean;
}

export interface NeedsYouDecision {
  id: string;
  version: number;
  /** An agent carries its colour (`AgentColour`, #1528). */
  proposedBy: { kind: 'human' | 'agent'; id: string; name: string; colour?: import('./agents.js').AgentColour };
  /** What it is based on: the titles of its sources, in order. */
  basedOn: string[];
  /** Work it affects. */
  affects: NeedsYouTaskRef[];
  /** People who can accept it now, you first; at most 6. */
  accepters: NeedsYouAccepter[];
  /** Whether you can accept it (you hold write access to the project). */
  canAccept: boolean;
  /** It would replace this current rule when accepted. */
  supersedes: string | null;
  /** How many messages its discussion holds (a discussed decision says so on its card); 0 or absent when nobody wrote there. */
  replies?: number;
}

export interface NeedsYouBlocked {
  workId: string;
  number: number;
  version: number;
  /** Why it is blocked, in the owner's words; null when none was recorded. */
  blocker: string | null;
  since: string;
  /** What it waits for: the task it waits for (#868), else the first unfinished prerequisite, when it has any. */
  waitingFor: NeedsYouTaskRef | null;
  /** The decision it waits for (#868), so the item says "Waiting for the decision …". */
  waitingDecision?: { id: string; title: string } | null;
  /** What the task waits for by name, so an Undo of Unblock can put it back (#868). */
  waitingOn?: { kind: 'decision' | 'task'; id: string } | null;
  /** Set when this item is for the person a blocked task waits for (#550): who is waiting, "Ada is waiting for you". */
  waitedBy?: string | null;
  /** The person a blocked task waits for, so an Undo of Unblock can put them back. */
  waitingForUserId?: string | null;
}

/** An agent's suggestion from `flux_create_proposal` (#661): what it saw, what it makes of it, what it suggests. */
export interface NeedsYouProposal {
  id: string;
  fact: string;
  interpretation: string;
  suggestedAction: string;
  /** The project material and version the suggestion rests on. */
  source: { materialId: string; title: string; version: number };
}

/** An agent's open question to you with ready-made answers (F-026 S14, #763 IN-1/IN-2). */
export interface NeedsYouAgentQuestion {
  id: string;
  /** The answers offered, two to four; one of them is sent with `POST /api/v1/agent-questions/{id}/answer`. */
  options: string[];
  /** The task the question is about (its conversation is the task's thread), when there is one. */
  task: NeedsYouTaskRef | null;
  conversationId: string;
  messageId: string;
}

export interface NeedsYouItem {
  /**
   * `decision:<id>`, `blocked:<id>`, `proposal:<id>`, `question:<agent question id>`, `note:<notification id>` or
   * `assistant:<run id>`. Stable while the need lasts.
   */
  key: string;
  kind: NeedsYouKind;
  title: string;
  /** The reason or message, one or two lines. */
  detail: string;
  project: { id: string; name: string } | null;
  /**
   * Who it comes from: an agent or a person; null for a blocked task of yours. An agent carries its owner (`owner`, by name) while that person
   * can read the item's space (#339 AC-2), so every reader sees its one label, "Planner · Ada's agent" (v0.2.1 release gate).
   */
  from: { kind: 'human' | 'agent'; id: string; name: string; colour?: import('./agents.js').AgentColour; owner?: { id: string; name: string } } | null;
  at: string;
  /** Where it opens in full (a same-origin path). */
  url: string;
  decision: NeedsYouDecision | null;
  blocked: NeedsYouBlocked | null;
  /** Set for `question:<id>`: an agent asks you and offers answers (S14). */
  agentQuestion?: NeedsYouAgentQuestion | null;
  /** Set for `proposal:<id>`: an agent you connected made a suggestion (#661). */
  proposal?: NeedsYouProposal | null;
  /** Why a notification-based item reached you (`mention`, `question` or `invitation`); null for the others. */
  reason: 'mention' | 'question' | 'invitation' | null;
  /**
   * Set on an item that answers a question you asked (#1424 decision 1: an answer to your question reaches you), a `mention` (a `question`
   * when the answer asks back). Its kind word is "Reply", in a plain and an encrypted space alike: it is the notification's own `answer`
   * flag, which the generator sets from the answer it found, never from the words.
   */
  answer?: boolean;
  /**
   * Set with `answer`: what the person asked, their own message in that conversation just before the answer, as plain words (at most 240
   * characters). Absent where the words are not read here (an encrypted space) or when nothing of theirs came before it.
   */
  asked?: string | null;
  /**
   * Set on a question or a mention written in a decision's one discussion (#1424, persona round 8): the decision it is about, so its line
   * reads "Question · Jonas · about “Stand closes at 15:00”".
   */
  about?: { decisionId: string; title: string } | null;
  /**
   * Set for a `task` item (#1424 C): a task someone else or an agent gave you, which you have not opened, started or finished yet. Its key is
   * the `note:<id>` of the notification that gave it to you; opening the task reads that notification. `version` is the task's, so Done can
   * finish it (founder decision 2026-11-15): Done on a Task item is the task's own change to Done.
   */
  task?: { workId: string; number: number; version: number } | null;
  /**
   * Set for the `task` item of the tasks one giver (an agent or a local client) gave you within 10 minutes (#1716), in the place of `task`:
   * those still open and yours, not undone, in the order they were made; each opens on its own. Its key is the `note:<id>` of their one
   * notification ("Ada's Planner gave you 3 tasks"). It is listed for 14 days, opened or not, until Done or Not now, which act on the item and
   * never change a task; it leaves when none of its tasks is left (Undo, per run or per client action, takes back its own). The tasks may be in
   * several spaces: every task names its own.
   */
  tasks?: { workId: string; projectId: string; number: number; title: string }[] | null;
  /** Set for a call started in your space or an invitation to one (F-041): the call to Join. Listed only while someone is in it. */
  call?: { projectId: string; sessionId: string } | null;
  /**
   * Set for a `reminder` item (#1697, C-94): the person's own reminder on a task, "Reminder · Doing · overdue since Fri 4 Dec". Its key is the `note:<id>` of
   * the notification the worker made when it came due. The task is read as it is now, so it says Done when it was finished meanwhile. Done puts the item
   * away and never changes the task; **Remind me later** sets the reminder again three hours ahead.
   */
  reminder?: { workId: string; number: number; status: 'open' | 'in_progress' | 'blocked' | 'done'; dueOn: string | null } | null;
  /** The task "Not now: when #N is done" waits for; null when the item has none. */
  snoozeTask: NeedsYouTaskRef | null;
  /**
   * One agent run's waiting changes, only for the agent's owner (F-036 AG-7): "Assistant · 3 things wait for you · Approve all · Open".
   */
  assistantChanges?: NeedsYouAssistantChanges | null;
}

export interface NeedsYouAssistantChanges {
  runId: string;
  /** The agent's name, as its owner calls it ("Assistant", later "Planner"). */
  agentName: string;
  summary: string;
  changes: { id: string; version: number; phrase: string; verb: string; objectTitle: string; line: string | null;
    waitReason: AssistantWaitReason | null; forPerson: { id: string; name: string } | null;
    /** Who a waiting change would notify (#1089, #1102; empty when nobody) and the words they would read. */
    tells: { id: string; name: string }[]; after: string | null }[];
}

export interface NeedsYouResponse {
  /**
   * F-030: the caller's encrypted workspaces that are locked on this server; their items are left out, and the page
   * draws one "Waiting to be unlocked" row for each. Absent when none is locked.
   */
  lockedWorkspaces?: LockedWorkspaceRef[];
  /** Most urgent first: decisions, questions, blocked tasks, then mentions; newest first within a kind. */
  items: NeedsYouItem[];
  /** How many items need you now; the sidebar and Home show this number. */
  count: number;
  /** How many are put off for later at the moment. */
  later: number;
  /** How many you marked done or declined in the last 24 hours ("4 done today"). */
  doneToday: number;
  /**
   * Unread notifications that would notify you under your level (#1243): direct messages, mentions, questions, tasks, call invitations…
   * at "Only what needs me", every reason at "Everything", none at "Nothing"; counted among your newest 100 unread Inbox items, however many
   * read ones are newer. The tab's
   * title "(N)", its favicon dot and the installed app's badge show it.
   */
  notifying: number;
}

/** One row of the lists behind "2 for later" and "4 done today" (#1424 E). `DELETE /api/v1/needs-you/:key` brings it back. */
export interface NeedsYouAsideEntry {
  item: NeedsYouItem;
  state: 'done' | 'declined' | 'snoozed';
  /** When a snoozed item comes back by itself; null when it waits for a task (`untilTask`) or is done. */
  until: string | null;
  /** The task a snoozed item waits for, when it waits for one. */
  untilTask: NeedsYouTaskRef | null;
  /** When the person put it off or marked it done. */
  at: string;
}

/** `GET /api/v1/needs-you/aside`: exactly what `later` and `doneToday` count. */
export interface NeedsYouAsideResponse {
  /** Snoozed, soonest back first. */
  later: NeedsYouAsideEntry[];
  /** Marked done or declined in the last 24 hours, newest first. */
  done: NeedsYouAsideEntry[];
  /** F-030: the caller's encrypted workspaces locked here, whose items both lists leave out; absent when none is (a cross-workspace read). */
  lockedWorkspaces?: LockedWorkspaceRef[];
}

/**
 * `POST /api/v1/needs-you/:key`: what you do with one item. `done` and `decline` remove it for
 * you (a decision stays proposed for everyone else); `snooze` brings it back at `until` or
 * when the task `untilWorkId` is finished.
 */
export type ResolveNeedsYouCommand =
  | { action: 'done' }
  | { action: 'decline' }
  /** On a `reminder` item only (#1697): the reminder comes again {@link REMINDER_LATER_HOURS} hours ahead, and this item is put away. */
  | { action: 'remind_later' }
  | { action: 'snooze'; until: string }
  | { action: 'snooze'; untilWorkId: string };

export interface NeedsYouResolved {
  key: string;
  state: 'done' | 'declined' | 'snoozed';
  until: string | null;
  untilWorkId: string | null;
}

/** Longest snooze by time, so nothing is put off for years. */
export const MAX_SNOOZE_DAYS = 60;
