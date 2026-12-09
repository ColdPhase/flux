import { sql } from 'drizzle-orm';
import type { Database } from '../handles.js';
import { FILE_TEXT_CHANNEL } from './file-text.js';

/** Structurally core's `OcrPackRecord` and `CompanyLanguagesRecord` (languages/service.ts); @flux/db does not import @flux/core. */
interface OcrPackRecord { state: 'downloading' | 'ready' | 'failed'; done: number; error: string | null }
interface CompanyLanguagesRecord {
  languages: string[];
  ocrOn: boolean;
  packs: ReadonlyMap<string, OcrPackRecord>;
  search: { rebuilding: boolean; done: number | null; total: number | null; failed: string | null };
  rereading: number;
}

/**
 * The company's languages (C-84, #1586, migration 0119): one row of `company_languages` and the downloaded OCR packs. The API reads and writes the
 * list; the worker rebuilds the search index for it (search-index.ts), downloads the packs and queues earlier pictures for OCR again.
 */
export const COMPANY_LANGUAGES_CHANNEL = 'flux_company_languages';

/** What OCR has yet to read (C-70 (7), C-84): the predicate of `queueOcr` and of the pending index of 0119. */
const OCR_PENDING = sql`f.ocr_languages IS NULL AND f.published_at IS NOT NULL AND f.poster_of IS NULL
  AND (file_ocr_picture(f.name) OR (f.no_text AND lower(f.name) ~ '[.]pdf$'))
  AND f.state = 'ready' AND f.size IS NOT NULL AND (f.message_id IS NOT NULL OR f.dm_message_id IS NOT NULL OR (f.agent_id IS NOT NULL AND f.run_id IS NOT NULL))
  AND NOT workspace_sealed(f.workspace_id)`;

interface Row {
  languages: string[]; ocr_on: boolean; search_languages: string[]; search_next: string[] | null; search_definition: number; search_failed: string | null;
  ocr_languages: string[];
}

const readRow = async (db: Pick<Database, 'execute'>, lock = false) => (await db.execute(sql`SELECT languages, ocr_on, search_languages, search_next, search_definition,
    search_failed, ocr_languages FROM company_languages ${lock ? sql`FOR UPDATE` : sql``}`)).rows[0] as unknown as Row;

/** The store behind Settings › Company › Languages (core's port). */
export function companyLanguagesStore(db: Database): { read(): Promise<CompanyLanguagesRecord>; write(languages: readonly string[], by: string): Promise<void> } {
  return {
    async read(): Promise<CompanyLanguagesRecord> {
      const row = await readRow(db);
      const packs = (await db.execute(sql`SELECT pack, state, done, error FROM ocr_language_packs`)).rows as { pack: string; state: OcrPackRecord['state']; done: string; error: string | null }[];
      // The rebuild's own progress, as PostgreSQL reports it for a concurrent index build on search_documents (pg_stat_progress_create_index).
      const progress = row.search_next ? (await db.execute(sql`SELECT p.tuples_done::bigint AS done, p.tuples_total::bigint AS total FROM pg_stat_progress_create_index p
          WHERE p.relid = 'public.search_documents'::regclass LIMIT 1`)).rows[0] as { done: string | null; total: string | null } | undefined : undefined;
      const rereading = row.ocr_on ? Number((await db.execute(sql`SELECT count(*) AS n FROM project_files f WHERE ${OCR_PENDING}`)).rows[0]!.n) : 0;
      return {
        languages: row.languages, ocrOn: row.ocr_on,
        packs: new Map(packs.map((pack) => [pack.pack, { state: pack.state, done: Number(pack.done), error: pack.error }])),
        search: {
          rebuilding: row.search_next !== null,
          done: progress?.done != null && Number(progress.total) > 0 ? Number(progress.done) : null,
          total: progress?.total != null && Number(progress.total) > 0 ? Number(progress.total) : null,
          failed: row.search_next === null ? row.search_failed : null,
        },
        rereading,
      };
    },
    async write(languages, by) {
      await db.execute(sql`UPDATE company_languages SET languages = ${sql.param([...languages])}::text[], changed_by = ${by}, changed_at = now(), search_failed = NULL`);
      await db.execute(sql`SELECT pg_notify(${COMPANY_LANGUAGES_CHANNEL}, '')`);
    },
  };
}

/** The worker's side: what it says about OCR and its packs, and queuing earlier pictures to be read again. */
export function companyLanguageRows(db: Database) {
  return {
    async state() {
      const row = await readRow(db);
      return { languages: row.languages, ocrOn: row.ocr_on, searchLanguages: row.search_languages, searchNext: row.search_next,
        searchDefinition: row.search_definition, searchFailed: row.search_failed, ocrLanguages: row.ocr_languages };
    },
    /** Whether this worker reads scans and photos (its FLUX_FILE_OCR), for Settings to say. */
    async setOcrOn(on: boolean) {
      await db.execute(sql`UPDATE company_languages SET ocr_on = ${on} WHERE ocr_on IS DISTINCT FROM ${on}`);
    },
    async packs(): Promise<Map<string, OcrPackRecord & { sha256: string }>> {
      const rows = (await db.execute(sql`SELECT pack, state, sha256, done, error FROM ocr_language_packs`)).rows as
        { pack: string; state: OcrPackRecord['state']; sha256: string; done: string; error: string | null }[];
      return new Map(rows.map((row) => [row.pack, { state: row.state, sha256: row.sha256, done: Number(row.done), error: row.error }]));
    },
    async setPack(pack: string, value: { state: OcrPackRecord['state']; sha256: string; done?: number; error?: string | null }) {
      await db.execute(sql`INSERT INTO ocr_language_packs (pack, state, sha256, done, error) VALUES (${pack}, ${value.state}, ${value.sha256}, ${value.done ?? 0}, ${value.error ?? null})
        ON CONFLICT (pack) DO UPDATE SET state = EXCLUDED.state, sha256 = EXCLUDED.sha256, done = EXCLUDED.done, error = EXCLUDED.error, updated_at = now()`);
    },
    /** The bytes so far of a pack that is downloading: a late word of a download that has since ended (ready, failed, asked again) changes nothing. */
    async setPackProgress(pack: string, sha256: string, done: number) {
      await db.execute(sql`UPDATE ocr_language_packs SET done = ${done}, updated_at = now() WHERE pack = ${pack} AND sha256 = ${sha256} AND state = 'downloading'`);
    },
    async dropPack(pack: string) {
      await db.execute(sql`DELETE FROM ocr_language_packs WHERE pack = ${pack}`);
    },
    /**
     * OCR now reads with `languages` (C-84 (3)). When one of them is new, every file OCR read without it is to be read again, in C-70 (7)'s batches:
     * its `ocr_languages` goes back to NULL (its text and state stay until then). A language that went reads nothing again. Returns how many.
     */
    async readWith(languages: readonly string[]): Promise<number> {
      return db.transaction(async (tx) => {
        const row = await readRow(tx, true);
        const added = languages.some((language) => !row.ocr_languages.includes(language));
        if (row.ocr_languages.length === languages.length && !added) return 0;
        const set = sql.param([...languages]);
        const again = added ? (await tx.execute(sql`UPDATE project_files SET ocr_languages = NULL
          WHERE ocr_languages IS NOT NULL AND NOT (${set}::text[] <@ ocr_languages)`)).rowCount ?? 0 : 0;
        await tx.execute(sql`UPDATE company_languages SET ocr_languages = ${set}::text[]`);
        // The file reader queues them a batch at a time when its queue is empty (C-70 (7)): it is woken. Also when no earlier file needs reading
        // again: files that arrived while no chosen language had its pack wait for OCR (NULL), and only a woken reader queues them.
        if (again || added) await tx.execute(sql`SELECT pg_notify(${FILE_TEXT_CHANNEL}, '')`);
        return again;
      });
    },
  };
}
