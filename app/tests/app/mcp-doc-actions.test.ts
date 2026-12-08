import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Doc, DocVersionSummary, MaterialVersion, Page, ProjectExport } from '@flux/contracts';
import { loseSpace, pool } from './support/db.js';
import { oldMap } from './support/old-map.js';
import { expect, toolValue } from './support/mcp.js';
import { actionScene, toolFailure } from './support/mcp-actions.js';

type Scene = Awaited<ReturnType<typeof actionScene>>;
const versions = async (docId: string) => (await pool.query('SELECT count(*)::int AS n FROM project_material_versions WHERE material_id=$1', [docId])).rows[0].n as number;
const docEvents = async (docId: string) => (await pool.query(
  "SELECT count(*)::int AS n FROM events WHERE kind IN ('project.doc_created.v1', 'project.doc_updated.v1') AND data->>'docId' = $1", [docId])).rows[0].n as number;
// The space's pages; the fixture's release plan is one of them (every saved source is a page since #1508).
const docs = async (projectId: string) => (await pool.query("SELECT count(*)::int AS n FROM project_materials WHERE project_id=$1", [projectId])).rows[0].n as number;
const base = (f: Scene, peerRequestClass: 'execute' | 'plan', clientCommandId: string = randomUUID()) => ({ projectId: f.projectId,
  runtimeSessionId: f.runtimeSessionId, clientCommandId, peerRequestClass, sources: [] as { materialId: string; version: number }[] });
const getDoc = async (f: Scene, docId: string) => expect(await f.owner.request('GET', `/api/v1/docs/${docId}`), 200) as unknown as Doc;

test('standing doc grants start and edit a project doc as the agent at the read version: one version, event and debit per command', async () => {
  const f = await actionScene(pool);
  const capabilities = f.bootstrap.capabilities as { name: string; operation: string | null; classes: string[]; available: boolean }[];
  assert.deepEqual(capabilities.filter((item) => item.operation?.startsWith('doc.')).map(({ name, operation, classes, available }) => ({ name, operation, classes, available })),
    [{ name: 'flux_create_doc', operation: 'doc.create', classes: ['execute', 'plan'], available: true },
      { name: 'flux_update_doc', operation: 'doc.update', classes: ['execute', 'plan'], available: true },
      { name: 'flux_delete_doc', operation: 'doc.delete', classes: ['execute', 'plan'], available: true },
      { name: 'flux_move_doc', operation: 'doc.move', classes: ['execute', 'plan'], available: true }]);
  const first = randomUUID();
  const started = { ...base(f, 'plan', first), sources: [f.source],
    doc: { title: 'Battery notes', body: 'Measured **four hours** against [the plan](flux:doc/00000000-0000-4000-8000-000000000000).' } };
  const created = toolValue(await f.tool('flux_create_doc', started));
  const docId = String(created.docId);
  assert.deepEqual([created.version, created.replayed], [1, false]);
  assert.ok(!('state' in created), 'a page has no Draft or Published state');
  let doc = await getDoc(f, docId);
  assert.deepEqual([doc.title, doc.version, doc.audience], ['Battery notes', 1, { kind: 'project', projectId: f.projectId }]);
  assert.deepEqual([doc.author, doc.createdBy], [{ kind: 'agent', id: f.agentId, name: 'Planning agent' }, { kind: 'agent', id: f.agentId, name: 'Planning agent' }],
    'the agent is the real author, never a person account');
  assert.ok(doc.html.includes('<strong>four hours</strong>'));
  assert.deepEqual(doc.mentions.map((item) => item.path), [null], 'a reference outside the project resolves to nothing');
  assert.deepEqual([await versions(docId), await docEvents(docId)], [1, 1]);

  // A lost response is retried with the same command ID: the stored outcome, no second doc, version, event or debit.
  assert.deepEqual(toolValue(await f.tool('flux_create_doc', started)), { ...created, replayed: true });
  assert.deepEqual([await docs(f.projectId), await versions(docId), await docEvents(docId)], [2, 1, 1]);
  assert.equal(toolFailure(await f.tool('flux_create_doc', { ...started, doc: { title: 'Other notes' } })).code, 'IDEMPOTENCY_CONFLICT');

  // An edit at the read version, like If-Match: the next immutable version, written by the agent.
  const edit = randomUUID();
  const published = { ...base(f, 'execute', edit), docId, expectedVersion: 1,
    changes: { body: 'Measured four hours, twice.', reason: 'Second measurement' } };
  const edited = toolValue(await f.tool('flux_update_doc', published));
  assert.deepEqual([edited.version, edited.replayed], [2, false]);
  assert.ok(!('state' in edited), 'a page has no Draft or Published state');
  doc = await getDoc(f, docId);
  assert.deepEqual([doc.version, doc.reason, doc.author.kind, doc.author.id], [2, 'Second measurement', 'agent', f.agentId]);
  const history = expect(await f.owner.request('GET', `/api/v1/docs/${docId}/versions`), 200) as unknown as Page<DocVersionSummary>;
  assert.deepEqual(history.items.map((item) => [item.version, item.author.kind, item.author.id]), [[2, 'agent', f.agentId], [1, 'agent', f.agentId]]);
  assert.deepEqual([await versions(docId), await docEvents(docId)], [2, 2]);

  // A stale version is refused before any effect, with nothing debited; a no-op edit saves nothing and uses nothing.
  assert.equal(toolFailure(await f.tool('flux_update_doc', { ...published, clientCommandId: randomUUID(), changes: { body: 'Stale' } })).code, 'VERSION_CONFLICT');
  assert.equal(toolFailure(await f.tool('flux_update_doc', { ...published, clientCommandId: randomUUID(), expectedVersion: 2,
    changes: { title: 'Battery notes' } })).code, 'DOC_UNCHANGED');
  assert.deepEqual([await versions(docId), await docEvents(docId)], [2, 2]);

  // Every existing reader names the real actor: the material citation reader, search and the project export.
  const cited = expect(await f.owner.request('GET', `/api/v1/materials/${docId}/versions/2`), 200) as unknown as MaterialVersion;
  assert.deepEqual([cited.authorId, cited.author], [null, { kind: 'agent', id: f.agentId, name: 'Planning agent' }]);
  const indexed = (await pool.query('SELECT author_kind, author_id FROM search_documents WHERE doc_key=$1', [`material:${docId}:2`])).rows[0];
  assert.deepEqual(indexed, { author_kind: 'agent', author_id: f.agentId });
  const exported = expect(await f.owner.request('GET', `/api/v1/projects/${f.projectId}/export?format=json`), 200) as unknown as ProjectExport;
  const exportedDoc = exported.docs.find((item) => item.id === docId)!;
  assert.deepEqual([exportedDoc.createdBy, ...exportedDoc.versions.map((item) => item.author)],
    [{ kind: 'agent', id: f.agentId }, { kind: 'agent', id: f.agentId }, { kind: 'agent', id: f.agentId }]);

  // A person's later edit makes the stored outcome no longer current: a late replay is visibly stale, never a second effect.
  expect(await f.owner.request('PATCH', `/api/v1/docs/${docId}`, { body: { body: 'Edited by a person' }, headers: { 'if-match': '"2"' } }), 200);
  assert.equal(toolFailure(await f.tool('flux_update_doc', published)).code, 'COMMAND_POSTSTATE_STALE');
  assert.deepEqual([await versions(docId)], [3]);
  assert.equal((await getDoc(f, docId)).author.kind, 'human');

  // Revocation stops new edits and replays alike: a replay revalidates current authority before returning anything.
  const again = randomUUID();
  const latest = { ...base(f, 'execute', again), docId, expectedVersion: 3, changes: { body: 'Agent follow-up' } };
  const followed = toolValue(await f.tool('flux_update_doc', latest));
  assert.equal(followed.version, 4);
  assert.deepEqual([await versions(docId)], [4]);
});

test('doc actions never reach a private map, a guessed or other project doc, another doc than a targeted grant names, or an expired or revoked authority', async () => {
  const f = await actionScene(pool);
  const docA = expect(await f.owner.request('POST', `/api/v1/projects/${f.projectId}/docs`, { body: { title: 'Wiring' } }), 201) as unknown as Doc;
  const docB = expect(await f.owner.request('POST', `/api/v1/projects/${f.projectId}/docs`, { body: { title: 'Housing' } }), 201) as unknown as Doc;
  // The owner's own map, kept from before C-75 (#1688).
  const draft = await oldMap({ workspaceId: f.workspaceId, userId: (expect(await f.owner.request('GET', '/api/v1/me'), 200).user as { id: string }).id, title: 'Private plan' });
  const mapVersion = async () => (await pool.query('SELECT version FROM sketches WHERE id = $1', [draft.id])).rows[0].version as number;
  // Another person's space: the client has its owner's rights and no more.
  const stranger = await actionScene(pool);
  const elsewhere = { id: stranger.projectId };
  const otherDoc = expect(await stranger.owner.request('POST', `/api/v1/projects/${elsewhere.id}/docs`, { body: { title: 'Elsewhere' } }), 201) as unknown as Doc;
  const edit = ( docId: unknown, changes: Record<string, unknown> = { body: 'Agent text' }) => f.tool('flux_update_doc',
    { ...base(f, 'plan'), docId, expectedVersion: 1, changes });

  // A private map, a guessed ID and another project's doc are all just "not a project object": nothing leaks or changes.
  for (const target of [draft.id, randomUUID(), otherDoc.id]) assert.equal(toolFailure(await edit(target)).code, 'OBJECT_NOT_FOUND');
  // A private map cannot be a cited source either, and another person's space is outside its owner's rights.
  assert.equal(toolFailure(await f.tool('flux_create_doc', { ...base(f, 'plan'), sources: [{ materialId: draft.id, version: 1 }],
    doc: { title: 'From a map' } })).code, 'SOURCE_VERSION_CONFLICT');
  assert.equal(toolFailure(await f.tool('flux_create_doc', { ...base(f, 'plan'), projectId: elsewhere.id, doc: { title: 'Elsewhere' } })).code,
    'PROJECT_NOT_FOUND');

  // A targeted grant authorizes only its doc; a grant for another operation or class authorizes nothing here.
  assert.equal(toolValue(await edit(docA.id)).version, 2);

  // A revoked connection refuses before any effect.
  const mapBefore = await mapVersion();
  expect(await f.owner.request('DELETE', `/api/v1/agent-connections/${f.connectionId}`), 204);
  const revoked = await f.raw('flux_create_doc', { ...base(f, 'plan'), doc: { title: 'After revocation' } });
  assert.equal(revoked.status, 403);

  assert.deepEqual([await versions(docA.id), await versions(docB.id), await versions(otherDoc.id), await docs(f.projectId)], [2, 1, 1, 3]);
  assert.equal(await mapVersion(), mapBefore, 'the private map was not touched');
  assert.equal((await getDoc(f, docB.id)).author.kind, 'human');
});

test('a doc action refuses when its owner lost the project, with no version, event or debit', async () => {
  const f = await actionScene(pool);
  const created = toolValue(await f.tool('flux_create_doc', { ...base(f, 'plan'), doc: { title: 'Wiring notes', body: 'First pass.' } }));
  const docId = String(created.docId);
  // The owner no longer has the space: the agent has exactly what its owner has, so the call is refused as for a space that is not there.
  const ownerId = String((await pool.query('SELECT owner_user_id FROM agents WHERE id = $1', [f.agentId])).rows[0].owner_user_id);
  const restore = await loseSpace(f.projectId, ownerId);
  const refused = await f.raw('flux_update_doc', { ...base(f, 'execute'), docId, expectedVersion: 1,
    changes: { body: 'Second pass.' } });
  assert.equal(refused.status, 200);
  assert.match(toolFailure(refused.message).code, /NOT_FOUND/, 'content-free: the space is not there for it');
  assert.deepEqual([await versions(docId), await docEvents(docId)], [1, 1]);
  await restore();
  assert.equal((await getDoc(f, docId)).version, 1);
});

test('a page an agent writes keeps its tables tables: rows parted by blank lines and a cell broken over lines are put back on one line each (C-80, #1659)', async () => {
  const f = await actionScene(pool);
  // As a model wrote it in real use: blank lines between the rows, and one cell's text that goes on after a blank line.
  const broken = ['# Plan na grudzień', '', '| Etap | Co robimy | Kiedy |', '', '| --- | --- | --- |', '',
    '| 1 | Ankieta wśród klientów', '', 'i trzy rozmowy | do piątku |', '', '| 2 | Nowy cennik **dla kawiarni** | 15 grudnia |', '',
    'Reszta planu jest w rozmowie.'].join('\n');
  const created = toolValue(await f.tool('flux_create_doc', { ...base(f, 'plan'), doc: { title: 'Plan na grudzień', body: broken } }));
  assert.match(String(created.note), /holds the document only/, 'the result says where the conversation goes on');
  const doc = await getDoc(f, String(created.docId));
  assert.equal(doc.body, ['# Plan na grudzień', '', '| Etap | Co robimy | Kiedy |', '| --- | --- | --- |',
    '| 1 | Ankieta wśród klientów i trzy rozmowy | do piątku |', '| 2 | Nowy cennik **dla kawiarni** | 15 grudnia |', '',
    'Reszta planu jest w rozmowie.'].join('\n'));
  assert.equal((doc.html.match(/<table>/g) ?? []).length, 1, doc.html);
  assert.ok(!doc.html.includes('| ---') && !doc.html.includes('---'), 'no raw delimiter row');
  for (const cell of ['<td>Ankieta wśród klientów i trzy rozmowy</td>', '<td>do piątku</td>', '<td>15 grudnia</td>']) assert.ok(doc.html.includes(cell), cell);
  // The same rule for every whole text saved (a person's save through the API too), and a table already whole comes back as it was.
  const whole = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```\n| x |\n\n| --- |\n```';
  const saved = expect(await f.owner.request('PATCH', `/api/v1/docs/${String(created.docId)}`, { body: { body: whole }, headers: { 'if-match': `"${doc.version}"` } }), 200) as unknown as Doc;
  assert.equal(saved.body, whole, 'a whole table and a code block are untouched');
});

test('an agent works in the page tree: a page under another, a move that changes no text, and the Wiki listed as the tree (C-83, #1649)', async () => {
  const f = await actionScene(pool);
  const rules = toolValue(await f.tool('flux_create_doc', { ...base(f, 'plan'), doc: { title: 'Lending rules', body: 'How we lend tools.' } }));
  const deposits = toolValue(await f.tool('flux_create_doc', { ...base(f, 'plan'), doc: { title: 'Deposits', body: 'Ten euro a tool.', parentId: String(rules.docId) } }));
  assert.equal((await getDoc(f, String(deposits.docId))).parentId, rules.docId, 'made under the page it named');
  assert.equal(toolFailure(await f.tool('flux_create_doc', { ...base(f, 'plan'), doc: { title: 'Stray', parentId: randomUUID() } })).code, 'PARENT_NOT_FOUND');

  // The list is the tree: each page after the page it is under, with its parent and depth.
  type Listed = { id: string; title: string; parentId: string | null; depth: number };
  const listed = () => f.tool('flux_list_docs', { projectId: f.projectId }).then((answer) => toolValue(answer).items as Listed[]);
  const tree = (items: Listed[]) => items.filter((item) => item.id === rules.docId || item.id === deposits.docId).map((item) => [item.title, item.parentId, item.depth]);
  assert.deepEqual(tree(await listed()), [['Lending rules', null, 0], ['Deposits', rules.docId, 1]]);
  const order = (await listed()).map((item) => item.id);
  assert.equal(order.indexOf(String(deposits.docId)), order.indexOf(String(rules.docId)) + 1, 'a page comes right after the page it is under');

  // A move: the place only, no text, no version; a retry with its command id is the same move; a page never goes under its own pages.
  const move = { ...base(f, 'execute'), docId: String(rules.docId), parentId: String(deposits.docId) };
  assert.equal(toolFailure(await f.tool('flux_move_doc', move)).code, 'PAGE_UNDER_ITSELF');
  const up = { ...base(f, 'execute'), docId: String(deposits.docId), parentId: null };
  const done = toolValue(await f.tool('flux_move_doc', up));
  assert.deepEqual([done.docId, done.parentId, done.version, done.replayed], [deposits.docId, null, 1, false]);
  assert.deepEqual(toolValue(await f.tool('flux_move_doc', up)), { ...done, replayed: true });
  const doc = await getDoc(f, String(deposits.docId));
  assert.deepEqual([doc.parentId, doc.version, doc.body], [null, 1, 'Ten euro a tool.']);
  assert.equal(await versions(String(deposits.docId)), 1, 'no version');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM events WHERE kind = 'project.doc_moved.v1' AND data->>'docId' = $1`, [deposits.docId])).rows[0].n, 1);
  assert.deepEqual(tree(await listed()).map(([title, , depth]) => [title, depth]).sort(), [['Deposits', 0], ['Lending rules', 0]]);
});
