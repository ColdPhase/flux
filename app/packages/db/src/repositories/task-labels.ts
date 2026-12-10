import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { LabelColour } from '@flux/contracts';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';
import { openRow, openRows, sealFor, sealOf } from '../sealing.js';

/**
 * A space's labels and the labels of its tasks (#1694, C-89, migration 0122). A label's name is content: sealed in an encrypted space, where the
 * database cannot compare names, so the use cases check uniqueness under {@link lockLabels}. These rows make no access decisions.
 */
type Actor = { kind: 'human' | 'agent'; id: string };
export interface LabelRow { id: string; workspaceId: string; projectId: string; name: string; colour: LabelColour; createdBy: Actor; createdAt: Date }
export interface TaskLabelRow { id: string; name: string; colour: LabelColour }

const a = schema.projectLabels;
const t = schema.projectWorkLabels;
const w = schema.projectWorkItems;

const toLabel = (row: typeof a.$inferSelect): LabelRow => ({ id: row.id, workspaceId: row.workspaceId, projectId: row.projectId, name: row.name, colour: row.colour,
  createdBy: { kind: row.createdByKind, id: row.createdById }, createdAt: row.createdAt });

/** What the history says of a label when one change adds or takes off labels: how it was named then. */
export interface LabelsChange { added: TaskLabelRow[]; removed: TaskLabelRow[] }

export function taskLabelRows(db: DbExecutor) {
  /** The labels of the space, in the order they were made, opened. */
  async function labelsOfProject(projectId: string): Promise<LabelRow[]> {
    return (await openRows(db, 'project_labels', await db.select().from(a).where(eq(a.projectId, projectId)).orderBy(asc(a.createdAt), asc(a.id)))).map(toLabel);
  }
  return {
    /** The one lock of a space's label names (a label made, renamed): ciphertext cannot be compared in SQL, so the use case compares under it. */
    async lockLabels(projectId: string) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`flux.project-labels:${projectId}`}, 0))`);
    },
    listLabels: labelsOfProject,
    /** How many tasks (whose creation was not undone) carry each label of the space, by label id. */
    async labelCounts(projectId: string): Promise<Map<string, number>> {
      const rows = await db.select({ id: t.labelId, tasks: sql<number>`count(*)::int` }).from(t).innerJoin(w, eq(w.id, t.workId))
        .where(and(eq(t.projectId, projectId), isNull(w.creationRevertedAt))).groupBy(t.labelId);
      return new Map(rows.map((row) => [row.id, row.tasks]));
    },
    async findLabel(id: string, options: { lock?: boolean } = {}): Promise<LabelRow | null> {
      const query = db.select().from(a).where(eq(a.id, id));
      const [row] = options.lock ? await query.for('update') : await query;
      if (!row) return null;
      return toLabel(openRow('project_labels', row, await sealOf(db, row.workspaceId, { write: false })));
    },
    async insertLabel(label: { id: string; workspaceId: string; projectId: string; name: string; colour: LabelColour; createdBy: Actor }): Promise<LabelRow> {
      const values = await sealFor(db, 'project_labels', label.workspaceId, { id: label.id, workspaceId: label.workspaceId, projectId: label.projectId, name: label.name,
        colour: label.colour, createdByKind: label.createdBy.kind, createdById: label.createdBy.id });
      const [row] = await db.insert(a).values(values).returning();
      return toLabel({ ...row!, name: label.name });
    },
    async updateLabel(id: string, changes: { name?: string; colour?: LabelColour }): Promise<LabelRow> {
      const [stored] = await db.select({ workspaceId: a.workspaceId }).from(a).where(eq(a.id, id));
      const values = await sealFor(db, 'project_labels', stored!.workspaceId, { ...(changes.name !== undefined ? { name: changes.name } : {}) }, { id });
      const [row] = await db.update(a).set({ ...values, ...(changes.colour !== undefined ? { colour: changes.colour } : {}) }).where(eq(a.id, id)).returning();
      return toLabel(openRow('project_labels', row!, await sealOf(db, row!.workspaceId, { write: false })));
    },
    /** Takes the label off every task and removes it (the foreign key cascades); the tasks' versions do not move. */
    async deleteLabel(id: string): Promise<void> {
      await db.delete(a).where(eq(a.id, id));
    },
    /** The labels of these tasks in the order they were added, opened; a task with none is absent. */
    async labelsOf(workIds: readonly string[]): Promise<Map<string, TaskLabelRow[]>> {
      const out = new Map<string, TaskLabelRow[]>();
      const ids = [...new Set(workIds)];
      if (!ids.length) return out;
      const rows = await db.select({ workId: t.workId, position: t.position, label: a }).from(t).innerJoin(a, eq(a.id, t.labelId))
        .where(inArray(t.workId, ids)).orderBy(asc(t.workId), asc(t.position));
      const opened = await openRows(db, 'project_labels', rows.map((row) => row.label));
      rows.forEach((row, index) => {
        const list = out.get(row.workId) ?? [];
        list.push({ id: row.label.id, name: opened[index]!.name, colour: row.label.colour });
        out.set(row.workId, list);
      });
      return out;
    },
    /**
     * Those of `ids` that are labels of the project, in the order of `ids`, opened (a label of another space is not one). The caller compares
     * lengths to refuse a missing label.
     */
    async labelsIn(projectId: string, ids: readonly string[], options: { lock?: boolean } = {}): Promise<TaskLabelRow[]> {
      if (!ids.length) return [];
      const query = db.select().from(a).where(and(eq(a.projectId, projectId), inArray(a.id, [...ids]))).orderBy(asc(a.id));
      const found = await openRows(db, 'project_labels', options.lock ? await query.for('share') : await query);
      return ids.flatMap((id) => { const row = found.find((one) => one.id === id); return row ? [{ id: row.id, name: row.name, colour: row.colour }] : []; });
    },
    /**
     * Gives the task exactly these labels: the ones it no longer has go, the new ones follow the rest in the order given, and the ones it keeps
     * keep their place. The caller holds the task row. Returns who was added and removed (as named now), so a history line can say it.
     */
    async replaceTaskLabels(scope: { workspaceId: string; projectId: string }, workId: string, labelIds: readonly string[]): Promise<LabelsChange> {
      const current = await db.select({ labelId: t.labelId, position: t.position }).from(t).where(eq(t.workId, workId)).orderBy(asc(t.position));
      const keep = new Set(labelIds);
      const had = new Set(current.map((row) => row.labelId));
      const removedIds = current.filter((row) => !keep.has(row.labelId)).map((row) => row.labelId);
      const addedIds = labelIds.filter((id) => !had.has(id));
      if (!removedIds.length && !addedIds.length) return { added: [], removed: [] };
      const named = new Map((await taskLabelRows(db).labelsIn(scope.projectId, [...removedIds, ...addedIds])).map((label) => [label.id, label]));
      if (removedIds.length) await db.delete(t).where(and(eq(t.workId, workId), inArray(t.labelId, removedIds)));
      const start = current.reduce((most, row) => Math.max(most, row.position), -1) + 1;
      if (addedIds.length) await db.insert(t).values(addedIds.map((labelId, index) => ({ workspaceId: scope.workspaceId, projectId: scope.projectId, workId, labelId, position: start + index })));
      return { added: addedIds.flatMap((id) => named.get(id) ?? []), removed: removedIds.flatMap((id) => named.get(id) ?? []) };
    },
  };
}
