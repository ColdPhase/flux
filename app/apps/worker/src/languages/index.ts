import { catalogueLanguage, checkedPack, LANGUAGES, languageStemmer } from '@flux/core';
import { COMPANY_LANGUAGES_CHANNEL, companyLanguageRows, listen, rebuildSearchIndex, type Database } from '@flux/db';
import { downloadPack, ocrPacksFor, removeShippedDownloads, SHIPPED_PACKS } from './packs.js';

// The company's languages in the background (C-84, #1586). Woken when the owner changes the list (and by `./flux ocr-language add`), at start,
// and every few minutes while something waits:
// - search: the BM25 index is brought to the list (db's search-index.ts: built beside the one searches read, then swapped);
// - OCR (only while the operator's FLUX_FILE_OCR is on): a chosen language whose pack is not in the image is downloaded from the manifest's one
//   address (the owner's Add, after Settings showed its size, is the consent: nothing else is fetched); a pack that a release moved into the image
//   is removed from the volume; and when OCR can read a language it could not, the pictures and scans it read before are read again.

type Log = (message: string, details?: Record<string, unknown>) => void;

export interface CompanyLanguagesOptions {
  db: Database;
  connectionString: string;
  env?: NodeJS.ProcessEnv;
  /** Test support: the download, the image's packs, the wait before a rebuild, and how soon a failed download is tried again. */
  fetch?: typeof fetch;
  shipped?: string;
  graceMs?: number;
  retryMs?: number;
  log?: Log;
}

/** A download that failed is tried again after this long, or at once when the owner saves the list or the worker starts. */
const RETRY_MS = 15 * 60_000;

export async function startCompanyLanguages(options: CompanyLanguagesOptions) {
  const { db, connectionString, env = process.env, shipped = SHIPPED_PACKS, log = (message, details) => console.warn(message, details ?? {}) } = options;
  const ocr = (env.FLUX_FILE_OCR ?? '').trim() === 'on';
  const filesDir = env.FLUX_FILES_DIR ?? '/data/files';
  const retryMs = options.retryMs ?? RETRY_MS;
  const rows = companyLanguageRows(db);
  const stopping = new AbortController();
  let running = false;
  let again = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** Failed downloads are tried again only when asked (a save, a start) or after `retryMs`. */
  let fresh = true;
  const failedAt = new Map<string, number>();

  let rebuilding: Promise<void> | null = null;
  let rebuildAgain = false;
  const rebuild = () => {
    if (rebuilding) { rebuildAgain = true; return; }
    rebuilding = (async () => {
      do {
        rebuildAgain = false;
        try { await rebuildSearchIndex(connectionString, { stemmerOf: languageStemmer, signal: stopping.signal, log, ...(options.graceMs !== undefined ? { graceMs: options.graceMs } : {}) }); }
        catch (error) { log('Search could not be brought to the company\'s languages; trying again later', { error: (error as Error).message }); }
      } while (rebuildAgain && !stopping.signal.aborted);
    })().finally(() => { rebuilding = null; });
  };

  const packs = async () => {
    const state = await rows.state();
    const known = await rows.packs();
    // A pack a release moved into the image is read from there: the downloaded copy and its row go.
    for (const pack of await removeShippedDownloads(filesDir)) log('A downloaded OCR pack is in the image now; the download was removed', { pack });
    for (const language of LANGUAGES) if (language.pack.shipped && known.has(language.pack.name)) await rows.dropPack(language.pack.name);
    for (const code of state.languages) {
      const language = catalogueLanguage(code);
      if (!language || language.pack.shipped) continue;
      const pack = language.pack;
      const row = known.get(pack.name);
      // In place with the manifest's hash: ready.
      if (await checkedPack(filesDir, pack.name, pack.sha256)) {
        if (row?.state !== 'ready' || row.sha256 !== pack.sha256) await rows.setPack(pack.name, { state: 'ready', sha256: pack.sha256, done: pack.bytes });
        continue;
      }
      const failed = failedAt.get(pack.name);
      if (!fresh && failed !== undefined && Date.now() - failed < retryMs) continue;
      if (stopping.signal.aborted) return;
      // Missing, or a release changed its hash: downloaded in the background, while an older pack that still checks stays in use.
      await rows.setPack(pack.name, { state: 'downloading', sha256: pack.sha256, done: 0 });
      try {
        await downloadPack(language, filesDir, { ...(options.fetch ? { fetch: options.fetch } : {}), signal: stopping.signal,
          progress: (done) => void rows.setPack(pack.name, { state: 'downloading', sha256: pack.sha256, done }).catch(() => undefined) });
        await rows.setPack(pack.name, { state: 'ready', sha256: pack.sha256, done: pack.bytes });
        failedAt.delete(pack.name);
        log('An OCR language pack was downloaded', { pack: pack.name, bytes: pack.bytes });
      } catch (error) {
        if (stopping.signal.aborted) return;
        failedAt.set(pack.name, Date.now());
        const why = (error as Error).message.slice(0, 300);
        await rows.setPack(pack.name, { state: 'failed', sha256: pack.sha256, error: why });
        log('An OCR language pack could not be downloaded', { pack: pack.name, error: why });
      }
    }
    // OCR reads with the chosen languages it has packs for; one it could not read before makes the earlier pictures be read again.
    const readable = await ocrPacksFor(state.languages, filesDir, shipped);
    const again = await rows.readWith(readable.languages);
    if (again) log('Pictures and scans are read again with the company\'s languages', { files: again, languages: readable.languages });
  };

  const tick = async () => {
    if (stopping.signal.aborted) return;
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        await rows.setOcrOn(ocr);
        rebuild();
        if (ocr) await packs();
        fresh = false;
      } while (again && !stopping.signal.aborted);
      // A failed download is looked at again later.
      clearTimeout(retry);
      if (failedAt.size && !stopping.signal.aborted) retry = setTimeout(() => void tick(), retryMs).unref();
    } catch (error) {
      log('The company\'s languages could not be read; trying again later', { error: (error as Error).message });
      clearTimeout(retry);
      retry = setTimeout(() => void tick(), 30_000).unref();
    } finally {
      running = false;
    }
  };

  const listener = listen(connectionString, COMPANY_LANGUAGES_CHANNEL, () => { fresh = true; void tick(); }, () => void tick(),
    (error) => log('Company languages listener interrupted', { error: error.message }));
  void tick();
  return {
    tick,
    /** Test support: resolves when the background rebuild (if any) has ended. */
    async settled() { while (running || rebuilding) { await (rebuilding ?? new Promise((resolve) => setTimeout(resolve, 50))); } },
    async stop() {
      stopping.abort();
      clearTimeout(retry);
      await listener.close();
      await rebuilding?.catch(() => undefined);
    },
  };
}
