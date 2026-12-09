import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { LanguageEntry } from './catalogue.js';

/**
 * OCR's language packs on the files volume (C-84 (3)): `<files>/ocr-languages/<pack>.<sha256>.traineddata`. A file is written there only after its
 * size and sha256 matched the release's manifest (the catalogue), under a name that carries the hash, so a pack is checked again against its own name
 * before OCR reads it, and a pack whose hash a later release changes is replaced beside the one in use, never under it. They are a cache: the
 * database says which languages are chosen, and a missing pack is downloaded again (or given with `./flux ocr-language add`).
 */
export const OCR_PACKS_DIRECTORY = 'ocr-languages';

export const packFileName = (pack: string, sha256: string) => `${pack}.${sha256}.traineddata`;
const PACK_FILE = /^([a-z_]+)\.([0-9a-f]{64})\.traineddata$/;

export const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Why these bytes are not the manifest's pack, or null when they are. */
export function packMismatch(language: LanguageEntry, bytes: Uint8Array): string | null {
  if (bytes.length !== language.pack.bytes) return `it is ${bytes.length} bytes, not the ${language.pack.bytes} of the release's manifest`;
  if (sha256Of(bytes) !== language.pack.sha256) return 'its sha256 is not the one in the release\'s manifest';
  return null;
}

async function ownedDirectory(path: string) {
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('The OCR packs directory is not a real directory');
}

/** The packs on the volume: for each pack name, the hashes it has a file of. */
export async function packsOnDisk(filesDir: string): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  let names: string[];
  try { names = await readdir(join(filesDir, OCR_PACKS_DIRECTORY)); } catch { return found; }
  for (const name of names) {
    const match = PACK_FILE.exec(name);
    if (match) found.set(match[1]!, [...(found.get(match[1]!) ?? []), match[2]!]);
  }
  return found;
}

/**
 * The path of a pack's file with this hash, when the file is there and its bytes still have that hash; else null. One descriptor does the
 * checking and the reading (a symbolic link is never followed), so the file is not another between the two (CWE-367).
 */
export async function checkedPack(filesDir: string, pack: string, sha256: string): Promise<string | null> {
  const path = join(filesDir, OCR_PACKS_DIRECTORY, packFileName(pack, sha256));
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!(await handle.stat()).isFile()) return null;
    return sha256Of(await handle.readFile()) === sha256 ? path : null;
  } catch { return null; } finally { await handle?.close().catch(() => undefined); }
}

/**
 * Keeps a pack that matched the manifest: written beside, synced and renamed into place, then the pack's other files (an older hash) go.
 * Throws when the bytes are not the manifest's pack: nothing is written then.
 */
export async function storePack(filesDir: string, language: LanguageEntry, bytes: Uint8Array): Promise<string> {
  const mismatch = packMismatch(language, bytes);
  if (mismatch) throw new Error(`Refused: ${mismatch}`);
  const directory = join(filesDir, OCR_PACKS_DIRECTORY);
  await ownedDirectory(directory);
  const final = join(directory, packFileName(language.pack.name, language.pack.sha256));
  const partial = `${final}.${process.pid}.partial`;
  const handle = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  await rename(partial, final);
  await removePack(filesDir, language.pack.name, language.pack.sha256);
  return final;
}

/** Removes a pack's files on the volume, all of them or all but the one with `keep`. */
export async function removePack(filesDir: string, pack: string, keep: string | null = null): Promise<void> {
  for (const sha256 of (await packsOnDisk(filesDir)).get(pack) ?? []) {
    if (sha256 !== keep) await rm(join(filesDir, OCR_PACKS_DIRECTORY, packFileName(pack, sha256)), { force: true });
  }
}
