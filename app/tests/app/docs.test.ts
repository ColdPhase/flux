import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { DomainError, type Principal } from '@flux/core';
import type { Agent, Conversation, Decision, Doc, DocPreview, DocSummary, DocVersion, DocVersionSummary, MaterialVersion, Page, Project, ProjectExport, Workspace, WorkItem } from '@flux/contracts';
import { docUseCases } from '../../apps/server/src/docs/adapters.js';
import { db, pool } from './support/db.js';
import { oldMap } from './support/old-map.js';
import type { ClientResponse } from './support/http.js';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';
import { StreamClient } from './support/stream.js';

// Project docs and wiki (issue #112): two people plus a viewer and an outsider; immutable
// versions with author, time and reason; If-Match conflicts and idempotent retries; links and
// backlinks to work, decisions, messages, sketches and other docs; "Add to docs" from
// a decision; sanitized Markdown; events and the workspace list filter.

const post = (someone: Person, path: string, body: unknown, headers?: Record<string, string>) => someone.browser.request('POST', path, { body, headers });
const patch = (someone: Person, path: string, body: unknown, headers?: Record<string, string>) => someone.browser.request('PATCH', path, { body, headers });
const get = (someone: Person, path: string) => someone.browser.request('GET', path);
const json = <T>(response: ClientResponse, status: number, label?: string) => expectStatus(response, status, label) as T;
const code = (response: ClientResponse) => (response.json as { code?: string }).code;
const ifMatch = (version: number) => ({ 'if-match': `"${version}"` });

describe('project docs with immutable versions, links and backlinks', () => {
  let owner: Person;
  let partner: Person;
  let viewer: Person;
  let outsider: Person;
  let ws: Workspace;
  let lamp: Project;
  let other: Project;
  let conversation: Conversation;

  before(async () => {
    [owner, partner, viewer, outsider] = await Promise.all(['docs-owner', 'docs-partner', 'docs-viewer', 'docs-outsider'].map(person));
    ws = await workspace(owner, 'Docs space');
    for (const someone of [partner, viewer, outsider]) await addMember(owner, ws.id, someone, 'member');
    lamp = await createProject(owner, ws.id, 'Gesture lamp', 'restricted');
    other = await createProject(owner, ws.id, 'Other project', 'restricted');
    await grant(owner, lamp.id, partner, 'contributor');
    await grant(owner, lamp.id, viewer, 'contributor');
    conversation = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`,
      { body: 'The PIR sensor misses slow hand movements.', clientMessageId: randomUUID() }), 201);
  });

  test('a line written on its own line reads on its own line in every saved version (round 15 new P3-e)', async () => {
    const doc = json<Doc>(await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Opening checklist', body: 'Turn on oven 1 and oven 2.\nPut the bread on the shelves.\n' }), 201);
    assert.match(doc.html, /^<p>Turn on oven 1 and oven 2\.<br ?\/?>\n?Put the bread on the shelves\.<\/p>\n$/);
  });

  test('a doc keeps immutable versions with author, time and reason; old citations stay', async () => {
    const created = await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'How the lamp senses gestures', body: 'We use a **PIR** sensor.' });
    const doc = json<Doc>(created, 201);
    assert.equal(created.headers.get('etag'), '"1"');
    assert.deepEqual([doc.version, doc.reason, doc.author.id, doc.author.name], [1, 'Started the page', owner.id, 'docs-owner']);
    assert.ok(!('state' in doc), 'a page has no Draft or Published state');
    assert.deepEqual(doc.audience, { kind: 'project', projectId: lamp.id });
    assert.equal(doc.html, '<p>We use a <strong>PIR</strong> sensor.</p>\n');

    // A message cites version 1 through the #36 material citation.
    const citing = json<{ source: { materialId: string; version: number } }>(await post(partner, `/api/v1/conversations/${conversation.id}/messages`,
      { body: 'See the sensing doc.', clientMessageId: randomUUID(), source: { materialId: doc.id, version: 1 } }), 201);
    assert.deepEqual(citing.source, { materialId: doc.id, version: 1 });

    assert.equal((await patch(partner, `/api/v1/docs/${doc.id}`, { body: 'We use a **ToF** sensor.' })).status, 428);
    const edited = json<Doc>(await patch(partner, `/api/v1/docs/${doc.id}`, { body: 'We use a **ToF** sensor.' }, ifMatch(1)), 200);
    assert.deepEqual([edited.version, edited.reason, edited.author.id], [2, 'Edited the text', partner.id]);
    const renamed = json<Doc>(await patch(owner, `/api/v1/docs/${doc.id}`, { title: 'Gesture sensing' }, ifMatch(2)), 200);
    assert.deepEqual([renamed.version, renamed.reason, renamed.title], [3, 'Renamed to “Gesture sensing”', 'Gesture sensing']);
    const same = json<Doc>(await patch(owner, `/api/v1/docs/${doc.id}`, { title: 'Gesture sensing' }, ifMatch(3)), 200);
    assert.equal(same.version, 3, 'saving without a change makes no version');

    const first = json<DocVersion>(await get(viewer, `/api/v1/docs/${doc.id}/versions/1`), 200);
    assert.deepEqual([first.title, first.body, first.author.id], ['How the lamp senses gestures', 'We use a **PIR** sensor.', owner.id]);
    const cited = json<MaterialVersion>(await get(viewer, `/api/v1/materials/${doc.id}/versions/1`), 200);
    assert.equal(cited.body, 'We use a **PIR** sensor.', 'the citation still reads what was cited');
    const history = json<Page<DocVersionSummary>>(await get(viewer, `/api/v1/docs/${doc.id}/versions`), 200);
    assert.deepEqual(history.items.map((item) => [item.version, item.reason, item.author.name]),
      [[3, 'Renamed to “Gesture sensing”', 'docs-owner'], [2, 'Edited the text', 'docs-partner'], [1, 'Started the page', 'docs-owner']]);
    assert.ok(history.items.every((item) => !Number.isNaN(Date.parse(item.createdAt))));
    assert.equal((await get(viewer, `/api/v1/docs/${doc.id}/versions/9`)).status, 404);

    // The database refuses to rewrite a version, even outside the API.
    await assert.rejects(pool.query("UPDATE project_material_versions SET body = 'rewritten' WHERE material_id = $1 AND version = 1", [doc.id]), /immutable/);
  });

  test('a page that was a saved source keeps its link: shown with every version, kept by each save, in its export (#1508)', async () => {
    // A v0.2.1 saved source after migration 0107: a page whose versions carry the link it was saved with. No API writes a link, so the
    // row is written as v0.2.1's saved-source command wrote it, then read and edited as a page.
    const page = json<Doc>(await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'VL53L5CX datasheet', body: 'Range 4 m' }), 201);
    assert.equal(page.url, null, 'a page made in the Wiki has no link');
    await pool.query(`INSERT INTO project_material_versions (workspace_id, project_id, material_id, version, title, body, url, author_id)
      SELECT workspace_id, project_id, material_id, 2, title, 'Range 4 m, 8x8 zones', 'https://example.com/vl53l5cx', author_id
      FROM project_material_versions WHERE material_id = $1 AND version = 1`, [page.id]);
    await pool.query('UPDATE project_materials SET current_version = 2 WHERE id = $1', [page.id]);
    const read = json<Doc>(await get(viewer, `/api/v1/docs/${page.id}`), 200);
    assert.deepEqual([read.version, read.body, read.url], [2, 'Range 4 m, 8x8 zones', 'https://example.com/vl53l5cx']);
    const edited = json<Doc>(await patch(owner, `/api/v1/docs/${page.id}`, { body: 'Range 4 m, 8x8 zones, 60 Hz' }, ifMatch(2)), 200);
    assert.deepEqual([edited.version, edited.url], [3, 'https://example.com/vl53l5cx'], 'the next version keeps the link nobody can edit');
    assert.equal(json<DocVersion>(await get(viewer, `/api/v1/docs/${page.id}/versions/1`), 200).url, null, 'an earlier version keeps its own');
    assert.equal(json<MaterialVersion>(await get(viewer, `/api/v1/materials/${page.id}/versions/3`), 200).url, 'https://example.com/vl53l5cx');
    const exported = json<ProjectExport>(await get(owner, `/api/v1/projects/${lamp.id}/export`), 200);
    assert.deepEqual(exported.docs.find((item) => item.id === page.id)!.versions.map((version) => version.url),
      [null, 'https://example.com/vl53l5cx', 'https://example.com/vl53l5cx']);
    assert.equal('materials' in exported, false, 'the export has one list of pages');
  });

  test('a person never types a version\'s reason or state; the server words a cause it has checked (#942)', async () => {
    const docs = `/api/v1/projects/${lamp.id}/docs`;
    // `state` and `reason` are not fields any more: like any unknown field they are dropped, and the server writes the reason.
    const plain = json<Doc>(await post(owner, docs, { title: 'Plain page', state: 'published', reason: 'Because I said so' }), 201);
    assert.deepEqual([plain.reason, 'state' in plain], ['Started the page', false]);
    for (const body of [{ title: 'Page', cause: { kind: 'restore', version: 1 } }, { title: 'Page', cause: { kind: 'import' } },
      { title: 'Page', cause: { kind: 'import', fileName: '' } }, { title: 'Page', cause: { kind: 'import', fileName: 'x'.repeat(201) } }, { title: 'Page', cause: 'Restored version 1' }]) {
      assert.equal((await post(owner, docs, body)).status, 400, JSON.stringify(body));
    }
    const doc = json<Doc>(await post(owner, docs, { title: 'Imported page', body: 'From a file', cause: { kind: 'import', fileName: 'notes.md' } }), 201);
    assert.equal(doc.reason, 'Imported from notes.md');
    const at = (path: string) => `/api/v1/docs/${doc.id}${path}`;

    assert.equal(json<Doc>(await patch(partner, at(''), { body: 'Second text', reason: 'Because I said so', state: 'draft' }, ifMatch(1)), 200).reason, 'Edited the text');
    const restored = json<Doc>(await patch(owner, at(''), { body: 'From a file', cause: { kind: 'restore', version: 1 } }, ifMatch(2)), 200);
    assert.deepEqual([restored.version, restored.reason], [3, 'Restored version 1']);
    json<Doc>(await patch(partner, at(''), { body: 'Partner text' }, ifMatch(3)), 200);
    // Keeping one's own text names the version it really replaces and who wrote it, whichever version the request names (#1021):
    // version 4 is the partner's, though the request says version 2.
    const kept = json<Doc>(await patch(owner, at(''), { body: 'Owner text', cause: { kind: 'keep_mine', version: 2 } }, ifMatch(4)), 200);
    assert.equal(kept.reason, 'In place of docs-partner’s version 4');
    // Over one's own newest version nobody's is replaced, though the request names the partner's version 2: the change describes itself.
    assert.equal(json<Doc>(await patch(owner, at(''), { body: 'Owner text again', cause: { kind: 'keep_mine', version: 2 } }, ifMatch(5)), 200).reason, 'Edited the text');
    // Saved on leaving the page, which is at version 6, though the request says version 1.
    const left = json<Doc>(await patch(owner, at(''), { body: 'Left text', cause: { kind: 'page_left', version: 1 } }, ifMatch(6)), 200);
    assert.deepEqual([left.version, left.reason], [7, 'Saved as the page was left, in place of version 6']);
    // A restore that saves text no version ever had is no restore.
    const never = json<Doc>(await patch(owner, at(''), { body: 'Never saved', cause: { kind: 'restore', version: 1 } }, ifMatch(7)), 200);
    assert.deepEqual([never.version, never.reason], [8, 'Edited the text']);
    // Nor is the text of version 1 under another title: the title is part of the version.
    assert.equal(json<Doc>(await patch(owner, at(''), { title: 'Renamed page' }, ifMatch(8)), 200).reason, 'Renamed to “Renamed page”');
    const retitled = json<Doc>(await patch(owner, at(''), { body: 'From a file', cause: { kind: 'restore', version: 1 } }, ifMatch(9)), 200);
    assert.deepEqual([retitled.version, retitled.title, retitled.reason], [10, 'Renamed page', 'Edited the text']);
    // Title and text both version 1's: the restore.
    const again = json<Doc>(await patch(owner, at(''), { title: 'Imported page', body: 'From a file', cause: { kind: 'restore', version: 1 } }, ifMatch(10)), 200);
    assert.deepEqual([again.version, again.reason], [11, 'Restored version 1']);
    // A cause does not make a version of text that is already the page.
    assert.equal(json<Doc>(await patch(owner, at(''), { body: 'From a file', cause: { kind: 'restore', version: 1 } }, ifMatch(11)), 200).version, 11);

    for (const [body, label] of [[{ body: 'x', cause: { kind: 'restore', version: 99 } }, 'a version the page does not have'],
      [{ body: 'x', cause: { kind: 'keep_mine', version: 12 } }, 'a version that is not there yet'],
      [{ body: 'x', cause: { kind: 'page_left', version: 12 } }, 'a version that is not there yet on leaving'],
      [{ body: 'x', cause: { kind: 'restore', version: 0 } }, 'version 0'], [{ body: 'x', cause: { kind: 'import', fileName: 'notes.md' } }, 'an import on a save'],
      [{ body: 'x', cause: { kind: 'published' } }, 'a kind that is not one'], [{ cause: { kind: 'restore', version: 1 } }, 'a cause alone']] as const) {
      assert.equal((await patch(owner, at(''), body, ifMatch(11))).status, 400, label);
    }
    const history = json<Page<DocVersionSummary>>(await get(viewer, at('/versions')), 200);
    assert.deepEqual(history.items.map((item) => item.reason), ['Restored version 1', 'Edited the text', 'Renamed to “Renamed page”', 'Edited the text',
      'Saved as the page was left, in place of version 6', 'Edited the text', 'In place of docs-partner’s version 4', 'Edited the text', 'Restored version 1', 'Edited the text',
      'Imported from notes.md']);
    assert.ok(history.items.every((item) => !('state' in item)));

    // An import's file name is the last part of the name, on one line, and short (#1021): a long or odd name does not fill the reason.
    const named = async (fileName: string) => json<Doc>(await post(owner, docs, { title: 'From a file', body: 'x', cause: { kind: 'import', fileName } }), 201).reason;
    assert.equal(await named('C:\\Users\\Ada\\notes.md'), 'Imported from notes.md');
    assert.equal(await named('../../etc/passwd'), 'Imported from passwd');
    assert.equal(await named('  a\u202Eb\n\tc.md  '), 'Imported from ab c.md');
    const long = await named(`${'Lamp review '.repeat(14)}.md`);
    assert.ok(long.startsWith('Imported from Lamp review') && long.endsWith('….md') && long.length <= 'Imported from '.length + 60, long);
  });

  test('access follows the project: members read, outsiders see nothing, agents read but do not write', async () => {
    const doc = json<Doc>(await post(partner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Wiring notes' }), 201);
    assert.equal(json<Doc>(await get(viewer, `/api/v1/docs/${doc.id}`), 200).title, 'Wiring notes');
    const hidden = await get(outsider, `/api/v1/docs/${doc.id}`);
    const missing = await get(outsider, `/api/v1/docs/${randomUUID()}`);
    assert.deepEqual([hidden.status, code(hidden), missing.status, code(missing)], [404, 'DOC_NOT_FOUND', 404, 'DOC_NOT_FOUND']);
    assert.equal((await get(outsider, `/api/v1/docs/${doc.id}/versions`)).status, 404);
    assert.equal((await get(outsider, `/api/v1/docs/${doc.id}/versions/1`)).status, 404);
    assert.equal((await get(outsider, `/api/v1/projects/${lamp.id}/docs`)).status, 404);
    assert.equal((await patch(outsider, `/api/v1/docs/${doc.id}`, { body: 'x' }, ifMatch(1))).status, 404);
    assert.equal((await post(outsider, `/api/v1/projects/${lamp.id}/docs/preview`, { body: 'x' })).status, 404);

    const agent = json<Agent>(await post(owner, `/api/v1/workspaces/${ws.id}/agents`, { name: 'Doc reader', owner: 'self' }), 201);
    const helper: Principal = { kind: 'agent', id: agent.id };
    assert.equal((await docUseCases(db).getDoc(helper, doc.id)).title, 'Wiring notes');
    await assert.rejects(docUseCases(db).updateDoc(helper, doc.id, { body: 'agent text' }, 1), (error: unknown) => error instanceof DomainError && error.code === 'DOC_NEEDS_PERSON');
    await assert.rejects(docUseCases(db).getDoc({ kind: 'agent', id: randomUUID() }, doc.id), (error: unknown) => error instanceof DomainError && error.code === 'DOC_NOT_FOUND');
  });

  test('concurrent edits: one wins, the other gets 409 with the latest version; retries are idempotent', async () => {
    const doc = json<Doc>(await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Build log', body: 'Day 1' }), 201);
    const race = await Promise.all([
      patch(owner, `/api/v1/docs/${doc.id}`, { body: 'Day 1\nDay 2 (Ada)' }, ifMatch(1)),
      patch(partner, `/api/v1/docs/${doc.id}`, { body: 'Day 1\nDay 2 (Jonas)' }, ifMatch(1)),
    ]);
    assert.deepEqual(race.map((response) => response.status).sort(), [200, 409]);
    const lost = race.find((response) => response.status === 409)!;
    const conflict = lost.json as { code: string; currentVersion: number; current: Doc };
    const winner = (race.find((response) => response.status === 200)!.json as Doc);
    assert.deepEqual([conflict.code, conflict.currentVersion, conflict.current.body], ['VERSION_CONFLICT', 2, winner.body]);
    const versions = await pool.query('SELECT count(*)::int AS n FROM project_material_versions WHERE material_id = $1', [doc.id]);
    assert.equal(versions.rows[0].n, 2, 'nothing was overwritten silently');

    const key = randomUUID();
    const change = { body: 'Day 1\nDay 2\nDay 3' };
    const firstTry = await patch(owner, `/api/v1/docs/${doc.id}`, change, { ...ifMatch(2), 'idempotency-key': key });
    const retry = await patch(owner, `/api/v1/docs/${doc.id}`, change, { ...ifMatch(2), 'idempotency-key': key });
    assert.deepEqual([firstTry.status, retry.status, retry.headers.get('idempotent-replayed'), (retry.json as Doc).version], [200, 200, 'true', 3]);
    assert.equal(retry.headers.get('etag'), '"3"');
    const createKey = randomUUID();
    const a = await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Once' }, { 'idempotency-key': createKey });
    const b = await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Once' }, { 'idempotency-key': createKey });
    assert.equal((a.json as Doc).id, (b.json as Doc).id);
    const rows = await pool.query("SELECT count(*)::int AS n FROM project_material_versions WHERE project_id = $1 AND title = 'Once'", [lamp.id]);
    assert.equal(rows.rows[0].n, 1);
  });

  test('links reach work, decisions, messages and docs; a kept map is its words; backlinks are visible; other projects never leak', async () => {
    const work = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, { title: 'Test the ToF sensor' }), 201);
    const decision = json<Decision>(await post(owner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Use ToF for gestures' }), 201);
    // Maps kept from before C-75 (#1688): a page may still name one, and it reads as its words with nothing to open.
    const sketch = await oldMap({ workspaceId: ws.id, userId: owner.id, title: 'Sensor options', projectId: lamp.id });
    const privateSketch = await oldMap({ workspaceId: ws.id, userId: owner.id, title: 'Secret plan' });
    const message = conversation.messages[0]!;
    const target = json<Doc>(await post(partner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Sensor comparison' }), 201);
    const foreignDoc = json<Doc>(await post(owner, `/api/v1/projects/${other.id}/docs`, { title: 'Hidden elsewhere' }), 201);
    const body = [
      `Plan: [the test](flux:work/${work.id}), [rule](flux:decision/${decision.id}).`,
      `From [the chat](flux:message/${message.id}), see [options](flux:sketch/${sketch.id}) and [comparison](flux:doc/${target.id}).`,
      `Not linkable: [private](flux:sketch/${privateSketch.id}), [elsewhere](flux:doc/${foreignDoc.id}), [gone](flux:work/${randomUUID()}).`,
      '`[code](flux:doc/' + target.id + ')` is only code.',
    ].join('\n\n');
    const doc = json<Doc>(await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Sensing plan', body }), 201);

    const mentions = doc.links.filter((link) => link.role === 'mentions').map((link) => `${link.to.type}:${link.toTitle}`).sort();
    assert.deepEqual(mentions, ['decision:Use ToF for gestures', 'doc:Sensor comparison', `message:${message.body}`, 'work:Test the ToF sensor']);
    assert.equal(doc.mentions.filter((item) => item.path === null).length, 4);
    const kept = doc.mentions.find((item) => item.type === 'sketch' && item.id === sketch.id);
    assert.equal(kept?.title, 'Sensor options'); assert.equal(kept?.path, null);
    assert.ok(doc.html.includes('<span class="doc-ref doc-ref--missing">options</span>'), 'the kept map is its words, with no link');
    // A decision's reference opens it where it opens from everywhere: over its space's conversation (contracts `decisionAppPath`).
    assert.equal(doc.mentions.find((item) => item.type === 'decision')?.path, `/projects/${lamp.id}?open=decision:${decision.id}`);
    assert.ok(!doc.html.includes('Secret plan') && !doc.html.includes('Hidden elsewhere'), 'nothing of other audiences is shown');
    assert.ok(doc.html.includes(`href="/projects/${lamp.id}/conversations/${conversation.id}#message-${message.id}"`));
    assert.ok(doc.html.includes(`href="/projects/${lamp.id}/docs/${target.id}" class="doc-ref" data-ref-type="doc"`));
    assert.ok(doc.html.includes('<span class="doc-ref doc-ref--missing">private</span>'));
    assert.ok(doc.html.includes(`<code>[code](flux:doc/${target.id})</code>`));

    // Backlinks: the other doc and the work objects show where they are mentioned.
    const back = json<Doc>(await get(viewer, `/api/v1/docs/${target.id}`), 200);
    assert.deepEqual(back.links.filter((link) => link.to.id === target.id).map((link) => [link.role, link.from.type, link.fromTitle]), [['mentions', 'doc', 'Sensing plan']]);
    const workView = json<WorkItem>(await get(viewer, `/api/v1/work/${work.id}`), 200);
    assert.ok(workView.links.some((link) => link.from.type === 'doc' && link.from.id === doc.id && link.fromTitle === 'Sensing plan'));
    // A work item can link to a doc as well, and the doc shows it.
    json(await post(owner, `/api/v1/projects/${lamp.id}/links`, { from: { type: 'work', id: work.id }, to: { type: 'doc', id: target.id } }), 201);
    const linkedDoc = json<Doc>(await get(owner, `/api/v1/docs/${target.id}`), 200);
    assert.ok(linkedDoc.links.some((link) => link.from.type === 'work' && link.from.id === work.id && link.role === 'related'));
    const foreignLink = await post(owner, `/api/v1/projects/${lamp.id}/links`, { from: { type: 'work', id: work.id }, to: { type: 'doc', id: foreignDoc.id } });
    assert.equal(code(foreignLink), 'LINK_TARGET_NOT_FOUND');

    // A new version rewrites the mentions: removed references stop being backlinks.
    const trimmed = json<Doc>(await patch(owner, `/api/v1/docs/${doc.id}`, { body: `Only [the test](flux:work/${work.id}).` }, ifMatch(1)), 200);
    assert.deepEqual(trimmed.links.filter((link) => link.role === 'mentions').map((link) => link.to.id), [work.id]);
    const after = json<Doc>(await get(owner, `/api/v1/docs/${target.id}`), 200);
    assert.ok(!after.links.some((link) => link.role === 'mentions' && link.from.id === doc.id));
    const v1 = json<DocVersion>(await get(owner, `/api/v1/docs/${doc.id}/versions/1`), 200);
    assert.ok(v1.body.includes(`flux:doc/${target.id}`), 'the earlier version keeps its text');
  });

  test('Markdown is sanitized on the server: scripts, handlers, javascript: and data: URLs never render', async () => {
    const payloads = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(2)>',
      '<a href="javascript:alert(3)">raw</a>',
      '[click](javascript:alert(4))',
      '[click](JAVASCRIPT:alert(5))',
      '[click](java&#115;cript:alert(6))',
      '[click](data:text/html;base64,PHNjcmlwdD5hbGVydCg3KTwvc2NyaXB0Pg==)',
      '![img](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoOCk+)',
      '<javascript:alert(9)>',
      '[ref][x]\n\n[x]: javascript:alert(10)',
      '[proto](//evil.example/path)',
      '<iframe src="https://evil.example"></iframe>',
      '<svg onload=alert(11)>',
      '[x](vbscript:msgbox(12))',
      '<style>body{display:none}</style>',
    ].join('\n\n');
    const doc = json<Doc>(await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Hostile text', body: payloads }), 201);
    const preview = json<DocPreview>(await post(viewer, `/api/v1/projects/${lamp.id}/docs/preview`, { body: payloads }), 200);
    const version = json<DocVersion>(await get(owner, `/api/v1/docs/${doc.id}/versions/1`), 200);
    for (const html of [doc.html, preview.html, version.html]) {
      assert.doesNotMatch(html, /<(script|img|iframe|svg|style)\b/i);
      assert.doesNotMatch(html, /<[a-z][^>]*\son[a-z]+\s*=/i, 'no event handler attribute survives');
      assert.doesNotMatch(html, /<a\b[^>]*href="(javascript|data|vbscript):/i);
      assert.doesNotMatch(html, /<a\b[^>]*href="\/\//, 'no protocol-relative link');
      // Only the plain https address inside the escaped iframe text is linkified.
      assert.deepEqual((html.match(/<a\b[^>]*>/g) ?? []).map((tag) => /href="([^"]*)"/.exec(tag)?.[1]), ['https://evil.example'], 'no hostile link became a link');
      assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, 'raw HTML is shown as text');
    }
    const safe = json<DocPreview>(await post(owner, `/api/v1/projects/${lamp.id}/docs/preview`, { body: '[site](https://example.com) and **bold**\n\n| a | b |\n|---|--:|\n| **far east** | 2 |' }), 200);
    assert.match(safe.html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer nofollow">site<\/a>/);
    assert.match(safe.html, /<td style="text-align:right">2<\/td>/);
    // Bold inside a cell is bold in the read view (#1646): the stored Markdown keeps its marks, the reader never shows them.
    assert.match(safe.html, /<td><strong>far east<\/strong><\/td>/);
    assert.equal(doc.body, payloads, 'the source is stored as written');
  });

  test('Add to docs from a decision keeps the source, and a newer version says what changed', async () => {
    const first = json<Decision>(await post(owner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Use a camera first', rationale: 'Richest gestures' }), 201);
    assert.equal(code(await post(partner, `/api/v1/projects/${lamp.id}/docs`, { title: 'What we learned', from: { type: 'decision', id: first.id } })), 'DECISION_NOT_ACCEPTED', 'a proposal stays out');
    json(await post(owner, `/api/v1/decisions/${first.id}/accept`, {}, ifMatch(1)), 200);
    const started = json<Doc>(await post(partner, `/api/v1/projects/${lamp.id}/docs`, { title: 'What we learned', from: { type: 'decision', id: first.id } }), 201);
    assert.equal(started.reason, 'Started from the decision “Use a camera first”');
    assert.equal(started.body, `[Use a camera first](flux:decision/${first.id})\n`, 'the page starts with the decision as one live line');
    assert.ok(started.links.some((link) => link.role === 'source' && link.to.type === 'decision' && link.to.id === first.id));
    const firstView = json<Decision>(await get(viewer, `/api/v1/decisions/${first.id}`), 200);
    assert.ok(firstView.links.some((link) => link.from.type === 'doc' && link.from.id === started.id && link.role === 'source'), 'the decision shows the doc');

    // A decision is added to the same doc as one live reference line (F-034); replacing it rewrites nothing.
    const rule = json<Decision>(await post(owner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Use a camera', rationale: 'Richest gestures' }), 201);
    const section = `/api/v1/docs/${started.id}/sections`;
    assert.equal(code(await post(owner, section, { from: { type: 'decision', id: rule.id } }, ifMatch(1))), 'DECISION_NOT_ACCEPTED', 'a proposal stays out');
    json(await post(owner, `/api/v1/decisions/${rule.id}/accept`, {}, ifMatch(1)), 200);
    assert.equal((await post(owner, section, { from: { type: 'decision', id: rule.id } })).status, 428);
    const added = json<Doc>(await post(owner, section, { from: { type: 'decision', id: rule.id } }, ifMatch(1)), 200);
    assert.deepEqual([added.version, added.reason], [2, 'Added the decision “Use a camera”']);
    assert.equal(added.body, `${started.body.trimEnd()}\n\n[Use a camera](flux:decision/${rule.id})\n`, 'the earlier section is untouched and the decision is one line');
    const unchanged = json<Doc>(await post(owner, section, { from: { type: 'decision', id: rule.id } }, ifMatch(2)), 200);
    assert.equal(unchanged.version, 2, 'nothing new to add makes no version');
    assert.equal(code(await post(owner, section, { from: { type: 'decision', id: rule.id } }, ifMatch(1))), 'VERSION_CONFLICT');

    const replacement = json<Decision>(await post(owner, `/api/v1/projects/${lamp.id}/decisions`, { title: 'Use a ToF sensor', supersedes: rule.id }), 201);
    json(await post(owner, `/api/v1/decisions/${replacement.id}/accept`, {}, ifMatch(1)), 200);
    const again = json<Doc>(await post(partner, section, { from: { type: 'decision', id: rule.id } }, ifMatch(2)), 200);
    assert.deepEqual([again.version, again.body], [2, added.body], 'the card reads the replacement itself; the page is not rewritten');

    const elsewhere = json<Decision>(await post(owner, `/api/v1/projects/${other.id}/decisions`, { title: 'Other decision' }), 201);
    assert.equal(code(await post(owner, section, { from: { type: 'decision', id: elsewhere.id } }, ifMatch(2))), 'LINK_TARGET_NOT_FOUND');
    assert.equal(code(await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'x', from: { type: 'decision', id: elsewhere.id } })), 'LINK_TARGET_NOT_FOUND');
    // Only a decision can be added: a type that is not one is refused before anything is read.
    assert.equal((await post(owner, section, { from: { type: 'work', id: elsewhere.id } }, ifMatch(2))).status, 400);
  });

  test('events carry ids only and reach project readers; a project\'s list is for its readers', async () => {
    const [partnerLive, outsiderLive] = await Promise.all([StreamClient.connect(partner.browser), StreamClient.connect(outsider.browser)]);
    try {
      await Promise.all([partnerLive.ready(), outsiderLive.ready()]);
      const doc = json<Doc>(await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: 'Secret sauce recipe', body: 'confidential words' }), 201);
      json(await patch(owner, `/api/v1/docs/${doc.id}`, { body: 'more confidential words' }, ifMatch(1)), 200);
      await partnerLive.until(() => partnerLive.events.find((event) => event.kind === 'project.doc_updated.v1' && event.objectId === lamp.id), 8000, 'doc event');
      const rows = await pool.query("SELECT kind, data FROM events WHERE object_id = $1 AND kind LIKE 'project.doc_%' AND data->>'docId' = $2 ORDER BY seq", [lamp.id, doc.id]);
      assert.deepEqual(rows.rows.map((row) => [row.kind, row.data]), [
        ['project.doc_created.v1', { docId: doc.id, version: 1 }], ['project.doc_updated.v1', { docId: doc.id, version: 2 }],
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(outsiderLive.events.some((event) => event.objectId === lamp.id), false);
    } finally { await Promise.all([partnerLive.close(), outsiderLive.close()]); }

    json(await post(owner, `/api/v1/projects/${other.id}/docs`, { title: 'Only the owner project' }), 201);
    const partners = json<Page<DocSummary>>(await get(partner, `/api/v1/projects/${lamp.id}/docs?limit=100`), 200);
    assert.ok(partners.items.length > 0 && partners.items.every((item) => item.projectId === lamp.id), 'only the project\'s own docs');
    assert.ok(partners.items.every((item) => item.projectName === 'Gesture lamp' && item.updatedBy.name));
    assert.equal((await get(outsider, `/api/v1/projects/${lamp.id}/docs`)).status, 404, 'a person outside the project does not find its list');
    assert.equal((await get(partner, `/api/v1/workspaces/${ws.id}/docs`)).status, 404, 'there is no workspace-wide Wiki list any more (#962)');
    const list = json<Page<DocSummary>>(await get(viewer, `/api/v1/projects/${lamp.id}/docs?limit=100`), 200);
    const sorted = [...list.items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    assert.deepEqual(list.items.map((item) => item.id), sorted.map((item) => item.id), 'most recently changed first');

    // Losing access hides the project's docs.
    const grants = json<{ id: string; principal: { id: string } }[]>(await get(owner, `/api/v1/projects/${lamp.id}/grants`), 200);
    expectStatus(await owner.browser.request('DELETE', `/api/v1/projects/${lamp.id}/grants/${grants.find((item) => item.principal.id === partner.id)!.id}`), 204);
    assert.equal((await get(partner, `/api/v1/projects/${lamp.id}/docs`)).status, 404);
    assert.equal((await get(partner, `/api/v1/docs/${list.items[0]!.id}`)).status, 404);
  });
});
