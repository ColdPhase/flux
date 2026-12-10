import { sql } from 'drizzle-orm';
import type { Database } from '../handles.js';

/** The channel the trigger of migration 0127 notifies when a video is sent (C-96, #1761). */
export const VIDEO_CHANNEL = 'flux_video';

export interface VideoJob { fileId: string; size: number; sha256: string; container: 'mp4' | 'webm' | 'mov'; attempts: number }
export interface VideoCopy { id: string; size: number; sha256: string }

/**
 * The videos the worker converts (C-96, #1761, migration 0127). `video_jobs` holds the sent videos of plain places still `preparing`; the worker claims
 * one at a time, the most recently queued first (migration 0127 queued the earlier videos as of their sending, so a video just sent goes before them),
 * with a lease (a worker that dies leaves its job to be claimed again once the lease is over), and finishes it as `ready` (with its copy, or
 * without one when the original already plays everywhere) or `failed`. A job whose file is gone, no longer preparing or in an encrypted space is dropped.
 */
export function videoRows(db: Database) {
  return {
    async claim(leaseMs: number, maxAttempts: number): Promise<VideoJob | null> {
      for (;;) {
        const job = await db.transaction(async (tx) => {
          const claimed = (await tx.execute(sql`WITH next AS (
              SELECT j.file_id FROM video_jobs j WHERE j.claimed_at IS NULL OR j.claimed_at < now() - make_interval(secs => ${leaseMs / 1000})
              ORDER BY j.queued_at DESC, j.file_id DESC LIMIT 1 FOR UPDATE SKIP LOCKED)
            UPDATE video_jobs j SET claimed_at = now(), attempts = j.attempts + 1 FROM next WHERE j.file_id = next.file_id
            RETURNING j.file_id::text AS file_id, j.attempts`)).rows[0] as { file_id: string; attempts: number } | undefined;
          if (!claimed) return 'none' as const;
          const file = (await tx.execute(sql`SELECT f.size, f.sha256, f.video_container FROM project_files f
            WHERE f.id = ${claimed.file_id}::uuid AND f.state = 'ready' AND f.video_state = 'preparing' AND f.video_container IS NOT NULL
              AND f.size IS NOT NULL AND f.sha256 IS NOT NULL AND NOT workspace_sealed(f.workspace_id)`)).rows[0] as
            { size: number; sha256: string; video_container: VideoJob['container'] } | undefined;
          if (!file) {
            await tx.execute(sql`DELETE FROM video_jobs WHERE file_id = ${claimed.file_id}::uuid`);
            return 'gone' as const;
          }
          // A video its worker died on `maxAttempts` times (the lease ran out each time) is not tried again: it plays as it was sent.
          if (claimed.attempts > maxAttempts) {
            await tx.execute(sql`UPDATE project_files SET video_state = 'failed' WHERE id = ${claimed.file_id}::uuid AND video_state = 'preparing'`);
            await tx.execute(sql`DELETE FROM video_jobs WHERE file_id = ${claimed.file_id}::uuid`);
            return 'gone' as const;
          }
          return { fileId: claimed.file_id, size: file.size, sha256: file.sha256, container: file.video_container, attempts: claimed.attempts };
        });
        if (job === 'none') return null;
        if (job !== 'gone') return job;
      }
    },

    /**
     * Finishes a video: its state, and its copy when one was made. A video deleted (or no longer preparing) meanwhile keeps nothing: its copy goes
     * to `file_garbage` in the same transaction, so no object is left that no row names. Returns whether the video took the outcome.
     */
    async finish(fileId: string, state: 'ready' | 'failed', copy: VideoCopy | null): Promise<boolean> {
      return db.transaction(async (tx) => {
        const updated = (await tx.execute(sql`UPDATE project_files SET video_state = ${state}, video_copy = ${copy?.id ?? null}::uuid,
            video_copy_size = ${copy?.size ?? null}::integer, video_copy_sha256 = ${copy?.sha256 ?? null}
          WHERE id = ${fileId}::uuid AND video_state = 'preparing' RETURNING id`)).rows.length > 0;
        await tx.execute(sql`DELETE FROM video_jobs WHERE file_id = ${fileId}::uuid`);
        if (!updated && copy) await tx.execute(sql`INSERT INTO file_garbage (id) VALUES (${copy.id}::uuid) ON CONFLICT DO NOTHING`);
        return updated;
      });
    },

    /** The video's picture as a person sees it, from the probe (migration 0128): set while it is still `preparing`, so its frame has its shape from the start. */
    async measured(fileId: string, width: number, height: number): Promise<void> {
      await db.execute(sql`UPDATE project_files SET video_width = ${width}, video_height = ${height}
        WHERE id = ${fileId}::uuid AND video_state IS NOT NULL AND ${width} BETWEEN 1 AND 65536 AND ${height} BETWEEN 1 AND 65536`);
    },

    /**
     * Where a video of a message sits, as the object of the stream event that says its conversion is done: its space (a space's message, a task's comment,
     * a decision's discussion, a Wiki page's file), its direct message, or the run of its owner's agent chat; null when the event has no place (a file whose
     * chat run is gone). The actor is its uploader.
     */
    async place(fileId: string): Promise<{ workspaceId: string; kind: 'project' | 'dm' | 'assistant_run'; objectId: string; actor: { kind: 'human' | 'agent'; id: string } } | null> {
      const row = (await db.execute(sql`SELECT workspace_id::text AS workspace_id, project_id::text AS project_id, dm_id::text AS dm_id, agent_id::text AS agent_id, run_id::text AS run_id,
          uploader_id, uploader_agent_id::text AS uploader_agent_id FROM project_files WHERE id = ${fileId}::uuid`)).rows[0] as
        { workspace_id: string; project_id: string | null; dm_id: string | null; agent_id: string | null; run_id: string | null; uploader_id: string | null; uploader_agent_id: string | null } | undefined;
      if (!row) return null;
      const actor = row.uploader_agent_id ? { kind: 'agent' as const, id: row.uploader_agent_id } : { kind: 'human' as const, id: row.uploader_id ?? row.workspace_id };
      if (row.dm_id) return { workspaceId: row.workspace_id, kind: 'dm', objectId: row.dm_id, actor };
      if (row.agent_id) return row.run_id ? { workspaceId: row.workspace_id, kind: 'assistant_run', objectId: row.run_id, actor } : null;
      return row.project_id ? { workspaceId: row.workspace_id, kind: 'project', objectId: row.project_id, actor } : null;
    },

    /** When the next leased job's lease is over (the worker wakes then), or null when no job is leased. */
    async nextLeaseEnd(leaseMs: number): Promise<Date | null> {
      const row = (await db.execute(sql`SELECT min(claimed_at) + make_interval(secs => ${leaseMs / 1000}) AS at FROM video_jobs WHERE claimed_at IS NOT NULL`))
        .rows[0] as { at: Date | string | null } | undefined;
      return row?.at ? new Date(row.at) : null;
    },
  };
}
