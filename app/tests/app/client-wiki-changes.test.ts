import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import * as Y from 'yjs';
import { agentConnectionPath, docCommentsPath, filePath, type DocComment } from '@flux/contracts';
import { wikiAuthority } from '../../apps/server/src/editing/authority.js';
import type { SessionContext } from '../../apps/server/src/identity/session.js';
import { pool } from './support/db.js';
import type { Browser } from './support/http.js';
import { expect, toolValue } from './support/mcp.js';
import { actionScene, approveWaiting, waits } from './support/mcp-actions.js';
import { addMember, expectStatus, grant, person, type Person } from './support/people.js';
import { text } from './support/assistant-scene.js';

// A local client's work in a Wiki page is a change of AG-3 like any other (founder rule, Hubert, 2026-11-13: "Ask me first covers changes in
// Flux"; C-85 (11.6), (23)). A file it puts in a page (`flux_attach_file` with `docId`) is something every reader of the space sees (its
// bytes, its name and text in search): under Ask me first it waits for the owner's OK and nobody else reads it meanwhile; with the switch off it
// is made at once with its change line. Its answer in a comment thread waits under Ask me first too, and the owner's Approve posts it.
// Everything goes through the real `/mcp` route with the client's OAuth token. Synthetic content only.

let f: Awaited<ReturnType<typeof actionScene>>;
let owner: Person;
let jonas: Person;
let docId: string;
const setMayDo = async (mayDo: 'act' | 'ask') => expectStatus(await f.owner.request('PATCH', agentConnectionPath(f.connectionId), { body: { mayDo } }), 200);
const bytesOf = (who: Browser, fileId: string) => fetch(new URL(filePath(fileId), who.base), { headers: { cookie: who.cookieHeader() } });
const attach = (clientCommandId: string, name: string, content: string) =>
  f.tool('flux_attach_file', { projectId: f.projectId, clientCommandId, name, content, docId });
const fileNamed = async (name: string) => (await pool.query(`SELECT id, doc_id, published_at, expires_at FROM project_files WHERE project_id = $1 AND name = $2`,
  [f.projectId, name])).rows as { id: string; doc_id: string | null; published_at: Date | null; expires_at: Date | null }[];
const searchRows = async (fileId: string) => Number((await pool.query(`SELECT count(*)::int AS n FROM search_documents WHERE object_id = $1`, [fileId])).rows[0].n);

async function context(userId: string): Promise<SessionContext> {
  const [session] = (await pool.query('SELECT id,expires_at FROM auth_sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [userId])).rows;
  const [row] = (await pool.query('SELECT name,email FROM auth_users WHERE id=$1', [userId])).rows;
  return { sessionId: session.id, expiresAt: session.expires_at, principal: { kind: 'human', id: userId }, user: { id: userId, ...row } };
}

/** A thread the owner starts on `words` of the page, anchored in its shared text as the web anchors one. */
async function threadOn(words: string, body: string): Promise<DocComment> {
  const authority = wikiAuthority({ pool });
  try {
    const head = await authority.bootstrap(await context(owner.id), docId);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(head.checkpoint, 'base64'));
    const text = doc.getText('body');
    const from = text.toString().indexOf(words);
    assert.ok(from >= 0, `"${words}" is in the page`);
    const at = (index: number, assoc: number) => Buffer.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, index, assoc))).toString('base64');
    const anchor = { generation: head.generation, start: at(from, 0), end: at(from + words.length, -1) };
    doc.destroy();
    return expectStatus(await f.owner.request('POST', docCommentsPath(docId), { body: { anchor, quote: words, body } }), 201) as DocComment;
  } finally { await authority.close(); }
}

describe('a local client\'s changes in a Wiki page follow Ask me first (AG-3, C-85)', () => {
  before(async () => {
    f = await actionScene(pool);
    const me = expectStatus(await f.owner.request('GET', '/api/v1/me'), 200) as { user: { id: string } };
    owner = { id: me.user.id, email: '', browser: f.owner };
    jonas = await person('Jonas Shelves');
    await addMember(owner, f.workspaceId, jonas, 'member');
    await grant(owner, f.projectId, jonas, 'contributor');
    const docs = expect(await f.owner.request('GET', `/api/v1/projects/${f.projectId}/docs?limit=10&offset=0`), 200) as unknown as { items: { id: string; title: string }[] };
    docId = docs.items.find((item) => item.title === 'Release plan')!.id;
  });

  test('under Ask me first a file for a page waits: nobody else reads it and search holds nothing of it; Approve makes it the page\'s', async () => {
    await setMayDo('ask');
    const command = randomUUID();
    const content = 'Supplier prices for next quarter, not for the space yet.';
    const answer = await attach(command, 'prices.txt', content);
    assert.ok(waits(answer), `the client is told it waits: ${JSON.stringify(answer?.result)}`);
    const [staged] = await fileNamed('prices.txt');
    assert.ok(staged, 'its bytes are kept for the owner\'s OK');
    assert.deepEqual([staged!.doc_id, staged!.published_at], [null, null], 'not the page\'s and not published while it waits');
    assert.equal((await bytesOf(jonas.browser, staged!.id)).status, 404, 'another reader of the space gets nothing');
    assert.equal(await searchRows(staged!.id), 0, 'search holds neither its name nor its text');
    // A retry of the same command still waits, with one waiting change and one file.
    assert.match(text(await attach(command, 'prices.txt', content)), /waiting for your owner's OK/, 'a retry still waits');
    assert.equal(Number((await pool.query(`SELECT count(*)::int AS n FROM assistant_changes WHERE connection_id = $1 AND state = 'waiting' AND tool = 'flux_attach_file'`,
      [f.connectionId])).rows[0].n), 1);
    assert.equal((await fileNamed('prices.txt')).length, 1);

    const value = await approveWaiting(pool, f.owner, f.connectionId, 'answer.file.attach');
    assert.equal(value.fileId, staged!.id);
    const [kept] = await fileNamed('prices.txt');
    assert.equal(kept!.doc_id, docId, 'the owner\'s OK makes it the page\'s');
    assert.ok(kept!.published_at);
    assert.equal(kept!.expires_at, null);
    const read = await bytesOf(jonas.browser, staged!.id);
    assert.equal(read.status, 200);
    assert.equal(await read.text(), content);
  });

  test('with Ask me first off a file for a page is made at once, with its change line', async () => {
    await setMayDo('act');
    const made = toolValue(await attach(randomUUID(), 'shelf.txt', 'Front shelf: twelve jars.'));
    assert.equal(made.docId, docId);
    assert.match(String(made.markdown), new RegExp(`flux:file/${String(made.fileId)}`));
    assert.equal((await bytesOf(jonas.browser, String(made.fileId))).status, 200);
    const lines = (await pool.query(`SELECT state, operation FROM assistant_changes WHERE connection_id = $1 AND tool = 'flux_attach_file' AND object_title = 'shelf.txt'`,
      [f.connectionId])).rows as { state: string; operation: string }[];
    assert.deepEqual(lines, [{ state: 'applied', operation: 'answer.file.attach' }], 'its change line, as a run\'s file has');
  });

  test('under Ask me first an answer in a comment thread waits, and the owner\'s Approve posts it (C-85 (23))', async () => {
    await setMayDo('ask');
    const thread = await threadOn('Step two: compare.', 'Compare against what?');
    const command = { projectId: f.projectId, runtimeSessionId: f.runtimeSessionId, clientCommandId: randomUUID(), peerRequestClass: 'plan', sources: [] };
    const messages = async () => Number((await pool.query('SELECT count(*)::int AS n FROM doc_comment_messages WHERE comment_id = $1', [thread.id])).rows[0].n);
    const answer = await f.tool('flux_reply_to_comment', { ...command, docId, commentId: thread.id, body: 'Against last month\'s baseline.' });
    assert.ok(waits(answer), `the client is told it waits: ${JSON.stringify(answer?.result)}`);
    assert.equal(await messages(), 1, 'nothing is posted while it waits');
    await approveWaiting(pool, f.owner, f.connectionId, 'doc.comment.reply');
    assert.equal(await messages(), 2, 'Approve posts it');
    const bodies = (await pool.query('SELECT body FROM doc_comment_messages WHERE comment_id = $1 ORDER BY created_at, id', [thread.id])).rows.map((row) => row.body);
    assert.deepEqual(bodies, ['Compare against what?', 'Against last month\'s baseline.']);
  });
});
