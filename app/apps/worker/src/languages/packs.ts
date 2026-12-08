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

/** At most this long for one pack (the largest is 12 MB). */
const DOWNLOAD_MS = 5 * 60_000;

/**
 * Downloads a pack from the manifest's one address (C-84 (3)): no redirect, at most its size, and kept only when its sha256 is the manifest's
 * (core's `storePack` refuses anything else). `progress` hears the bytes so far.
 */
export async function downloadPack(language: LanguageEntry, filesDir: string, options: { fetch?: typeof fetch; progress?: (done: number) => void; signal?: AbortSignal } = {}): Promise<string> {
  const get = options.fetch ?? fetch;
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(DOWNLOAD_MS)]) : AbortSignal.timeout(DOWNLOAD_MS);
  const response = await get(packUrl(language.pack.name), { redirect: 'error', signal, headers: { accept: 'application/octet-stream' } });
  if (!response.ok || !response.body) throw new Error(`the server answered ${response.status}`);
  const declared = Number(response.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > language.pack.bytes) throw new Error(`it is ${declared} bytes, not the ${language.pack.bytes} of the release's manifest`);
  const chunks: Uint8Array[] = [];
  let done = 0;
  let told = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    done += chunk.length;
    if (done > language.pack.bytes) throw new Error(`it is larger than the ${language.pack.bytes} bytes of the release's manifest`);
    chunks.push(chunk);
    if (done - told >= 256 * 1024) { told = done; options.progress?.(done); }
  }
  return storePack(filesDir, language, Buffer.concat(chunks, done));
}
