import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { removedName, type DocCommentAuthor } from '@flux/contracts';
import * as schema from '../schema.js';
import { openRows, sealFor } from '../sealing.js';
import { workRows } from './work.js';
import type { DbExecutor } from './push.js';

/**
 * Comments on a passage of a Wiki page (C-85, #1648, migration 0120): persistence only. The use case decides who reads, writes and resolves
 * a page's threads (`project.read`, `project.write`, the thread's author) and calls these inside its transaction. The quoted words and the
 * messages are sealed in an encrypted space and opened here, as a message's are.
 */

const c = schema.docComments;
const m = schema.docCommentMessages;
const pages = schema.projectMaterials;
const versions = schema.projectMaterialVersions;
const heads = schema.docLiveHeads;
const replicas = schema.docLiveReplicas;
const updates = schema.docLiveUpdates;

/** Where a thread's passage is stored: two relative positions, two offsets into a generation's first text, or nothing (removed). */
export type StoredCommentAnchor =
  | { generation: string; start: string; end: string }
  | { generation: string; from: number; to: number }
  | null;

export interface StoredCommentMessage { id: string; author: DocCommentAuthor; authorId: string | null; body: string; createdAt: Date }
export interface StoredComment {
  id: string; workspaceId: string; projectId: string; docId: string; authorId: string | null; author: DocCommentAuthor; quote: string;
  startedVersion: number; anchor: StoredCommentAnchor; resolvedAt: Date | null; resolvedBy: { id: string; name: string } | null; createdAt: Date;
  messages: StoredCommentMessage[];
}

const anchorOf = (row: { anchorGeneration: string | null; anchorStart: string | null; anchorEnd: string | null; anchorFrom: number | null; anchorTo: number | null }): StoredCommentAnchor =>
  row.anchorGeneration === null ? null
    : row.anchorStart !== null && row.anchorEnd !== null ? { generation: row.anchorGeneration, start: row.anchorStart, end: row.anchorEnd }
      : { generation: row.anchorGeneration, from: row.anchorFrom!, to: row.anchorTo! };

const anchorColumns = (anchor: StoredCommentAnchor) => anchor === null
  ? { anchorGeneration: null, anchorStart: null, anchorEnd: null, anchorFrom: null, anchorTo: null }
  : 'start' in anchor ? { anchorGeneration: anchor.generation, anchorStart: anchor.start, anchorEnd: anchor.end, anchorFrom: null, anchorTo: null }
    : { anchorGeneration: anchor.generation, anchorStart: null, anchorEnd: null, anchorFrom: anchor.from, anchorTo: anchor.to };

/** A thread as a space's export carries it (EXT-2). */
export interface ExportedCommentRow {
  id: string; quote: string; startedVersion: number; removed: boolean; authorId: string | null; createdAt: Date;
  resolved: { by: string | null; at: Date } | null; messages: { id: string; authorId: string | null; via: string | null; body: string; createdAt: Date }[];
}

export function docCommentRows(db: DbExecutor) {
  /** People's names as every view shows them: "Stefan Kowal (removed)", "Former member" once deleted. */
  async function names(workspaceId: string, ids: (string | null)[]) {
    const refs = [...new Set(ids.filter((id): id is string => id !== null))].map((id) => ({ kind: 'human' as const, id }));
    const { names: found, gone } = refs.length ? await workRows(db).namesIn(refs, workspaceId) : { names: new Map<string, string>(), gone: new Set<string>() };
    return (id: string | null) => {
      if (id === null) return 'Former member';
      const name = found.get(`human:${id}`) ?? 'Former member';
      return gone.has(`human:${id}`) ? removedName(name) : name;
    };
  }

  /** The threads of these ids (or of a page), each with its messages in order, opened and named. */
  async function threads(where: ReturnType<typeof eq>, limit?: number): Promise<StoredComment[]> {
    const query = db.select().from(c).where(where).orderBy(desc(c.createdAt), desc(c.id));
    const rows = await openRows(db, 'doc_comments', limit ? await query.limit(limit) : await query);
    if (!rows.length) return [];
    const messages = await openRows(db, 'doc_comment_messages', await db.select().from(m)
      .where(inArray(m.commentId, rows.map((row) => row.id))).orderBy(asc(m.createdAt), asc(m.id)));
    const named = await names(rows[0]!.workspaceId, [...rows.flatMap((row) => [row.authorId, row.resolvedBy]), ...messages.map((row) => row.authorId)]);
    const byThread = new Map<string, StoredCommentMessage[]>();
    for (const message of messages) {
      const list = byThread.get(message.commentId) ?? [];
      list.push({ id: message.id, authorId: message.authorId, author: { id: message.authorId, name: named(message.authorId), ...(message.via ? { via: message.via } : {}) },
        body: message.body, createdAt: message.createdAt });
      byThread.set(message.commentId, list);
    }
    return rows.map((row) => ({ id: row.id, workspaceId: row.workspaceId, projectId: row.projectId, docId: row.docId, authorId: row.authorId,
      author: { id: row.authorId, name: named(row.authorId) }, quote: row.quote, startedVersion: row.startedVersion, anchor: anchorOf(row),
      resolvedAt: row.resolvedAt, resolvedBy: row.resolvedAt && row.resolvedBy ? { id: row.resolvedBy, name: named(row.resolvedBy) } : null,
      createdAt: row.createdAt, messages: byThread.get(row.id) ?? [] }));
  }

  /**
   * The page a thread may be on: its space, current version, title and who made it; null when there is no such page. `lock`: the page's row is
   * held FOR KEY SHARE until the transaction ends, after the space's access rows (the caller has taken them) and before anything of its shared
   * text: a save of the page holds the access rows, then the row FOR UPDATE, then the head, so taking the head first here (FOR SHARE) and the row
   * after (the new thread's foreign key) was a deadlock between the two.
   */
  async function page(docId: string, options: { lock?: boolean } = {}) {
    const query = db.select({ id: pages.id, workspaceId: pages.workspaceId, projectId: pages.projectId, currentVersion: pages.currentVersion,
      createdBy: pages.createdBy }).from(pages).where(eq(pages.id, docId));
    const [row] = options.lock ? await query.for('key share') : await query;
    if (!row) return null;
    const [title] = await openRows(db, 'project_material_versions', await db.select({ materialId: versions.materialId, version: versions.version,
      workspaceId: versions.workspaceId, title: versions.title }).from(versions).where(and(eq(versions.materialId, docId), eq(versions.version, row.currentVersion))));
    return { ...row, title: title?.title ?? '' };
  }

  return {
    page,

    /**
     * The page's shared text now: its generation and whether it has opened (its first text is in the room). `share`: held until the
     * transaction ends, so a native write that starts a new generation waits for it (or this waits for that write).
     */
    async head(docId: string, options: { share?: boolean } = {}) {
      const query = db.select({ generation: heads.generation, initialized: sql<boolean>`${heads.codecState} IS NOT NULL` }).from(heads).where(eq(heads.docId, docId));
      const [row] = options.share ? await query.for('share') : await query;
      return row ? { generation: row.generation, initialized: row.initialized === true } : null;
    },

    /**
     * The page's shared text as its room holds it now, to read where passages are: the head's generation and text, and when it has opened,
     * its stored state (a full Yjs update at the snapshot) with every update logged after it. `lock`: the head is held FOR UPDATE, as a
     * native write that starts a new generation holds it.
     */
    async room(docId: string, options: { lock?: boolean } = {}) {
      const query = db.select({ docId: heads.docId, workspaceId: heads.workspaceId, generation: heads.generation, body: heads.body, sequence: heads.sequence,
        codecState: heads.codecState, snapshotSequence: heads.snapshotSequence }).from(heads).where(eq(heads.docId, docId));
      const [read] = options.lock ? await query.for('update') : await query;
      if (!read) return null;
      const [head] = await openRows(db, 'doc_live_heads', [read]);
      const checkpoint = (head!.codecState as { checkpoint?: unknown } | null)?.checkpoint;
      if (typeof checkpoint !== 'string') return { generation: head!.generation, body: head!.body, state: null };
      const logged = await openRows(db, 'doc_live_updates', await db.select({ docId: updates.docId, generation: updates.generation, workspaceId: heads.workspaceId,
        sequence: updates.sequence, bytes: updates.bytes }).from(updates).innerJoin(heads, eq(heads.docId, updates.docId))
        .where(and(eq(updates.docId, docId), eq(updates.generation, head!.generation), sql`${updates.sequence} > ${head!.snapshotSequence}`,
          sql`${updates.sequence} <= ${head!.sequence}`)).orderBy(asc(updates.sequence)));
      return { generation: head!.generation, body: head!.body, state: { checkpoint, updates: logged.map((row) => row.bytes) } };
    },

    /** The server's replica of a generation: the one that wrote its first text (the saved body, as one insert). */
    async serverReplica(docId: string, generation: string): Promise<number | null> {
      const [row] = await db.select({ id: replicas.replicaId }).from(replicas)
        .where(and(eq(replicas.docId, docId), eq(replicas.generation, generation), eq(replicas.ownerKind, 'server'))).limit(1);
      return row ? Number(row.id) : null;
    },

    list: (docId: string, limit: number) => threads(eq(c.docId, docId), limit),
    async find(commentId: string): Promise<StoredComment | null> { return (await threads(eq(c.id, commentId)))[0] ?? null; },

    async start(input: { id: string; workspaceId: string; projectId: string; docId: string; authorId: string; quote: string; startedVersion: number;
      anchor: Exclude<StoredCommentAnchor, null>; message: { id: string; body: string; via: string | null } }) {
      const scope = { workspaceId: input.workspaceId, projectId: input.projectId, docId: input.docId };
      await db.insert(c).values(await sealFor(db, 'doc_comments', input.workspaceId, { id: input.id, ...scope, authorId: input.authorId, quote: input.quote,
        startedVersion: input.startedVersion, ...anchorColumns(input.anchor) }));
      await db.insert(m).values(await sealFor(db, 'doc_comment_messages', input.workspaceId, { id: input.message.id, ...scope, commentId: input.id,
        authorId: input.authorId, via: input.message.via, body: input.message.body }));
    },

    async reply(thread: { id: string; workspaceId: string; projectId: string; docId: string }, message: { id: string; authorId: string; body: string; via: string | null }) {
      await db.insert(m).values(await sealFor(db, 'doc_comment_messages', thread.workspaceId, { id: message.id, workspaceId: thread.workspaceId,
        projectId: thread.projectId, docId: thread.docId, commentId: thread.id, authorId: message.authorId, via: message.via, body: message.body }));
    },

    /** Resolves (`by` a person) or reopens (null) the thread; true when it changed. */
    async resolve(commentId: string, by: string | null): Promise<boolean> {
      const changed = await db.update(c).set(by === null ? { resolvedAt: null, resolvedBy: null } : { resolvedAt: sql`now()`, resolvedBy: by })
        .where(and(eq(c.id, commentId), by === null ? sql`${c.resolvedAt} IS NOT NULL` : sql`${c.resolvedAt} IS NULL`)).returning({ id: c.id });
      return changed.length > 0;
    },

    /** The page's threads that still have a place, locked, for a native write to carry them into its new generation. */
    async placed(docId: string) {
      const rows = await db.select({ id: c.id, anchorGeneration: c.anchorGeneration, anchorStart: c.anchorStart, anchorEnd: c.anchorEnd,
        anchorFrom: c.anchorFrom, anchorTo: c.anchorTo }).from(c).where(and(eq(c.docId, docId), sql`${c.anchorGeneration} IS NOT NULL`))
        .orderBy(asc(c.id)).for('update');
      return rows.map((row) => ({ id: row.id, anchor: anchorOf(row)! }));
    },

    async place(commentId: string, anchor: StoredCommentAnchor) {
      await db.update(c).set(anchorColumns(anchor)).where(eq(c.id, commentId));
    },

    /** A comment message and its thread, for the notices it makes (C-85 (21)): who wrote earlier in the thread and who made the page. */
    async noticeFacts(messageId: string) {
      const [row] = await db.select({ message: m, thread: c }).from(m).innerJoin(c, eq(c.id, m.commentId)).where(eq(m.id, messageId));
      if (!row) return null;
      const [message] = await openRows(db, 'doc_comment_messages', [row.message]);
      const [thread] = await openRows(db, 'doc_comments', [row.thread]);
      const earlier = await db.selectDistinct({ authorId: m.authorId }).from(m)
        .where(and(eq(m.commentId, row.thread.id), sql`(${m.createdAt}, ${m.id}) < (${row.message.createdAt}, ${row.message.id})`));
      const found = await page(row.thread.docId);
      return { messageId: message!.id, commentId: thread!.id, docId: thread!.docId, projectId: thread!.projectId, workspaceId: thread!.workspaceId,
        authorId: message!.authorId, via: message!.via, body: message!.body, quote: thread!.quote, starterId: thread!.authorId,
        earlierAuthors: earlier.flatMap((item) => (item.authorId ? [item.authorId] : [])), pageTitle: found?.title ?? '', pageAuthorId: found?.createdBy ?? null };
    },

    /** Every thread of a space's pages, for its export (EXT-2): by page, oldest first, the place left out (it means nothing outside the room). */
    async ofProject(projectId: string) {
      const rows = await openRows(db, 'doc_comments', await db.select().from(c).where(eq(c.projectId, projectId)).orderBy(asc(c.createdAt), asc(c.id)));
      const byDoc = new Map<string, ExportedCommentRow[]>();
      if (!rows.length) return byDoc;
      const messages = await openRows(db, 'doc_comment_messages', await db.select().from(m).where(eq(m.projectId, projectId)).orderBy(asc(m.createdAt), asc(m.id)));
      for (const row of rows) {
        const list = byDoc.get(row.docId) ?? [];
        list.push({ id: row.id, quote: row.quote, startedVersion: row.startedVersion, removed: row.anchorGeneration === null, authorId: row.authorId,
          createdAt: row.createdAt, resolved: row.resolvedAt ? { by: row.resolvedBy, at: row.resolvedAt } : null,
          messages: messages.filter((message) => message.commentId === row.id).map((message) => ({ id: message.id, authorId: message.authorId,
            via: message.via, body: message.body, createdAt: message.createdAt })) });
        byDoc.set(row.docId, list);
      }
      return byDoc;
    },
  };
}
