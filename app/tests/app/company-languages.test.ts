import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { companyLanguagesPath, type CompanyLanguages, type Conversation, type SearchResponse, type StagedFile } from '@flux/contracts';
import { catalogueLanguage, checkedPack, LANGUAGES, languageStemmer, OCR_PACKS_DIRECTORY, packFileName, packUrl, sha256Of, storePack, type LanguageEntry } from '@flux/core';
import { companyLanguageRows, fileTextRows, rebuildSearchIndex, searchIndexStatement, SEARCH_INDEX_NEXT } from '@flux/db';
import { downloadPack, ocrPacksFor, readyPack, removeShippedDownloads, SHIPPED_PACKS } from '../../apps/worker/src/languages/packs.js';
import { connectionString, db, pool } from './support/db.js';
import { addMember, expectStatus, person, project, workspace, type Person } from './support/people.js';

// C-84 (#1586): the company's languages. The owner sets one ordered list in Settings › Company › Languages; the stack's worker rebuilds the search
// index beside the one searches read and swaps them, reads earlier pictures again when OCR gains a language, and downloads a pack that is not in the
// image only from the release's manifest, checked by sha256. Nothing here adds a language whose pack is not in the image through the API: the stack's
// worker would fetch it from GitHub. Downloads are checked against a stub of the address (packs.ts), and the real download by the release test.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const languagesOf = (who: Person, workspaceId: string) => who.browser.request('GET', companyLanguagesPath(workspaceId));
const setLanguages = (who: Person, workspaceId: string, languages: unknown) => who.browser.request('PUT', companyLanguagesPath(workspaceId), { body: { languages } });
const search = async (who: Person, q: string) => expectStatus(await who.browser.request('GET', `/api/v1/search?${new URLSearchParams({ q })}`), 200, `search ${q}`) as SearchResponse;
/** The messages a search found, by their text (a message's hit has it as its title), best first. */
const texts = (answer: SearchResponse) => answer.items.filter((item) => item.kind === 'message').map((item) => item.title.map((part) => part.text).join(''));
const row = async () => (await pool.query(`SELECT languages, search_languages, search_next, search_definition, search_failed, ocr_languages FROM company_languages`)).rows[0] as
  { languages: string[]; search_languages: string[]; search_next: string[] | null; search_definition: number; search_failed: string | null; ocr_languages: string[] };
const indexDefinition = async (name = 'search_documents_bm25_idx') =>
  ((await pool.query(`SELECT pg_get_indexdef(c.oid) AS def FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = $1`, [name])).rows[0] as { def: string } | undefined)?.def ?? null;

/** Waits until the index searches read has exactly the stemmed fields of `languages`, and no build runs. */
async function searchHas(languages: string[], timeoutMs = 120_000) {
  for (let waited = 0; ; waited += 250) {
    const now = await row();
    if (!now.search_next && JSON.stringify(now.search_languages) === JSON.stringify(languages)) return;
    assert.ok(waited < timeoutMs, `search did not reach ${languages.join(',')}: ${JSON.stringify(now)}`);
    await sleep(250);
  }
}

/** Polish and English again, as every install starts, through the owner's PUT: the stack's worker rebuilds if it must. */
async function restore(owner: Person, workspaceId: string) {
  await pool.query(`UPDATE company_languages SET search_failed = NULL`);
  expectStatus(await setLanguages(owner, workspaceId, ['pl', 'en']), 200);
  await searchHas(['pl', 'en']);
  for (let waited = 0; (await row()).ocr_languages.join(',') !== 'pl,en'; waited += 250) { assert.ok(waited < 60_000, JSON.stringify(await row())); await sleep(250); }
}

/** A build here, once the stack's worker has let go of the index's lock (it holds it a moment after its own swap). */
async function rebuildHere(stemmerOf: (code: string) => string | null) {
  for (let waited = 0; ; waited += 250) {
    const outcome = await rebuildSearchIndex(connectionString, { stemmerOf, graceMs: 0 });
    if (outcome !== 'busy') return outcome;
    assert.ok(waited < 30_000, 'the stack\'s worker kept the index\'s lock');
    await sleep(250);
  }
}

/** A message in a new conversation of the space. */
async function say(who: Person, projectId: string, body: string) {
  return expectStatus(await who.browser.request('POST', `/api/v1/projects/${projectId}/conversations`, { body: { body, clientMessageId: randomUUID() } }), 201) as Conversation;
}

describe('the company\'s languages (C-84)', () => {
  let owner: Person; let admin: Person; let member: Person; let guest: Person;
  let ws: { id: string }; let spaceId: string;
  let original: string | null;

  before(async () => {
    [owner, admin, member, guest] = await Promise.all(['Languages owner', 'Languages admin', 'Languages member', 'Languages guest'].map(person));
    ws = await workspace(owner, 'Languages company');
    await addMember(owner, ws.id, admin, 'admin');
    await addMember(owner, ws.id, member, 'member');
    await addMember(owner, ws.id, guest, 'guest');
    spaceId = (await project(owner, ws.id, 'Kalibracja', 'workspace')).id;
    // Every install starts with Polish and English (0118), and the index the migrations made has their fields.
    const start = await row();
    assert.deepEqual([start.languages, start.search_languages, start.search_next, start.search_definition], [['pl', 'en'], ['pl', 'en'], null, 1]);
    original = await indexDefinition();
  });
  after(async () => {
    // The next file finds Polish and English, as every install starts.
    await pool.query(`UPDATE company_languages SET languages = '{pl,en}', search_failed = NULL`);
    await pool.query(`SELECT pg_notify('flux_company_languages', '')`);
    await searchHas(['pl', 'en']);
  });

  test('everyone but a guest reads the list; only the owner changes it, one to six known languages, each once', async () => {
    const view = expectStatus(await languagesOf(owner, ws.id), 200) as CompanyLanguages;
    assert.deepEqual(view.languages.map((language) => [language.code, language.native, language.name, language.wordForms, language.packShipped]),
      [['pl', 'Polski', 'Polish', true, true], ['en', 'English', 'English', true, true]]);
    assert.equal(view.canChange, true);
    assert.equal(view.max, 6);
    assert.equal(view.scansOn, true, 'the test stack\'s worker reads scans (FLUX_FILE_OCR=on) and said so at its start');
    assert.ok(view.languages.every((language) => language.scans === 'ready'));
    // The options say what each gives: German has word forms and a pack in the image; Vietnamese neither, and its download's size.
    const option = (code: string) => view.options.find((entry) => entry.code === code);
    assert.deepEqual(option('de'), { code: 'de', name: 'German', native: 'Deutsch', wordForms: true, packBytes: 1525436, packShipped: true });
    assert.deepEqual(option('vi'), { code: 'vi', name: 'Vietnamese', native: 'Tiếng Việt', wordForms: false, packBytes: 531275, packShipped: false });
    assert.equal(option('uk')?.wordForms, false, 'pg_search has no Ukrainian stemmer (observed on 0.26.6)');
    assert.equal(option('zh'), undefined, 'a language written without spaces is not offered: neither search nor its stemmers split its words');
    assert.equal(option('pl'), undefined, 'a chosen language is not an option');

    for (const reader of [admin, member]) {
      const seen = expectStatus(await languagesOf(reader, ws.id), 200) as CompanyLanguages;
      assert.equal(seen.canChange, false);
      assert.deepEqual(seen.languages.map((language) => language.code), ['pl', 'en']);
    }
    assert.ok([403, 404].includes((await languagesOf(guest, ws.id)).status), 'a guest does not read the company\'s settings');
    for (const who of [admin, member, guest]) assert.notEqual((await setLanguages(who, ws.id, ['en'])).status, 200, 'only the owner changes the list');
    const refused = async (languages: unknown, code: string) => assert.equal((expectStatus(await setLanguages(owner, ws.id, languages), 400) as { code: string }).code, code);
    await refused([], 'LANGUAGES_EMPTY');
    await refused(['pl', 'en', 'de', 'fr', 'es', 'it', 'pt'], 'LANGUAGES_TOO_MANY');
    await refused(['pl', 'xx'], 'LANGUAGE_UNKNOWN');
    await refused(['pl', 'en', 'pl'], 'LANGUAGES_REPEATED');
    assert.deepEqual((await row()).languages, ['pl', 'en'], 'nothing refused was stored');
  });

  test('German: search learns its word forms in the background, answering from the old index until the new one is ready; the ranking holds in both sets', async () => {
    await say(member, spaceId, 'Kalibracja czujników temperatury jest zaplanowana na piątek.');
    await say(member, spaceId, 'Czujnik wilgotności wymieniony.');
    await say(member, spaceId, 'The humidity sensors were calibrated yesterday.');
    await say(member, spaceId, 'Die Rechnungen für die Häuser wurden gestern bezahlt.');
    const german = 'Die Rechnungen für die Häuser wurden gestern bezahlt.';
    // The ranking of plain words (F-042): a hit with more of the words first, Polish forms and accents, English stems; the last word is also a prefix,
    // so the German words are asked before a word that is nowhere.
    const ranking = async () => {
      assert.deepEqual(texts(await search(member, 'czujnik temperatury piątek')).slice(0, 2),
        ['Kalibracja czujników temperatury jest zaplanowana na piątek.', 'Czujnik wilgotności wymieniony.']);
      assert.deepEqual(texts(await search(member, 'czujnikow piatek')).slice(0, 1), ['Kalibracja czujników temperatury jest zaplanowana na piątek.']);
      assert.deepEqual(texts(await search(member, 'sensor calibrate')), ['The humidity sensors were calibrated yesterday.']);
    };
    await ranking();
    assert.deepEqual(texts(await search(member, 'Rechnung Häusern zzqxv')), [], 'without German, "Rechnung" and "Häusern" are other words than "Rechnungen" and "Häuser"');

    const saved = expectStatus(await setLanguages(owner, ws.id, ['pl', 'en', 'de']), 200) as CompanyLanguages;
    try {
    assert.deepEqual(saved.languages.map((language) => language.native), ['Polski', 'English', 'Deutsch']);
    assert.equal(saved.languages[2]!.scans, 'ready', 'German\'s pack is in the image: ready at once');
    // While the worker waits and builds, every search answers from the old index (the fields both hold), and the owner sees it is under way.
    let during = 0;
    for (let waited = 0; ; waited += 100) {
      const now = await row();
      if (!now.search_next && now.search_languages.includes('de')) break;
      assert.ok(waited < 120_000, `the index was not rebuilt: ${JSON.stringify(now)}`);
      if (now.search_next) {
        during += 1;
        assert.deepEqual(texts(await search(member, 'czujnikow piatek')).slice(0, 1), ['Kalibracja czujników temperatury jest zaplanowana na piątek.'], 'search answers during the rebuild');
        if (during === 1) assert.equal((expectStatus(await languagesOf(owner, ws.id), 200) as CompanyLanguages).search.rebuilding, true);
      }
      await sleep(100);
    }
    assert.ok(during > 0, 'searches ran while the new index was built');
    assert.deepEqual((await row()).search_languages, ['pl', 'en', 'de']);
    assert.match((await indexDefinition())!, /stemmer=german[^)]*alias=title_de/);
    assert.equal(await indexDefinition(SEARCH_INDEX_NEXT), null, 'the index built beside it took its place');
    // German word forms now, and the ranking is the same in the new set; a long query (more fields per word: more score chunks) still answers.
    assert.deepEqual(texts(await search(member, 'Rechnung Häusern zzqxv')), [german]);
    await ranking();
    const long = texts(await search(member, 'czujnik temperatury piątek Rechnung Haus sensor kalibracja wilgotności bezahlt zaplanowana'));
    assert.equal(long[0], 'Kalibracja czujników temperatury jest zaplanowana na piątek.');
    assert.ok(long.includes(german));

    } finally {
      // Back to Polish and English: the index is the one migrations 0085 and 0093 made, field by field.
      await restore(owner, ws.id);
    }
    assert.equal(await indexDefinition(), original, 'a rebuild for Polish and English gives back the migrations\' index');
    assert.deepEqual(texts(await search(member, 'Rechnung Häusern zzqxv')), []);
    await ranking();
  });

  test('Ukrainian has no stemmer: it is chosen and said to search without word forms, and the index needs no field for it', async () => {
    const saved = expectStatus(await setLanguages(owner, ws.id, ['uk', 'pl', 'en']), 200) as CompanyLanguages;
    try {
      assert.deepEqual(saved.languages.map((language) => [language.native, language.wordForms, language.scans]), [['Українська', false, 'ready'], ['Polski', true, 'ready'], ['English', true, 'ready']]);
      await sleep(1500);
      await searchHas(['pl', 'en'], 30_000);
      assert.equal(await indexDefinition(), original, 'no rebuild: the stemmed languages are the same');
      await say(member, spaceId, 'Рахунок за ліхтарі оплачено.');
      assert.deepEqual(texts(await search(member, 'ліхтарі')), ['Рахунок за ліхтарі оплачено.'], 'its words as written');
    } finally {
      await restore(owner, ws.id);
    }
  });

  test('moving a language changes the default and nothing else: the index has a field for each language in any order, so it is not rebuilt', async () => {
    const saved = expectStatus(await setLanguages(owner, ws.id, ['en', 'pl']), 200) as CompanyLanguages;
    try {
      assert.deepEqual(saved.languages.map((language) => language.code), ['en', 'pl'], 'English is the first now');
      await sleep(1500);
      await searchHas(['pl', 'en'], 30_000);
      assert.equal(await rebuildHere(languageStemmer), 'unchanged', 'the same languages in another order need no new index');
      assert.equal(await indexDefinition(), original);
      assert.equal((await row()).search_failed, null);
      assert.deepEqual(texts(await search(member, 'czujnikow piatek')).slice(0, 1), ['Kalibracja czujników temperatury jest zaplanowana na piątek.']);
    } finally {
      await restore(owner, ws.id);
    }
  });

  test('OCR reads with the company\'s languages; adding German reads the earlier picture again, removing it reads nothing again', async () => {
    // tests/app/fixtures/ocr/rechnung.png: five lines of synthetic German with ä, ö, ü and ß (ImageMagick, DejaVu Sans, 2026-12-08). Read with
    // Polish and English, "Straßenbeleuchtung" comes out "StraBenbeleuchtung"; with German, as written (measured with the fast packs).
    const picture = await readFile(join(import.meta.dirname, 'fixtures', 'ocr', 'rechnung.png'));
    // The worker has taken the list back to Polish and English (the test before ended there) before the picture is sent.
    for (let waited = 0; (await row()).ocr_languages.join(',') !== 'pl,en'; waited += 250) { assert.ok(waited < 30_000, JSON.stringify(await row())); await sleep(250); }
    const response = await fetch(new URL(`/api/v1/projects/${spaceId}/files?uploadId=${randomUUID()}&name=rechnung.png`, owner.browser.base), {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', cookie: owner.browser.cookieHeader(), origin: owner.browser.defaultOrigin }, body: picture });
    assert.equal(response.status, 201, await response.clone().text());
    const staged = await response.json() as StagedFile;
    expectStatus(await owner.browser.request('POST', `/api/v1/projects/${spaceId}/conversations`, { body: { body: '', attachmentIds: [staged.id], clientMessageId: randomUUID() } }), 201);
    const read = async (languages: string) => {
      for (let waited = 0; ; waited += 250) {
        const file = (await pool.query(`SELECT ocr_state, array_to_string(ocr_languages, ',') AS languages FROM project_files WHERE id = $1`, [staged.id])).rows[0] as { ocr_state: string | null; languages: string | null };
        const jobs = (await pool.query('SELECT count(*)::int AS n FROM file_text_jobs WHERE file_id = $1', [staged.id])).rows[0].n as number;
        if (file.languages === languages && jobs === 0) return file;
        assert.ok(waited < 180_000, `the picture was not read with ${languages}: ${JSON.stringify(file)}`);
        await sleep(250);
      }
    };
    assert.equal((await read('pl,en')).ocr_state, 'text');
    const found = async () => (await search(member, 'Straßenbeleuchtung')).items.some((item) => item.kind === 'file');
    assert.equal(await found(), false, 'read with Polish and English, the German word is not in its text');

    expectStatus(await setLanguages(owner, ws.id, ['pl', 'en', 'de']), 200);
    try {
      assert.equal((await read('pl,en,de')).ocr_state, 'text');
      for (let waited = 0; !(await found()); waited += 250) { assert.ok(waited < 30_000, 'search finds the word OCR read with German'); await sleep(250); }
      await searchHas(['pl', 'en', 'de']);
    } finally {
      await restore(owner, ws.id);
    }
    const file = (await pool.query(`SELECT array_to_string(ocr_languages, ',') AS languages FROM project_files WHERE id = $1`, [staged.id])).rows[0] as { languages: string };
    assert.equal(file.languages, 'pl,en,de', 'a language that went reads nothing again: the text read with German stays');
    assert.equal(await found(), true);

    // A later batch of a long scan (#1658) that ran after OCR gained a language read only its own pages with it, not the first ones: the file
    // stays to be read again from page 1 (its languages unknown), and the batch does not say it was read with them.
    await pool.query(`UPDATE project_files SET ocr_languages = NULL WHERE id = $1`, [staged.id]);
    assert.equal(await fileTextRows(db).store(staged.id, [], { pictures: [], noText: false, ocr: 'text', ocrLanguages: ['pl', 'en', 'de'], from: 11, next: null }), true);
    const later = (await pool.query(`SELECT ocr_languages FROM project_files WHERE id = $1`, [staged.id])).rows[0] as { ocr_languages: string[] | null };
    assert.equal(later.ocr_languages, null, 'a later batch leaves the first pages to be read again');
    await pool.query(`UPDATE project_files SET ocr_languages = '{pl,en,de}' WHERE id = $1`, [staged.id]);
  });

  test('OCR that gains a language wakes the file reader also when no earlier file is read again: the files that waited for a pack are queued by it', async () => {
    // Files sent while no chosen language had its pack wait with no languages (NULL); only a woken reader queues them (a restart, or this).
    const listener = await pool.connect();
    await listener.query('LISTEN flux_file_text');
    let woken = false;
    listener.on('notification', () => { woken = true; });
    await pool.query(`UPDATE company_languages SET ocr_languages = '{}'`);
    try {
      await companyLanguageRows(db).readWith(['pl', 'en']);
      for (let waited = 0; !woken; waited += 50) { assert.ok(waited < 5000, 'the file reader was not woken'); await sleep(50); }
    } finally {
      await listener.query('UNLISTEN flux_file_text');
      listener.release();
      await pool.query(`UPDATE company_languages SET ocr_languages = '{pl,en}'`);
    }
  });

  test('a download\'s state, why it failed and the way without internet are what the owner reads (states written as the worker writes them)', async () => {
    // The list and the pack rows are written directly, without waking the stack's worker, which would fetch the packs from GitHub.
    await pool.query(`UPDATE company_languages SET languages = '{pl,vi,cs}'`);
    await pool.query(`INSERT INTO ocr_language_packs (pack, state, sha256, done, error) VALUES ('vie', 'downloading', $1, 131072, NULL), ('ces', 'failed', $2, 0, 'the server answered 404')
      ON CONFLICT (pack) DO UPDATE SET state = EXCLUDED.state, done = EXCLUDED.done, error = EXCLUDED.error`, [catalogueLanguage('vi')!.pack.sha256, catalogueLanguage('cs')!.pack.sha256]);
    try {
      const view = expectStatus(await languagesOf(owner, ws.id), 200) as CompanyLanguages;
      const [pl, vi, cs] = view.languages;
      assert.equal(pl!.scans, 'ready');
      assert.deepEqual([vi!.scans, vi!.downloadedBytes, vi!.packBytes, vi!.wordForms], ['downloading', 131072, 531275, false]);
      assert.deepEqual([cs!.scans, cs!.error, cs!.pack, cs!.packUrl], ['failed', 'the server answered 404', 'ces', packUrl('ces')]);
      assert.match(cs!.packUrl!, /^https:\/\/raw\.githubusercontent\.com\/tesseract-ocr\/tessdata_fast\/[0-9a-f]{40}\/ces\.traineddata$/);
    } finally {
      await pool.query(`DELETE FROM ocr_language_packs WHERE pack IN ('vie', 'ces')`);
      await pool.query(`UPDATE company_languages SET languages = '{pl,en}'`);
    }
  });

  test('a build that fails keeps the old index and says why; a leftover of a stopped build is dropped; a swap a stop cut short is finished', async () => {
    await searchHas(['pl', 'en']);
    // The list is written directly so the stack's worker does not build too; this build is given a stemmer pg_search does not have.
    await pool.query(`UPDATE company_languages SET languages = '{pl,en,de}'`);
    try {
      const outcome = await rebuildHere((code) => code === 'de' ? 'klingon' : languageStemmer(code));
      assert.equal(outcome, 'failed');
      const failed = await row();
      assert.equal(failed.search_next, null);
      assert.deepEqual(failed.search_languages, ['pl', 'en']);
      assert.ok(failed.search_failed && failed.search_failed.length > 0, 'why is stored');
      assert.equal(await indexDefinition(), original, 'the old index stays');
      assert.equal(await indexDefinition(SEARCH_INDEX_NEXT), null, 'nothing is left beside it');
      assert.ok(texts(await search(member, 'czujnikow piatek')).length > 0, 'search answers');
      assert.equal((expectStatus(await languagesOf(owner, ws.id), 200) as CompanyLanguages).search.failed, failed.search_failed);
    } finally {
      await pool.query(`UPDATE company_languages SET languages = '{pl,en}', search_failed = NULL`);
    }
    // pg_search allows a second BM25 index on a table only when it is made CONCURRENTLY (observed on 0.26.6: "a relation may only have one ParadeDB
    // index"), which is how the worker makes it. A stopped build's index beside the live one is dropped at the next start, and nothing else changes.
    await pool.query(searchIndexStatement(SEARCH_INDEX_NEXT, ['pl', 'en'], languageStemmer));
    assert.equal(await rebuildHere(languageStemmer), 'unchanged');
    assert.equal(await indexDefinition(SEARCH_INDEX_NEXT), null);
    // A stop between dropping the old index and renaming the new one: the next start renames it and records it.
    await pool.query(searchIndexStatement(SEARCH_INDEX_NEXT, ['pl', 'en'], languageStemmer));
    await pool.query(`UPDATE company_languages SET search_next = '{pl,en}'`);
    await pool.query('DROP INDEX public.search_documents_bm25_idx');
    assert.equal(await rebuildHere(languageStemmer), 'unchanged');
    assert.equal(await indexDefinition(), original);
    assert.equal(await indexDefinition(SEARCH_INDEX_NEXT), null);
    assert.equal((await row()).search_next, null);
    assert.ok(texts(await search(member, 'czujnikow piatek')).length > 0);
  });
});

describe('OCR packs: the manifest, the image and the files volume (C-84 (3))', () => {
  let filesDir: string;
  before(async () => { filesDir = await mkdtemp(join(tmpdir(), 'flux-ocr-packs-')); });
  after(async () => { await rm(filesDir, { recursive: true, force: true }); });

  /** A pack of the manifest's shape whose bytes are made here: the catalogue's own packs are not downloaded in tests. */
  const madeUp = (name: string, bytes: Buffer): LanguageEntry => ({ code: 'zz', name: 'Test', native: 'Test', stemmer: null, pack: { name, bytes: bytes.length, sha256: sha256Of(bytes), shipped: false } });
  const served = (bytes: Buffer, init: { status?: number; length?: number } = {}) => {
    const asked: { url: string; redirect: RequestRedirect | undefined }[] = [];
    const stub = (async (url: string | URL | Request, options?: RequestInit) => {
      asked.push({ url: String(url), redirect: options?.redirect });
      return new Response(init.status && init.status >= 400 ? 'not found' : new Uint8Array(bytes), { status: init.status ?? 200, headers: { 'content-length': String(init.length ?? bytes.length) } });
    }) as typeof fetch;
    return { stub, asked };
  };

  test('the image holds exactly the shipped packs, each the manifest\'s bytes', async () => {
    const shipped = LANGUAGES.filter((language) => language.pack.shipped);
    assert.deepEqual(shipped.map((language) => language.code).sort(), ['de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'ru', 'uk']);
    assert.deepEqual((await readdir(SHIPPED_PACKS)).sort(), shipped.map((language) => `${language.pack.name}.traineddata.gz`).sort());
    for (const language of shipped) {
      const bytes = gunzipSync(await readFile(join(SHIPPED_PACKS, `${language.pack.name}.traineddata.gz`)));
      assert.equal(bytes.length, language.pack.bytes, language.code);
      assert.equal(sha256Of(bytes), language.pack.sha256, language.code);
    }
    assert.deepEqual((await ocrPacksFor(['de', 'vi', 'pl'], filesDir)).languages, ['de', 'pl'], 'a language without its pack is not read in, the others in order');
  });

  test('a download comes only from the manifest\'s address, with no redirect, and is kept only with the manifest\'s size and sha256', async () => {
    const good = Buffer.from(`pack ${randomUUID()}`.repeat(1000));
    const entry = madeUp('tst', good);
    const ok = served(good);
    const path = await downloadPack(entry, filesDir, { fetch: ok.stub });
    assert.deepEqual(ok.asked, [{ url: packUrl('tst'), redirect: 'error' }]);
    assert.equal(path, join(filesDir, OCR_PACKS_DIRECTORY, packFileName('tst', entry.pack.sha256)));
    assert.equal(await checkedPack(filesDir, 'tst', entry.pack.sha256), path);

    const other = madeUp('oth', good);
    const forged = Buffer.from(good); forged[10] ^= 1;
    await assert.rejects(downloadPack(other, filesDir, { fetch: served(forged).stub }), /sha256 is not the one in the release's manifest/);
    await assert.rejects(downloadPack(other, filesDir, { fetch: served(Buffer.concat([good, Buffer.from('x')]), { length: good.length + 1 }).stub }), /not the \d+ of the release's manifest/);
    await assert.rejects(downloadPack(other, filesDir, { fetch: served(Buffer.concat([good, Buffer.from('more')]), { length: good.length }).stub }), /larger than the \d+ bytes/);
    await assert.rejects(downloadPack(other, filesDir, { fetch: served(good, { status: 404 }).stub }), /answered 404/);
    assert.equal(await readyPack(other, filesDir), null, 'nothing refused was kept');
    assert.deepEqual((await readdir(join(filesDir, OCR_PACKS_DIRECTORY))).filter((name) => name.startsWith('oth')), []);
  });

  /**
   * A real server on this machine that answers each request as the plan says, and the `fetch` that asks it where the manifest's address would
   * be asked: 'stall' sends half of the bytes and goes silent, 'crawl' sends a byte at a time, 'serve' sends them, 'forged' sends other bytes of
   * the same length, and a number is the status it answers with.
   */
  async function serving(bytes: Buffer, plan: (number | 'stall' | 'crawl' | 'serve' | 'forged')[]) {
    const requests: { closed: Promise<void> }[] = [];
    const open = new Set<ServerResponse>();
    const server = createServer((request, response) => {
      const step = plan[requests.length] ?? 'serve';
      requests.push({ closed: new Promise<void>((resolve) => response.on('close', resolve)) });
      open.add(response);
      response.on('close', () => open.delete(response));
      request.resume();
      if (typeof step === 'number') { response.writeHead(step).end('refused'); return; }
      response.writeHead(200, { 'content-length': String(bytes.length) });
      if (step === 'serve') { response.end(bytes); return; }
      if (step === 'forged') { const forged = Buffer.from(bytes); forged[10] ^= 1; response.end(forged); return; }
      if (step === 'stall') { response.write(bytes.subarray(0, bytes.length / 2)); return; }
      let sent = 0;
      const timer = setInterval(() => { if (response.destroyed || sent >= bytes.length) return clearInterval(timer); response.write(bytes.subarray(sent, ++sent)); }, 20);
      response.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const stub = ((_url: string | URL | Request, options?: RequestInit) => fetch(`http://127.0.0.1:${port}/pack`, options)) as typeof fetch;
    return {
      requests, stub,
      async stop() { for (const response of open) response.destroy(); server.close(); server.closeAllConnections(); },
    };
  }
  /** The pace the downloads below are held to: a third of a second window that must bring ten thousand bytes (a pack is 40 KB here), and no wait between attempts. */
  const quick = { stallMs: 300, minWindowBytes: 10_000, backoffMs: [5, 5, 5] };

  test('a download that stalls or crawls is dropped and asked for again on a fresh connection, so the pack still becomes ready; a refusal is final (a weak link, #1586)', async () => {
    const good = Buffer.from(`pack ${randomUUID()}`.repeat(1000));
    for (const bad of ['stall', 'crawl', 503] as const) {
      const entry = madeUp({ stall: 'stal', crawl: 'craw', 503: 'unav' }[bad], good);
      const server = await serving(good, [bad, 'serve']);
      try {
        const told: string[] = [];
        const progress: number[] = [];
        const started = Date.now();
        const path = await downloadPack(entry, filesDir, { ...quick, fetch: server.stub, log: (message) => told.push(message), progress: (done) => progress.push(done) });
        assert.equal(server.requests.length, 2, `${bad}: the second request got it`);
        assert.equal(path, await readyPack(entry, filesDir), `${bad}: ready`);
        assert.equal(await checkedPack(filesDir, entry.pack.name, entry.pack.sha256), path);
        assert.deepEqual(told, ['An OCR language pack download did not keep going; asking again'], String(bad));
        assert.deepEqual(progress, [0], `${bad}: the count went back to zero for the new attempt`);
        await server.requests[0]!.closed;  // the connection that stalled was dropped, not left open
        assert.ok(Date.now() - started < 8_000, `${bad}: recovered at once, not after minutes`);
      } finally { await server.stop(); }
    }

    // It does not ask for ever: four attempts, then the reason, and nothing is kept.
    const endless = madeUp('endl', good);
    const dead = await serving(good, ['stall', 'stall', 'stall', 'stall', 'stall']);
    try {
      await assert.rejects(downloadPack(endless, filesDir, { ...quick, fetch: dead.stub }), /only \d+ bytes came in/);
      assert.equal(dead.requests.length, 4);
      assert.equal(await readyPack(endless, filesDir), null);
    } finally { await dead.stop(); }

    // What the server said and what the bytes are are final: not asked again.
    for (const [plan, refused] of [[404, /answered 404/], ['forged', /sha256 is not the one in the release's manifest/]] as const) {
      const server = await serving(good, [plan, 'serve']);
      try {
        await assert.rejects(downloadPack(madeUp('fin', good), filesDir, { ...quick, fetch: server.stub }), refused);
        assert.equal(server.requests.length, 1, `${plan}: asked once`);
      } finally { await server.stop(); }
    }

    // The worker stopping ends the wait, whatever the connection does.
    const stopping = new AbortController();
    const hung = await serving(good, ['stall']);
    try {
      const pending = downloadPack(madeUp('stp', good), filesDir, { ...quick, stallMs: 60_000, fetch: hung.stub, signal: stopping.signal });
      await new Promise((resolve) => setTimeout(resolve, 150));
      stopping.abort();
      await assert.rejects(pending);
      assert.equal(hung.requests.length, 1);
    } finally { await hung.stop(); }
  });

  test('a release with a new hash: the old pack is read until the new one is in, then it goes; a damaged file is never read', async () => {
    const v1 = Buffer.from(`old ${randomUUID()}`.repeat(500));
    const v2 = Buffer.from(`new ${randomUUID()}`.repeat(500));
    const old = madeUp('rel', v1);
    await storePack(filesDir, old, v1);
    const next = madeUp('rel', v2);
    const oldPath = join(filesDir, OCR_PACKS_DIRECTORY, packFileName('rel', old.pack.sha256));
    assert.equal(await readyPack(next, filesDir), oldPath, 'the old file is used while the new one is not in');
    const newPath = await storePack(filesDir, next, v2);
    assert.equal(await readyPack(next, filesDir), newPath);
    assert.deepEqual((await readdir(join(filesDir, OCR_PACKS_DIRECTORY))).filter((name) => name.startsWith('rel.')), [packFileName('rel', next.pack.sha256)], 'the old one went');
    await writeFile(newPath, Buffer.from('damaged'));
    assert.equal(await readyPack(next, filesDir), null, 'a file whose bytes are not its name\'s hash is not read');
  });

  test('a pack that moved into the image is read from there and its download goes', async () => {
    const polish = catalogueLanguage('pl')!;
    await mkdir(join(filesDir, OCR_PACKS_DIRECTORY), { recursive: true });
    await writeFile(join(filesDir, OCR_PACKS_DIRECTORY, packFileName('pol', polish.pack.sha256)), Buffer.from('a download of an earlier release'));
    assert.deepEqual(await removeShippedDownloads(filesDir), ['pol']);
    assert.equal(await readyPack(polish, filesDir), join(SHIPPED_PACKS, 'pol.traineddata.gz'));
    assert.deepEqual((await readdir(join(filesDir, OCR_PACKS_DIRECTORY))).filter((name) => name.startsWith('pol.')), []);
  });

  test('./flux ocr-language add refuses a file that is not the manifest\'s pack, and an unknown language', async () => {
    const cli = (args: string[], input: Buffer) => new Promise<{ code: number; out: string }>((resolve) => {
      const child = execFile('node', ['apps/server/dist/languages/cli.js', ...args], { env: { ...process.env, FLUX_FILES_DIR: filesDir } }, (error, stdout, stderr) =>
        resolve({ code: error ? (error as { code?: number }).code ?? 1 : 0, out: `${stdout}${stderr}` }));
      child.stdin!.end(input);
    });
    const wrong = await cli(['add', 'vi'], Buffer.from('not a pack'));
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /That is not Vietnamese's pack of this release: it is 10 bytes, not the 531275 of the release's manifest\. Get it from https:\/\/raw\.githubusercontent\.com\/.*\/vie\.traineddata/);
    const unknown = await cli(['add', 'xx'], Buffer.from(''));
    assert.equal(unknown.code, 1);
    assert.match(unknown.out, /Flux has no language xx/);
    const shipped = await cli(['add', 'pol'], gunzipSync(await readFile(join(SHIPPED_PACKS, 'pol.traineddata.gz'))));
    assert.equal(shipped.code, 0, shipped.out);
    assert.match(shipped.out, /Polish is in Flux already; nothing to add/);
    assert.equal((await readdir(filesDir)).includes(OCR_PACKS_DIRECTORY) ? (await readdir(join(filesDir, OCR_PACKS_DIRECTORY))).filter((name) => name.startsWith('vie')).length : 0, 0);
  });
});
