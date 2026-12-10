import { randomUUID } from 'node:crypto';
import { assistantChangeWords, assistantWorkChangeArgs, DM_NOTIFICATIONS_CHANGED_EVENT, GIVEN_TASKS_WINDOW_MS, messagePreview, PROJECT_NOTIFICATIONS_CHANGED_EVENT } from '@flux/contracts';
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, sql } from 'drizzle-orm';
import * as schema from '../schema.js';
import { docCommentRows } from './doc-comments.js';
import { openRows } from '../sealing.js';
import { assignmentNotificationActive, windowEvents, type TasksWindow } from './notification-lifecycle.js';
import { notificationHiddenWhileAiOff } from './space-ai.js';
import { eventRepository } from './events.js';
import type { DbExecutor } from './push.js';

/**
 * F-030 (#712 review P2-3): the muted list opens its names per workspace. A place in a locked encrypted workspace is
 * named by its workspace (visible metadata) instead of failing the whole settings page with 423.
 */
async function openNamedOrLocked<T extends { workspaceId: string }>(db: DbExecutor, table: 'projects' | 'dms', rows: T[], name: (row: T, label: string) => T) {
  const out: T[] = [];
  for (const workspaceId of new Set(rows.map((row) => row.workspaceId))) {
    const group = rows.filter((row) => row.workspaceId === workspaceId);
    try { out.push(...await openRows(db, table, group)); }
    catch (error) {
      if ((error as { code?: unknown }).code !== 'WORKSPACE_LOCKED') throw error;
      const [ws] = await db.select({ name: schema.workspaces.name }).from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId));
      out.push(...group.map((row) => name(row, ws?.name ?? 'Encrypted space')));
    }
  }
  return out;
}

/**
 * Drizzle rows for notification generation, preferences, delivery addresses and the email
 * outbox (issue #116). They satisfy the ports in `packages/core/src/notifications/ports.ts`
 * structurally (this package does not depend on core) and make no access decisions: the core
 * use cases ask the access policy before anything reaches a person.
 */

const n = schema.notifications;
const e = schema.events;
const p = schema.notificationPreferences;
const m = schema.notificationMutes;
const f = schema.notificationFollows;
const a = schema.notificationAddresses;
const t = schema.notificationAddressTokens;
const ob = schema.notificationEmails;
const CURSOR = 'generator';

type Reason = 'mention' | 'question' | 'reply' | 'dm' | 'assigned' | 'review' | 'invitation' | 'approval' | 'call' | 'message' | 'reminder';
type SourceType = 'workspace' | 'project' | 'dm';

export interface StoredPreferenceRow {
  level: 'needsYou' | 'everything' | 'nothing';
  emailMe: boolean;
  accountEnabled: boolean;
  quietEnabled: boolean;
  quietStart: number;
  quietEnd: number;
  timeZone: string;
  soundMessages: boolean;
  soundCalls: boolean;
  hidePreviews: boolean;
}

type PreferenceRecord = typeof schema.notificationPreferences.$inferSelect;
const storedRow = (row: PreferenceRecord): StoredPreferenceRow => ({
  level: row.level, emailMe: row.emailMe, accountEnabled: row.accountEnabled, quietEnabled: row.quietEnabled, quietStart: row.quietStart,
  quietEnd: row.quietEnd, timeZone: row.timeZone, soundMessages: row.soundMessages, soundCalls: row.soundCalls,
  hidePreviews: row.hidePreviews,
});

/** What the generator reads and writes inside its transaction. */
export function notificationGeneratorRows(db: DbExecutor) {
  return {
    async lockCursor() {
      const [row] = await db.select({ seq: schema.notificationCursor.seq }).from(schema.notificationCursor)
        .where(eq(schema.notificationCursor.id, CURSOR)).for('update');
      if (row) return row.seq;
      await db.insert(schema.notificationCursor).values({ id: CURSOR, seq: 0 }).onConflictDoNothing();
      const [created] = await db.select({ seq: schema.notificationCursor.seq }).from(schema.notificationCursor)
        .where(eq(schema.notificationCursor.id, CURSOR)).for('update');
      return created!.seq;
    },
    async advanceCursor(seq: number) {
      await db.update(schema.notificationCursor).set({ seq }).where(and(eq(schema.notificationCursor.id, CURSOR), sql`${schema.notificationCursor.seq} < ${seq}`));
    },
    async eventsAfter(seq: number, limit: number) {
      const rows = await db.select({ id: e.id, seq: e.seq, kind: e.kind, workspaceId: e.workspaceId, objectId: e.objectId, actorId: e.actorId, data: e.data })
        .from(e).where(and(gt(e.seq, seq), isNotNull(e.workspaceId))).orderBy(asc(e.seq)).limit(limit);
      return rows.map((row) => ({ ...row, workspaceId: row.workspaceId!, data: (row.data ?? {}) as Record<string, unknown> }));
    },
    async insertNotification(row: {
      id: string; userId: string; source: { workspaceId: string; type: SourceType; id: string }; reason: Reason; eventId: string;
      title: string; body: string; url: string; inInbox: boolean; aiOrigin: boolean; answer?: boolean; from: string;
    }) {
      const inserted = await db.insert(n).values({
        id: row.id, userId: row.userId, workspaceId: row.source.workspaceId, sourceType: row.source.type, sourceId: row.source.id,
        reason: row.reason, eventId: row.eventId, title: row.title, body: row.body, url: row.url, inInbox: row.inInbox, aiOrigin: row.aiOrigin,
        answer: row.answer === true, fromActor: row.from,
      }).onConflictDoNothing({ target: [n.userId, n.eventId], where: sql`${n.eventId} IS NOT NULL` }).returning({ id: n.id });
      return inserted.length > 0;
    },
    /** The giver's one notification says its new words, and is unread and the newest again (#1716). */
    async regroupNotice(id: string, words: { title: string; body: string; url: string }) {
      await db.update(n).set({ title: words.title, body: words.body, url: words.url, readAt: null, createdAt: sql`now()` }).where(eq(n.id, id));
    },
    async emailedRecently(userId: string, source: { type: string; id: string }, since: Date) {
      const rows = await db.select({ id: ob.id }).from(ob).innerJoin(n, eq(n.id, ob.notificationId))
        .where(and(eq(ob.userId, userId), eq(n.sourceType, source.type as SourceType), eq(n.sourceId, source.id), gte(ob.createdAt, since))).limit(1);
      return rows.length > 0;
    },
    /** A person mentioned or asked in a thread follows it, unless they chose either way before (#1249). */
    async followThread(userId: string, conversationId: string) {
      await db.insert(f).values({ userId, conversationId, following: true }).onConflictDoNothing();
    },
    async recordFailure(eventId: string, error: string) {
      const f = schema.notificationGenerationFailures;
      const [row] = await db.insert(f).values({ eventId, attempts: 1, lastError: error.slice(0, 500) })
        .onConflictDoUpdate({ target: f.eventId, set: { attempts: sql`${f.attempts} + 1`, lastError: error.slice(0, 500), updatedAt: sql`now()` } })
        .returning({ attempts: f.attempts });
      return row!.attempts;
    },
    /** F-030: an event of a locked sealed workspace waits (ids only) for `workspace-encryption.resume.v1`. */
    async recordWait(event: { id: string; workspaceId: string }) {
      await db.execute(sql`INSERT INTO sealed_job_waits (id, workspace_id, queue, payload)
        VALUES (gen_random_uuid(), ${event.workspaceId}::uuid, 'notifications.generate', ${JSON.stringify({ eventId: event.id })}::jsonb)`);
    },
    async eventById(id: string) {
      const [row] = await db.select({ id: e.id, seq: e.seq, kind: e.kind, workspaceId: e.workspaceId, objectId: e.objectId, actorId: e.actorId, data: e.data })
        .from(e).where(eq(e.id, id));
      return row && row.workspaceId ? { ...row, workspaceId: row.workspaceId, data: (row.data ?? {}) as Record<string, unknown> } : null;
    },
    async deadLetter(eventId: string) {
      const f = schema.notificationGenerationFailures;
      await db.update(f).set({ deadAt: sql`now()` }).where(eq(f.eventId, eventId));
    },
    /** One copy for the sign-in address when `account`, and one for each confirmed extra address that is switched on (C-49). */
    async insertEmails(row: { notificationId: string; userId: string; account: boolean }) {
      const values: { id: string; notificationId: string; userId: string; addressKind: 'account' | 'extra'; addressId: string | null }[] = [];
      if (row.account) values.push({ id: randomUUID(), notificationId: row.notificationId, userId: row.userId, addressKind: 'account', addressId: null });
      const extras = await db.select({ id: a.id }).from(a).where(and(eq(a.userId, row.userId), eq(a.enabled, true), isNotNull(a.verifiedAt))).orderBy(a.createdAt, a.id);
      for (const extra of extras) values.push({ id: randomUUID(), notificationId: row.notificationId, userId: row.userId, addressKind: 'extra', addressId: extra.id });
      if (!values.length) return [];
      const inserted = await db.insert(ob).values(values).onConflictDoNothing().returning({ id: ob.id });
      return inserted.map((item) => item.id);
    },
  };
}

/** The task `w` is one the window still stands for: theirs now, or still waiting for them, and not undone. */
const standingTask = (kind: TasksWindow, userId: string) => (kind === 'given'
  ? sql`EXISTS (SELECT 1 FROM project_work_owners o WHERE o.work_id = w.id AND o.user_id = ${userId}) AND w.creation_reverted_at IS NULL`
  : sql`w.status = 'blocked' AND w.waiting_for_user_id = ${userId} AND w.creation_reverted_at IS NULL`);

/**
 * The tasks the agent `agentId` (a server agent, or the one behind a local client's connection) gave `userId`, or made wait for them, in 10
 * minutes (#1716, #1727): the agent's name and owner; the person's notification of such a task by that agent from the same window as this
 * one (`eventId`), the newest; and how many of the agent's tasks of that kind, made from that notification's event, or from this one when
 * there is none, to 10 minutes after it, are still theirs (or still wait for them) and not undone. The window runs by the order the events
 * were committed (`seq`, the order the generator reads them in) from its first event, and by their times to 10 minutes after it: two
 * creations at once can be committed in the opposite order to the one they started in, and the one read second is then not a window of its
 * own. Every read is bounded by time: the person's notifications since 10 minutes before this event, and the company's events within 10
 * minutes of the window's start (`events_workspace_idx`). Null when the agent is not found.
 */
async function windowTasks(db: DbExecutor, kind: TasksWindow, eventId: string, agentId: string, userId: string) {
  const window = sql`(${GIVEN_TASKS_WINDOW_MS} * interval '1 millisecond')`;
  const actor = `agent:${agentId}`;
  const [row] = (await db.execute(sql`WITH me AS (SELECT created_at, seq, workspace_id FROM events WHERE id = ${eventId}::uuid AND workspace_id IS NOT NULL),
    notice AS (SELECT n.id, n.title, n.body, n.url, e.created_at AS start, e.seq AS first FROM notifications n JOIN events e ON e.id = n.event_id, me
      WHERE n.user_id = ${userId} AND n.reason = 'assigned' AND n.created_at >= me.created_at - ${window}
        AND ${windowEvents(kind, 'e', userId)} AND e.actor_id = ${actor} AND e.workspace_id = me.workspace_id
        AND e.seq <= me.seq AND e.created_at >= me.created_at - ${window}
      ORDER BY e.seq DESC LIMIT 1),
    span AS (SELECT coalesce((SELECT start FROM notice), me.created_at) AS start, coalesce((SELECT first FROM notice), me.seq) AS first, me.workspace_id FROM me)
    SELECT a.name AS "agentName", a.owner_user_id AS "ownerId",
      EXISTS (SELECT 1 FROM workspaces w JOIN workspace_removed_people r ON r.workspace_id = coalesce(w.company_workspace_id, w.id)
        WHERE w.id = a.workspace_id AND r.user_id = a.owner_user_id) AS "ownerRemoved",
      (SELECT json_build_object('id', id, 'title', title, 'body', body, 'url', url) FROM notice) AS notice,
      (SELECT count(DISTINCT w.id)::int FROM span, events g JOIN project_work_items w ON w.id = (g.data->>'workId')::uuid
        WHERE g.workspace_id = span.workspace_id AND g.seq >= span.first AND g.created_at >= span.start - ${window} AND g.created_at <= span.start + ${window}
          AND ${windowEvents(kind, 'g', userId)} AND g.actor_id = ${actor} AND ${standingTask(kind, userId)}) AS count
    FROM me JOIN agents a ON a.id = ${agentId}::uuid`)).rows as {
      agentName: string; ownerId: string; ownerRemoved: boolean; count: number;
      notice: { id: string; title: string; body: string; url: string | null } | null }[];
  return row ?? null;
}

/** Current domain rows that explain an event. */
export function notificationFactRows(db: DbExecutor) {
  const names = async (userIds: string[]) => {
    const ids = [...new Set(userIds)];
    if (!ids.length) return new Map<string, string>();
    const rows = await db.select({ id: schema.authUsers.id, name: schema.authUsers.name }).from(schema.authUsers).where(inArray(schema.authUsers.id, ids));
    return new Map(rows.map((row) => [row.id, row.name]));
  };
  // F-030: a sealed workspace's content is opened here, in RAM, only to decide who is told and why; the generator
  // stores a content-free title for it (`sealedWorkspace`).
  const projectName = async (projectId: string) => {
    const [row] = await openRows(db, 'projects', await db.select({ id: schema.projects.id, workspaceId: schema.projects.workspaceId, name: schema.projects.name })
      .from(schema.projects).where(eq(schema.projects.id, projectId)));
    return row?.name ?? 'a project';
  };
  /** The label of a call's place, read only where the place is still in its space: the space's name for a call of the space (F-041). */
  const sessionAnchor = async (session: typeof schema.liveSessions.$inferSelect) => {
    let anchor: { type: 'space' | 'conversation' | 'work' | 'doc'; label: string } | null = null;
    // A call of the space (F-041) is named by the space; so is one held on a map before the map was removed (C-75).
    const spaceCall = !session.conversationId && !session.workId && !session.docId;
    if (spaceCall) anchor = { type: 'space', label: await projectName(session.projectId) };
    else if (session.conversationId) {
      const pm = schema.projectMessages;
      const [opening] = await db.select({ body: pm.body, attachmentCount: pm.attachmentCount }).from(pm)
        .where(and(eq(pm.conversationId, session.conversationId), eq(pm.projectId, session.projectId))).orderBy(asc(pm.sequence)).limit(1);
      if (opening) anchor = { type: 'conversation', label: messagePreview(opening.body, opening.attachmentCount) };
    } else if (session.workId) {
      const w = schema.projectWorkItems;
      const [work] = await db.select({ title: w.title }).from(w).where(and(eq(w.id, session.workId), eq(w.projectId, session.projectId)));
      if (work) anchor = { type: 'work', label: work.title };
    } else if (session.docId) {
      const pmat = schema.projectMaterials;
      const v = schema.projectMaterialVersions;
      const [doc] = await db.select({ title: v.title }).from(pmat)
        .innerJoin(v, and(eq(v.materialId, pmat.id), eq(v.version, pmat.currentVersion)))
        .where(and(eq(pmat.id, session.docId), eq(pmat.projectId, session.projectId)));
      if (doc) anchor = { type: 'doc', label: doc.title };
    }
    return anchor;
  };
  const workOwners = async (ids: string[]) => {
    if (!ids.length) return [];
    // The people among the owners of each task (#1669), each once.
    const o = schema.projectWorkOwners;
    const rows = await db.selectDistinct({ owner: o.userId }).from(o).where(and(inArray(o.workId, ids), isNotNull(o.userId)));
    return rows.map((row) => row.owner!);
  };
  const linkedWork = async (fromId: string) => {
    const rows = await db.select({ id: schema.projectObjectLinks.toId }).from(schema.projectObjectLinks)
      .where(and(eq(schema.projectObjectLinks.fromId, fromId), eq(schema.projectObjectLinks.role, 'affects'), eq(schema.projectObjectLinks.toType, 'work')));
    return rows.map((row) => row.id);
  };
  const agentOwner = async (kind: string, id: string) => {
    if (kind !== 'agent') return null;
    const [row] = await db.select({ owner: schema.agents.ownerUserId }).from(schema.agents).where(eq(schema.agents.id, id));
    return row?.owner ?? null;
  };
  /**
   * Which of these messages reached the person's Inbox as a question to them (#1424 decision 1): the notice the generator stored for them, reason
   * `question`, whatever made it one (their name, or an answer to what they asked). The one detection decides the asker of an answer too.
   */
  const askedOf = async (userId: string, sourceType: SourceType, sourceId: string, rows: { authorId: string; url: string }[]) => {
    if (!rows.length) return [];
    const asked = new Set((await db.select({ url: n.url }).from(n).where(and(eq(n.userId, userId), eq(n.reason, 'question'), eq(n.sourceType, sourceType),
      eq(n.sourceId, sourceId), inArray(n.url, rows.map((item) => item.url))))).map((item) => item.url));
    return rows.map((item) => ({ authorId: item.authorId, askedAuthor: asked.has(item.url) }));
  };
  return {
    names,
    /** Of these people, who chose "Everything" (only they get a `message` push, C-65): a person who never changed anything is at the default, Only what needs me. */
    async everythingLevel(userIds: string[]) {
      if (!userIds.length) return new Set<string>();
      const p = schema.notificationPreferences;
      return new Set((await db.select({ id: p.userId }).from(p).where(and(inArray(p.userId, userIds), eq(p.level, 'everything')))).map((row) => row.id));
    },
    async sealedWorkspace(workspaceId: string) {
      const [row] = await db.select({ name: schema.workspaces.name, encrypted: schema.workspaces.encrypted }).from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId));
      return row?.encrypted ? { name: row.name } : null;
    },
    async audience(eventId: string) {
      const rows = await db.select({ recipient: schema.eventAudience.recipient }).from(schema.eventAudience)
        .where(and(eq(schema.eventAudience.eventId, eventId), sql`${schema.eventAudience.recipient} LIKE 'human:%'`));
      return rows.map((row) => row.recipient.slice('human:'.length));
    },
    /** A message of a comment thread on a Wiki page (C-85 (21)), with its space's name. */
    async docCommentMessage(messageId: string) {
      const facts = await docCommentRows(db).noticeFacts(messageId);
      return facts ? { ...facts, projectName: await projectName(facts.projectId) } : null;
    },
    async projectMessage(messageId: string) {
      const pm = schema.projectMessages;
      const [row] = await db.select({ message: pm, createdBy: schema.projectConversations.createdBy, createdByAgentId: schema.projectConversations.createdByAgentId }).from(pm)
        .innerJoin(schema.projectConversations, eq(schema.projectConversations.id, pm.conversationId)).where(eq(pm.id, messageId)).for('share', { of: pm });
      // The row is held `FOR SHARE` until the batch commits, so an author's Delete (which locks it `FOR UPDATE`) waits for the notices
      // written from these words and then removes them; a Delete that came first is read here as removed. A message its author
      // deleted before this ran tells no one anything (#1006).
      if (!row || row.message.removedAt) return null;
      const message = (await openRows(db, 'project_messages', [row.message]))[0]!;
      const [opening] = await openRows(db, 'project_messages', await db.select({ id: pm.id, workspaceId: pm.workspaceId, body: pm.body, attachmentCount: pm.attachmentCount }).from(pm)
        .where(eq(pm.conversationId, message.conversationId)).orderBy(asc(pm.sequence)).limit(1));
      const earlier = await db.selectDistinct({ authorId: pm.authorId }).from(pm)
        .where(and(eq(pm.conversationId, message.conversationId), sql`${pm.sequence} < ${message.sequence}`, isNotNull(pm.authorId)));
      // What people chose for this thread (#1249): Follow and Unfollow, which win over "its starter and earlier writers follow it". A choice
      // applies to the messages sent after it, so reading an event again later (a rewound cursor) decides as it did.
      const chosen = await db.select({ userId: f.userId, following: f.following }).from(f)
        .where(and(eq(f.conversationId, message.conversationId), lte(f.updatedAt, message.createdAt)));
      // The owner's mark in the agent's label (#1424, 2026-11-17): removed from the company (of an encrypted space: its company), as `namesIn` reads it.
      const ownerRemoved = sql<boolean>`EXISTS (SELECT 1 FROM workspaces w JOIN workspace_removed_people r ON r.workspace_id = coalesce(w.company_workspace_id, w.id)
        WHERE w.id = ${message.workspaceId}::uuid AND r.user_id = ${schema.agents.ownerUserId})`;
      const [agent] = message.authorAgentId ? await db.select({ name: schema.agents.name, ownerUserId: schema.agents.ownerUserId, ownerRemoved }).from(schema.agents)
        .where(and(eq(schema.agents.workspaceId, message.workspaceId), eq(schema.agents.id, message.authorAgentId))) : [];
      // A local client writes as its person and may tell people (LC-2); every other agent's line tells only its owner (#1089, AG-4). An
      // identity with a server setup is a server agent whatever else signed in as it, and one with neither tells only its owner too.
      const [client] = message.authorAgentId ? await db.select({ id: schema.agentConnections.id }).from(schema.agentConnections)
        .where(and(eq(schema.agentConnections.agentId, message.authorAgentId), ne(schema.agentConnections.computeSource, 'owner_assistant'))).limit(1) : [];
      const [server] = message.authorAgentId ? await db.select({ id: schema.assistantSettings.agentId }).from(schema.assistantSettings)
        .where(eq(schema.assistantSettings.agentId, message.authorAgentId)).limit(1) : [];
      const [asked] = await db.select({ userId: schema.agentQuestions.askedUserId, question: schema.agentQuestions.question }).from(schema.agentQuestions)
        .where(eq(schema.agentQuestions.messageId, message.id));
      // What others wrote here since the author last did (#1424 decision 1): a message among them that reached the author's Inbox as a question
      // to them is answered now.
      const sinceRows = message.authorId === null ? [] : await db.select({ id: pm.id, authorId: pm.authorId }).from(pm)
        .where(and(eq(pm.conversationId, message.conversationId), lt(pm.sequence, message.sequence), isNotNull(pm.authorId), ne(pm.authorId, message.authorId), isNull(pm.removedAt),
          sql`${pm.sequence} > coalesce((SELECT max(own.sequence) FROM project_messages own WHERE own.conversation_id = ${message.conversationId} AND own.author_id = ${message.authorId} AND own.sequence < ${message.sequence}), 0)`))
        .orderBy(desc(pm.sequence)).limit(20);
      const since = message.authorId === null ? [] : await askedOf(message.authorId, 'project', message.projectId,
        sinceRows.map((item) => ({ authorId: item.authorId!, url: `/projects/${message.projectId}/conversations/${message.conversationId}#message-${item.id}` })));
      // A decision's one discussion (#1424): a question in it that names nobody asks the decision's proposer, an agent's owner for an
      // agent's proposal (persona round 8 P2 3), and its notice names the decision.
      const pd = schema.projectDecisions;
      const [bound] = await openRows(db, 'project_decisions', await db.select({ id: pd.id, workspaceId: pd.workspaceId, title: pd.title, proposedByKind: pd.proposedByKind, proposedById: pd.proposedById })
        .from(schema.projectDecisionDiscussions).innerJoin(pd, eq(pd.id, schema.projectDecisionDiscussions.decisionId))
        .where(eq(schema.projectDecisionDiscussions.conversationId, message.conversationId)));
      const askee = !bound ? null : bound.proposedByKind === 'human' ? bound.proposedById
        : (await db.select({ owner: schema.agents.ownerUserId }).from(schema.agents).where(eq(schema.agents.id, bound.proposedById)))[0]?.owner ?? null;
      // A task's one discussion is on the task's card, not a message of the space's stream (only its first message can open one).
      const [task] = message.sequence === 1 ? await db.select({ id: schema.projectTaskDiscussions.workId }).from(schema.projectTaskDiscussions)
        .where(eq(schema.projectTaskDiscussions.conversationId, message.conversationId)).limit(1) : [];
      return {
        asked: asked ?? null, ...(bound ? { decision: { title: bound.title, askee } } : {}), ...(task ? { inTask: true } : {}),
        id: message.id, workspaceId: message.workspaceId, projectId: message.projectId, projectName: await projectName(message.projectId),
        conversationId: message.conversationId, opening: messagePreview(opening?.body ?? message.body, opening?.attachmentCount ?? message.attachmentCount), conversationCreatedBy: row.createdBy !== null ? { kind: 'human' as const, id: row.createdBy } : { kind: 'agent' as const, id: row.createdByAgentId! },
        author: message.authorId !== null ? { kind: 'human' as const, id: message.authorId } : { kind: 'agent' as const, id: message.authorAgentId! },
        authorName: agent?.name ?? null, ...(agent ? { authorOwnerId: agent.ownerUserId, authorOwnerRemoved: agent.ownerRemoved } : {}), via: message.via ?? null, viaAgent: !!message.via && !!message.viaColour, body: message.body, attachmentCount: message.attachmentCount, sequence: message.sequence, earlierAuthors: earlier.map((item) => item.authorId!), threadFollows: chosen,
        since,
        ...(message.authorAgentId && (server || !client) ? { onlyNotifies: agent?.ownerUserId ?? '' } : {}),
      };
    },
    async joinQuestions(userId: string, place: { projectId: string } | { workspaceId: string }, days: number) {
      const pm = schema.projectMessages;
      const pr = schema.projects;
      const scope = 'projectId' in place ? eq(pm.projectId, place.projectId) : and(eq(pr.workspaceId, place.workspaceId), eq(pr.visibility, 'workspace'));
      const rows = await db.select({ message: pm }).from(pm).innerJoin(pr, eq(pr.id, pm.projectId))
        .where(and(scope, isNull(pm.removedAt), isNotNull(pm.authorId), ne(pm.authorId, userId), gte(pm.createdAt, sql`now() - make_interval(days => ${days})`),
          sql`NOT EXISTS (SELECT 1 FROM project_messages later WHERE later.conversation_id = ${pm.conversationId} AND later.sequence > ${pm.sequence}
            AND later.removed_at IS NULL AND later.author_id IS DISTINCT FROM ${pm.authorId})`,
          sql`NOT EXISTS (SELECT 1 FROM notifications told WHERE told.user_id = ${userId}
            AND told.url = '/projects/' || ${pm.projectId}::text || '/conversations/' || ${pm.conversationId}::text || '#message-' || ${pm.id}::text)`))
        .orderBy(desc(pm.createdAt), desc(pm.id)).limit(200);
      const messages = await openRows(db, 'project_messages', rows.map((row) => row.message));
      const out = [];
      for (const message of messages) {
        out.push({ id: message.id, projectId: message.projectId, projectName: await projectName(message.projectId), conversationId: message.conversationId,
          authorId: message.authorId!, via: message.via ?? null, viaAgent: !!message.via && !!message.viaColour, body: message.body, attachmentCount: message.attachmentCount });
      }
      return out;
    },
    async dmMessage(dmId: string, messageId: string) {
      const [row] = await db.select({ message: schema.dmMessages, dm: schema.dms }).from(schema.dmMessages)
        .innerJoin(schema.dms, eq(schema.dms.id, schema.dmMessages.dmId))
        .where(and(eq(schema.dmMessages.id, messageId), eq(schema.dmMessages.dmId, dmId))).for('share', { of: schema.dmMessages });
      // Held `FOR SHARE` until the batch commits, as for a space's message: a Delete waits and then removes the notices written here.
      if (!row || row.message.removedAt) return null;
      const participants = await db.select({ id: schema.dmParticipants.userId }).from(schema.dmParticipants).where(eq(schema.dmParticipants.dmId, dmId));
      const [message] = await openRows(db, 'dm_messages', [row.message]);
      const [dm] = await openRows(db, 'dms', [row.dm]);
      // What others wrote at this message's level (the roots, or its thread with its root) since its author last did there (#1424 decision 1).
      const dmm = schema.dmMessages;
      const root = row.message.threadRootId;
      const level = root ? sql`(${dmm.threadRootId} = ${root} OR ${dmm.id} = ${root})` : isNull(dmm.threadRootId);
      const ownLevel = root ? sql`(own.thread_root_id = ${root} OR own.id = ${root})` : sql`own.thread_root_id IS NULL`;
      const sinceRows = await db.select({ id: dmm.id, authorId: dmm.authorId }).from(dmm)
        .where(and(eq(dmm.dmId, dmId), level, lt(dmm.sequence, row.message.sequence), ne(dmm.authorId, row.message.authorId), eq(dmm.kind, 'text'), isNull(dmm.removedAt),
          sql`${dmm.sequence} > coalesce((SELECT max(own.sequence) FROM dm_messages own WHERE own.dm_id = ${dmId} AND own.author_id = ${row.message.authorId} AND own.sequence < ${row.message.sequence} AND ${ownLevel}), 0)`))
        .orderBy(desc(dmm.sequence)).limit(20);
      const since = await askedOf(row.message.authorId, 'dm', dmId, sinceRows.map((item) => ({ authorId: item.authorId, url: `/dm/${dmId}#message-${item.id}` })));
      return {
        id: message!.id, workspaceId: dm!.workspaceId, dmId, kind: dm!.kind as 'pair' | 'group', title: dm!.title,
        authorId: message!.authorId, via: message!.via ?? null, viaAgent: !!message!.via && !!message!.viaColour, body: message!.body, participantIds: participants.map((item) => item.id),
        since,
      };
    },
    async work(workId: string) {
      const w = schema.projectWorkItems;
      const [read] = await openRows(db, 'project_work_items', await db.select({ id: w.id, workspaceId: w.workspaceId, projectId: w.projectId, title: w.title, number: w.number,
        ownerUserIds: sql<string[]>`(SELECT coalesce(array_agg(o.user_id ORDER BY o.position), '{}') FROM project_work_owners o WHERE o.work_id = "project_work_items"."id" AND o.user_id IS NOT NULL)`,
        waitingForUserId: w.waitingForUserId, status: w.status, blocker: w.blocker, dropped: w.dropped }).from(w).where(and(eq(w.id, workId), isNull(w.creationRevertedAt))));
      if (!read) return null;
      const { workspaceId: _workspace, ...row } = read; void _workspace;
      return { ...row, projectName: await projectName(row.projectId) };
    },
    async decision(decisionId: string) {
      const d = schema.projectDecisions;
      const [row] = await openRows(db, 'project_decisions', await db.select({ id: d.id, workspaceId: d.workspaceId, projectId: d.projectId, title: d.title, kind: d.proposedByKind, by: d.proposedById }).from(d).where(eq(d.id, decisionId)));
      if (!row) return null;
      return {
        id: row.id, projectId: row.projectId, projectName: await projectName(row.projectId), title: row.title,
        by: { kind: row.kind as 'human' | 'agent', id: row.by }, workOwners: await workOwners(await linkedWork(row.id)), agentOwner: await agentOwner(row.kind, row.by),
      };
    },
    /** A call that is still on, with who started it and its place's label (F-041): what its notice says. */
    async liveSession(sessionId: string) {
      const [session] = await db.select().from(schema.liveSessions).where(eq(schema.liveSessions.id, sessionId));
      if (!session || session.state !== 'available') return null;
      const anchor = await sessionAnchor(session);
      if (!anchor) return null;
      return { id: session.id, projectId: session.projectId, projectName: await projectName(session.projectId), startedBy: session.createdBy, anchor };
    },
    /** A pending invitation of an available session, with its anchor's project-level label (#62). */
    async liveInvitation(invitationId: string) {
      const li = schema.liveInvitations;
      const ls = schema.liveSessions;
      const [row] = await db.select({ invitation: li, session: ls }).from(li)
        .innerJoin(ls, and(eq(ls.id, li.sessionId), eq(ls.projectId, li.projectId), eq(ls.workspaceId, li.workspaceId)))
        .where(eq(li.id, invitationId));
      if (!row || row.invitation.response !== 'pending' || row.session.state !== 'available') return null;
      const { session } = row;
      const anchor = await sessionAnchor(session);
      if (!anchor) return null;
      return {
        id: row.invitation.id, sessionId: session.id, projectId: session.projectId, projectName: await projectName(session.projectId),
        inviterId: row.invitation.inviterId, recipientId: row.invitation.recipientId, anchor,
      };
    },

    /**
     * The tasks the agent `agentId` (a server agent, or the one behind a local client's connection) gave `userId` in 10 minutes (#1716), see
     * `windowTasks`; those it made wait for them are `waitingTasks` (#1727), a group of its own.
     */
    givenTasks: (eventId: string, agentId: string, userId: string) => windowTasks(db, 'given', eventId, agentId, userId),
    waitingTasks: (eventId: string, agentId: string, userId: string) => windowTasks(db, 'waiting', eventId, agentId, userId),
    /**
     * What the run (or local client) of this change still has waiting for its owner's OK (#1186): its oldest waiting change, with the
     * agent's name and the change in words, or null when nothing of it waits any more (all decided before the notification was written).
     */
    async waitingChange(changeId: string) {
      const c = schema.assistantChanges;
      const [started] = await db.select({ runId: c.runId, connectionId: c.connectionId, ownerUserId: c.ownerUserId }).from(c).where(eq(c.id, changeId));
      if (!started) return null;
      const group = started.runId ? eq(c.runId, started.runId) : and(eq(c.connectionId, started.connectionId!), isNull(c.runId));
      const [row] = await db.select({ change: c, agentName: schema.agents.name }).from(c).innerJoin(schema.agents, eq(schema.agents.id, c.agentId))
        .where(and(group, eq(c.ownerUserId, started.ownerUserId), eq(c.state, 'waiting'))).orderBy(asc(c.createdAt), asc(c.id)).limit(1);
      if (!row) return null;
      const { change } = row;
      // In the change view's words (a task's one changed field names itself: "Rename", "Close").
      const args = ((change.preparedCommand as { args?: unknown } | null)?.args ?? {}) as { changes?: Record<string, unknown> };
      const words = assistantChangeWords(change.operation, assistantWorkChangeArgs(args.changes ?? {}));
      return {
        id: change.id, projectId: change.projectId, projectName: await projectName(change.projectId), ownerUserId: change.ownerUserId,
        agentName: row.agentName, group: (change.runId ?? change.connectionId)!,
        words: change.objectTitle ? `${words.verb} “${change.objectTitle}”` : `${words.verb} the ${words.noun}`,
      };
    },
  };
}

/** Stored preferences and mutes (`PreferenceStore`). */
export function notificationPreferenceRows(db: DbExecutor) {
  return {
    async find(userId: string): Promise<StoredPreferenceRow | null> {
      const [row] = await db.select().from(p).where(eq(p.userId, userId));
      return row ? storedRow(row) : null;
    },
    async save(userId: string, values: StoredPreferenceRow) {
      const set = { ...values, updatedAt: new Date() };
      await db.insert(p).values({ userId, ...set }).onConflictDoUpdate({ target: p.userId, set });
    },
    /** The row locked FOR UPDATE, created with the column defaults when missing. Use inside a transaction. */
    async lock(userId: string): Promise<StoredPreferenceRow> {
      await db.insert(p).values({ userId }).onConflictDoNothing();
      const [row] = await db.select().from(p).where(eq(p.userId, userId)).for('update');
      return storedRow(row!);
    },
    async isMuted(userId: string, source: { type: string; id: string }) {
      if (source.type !== 'project' && source.type !== 'dm') return false;
      const rows = await db.select({ id: m.sourceId }).from(m).where(and(eq(m.userId, userId), eq(m.sourceType, source.type), eq(m.sourceId, source.id)));
      return rows.length > 0;
    },
    async mutes(userId: string) {
      const rows = await db.select({ type: m.sourceType, id: m.sourceId }).from(m).where(eq(m.userId, userId)).orderBy(asc(m.createdAt));
      return rows;
    },
    async setMuted(userId: string, source: { type: 'project' | 'dm'; id: string }, muted: boolean) {
      if (muted) await db.insert(m).values({ userId, sourceType: source.type, sourceId: source.id }).onConflictDoNothing();
      else await db.delete(m).where(and(eq(m.userId, userId), eq(m.sourceType, source.type), eq(m.sourceId, source.id)));
    },
  };
}

/**
 * Tells the person's own tabs that a mute or a follow changed (#1249): one event of the place (`project.notifications_changed.v1`, or
 * `dm.notifications_changed.v1`) for that person alone, by name, with no content. Write it in the transaction of the change, last. A place
 * that no longer exists records nothing.
 */
export async function recordNotificationsChanged(db: DbExecutor, userId: string, place: { type: 'project' | 'dm'; id: string }) {
  const [row] = place.type === 'project'
    ? await db.select({ workspaceId: schema.projects.workspaceId }).from(schema.projects).where(eq(schema.projects.id, place.id))
    : await db.select({ workspaceId: schema.dms.workspaceId }).from(schema.dms).where(eq(schema.dms.id, place.id));
  if (!row) return;
  const actor = `human:${userId}`;
  await eventRepository(db).insert({ id: randomUUID(), kind: place.type === 'project' ? PROJECT_NOTIFICATIONS_CHANGED_EVENT : DM_NOTIFICATIONS_CHANGED_EVENT,
    objectId: place.id, actorId: actor, data: {}, workspaceId: row.workspaceId }, [actor]);
}

/**
 * A person's follow of a thread (#1249): their own choice, else the default (they started the thread or wrote in it). No access decision:
 * the settings use case asks the policy about the thread's space first.
 */
export function notificationFollowRows(db: DbExecutor) {
  return {
    /** The space of a thread, or null for a conversation that does not exist. */
    async locate(conversationId: string) {
      const [row] = await db.select({ projectId: schema.projectConversations.projectId, workspaceId: schema.projectConversations.workspaceId })
        .from(schema.projectConversations).where(eq(schema.projectConversations.id, conversationId));
      return row ?? null;
    },
    async following(userId: string, conversationId: string) {
      const [chosen] = await db.select({ following: f.following }).from(f).where(and(eq(f.userId, userId), eq(f.conversationId, conversationId)));
      if (chosen) return chosen.following;
      const pm = schema.projectMessages;
      const [started] = await db.select({ id: schema.projectConversations.id }).from(schema.projectConversations)
        .where(and(eq(schema.projectConversations.id, conversationId), eq(schema.projectConversations.createdBy, userId)));
      if (started) return true;
      const [wrote] = await db.select({ id: pm.id }).from(pm).where(and(eq(pm.conversationId, conversationId), eq(pm.authorId, userId))).limit(1);
      return !!wrote;
    },
    async set(userId: string, conversationId: string, following: boolean) {
      await db.insert(f).values({ userId, conversationId, following })
        .onConflictDoUpdate({ target: [f.userId, f.conversationId], set: { following, updatedAt: sql`now()` } });
    },
  };
}

/** Names of projects and DMs for the muted list; the caller decides which ones may be shown. */
export function notificationPlaceRows(db: DbExecutor) {
  return {
    async projectNames(ids: string[]) {
      if (!ids.length) return new Map<string, string>();
      const rows = await openNamedOrLocked(db, 'projects', await db.select({ id: schema.projects.id, workspaceId: schema.projects.workspaceId, name: schema.projects.name })
        .from(schema.projects).where(inArray(schema.projects.id, ids)), (row, label) => ({ ...row, name: label }));
      return new Map(rows.map((row) => [row.id, row.name]));
    },
    /** A group's title, or the other participants' names. */
    async dmNames(ids: string[], userId: string) {
      if (!ids.length) return new Map<string, string>();
      const dms = await openNamedOrLocked(db, 'dms', await db.select({ id: schema.dms.id, workspaceId: schema.dms.workspaceId, title: schema.dms.title }).from(schema.dms)
        .where(inArray(schema.dms.id, ids)), (row, label) => ({ ...row, title: label }));
      const people = await db.select({ dmId: schema.dmParticipants.dmId, name: schema.authUsers.name }).from(schema.dmParticipants)
        .innerJoin(schema.authUsers, eq(schema.authUsers.id, schema.dmParticipants.userId))
        .where(and(inArray(schema.dmParticipants.dmId, ids), ne(schema.dmParticipants.userId, userId))).orderBy(asc(schema.authUsers.name));
      return new Map(dms.map((dm) => [dm.id, dm.title ?? (people.filter((row) => row.dmId === dm.id).map((row) => row.name).join(', ') || 'Direct message')]));
    },
  };
}

/** Seconds until a refused send may be tried: the longer of the cooldown and the window, at least one. */
function retryAfter(row: { lastSentAt: Date; windowStart: Date; sent: number } | undefined, limits: { cooldownSeconds: number; perWindow: number; windowSeconds: number }) {
  const now = Date.now();
  const untilCooldown = row ? row.lastSentAt.getTime() + limits.cooldownSeconds * 1000 - now : 0;
  const untilWindow = row && row.sent >= limits.perWindow ? row.windowStart.getTime() + limits.windowSeconds * 1000 - now : 0;
  return Math.max(1, Math.ceil(Math.max(untilCooldown, untilWindow) / 1000));
}

type AddressRow = typeof a.$inferSelect;
const addressRecord = (row: AddressRow) => ({ id: row.id, userId: row.userId, email: row.email, enabled: row.enabled, verifiedAt: row.verifiedAt, lastSentAt: row.lastSentAt });

/** The extra delivery addresses and their verification tokens (`AddressRepository`). */
export function notificationAddressRows(db: DbExecutor) {
  return {
    async list(userId: string) {
      return (await db.select().from(a).where(eq(a.userId, userId)).orderBy(asc(a.createdAt), asc(a.id))).map(addressRecord);
    },
    async find(userId: string, id: string) {
      const [row] = await db.select().from(a).where(and(eq(a.userId, userId), eq(a.id, id)));
      return row ? addressRecord(row) : null;
    },
    /** Null when the person already has the address (compared without regard to case). */
    async add(userId: string, id: string, email: string) {
      const [row] = await db.insert(a).values({ id, userId, email }).onConflictDoNothing().returning();
      return row ? addressRecord(row) : null;
    },
    async setEnabled(userId: string, id: string, enabled: boolean) {
      const [row] = await db.update(a).set({ enabled }).where(and(eq(a.userId, userId), eq(a.id, id))).returning();
      return row ? addressRecord(row) : null;
    },
    async remove(userId: string, id: string) {
      return (await db.delete(a).where(and(eq(a.userId, userId), eq(a.id, id))).returning({ id: a.id })).length > 0;
    },
    /**
     * Reserves one verification send for the person, or answers how long to wait. A single
     * conditional upsert (row-locked by ON CONFLICT) enforces at least `cooldownSeconds` between
     * sends and at most `perWindow` per `windowSeconds`, so concurrent requests cannot both pass.
     */
    async reserveVerificationSend(userId: string, limits: { cooldownSeconds: number; perWindow: number; windowSeconds: number }) {
      const v = schema.notificationVerificationSends;
      const cooldown = sql`make_interval(secs => ${limits.cooldownSeconds})`;
      const window = sql`make_interval(secs => ${limits.windowSeconds})`;
      const reserved = await db.execute(sql`
        INSERT INTO ${v} (user_id, window_start, sent, last_sent_at) VALUES (${userId}, now(), 1, now())
        ON CONFLICT (user_id) DO UPDATE SET
          window_start = CASE WHEN ${v}.window_start <= now() - ${window} THEN now() ELSE ${v}.window_start END,
          sent = CASE WHEN ${v}.window_start <= now() - ${window} THEN 1 ELSE ${v}.sent + 1 END,
          last_sent_at = now()
        WHERE ${v}.last_sent_at <= now() - ${cooldown}
          AND (${v}.window_start <= now() - ${window} OR ${v}.sent < ${limits.perWindow})
        RETURNING user_id`);
      if (reserved.rows.length) return { allowed: true as const };
      const [row] = await db.select().from(v).where(eq(v.userId, userId));
      return { allowed: false as const, retryAfterSeconds: retryAfter(row, limits) };
    },
    /**
     * The same, for the address a link goes to, whichever account asks (#1056): at most `perWindow` per `windowSeconds`, counted under
     * the hash of the address. Rows idle for a day are removed as new ones come.
     */
    async reserveAddressSend(addressHash: string, limits: { perWindow: number; windowSeconds: number }) {
      const v = schema.notificationAddressSends;
      const window = sql`make_interval(secs => ${limits.windowSeconds})`;
      await db.delete(v).where(sql`${v.lastSentAt} < now() - interval '1 day'`);
      const reserved = await db.execute(sql`
        INSERT INTO ${v} (address_hash, window_start, sent, last_sent_at) VALUES (${addressHash}, now(), 1, now())
        ON CONFLICT (address_hash) DO UPDATE SET
          window_start = CASE WHEN ${v}.window_start <= now() - ${window} THEN now() ELSE ${v}.window_start END,
          sent = CASE WHEN ${v}.window_start <= now() - ${window} THEN 1 ELSE ${v}.sent + 1 END,
          last_sent_at = now()
        WHERE ${v}.window_start <= now() - ${window} OR ${v}.sent < ${limits.perWindow}
        RETURNING window_start::text AS reserved_window`);
      if (reserved.rows.length) return { allowed: true as const, window: String(reserved.rows[0]!.reserved_window) };
      const [row] = await db.select().from(v).where(eq(v.addressHash, addressHash));
      return { allowed: false as const, retryAfterSeconds: retryAfter(row, { cooldownSeconds: 0, ...limits }) };
    },
    async releaseAddressSend(addressHash: string, window: string) {
      const v = schema.notificationAddressSends;
      // Only the window the slot was reserved in: the hour may have turned since, and then there is nothing of it to give back.
      await db.update(v).set({ sent: sql`greatest(${v.sent} - 1, 0)` }).where(and(eq(v.addressHash, addressHash), sql`${v.windowStart} = ${window}::timestamptz`));
    },
    async issueToken(addressId: string, tokenHash: string, expiresAt: Date) {
      await db.delete(t).where(eq(t.addressId, addressId));
      await db.insert(t).values({ tokenHash, addressId, expiresAt });
      await db.update(a).set({ lastSentAt: sql`now()` }).where(eq(a.id, addressId));
    },
    /** Single use: the token row is deleted by the same statement that finds it. */
    async consumeToken(userId: string, tokenHash: string) {
      const consumed = await db.delete(t).where(and(
        eq(t.tokenHash, tokenHash), gt(t.expiresAt, sql`now()`),
        sql`EXISTS (SELECT 1 FROM ${a} WHERE ${a.id} = ${t.addressId} AND ${a.userId} = ${userId})`,
      )).returning({ addressId: t.addressId });
      const addressId = consumed[0]?.addressId;
      if (!addressId) return null;
      await db.delete(t).where(eq(t.addressId, addressId));
      const [row] = await db.update(a).set({ verifiedAt: sql`coalesce(${a.verifiedAt}, now())` }).where(eq(a.id, addressId)).returning();
      return row ? addressRecord(row) : null;
    },
  };
}

/** The email outbox as the sender and one-click unsubscribe use it. */
export function notificationEmailRows(db: DbExecutor) {
  return {
    async lockEmail(id: string) {
      const [target] = await db.select({ notificationId: ob.notificationId }).from(ob).where(eq(ob.id, id));
      if (!target) return null;
      // Lock the notification's copies in one order, so concurrent account/extra sends serialize.
      await db.select({ id: ob.id }).from(ob).where(eq(ob.notificationId, target.notificationId)).orderBy(ob.id).for('update');
      const [row] = await db.select({ email: ob, notification: n }).from(ob)
        .innerJoin(n, and(eq(n.id, ob.notificationId), eq(n.userId, ob.userId))).where(eq(ob.id, id)).for('update', { of: ob });
      if (!row) return null;
      return {
        lifecycleActive: await assignmentNotificationActive(db, row.notification),
        aiOff: await notificationHiddenWhileAiOff(db, row.notification.id),
        id: row.email.id, userId: row.email.userId, addressKind: row.email.addressKind, addressId: row.email.addressId, status: row.email.status, attempts: row.email.attempts,
        notification: { id: row.notification.id, reason: row.notification.reason ?? null, source: { workspaceId: row.notification.workspaceId, type: row.notification.sourceType, id: row.notification.sourceId } },
      };
    },
    async mailboxClaimed(notificationId: string, exceptId: string, address: string) {
      const [row] = await db.select({ id: ob.id }).from(ob).where(and(eq(ob.notificationId, notificationId), ne(ob.id, exceptId),
        inArray(ob.status, ['sending', 'sent']), sql`lower(normalize(${ob.address}, NFC)) = lower(${address.normalize('NFC')})`)).limit(1);
      return !!row;
    },
    async accountAddress(userId: string) {
      const [row] = await db.select({ email: schema.authUsers.email }).from(schema.authUsers).where(eq(schema.authUsers.id, userId));
      return row?.email ?? null;
    },
    async extraAddress(addressId: string) {
      const [row] = await db.select({ email: a.email, verifiedAt: a.verifiedAt, enabled: a.enabled }).from(a).where(eq(a.id, addressId));
      return row ? { email: row.email, verified: !!row.verifiedAt, enabled: row.enabled } : null;
    },
    async markSkipped(id: string, reason: string) {
      await db.update(ob).set({ status: 'skipped', skipReason: reason.slice(0, 200) }).where(eq(ob.id, id));
    },
    async markSending(id: string, address: string, unsubscribeHash: string) {
      await db.update(ob).set({ status: 'sending', address, unsubscribeHash, attempts: sql`${ob.attempts} + 1` }).where(and(eq(ob.id, id), eq(ob.status, 'queued')));
    },
    async markSent(id: string) {
      await db.update(ob).set({ status: 'sent', sentAt: sql`now()` }).where(eq(ob.id, id));
    },
    async requeue(id: string, error: string) {
      await db.update(ob).set({ status: 'queued', lastError: error.slice(0, 300), lastErrorAt: sql`now()` }).where(and(eq(ob.id, id), eq(ob.status, 'sending')));
    },
    async failPermanently(id: string, reason: string, error: string) {
      const rows = await db.update(ob).set({ status: 'skipped', skipReason: reason.slice(0, 200), lastError: error.slice(0, 300), lastErrorAt: sql`now()` })
        .where(and(eq(ob.id, id), eq(ob.status, 'sending'))).returning({ id: ob.id });
      return rows.length === 1;
    },
    async promoteSkippedCopy(notificationId: string, exceptId: string, skipReason: string) {
      const [sibling] = await db.select({ id: ob.id }).from(ob).where(and(eq(ob.notificationId, notificationId), ne(ob.id, exceptId),
        eq(ob.status, 'skipped'), eq(ob.skipReason, skipReason))).orderBy(ob.id).limit(1);
      if (!sibling) return null;
      const rows = await db.update(ob).set({ status: 'queued', skipReason: null })
        .where(and(eq(ob.id, sibling.id), eq(ob.status, 'skipped'), eq(ob.skipReason, skipReason))).returning({ id: ob.id });
      return rows[0]?.id ?? null;
    },
    /** When the person's most recent email that has not been sent last failed, if within `since`. */
    async lastFailure(userId: string, since: Date) {
      const [row] = await db.select({ at: ob.lastErrorAt }).from(ob)
        .where(and(eq(ob.userId, userId), ne(ob.status, 'sent'), isNotNull(ob.lastErrorAt), gte(ob.lastErrorAt, since)))
        .orderBy(sql`${ob.lastErrorAt} DESC`).limit(1);
      return row?.at ?? null;
    },
    async findByToken(tokenHash: string) {
      const [row] = await db.select({ userId: ob.userId, addressKind: ob.addressKind, addressId: ob.addressId, address: ob.address }).from(ob).where(eq(ob.unsubscribeHash, tokenHash));
      return row ?? null;
    },
  };
}

/** Marks every unread inbox row read. */
export async function markAllNotificationsRead(db: DbExecutor, userId: string) {
  const rows = await db.update(n).set({ readAt: sql`now()` }).where(and(eq(n.userId, userId), isNull(n.readAt))).returning({ id: n.id });
  return rows.length;
}
