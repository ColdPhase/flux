import { randomUUID } from 'node:crypto';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import * as schema from '../schema.js';
import { openRows, sealFor } from '../sealing.js';
import type { AgentColour, MessageFile } from '@flux/contracts';
import { taskUseRows, type TaskUseFence } from './task-use.js';
import { artifactUseRows } from './artifact-use.js';
import { fileRows, sentVideo } from './files.js';
import type { DbExecutor } from './push.js';

type ConversationRow = typeof schema.projectConversations.$inferSelect;
type MessageRow = typeof schema.projectMessages.$inferSelect;
type Source = { materialId: string; version: number };
type Actor = { kind: 'human' | 'agent'; id: string };
function actor(human: string | null, agent: string | null): Actor {
  if ((human === null) === (agent === null)) throw new Error('Stored discussion actor invariant failed');
  return human !== null ? { kind: 'human', id: human } : { kind: 'agent', id: agent! };
}
function conversation(row: ConversationRow) { return { ...row, createdBy: actor(row.createdBy, row.createdByAgentId) }; }
function message(row: MessageRow, files: MessageFile[] = []) {
  return { ...row, author: actor(row.authorId, row.authorAgentId), source: row.sourceMaterialId && row.sourceMaterialVersion
    ? { materialId: row.sourceMaterialId, version: row.sourceMaterialVersion } : null,
  kind: row.contributionKind, ...(files.length ? { files } : {}) };
}

/** Canonical conversation rows; policy and command decisions live behind core ports. */
export function taskDiscussionRows(db: DbExecutor) {
  const m = schema.projectMessages;
  const c = schema.projectConversations;
  const b = schema.projectTaskDiscussions;
  const boundTask = async (conversationId: string) => {
    const [row] = await db.select({ workId: b.workId }).from(c)
      .leftJoin(b, eq(b.conversationId, c.id)).where(eq(c.id, conversationId));
    return row?.workId ?? null;
  };
  return {
    /** The task whose discussion this conversation is (its binding), or null for any other conversation of the space. */
    taskOf: boundTask,
    async lockCommand(projectId: string, author: Actor, commandId: string) {
      // Shared namespace with ordinary conversation sends. Collisions merely serialize.
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${projectId.toLowerCase()}:${author.kind}:${author.id}:${commandId.toLowerCase()}`}))`);
    },
    async existingMessage(projectId: string, author: Actor, commandId: string) {
      const [row] = await openRows(db, 'project_messages', await db.select().from(m).where(and(eq(m.projectId, projectId), author.kind === 'human' ? eq(m.authorId, author.id) : eq(m.authorAgentId, author.id), eq(m.clientMessageId, commandId))));
      return row ? message(row, (await fileRows(db).messageFiles([row.id])).get(row.id)) : null;
    },
    /** Whether the message is in the discussion of this task, within this scope. */
    async containsMessage(workId: string, messageId: string, within: { workspaceId: string; projectId: string }) {
      const [row] = await db.select({ id: m.id }).from(m).innerJoin(b, eq(b.conversationId, m.conversationId))
        .where(and(eq(m.id, messageId), eq(m.workspaceId, within.workspaceId), eq(m.projectId, within.projectId),
          eq(b.workId, workId), eq(b.workspaceId, within.workspaceId), eq(b.projectId, within.projectId))).for('share');
      return !!row;
    },
    async findBinding(workId: string) {
      const [row] = await db.select().from(b).where(eq(b.workId, workId));
      return row ?? null;
    },
    async findConversation(conversationId: string) {
      const [row] = await db.select().from(c).where(eq(c.id, conversationId));
      return row ? conversation(row) : null;
    },
    async findMessage(messageId: string) {
      const [row] = await openRows(db, 'project_messages', await db.select().from(m).where(eq(m.id, messageId)));
      return row ? message(row, (await fileRows(db).messageFiles([row.id])).get(row.id)) : null;
    },
    async messages(conversationId: string, window: { limit: number; beforeSequence: number | null }) {
      const rows = await openRows(db, 'project_messages', await db.select().from(m).where(and(eq(m.conversationId, conversationId),
        window.beforeSequence === null ? undefined : lt(m.sequence, window.beforeSequence)))
        .orderBy(desc(m.sequence)).limit(window.limit + 1));
      const files = await fileRows(db).messageFiles(rows.map((row) => row.id));
      return rows.map((row) => message(row, files.get(row.id)));
    },
    /**
     * How many agent messages (at most `limit`) the conversation has had since a person last wrote in it (C-51). A line Flux wrote for an
     * agent (`by_flux`) is skipped: it neither counts nor ends the run. A removed message keeps its author, so deleting gives no turn back.
     */
    async trailingAgentMessages(conversationId: string, limit: number) {
      const result = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM (SELECT 1 FROM project_messages a
        WHERE a.conversation_id = ${conversationId} AND a.author_agent_id IS NOT NULL AND NOT a.by_flux
          AND a.sequence > COALESCE((SELECT max(p.sequence) FROM project_messages p WHERE p.conversation_id = ${conversationId} AND p.author_id IS NOT NULL), 0)
        LIMIT ${limit}) agent_run`);
      return Number(result.rows[0]?.n ?? 0);
    },
    /**
     * Marks this transaction as the owner's Approve of an agent's saved change: the line it writes is accepted whatever the agent's run of
     * messages (C-51), since a person decided it. The mark is local to the transaction, so it can never outlive the Approve.
     */
    async markOwnerApproval() {
      await db.execute(sql`SELECT set_config('flux.owner_approval', 'on', true)`);
    },
    async ownerApproved() {
      const result = await db.execute<{ on: boolean }>(sql`SELECT coalesce(current_setting('flux.owner_approval', true), '') = 'on' AS on`);
      return result.rows[0]?.on === true;
    },
    async sourceExists(projectId: string, source: Source) {
      const v = schema.projectMaterialVersions;
      const [row] = await db.select({ id: v.materialId }).from(v).where(and(eq(v.projectId, projectId),
        eq(v.materialId, source.materialId), eq(v.version, source.version)));
      return !!row;
    },
    async createConversation(input: { id: string; workspaceId: string; projectId: string; createdBy: Actor }) {
      const [row] = await db.insert(c).values({ ...input, createdBy: input.createdBy.kind === 'human' ? input.createdBy.id : null,
        createdByAgentId: input.createdBy.kind === 'agent' ? input.createdBy.id : null }).returning();
      return conversation(row!);
    },
    /** Called in a transaction after current access and the shared command lock. */
    async append(conversation: Pick<ConversationRow, 'id' | 'workspaceId' | 'projectId'>, author: Actor,
      input: { body: string; clientMessageId: string; fingerprint: string; source: Source | null;
        kind?: MessageRow['contributionKind']; files?: MessageFile[]; via?: string | null; viaColour?: AgentColour | null; byFlux?: boolean }, preparedMessageId?: string) {
      const workId = await boundTask(conversation.id);
      const [updated] = await db.update(c).set({ nextSequence: sql`${c.nextSequence} + 1` })
        .where(eq(c.id, conversation.id)).returning({ nextSequence: c.nextSequence });
      if (!updated) throw new Error('Conversation disappeared under contribution lock');
      const [stored] = await db.insert(m).values(await sealFor(db, 'project_messages', conversation.workspaceId, { id: preparedMessageId ?? randomUUID(), workspaceId: conversation.workspaceId,
        projectId: conversation.projectId, conversationId: conversation.id, authorId: author.kind === 'human' ? author.id : null,
        authorAgentId: author.kind === 'agent' ? author.id : null, clientMessageId: input.clientMessageId,
        requestFingerprint: input.fingerprint, sequence: updated.nextSequence - 1, body: input.body,
        sourceMaterialId: input.source?.materialId ?? null, sourceMaterialVersion: input.source?.version ?? null,
        attachmentCount: input.files?.length ?? 0, contributionKind: input.kind ?? 'text', via: input.via ?? null, viaColour: input.via ? input.viaColour ?? null : null,
        byFlux: author.kind === 'agent' && input.byFlux === true })).returning();
      // F-030: the stored row may be sealed; the caller gets what it wrote.
      const row = stored && { ...stored, body: input.body, requestFingerprint: input.fingerprint };
      for (const [position, file] of (input.files ?? []).entries()) {
        const updated = await db.update(schema.projectFiles).set({ messageId: row!.id, position, publishedAt: row!.createdAt, expiresAt: null })
          .where(and(eq(schema.projectFiles.id, file.id), eq(schema.projectFiles.projectId, conversation.projectId), sql`${schema.projectFiles.publishedAt} IS NULL`))
          .returning({ id: schema.projectFiles.id });
        if (updated.length !== 1) throw new Error('Locked attachment publication invariant failed');
      }
      // C-61: a video's poster goes to the message with it, and the message answers with it.
      const posters = await fileRows(db).publishPosters((input.files ?? []).filter((file) => file.video).map((file) => file.id), row!.id, row!.createdAt);
      const files = input.files?.map((file) => sentVideo(posters.has(file.id) ? { ...file, poster: posters.get(file.id)! } : file));
      if (workId) await db.update(schema.projectWorkItems).set({ firstPersistedUseAt: sql`COALESCE(${schema.projectWorkItems.firstPersistedUseAt}, clock_timestamp())` }).where(eq(schema.projectWorkItems.id, workId));
      return message(row!, files);
    },
    /**
     * A generic reply to a task's bound conversation joins the task order: it discovers the binding without
     * locking and takes the task row lock before it touches the conversation sequence, like every contribution.
     */
    async lockBoundTask(conversationId: string) {
      const workId = await boundTask(conversationId);
      if (workId) await taskUseRows(db).prepare([workId]);
      return workId;
    },
    async prepareBoundTask(conversationId: string) {
      const workId=await boundTask(conversationId);
      return taskUseRows(db).prepare(workId?[workId]:[]);
    },
    async publishFiles(scope:{workspaceId:string;projectId:string},messageId:string,retained:Pick<TaskUseFence,'ids'|'mark'>){
      for(const file of (await fileRows(db).messageFiles([messageId])).get(messageId)??[])
        await artifactUseRows(db).publishedFile(scope,file.id,retained);
    },
    async bind(input: { workId: string; workspaceId: string; projectId: string; conversationId: string; rootMessageId: string }) {
      await db.insert(b).values(input);
    },
  };
}
