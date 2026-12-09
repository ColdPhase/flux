import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalogueLanguage, checkedPack, LANGUAGES, packsOnDisk, packUrl, removePack, storePack, type LanguageEntry } from '@flux/core';
import type { OcrPack } from '../file-text/ocr.js';

/**
 * Where OCR finds a language's pack (C-84 (3)): in the image (`apps/worker/ocr-languages/<pack>.traineddata.gz`, docker/Dockerfile stage
 * `ocr-packs`, checked there against the manifest's hash), or on the files volume once downloaded (core's `languages/packs.ts`). A downloaded
 * pack is checked against the hash in its name before OCR reads it; one whose hash a newer release changed stays in use until the new one is in.
 */
const workerRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SHIPPED_PACKS = join(workerRoot, 'ocr-languages');
export const shippedPackPath = (pack: string, directory = SHIPPED_PACKS) => join(directory, `${pack}.traineddata.gz`);

/** A pack's file that OCR may read now, or null: the image's, else the volume's with the manifest's hash, else an older one that still checks. */
export async function readyPack(language: LanguageEntry, filesDir: string, shipped = SHIPPED_PACKS, checked = new Map<string, boolean>()): Promise<string | null> {
  if (language.pack.shipped) {
    const path = shippedPackPath(language.pack.name, shipped);
    return existsSync(path) ? path : null;
  }
  const hashes = (await packsOnDisk(filesDir)).get(language.pack.name) ?? [];
  for (const sha256 of [language.pack.sha256, ...hashes.filter((hash) => hash !== language.pack.sha256)]) {
    if (!hashes.includes(sha256)) continue;
    const key = `${language.pack.name}.${sha256}`;
    const path = checked.get(key) === false ? null : await checkedPack(filesDir, language.pack.name, sha256);
    checked.set(key, !!path);
    if (path) return path;
  }
  return null;
}

/** The packs OCR reads with for these languages, in their order: those whose pack is ready. */
export async function ocrPacksFor(languages: readonly string[], filesDir: string, shipped = SHIPPED_PACKS, checked = new Map<string, boolean>()) {
  const packs: OcrPack[] = [];
  const codes: string[] = [];
  for (const code of languages) {
    const language = catalogueLanguage(code);
    const path = language ? await readyPack(language, filesDir, shipped, checked) : null;
    if (language && path) { packs.push({ pack: language.pack.name, path }); codes.push(code); }
  }
  return { packs, languages: codes };
}

/** A pack a release moved into the image is read from there: its downloaded copies go. Returns the packs removed. */
export async function removeShippedDownloads(filesDir: string, languages: readonly LanguageEntry[] = LANGUAGES): Promise<string[]> {
  const onDisk = await packsOnDisk(filesDir);
  const removed: string[] = [];
  for (const language of languages) {
    if (!language.pack.shipped || !onDisk.has(language.pack.name)) continue;
    await removePack(filesDir, language.pack.name);
    removed.push(language.pack.name);
  }
  return removed;
}

/** One attempt, whole: at most this long (the largest pack is 12 MB; at the pace below it takes 12 minutes). */
const ATTEMPT_MS = 15 * 60_000;
/**
 * A connection that stalls (a packet lost for good, a middlebox that stops answering) or crawls is dropped and the pack is asked for again on a
 * fresh one: in any window of this long, at least `MIN_WINDOW_BYTES` must arrive (about 17 KB/s, far under any server's link). Without this a
 * download could sit at "downloading" for the whole attempt.
 */
const STALL_MS = 30_000;
const MIN_WINDOW_BYTES = 512 * 1024;
/** After an attempt that stalled or failed in transit, the pack is asked for again after each of these (so up to four attempts), then it is `failed`. */
const BACKOFF_MS: readonly number[] = [2_000, 5_000, 15_000];

/** The connection failed, stalled or crawled, or the server answered 5xx or 429: asking again may work. What the server answered otherwise, and what the bytes are, is final. */
class TransferError extends Error {}

export interface DownloadOptions {
  fetch?: typeof fetch;
  /** The bytes of this attempt so far (0 when an attempt starts again). */
  progress?: (done: number) => void;
  signal?: AbortSignal;
  /** A stalled attempt is told here, with the wait before the next. */
  log?: (message: string, details?: Record<string, unknown>) => void;
  /** Test support: the length of the pace window, the bytes it must bring, and the waits between attempts. */
  stallMs?: number;
  minWindowBytes?: number;
  backoffMs?: readonly number[];
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

/**
 * Downloads a pack from the manifest's one address (C-84 (3)): no redirect, at most its size, and kept only when its sha256 is the manifest's
 * (core's `storePack` refuses anything else). A connection that stalls or crawls, or a server that answers 5xx, is asked again on a fresh
 * connection after a short wait (up to four attempts); a refusal (404, a size or hash that is not the manifest's) is final.
 */
export async function downloadPack(language: LanguageEntry, filesDir: string, options: DownloadOptions = {}): Promise<string> {
  const waits = options.backoffMs ?? BACKOFF_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      if (attempt > 0) options.progress?.(0);
      return await downloadOnce(language, filesDir, options);
    } catch (error) {
      if (options.signal?.aborted || !(error instanceof TransferError) || attempt >= waits.length) throw error;
      options.log?.('An OCR language pack download did not keep going; asking again', { pack: language.pack.name, attempt: attempt + 1, error: error.message, waitMs: waits[attempt] });
      await sleep(waits[attempt]!, options.signal);
      if (options.signal?.aborted) throw error;
    }
  }
}

async function downloadOnce(language: LanguageEntry, filesDir: string, options: DownloadOptions): Promise<string> {
  const get = options.fetch ?? fetch;
  const stallMs = options.stallMs ?? STALL_MS;
  const minWindow = Math.min(options.minWindowBytes ?? MIN_WINDOW_BYTES, Math.ceil(language.pack.bytes / 4));
  const slow = new AbortController();
  const signal = AbortSignal.any([slow.signal, AbortSignal.timeout(ATTEMPT_MS), ...(options.signal ? [options.signal] : [])]);
  let done = 0;
  let told = 0;
  // The pace: a third of a window apart, the bytes that came since a mark one window old must reach the minimum.
  const marks = [{ at: Date.now(), done: 0 }];
  const watch = setInterval(() => {
    const now = Date.now();
    let from = marks.length - 1;
    while (from >= 0 && now - marks[from]!.at < stallMs) from--;
    if (from >= 0) {
      const start = marks[from]!;
      marks.splice(0, from);
      if (done - start.done < minWindow) slow.abort(new TransferError(`only ${done - start.done} bytes came in ${Math.round((now - start.at) / 1000)} s`));
    }
    marks.push({ at: now, done });
  }, Math.max(1, Math.round(stallMs / 3)));
  try {
    let response: Response;
    try { response = await get(packUrl(language.pack.name), { redirect: 'error', signal, headers: { accept: 'application/octet-stream' } }); }
    catch (error) { throw transit(error, slow.signal); }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      const why = `the server answered ${response.status}`;
      throw response.status >= 500 || response.status === 429 ? new TransferError(why) : new Error(why);
    }
    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > language.pack.bytes) throw new Error(`it is ${declared} bytes, not the ${language.pack.bytes} of the release's manifest`);
    const chunks: Uint8Array[] = [];
    let tooLarge = false;
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        done += chunk.length;
        if (done > language.pack.bytes) { tooLarge = true; break; }
        chunks.push(chunk);
        if (done - told >= 256 * 1024) { told = done; options.progress?.(done); }
      }
    } catch (error) {
      throw transit(error, slow.signal);
    }
    if (tooLarge) throw new Error(`it is larger than the ${language.pack.bytes} bytes of the release's manifest`);
    return await storePack(filesDir, language, Buffer.concat(chunks, done));
  } finally {
    clearInterval(watch);
  }
}

/** What the connection did: our own stall verdict, or the network's (a reset, a timeout), both asked again. */
function transit(error: unknown, slow: AbortSignal): Error {
  if (error instanceof TransferError) return error;
  if (slow.aborted && slow.reason instanceof TransferError) return slow.reason;
  return new TransferError(error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : String(error));
}
