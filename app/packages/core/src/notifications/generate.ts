import { redactedError } from '../encryption/redact.js';
import { agentWords, TASK_REMINDER_DUE_EVENT, decisionAppPath, DOC_COMMENT_EVENTS, docCommentAppPath, GIVEN_TASKS_URL, messagePreview, removedName, viaName, WAITING_TASKS_URL } from '@flux/contracts';
import { randomUUID } from 'node:crypto';
import type { NotificationReason } from '@flux/contracts';
import type { JobRetryPolicy } from '../push/config.js';
import { readsSource } from '../push/notifications.js';
import type { SourceLookup } from '../push/ports.js';
import { asksStarter, isQuestion, mentions, threadAskee } from './addressing.js';
import type { GeneratorEvent, GeneratorPorts, GeneratorUnitOfWork, NoticeAnnouncement, NotificationFacts } from './ports.js';
import { channelsOf, inQuietHours } from './preferences.js';

/** An agent's owner in its one label: "Stefan Kowal (removed)" once they left the company or were removed (#1424, 2026-11-17). */
const ownerName = (name: string | undefined, removed: boolean | undefined) => (name && removed ? removedName(name) : name);

// Notifications from committed domain events (issue #116, foundation 8.9). The worker reads the
// event log after its cursor, in commit order, and for each event decides who it concerns and
// why. A person is notified only when the event was in their recorded audience, the policy lets
// them read its source now, and their preferences want it. Each (person, event) is stored once.

/** One job per notification email row; the payload is only the row id. */
export const NOTIFICATION_EMAIL_JOB = 'notification.email.v1';

/** Bounded retries for SMTP failures before the server accepted the message. */
export const NOTIFICATION_EMAIL_QUEUE: JobRetryPolicy = {
  retryLimit: 5,
  retryDelay: 30,
  retryBackoff: true,
  retryDelayMax: 900,
  expireInSeconds: 120,
  deleteAfterSeconds: 7 * 24 * 3600,
};

export const GENERATOR_BATCH = 100;
/** How far back a person who joins is asked what was asked of them before (personas-27): the Inbox's own reach for a question. */
export const JOIN_QUESTION_DAYS = 14;
/** At most one email per person and place in this window; the inbox holds the rest. */
export const EMAIL_CALM_WINDOW_MS = 10 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (value: unknown) => (typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null);

function excerpt(body: string, max = 140) {
  const line = body.trim().replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}
const quote = (text: string) => `“${text}”`;
/**
 * What a message asks or says, kept whole up to this length: the Inbox's open item and Home read a long question in full, never cut at
 * "…because the suppl…" (round 15 look-1 P2-3). A row clamps it to two lines; a push shows what fits.
 */
export const MESSAGE_WORDS = 600;

export interface Candidate {
  userId: string;
  reason: NotificationReason;
  source: SourceLookup;
  title: string;
  body: string;
  url: string;
  /** F-029: set from the event's actor or the source item's author, not from its text. */
  aiOrigin?: boolean;
  /** Who acted, as the title names them: an account name, `Someone` or `An agent` (F-030 content-free titles). */
  who: string;
  /**
   * Who it comes from as a principal (`human:<id>`, `agent:<id>`): the one `who` names, whose face and name the Inbox shows (personas-28 P2 4).
   * Absent when that is the event's actor.
   */
  from?: string;
  /** The conversation this notice is about, for a mention or a question in it: the person follows that thread from now on (#1249). */
  thread?: string;
  /** It tells the asker their question was answered (#1424 decision 1): recorded on the notification, so the Inbox names it a Reply everywhere. */
  answer?: boolean;
  /**
   * Where it happened, as a push says it under "Hide previews" (#1346): the space's name, a group message's name (or "a group"), and
   * nothing for a message between two people. A name, never content.
   */
  where: string;
  /**
   * A task an agent or a local client gave the person (#1716), or made wait for them (#1727): the words of the one notification for the tasks
   * that giver gave, or made wait for, them in 10 minutes, "Ada's Planner gave you 3 tasks" or "Ada's Claude Code is waiting for you on 3
   * tasks", and that notification when the person has it already: it takes these words instead of a new one being made. Its body is the
   * one it has, unless `body` says another.
   */
  group?: { title: string; url: string; body?: string; notice: { id: string; title: string; body: string; url: string | null } | null };
}

/** "Ada's Planner gave you 3 tasks": who and how many, never a task's title (#1716), so an agent cannot write to a person through it. */
export const givenTasksTitle = (giver: string, count: number) => `${giver} gave you ${count === 1 ? 'a task' : `${count} tasks`}`;
/** "Ada's Claude Code is waiting for you on 3 tasks": the same, for the tasks one giver made wait for a person (#1727). */
export const waitingTasksTitle = (giver: string, count: number) => `${giver} is waiting for you on ${count === 1 ? 'a task' : `${count} tasks`}`;

/**
 * F-030: a sealed workspace's notifications are content-free: "who and why" in the workspace's visible name, an empty
 * body, ids in the URL. The database refuses any other title (`NOTIFICATION_CONTENT_REFUSED`).
 */
export const SEALED_NOTIFICATION_PHRASES: Readonly<Record<Exclude<NotificationReason, 'security'>, string>> = {
  mention: 'mentioned you', question: 'asked you', reply: 'replied', dm: 'sent you a message', assigned: 'assigned you a task',
  review: 'asked for your review', invitation: 'invited you to a call', approval: 'is waiting for your OK', call: 'started a call',
  message: 'wrote', reminder: 'set a reminder',
};
export function sealedNotificationTitle(reason: NotificationReason, who: string, workspaceName: string): string {
  return hiddenNotificationTitle(reason, who, workspaceName);
}

/**
 * "Hide previews" (#1346): a push says only who and where, in the same fixed words an encrypted workspace's notices use: "Ada mentioned you
 * in Tool library". `where` is empty for a message between two people ("Ada sent you a message").
 */
export function hiddenNotificationTitle(reason: NotificationReason, who: string, where: string): string {
  const phrase = SEALED_NOTIFICATION_PHRASES[reason as Exclude<NotificationReason, 'security'>];
  return `${who} ${phrase}${where ? ` in ${where}` : ''}`;
}

/** What a task's state is called in a reminder's push: the board's own words. */
const REMINDER_STATUS_WORDS: Readonly<Record<string, string>> = { open: 'To do', in_progress: 'Doing', blocked: 'Blocked', done: 'Done' };

/** The event a run's (or a local client's) first change that waits for its owner records, to the owner alone (#1186). */
export const WAITING_CHANGE_EVENT = 'project.change_waiting.v1';
/** Where an agent waiting for your OK leads: its one Inbox item, open (`assistant:<run or client>`). */
export const waitingChangeUrl = (group: string) => `/inbox?item=assistant:${group}`;

/** A call of a space started (F-041): its space's people are told by push at "Everything", never in the Inbox or on Home (#1438 point 11). */
export const LIVE_STARTED_EVENT = 'project.live_started.v1';
/** Where a call's notice leads: the call, which opens at its place (`LiveOpen`). */
export const liveCallUrl = (projectId: string, sessionId: string) => `/projects/${projectId}/live/${sessionId}`;

/** True for an event whose actor is an AI principal: an agent, which includes every member's own assistant. */
export function isAgentActor(actorId: string) {
  return actorId.startsWith('agent:');
}

function humanId(actorId: string) {
  return actorId.startsWith('human:') ? actorId.slice('human:'.length) : null;
}

/**
 * Who a person's message answers (#1424 decision 1): the authors of what others wrote at its level since its author last wrote there
 * (`since`) that reached the author's Inbox as a question to them, by the one detection that put it there (their name, or an answer to
 * what they asked, which asks back). The answer addresses them as a name does, so it is a mention for them (a question when it asks
 * back): an answer to your question reaches you.
 */
export function askersAnswered(since: readonly { authorId: string; askedAuthor: boolean }[] | undefined): Set<string> {
  return new Set((since ?? []).filter((earlier) => earlier.askedAuthor).map((earlier) => earlier.authorId));
}

async function actorName(facts: NotificationFacts, actorId: string): Promise<string> {
  const human = humanId(actorId);
  if (!human) return 'An agent';
  return (await facts.names([human])).get(human) ?? 'Someone';
}

/**
 * Who an event concerns and why: people addressed in a message (mention, question), people in a
 * conversation that gets a reply, everyone else a new message of the space reached (`message`: pushed only at Everything, C-65), the other people of a
 * direct message, the new owner of work,
 * the people whose work (or agent) a proposed decision is about, and the
 * recipient of a live invitation. Only
 * people in the event's recorded audience are considered; the actor is never notified.
 */
export async function candidatesFor(event: GeneratorEvent, facts: NotificationFacts): Promise<Candidate[]> {
  const actor = humanId(event.actorId);
  const audience = new Set(await facts.audience(event.id));
  const reachable = (userId: string | null): userId is string => !!userId && userId !== actor && audience.has(userId);

  switch (event.kind) {
    case 'project.conversation_created.v1':
    case 'project.message_sent.v1': {
      const messageId = id(event.data.messageId);
      const message = messageId ? await facts.projectMessage(messageId) : null;
      if (!message || message.projectId !== event.objectId) return [];
      const authorId = message.author.kind === 'human' ? message.author.id : null;
      // A server agent's line tells nobody but its owner, whatever it names (#1089, AG-4); a person's and a local client's lines are as before.
      const people = [...audience].filter((userId) => userId !== authorId && reachable(userId)
        && (typeof message.onlyNotifies !== 'string' || userId === message.onlyNotifies));
      const ownerId = message.author.kind === 'agent' ? message.authorOwnerId ?? null : null;
      const names = await facts.names([...(authorId ? [authorId] : []), ...(ownerId ? [ownerId] : []), ...people]);
      // A person's message posted through a client or an assistant is marked in every notice, like on the message: "Ada · via Claude Code", and an
      // agent's answer they showed everyone is "Ada's Assistant", its one name (#1424). An agent's own line is its one label, "Planner · Ada's agent".
      const author = authorId ? viaName(names.get(authorId) ?? 'Someone', message.via, message.viaAgent) : agentWords(message.authorName ?? 'Agent', ownerId ? ownerName(names.get(ownerId), message.authorOwnerRemoved) : null);
      const involved = new Set([...(message.conversationCreatedBy.kind === 'human' ? [message.conversationCreatedBy.id] : []), ...message.earlierAuthors]);
      // Who gets the replies of a thread (#1249): the people who follow it. A person's own choice (Follow, Unfollow) wins over the default,
      // which is that its starter and earlier writers follow it.
      const chosen = new Map((message.threadFollows ?? []).map((choice) => [choice.userId, choice.following]));
      const follows = (userId: string) => chosen.get(userId) ?? involved.has(userId);
      const url = `/projects/${message.projectId}/conversations/${message.conversationId}#message-${message.id}`;
      // A person's message answers what was asked of them here (#1424 decision 1): the asker is told as if named.
      const answered = authorId ? askersAnswered(message.since) : new Set<string>();
      // One rule with Home (personas-27): a question in a thread that names nobody asks the thread's starter, and a question in a decision's
      // discussion its proposer (`threadAskee`, personas-33 P2 5).
      const starter = threadAskee({ createdBy: message.conversationCreatedBy, decision: message.decision ?? null });
      // Its notice says which decision it is about: "Jonas asked you about “Stand closes at 15:00”" (a sealed space keeps its fixed words).
      const place = message.decision ? `about ${quote(excerpt(message.decision.title, 60))}` : `in ${message.projectName}`;
      const toStarter = asksStarter(message.body, authorId, starter) ? starter : null;
      // A new message in the space's own conversation: one that opens a conversation of the stream. A reply is its thread's (followers hear it as
      // a `reply`), and a decision's or a task's discussion is on its card, not in the stream: none of them is a "new message in a space".
      const newInSpace = message.sequence === 1 && !message.decision && !message.inTask;
      // Only a person at Everything is told of a message that is no more theirs than anyone's (`channelsOf`): asked once for all of them.
      const atEverything = newInSpace && facts.everythingLevel ? await facts.everythingLevel(people) : null;
      const result: Candidate[] = [];
      for (const userId of people) {
        const name = names.get(userId) ?? '';
        // An agent's question card asks exactly one person, whatever the text says (#347 S14).
        const askedThis = message.asked?.userId === userId;
        if (message.asked && !askedThis) continue;
        const named = mentions(message.body, name) || toStarter === userId;
        const addressed = named || answered.has(userId);
        // The most specific reason first, so a person is told once per message: asked or named, then a thread they follow, then (at Everything only,
        // `channelsOf`) a new message in a space they are in (C-65, #1550): a top-level message, which starts a conversation nobody follows yet.
        const reason: NotificationReason | null = askedThis ? 'question' : addressed ? (isQuestion(message.body) ? 'question' : 'mention') : follows(userId) ? 'reply' : newInSpace ? 'message' : null;
        if (!reason || (reason === 'message' && atEverything && !atEverything.has(userId))) continue;
        const title = reason === 'question' ? `${author} asked you ${place}`
          : reason === 'mention' ? `${author} ${named ? 'mentioned' : 'answered'} you ${place}`
            : reason === 'message' ? `${author} wrote in ${message.projectName}`
              : message.decision ? `${author} replied about ${quote(excerpt(message.decision.title, 60))}` : `${author} replied in ${quote(excerpt(message.opening, 60))}`;
        result.push({ userId, reason, source: { type: 'project', id: message.projectId }, title,
          body: askedThis ? excerpt(message.asked!.question, MESSAGE_WORDS) : excerpt(messagePreview(message.body, message.attachmentCount), MESSAGE_WORDS), url,
          aiOrigin: message.author.kind === 'agent' || !!message.via, who: authorId ? names.get(authorId) ?? 'Someone' : 'An agent', where: message.projectName,
          from: `${message.author.kind}:${message.author.id}`,
          ...(reason === 'question' || reason === 'mention' ? { thread: message.conversationId } : {}), ...(addressed && !named && !askedThis ? { answer: true } : {}) });
      }
      return result;
    }
    case DOC_COMMENT_EVENTS.posted: {
      // A message in a comment thread on a Wiki page (C-85 (21)): the people it names are asked or mentioned, as in a message; the thread's
      // earlier writers and the page's author hear it as a reply. Only people who read the page now (the event's audience), never its writer.
      const messageId = id(event.data.messageId);
      const message = messageId && facts.docCommentMessage ? await facts.docCommentMessage(messageId) : null;
      if (!message || message.projectId !== event.objectId) return [];
      const people = [...audience].filter((userId) => userId !== message.authorId && reachable(userId));
      if (!people.length) return [];
      const names = await facts.names([...(message.authorId ? [message.authorId] : []), ...people]);
      const writer = message.authorId ? names.get(message.authorId) ?? 'Someone' : 'Someone';
      const author = viaName(writer, message.via);
      const involved = new Set([message.starterId, message.pageAuthorId, ...message.earlierAuthors].filter((userId): userId is string => !!userId));
      const page = quote(excerpt(message.pageTitle || 'Untitled', 60));
      const url = docCommentAppPath(message.projectId, message.docId, message.commentId);
      const result: Candidate[] = [];
      for (const userId of people) {
        const named = mentions(message.body, names.get(userId) ?? '');
        const reason: NotificationReason | null = named ? (isQuestion(message.body) ? 'question' : 'mention') : involved.has(userId) ? 'reply' : null;
        if (!reason) continue;
        const title = reason === 'question' ? `${author} asked you on ${page}` : reason === 'mention' ? `${author} mentioned you on ${page}` : `${author} commented on ${page}`;
        result.push({ userId, reason, source: { type: 'project', id: message.projectId }, title, body: excerpt(message.body, MESSAGE_WORDS), url,
          aiOrigin: !!message.via, who: writer, where: message.projectName, ...(message.authorId ? { from: `human:${message.authorId}` } : {}) });
      }
      return result;
    }
    case 'project.grant_set.v1':
    case 'workspace.member_added.v1': {
      // Someone joins a space, or the company and its open spaces (personas-27): the newest still-open question of the last 14 days that names
      // them reaches them, as if they had been there when it was asked. It is asked of them by the one rule a new message follows, and it
      // comes from its asker, never from the event's actor, who is the joiner or whoever added them (personas-28 P2 4).
      const principal = event.data.principal as { kind?: unknown; id?: unknown } | undefined;
      const joined = event.kind === 'project.grant_set.v1' ? (principal?.kind === 'human' && typeof principal.id === 'string' ? principal.id : null)
        : typeof event.data.userId === 'string' ? event.data.userId : null;
      if (!joined || !audience.has(joined) || !facts.joinQuestions) return [];
      const name = (await facts.names([joined])).get(joined) ?? '';
      const place = event.kind === 'project.grant_set.v1' ? { projectId: event.objectId } : { workspaceId: event.objectId };
      const asked = (await facts.joinQuestions(joined, place, JOIN_QUESTION_DAYS)).find((message) => isQuestion(message.body) && mentions(message.body, name));
      if (!asked) return [];
      const authorName = (await facts.names([asked.authorId])).get(asked.authorId) ?? 'Someone';
      const author = viaName(authorName, asked.via, asked.viaAgent);
      return [{ userId: joined, reason: 'question', source: { type: 'project', id: asked.projectId }, title: `${author} asked you in ${asked.projectName}`,
        body: excerpt(messagePreview(asked.body, asked.attachmentCount), MESSAGE_WORDS), url: `/projects/${asked.projectId}/conversations/${asked.conversationId}#message-${asked.id}`,
        aiOrigin: !!asked.via, who: authorName, from: `human:${asked.authorId}`, where: asked.projectName, thread: asked.conversationId }];
    }
    case 'dm.message_sent.v1': {
      const messageId = id(event.data.messageId);
      const message = messageId ? await facts.dmMessage(event.objectId, messageId) : null;
      if (!message) return [];
      const people = message.participantIds.filter((userId) => userId !== message.authorId && reachable(userId));
      const names = await facts.names([message.authorId, ...people]);
      const author = names.get(message.authorId) ?? 'Someone';
      const marked = viaName(author, message.via, message.viaAgent);
      const place = message.kind === 'pair' ? '' : ` in ${message.title ? quote(message.title) : 'a group message'}`;
      // The message answers what was asked of its author at its level (#1424 decision 1): the asker is told as if named.
      const answered = askersAnswered(message.since);
      return people.map((userId) => {
        // A message that names the person with "@" (or opens with their name) is a mention, or a question when it asks something, as in a
        // space (#1249): those reasons still arrive from a place the person muted, while every other message of the conversation does not.
        const named = mentions(message.body, names.get(userId) ?? '');
        // In a conversation of two, every question asks the other person, with or without their name (#1424 decision A).
        const asked = message.kind === 'pair' && isQuestion(message.body);
        const addressed = named || asked || answered.has(userId);
        const reason: NotificationReason = addressed ? (isQuestion(message.body) ? 'question' : 'mention') : 'dm';
        const title = reason === 'question' ? `${marked} asked you${place}` : reason === 'mention' ? `${marked} ${named ? 'mentioned' : 'answered'} you${place}`
          : message.kind === 'pair' ? `${marked} sent you a message` : `${marked}${place}`;
        return { userId, reason, source: { type: 'dm' as const, id: message.dmId }, title, body: message.body.trim() ? excerpt(message.body, MESSAGE_WORDS) : 'Sent a file',
          url: `/dm/${message.dmId}#message-${message.id}`, who: author, from: `human:${message.authorId}`, where: message.kind === 'pair' ? '' : message.title ? quote(message.title) : 'a group',
          ...(message.via ? { aiOrigin: true } : {}), ...(answered.has(userId) && !named ? { answer: true } : {}) };
      });
    }
    case 'project.work_created.v1':
    case 'project.work_updated.v1': {
      // A change may give the task to several people at once, and each owner hears it can continue (#1669): both name a list.
      const people = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
      const assignees = people(event.data.assignedTo);
      const waiting = typeof event.data.waitingFor === 'string' ? event.data.waitingFor : null;
      const resumedFor = people(event.data.resumedFor);
      const workId = id(event.data.workId);
      if (!workId || (!assignees.length && !waiting && !resumedFor.length)) return [];
      const work = await facts.work(workId);
      if (!work || work.projectId !== event.objectId) return [];
      const result: Candidate[] = [];
      const who = await actorName(facts, event.actorId);
      // Each person it was given to who still owns it: one taken off it again since is not told.
      for (const assignee of assignees) if (reachable(assignee) && work.ownerUserIds.includes(assignee)) {
        // An agent that changes who owns an existing task can only be handing it back to its owner (#856, AG-7): it is ready to check.
        const handedBack = event.kind === 'project.work_updated.v1' && isAgentActor(event.actorId);
        // The tasks one giver (an agent, or a local client's agent) gives a person within 10 minutes are one notification (founder decision,
        // Hubert, 2026-12-08, #1716): the first says its task as any does, and with more it says "Ada's Planner gave you 3 tasks" and opens
        // the Inbox, where its one item lists them. A task a person gives is not grouped.
        const giverId = event.kind === 'project.work_created.v1' && isAgentActor(event.actorId) ? event.actorId.slice('agent:'.length) : null;
        const gift = giverId ? await facts.givenTasks?.(event.id, giverId, assignee) ?? null : null;
        const giver = gift ? agentWords(gift.agentName, ownerName((await facts.names([gift.ownerId])).get(gift.ownerId), gift.ownerRemoved)) : who;
        const grouped = gift ? givenTasksTitle(giver, gift.count) : null;
        result.push({
          userId: assignee, reason: 'assigned', source: { type: 'project', id: work.projectId },
          title: handedBack ? `${quote(excerpt(work.title, 80))} is ready for you to check` : gift && gift.count > 1 ? grouped! : `${giver} assigned you ${quote(excerpt(work.title, 80))}`,
          body: `Work in ${work.projectName}`, url: gift && gift.count > 1 ? GIVEN_TASKS_URL : `/projects/${work.projectId}/tasks?open=work:${work.id}`, who,
          where: work.projectName, ...(gift ? { group: { title: grouped!, url: GIVEN_TASKS_URL, notice: gift.notice } } : {}),
        });
      }
      // Someone named you as the one a blocked task waits for (#550); not if it was unblocked or re-pointed since. The same event that made
      // them the owner has told them already.
      if (waiting && reachable(waiting) && work.waitingForUserId === waiting && work.status === 'blocked' && !(assignees.includes(waiting) && work.ownerUserIds.includes(waiting))) {
        // The tasks one giver (an agent, or a local client's agent) makes wait for a person within 10 minutes are one notification (founder
        // decision, Hubert, 2026-12-08, #1727), a group of its own beside the given tasks: the first says its task and its blocker as any
        // does; with more it says "Ada's Claude Code is waiting for you on 3 tasks" and opens the Inbox, with nothing the agent wrote in it.
        const giverId = isAgentActor(event.actorId) ? event.actorId.slice('agent:'.length) : null;
        const wait = giverId ? await facts.waitingTasks?.(event.id, giverId, waiting) ?? null : null;
        const giver = wait ? agentWords(wait.agentName, ownerName((await facts.names([wait.ownerId])).get(wait.ownerId), wait.ownerRemoved)) : who;
        const grouped = wait ? waitingTasksTitle(giver, wait.count) : null;
        const blockedIn = `Blocked in ${work.projectName}`;
        const many = !!wait && wait.count > 1;
        result.push({
          userId: waiting, reason: 'assigned', source: { type: 'project', id: work.projectId },
          title: many ? grouped! : `${giver} is waiting for you: #${work.number} ${excerpt(work.title, 80)}`,
          body: !many && work.blocker ? excerpt(work.blocker) : blockedIn, url: many ? WAITING_TASKS_URL : `/projects/${work.projectId}/tasks?open=work:${work.id}`, who,
          where: work.projectName, ...(wait ? { group: { title: grouped!, url: WAITING_TASKS_URL, body: blockedIn, notice: wait.notice } } : {}),
        });
      }
      // What a blocked task waited for is resolved (#868): each of its owners is told once, "#4 can continue: the decision was accepted".
      const told = resumedFor.filter((person) => reachable(person) && work.ownerUserIds.includes(person));
      if (told.length && work.status !== 'blocked') {
        const finishedId = event.data.reason === 'work' ? id(event.data.taskId) : null;
        const finished = finishedId ? await facts.work(finishedId) : null;
        const because = event.data.reason === 'decision' ? 'the decision was accepted'
          : event.data.reason === 'work' ? (finished ? `#${finished.number} ${finished.dropped ? 'was dropped' : 'is done'}` : 'the task it waited for is done') : `${who} is done`;
        for (const userId of told) result.push({
          userId, reason: 'assigned', source: { type: 'project', id: work.projectId },
          title: `#${work.number} can continue: ${because}`, body: excerpt(work.title, 80), url: `/projects/${work.projectId}/tasks?open=work:${work.id}`, who,
          where: work.projectName,
        });
      }
      return result;
    }
    case 'project.decision_proposed.v1': {
      const objectId = id(event.data.decisionId);
      const item = objectId ? await facts.decision(objectId) : null;
      if (!item || item.projectId !== event.objectId) return [];
      const by = await actorName(facts, event.actorId);
      const recipients = new Map<string, string>();
      for (const owner of item.workOwners) if (reachable(owner)) recipients.set(owner, 'It is about your work');
      if (item.by.kind === 'agent' && reachable(item.agentOwner)) recipients.set(item.agentOwner, 'Your agent produced it');
      return [...recipients].map(([userId, why]) => ({
        userId, reason: 'review' as const, source: { type: 'project' as const, id: item.projectId },
        title: `Decision proposed: ${excerpt(item.title, 90)}`,
        body: `${why} · ${by} proposed it in ${item.projectName}`,
        url: decisionAppPath(item.projectId, item.id),
        // An agent produced the item, whoever the event's actor is on its behalf.
        aiOrigin: item.by.kind === 'agent', who: by, where: item.projectName,
      }));
    }
    case TASK_REMINDER_DUE_EVENT: {
      // A person's own reminder on a task came due (#1697, C-94): to that person alone, recorded by the worker with them as the actor and the only
      // recipient, only while they still read the task. It is never grouped with anyone else's notices. The Inbox says the task's state as it is when
      // it is read; the push says it as it was now.
      const userId = humanId(event.actorId);
      const workId = id(event.data.workId);
      if (!userId || !workId || !audience.has(userId)) return [];
      const work = await facts.work(workId);
      if (!work || work.projectId !== event.objectId) return [];
      const me = (await facts.names([userId])).get(userId) ?? 'Someone';
      return [{
        userId, reason: 'reminder', source: { type: 'project', id: work.projectId },
        title: excerpt(`Reminder · #${work.number} ${work.title}`, 200), body: `${REMINDER_STATUS_WORDS[work.status] ?? 'To do'} · ${work.projectName}`,
        url: `/projects/${work.projectId}/tasks?open=work:${work.id}`, who: me, where: work.projectName,
      }];
    }
    case WAITING_CHANGE_EVENT: {
      // An agent waiting for its owner's OK (F-036 item 10, #1186): once per run or local client that starts waiting, to the owner alone,
      // who is the one person who decides (#1092). The event's audience is the owner by name. Something of its run (or local client) must
      // still wait when it is read; the place told is the space of what waits, whose access `deliver` checks again.
      const changeId = id(event.data.changeId);
      const change = changeId ? await facts.waitingChange(changeId) : null;
      if (!change || !reachable(change.ownerUserId)) return [];
      return [{
        userId: change.ownerUserId, reason: 'approval', source: { type: 'project', id: change.projectId },
        title: excerpt(`${change.agentName} is waiting for your OK`, 200), body: `${excerpt(change.words, 120)} · ${change.projectName}`,
        url: waitingChangeUrl(change.group), aiOrigin: true, who: change.agentName, where: change.projectName,
      }];
    }
    case 'project.live_invited.v1': {
      // One quiet signal per invitation: only its recipient, and only while it still asks
      // something of them (pending, session available). The inviter never hears of it.
      const invitationId = id(event.data.invitationId);
      const sessionId = id(event.data.sessionId);
      const recipientId = typeof event.data.recipientId === 'string' ? event.data.recipientId : null;
      if (!invitationId || !sessionId || !reachable(recipientId)) return [];
      const invitation = await facts.liveInvitation(invitationId);
      if (!invitation || invitation.projectId !== event.objectId || invitation.sessionId !== sessionId
        || invitation.recipientId !== recipientId || invitation.inviterId === recipientId) return [];
      const inviter = (await facts.names([invitation.inviterId])).get(invitation.inviterId) ?? 'Someone';
      return [{
        userId: recipientId, reason: 'invitation', source: { type: 'project', id: invitation.projectId },
        title: `${inviter} invited you to a call`,
        body: invitation.anchor.type === 'space' ? `Call in ${invitation.projectName}` : `On ${quote(excerpt(invitation.anchor.label, 80))} in ${invitation.projectName}`,
        url: `/projects/${invitation.projectId}/live/${invitation.sessionId}?invitation=${invitation.id}`, who: inviter, from: `human:${invitation.inviterId}`,
        where: invitation.projectName,
      }];
    }
    case LIVE_STARTED_EVENT: {
      // A call started in one of your spaces (F-041 point 3): everyone the event reached but its starter, while the call is still on. It is
      // not in the Inbox (`channelsOf`, #1438 point 11); push follows the level ("Everything"), and it is never emailed.
      const sessionId = id(event.data.sessionId);
      const session = sessionId ? await facts.liveSession(sessionId) : null;
      if (!session || session.projectId !== event.objectId) return [];
      const starter = (await facts.names([session.startedBy])).get(session.startedBy) ?? 'Someone';
      return [...audience].filter((userId) => userId !== session.startedBy && reachable(userId)).map((userId) => ({
        userId, reason: 'call' as const, source: { type: 'project' as const, id: session.projectId },
        title: `${starter} started a call in ${session.projectName}`,
        body: session.anchor.type === 'space' ? `Call in ${session.projectName}` : `At ${quote(excerpt(session.anchor.label, 80))}`,
        url: liveCallUrl(session.projectId, session.id), who: starter, from: `human:${session.startedBy}`, where: session.projectName,
      }));
    }
    default:
      return [];
  }
}

export interface GenerationOptions {
  /** False when SMTP is not configured: no email rows are queued. */
  emailAvailable: boolean;
  now?: () => Date;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

/**
 * Stores one candidate's notification and queues its push and email, as their preferences say. A notification that interrupts the
 * person now (the level lets its reason through and it is not quiet hours) is added to `notices`, for the open tabs' notice (#1243).
 */
async function deliver(ports: GeneratorPorts, event: GeneratorEvent, candidate: Candidate, options: GenerationOptions, notices: NoticeAnnouncement[] = []) {
  const preferences = await ports.preferences.get(candidate.userId);
  const channels = channelsOf(preferences)[candidate.reason];
  if (!channels.inApp && !channels.push && !channels.email) return false;
  // A muted place keeps its ordinary messages quiet; what needs the person (a mention, a question, a task, a decision, an invitation, an agent
  // waiting) still arrives (#1249). The one rule is `quiet`.
  if (await ports.preferences.quiet(candidate.userId, candidate.source, candidate.reason)) return false;
  // Access now, not only at event time: someone removed since then gets nothing.
  const decision = await ports.authorizer.canRead(candidate.userId, candidate.source);
  const source = { workspaceId: event.workspaceId, type: candidate.source.type, id: candidate.source.id };
  if (!readsSource(decision, source)) return false;

  const notificationId = randomUUID();
  // F-030: content was read in RAM to decide the reason; what is stored for a sealed workspace says only who and why.
  const sealed = (await ports.facts.sealedWorkspace?.(event.workspaceId)) ?? null;
  // Who and where, in fixed words: what a push says under "Hide previews" (#1346), and what a sealed workspace stores as its title.
  const hiddenTitle = hiddenNotificationTitle(candidate.reason, candidate.who, sealed ? sealed.name : candidate.where);
  // Another task from a giver that told the person within the last 10 minutes (#1716, #1727): that one notification takes the new words and is
  // unread and newest again; its push goes again under the same tag, which replaces it on the device, and no email or open tab's notice is
  // added.
  const held = ports.regroupNotice ? candidate.group?.notice ?? null : null;
  if (held) {
    const group = candidate.group!;
    const words = { title: sealed ? hiddenTitle : group.title, body: sealed ? '' : group.body ?? held.body, url: group.url };
    if (held.title === words.title && held.body === words.body && held.url === words.url) return false;
    await ports.regroupNotice!(held.id, candidate.userId, words);
    if (inQuietHours(preferences, options.now?.() ?? new Date())) return true;
    // One push of it on its way says the new words when it is sent; only one already sent is followed by another.
    if (channels.push) for (const subscriptionId of await ports.deliverableSubscriptions(candidate.userId)) {
      const job = { notificationId: held.id, subscriptionId, userId: candidate.userId, hiddenTitle };
      if (!await ports.pushWaiting?.(job)) await ports.enqueuePush(job);
    }
    return true;
  }
  const inserted = await ports.insertNotification({
    id: notificationId, userId: candidate.userId, source, reason: candidate.reason, eventId: event.id,
    title: sealed ? hiddenTitle : candidate.title, body: sealed ? '' : candidate.body,
    url: candidate.url, inInbox: channels.inApp,
    // AI origin is persisted at write time (F-029): an agent actor or an agent-authored source.
    aiOrigin: candidate.aiOrigin === true || isAgentActor(event.actorId),
    ...(candidate.answer ? { answer: true } : {}), from: candidate.from ?? event.actorId,
  });
  if (!inserted) return false;
  // Its person wrote there after the message already (the generator runs after it): answered, so it is in done today and nothing interrupts.
  if ((candidate.reason === 'question' || candidate.reason === 'mention') && await ports.answeredBefore?.(candidate.userId, notificationId)) return true;

  const now = options.now?.() ?? new Date();
  // Quiet hours (C-31): no push and no email while they last, and nothing is sent when they end; the inbox row is stored above.
  if (inQuietHours(preferences, now)) return true;
  // The open tab's notice follows the same rule as push: the level and quiet hours, after the mute rule above (#1243, #1249).
  if (channels.push) notices.push({ notificationId, userId: candidate.userId, workspaceId: event.workspaceId, source: candidate.source, actorId: candidate.from ?? event.actorId });
  if (channels.push) {
    for (const subscriptionId of await ports.deliverableSubscriptions(candidate.userId)) {
      await ports.enqueuePush({ notificationId, subscriptionId, userId: candidate.userId, hiddenTitle });
    }
  }
  if (channels.email && options.emailAvailable
    && !await ports.emailedRecently(candidate.userId, candidate.source, new Date(now.getTime() - EMAIL_CALM_WINDOW_MS))) {
    // One copy for each address that is switched on: the sign-in address, and every confirmed extra address (C-49).
    for (const emailId of await ports.insertEmails({ notificationId, userId: candidate.userId, account: preferences.accountEnabled })) await ports.enqueueEmail({ emailId });
  }
  return true;
}

/** Attempts before an event whose generation keeps failing is dead-lettered and passed. */
export const GENERATION_MAX_ATTEMPTS = 5;

export interface GenerationResult {
  processed: number;
  created: number;
  /** True when an event failed and will be retried: the cursor stopped just before it. */
  stalled: boolean;
}

/**
 * Processes the next batch of committed events after the generator's cursor, in one
 * transaction that holds the cursor row, so concurrent workers never process an event twice
 * and a crash leaves the cursor where the stored notifications end. Each event runs in its own
 * savepoint. When one fails, the cursor stops just before it (the events before it commit) and
 * the failure is counted, so a transient error is retried rather than losing the event's
 * notifications. Only after `GENERATION_MAX_ATTEMPTS` failures is it dead-lettered (recorded,
 * logged) and passed, so one poisoned event cannot block everyone's notifications forever.
 */
export async function generateNotifications(uow: GeneratorUnitOfWork, options: GenerationOptions, limit = GENERATOR_BATCH): Promise<GenerationResult> {
  return uow.run(async (ports) => {
    const cursor = await ports.lockCursor();
    const events = await ports.eventsAfter(cursor, limit);
    let created = 0;
    let done: number | null = null;
    let processed = 0;
    // Notices of the events whose savepoints committed, announced last (see `announceNotices`).
    const notices: NoticeAnnouncement[] = [];
    const announce = async () => { if (notices.length) await ports.announceNotices?.(notices); };
    for (const event of events) {
      try {
        created += await ports.isolate(async () => {
          let count = 0;
          const own: NoticeAnnouncement[] = [];
          for (const candidate of await candidatesFor(event, ports.facts)) {
            // Mentioned or asked in a thread: the person follows it from now on, whatever the notice does (a muted place, the level), unless
            // they chose either way before (#1249).
            if (candidate.thread) await ports.followThread?.(candidate.userId, candidate.thread);
            if (await deliver(ports, event, candidate, options, own)) count++;
          }
          notices.push(...own);
          return count;
        });
      } catch (error) {
        if ((error as { code?: unknown }).code === 'WORKSPACE_LOCKED' && ports.recordWait) {
          await ports.recordWait(event);
          done = event.seq;
          processed++;
          continue;
        }
        // F-030: an error about a sealed workspace's event can quote its content; only its class, code and ids are kept.
        const sealedEvent = await Promise.resolve(ports.facts.sealedWorkspace?.(event.workspaceId)).catch(() => ({ name: '' }));
        const message = sealedEvent ? redactedError(error, [event.id]).message : (error as Error).message ?? String(error);
        const attempts = await ports.recordFailure(event.id, message);
        if (attempts < GENERATION_MAX_ATTEMPTS) {
          options.log?.('Notification generation failed; the event will be retried', { eventId: event.id, kind: event.kind, attempts, error: message });
          if (done !== null) await ports.advanceCursor(done);
          await announce();
          return { processed, created, stalled: true };
        }
        await ports.deadLetter(event.id);
        options.log?.('Notification generation gave up on an event (dead-lettered)', { eventId: event.id, kind: event.kind, attempts, error: message });
      }
      done = event.seq;
      processed++;
    }
    if (done !== null) await ports.advanceCursor(done);
    await announce();
    return { processed, created, stalled: false };
  });
}

/**
 * F-030: replays one event that waited while its sealed workspace was locked (after unlock). Notifications are unique
 * per (recipient, event), so a replay never duplicates; a workspace locked again throws `WORKSPACE_LOCKED`.
 */
export async function replayWaitedEvent(uow: GeneratorUnitOfWork, eventId: string, options: GenerationOptions): Promise<number> {
  return uow.run(async (ports) => {
    const event = await ports.eventById?.(eventId);
    if (!event) return 0;
    let count = 0;
    for (const candidate of await candidatesFor(event, ports.facts)) if (await deliver(ports, event, candidate, options)) count++;
    return count;
  });
}
