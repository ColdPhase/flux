import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import * as Y from 'yjs';
import {
  DOC_COMMENT_EVENTS, NOTIFICATION_PREFERENCES_PATH, docCommentMessagesPath, docCommentResolvedPath, docCommentsPath, projectExportPath,
  type Doc, type DocComment, type DocCommentAnchor, type DocComments, type Project, type SearchResponse, type WikiTextEnvelope,
} from '@flux/contracts';
import { wikiAuthority } from '../../apps/server/src/editing/authority.js';
import type { SessionContext } from '../../apps/server/src/identity/session.js';
import { pool } from './support/db.js';
import { createSealed, installTestSeals, passphrase } from './support/encryption.js';
import { addMember, expectStatus, grant, person, project, workspace, type Person } from './support/people.js';
import { expect, toolValue } from './support/mcp.js';
import { actionScene, toolFailure } from './support/mcp-actions.js';
import { waitFor } from './support/wait.js';

// Comments on a passage of a Wiki page (C-85, #1648; founder decision, Hubert, 2026-12-08): everyone who reads the page starts and answers a
// thread; the thread's author and anyone who edits the page resolve it; a thread never changes the page's text or its versions; its passage is
// two Yjs relative positions in the page's shared text, carried by the server when a native write replaces the text; the messages notify, are
// searched, exported and read and answered by a local client as its owner. Synthetic content only.

const BODY = 'Late returns\n\nWe keep only what a new tool costs. After a month, the deposit pays for a new one and the rest goes back.\n\nTag it red and tell the workshop.\n';
const PASSAGE = 'the deposit pays for a new one';
const code = (response: { json: unknown }) => (response.json as { code?: string } | null)?.code;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

async function context(userId: string): Promise<SessionContext> {
  const [session] = (await pool.query('SELECT id,expires_at FROM auth_sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [userId])).rows;
  const [row] = (await pool.query('SELECT name,email FROM auth_users WHERE id=$1', [userId])).rows;
  return { sessionId: session.id, expiresAt: session.expires_at, principal: { kind: 'human', id: userId }, user: { id: userId, ...row } };
}

type Authority = ReturnType<typeof wikiAuthority>;
/** One writer's replica of the page's shared room: opened, enrolled, and sending its own edits. */
async function room(authority: Authority, userId: string, docId: string) {
  const who = await context(userId);
  const head = await authority.bootstrap(who, docId);
  const doc = new Y.Doc();
  await authority.enroll(who, docId, { generation: head.generation, replicaId: doc.clientID });
  Y.applyUpdate(doc, Buffer.from(head.checkpoint, 'base64'));
  const text = doc.getText('body');
  const undo = new Y.UndoManager(text, { captureTimeout: 0 });
  const send = async (before: Uint8Array) => {
    const bytes = Y.encodeStateAsUpdate(doc, before);
    const envelope: WikiTextEnvelope = { workspace: head.workspaceId, kind: 'wiki', room: head.resourceId, generation: head.generation, actor: userId,
      operation: 'text', uuid: randomUUID(), replica: doc.clientID, parameters: null };
    await authority.submit(who, docId, envelope, bytes, authority.reserve(bytes));
  };
  return {
    head, doc, text,
    anchor(words: string): DocCommentAnchor {
      const from = text.toString().indexOf(words);
      assert.ok(from >= 0, `"${words}" is in the page`);
      const at = (index: number, assoc: number) => b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, index, assoc)));
      return { generation: head.generation, start: at(from, 0), end: at(from + words.length, -1) };
    },
    /** The passage of an anchor in this replica's text, or null when its words are all gone; read as the web and the server read it (C-85 (17)). */
    passage(anchor: DocCommentAnchor) {
      const at = (encoded: string) => Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from(encoded, 'base64')), doc, false)?.index ?? null;
      const from = at(anchor.start), to = at(anchor.end);
      return from !== null && to !== null && to > from ? text.toString().slice(from, to) : null;
    },
    async edit(change: (text: Y.Text) => void) { const before = Y.encodeStateVector(doc); change(text); await send(before); },
    async undoLast() { const before = Y.encodeStateVector(doc); undo.undo(); await send(before); },
    /** Takes in what another replica sent. */
    merge(other: { doc: Y.Doc }) { Y.applyUpdate(doc, Y.encodeStateAsUpdate(other.doc)); },
    close() { undo.destroy(); doc.destroy(); },
  };
}

async function scene(label: string) {
  const [owner, member, guest, outsider] = await Promise.all([`${label}-owner`, `${label}-member`, `${label}-guest`, `${label}-outsider`].map(person));
  const ws = await workspace(owner, 'Tool library');
  await addMember(owner, ws.id, member, 'member');
  await addMember(owner, ws.id, outsider, 'member');
  await addMember(owner, ws.id, guest, 'guest');
  const place = await project(owner, ws.id, 'Lending', 'restricted');
  await grant(owner, place.id, member, 'contributor');
  await grant(owner, place.id, guest, 'contributor');
  const doc = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/docs`, { body: { title: 'Late returns', body: BODY } }), 201) as Doc;
  return { owner, member, guest, outsider, ws, place, doc };
}

const start = (who: Person, docId: string, anchor: DocCommentAnchor, body: string, quote = PASSAGE) => who.browser.request('POST', docCommentsPath(docId), { body: { anchor, quote, body } });
const list = async (who: Person, docId: string) => (expectStatus(await who.browser.request('GET', docCommentsPath(docId)), 200) as DocComments).comments;
const pageState = async (docId: string) => ({
  material: (await pool.query('SELECT current_version, updated_at FROM project_materials WHERE id=$1', [docId])).rows,
  versions: (await pool.query('SELECT version FROM project_material_versions WHERE material_id=$1 ORDER BY version', [docId])).rows,
  head: (await pool.query('SELECT generation, sequence, body, saved_version FROM doc_live_heads WHERE doc_id=$1', [docId])).rows,
});
const events = async (docId: string) => (await pool.query<{ kind: string }>("SELECT kind FROM events WHERE data->>'docId'=$1 AND kind LIKE 'project.doc_comment_%' ORDER BY seq", [docId])).rows.map((row) => row.kind);

test('everyone who reads the page starts and answers a thread; the text and versions never change; the author or an editor resolves it', { timeout: 30_000 }, async () => {
  const f = await scene('dc-flow');
  const authority = wikiAuthority({ pool });
  const writer = await room(authority, f.owner.id, f.doc.id);
  try {
    const anchor = writer.anchor(PASSAGE);
    const before = await pageState(f.doc.id);

    const started = expectStatus(await start(f.guest, f.doc.id, anchor, 'Do we keep the whole deposit, or only what a new drill costs?'), 201) as DocComment;
    assert.deepEqual([started.docId, started.projectId, started.quote, started.anchor, started.removed, started.startedOnVersion, started.author.id, started.resolved, started.canResolve],
      [f.doc.id, f.place.id, PASSAGE, anchor, false, 1, f.guest.id, null, true]);
    assert.deepEqual(started.messages.map((message) => [message.author.id, message.body]), [[f.guest.id, 'Do we keep the whole deposit, or only what a new drill costs?']]);
    assert.equal(writer.passage(started.anchor!), PASSAGE, 'the anchor names the selected words');

    const answered = expectStatus(await f.member.browser.request('POST', docCommentMessagesPath(started.id), { body: { body: 'Only what a new one costs. The rest goes back.' } }), 201) as DocComment;
    assert.deepEqual(answered.messages.map((message) => message.author.id), [f.guest.id, f.member.id]);
    assert.deepEqual(await pageState(f.doc.id), before, 'starting and answering a thread changes no text, no version and no shared head');

    const read = await list(f.owner, f.doc.id);
    assert.deepEqual(read.map((thread) => [thread.id, thread.messages.length, thread.canResolve]), [[started.id, 2, true]]);

    // Someone who cannot read the page is told it is not there, whatever they ask.
    for (const response of [
      await f.outsider.browser.request('GET', docCommentsPath(f.doc.id)),
      await start(f.outsider, f.doc.id, anchor, 'Can I see this?'),
    ]) { assert.equal(response.status, 404); assert.equal(code(response), 'DOC_NOT_FOUND'); }
    for (const response of [
      await f.outsider.browser.request('POST', docCommentMessagesPath(started.id), { body: { body: 'Hello?' } }),
      await f.outsider.browser.request('PUT', docCommentResolvedPath(started.id), { body: { resolved: true } }),
    ]) { assert.equal(response.status, 404); assert.equal(code(response), 'COMMENT_NOT_FOUND'); }

    // Words are needed, and a passage of this page's text as it is now.
    assert.equal(code(await start(f.member, f.doc.id, anchor, '   ')), 'COMMENT_EMPTY');
    assert.equal(code(await start(f.member, f.doc.id, { ...anchor, start: 'bm90IGEgcG9zaXRpb24=' }, 'Hmm')), 'COMMENT_PASSAGE_INVALID');
    const stale = await start(f.member, f.doc.id, { ...anchor, generation: randomUUID() }, 'On an older text');
    assert.deepEqual([stale.status, code(stale)], [409, 'DOC_LIVE_GENERATION_CHANGED']);

    // An editor resolves it, and its author reopens it; doing what is already done records nothing.
    const resolved = expectStatus(await f.member.browser.request('PUT', docCommentResolvedPath(started.id), { body: { resolved: true } }), 200) as DocComment;
    assert.equal(resolved.resolved?.by?.id, f.member.id);
    expectStatus(await f.member.browser.request('PUT', docCommentResolvedPath(started.id), { body: { resolved: true } }), 200);
    const reopened = expectStatus(await f.guest.browser.request('PUT', docCommentResolvedPath(started.id), { body: { resolved: false } }), 200) as DocComment;
    assert.equal(reopened.resolved, null);
    assert.deepEqual(await events(f.doc.id), [DOC_COMMENT_EVENTS.posted, DOC_COMMENT_EVENTS.posted, DOC_COMMENT_EVENTS.resolved, DOC_COMMENT_EVENTS.resolved]);
    assert.deepEqual(await pageState(f.doc.id), before, 'resolving changes nothing of the page either');
  } finally { writer.close(); await authority.close(); }
});

test('the passage moves with concurrent edits; deleted words keep the thread on removed text, and Undo of the deletion leaves it there for everyone', { timeout: 30_000 }, async () => {
  const f = await scene('dc-anchor');
  const authority = wikiAuthority({ pool });
  const ada = await room(authority, f.owner.id, f.doc.id);
  const jon = await room(authority, f.member.id, f.doc.id);
  try {
    const anchor = ada.anchor(PASSAGE);
    const thread = expectStatus(await start(f.member, f.doc.id, anchor, 'Is this still true?'), 201) as DocComment;
    // Two people write at once around the passage: before it, and inside the sentence after it.
    await ada.edit((text) => text.insert(0, 'Read this first. '));
    await jon.edit((text) => text.insert(text.toString().indexOf(' and the rest'), ', at most'));
    ada.merge(jon); jon.merge(ada);
    assert.equal(ada.text.toString(), jon.text.toString());
    for (const replica of [ada, jon]) assert.equal(replica.passage(thread.anchor!), PASSAGE, 'the passage keeps its words on every replica');
    const [listed] = await list(f.owner, f.doc.id);
    assert.deepEqual([listed!.anchor, listed!.removed], [anchor, false], 'the server keeps the positions, not offsets');

    // Every word of the passage is deleted: the thread stays and its two positions meet.
    await ada.edit((text) => { const at = text.toString().indexOf(PASSAGE); text.delete(at, PASSAGE.length); });
    jon.merge(ada);
    for (const replica of [ada, jon]) assert.equal(replica.passage(thread.anchor!), null, 'on removed text');
    assert.equal((await list(f.member, f.doc.id)).length, 1, 'the thread is still listed');
    expectStatus(await f.owner.browser.request('POST', docCommentMessagesPath(thread.id), { body: { body: 'It was removed on purpose.' } }), 201);
    // Undo brings the words back as new characters: no replica follows them, the one that undid included, so the thread stays on removed text
    // for everyone alike and never lands on other words (C-85 (17), yjs#638).
    await ada.undoLast();
    jon.merge(ada);
    assert.equal(jon.text.toString(), ada.text.toString());
    assert.ok(jon.text.toString().includes(PASSAGE), 'Undo brought the words back');
    for (const replica of [ada, jon]) assert.equal(replica.passage(thread.anchor!), null, 'the thread stays on removed text');
  } finally { ada.close(); jon.close(); await authority.close(); }
});

test('starting a thread never deadlocks with a save of the page: it takes the page\'s row before its shared text, as a save does', { timeout: 30_000 }, async () => {
  const f = await scene('dc-lock');
  const authority = wikiAuthority({ pool });
  const writer = await room(authority, f.owner.id, f.doc.id);
  const save = await pool.connect();
  try {
    const anchor = writer.anchor(PASSAGE);
    // A save of the page holds its row FOR UPDATE and then asks for the head. The thread being started must wait for the row before it takes the
    // head: holding the head first (and the row after, for its foreign key) made the two wait on each other, and one died with a deadlock (500).
    await save.query('BEGIN');
    await save.query('SELECT 1 FROM project_materials WHERE id=$1 FOR UPDATE', [f.doc.id]);
    const starting = start(f.member, f.doc.id, anchor, 'Does the deposit cover a new drill?');
    await new Promise((resolve) => setTimeout(resolve, 500));
    await save.query('SELECT 1 FROM doc_live_heads WHERE doc_id=$1 FOR UPDATE', [f.doc.id]);
    await save.query('COMMIT');
    expectStatus(await starting, 201);
  } finally { await save.query('ROLLBACK').catch(() => undefined); save.release(); writer.close(); await authority.close(); }
});

test('a thread takes the space\'s access rows before the page\'s row, as a save does: waiting for them it holds nothing of the page', { timeout: 30_000 }, async () => {
  const f = await scene('dc-access');
  const authority = wikiAuthority({ pool });
  const writer = await room(authority, f.owner.id, f.doc.id);
  const grants = await pool.connect();
  const save = await pool.connect();
  try {
    const anchor = writer.anchor(PASSAGE);
    // Someone changes who has access to the space: its row is held until they commit (a grant or a removal takes it first).
    await grants.query('BEGIN');
    await grants.query('SELECT 1 FROM projects WHERE id=$1 FOR NO KEY UPDATE', [f.place.id]);
    const starting = start(f.member, f.doc.id, anchor, 'Does the deposit cover a new drill?');
    await new Promise((resolve) => setTimeout(resolve, 500));
    // A save of the page takes the access rows and then the page's row FOR UPDATE: the thread waiting for the access rows must not hold the page's
    // row meanwhile (it did, and a save that had its access rows and waited for the row closed a circle with it).
    await save.query('BEGIN');
    await save.query('SELECT 1 FROM project_materials WHERE id=$1 FOR UPDATE NOWAIT', [f.doc.id]);
    await save.query('ROLLBACK');
    await grants.query('COMMIT');
    expectStatus(await starting, 201);
  } finally {
    await grants.query('ROLLBACK').catch(() => undefined); await save.query('ROLLBACK').catch(() => undefined);
    grants.release(); save.release(); writer.close(); await authority.close();
  }
});

test('a native write carries each passage into the new text; one whose words are gone is on removed text for good', { timeout: 30_000 }, async () => {
  const f = await scene('dc-native');
  const authority = wikiAuthority({ pool });
  const first = await room(authority, f.owner.id, f.doc.id);
  try {
    const kept = expectStatus(await start(f.member, f.doc.id, first.anchor(PASSAGE), 'Keep this rule?'), 201) as DocComment;
    const gone = expectStatus(await start(f.member, f.doc.id, first.anchor('Tag it red'), 'Which tag?', 'Tag it red'), 201) as DocComment;
    // The API's whole text (as an agent's or Add to docs): a line above, the passage unchanged, and the last paragraph rewritten.
    const changed = `Updated for the new season.\n\n${BODY.replace('Tag it red and tell the workshop.', 'Bring broken tools to the workshop on Saturday.')}`;
    expectStatus(await f.owner.browser.request('PATCH', `/api/v1/docs/${f.doc.id}`, { body: { body: changed }, headers: { 'if-match': '"1"' } }), 200);
    const second = await room(authority, f.owner.id, f.doc.id);
    try {
      assert.notEqual(second.head.generation, first.head.generation, 'the write started a new generation of the shared text');
      const threads = await list(f.member, f.doc.id);
      const carried = threads.find((thread) => thread.id === kept.id)!;
      assert.equal(carried.anchor?.generation, second.head.generation);
      assert.equal(second.passage(carried.anchor!), PASSAGE, 'the passage is the same words in the new text');
      const removed = threads.find((thread) => thread.id === gone.id)!;
      assert.deepEqual([removed.anchor, removed.removed, removed.quote], [null, true, 'Tag it red'], 'on removed text, with its quote');
      expectStatus(await f.guest.browser.request('POST', docCommentMessagesPath(gone.id), { body: { body: 'Still answered after its words went.' } }), 201);
      const version = expectStatus(await f.owner.browser.request('GET', `/api/v1/docs/${f.doc.id}`), 200) as Doc;
      assert.equal(version.version, 2, 'a native write is a version; a thread made none');
    } finally { second.close(); }
  } finally { first.close(); await authority.close(); }
});

test('a message notifies the people it names and those in the thread; search and export carry it; readers only', { timeout: 60_000 }, async () => {
  const f = await scene('dc-notice');
  for (const someone of [f.owner, f.member, f.guest]) expectStatus(await someone.browser.request('PATCH', NOTIFICATION_PREFERENCES_PATH, { body: { level: 'everything' } }), 200);
  const memberName = (await pool.query<{ name: string }>('SELECT name FROM auth_users WHERE id=$1', [f.member.id])).rows[0]!.name;
  const authority = wikiAuthority({ pool });
  const writer = await room(authority, f.owner.id, f.doc.id);
  try {
    const thread = expectStatus(await start(f.guest, f.doc.id, writer.anchor(PASSAGE), `@${memberName} does the kiwiberry deposit cover a new drill?`), 201) as DocComment;
    const notices = async (who: Person) => (await pool.query<{ reason: string; url: string; title: string }>('SELECT reason, url, title FROM notifications WHERE user_id=$1 AND url LIKE $2 ORDER BY created_at',
      [who.id, `%?comment=${thread.id}`])).rows;
    const asked = await waitFor(async () => (await notices(f.member))[0], 'the named person is asked');
    assert.equal(asked.reason, 'question');
    assert.equal(asked.url, `/projects/${f.place.id}/docs/${f.doc.id}?comment=${thread.id}`);
    assert.match(asked.title, /asked you on “Late returns”$/);
    expectStatus(await f.member.browser.request('POST', docCommentMessagesPath(thread.id), { body: { body: 'Only the drill, the rest goes back.' } }), 201);
    const reply = await waitFor(async () => (await notices(f.guest)).find((row) => row.reason === 'reply'), 'the thread\'s starter hears the answer');
    assert.match(reply.title, /commented on “Late returns”$/);
    assert.equal((await notices(f.outsider)).length, 0, 'someone who cannot read the page hears nothing');

    // Search: the words of a comment find its thread for the page's readers, and for nobody else.
    const found = await waitFor(async () => (expectStatus(await f.owner.browser.request('GET', '/api/v1/search?q=kiwiberry'), 200) as SearchResponse).items.find((item) => item.kind === 'comment'), 'the comment in Search');
    assert.deepEqual(found.target, { type: 'doc_comment', projectId: f.place.id, docId: f.doc.id, commentId: thread.id });
    assert.equal((expectStatus(await f.outsider.browser.request('GET', '/api/v1/search?q=kiwiberry'), 200) as SearchResponse).items.length, 0);

    // Export: the page carries its threads with their messages.
    const exported = expectStatus(await f.owner.browser.request('GET', projectExportPath(f.place.id)), 200) as { docs: { id: string; comments?: { id: string; quote: string; messages: { body: string }[] }[] }[] };
    const page = exported.docs.find((doc) => doc.id === f.doc.id)!;
    assert.deepEqual(page.comments?.map((comment) => [comment.id, comment.quote, comment.messages.length]), [[thread.id, PASSAGE, 2]]);
  } finally { writer.close(); await authority.close(); }
});

test('in an encrypted space the quote and the messages are sealed at rest and still read and found', { timeout: 60_000 }, async () => {
  // The live room is opened in this process, which reads the space's sealed text with the keyring the API unlocked.
  await installTestSeals();
  const ada = await person('dc-sealed');
  const ws = (await createSealed(ada, 'Sealed tool library', passphrase())).workspace.id;
  const place = expectStatus(await ada.browser.request('POST', `/api/v1/workspaces/${ws}/projects`, { body: { name: 'Lending', visibility: 'workspace' } }), 201) as Project;
  const doc = expectStatus(await ada.browser.request('POST', `/api/v1/projects/${place.id}/docs`, { body: { title: 'Late returns', body: BODY } }), 201) as Doc;
  const authority = wikiAuthority({ pool });
  const writer = await room(authority, ada.id, doc.id);
  try {
    const thread = expectStatus(await start(ada, doc.id, writer.anchor(PASSAGE), 'The gooseberry rule needs a date.'), 201) as DocComment;
    const stored = (await pool.query<{ quote: string; body: string }>('SELECT c.quote, m.body FROM doc_comments c JOIN doc_comment_messages m ON m.comment_id=c.id WHERE c.id=$1', [thread.id])).rows[0]!;
    assert.ok(!stored.quote.includes('deposit') && !stored.body.includes('gooseberry'), 'the words are sealed at rest');
    assert.deepEqual((await list(ada, doc.id)).map((item) => [item.quote, item.messages[0]!.body]), [[PASSAGE, 'The gooseberry rule needs a date.']]);
    const found = await waitFor(async () => (expectStatus(await ada.browser.request('GET', '/api/v1/search?q=gooseberry'), 200) as SearchResponse).items.find((item) => item.kind === 'comment'), 'the sealed comment in Search');
    assert.equal(found.target.type, 'doc_comment');
  } finally { writer.close(); await authority.close(); }
});

test('a local client reads a page\'s open threads and answers one as its owner, marked via the client', { timeout: 30_000 }, async () => {
  const f = await actionScene(pool);
  const ownerId = (expect(await f.owner.request('GET', '/api/v1/me'), 200) as unknown as { user: { id: string } }).user.id;
  const docs = expect(await f.owner.request('GET', `/api/v1/projects/${f.projectId}/docs?limit=10&offset=0`), 200) as unknown as { items: { id: string; title: string }[] };
  const docId = docs.items.find((item) => item.title === 'Release plan')!.id;
  const authority = wikiAuthority({ pool });
  const writer = await room(authority, ownerId, docId);
  try {
    const anchor = writer.anchor('Step two: compare.');
    const thread = expect(await f.owner.request('POST', docCommentsPath(docId), { body: { anchor, quote: 'Step two: compare.', body: 'Compare against what?' } }), 201) as unknown as DocComment;
    const page = toolValue(await f.tool('flux_get_doc', { projectId: f.projectId, id: docId }));
    assert.deepEqual((page.comments as { id: string; quote: string; passage: string | null; messages: { body: string }[] }[]).map((item) => [item.id, item.quote, item.passage, item.messages.map((message) => message.body)]),
      [[thread.id, 'Step two: compare.', 'Step two: compare.', ['Compare against what?']]]);

    const command = { projectId: f.projectId, runtimeSessionId: f.runtimeSessionId, clientCommandId: randomUUID(), peerRequestClass: 'plan', sources: [] };
    const answered = toolValue(await f.tool('flux_reply_to_comment', { ...command, docId, commentId: thread.id, body: 'Against last month\'s baseline.' }));
    assert.equal(answered.commentId, thread.id);
    const [after] = (expect(await f.owner.request('GET', docCommentsPath(docId)), 200) as unknown as DocComments).comments;
    assert.deepEqual(after!.messages.map((message) => [message.author.id, message.author.via ?? null, message.body]),
      [[ownerId, null, 'Compare against what?'], [ownerId, 'Test client', 'Against last month\'s baseline.']], 'the owner is the author, marked via the client');
    // The same command again is the stored outcome, not a second message.
    assert.deepEqual(toolValue(await f.tool('flux_reply_to_comment', { ...command, docId, commentId: thread.id, body: 'Against last month\'s baseline.' })), { ...answered, replayed: true });
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM doc_comment_messages WHERE comment_id=$1', [thread.id])).rows[0].n, 2);
    // A thread of another page, or a guessed one, is not there.
    assert.equal(toolFailure(await f.tool('flux_reply_to_comment', { ...command, clientCommandId: randomUUID(), docId, commentId: randomUUID(), body: 'Hello' })).code, 'COMMENT_NOT_FOUND');
  } finally { writer.close(); await authority.close(); }
});
