import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Database } from '../handles.js';
import { apiKeySpendToday } from './api-key-spend.js';
import { FILE_TEXT_CHANNEL, insertFileParts, type FileTextPart } from './file-text.js';

/**
 * Handwriting (C-91, #1580, migration 0123): the company's owner picks one of their own API keys, and a model of that key writes down the text of
 * the pictures that OCR (C-70) read and found nothing in. `company_handwriting` is the one row of the setting; each file's own state is on
 * `project_files` (`handwriting_state`, `handwriting_model`); what each request cost is a row of `handwriting_reads`, counted in the key's daily budget.
 * The API reads and writes the setting; the file reader (apps/worker/src/file-text) takes the pictures, sends them and stores what the model wrote.
 */

type HandwritingProblem = 'key_refused' | 'budget' | 'rate_limited' | 'unavailable' | 'price_unknown' | 'owner_gone';

/** Structurally core's `CompanyHandwritingRecord` (handwriting/service.ts); @flux/db does not import @flux/core. */
interface CompanyHandwritingRecord {
  connection: { id: string; ownerUserId: string } | null;
  ocrOn: boolean;
  aiOn: boolean;
  problem: HandwritingProblem | null;
  waiting: number;
}

/**
 * A file a model has yet to read (C-91 (2)): a picture or a PDF that OCR read and found nothing in, in a plain space whose AI is on, tried fewer than
 * three times, and not waiting for a read of its own. A direct message's file, an agent chat's and a file of an encrypted workspace are never one: no
 * model reads them unless someone asks an agent to look (C-59, C-73), and the encrypted company has no AI at all (F-030). `ocr_languages` is set once OCR's
 * reading with the languages it has is done (C-84), so a file waiting to be read again by OCR is not sent first.
 */
const PENDING = sql`f.ocr_state = 'none' AND f.handwriting_state IS NULL AND f.handwriting_tries < 3 AND f.ocr_languages IS NOT NULL
  AND f.project_id IS NOT NULL AND f.agent_id IS NULL AND f.dm_id IS NULL AND f.published_at IS NOT NULL AND f.poster_of IS NULL
  AND f.state = 'ready' AND f.size IS NOT NULL AND (f.message_id IS NOT NULL OR f.doc_id IS NOT NULL)
  AND (file_ocr_picture(f.name) OR lower(f.name) ~ '[.]pdf$')
  AND NOT workspace_sealed(f.workspace_id)
  AND EXISTS (SELECT 1 FROM project_ai_policies ai WHERE ai.project_id = f.project_id AND ai.state = 'allowed')
  AND NOT EXISTS (SELECT 1 FROM file_text_jobs j WHERE j.file_id = f.id)`;

/** The store behind Settings › Company › Handwriting (core's port). */
export function companyHandwritingStore(db: Database): {
  read(): Promise<CompanyHandwritingRecord>; write(connectionId: string | null, workspaceId: string, by: string): Promise<void>; sealed(workspaceId: string): Promise<boolean>;
} {
  return {
    async read() {
      const row = (await db.execute(sql`SELECT h.ocr_on, h.ai_on, h.problem, c.id AS connection_id, c.owner_user_id,
          (SELECT count(*) FROM project_files f WHERE ${PENDING}) AS waiting
        FROM company_handwriting h LEFT JOIN background_compute_connections c ON c.id = h.connection_id AND c.revoked_at IS NULL AND c.encrypted_key IS NOT NULL`)).rows[0] as
        { ocr_on: boolean; ai_on: boolean; problem: HandwritingProblem | null; connection_id: string | null; owner_user_id: string | null; waiting: string };
      return { connection: row.connection_id && row.owner_user_id ? { id: row.connection_id, ownerUserId: row.owner_user_id } : null,
        ocrOn: row.ocr_on, aiOn: row.ai_on, problem: row.problem, waiting: Number(row.waiting) };
    },
    async sealed(workspaceId) {
      return (await db.execute(sql`SELECT workspace_sealed(${workspaceId}::uuid) AS sealed`)).rows[0]?.sealed === true;
    },
    async write(connectionId, workspaceId, by) {
      await db.execute(sql`UPDATE company_handwriting SET connection_id = ${connectionId}::uuid, workspace_id = ${connectionId ? workspaceId : null}::uuid, changed_by = ${by}, changed_at = now(), problem = NULL`);
      // The pictures that failed for their own sake are tried again when the key is chosen (again), and the file reader is woken to begin.
      if (connectionId) {
        await db.execute(sql`UPDATE project_files SET handwriting_tries = 0, handwriting_tried_at = NULL WHERE handwriting_tries > 0 AND handwriting_state IS NULL`);
        await db.execute(sql`SELECT pg_notify(${FILE_TEXT_CHANNEL}, '')`);
      }
    },
  };
}

/** A picture or a scanned PDF to be read by the key's model. `epoch` is the AI epoch of its space when it was taken (a text is stored only while it is current). */
export interface HandwritingCandidate { fileId: string; name: string; size: number; kind: 'picture' | 'pdf'; epoch: number }

/** Where a text is stored, and what was written (C-91 (4)): the model's name goes with a text, and a file with nothing to keep is marked read. */
export interface HandwritingStored { text: readonly FileTextPart[]; model: string }

/** The worker's side: what the server can do, the key that reads, the next picture, the cost of each request and the text of each. */
export function handwritingRows(db: Database) {
  return {
    /** What this worker is: it reads scans (its FLUX_FILE_OCR) and runs AI on keys, as Settings says them. */
    async setServer(server: { ocrOn: boolean; aiOn: boolean }) {
      await db.execute(sql`UPDATE company_handwriting SET ocr_on = ${server.ocrOn}, ai_on = ${server.aiOn} WHERE ocr_on IS DISTINCT FROM ${server.ocrOn} OR ai_on IS DISTINCT FROM ${server.aiOn}`);
    },

    /**
     * The key the owner chose, when it can still be used: not revoked, with its key, and its owner still an owner of the workspace they chose it in (a person who left
     * or was demoted has no say in what the company sends where). Null: nothing is read.
     */
    async reader(): Promise<{ connectionId: string; ownerUserId: string; chosenAt: string } | { ownerGone: true } | null> {
      const row = (await db.execute(sql`SELECT c.id AS connection_id, c.owner_user_id, h.changed_at::text AS chosen_at,
          EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = h.workspace_id AND m.user_id = c.owner_user_id AND m.role = 'owner') AS owner
        FROM company_handwriting h JOIN background_compute_connections c ON c.id = h.connection_id AND c.revoked_at IS NULL AND c.encrypted_key IS NOT NULL`)).rows[0] as
        { connection_id: string; owner_user_id: string; chosen_at: string; owner: boolean } | undefined;
      if (!row) return null;
      // `chosenAt` moves whenever the owner chooses a key (again): a wait after a failure ends then.
      return row.owner ? { connectionId: row.connection_id, ownerUserId: row.owner_user_id, chosenAt: row.chosen_at } : { ownerGone: true };
    },

    /** Records what stopped the reading (or null once a picture is read), for Settings to say. */
    async setProblem(problem: HandwritingProblem | null) {
      await db.execute(sql`UPDATE company_handwriting SET problem = ${problem} WHERE problem IS DISTINCT FROM ${problem}`);
    },

    /**
     * The next picture to read, newest first, that was not tried within `retryMs`. Taken only while its space has AI on, and said with the epoch of that
     * switch so a text is stored only if AI is still on at that epoch.
     */
    async next(retryMs: number): Promise<HandwritingCandidate | null> {
      const row = (await db.execute(sql`SELECT f.id::text AS file_id, f.name, f.size, (SELECT ai.epoch FROM project_ai_policies ai WHERE ai.project_id = f.project_id) AS epoch
        FROM project_files f WHERE ${PENDING} AND (f.handwriting_tried_at IS NULL OR f.handwriting_tried_at < now() - make_interval(secs => ${retryMs / 1000}))
        ORDER BY f.published_at DESC, f.id LIMIT 1`)).rows[0] as { file_id: string; name: string; size: number; epoch: number } | undefined;
      return row ? { fileId: row.file_id, name: row.name, size: row.size, kind: row.name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'picture', epoch: Number(row.epoch) } : null;
    },

    /** A request for this picture failed for the picture's own sake: one more try, not again for `retryMs`; after `tries` it is left alone. */
    async failed(fileId: string) {
      await db.execute(sql`UPDATE project_files SET handwriting_tries = handwriting_tries + 1, handwriting_tried_at = now() WHERE id = ${fileId}::uuid AND handwriting_tries < 3`);
    },

    /**
     * The model read the picture (or a scan's pages), and this is the end of it: `text` becomes the file's text, as OCR's would (the same search rows,
     * the audience of its space), and a file with nothing to keep is marked as read with none. In one transaction that holds the file's row and its
     * space's AI switch (share): nothing is stored if the file is gone, or its space turned AI off (or off and on again) since the picture was taken.
     * False then: the picture is taken again if its space has AI on.
     */
    async store(candidate: HandwritingCandidate, stored: HandwritingStored | null): Promise<boolean> {
      return db.transaction(async (tx) => {
        const file = (await tx.execute(sql`SELECT f.workspace_id::text AS workspace_id, f.project_id::text AS project_id, f.name, f.published_at::text AS at, f.uploader_id,
              f.uploader_agent_id::text AS agent_id, coalesce(m.conversation_id, f.doc_id)::text AS conversation_id
            FROM project_files f JOIN project_ai_policies ai ON ai.project_id = f.project_id AND ai.state = 'allowed' AND ai.epoch = ${candidate.epoch}
              LEFT JOIN project_messages m ON m.id = f.message_id
            WHERE f.id = ${candidate.fileId}::uuid AND f.state = 'ready' AND f.published_at IS NOT NULL AND f.ocr_state = 'none' AND f.handwriting_state IS NULL
              AND f.project_id IS NOT NULL AND f.agent_id IS NULL AND f.dm_id IS NULL AND (m.id IS NOT NULL OR f.doc_id IS NOT NULL)
              AND NOT workspace_sealed(f.workspace_id) FOR SHARE OF f, ai`)).rows[0] as
          { workspace_id: string; project_id: string; name: string; at: string; uploader_id: string | null; agent_id: string | null; conversation_id: string } | undefined;
        if (!file) return false;
        if (!stored || !stored.text.length) {
          await tx.execute(sql`UPDATE project_files SET handwriting_state = 'none' WHERE id = ${candidate.fileId}::uuid`);
          return true;
        }
        // Its parts come after any part the file has (a scan's pages OCR read, which are none for a file in this state): numbered from 1.
        await insertFileParts(tx, candidate.fileId, file, `project:${file.project_id}`, stored.text, 'transcribed');
        // A scan with text is no longer "no text" (C-69 (3)), as when OCR read it.
        await tx.execute(sql`UPDATE project_files SET handwriting_state = 'text', handwriting_model = ${stored.model}, no_text = false WHERE id = ${candidate.fileId}::uuid`);
        return true;
      });
    },
  };
}

/**
 * The key's daily budget meets one picture (C-91 (5)), under the key's own lock: the request's whole hold is written as a charged row if it fits in what is
 * left of the key's day, and set to what it really cost after the request, as `api_key_checks` is (a lost answer stays charged what it could have cost).
 * Structurally core's `HandwritingMeter`.
 */
export function handwritingMeter(db: Database) {
  return {
    async hold(connection: { id: string; model: string; dailyBudgetCents: number; timeZone: string }, micros: number, budgetMicros: number): Promise<string | null> {
      return db.transaction(async (tx) => {
        const key = await tx.execute(sql`SELECT 1 FROM background_compute_connections WHERE id = ${connection.id}::uuid AND revoked_at IS NULL FOR UPDATE`);
        if (!key.rows.length) return null;
        const spend = await apiKeySpendToday(tx, connection.id, undefined, { dailyBudgetCents: connection.dailyBudgetCents, timeZone: connection.timeZone });
        if (!spend || spend.chargedMicros + spend.reservedMicros + micros > budgetMicros) return null;
        const id = randomUUID();
        await tx.execute(sql`INSERT INTO handwriting_reads (id, connection_id, model, charged_micros) VALUES (${id}::uuid, ${connection.id}::uuid, ${connection.model}, ${micros})`);
        return id;
      });
    },
    async settle(id: string, chargedMicros: number): Promise<void> {
      await db.execute(sql`UPDATE handwriting_reads SET charged_micros = ${chargedMicros} WHERE id = ${id}::uuid`);
    },
  };
}
