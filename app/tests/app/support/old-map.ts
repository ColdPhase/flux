import { randomUUID } from 'node:crypto';
import { sealFor } from '@flux/db';
import { db, pool } from './db.js';

/*
 * A map, its thoughts and the messages that cited them, as an install upgraded from v0.2.2 keeps them (C-75, #1688): Flux no longer makes
 * or opens a map and nothing cites one now, but nothing of it is deleted. Tests write the rows directly, as nothing in the application
 * writes them now; in an encrypted workspace the words are sealed as v0.2.2 sealed them.
 */

/** A map of a space (`projectId`), or a person's own map without one. */
export async function oldMap(input: { workspaceId: string; userId: string; title: string; projectId?: string }): Promise<{ id: string }> {
  const id = randomUUID();
  const { title } = await sealFor(db as never, 'sketches', input.workspaceId, { title: input.title }, { id });
  await pool.query(`INSERT INTO sketches (id, workspace_id, scope, project_id, title, created_by_user_id) VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, input.workspaceId, input.projectId ? 'project' : 'private', input.projectId ?? null, title, input.userId]);
  return { id };
}

/** A thought on a map, written by `userId`. */
export async function oldThought(input: { workspaceId: string; sketchId: string; userId: string; text: string; x?: number }): Promise<{ id: string }> {
  const id = randomUUID();
  const { text } = await sealFor(db as never, 'sketch_thoughts', input.workspaceId, { text: input.text }, { id });
  await pool.query(`INSERT INTO sketch_thoughts (id, workspace_id, sketch_id, text, x, y, created_by_user_id) VALUES ($1, $2, $3, $4, $5, 0, $6)`,
    [id, input.workspaceId, input.sketchId, text, input.x ?? 0, input.userId]);
  return { id };
}

/** A message of a space (`projectMessageId`) or a direct message (`dmMessageId`) that cited these thoughts, in this order. */
export async function oldReferences(input: { workspaceId: string; projectMessageId?: string; dmMessageId?: string; thoughtIds: readonly string[] }) {
  for (const [position, thoughtId] of input.thoughtIds.entries()) {
    await pool.query(`INSERT INTO message_references (workspace_id, project_message_id, dm_message_id, position, kind, target_id) VALUES ($1, $2, $3, $4, 'thought', $5)`,
      [input.workspaceId, input.projectMessageId ?? null, input.dmMessageId ?? null, position, thoughtId]);
  }
}
