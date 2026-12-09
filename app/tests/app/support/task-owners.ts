import { pool } from './db.js';

// A task's owners (#1669, C-76) as rows of `project_work_owners`, for tests that set or read them directly. Setting them writes the task row
// too (its version), as the application does, so a reader that compares versions sees the change.

export type OwnerRef = { kind: 'human' | 'agent'; id: string };

/** The task's owners become exactly these, in this order; `extra` is more of the task row's own SET (`status = 'in_progress'`). */
export async function setOwners(workId: string, owners: readonly OwnerRef[], extra = ''): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const [task] = (await client.query(`UPDATE project_work_items SET version = version + 1${extra ? `, ${extra}` : ''} WHERE id = $1 RETURNING workspace_id, project_id`,
      [workId])).rows as { workspace_id: string; project_id: string }[];
    if (!task) throw new Error(`no task ${workId}`);
    await client.query('DELETE FROM project_work_owners WHERE work_id = $1', [workId]);
    for (const [position, owner] of owners.entries()) {
      await client.query(`INSERT INTO project_work_owners (workspace_id, project_id, work_id, "position", user_id, agent_id) VALUES ($1, $2, $3, $4, $5, $6)`,
        [task.workspace_id, task.project_id, workId, position, owner.kind === 'human' ? owner.id : null, owner.kind === 'agent' ? owner.id : null]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** The task's only owner becomes this agent (it was given to the agent). */
export const giveToAgent = (workId: string, agentId: string, extra = '') => setOwners(workId, [{ kind: 'agent', id: agentId }], extra);

/** The task's owners, in the order they were added. */
export async function ownersOf(workId: string): Promise<OwnerRef[]> {
  const rows = (await pool.query(`SELECT user_id, agent_id FROM project_work_owners WHERE work_id = $1 ORDER BY "position"`, [workId])).rows as
    { user_id: string | null; agent_id: string | null }[];
  return rows.map((row) => row.user_id ? { kind: 'human' as const, id: row.user_id } : { kind: 'agent' as const, id: row.agent_id! });
}

/** The ids of the people and of the agents among the task's owners. */
export async function ownerIds(workId: string): Promise<{ people: string[]; agents: string[] }> {
  const owners = await ownersOf(workId);
  return { people: owners.filter((owner) => owner.kind === 'human').map((owner) => owner.id), agents: owners.filter((owner) => owner.kind === 'agent').map((owner) => owner.id) };
}

export { OWNER_ID_COLUMNS } from './owner-columns.js';
