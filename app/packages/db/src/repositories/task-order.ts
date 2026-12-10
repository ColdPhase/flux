import { sql } from 'drizzle-orm';
import type { DbExecutor } from './push.js';

/**
 * A task's place in the column of its status (C-93, migration 0125). The place is a key (`order_key`) made between two others in SQL, so a drag writes ONE
 * row; the column's order is (key, id). A drag takes the space's order lock first, so two people dragging at once read each other's result and both land;
 * two tasks made at once may share a key, which the id breaks. These rows make no access decisions.
 */
export type TaskPlacement = { edge: 'top' | 'bottom' } | { before: string } | { after: string };
/** A key this long means a gap was halved many times: the column is renumbered evenly (its order kept). */
export const ORDER_KEY_LONG = 24;

interface Neighbours { lo: string | null; hi: string | null }

export function taskOrderRows(db: DbExecutor) {
  const one = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) => (await db.execute<T>(query)).rows[0];
  /** The keys on either side of the gap `placement` names, in the column of `status` and without the task itself. */
  async function gap(projectId: string, status: string, taskId: string, placement: TaskPlacement): Promise<Neighbours | 'missing'> {
    const column = sql`project_id = ${projectId}::uuid AND status = ${status} AND id <> ${taskId}::uuid`;
    if ('edge' in placement) {
      const [edge] = (await db.execute<{ k: string | null }>(placement.edge === 'top'
        ? sql`SELECT min(order_key COLLATE "C") AS k FROM project_work_items WHERE ${column}`
        : sql`SELECT max(order_key COLLATE "C") AS k FROM project_work_items WHERE ${column}`)).rows;
      return placement.edge === 'top' ? { lo: null, hi: edge?.k ?? null } : { lo: edge?.k ?? null, hi: null };
    }
    const targetId = 'before' in placement ? placement.before : placement.after;
    const target = await one<{ k: string }>(sql`SELECT order_key AS k FROM project_work_items WHERE project_id = ${projectId}::uuid AND status = ${status} AND id = ${targetId}::uuid AND id <> ${taskId}::uuid`);
    if (!target) return 'missing';
    const before = 'before' in placement;
    const next = await one<{ k: string }>(before
      ? sql`SELECT order_key AS k FROM project_work_items WHERE ${column} AND (order_key COLLATE "C", id) < (${target.k}::text COLLATE "C", ${targetId}::uuid) ORDER BY order_key COLLATE "C" DESC, id DESC LIMIT 1`
      : sql`SELECT order_key AS k FROM project_work_items WHERE ${column} AND (order_key COLLATE "C", id) > (${target.k}::text COLLATE "C", ${targetId}::uuid) ORDER BY order_key COLLATE "C", id LIMIT 1`);
    return before ? { lo: next?.k ?? null, hi: target.k } : { lo: target.k, hi: next?.k ?? null };
  }
  return {
    /** Serialises the order writes of one space. */
    async lockTaskOrder(projectId: string) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`flux.task-order:${projectId}`}, 0))`);
    },
    /**
     * Puts the task where `placement` says, within the column it is in. Returns false when the place named is not in that column (the card
     * it named was moved to another column meanwhile). The caller holds the order lock and checked access.
     */
    async placeTask(task: { id: string; projectId: string; status: string }, placement: TaskPlacement): Promise<boolean> {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const around = await gap(task.projectId, task.status, task.id, placement);
        if (around === 'missing') return false;
        const crowded = around.lo !== null && around.hi !== null && around.lo >= around.hi;
        const key = crowded ? null : (await one<{ k: string }>(sql`SELECT public.flux_order_key_between(${around.lo}::text, ${around.hi}::text) AS k`))!.k;
        if (key === null || key.length > ORDER_KEY_LONG) {
          await db.execute(sql`SELECT public.flux_compact_order_keys(${task.projectId}::uuid, ${task.status})`);
          if (attempt === 0) continue;
          throw new Error('Task order keys stayed crowded after a compaction');
        }
        await db.execute(sql`UPDATE project_work_items SET order_key = ${key!} WHERE id = ${task.id}::uuid`);
        return true;
      }
      return true;
    },
    /** The ids of a column in its order (a test and the export read it). */
    async columnOrder(projectId: string, status: string): Promise<string[]> {
      return (await db.execute<{ id: string }>(sql`SELECT id FROM project_work_items WHERE project_id = ${projectId}::uuid AND status = ${status} ORDER BY order_key COLLATE "C", id`)).rows.map((row) => row.id);
    },
  };
}
