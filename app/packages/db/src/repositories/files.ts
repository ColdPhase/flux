import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
type ActorRef = { kind: 'human' | 'agent'; id: string };
import type { FileDetail, MessageFile, VideoContainer } from '@flux/contracts';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';
import { openRows, sealFor, sealOf } from '../sealing.js';

const f = schema.projectFiles;
function wire(row: typeof f.$inferSelect) {
  return { ...row, uploader: row.uploaderId !== null ? { kind: 'human' as const, id: row.uploaderId }
    : { kind: 'agent' as const, id: row.uploaderAgentId! } };
}
const uploaderFilter = (actor: ActorRef) => actor.kind === 'human' ? eq(f.uploaderId, actor.id) : eq(f.uploaderAgentId, actor.id);
/**
 * The place a file belongs to is a space, a direct message (migration 0076) or an agent's private chat (0079): their ids are UUIDs of different
 * tables, so one id names exactly one.
 */
const inPlace = (placeId: string) => or(eq(f.projectId, placeId), eq(f.dmId, placeId), eq(f.agentId, placeId))!;
/** The message of a space or of a direct message a file is attached to. */
const messageOf = sql<string>`coalesce(${f.messageId}, ${f.dmMessageId})`;

/** Persistence only. Admission, publication and cleanup use the same caller-owned transaction. */
export function fileRows(db: DbExecutor) {
  // F-030: a sealed workspace's file name and SHA-256 are sealed (a sealed digest); every read opens them.
  const open = <T extends typeof f.$inferSelect>(rows: T[]) => openRows(db, 'project_files', rows);
  const staged = async (projectId: string, uploader: ActorRef, now: Date, kind: SQL) => {
    const [row] = await db.select({ bytes: sql<number>`COALESCE(SUM(CASE WHEN ${f.state} = 'receiving' THEN ${f.reservedBytes} ELSE ${f.size} END), 0)::int` })
      .from(f).where(and(inPlace(projectId), uploaderFilter(uploader), isNull(f.publishedAt), sql`${f.expiresAt} > ${now}`, kind));
    return row?.bytes ?? 0;
  };
  return {
    async lockUploader(projectId: string, uploader: ActorRef) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`files:${projectId.toLowerCase()}:${uploader.kind}:${uploader.kind === 'agent' ? uploader.id.toLowerCase() : uploader.id}`}))`);
    },
    async activeReplay(fileId: string, now: Date) {
      const [row] = await db.select({ id: f.id }).from(f).where(and(eq(f.replayOf, fileId), sql`${f.expiresAt} > ${now}`));
      return !!row;
    },
    async findUpload(projectId: string, uploader: ActorRef, uploadId: string) {
      const [row] = await open(await db.select().from(f).where(and(inPlace(projectId), uploaderFilter(uploader), eq(f.uploadId, uploadId))));
      return row ? wire(row) : null;
    },
    async stagedBytes(projectId: string, uploader: ActorRef, now: Date) {
      return staged(projectId, uploader, now, isNull(f.videoContainer));
    },
    /** C-61: the same for the uploader's videos, which have their own allowance. */
    async stagedVideoBytes(projectId: string, uploader: ActorRef, now: Date) {
      return staged(projectId, uploader, now, isNotNull(f.videoContainer));
    },
    /** F-030: an encrypted workspace's files are sealed and are never played. */
    async encrypted(workspaceId: string) {
      const [row] = await db.select({ encrypted: schema.workspaces.encrypted }).from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId));
      return row?.encrypted === true;
    },
    /** C-61: the posters of a staged video (an earlier one is replaced by a new one). */
    async postersOf(videoId: string) {
      return (await open(await db.select().from(f).where(eq(f.posterOf, videoId)))).map(wire);
    },
    async reserve(input: { id: string; workspaceId: string; projectId?: string; dmId?: string; agentId?: string; docId?: string; uploader: ActorRef; uploadId: string; name: string; reservedBytes: number; expiresAt: Date; replayOf?: string; videoContainer?: VideoContainer; posterOf?: string }) {
      const { uploader, ...fields } = input;
      const seal = await sealOf(db, fields.workspaceId, { write: true });
      const [row] = await open(await db.insert(f).values(await sealFor(db, 'project_files', fields.workspaceId, { ...fields, state: 'receiving' as const,
        uploaderId: uploader.kind === 'human' ? uploader.id : null, uploaderAgentId: uploader.kind === 'agent' ? uploader.id : null,
        keyVersion: seal.sealed ? seal.currentVersion ?? null : null })).returning());
      return wire(row!);
    },
    async findFile(id: string) {
      const [row] = await open(await db.select().from(f).where(eq(f.id, id)));
      return row ? wire(row) : null;
    },
    async findFiles(ids: readonly string[]) {
      if (!ids.length) return [];
      return (await open(await db.select().from(f).where(inArray(f.id, [...ids])))).map(wire);
    },
    /**
     * `publish` (a Wiki page's file, C-85): the file is published the moment it is ready, with no expiry; any other file is staged until
     * `expiresAt`.
     */
    async markReady(id: string, input: { size: number; sha256: string; readyAt: Date; expiresAt: Date; detail?: FileDetail; keyVersion?: number | null; publish?: boolean }): Promise<boolean | 'key_changed'> {
      const { detail, keyVersion, publish, ...given } = input;
      const plain = publish ? { ...given, expiresAt: null, publishedAt: given.readyAt } : given;
      const [located] = await db.select({ workspaceId: f.workspaceId }).from(f).where(eq(f.id, id));
      // Sealing takes the workspace's key share lock (F-030 writer invariant), so a rotation's start and finish are
      // ordered before or after this commit. An object sealed under a version the finish already dropped is refused;
      // one under an older live version is stored with that version, and the rotation's files step re-encrypts it
      // before the finish (which refuses while a ready file is below the current version). S2c review P1-1.
      const fields = located ? await sealFor(db, 'project_files', located.workspaceId, plain, { id }) : plain;
      let stamped: { keyVersion?: number } = {};
      if (located && keyVersion !== null && keyVersion !== undefined) {
        const [keys] = (await db.execute<{ live: number[] }>(sql`SELECT live_versions AS live FROM workspace_keys WHERE workspace_id = ${located.workspaceId}`)).rows;
        if (!keys || !keys.live.includes(keyVersion)) return 'key_changed';
        stamped = { keyVersion };
      }
      const rows = await db.update(f).set({ ...fields, ...stamped, state: 'ready', pageCount: detail?.pages ?? null, rowCount: detail?.rows ?? null, durationMs: detail?.durationMs ?? null, videoContainer: detail?.video ?? null }).where(and(eq(f.id, id), eq(f.state, 'receiving'),
        isNull(f.publishedAt), sql`${f.expiresAt} > ${input.readyAt}`)).returning({ id: f.id });
      return rows.length === 1;
    },
    async removeUnpublished(id: string) {
      const removed = await db.delete(f).where(and(eq(f.id, id), isNull(f.publishedAt))).returning({ id: f.id });
      if (removed.length) await db.insert(schema.fileGarbage).values({ id }).onConflictDoNothing();
      return removed.length === 1;
    },
    async pendingGarbage(limit: number) {
      return (await db.select({ id: schema.fileGarbage.id }).from(schema.fileGarbage)
        .orderBy(asc(schema.fileGarbage.createdAt), asc(schema.fileGarbage.id)).limit(limit)).map((row) => row.id);
    },
    async forgetGarbage(ids: readonly string[]) {
      if (ids.length) await db.delete(schema.fileGarbage).where(inArray(schema.fileGarbage.id, [...ids]));
    },
    async lockFiles(ids: readonly string[]) {
      if (!ids.length) return [];
      return (await open(await db.select().from(f).where(inArray(f.id, [...ids])).orderBy(asc(f.id)).for('update'))).map(wire);
    },
    async expired(now: Date, limit: number) {
      return (await open(await db.select().from(f).where(and(isNull(f.publishedAt), lte(f.expiresAt, now)))
        .orderBy(asc(f.expiresAt), asc(f.id)).limit(limit))).map(wire);
    },
    /** #252: publishes a ready, unpublished file as the image of one map thought; false when it is not both. */
    async publishToThought(id: string, thoughtId: string, publishedAt: Date) {
      const rows = await db.update(f).set({ thoughtId, publishedAt, expiresAt: null })
        .where(and(eq(f.id, id), eq(f.state, 'ready'), isNull(f.publishedAt))).returning({ id: f.id });
      return rows.length === 1;
    },
    /**
     * C-85: a ready, unsent file staged in this page's space becomes the page's (an agent's file for a page, made or approved as its change);
     * false when it is not one. The page is of the file's space, or the foreign key refuses it.
     */
    async publishToPage(id: string, docId: string, publishedAt: Date) {
      const rows = await db.update(f).set({ docId, publishedAt, expiresAt: null })
        .where(and(eq(f.id, id), eq(f.state, 'ready'), isNull(f.publishedAt), isNull(f.messageId), isNull(f.posterOf), isNotNull(f.projectId),
          sql`EXISTS (SELECT 1 FROM project_materials pm WHERE pm.id = ${docId}::uuid AND pm.project_id = ${f.projectId})`)).returning({ id: f.id });
      return rows.length === 1;
    },
    /**
     * C-85: which of these ids are files of this space a page may show now (published and ready, never a video's poster), whatever page or
     * message they belong to; in the order asked, each once.
     */
    async spaceFiles(projectId: string, ids: readonly string[]): Promise<MessageFile[]> {
      if (!ids.length) return [];
      const rows = new Map((await open(await db.select().from(f).where(and(eq(f.projectId, projectId), inArray(f.id, [...ids]), eq(f.state, 'ready'),
        isNotNull(f.publishedAt), isNull(f.posterOf))))).map((row) => [row.id, row]));
      return [...new Set(ids)].flatMap((id) => {
        const row = rows.get(id);
        return row ? [{ id: row.id, name: row.name, size: row.size!, ...fileDetail(row) }] : [];
      });
    },
    /** The images of these thoughts in one project, by thought id. */
    async thoughtFiles(projectId: string, thoughtIds: readonly string[]) {
      const files = new Map<string, MessageFile>();
      for (let start = 0; start < thoughtIds.length; start += MESSAGE_ID_BATCH) {
        for (const row of await openRows(db, 'project_files', await db.select({ id: f.id, workspaceId: f.workspaceId, name: f.name, size: f.size, thoughtId: f.thoughtId }).from(f)
          .where(and(eq(f.projectId, projectId), inArray(f.thoughtId, thoughtIds.slice(start, start + MESSAGE_ID_BATCH))))))
          files.set(row.thoughtId!, { id: row.id, name: row.name, size: row.size! });
      }
      return files;
    },
    async messageFiles(ids: readonly string[]) {
      const grouped = new Map<string, MessageFile[]>();
      // Bounded batches: PostgreSQL accepts at most 65,535 bind parameters in one statement.
      for (let start = 0; start < ids.length; start += MESSAGE_ID_BATCH) {
        const batch = ids.slice(start, start + MESSAGE_ID_BATCH);
        groupMessageFiles(grouped, await open(await db.select().from(f).where(or(inArray(f.messageId, batch), inArray(f.dmMessageId, batch)))
          .orderBy(asc(messageOf), asc(f.position))));
      }
      return grouped;
    },
    /** Every published file of a project's messages, for export: one query whatever the message count. */
    async projectMessageFiles(projectId: string) {
      return groupMessageFiles(new Map(), await open(await db.select().from(f).where(and(eq(f.projectId, projectId), isNotNull(f.messageId)))
        .orderBy(asc(f.messageId), asc(f.position))));
    },
    /**
     * #1438 point 10: attaches the caller's ready, unsent files of this conversation to the message just stored, in order, with their videos'
     * posters. Each must be exactly the locked file (the caller made every check in this transaction); anything else is an invariant failure.
     */
    async publishToDmMessage(dmId: string, messageId: string, files: readonly { id: string; video?: unknown }[], publishedAt: Date): Promise<Map<string, string>> {
      for (const [position, file] of files.entries()) {
        const rows = await db.update(f).set({ dmMessageId: messageId, position, publishedAt, expiresAt: null })
          .where(and(eq(f.id, file.id), eq(f.dmId, dmId), isNull(f.publishedAt))).returning({ id: f.id });
        if (rows.length !== 1) throw new Error('Locked attachment publication invariant failed');
      }
      const videos = files.filter((file) => file.video).map((file) => file.id);
      if (!videos.length) return new Map();
      const rows = await db.update(f).set({ dmMessageId: messageId, position: null, publishedAt, expiresAt: null })
        .where(and(inArray(f.posterOf, videos), eq(f.state, 'ready'), isNull(f.publishedAt))).returning({ id: f.id, posterOf: f.posterOf });
      return new Map(rows.map((row) => [row.posterOf!, row.id]));
    },
    /**
     * #1438 point 10 (C-64): attaches the owner's ready, unsent files of an agent's chat to the request (its run) just stored, in order, with
     * their videos' posters. Each must be exactly the locked file (the caller made every check in this transaction).
     */
    async publishToRun(agentId: string, runId: string, files: readonly { id: string; video?: unknown }[], publishedAt: Date): Promise<Map<string, string>> {
      for (const [position, file] of files.entries()) {
        const rows = await db.update(f).set({ runId, position, publishedAt, expiresAt: null })
          .where(and(eq(f.id, file.id), eq(f.agentId, agentId), isNull(f.publishedAt))).returning({ id: f.id });
        if (rows.length !== 1) throw new Error('Locked attachment publication invariant failed');
      }
      const videos = files.filter((file) => file.video).map((file) => file.id);
      if (!videos.length) return new Map();
      const rows = await db.update(f).set({ runId, position: null, publishedAt, expiresAt: null })
        .where(and(inArray(f.posterOf, videos), eq(f.agentId, agentId), eq(f.state, 'ready'), isNull(f.publishedAt))).returning({ id: f.id, posterOf: f.posterOf });
      return new Map(rows.map((row) => [row.posterOf!, row.id]));
    },
    /** The files the owner sent with these requests in an agent's chat (#1438, C-64), by run, in order. */
    async runFiles(runIds: readonly string[]) {
      if (!runIds.length) return new Map<string, MessageFile[]>();
      return groupMessageFiles(new Map(), await open(await db.select().from(f).where(inArray(f.runId, [...runIds])).orderBy(asc(f.runId), asc(f.position))));
    },
    /**
     * C-61: gives the posters of these just-published videos to the message they went to (a poster is published with its video, at the
     * same time, and is read through the download route under the video's own access).
     */
    async publishPosters(videoIds: readonly string[], messageId: string, publishedAt: Date): Promise<Map<string, string>> {
      if (!videoIds.length) return new Map();
      const rows = await db.update(f).set({ messageId, position: null, publishedAt, expiresAt: null })
        .where(and(inArray(f.posterOf, [...videoIds]), eq(f.state, 'ready'), isNull(f.publishedAt))).returning({ id: f.id, posterOf: f.posterOf });
      return new Map(rows.map((row) => [row.posterOf!, row.id]));
    },
  };
}

const MESSAGE_ID_BATCH = 10_000;

/** What the bytes said at upload (#469, and a video's container, C-61); a key only where there is a value, so every earlier file's JSON is unchanged. */
export function fileDetail(row: Pick<typeof f.$inferSelect, 'pageCount' | 'rowCount' | 'durationMs' | 'videoContainer' | 'noText'>): FileDetail {
  return { ...(row.pageCount !== null ? { pages: row.pageCount } : {}), ...(row.rowCount !== null ? { rows: row.rowCount } : {}),
    ...(row.durationMs !== null ? { durationMs: row.durationMs } : {}), ...(row.videoContainer !== null ? { video: row.videoContainer } : {}),
    ...(row.noText ? { noText: true as const } : {}) };
}

/**
 * The files of messages, each message's in attachment order. A poster (C-61) is not a file of the message: it is the `poster` of the
 * video it belongs to, and a video's poster that was removed leaves the video without one.
 */
function groupMessageFiles(grouped: Map<string, MessageFile[]>, rows: readonly (typeof f.$inferSelect)[]) {
  const posters = new Map(rows.filter((row) => row.posterOf !== null).map((row) => [row.posterOf!, row.id]));
  for (const row of rows) {
    if (row.posterOf !== null) continue;
    const at = row.messageId ?? row.dmMessageId ?? row.runId!;
    const list = grouped.get(at) ?? [];
    const poster = posters.get(row.id);
    list.push({ id: row.id, name: row.name, size: row.size!, ...fileDetail(row), ...(poster ? { poster } : {}) });
    grouped.set(at, list);
  }
  return grouped;
}

const p = schema.personalRunPictures;
/** #1217 (C-59): the pictures of an agent's answer in its private chat, the run's own and its owner's alone. */
export function runPictureRows(db: DbExecutor) {
  return {
    async add(row: { id: string; runId: string; ownerUserId: string; name: string; size: number; sha256: string; position: number }) {
      await db.insert(p).values(row);
    },
    async forRun(runId: string): Promise<MessageFile[]> {
      return (await db.select({ id: p.id, name: p.name, size: p.size }).from(p).where(eq(p.runId, runId)).orderBy(asc(p.position)));
    },
    async find(id: string) {
      const [row] = await db.select().from(p).where(eq(p.id, id));
      return row ?? null;
    },
  };
}

/** Whether an object of the files volume is a chat picture (#1217): account data of its owner, never sealed. */
export async function isRunPictureObject(db: DbExecutor, objectId: string): Promise<boolean> {
  const [row] = await db.select({ id: p.id }).from(p).where(eq(p.id, objectId)).limit(1);
  return !!row;
}
