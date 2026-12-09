import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import * as schema from '../schema.js';
import { TaskUseRefusal, type TaskUseFence } from './task-use.js';
import { prepareReferencedTaskUse, referencedTaskIds } from './task-targets.js';
import { prepareCanonicalArtifactTaskUse } from './artifact-task-associations.js';
import { artifactUseRows } from './artifact-use.js';
import { EDITING_CHANNEL } from './editing-channel.js';
import type { DbExecutor } from './push.js';
import { openAliased, openRows, sealOf, sealRow } from '../sealing.js';

/**
 * Drizzle rows for project docs (issue #112): the rows of `project_materials` (every one a page since #1508) and their immutable
 * versions. They satisfy the `DocRepository` port of `packages/core/src/docs/ports.ts`
 * structurally and make no access decisions; list filters come from the policy's
 * `visibleFilter`. Versions are only inserted; the database also rejects updates to them.
 */

type Actor = { kind: 'human' | 'agent'; id: string };
type Ref = { type: 'message' | 'thought' | 'work' | 'decision' | 'doc' | 'sketch'; id: string } | { type: 'material'; id: string; version: number };
type Window = { limit: number; offset: number };
type MaterialRow = typeof schema.projectMaterials.$inferSelect;
type VersionRow = typeof schema.projectMaterialVersions.$inferSelect;
type SnapshotRow = typeof schema.docLiveSnapshots.$inferSelect;
type NewVersion = { title: string; body: string; reason: string; author: Actor };

const m = schema.projectMaterials;
const v = schema.projectMaterialVersions;
const p = schema.projects;
const l = schema.projectObjectLinks;
const s = schema.docLiveSnapshots;

/** Exactly one stored actor (migration 0043): a person, or the agent that wrote under a standing grant (#152). */
function actor(human: string | null, agent: string | null): Actor {
  if ((human === null) === (agent === null)) throw new Error('Stored doc actor invariant failed');
  return human !== null ? { kind: 'human', id: human } : { kind: 'agent', id: agent! };
}
const columns = (by: Actor) => ({ human: by.kind === 'human' ? by.id : null, agent: by.kind === 'agent' ? by.id : null });

function toDoc(row: MaterialRow) {
  return { id: row.id, workspaceId: row.workspaceId, projectId: row.projectId, createdBy: actor(row.createdBy, row.createdByAgentId),
    currentVersion: row.currentVersion, createdAt: row.createdAt, updatedAt: row.updatedAt, parentId: row.parentId, position: row.position };
}

function toVersion(row: VersionRow, snapshot: SnapshotRow | null = null) {
  return {
    docId: row.materialId, projectId: row.projectId, version: row.version, title: row.title, body: row.body, url: row.url,
    reason: row.reason, author: actor(row.authorId, row.authorAgentId), createdAt: row.createdAt,
    ...(snapshot ? { contributors: snapshot.contributors, liveSnapshot: { generation: snapshot.generation,
      fromSequence: snapshot.fromSequence, toSequence: snapshot.toSequence } } : {}),
  };
}

function versionValues({ author, ...version }: NewVersion) {
  const by = columns(author);
  return { ...version, authorId: by.human, authorAgentId: by.agent };
}

export function docRows(db: DbExecutor) {
  const current = and(eq(v.materialId, m.id), eq(v.version, m.currentVersion));
  const savedSnapshot = and(eq(s.docId, v.materialId), eq(s.version, v.version));
  const joined = () => db.select({ doc: m, current: v, snapshot: s, projectName: p.name }).from(m).innerJoin(v, current)
    .innerJoin(p, eq(p.id, m.projectId)).leftJoin(s, savedSnapshot);
  // F-030: a sealed workspace's version text and project name are opened here, one seal per workspace.
  async function map(read: { doc: MaterialRow; current: VersionRow; snapshot: SnapshotRow | null; projectName: string }[]) {
    const versions = await openRows(db, 'project_material_versions', read.map((row) => row.current));
    const rows = await openAliased(db, read.map((row, index) => ({ ...row, current: versions[index]! })), { table: 'projects', column: 'name', key: 'projectName',
      workspace: (row) => row.doc.workspaceId, identity: (row) => [row.doc.projectId] });
    return rows.map((row) => ({ doc: toDoc(row.doc), current: toVersion(row.current, row.snapshot), projectName: row.projectName }));
  }
  /** A new version's values, sealed with the version row's identity `[material id, version]` in a sealed workspace. */
  async function versionRow(workspaceId: string, values: Record<string, unknown> & { materialId: string; version: number }) {
    return sealRow('project_material_versions', values, await sealOf(db, workspaceId, { write: true }));
  }

  async function paged(where: SQL, window: Window) {
    const [counted] = await db.select({ total: sql<number>`count(*)::int` }).from(m).where(where);
    const rows = await joined().where(where).orderBy(desc(m.updatedAt), desc(m.id)).limit(window.limit).offset(window.offset);
    return { items: await map(rows), total: counted?.total ?? 0 };
  }

  async function find(id: string, options: { lock?: boolean } = {}) {
    if (options.lock) await db.select({ id: m.id }).from(m).where(eq(m.id, id)).for('update');
    const [row] = await joined().where(eq(m.id, id));
    return row ? (await map([row]))[0]! : null;
  }


  const previousMentions = (docId: string) => db.select({ type: l.toType, id: l.toId }).from(l)
    .where(and(eq(l.fromId, docId), eq(l.fromType, 'doc'), eq(l.role, 'mentions')));

  /** #238: the previous and the new mention targets must already be inside the retained task fence. */
  async function assertTaskUse(docId: string, refs: readonly Ref[], retained: Pick<TaskUseFence, 'ids'>) {
    const actual = await referencedTaskIds(db, [...await previousMentions(docId), ...refs]);
    const held = new Set(retained.ids);
    if (actual.some((id) => !held.has(id))) throw new TaskUseRefusal('TASK_TARGET_SET_CHANGED');
  }
  return {
    async locate(id: string) {
      const [row] = await db.select({ projectId: m.projectId }).from(m).where(eq(m.id, id));
      return row ?? null;
    },

    list: (projectId: string, window: Window) => paged(eq(m.projectId, projectId), window),

    find,

    async version(id: string, version: number) {
      const [row] = await db.select({ version: v, snapshot: s }).from(v).leftJoin(s, savedSnapshot)
        .where(and(eq(v.materialId, id), eq(v.version, version)));
      if (!row) return null;
      const [opened] = await openRows(db, 'project_material_versions', [row.version]);
      return toVersion(opened!, row.snapshot);
    },

    async versions(id: string, window: Window) {
      const [counted] = await db.select({ total: sql<number>`count(*)::int` }).from(v).where(eq(v.materialId, id));
      const rows = await db.select({ version: v, snapshot: s }).from(v).leftJoin(s, savedSnapshot)
        .where(eq(v.materialId, id)).orderBy(desc(v.version)).limit(window.limit).offset(window.offset);
      const opened = await openRows(db, 'project_material_versions', rows.map((row) => row.version));
      return { items: rows.map((row, index) => toVersion(opened[index]!, row.snapshot)), total: counted?.total ?? 0 };
    },

    /**
     * A new page, after the last page of its parent (C-83): `parentId` null is the top level. The caller holds the space's tree lock and has
     * checked that the parent is a page of the space.
     */
    async insert(doc: { id: string; workspaceId: string; projectId: string; createdBy: Actor; parentId?: string | null }, first: NewVersion) {
      const by = columns(doc.createdBy);
      const parentId = doc.parentId ?? null;
      const [last] = await db.select({ next: sql<number>`coalesce(max(${m.position}) + 1, 0)::int` }).from(m)
        .where(and(eq(m.projectId, doc.projectId), parentId === null ? isNull(m.parentId) : eq(m.parentId, parentId)));
      await db.insert(m).values({ id: doc.id, workspaceId: doc.workspaceId, projectId: doc.projectId, createdBy: by.human, createdByAgentId: by.agent,
        parentId, position: last?.next ?? 0 });
      await db.insert(v).values(await versionRow(doc.workspaceId, { workspaceId: doc.workspaceId, projectId: doc.projectId, materialId: doc.id, version: 1, ...versionValues(first) }) as typeof v.$inferInsert);
      return (await find(doc.id))!;
    },

    async append(id: string, next: NewVersion) {
      const [updated] = await db.update(m).set({ currentVersion: sql`${m.currentVersion} + 1`, updatedAt: new Date() }).where(eq(m.id, id)).returning();
      // A page that was a saved source keeps its link on every version (#1508): nobody edits it, so the next version carries it.
      const [previous] = await openRows(db, 'project_material_versions', await db.select().from(v)
        .where(and(eq(v.materialId, id), eq(v.version, updated!.currentVersion - 1))));
      await db.insert(v).values(await versionRow(updated!.workspaceId, { workspaceId: updated!.workspaceId, projectId: updated!.projectId, materialId: id,
        version: updated!.currentVersion, ...versionValues(next), url: previous?.url ?? null }) as typeof v.$inferInsert);
      return (await find(id))!;
    },

    /** Graph locks, then one sorted task pass over the previous mentions and these references; no link changes yet. */
    async prepareTaskUse(scope: { workspaceId: string; projectId: string }, docId: string, refs: readonly Ref[], artifactVersion?: number) {
      return prepareCanonicalArtifactTaskUse(db, scope, artifactVersion===undefined?null:{kind:'doc',id:docId,version:artifactVersion},
        [...await previousMentions(docId), ...refs]);
    },

    assertTaskUse,

    /**
     * Every change to a space's page tree holds this lock to its transaction's end (C-83): a create, a move and a delete, each before it locks
     * a page row, so two moves never make a loop and a page is never put under one being deleted.
     */
    async lockTree(projectId: string): Promise<void> {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`flux.wiki-tree:${projectId}`}, 0))`);
    },

    /** The space's pages as the tree needs them (C-83): id, current title (opened in a sealed workspace), parent and place. */
    async tree(projectId: string): Promise<{ id: string; title: string; parentId: string | null; position: number }[]> {
      const rows = await db.select({ id: m.id, parentId: m.parentId, position: m.position, workspaceId: v.workspaceId, materialId: v.materialId, version: v.version, title: v.title })
        .from(m).innerJoin(v, current).where(eq(m.projectId, projectId));
      return (await openRows(db, 'project_material_versions', rows)).map((row) => ({ id: row.id, title: row.title, parentId: row.parentId, position: row.position }));
    },

    /**
     * Puts `ordered` (pages of the space) under `parentId`, in that order, numbered from 0 (C-83). Only the place changes: no version, no
     * text, and the page's last change stays when it was. The caller holds the space's tree lock and has refused a loop.
     */
    async arrange(projectId: string, parentId: string | null, ordered: readonly string[]): Promise<void> {
      if (!ordered.length) return;
      await db.execute(sql`UPDATE project_materials SET parent_id = ${parentId}::uuid, position = (t.ord - 1)::int
        FROM unnest(${sql.param([...ordered])}::uuid[]) WITH ORDINALITY AS t(id, ord)
        WHERE project_materials.id = t.id AND project_materials.project_id = ${projectId}
          AND (project_materials.parent_id IS DISTINCT FROM ${parentId}::uuid OR project_materials.position <> t.ord - 1)`);
    },

    /**
     * Takes a page away for everyone (#941), in the caller's transaction with the doc row locked. What named the page goes first,
     * each by its own rule: an agent's suggestion about it and the task plan items made from it are cleared (the tasks stay);
     * a message that cited a version keeps its text and says the page is deleted; a live room on it ends, which the live
     * lifecycle finishes at the media server; every link from and to it goes, including a task's source that named one of its versions (the creation notice drops that entry). The page's versions, its shared text and their
     * search rows go with the row. The tasks the page mentioned keep their evidence of use, as when a save drops a mention.
     */
    async remove(scope: { workspaceId: string; projectId: string }, docId: string): Promise<void> {
      const fence = await prepareReferencedTaskUse(db, scope.projectId, await previousMentions(docId));
      await db.execute(sql`DELETE FROM agent_proposals WHERE project_id = ${scope.projectId} AND source_material_id = ${docId}`);
      await db.execute(sql`DELETE FROM project_task_plan_intents WHERE project_id = ${scope.projectId} AND material_id = ${docId}`);
      await db.execute(sql`UPDATE project_messages SET source_material_id = NULL, source_material_version = NULL, source_deleted = true
        WHERE project_id = ${scope.projectId} AND source_material_id = ${docId}`);
      await db.execute(sql`UPDATE live_sessions SET state = 'ending', updated_at = now() WHERE doc_id = ${docId} AND state IN ('available', 'rotating')`);
      // A task or decision that took a version of the page as a source names it as a 'material' (a doc is both); those links go too.
      await db.execute(sql`DELETE FROM project_object_links WHERE (from_type IN ('doc', 'material') AND from_id = ${docId}) OR (to_type IN ('doc', 'material') AND to_id = ${docId})`);
      // The creation notice of a task made from a version of the page lists it among its sources: that entry goes with the page.
      await db.execute(sql`UPDATE project_task_notices SET sources = COALESCE((SELECT jsonb_agg(item) FROM jsonb_array_elements(sources) AS item
          WHERE NOT (item->>'id' = ${docId} AND item->>'type' IN ('doc', 'material'))), '[]'::jsonb)
        WHERE project_id = ${scope.projectId} AND EXISTS (SELECT 1 FROM jsonb_array_elements(sources) AS item WHERE item->>'id' = ${docId} AND item->>'type' IN ('doc', 'material'))`);
      await db.delete(m).where(eq(m.id, docId));
      // The shared text's connections hear of it on commit and find the page gone (their access ends: "revoked").
      await db.execute(sql`SELECT pg_notify(${EDITING_CHANNEL}, ${docId})`);
      await fence.mark();
    },

    async replaceMentions(scope: { workspaceId: string; projectId: string }, docId: string, targets: Ref[], by: Actor, retained?: Pick<TaskUseFence, 'ids' | 'mark'>) {
      // The doc row is already retained by the caller. Removed targets are part of the fence, so a later removal
      // cannot erase the evidence of use; the final saved targets are checked against it without a late lock.
      const fence = retained ?? await prepareReferencedTaskUse(db, scope.projectId, [...await previousMentions(docId), ...targets]);
      await assertTaskUse(docId, targets, fence);
      await db.delete(l).where(and(eq(l.fromId, docId), eq(l.fromType, 'doc'), eq(l.role, 'mentions')));
      if (targets.length) await db.insert(l).values(targets.map((to) => ({
        id: randomUUID(), workspaceId: scope.workspaceId, projectId: scope.projectId, role: 'mentions' as const, fromType: 'doc' as const, fromId: docId,
        toType: to.type, toId: to.id, toVersion: to.type === 'material' ? to.version : null, createdByKind: by.kind, createdById: by.id,
      }))).onConflictDoNothing();
      await fence.mark();
      const [current]=await db.select({version:v}).from(v).innerJoin(m,eq(m.id,v.materialId))
        .where(and(eq(v.materialId,docId),eq(v.version,m.currentVersion)));
      if(current){const version=(await openRows(db,'project_material_versions',[current.version]))[0]!;
        const [previous]=await openRows(db,'project_material_versions',await db.select().from(v).where(and(eq(v.materialId,docId),eq(v.version,version.version-1))));
        if(!previous||previous.body!==version.body)
          await artifactUseRows(db).canonical(scope,{kind:'doc',id:docId,version:version.version},
            {kind:'doc',id:docId,revision:String(version.version)},fence);
      }
    },
  };
}
