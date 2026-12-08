import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { before, describe, test } from 'node:test';
import { projectExportPath, wikiTreeOrder, type Doc, type DocPlace, type DocSummary, type Page, type Project, type ProjectExport, type SearchResponse, type Workspace } from '@flux/contracts';
import { pool } from './support/db.js';
import { createSealed, passphrase } from './support/encryption.js';
import type { ClientResponse } from './support/http.js';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';
import { StreamClient } from './support/stream.js';

// The Wiki's page tree (C-83, #1649): a page can have pages under it. Parent and place are kept beside the page, never in its Markdown or
// versions, so a move changes no text and makes no version; a page never goes under itself or its own pages; deleting a page moves its pages
// up one level; Search names the pages above a found page; the export keeps the tree; everyone in the space sees a move at once.

const post = (someone: Person, path: string, body: unknown, headers?: Record<string, string>) => someone.browser.request('POST', path, { body, headers });
const get = (someone: Person, path: string) => someone.browser.request('GET', path);
const json = <T>(response: ClientResponse, status: number, label?: string) => expectStatus(response, status, label) as T;
const code = (response: ClientResponse) => (response.json as { code?: string }).code;
const key = () => ({ 'idempotency-key': randomUUID() });

describe('the Wiki page tree (C-83, #1649)', () => {
  let owner: Person;
  let partner: Person;
  let outsider: Person;
  let ws: Workspace;
  let library: Project;
  let other: Project;

  before(async () => {
    [owner, partner, outsider] = await Promise.all(['tree-owner', 'tree-partner', 'tree-outsider'].map(person));
    ws = await workspace(owner, 'Tool library club');
    for (const someone of [partner, outsider]) await addMember(owner, ws.id, someone, 'member');
    library = await createProject(owner, ws.id, 'Tool library', 'restricted');
    other = await createProject(owner, ws.id, 'Repair cafe', 'restricted');
    await grant(owner, library.id, partner, 'contributor');
  });

  const page = async (title: string, parentId?: string, projectId = library.id, body = `Notes on ${title.toLowerCase()}.`) =>
    json<Doc>(await post(owner, `/api/v1/projects/${projectId}/docs`, { title, body, ...(parentId ? { parentId } : {}) }), 201);
  const list = async (someone = owner, projectId = library.id) => json<Page<DocSummary>>(await get(someone, `/api/v1/projects/${projectId}/docs?limit=100`), 200).items;
  /** The tree as "title" lines indented two spaces per level, in the tree's order. */
  const outline = async (projectId = library.id) => wikiTreeOrder(await list(owner, projectId)).map(({ page: item, depth }) => `${'  '.repeat(depth)}${item.title}`);
  const move = (someone: Person, docId: string, body: { parentId: string | null; after?: string | null }) => post(someone, `/api/v1/docs/${docId}/move`, body, key());
  const moved = async (docId: string, body: { parentId: string | null; after?: string | null }) => json<DocPlace>(await move(owner, docId, body), 200);
  const moves = async (docId: string) => (await pool.query(`SELECT count(*)::int AS n FROM events WHERE kind = 'project.doc_moved.v1' AND data->>'docId' = $1`, [docId])).rows[0].n as number;

  test('a page is made under another, and the list says where each page is', async () => {
    const rules = await page('Lending rules');
    const deposits = await page('Deposits', rules.id);
    const late = await page('Late returns', rules.id);
    assert.deepEqual([rules.parentId, deposits.parentId, late.parentId], [null, rules.id, rules.id]);
    assert.deepEqual([deposits.position, late.position], [0, 1], 'a new page goes after the pages already there');
    const listed = await list(partner);
    assert.deepEqual(listed.filter((item) => item.parentId === rules.id).map((item) => item.title).sort(), ['Deposits', 'Late returns']);
    assert.deepEqual((await outline()).slice(0, 3), ['Lending rules', '  Deposits', '  Late returns']);

    // A parent from another space, a page that is not there, or something that is not an id is refused before anything is made.
    const elsewhere = await page('Opening hours', undefined, other.id);
    for (const [parentId, status, expected] of [[elsewhere.id, 422, 'PARENT_NOT_FOUND'], [randomUUID(), 422, 'PARENT_NOT_FOUND'], ['lending-rules', 400, undefined]] as const) {
      const refused = await post(owner, `/api/v1/projects/${library.id}/docs`, { title: 'Stray page', parentId });
      assert.equal(refused.status, status, refused.text);
      if (expected) assert.equal(code(refused), expected);
    }
    assert.ok(!(await list()).some((item) => item.title === 'Stray page'), 'nothing was made');
  });

  test('a move changes the place only: no text, no version, one event with ids; a move to where it is records nothing', async () => {
    const shelf = await page('Shelf A', undefined, library.id, 'Drills and **saws**.');
    const bins = await page('Bins');
    const before = (await pool.query('SELECT count(*)::int AS n FROM project_material_versions WHERE material_id = $1', [shelf.id])).rows[0].n as number;
    const place = await moved(shelf.id, { parentId: bins.id });
    assert.deepEqual(place, { docId: shelf.id, projectId: library.id, parentId: bins.id, position: 0 });
    const after = json<Doc>(await get(owner, `/api/v1/docs/${shelf.id}`), 200);
    assert.deepEqual([after.version, after.body, after.title, after.parentId], [shelf.version, 'Drills and **saws**.', 'Shelf A', bins.id]);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM project_material_versions WHERE material_id = $1', [shelf.id])).rows[0].n, before, 'no version');
    const events = (await pool.query(`SELECT object_id, data FROM events WHERE kind = 'project.doc_moved.v1' AND data->>'docId' = $1`, [shelf.id])).rows;
    assert.deepEqual(events.map((row) => [row.object_id, Object.keys(row.data).sort().join(',')]), [[library.id, 'docId']], 'ids only, on the space');

    // Again to the same place: nothing changes, nothing is recorded.
    assert.deepEqual(await moved(shelf.id, { parentId: bins.id }), place);
    assert.equal(await moves(shelf.id), 1);
    // A retry of one request with its key is one move.
    const retry = key();
    const top = { parentId: null };
    const first = json<DocPlace>(await post(owner, `/api/v1/docs/${shelf.id}/move`, top, retry), 200);
    assert.deepEqual(json<DocPlace>(await post(owner, `/api/v1/docs/${shelf.id}/move`, top, retry), 200), first);
    assert.equal(await moves(shelf.id), 2);
  });

  test('beside a page, first or last: the siblings are numbered again in the new order', async () => {
    const box = await page('Toolbox');
    const [hammer, pliers, saw] = [await page('Hammer', box.id), await page('Pliers', box.id), await page('Saw', box.id)];
    await moved(saw.id, { parentId: box.id, after: null });
    await moved(hammer.id, { parentId: box.id, after: pliers.id });
    const order = (await list()).filter((item) => item.parentId === box.id).sort((a, b) => a.position - b.position);
    assert.deepEqual(order.map((item) => [item.title, item.position]), [['Saw', 0], ['Pliers', 1], ['Hammer', 2]]);
    // `after` a page under another parent puts it last there; omitted, last too.
    await moved(saw.id, { parentId: box.id, after: randomUUID() });
    await moved(pliers.id, { parentId: box.id });
    assert.deepEqual((await list()).filter((item) => item.parentId === box.id).sort((a, b) => a.position - b.position).map((item) => item.title), ['Hammer', 'Saw', 'Pliers']);
  });

  test('a page never goes under itself or one of its own pages', async () => {
    const garden = await page('Garden tools');
    const rakes = await page('Rakes', garden.id);
    const leaf = await page('Leaf rakes', rakes.id);
    for (const target of [garden.id, rakes.id, leaf.id]) {
      const refused = await move(owner, garden.id, { parentId: target });
      assert.deepEqual([refused.status, code(refused)], [422, 'PAGE_UNDER_ITSELF'], target);
    }
    assert.equal(await moves(garden.id), 0, 'nothing moved');
    assert.deepEqual((await outline()).filter((line) => /Garden|Rakes|Leaf/.test(line)), ['Garden tools', '  Rakes', '    Leaf rakes']);
    // Moving a branch takes its pages with it; a page may go under a page beside it.
    const pruning = await page('Pruning');
    await moved(garden.id, { parentId: pruning.id });
    assert.deepEqual((await outline()).filter((line) => /Garden|Rakes|Leaf|Pruning/.test(line)), ['Pruning', '  Garden tools', '    Rakes', '      Leaf rakes']);
    // A malformed command is refused by the schema.
    assert.equal((await move(owner, garden.id, { parentId: 'top' } as never)).status, 400);
    assert.equal((await post(owner, `/api/v1/docs/${garden.id}/move`, {}, key())).status, 400, 'parentId is required');
  });

  test('moves, creates and deletes made at the same moment keep the tree whole: no loop, no lost page, no server error', async () => {
    const parentOf = async () => new Map((await list()).map((item) => [item.id, item.parentId]));
    const loopFree = (parents: Map<string, string | null>, id: string) => {
      const seen = new Set<string>();
      for (let at: string | null | undefined = id; at; at = parents.get(at)) { assert.ok(!seen.has(at), `a loop through ${at}`); seen.add(at); }
    };
    for (let round = 0; round < 5; round += 1) {
      // Three pages each asked to go under the next one around a ring: the tree lock lets two of them in and refuses the one that would close it.
      const [a, b, c] = [await page(`Ring A${round}`), await page(`Ring B${round}`), await page(`Ring C${round}`)];
      const results = await Promise.all([move(owner, a.id, { parentId: b.id }), move(owner, b.id, { parentId: c.id }), move(owner, c.id, { parentId: a.id })]);
      assert.deepEqual(results.map((response) => response.status).sort(), [200, 200, 422], results.map((response) => response.text).join(' | '));
      assert.equal(code(results.find((response) => response.status === 422)!), 'PAGE_UNDER_ITSELF');
      const parents = await parentOf();
      for (const doc of [a, b, c]) loopFree(parents, doc.id);
      // A page deleted while a page is made under it, and another is moved under it: each ends as one thing, never half of both.
      const doomed = await page(`Doomed ${round}`);
      const mover = await page(`Mover ${round}`);
      const [removed, made, placed] = await Promise.all([
        owner.browser.request('DELETE', `/api/v1/docs/${doomed.id}`, { headers: { 'if-match': `"${doomed.version}"`, ...key() } }),
        post(owner, `/api/v1/projects/${library.id}/docs`, { title: `Late child ${round}`, parentId: doomed.id }),
        move(owner, mover.id, { parentId: doomed.id })]);
      assert.equal(removed.status, 204, removed.text);
      assert.ok([201, 422].includes(made.status), `a page made under it is made (then lifted) or refused: ${made.status} ${made.text}`);
      assert.ok([200, 422].includes(placed.status), `a page moved under it is moved (then lifted) or refused: ${placed.status} ${placed.text}`);
      if (made.status === 422) assert.equal(code(made), 'PARENT_NOT_FOUND');
      const after = await parentOf();
      assert.ok(!after.has(doomed.id));
      assert.equal(after.get(mover.id), null, 'the page moved under it is at the top level, whichever came first');
      if (made.status === 201) assert.equal(after.get((made.json as Doc).id), null, 'the page made under it is at the top level');
      for (const [id, parent] of after) assert.ok(parent === null || after.has(parent), `${id} is under a page that is gone`);
    }
  });

  test('whoever edits the space’s pages moves them; nobody else sees or moves them', async () => {
    const one = await page('Ladder safety');
    const two = await page('Ladders');
    json<DocPlace>(await move(partner, one.id, { parentId: two.id }), 200, 'a contributor moves pages');
    assert.equal((await move(outsider, one.id, { parentId: null })).status, 404, 'a member outside the space cannot find it');
    const elsewhere = await page('Opening times', undefined, other.id);
    assert.equal((await move(partner, elsewhere.id, { parentId: null })).status, 404, 'nor a page of a space they are not in');
    assert.equal((await move(owner, one.id, { parentId: elsewhere.id })).status, 422, 'a page of another space is no parent');
  });

  test('deleting a page moves its pages up one level, into its place; nothing else goes with it', async () => {
    const a = await page('Aprons');
    const parent = await page('Benches');
    const b = await page('Clamps');
    await moved(parent.id, { parentId: null, after: a.id });
    await moved(b.id, { parentId: null, after: parent.id });
    const [vices, stools] = [await page('Vices', parent.id), await page('Stools', parent.id)];
    const deep = await page('Bar stools', stools.id);
    const top = () => list().then((items) => items.filter((item) => item.parentId === null).sort((x, y) => x.position - y.position || x.title.localeCompare(y.title)).map((item) => item.title));
    const around = (titles: string[]) => titles.filter((title) => ['Aprons', 'Benches', 'Clamps', 'Vices', 'Stools'].includes(title));
    assert.deepEqual(around(await top()), ['Aprons', 'Benches', 'Clamps']);
    expectStatus(await owner.browser.request('DELETE', `/api/v1/docs/${parent.id}`, { headers: { 'if-match': `"${parent.version}"`, ...key() } }), 204);
    assert.deepEqual(around(await top()), ['Aprons', 'Vices', 'Stools', 'Clamps'], 'its pages take its place, in their order');
    const kept = await list();
    for (const doc of [vices, stools]) assert.equal(kept.find((item) => item.id === doc.id)?.parentId, null);
    assert.equal(kept.find((item) => item.id === deep.id)?.parentId, stools.id, 'a page further down stays where it was');
    assert.equal(json<Doc>(await get(owner, `/api/v1/docs/${vices.id}`), 200).version, vices.version, 'no version for the pages that moved up');
  });

  test('Search names the pages above a page found, and the export keeps the tree', async () => {
    const rules = await page('House rules');
    const loans = await page('Loans', rules.id);
    const word = `zylophant${Date.now().toString(36)}`;
    const found = await page('Overdue', loans.id, library.id, `The ${word} rule: a reminder after a week.`);
    let item: SearchResponse['items'][number] | undefined;
    for (let attempt = 0; attempt < 40 && !item; attempt++) {
      item = json<SearchResponse>(await get(partner, `/api/v1/search?q=${word}`), 200).items.find((hit) => hit.kind === 'doc' && hit.id.startsWith(`doc:${found.id}`));
      if (!item) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(item, 'the page is found');
    assert.deepEqual(item.path, ['House rules', 'Loans'], 'the pages above it, the top first');
    const topHit = json<SearchResponse>(await get(owner, `/api/v1/search?q=${encodeURIComponent('House rules')}`), 200).items.find((hit) => hit.id.startsWith(`doc:${rules.id}`));
    if (topHit) assert.equal(topHit.path, undefined, 'a top-level page has no path');

    const exported = json<ProjectExport>(await get(owner, `${projectExportPath(library.id)}?format=json`), 200);
    const docs = new Map(exported.docs.map((doc) => [doc.id, doc]));
    assert.deepEqual([docs.get(rules.id)?.parentId, docs.get(loans.id)?.parentId, docs.get(found.id)?.parentId], [null, rules.id, loans.id]);
    assert.equal(typeof docs.get(found.id)?.position, 'number');
    const bundle = await fetch(new URL(`${projectExportPath(library.id)}?format=bundle`, process.env.FLUX_API_URL ?? 'http://api:8080'), {
      headers: { cookie: owner.browser.cookieHeader(), origin: process.env.FLUX_PUBLIC_ORIGIN ?? '' },
    });
    assert.equal(bundle.status, 200);
    const text = gunzipSync(Buffer.from(await bundle.arrayBuffer())).toString('utf8');
    assert.match(text, new RegExp(`\\n- \\[House rules\\]\\(docs/${rules.id}\\.md\\)\\n  - \\[Loans\\]\\(docs/${loans.id}\\.md\\)\\n    - \\[Overdue\\]\\(docs/${found.id}\\.md\\)\\n`),
      'the README lists the pages as the tree');
  });

  test('everyone in the space sees a move at once; nobody outside it hears of it', async () => {
    const [ownerLive, partnerLive, outsiderLive] = await Promise.all([owner, partner, outsider].map(({ browser }) => StreamClient.connect(browser)));
    try {
      await Promise.all([ownerLive.ready(), partnerLive.ready(), outsiderLive.ready()]);
      const sign = await page('Sign-out sheet');
      const desk = await page('Front desk');
      await moved(sign.id, { parentId: desk.id });
      await Promise.all([ownerLive.event(library.id, 'project.doc_moved.v1'), partnerLive.event(library.id, 'project.doc_moved.v1')]);
      assert.equal(outsiderLive.events.some((event) => event.objectId === library.id), false);
    } finally {
      await Promise.all([ownerLive.close(), partnerLive.close(), outsiderLive.close()]);
    }
  });

  test('an encrypted space has the same tree: its sealed titles are opened to order it', async () => {
    const sealed = await createSealed(owner, 'Sealed library', passphrase());
    const space = json<Project>(await post(owner, `/api/v1/workspaces/${sealed.workspace.id}/projects`, { name: 'Sealed tools', visibility: 'workspace' }), 201);
    const b = json<Doc>(await post(owner, `/api/v1/projects/${space.id}/docs`, { title: 'Borrowing', body: 'Sealed text.' }), 201);
    const a = json<Doc>(await post(owner, `/api/v1/projects/${space.id}/docs`, { title: 'Accessories', body: 'Sealed text.', parentId: b.id }), 201);
    const c = json<Doc>(await post(owner, `/api/v1/projects/${space.id}/docs`, { title: 'Cables' }), 201);
    json<DocPlace>(await move(owner, c.id, { parentId: b.id, after: null }), 200);
    const refused = await move(owner, b.id, { parentId: a.id });
    assert.deepEqual([refused.status, code(refused)], [422, 'PAGE_UNDER_ITSELF']);
    assert.deepEqual(await outline(space.id), ['Borrowing', '  Cables', '  Accessories']);
  });
});

test('a chain of 20,000 pages is put in order without overflowing the stack (the tree has no depth limit)', () => {
  const pages = Array.from({ length: 20_000 }, (_, index) => ({ id: `page-${index}`, title: `Page ${index}`, parentId: index ? `page-${index - 1}` : null, position: 0 }));
  const rows = wikiTreeOrder(pages);
  assert.equal(rows.length, 20_000);
  assert.deepEqual([rows[0]!.depth, rows.at(-1)!.depth, rows[0]!.children, rows.at(-1)!.children], [0, 19_999, 1, 0]);
});
