import pg from 'pg';

/**
 * The BM25 index for the company's languages (C-84 (2), #1586). The index (`search_documents_bm25_idx`, F-042, migrations 0065, 0085 and 0093) has a
 * title and a body field for each chosen language with a stemmer, `title_<code>` and `body_<code>`, plus the hyphen-joined fields every index has.
 * When the list changes, the worker builds the new index beside the one searches read and swaps them, so search never stops:
 *
 * 1. `search_next` says which languages the new index will have. From then on a search uses only the fields both indexes hold (search.ts reads
 *    the row in its own transaction); the worker waits {@link GRACE_MS} so that no search that read the old row is still running.
 * 2. `CREATE INDEX CONCURRENTLY search_documents_bm25_next`: reads and writes go on; PostgreSQL reports its progress
 *    (`pg_stat_progress_create_index`, shown to the owner). pg_search plans with one BM25 index of a table, the newest valid one, so the
 *    moment the new index is valid searches read it, and they only name fields it has.
 * 3. The old index is dropped (`DROP INDEX CONCURRENTLY`), the new one renamed into its place and the row updated in one transaction: searches
 *    use every field of the new list.
 *
 * A build that fails leaves the old index and says why (`search_failed`). A build that a stop interrupted is dropped at the next start and done
 * again; a swap that a stop interrupted (the old index gone, the new one valid) is finished. A release that changes the index's definition (a stemmer,
 * a field) raises {@link SEARCH_INDEX_DEFINITION}, and the worker rebuilds the same way.
 */
export const SEARCH_INDEX_DEFINITION = 1;
export const SEARCH_INDEX = 'search_documents_bm25_idx';
export const SEARCH_INDEX_NEXT = 'search_documents_bm25_next';
/** Longer than any search statement may run (the API's 2 s limit), with room. */
export const GRACE_MS = 10_000;
const LOCK = 'flux-search-index';

const CODE = /^[a-z]{2}$/;
const STEMMER = /^[a-z]+$/;

/** A language's pg_search stemmer, or null (core's catalogue: `catalogueLanguage(code)?.stemmer`; @flux/db does not import @flux/core). */
export type StemmerOf = (code: string) => string | null;

/** The languages of a list that the index has fields for: those with a stemmer, in the list's order. */
export function stemmedLanguages(languages: readonly string[], stemmerOf: StemmerOf): string[] {
  return languages.filter((code) => CODE.test(code) && !!stemmerOf(code));
}

/** The index for these languages (each with a stemmer), as 0085 and 0093 made it for Polish and English. */
export function searchIndexStatement(name: string, languages: readonly string[], stemmerOf: StemmerOf): string {
  const field = (column: 'title' | 'body', code: string) => {
    const stemmer = stemmerOf(code);
    if (!CODE.test(code) || !stemmer || !STEMMER.test(stemmer)) throw new Error(`No stemmer for ${code}`);
    return `(${column}::pdb.simple('ascii_folding=true', 'stemmer=${stemmer}', 'alias=${column}_${code}'))`;
  };
  const joined = (column: 'title' | 'body') => `(public.flux_joined_words(${column})::pdb.simple('ascii_folding=true', 'stemmer=english', 'alias=${column}_joined'))`;
  const fields = ['id', ...languages.map((code) => field('title', code)), joined('title'), ...languages.map((code) => field('body', code)), joined('body'),
    '(kind::pdb.literal)', '(audience_key::pdb.literal)', '(author_kind::pdb.literal)', '(author_id::pdb.literal)', 'workspace_id', 'project_id', 'parent_id', 'at'];
  return `CREATE INDEX CONCURRENTLY ${name} ON public.search_documents USING bm25 (\n  ${fields.join(',\n  ')}\n) WITH (mutable_segment_rows = 0) WHERE NOT sealed`;
}

/** The same languages, whatever their order: the index has a field for each and no first one, so moving a language up (the agents' default) rebuilds nothing. */
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

export type SearchIndexOutcome = 'unchanged' | 'rebuilt' | 'failed' | 'busy' | 'stopped';

/**
 * Brings the index to the company's list (and this release's definition), in the background. One worker at a time (a session lock); the
 * connection has no statement limit and gives up as soon as its client is gone (a stopped worker), so an upgrade is never held by a build.
 */
export async function rebuildSearchIndex(connectionString: string, options: { stemmerOf: StemmerOf; graceMs?: number; signal?: AbortSignal; log?: (message: string, details?: Record<string, unknown>) => void }): Promise<SearchIndexOutcome> {
  const { stemmerOf, graceMs = GRACE_MS, signal, log = () => undefined } = options;
  const client = new pg.Client({ connectionString, options: '-c jit=off -c statement_timeout=0 -c client_connection_check_interval=1000' });
  client.on('error', () => undefined);
  const stop = () => { void client.end().catch(() => undefined); };
  await client.connect();
  signal?.addEventListener('abort', stop, { once: true });
  const exists = async (name: string) => ((await client.query(`SELECT i.indisvalid AS valid FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
    WHERE c.relnamespace = 'public'::regnamespace AND c.relname = $1`, [name])).rows[0] as { valid: boolean } | undefined) ?? null;
  try {
    if (!(await client.query(`SELECT pg_try_advisory_lock(hashtext($1)) AS held`, [LOCK])).rows[0].held) return 'busy';
    for (;;) {
      if (signal?.aborted) return 'stopped';
      const row = (await client.query(`SELECT languages, search_languages, search_next, search_definition FROM company_languages`)).rows[0] as
        { languages: string[]; search_languages: string[]; search_next: string[] | null; search_definition: number };
      const live = await exists(SEARCH_INDEX);
      const next = await exists(SEARCH_INDEX_NEXT);
      // A swap a stop interrupted: the old index is gone and the new one is valid. It is finished.
      if (!live && next?.valid && row.search_next) {
        await swap(client, row.search_next, false);
        continue;
      }
      // A build a stop interrupted: dropped, and the row says no build runs.
      if (next) await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${SEARCH_INDEX_NEXT}`);
      if (row.search_next) await client.query(`UPDATE company_languages SET search_next = NULL`);
      const wanted = stemmedLanguages(row.languages, stemmerOf);
      if (live && same(wanted, row.search_languages) && row.search_definition === SEARCH_INDEX_DEFINITION) return 'unchanged';
      await client.query(`UPDATE company_languages SET search_next = $1::text[], search_failed = NULL`, [wanted]);
      log('Search is rebuilt for the company\'s languages', { languages: wanted });
      await sleep(graceMs, signal);
      if (signal?.aborted) return 'stopped';
      try {
        await client.query(searchIndexStatement(SEARCH_INDEX_NEXT, wanted, stemmerOf));
      } catch (error) {
        if (signal?.aborted) return 'stopped';
        const message = (error as Error).message;
        log('Search could not be rebuilt; it keeps the index it had', { error: message });
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS public.${SEARCH_INDEX_NEXT}`);
        await client.query(`UPDATE company_languages SET search_next = NULL, search_failed = $1`, [message.slice(0, 500)]);
        return 'failed';
      }
      // The list changed while the index was built: that index is not what the company wants now. It goes, and the loop builds again.
      const now = (await client.query(`SELECT languages FROM company_languages`)).rows[0] as { languages: string[] };
      if (!same(stemmedLanguages(now.languages, stemmerOf), wanted)) {
        await client.query(`DROP INDEX CONCURRENTLY public.${SEARCH_INDEX_NEXT}`);
        await client.query(`UPDATE company_languages SET search_next = NULL`);
        continue;
      }
      await swap(client, wanted, !!live);
      log('Search reads the rebuilt index', { languages: wanted });
      return 'rebuilt';
    }
  } catch (error) {
    if (signal?.aborted) return 'stopped';
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
    await client.end().catch(() => undefined);
  }
}

/** The old index goes (if it is there), the new one takes its name, and searches use every field of `languages`. */
async function swap(client: pg.Client, languages: readonly string[], dropOld: boolean) {
  if (dropOld) await client.query(`DROP INDEX CONCURRENTLY public.${SEARCH_INDEX}`);
  await client.query('BEGIN');
  try {
    await client.query(`ALTER INDEX public.${SEARCH_INDEX_NEXT} RENAME TO ${SEARCH_INDEX}`);
    await client.query(`UPDATE company_languages SET search_languages = $1::text[], search_definition = $2, search_next = NULL, search_failed = NULL`,
      [languages, SEARCH_INDEX_DEFINITION]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}
