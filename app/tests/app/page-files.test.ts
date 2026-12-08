import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { after, before, beforeEach, describe, test } from 'node:test';
import Fastify from 'fastify';
import { createFileUseCases } from '@flux/core';
import {
  docFileMarkdown, docFilesPath, filePath, PROJECT_EXPORT_JSON_SCHEMA, projectExportPath,
  type Doc, type DocFiles, type DocVersion, type PageFile, type ProjectExport, type SearchResponse,
} from '@flux/contracts';
import { diskFileStorage } from '../../apps/server/src/files/storage.js';
import { fileUnitOfWork } from '../../apps/server/src/files/adapters.js';
import { db, pool } from './support/db.js';
import type { ClientResponse } from './support/http.js';
import { createSealed, passphrase } from './support/encryption.js';
import { addMember, expectStatus, grant, person, project as createProject, removeFromSpace, workspace, type Person } from './support/people.js';
import { png } from './support/pictures.js';
import { startPiRuntime, type PiRuntime } from './support/pi-runtime.js';
import { assistantScene, result, text, type AssistantScene } from './support/assistant-scene.js';

// Pictures and files in a Wiki page (C-85, #1711). A page's file is stored with the page by someone who may edit it, through the limits and
// checks of every file, and published at once: it never expires while the page exists, it stays when the text no longer refers to it (History
// shows the old version with it), and it goes with the page. Anyone who reads the page's space reads it, checked on every request; search finds
// it as a file of the page; the whole-space export carries it; an agent reads, looks at and attaches one. All content here is synthetic.

const MiB = 1024 * 1024;
const filesDir = process.env.FLUX_TEST_FILES_DIR ?? '/data/files';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const headers = (who: Person, extra: Record<string, string> = {}) => ({ cookie: who.browser.cookieHeader(), origin: who.browser.defaultOrigin, ...extra });
const bytesOf = (who: Person, fileId: string, extra: Record<string, string> = {}) => fetch(new URL(filePath(fileId), who.browser.base), { headers: headers(who, extra) });
const json = <T>(response: ClientResponse, status: number, label?: string) => expectStatus(response, status, label) as T;

async function upload(who: Person, docId: string, bytes: Uint8Array, name: string, uploadId: string = randomUUID()) {
  const response = await fetch(new URL(`${docFilesPath(docId)}?uploadId=${uploadId}&name=${encodeURIComponent(name)}`, who.browser.base), {
    method: 'POST', headers: headers(who, { 'content-type': 'application/octet-stream' }), body: Buffer.from(bytes),
  });
  return { status: response.status, body: await response.json() as PageFile & { code?: string; error?: string } };
}
const page = async (who: Person, projectId: string, title: string, body = 'Opening notes for the front shelf.') =>
  json<Doc>(await who.browser.request('POST', `/api/v1/projects/${projectId}/docs`, { body: { title, body } }), 201, 'page');
const edit = async (who: Person, docId: string, version: number, body: string) =>
  json<Doc>(await who.browser.request('PATCH', `/api/v1/docs/${docId}`, { body: { body }, headers: { 'if-match': `"${version}"` } }), 200, 'edit');
const version = async (who: Person, docId: string, n: number) => json<DocVersion>(await who.browser.request('GET', `/api/v1/docs/${docId}/versions/${n}`), 200, `version ${n}`);
const pageFiles = (who: Person, docId: string, ids: string[]) => who.browser.request('GET', `${docFilesPath(docId)}?ids=${ids.join(',')}`);
const row = async (id: string) => (await pool.query(`SELECT doc_id, project_id, message_id, state, published_at, expires_at FROM project_files WHERE id = $1`, [id])).rows[0] as
  { doc_id: string | null; project_id: string; message_id: string | null; state: string; published_at: Date | null; expires_at: Date | null } | undefined;

describe('a Wiki page\'s pictures and files (C-85, #1711)', () => {
  let ada: Person, ben: Person, cyra: Person, lee: Person, gus: Person;
  let projectId: string, otherProjectId: string;
  let names: Map<string, string>;
  const who = (someone: Person) => names.get(someone.id) ?? someone.email;
  before(async () => {
    [ada, ben, cyra, lee, gus] = await Promise.all(['Ada Pages', 'Ben Pages', 'Cyra Pages', 'Lee Pages', 'Gus Pages'].map(person));
    names = new Map([[ada.id, 'Ada'], [ben.id, 'Ben'], [cyra.id, 'Cyra (outside the space)'], [lee.id, 'Lee'], [gus.id, 'Gus (a guest)']]);
    const ws = await workspace(ada, 'Page files');
    for (const other of [ben, cyra, lee]) await addMember(ada, ws.id, other, 'member');
    await addMember(ada, ws.id, gus, 'guest');
    projectId = (await createProject(ada, ws.id, 'Bakery shelves', 'restricted')).id;
    otherProjectId = (await createProject(ada, ws.id, 'Other shop', 'restricted')).id;
    for (const other of [ben, lee]) await grant(ada, projectId, other, 'contributor');
  });

  test('a page\'s file is published at once, never expires, and is read by the space\'s people only, checked on every request', async () => {
    const doc = await page(ada, projectId, 'Shelf layout');
    const photo = png(64, 40, { metadata: true });
    const stored = await upload(ben, doc.id, photo, 'front-shelf.png');
    assert.equal(stored.status, 201, JSON.stringify(stored.body));
    assert.deepEqual([stored.body.docId, stored.body.projectId, stored.body.name], [doc.id, projectId, 'front-shelf.png']);
    const saved = await row(stored.body.id);
    assert.ok(saved?.published_at, 'published the moment it is stored: never staged');
    assert.deepEqual([saved!.doc_id, saved!.message_id, saved!.state, saved!.expires_at], [doc.id, null, 'ready', null], 'no 7-day expiry');
    // The same upload again is the same file.
    const again = await upload(ben, doc.id, photo, 'front-shelf.png', stored.body.uploadId);
    assert.equal(again.body.id, stored.body.id);

    // In the space: every person reads it, before any text refers to it. Outside the space, or a guest not in it: nothing, as for no file.
    for (const reader of [ada, ben, lee]) assert.equal((await bytesOf(reader, stored.body.id)).status, 200, who(reader));
    for (const other of [cyra, gus]) {
      assert.equal((await bytesOf(other, stored.body.id)).status, 404, `${who(other)} reads nothing`);
      assert.equal((await pageFiles(other, doc.id, [stored.body.id])).status, 404, `${who(other)} learns nothing of the page`);
    }
    // Someone who cannot edit the page cannot upload to it (in Flux, whoever reads a space edits its pages, so they are the people outside it).
    for (const other of [cyra, gus]) {
      const refused = await upload(other, doc.id, Buffer.from('not theirs'), 'intruder.txt');
      assert.deepEqual([refused.status, refused.body.code], [404, 'DOC_NOT_FOUND'], who(other));
    }
    assert.equal((await upload(ada, randomUUID(), Buffer.from('x'), 'nowhere.txt')).status, 404, 'no such page');

    // A person removed from the space loses it on their next byte range.
    const range = await bytesOf(lee, stored.body.id, { range: 'bytes=0-15' });
    assert.equal(range.status, 206);
    await removeFromSpace(ada, projectId, lee);
    assert.equal((await bytesOf(lee, stored.body.id, { range: 'bytes=16-31' })).status, 404, 'removed: the next range is refused');

    // A page's file is the page's: it cannot be sent with a message as well.
    const conversation = json<{ id: string }>(await ada.browser.request('POST', `/api/v1/projects/${projectId}/conversations`,
      { body: { body: 'Shelf talk', clientMessageId: randomUUID() } }), 201);
    const borrowed = await ada.browser.request('POST', `/api/v1/conversations/${conversation.id}/messages`,
      { body: { body: 'Look', clientMessageId: randomUUID(), attachmentIds: [stored.body.id] } });
    assert.ok([400, 404].includes(borrowed.status), `${borrowed.status} ${borrowed.text}`);
    assert.equal((await row(stored.body.id))!.message_id, null);
  });

  test('the text refers to it exactly; dropping the reference keeps the file for History; deleting the page deletes it', async () => {
    const doc = await page(ada, projectId, 'Opening checklist');
    const photo = await upload(ada, doc.id, png(80, 60), 'oven-door.png');
    const manual = await upload(ada, doc.id, Buffer.from('%PDF-1.4\n% synthetic manual\n'), 'Alarm panel manual.txt');
    assert.equal(photo.status, 201, JSON.stringify(photo.body));
    assert.equal(manual.status, 201, JSON.stringify(manual.body));
    const picture = docFileMarkdown(photo.body, true, 'The oven door, closed [left]');
    const card = docFileMarkdown(manual.body, false);
    assert.equal(picture, `![The oven door, closed \\[left\\]](flux:file/${photo.body.id})`);
    assert.equal(card, `[Alarm panel manual.txt](flux:file/${manual.body.id})`);
    const body = `Open at 7:00.\n\n${picture}\n\n${card}\n\nThe code is in [the manual](flux:file/${manual.body.id}).\n\nAnd [a file elsewhere](flux:file/${randomUUID()}).`;
    const withFiles = await edit(ben, doc.id, 1, body);
    assert.equal(withFiles.body, body, 'the stored Markdown is exactly the reference');
    assert.deepEqual(withFiles.files.map((file) => file.id).sort(), [photo.body.id, manual.body.id].sort(), 'only files of the space resolve');
    assert.match(withFiles.html, new RegExp(`<span class="doc-file doc-file--picture" data-file-id="${photo.body.id}">The oven door, closed \\[left\\]</span>`));
    assert.match(withFiles.html, new RegExp(`<p><span class="doc-file doc-file--card" data-file-id="${manual.body.id}">Alarm panel manual.txt</span></p>`));
    assert.match(withFiles.html, new RegExp(`The code is in <span class="doc-file doc-file--link" data-file-id="${manual.body.id}">the manual</span>\\.`));
    assert.doesNotMatch(withFiles.html, /<img|flux:file/, 'never an image element or the address itself');
    // GET docFilesPath answers which references are files of the space now.
    const answered = json<DocFiles>(await pageFiles(ada, doc.id, [photo.body.id, randomUUID()]), 200);
    assert.deepEqual(answered.items.map((file) => file.id), [photo.body.id]);
    assert.equal((await pageFiles(ada, doc.id, ['not-an-id'])).status, 400);

    // The page's search text holds the caption and the name, never the address.
    const searched = (await pool.query(`SELECT body FROM search_documents WHERE doc_key = $1`, [`material:${doc.id}:2`])).rows[0] as { body: string };
    assert.match(searched.body, /The oven door, closed/);
    assert.match(searched.body, /Alarm panel manual\.txt/);
    assert.doesNotMatch(searched.body, /flux:file/);

    // The reference goes; the file stays, and History's version 2 still shows the picture.
    const without = await edit(ada, doc.id, 2, 'Open at 7:00.');
    assert.deepEqual(without.files, []);
    assert.equal((await bytesOf(ben, photo.body.id)).status, 200, 'the file stays with the page');
    const old = await version(ben, doc.id, 2);
    assert.deepEqual(old.files.map((file) => file.id).sort(), [photo.body.id, manual.body.id].sort(), 'an old version shows its picture');
    const restored = await edit(ada, doc.id, 3, old.body);
    assert.deepEqual(restored.files.map((file) => file.id).sort(), [photo.body.id, manual.body.id].sort(), 'restoring the old text restores the picture');

    // The cleanup of unsent files leaves a page's files alone, however old they are.
    await pool.query(`UPDATE project_files SET created_at = now() - interval '30 days', ready_at = now() - interval '30 days' WHERE doc_id = $1`, [doc.id]);
    await createFileUseCases(fileUnitOfWork(db), await diskFileStorage(filesDir)).cleanup();
    assert.equal((await bytesOf(ben, photo.body.id)).status, 200, 'not expired after 30 days');

    // Deleting the page deletes its files: gone for everyone, their bytes queued for removal.
    expectStatus(await ada.browser.request('DELETE', `/api/v1/docs/${doc.id}`, { headers: { 'if-match': `"${restored.version}"` } }), 204);
    for (const id of [photo.body.id, manual.body.id]) {
      assert.equal(await row(id), undefined, 'the row goes with its page');
      assert.equal((await pool.query(`SELECT 1 FROM file_garbage WHERE id = $1`, [id])).rows.length, 1, 'its bytes are queued for removal');
      assert.equal((await bytesOf(ada, id)).status, 404);
      assert.equal((await pool.query(`SELECT 1 FROM search_documents WHERE kind = 'file' AND object_id = $1`, [id])).rows.length, 0, 'not found any more');
    }
  });

  test('a page refers only to files of its own space; another space\'s file is “not available” there', async () => {
    const here = await page(ada, projectId, 'Here');
    const there = await page(ada, otherProjectId, 'There');
    const elsewhere = await upload(ada, there.id, png(20, 20), 'elsewhere.png');
    const shown = await edit(ada, here.id, 1, docFileMarkdown(elsewhere.body, true, 'Not ours'));
    assert.deepEqual(shown.files, [], 'a file of another space does not resolve');
    assert.deepEqual(json<DocFiles>(await pageFiles(ada, here.id, [elsewhere.body.id]), 200).items, []);
    // A file of another page of the same space does: its readers are the same.
    const sibling = await page(ada, projectId, 'Sibling');
    const shared = await upload(ada, sibling.id, png(20, 20), 'shared.png');
    assert.deepEqual((await edit(ada, here.id, 2, docFileMarkdown(shared.body, true))).files.map((file) => file.id), [shared.body.id]);
  });

  test('the limits and checks of every file: the operator\'s cap in the words, an unreadable picture refused, an empty file refused', async () => {
    const doc = await page(ada, projectId, 'Limits');
    const big = await upload(ada, doc.id, Buffer.alloc(8 * MiB + 1, 1), 'big.bin');
    assert.deepEqual([big.status, big.body.code], [413, 'FILE_TOO_LARGE']);
    assert.match(big.body.error ?? '', /8 MB/, 'the operator\'s number (FLUX_FILE_MAX_MIB=8 on the test stack)');
    const damaged = await upload(ada, doc.id, png(48, 32).subarray(0, 40), 'damaged.png');
    assert.deepEqual([damaged.status, damaged.body.code], [400, 'UNREADABLE_PICTURE']);
    const stripped = await upload(ada, doc.id, png(48, 32, { metadata: true }), 'camera.png');
    const served = Buffer.from(await (await bytesOf(ada, stripped.body.id)).arrayBuffer());
    assert.ok(!served.includes(Buffer.from('tEXt')), 'what a camera wrote in the picture is not kept');
    assert.equal((await upload(ada, doc.id, Buffer.alloc(0), 'empty.txt')).status, 400);
    assert.equal((await upload(ada, doc.id, Buffer.from('x'), '../escape')).status, 400);
    const wrongType = await ada.browser.request('POST', `${docFilesPath(doc.id)}?uploadId=${randomUUID()}&name=a.txt`, { body: { text: 'json' } });
    assert.deepEqual([wrongType.status, (wrongType.json as { code?: string }).code], [400, 'INVALID_FILE_CONTENT_TYPE']);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM project_files WHERE doc_id = $1 AND state = 'ready'`, [doc.id])).rows[0].n, 1, 'only the good picture is kept');
  });

  test('search finds a page\'s file as a file of the page', async () => {
    const doc = await page(ada, projectId, 'Suppliers');
    const word = `flourmill${randomUUID().slice(0, 6)}`;
    const stored = await upload(ben, doc.id, Buffer.from('Delivery days: Tuesday and Friday.'), `${word}-terms.txt`);
    const indexed = (await pool.query(`SELECT audience_key, project_id, parent_id FROM search_documents WHERE kind = 'file' AND object_id = $1`, [stored.body.id])).rows as
      { audience_key: string; project_id: string; parent_id: string }[];
    assert.ok(indexed.length >= 1, 'its name is found from the moment it is stored');
    for (const found of indexed) assert.deepEqual([found.audience_key, found.project_id, found.parent_id], [`project:${projectId}`, projectId, doc.id]);
    const answer = json<SearchResponse>(await ada.browser.request('GET', `/api/v1/search?${new URLSearchParams({ q: word })}`), 200);
    const hit = answer.items.find((item) => item.kind === 'file');
    assert.ok(hit, JSON.stringify(answer.items));
    assert.deepEqual(hit.target, { type: 'page_file', projectId, docId: doc.id, fileId: stored.body.id });
    const outside = json<SearchResponse>(await cyra.browser.request('GET', `/api/v1/search?${new URLSearchParams({ q: word })}`), 200);
    assert.deepEqual(outside.items.filter((item) => item.kind === 'file'), [], 'not for someone outside the space');
  });

  test('the whole-space export carries the page\'s files with their page, verified by the manifest', async () => {
    const doc = await page(ada, projectId, 'Export me');
    const photo = png(30, 30);
    const stored = await upload(ada, doc.id, photo, 'shelf.png');
    await edit(ada, doc.id, 1, `Before.\n\n${docFileMarkdown(stored.body, true, 'Shelf')}`);
    const data = json<ProjectExport>(await ada.browser.request('GET', projectExportPath(projectId)), 200);
    const entry = (data.files ?? []).find((file) => file.id === stored.body.id);
    assert.deepEqual(entry && { docId: entry.docId, path: entry.path, sha256: entry.sha256, messageId: entry.messageId },
      { docId: doc.id, path: `files/${stored.body.id}`, sha256: stored.body.sha256, messageId: undefined });
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false, allErrors: true } } });
    app.post('/validate', { schema: { body: PROJECT_EXPORT_JSON_SCHEMA } }, async () => ({ ok: true }));
    await app.ready();
    const checked = await app.inject({ method: 'POST', url: '/validate', payload: data as object });
    assert.equal(checked.statusCode, 200, checked.body);
    await app.close();
    const response = await fetch(new URL(`${projectExportPath(projectId)}?format=bundle`, ada.browser.base), { headers: headers(ada) });
    assert.equal(response.status, 200);
    const files = untar(gunzipSync(Buffer.from(await response.arrayBuffer())));
    const root = [...files.keys()][0]!.split('/')[0]!;
    assert.equal(digest(files.get(`${root}/files/${stored.body.id}`)!), stored.body.sha256, 'the exact stored bytes');
    assert.match(files.get(`${root}/docs/${doc.id}.md`)!.toString('utf8'), new RegExp(`!\\[Shelf\\]\\(flux:file/${stored.body.id}\\)`), 'the page keeps its reference');
  });

  test('an encrypted space\'s page file follows F-030: its name sealed at rest, read in the clear by the space\'s people', async () => {
    const sealed = await createSealed(ada, 'Sealed shelves', passphrase());
    const space = json<{ id: string }>(await ada.browser.request('POST', `/api/v1/workspaces/${sealed.workspace.id}/projects`, { body: { name: 'Sealed bakery', visibility: 'workspace' } }), 201);
    const doc = await page(ada, space.id, 'Sealed page', 'Sealed text.');
    const bytes = Buffer.from('Sealed delivery terms.');
    const stored = await upload(ada, doc.id, bytes, 'sealed-terms.txt');
    assert.equal(stored.status, 201, JSON.stringify(stored.body));
    const atRest = (await pool.query(`SELECT flux_is_sealed(name) AS name, flux_is_sealed(sha256) AS sha FROM project_files WHERE id = $1`, [stored.body.id])).rows[0];
    assert.deepEqual(atRest, { name: true, sha: true });
    assert.deepEqual(Buffer.from(await (await bytesOf(ada, stored.body.id)).arrayBuffer()), bytes);
    const shown = await edit(ada, doc.id, 1, docFileMarkdown(stored.body, false));
    assert.deepEqual(shown.files.map((file) => file.name), ['sealed-terms.txt']);
    assert.equal((await pool.query(`SELECT 1 FROM file_text_jobs WHERE file_id = $1`, [stored.body.id])).rows.length, 0, 'no plain text job in a sealed space');
  });
});

describe('an agent and a page\'s files (C-85 (6))', () => {
  let scene: AssistantScene;
  let pi: PiRuntime;
  before(async () => { pi = await startPiRuntime(); scene = await assistantScene('pagefiles', { pi }); });
  beforeEach(async () => { await scene.reset(); });
  after(async () => { await pi.close(); });

  test('a run attaches a file to a page, reads a page\'s file and looks at a page\'s picture; a page of another space is refused', async () => {
    const doc = await scene.doc(scene.owner, 'Lamp wiring');
    const run = await scene.liveRun(undefined, 'put the wiring notes on the page');
    const attached = await run.call('flux_attach_file', { name: 'wiring.md', content: '# Wiring\n\nRed to 5 V.\n', docId: doc.id });
    assert.equal(result(attached.message)?.isError, undefined, text(attached.message));
    const fileId = (await pool.query(`SELECT id FROM project_files WHERE doc_id = $1 AND name = 'wiring.md'`, [doc.id])).rows[0]?.id as string | undefined;
    assert.ok(fileId, 'stored with the page');
    assert.match(text(attached.message), new RegExp(`\\[wiring\\.md\\]\\(flux:file/${fileId}\\)`), 'the run is told the Markdown to write');
    const stored = await row(fileId);
    assert.ok(stored?.published_at);
    assert.deepEqual([stored!.doc_id, stored!.expires_at, stored!.message_id], [doc.id, null, null]);
    assert.equal((await bytesOf(scene.peer, fileId)).status, 200, 'the space\'s people read it at once');
    assert.equal((await bytesOf(scene.stranger, fileId)).status, 404);

    const read = await run.raw('tools/call', { name: 'flux_read_file', arguments: { fileId } });
    assert.equal(result(read.message)?.isError, undefined, text(read.message));
    assert.match(text(read.message), new RegExp(doc.id), 'the file is read as the page\'s');

    const picture = await upload(scene.owner, doc.id, png(96, 64), 'lamp.png');
    assert.equal(picture.status, 201, JSON.stringify(picture.body));
    const seen = await run.raw('tools/call', { name: 'flux_view_image', arguments: { fileId: picture.body.id } });
    assert.equal(result(seen.message)?.isError, undefined, text(seen.message));
    assert.ok((result(seen.message)?.content as { type: string }[] | undefined)?.some((part) => part.type === 'image'), 'the picture itself');

    // A page of a space the run's owner is not in.
    const otherSpace = await createProject(scene.lead, scene.ws.id, 'Lead only', 'restricted');
    const elsewhere = json<Doc>(await scene.lead.browser.request('POST', `/api/v1/projects/${otherSpace.id}/docs`, { body: { title: 'Not theirs', body: 'x' } }), 201).id;
    const refused = await run.call('flux_attach_file', { name: 'x.txt', content: 'x', docId: elsewhere });
    assert.equal(result(refused.message)?.isError, true, text(refused.message));
    assert.equal((await pool.query(`SELECT 1 FROM project_files WHERE doc_id = $1 AND name = 'x.txt'`, [elsewhere])).rows.length, 0);
  });
});

/** Reads a ustar archive: path → content (as export.test.ts). */
function untar(archive: Buffer) {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) => block.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const name = field(0, 100);
    const prefix = field(345, 155);
    const size = parseInt(field(124, 12).trim(), 8);
    files.set(prefix ? `${prefix}/${name}` : name, archive.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
