import { readFileSync } from 'node:fs';
import { catalogueLanguage, LANGUAGES, packMismatch, packUrl, storePack } from '@flux/core';
import { COMPANY_LANGUAGES_CHANNEL, createDatabase } from '@flux/db';

/**
 * A language pack for a server without internet (C-84 (3), #1586): `./flux ocr-language add <language> <file>` runs, in the API container,
 *   node apps/server/dist/languages/cli.js add <language>   (the file on standard input)
 * `<language>` is the code Settings shows (`vi`) or the pack's name (`vie`). The bytes are kept only when their size and sha256 are those of this
 * release's manifest, the same check as a download; they go to the files volume, and the worker is told, so OCR reads in the language at once if
 * the owner chose it.
 */
function usage(): never {
  process.stderr.write('usage: languages add <language> < <file>   (language: a code such as vi, or a pack such as vie)\n');
  process.exit(2);
}

async function add(name: string | undefined) {
  if (!name) usage();
  const language = catalogueLanguage(name) ?? LANGUAGES.find((entry) => entry.pack.name === name) ?? null;
  if (!language) throw new Error(`Flux has no language ${name}. Use a code from Settings › Company › Languages, such as vi.`);
  const bytes = readFileSync(0);
  const mismatch = packMismatch(language, bytes);
  if (mismatch) throw new Error(`That is not ${language.name}'s pack of this release: ${mismatch}. Get it from ${packUrl(language.pack.name)}`);
  if (language.pack.shipped) {
    process.stdout.write(`${language.name} is in Flux already; nothing to add.\n`);
    return;
  }
  await storePack(process.env.FLUX_FILES_DIR ?? '/data/files', language, bytes);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const { pool } = createDatabase(url);
  try {
    const chosen = (await pool.query(`SELECT $1 = ANY (languages) AS chosen FROM company_languages`, [language.code])).rows[0] as { chosen: boolean } | undefined;
    await pool.query(`SELECT pg_notify($1, '')`, [COMPANY_LANGUAGES_CHANNEL]);
    process.stdout.write(`${language.name} (${language.pack.name}, ${bytes.length} bytes) checked and added. ${chosen?.chosen
      ? 'Text in scans and photos is read in it from now on.' : `Add ${language.name} in Settings › Company › Languages to read text in it.`}\n`);
  } finally {
    await pool.end();
  }
}

const [command, name] = process.argv.slice(2);
if (command !== 'add') usage();
add(name).catch((error: unknown) => {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(1);
});
