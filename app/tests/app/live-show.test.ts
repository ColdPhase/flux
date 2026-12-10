import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import type { Conversation, Doc, LivePresentationPage, LivePresentationRef, WorkItem } from '@flux/contracts';
import { livePresentPath, livePresentationsPath, liveStopShowingPath } from '@flux/contracts';
import { liveAccess } from '../../apps/server/src/live/access.js';
import { liveRoutes } from '../../apps/server/src/live/routes.js';
import { liveSessionStore } from '../../apps/server/src/live/store.js';
import type { SessionResolver } from '../../apps/server/src/identity/index.js';
import { db, pool } from './support/db.js';
import { addMember, expectStatus, grant, person, project, workspace } from './support/people.js';

// C-79 (#1661, #1662): a Wiki page is shown live at a heading (`section`), the Show moves within the page without piling up rows, and
// Stop showing ends the presenter's Show for everyone, while nobody else can end it.
test('a live page is shown at a heading, moves in place, and only its presenter stops it', { timeout: 120_000 }, async () => {
  const owner = await person('live-show-owner');
  const reader = await person('live-show-reader');
  const outsider = await person('live-show-outsider');
  const ws = await workspace(owner, 'Live show');
  await addMember(owner, ws.id, reader, 'member');
  await addMember(owner, ws.id, outsider, 'member');
  const place = await project(owner, ws.id, 'Show project', 'restricted');
  await grant(owner, place.id, reader, 'contributor');
  const conversation = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/conversations`, {
    body: { body: 'Let us read the protocol together', clientMessageId: randomUUID() },
  }), 201) as Conversation;
  const doc = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/docs`, {
    body: { title: 'Synthetic protocol', body: '## One\n\nA\n\n## Two\n\nB\n\n## Three\n\nC' },
  }), 201) as Doc;
  const work = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/work`, {
    body: { title: 'Synthetic task' },
  }), 201) as WorkItem;
  const store = liveSessionStore(db);
  const session = await store.createOrGet({ kind: 'human', id: owner.id }, place.id,
    { type: 'conversation', id: conversation.id }, randomUUID(), async () => {});
  const identity = { async requirePrincipal(request: FastifyRequest) {
    return { principal: { kind: 'human' as const, id: String(request.headers['x-person-id'] ?? '') } };
  } } as SessionResolver;
  const app = Fastify({ logger: false });
  await app.register(liveRoutes, { sessions: identity, ports: {
    access: liveAccess(db), sessions: store, mediaUrl: 'wss://example.test',
    media: {
      async ensureRoom() {}, async requireRoom() {},
      async grant() { return { token: 'unused', expiresAt: new Date() }; },
      async participants() { return []; }, async occupancy() { return 0; },
      async removeAdmissions() {}, async setFollowing() {}, async setLink() {}, async deleteRoom() {},
    },
  } });
  const present = (personId: string, ref: unknown) => app.inject({
    method: 'POST', url: livePresentPath(session.id), headers: { 'x-person-id': personId }, payload: { ref, clientEventId: randomUUID() },
  });
  const read = async (personId: string, after?: string) => app.inject({
    method: 'GET', url: `${livePresentationsPath(session.id)}${after ? `?after=${after}` : ''}`, headers: { 'x-person-id': personId },
  });
  const stop = (personId: string) => app.inject({ method: 'POST', url: liveStopShowingPath(session.id), headers: { 'x-person-id': personId } });
  const rows = async () => (await pool.query<{ ref_section: number | null }>(
    'SELECT ref_section FROM live_presentations WHERE session_id = $1 ORDER BY created_at, id', [session.id])).rows.map((row) => row.ref_section);
  try {
    // The live page at its second heading: the reader gets the number, never the heading's words.
    const atTwo: LivePresentationRef = { type: 'material', id: doc.id, version: doc.version, section: 2 };
    assert.equal((await present(owner.id, atTwo)).statusCode, 204);
    const first = (await read(reader.id)).json<LivePresentationPage>();
    assert.deepEqual(first.items.map((item) => item.ref), [atTwo]);
    assert.equal(JSON.stringify(first).includes('Two'), false);
    const cursor = first.items[0]!.id;

    // The Show moves within the page: the place a moment ago goes with it, so one row stands for the page, and a reader whose next read
    // starts after the row that went is told so, to read the Show again from its start.
    const atThree: LivePresentationRef = { ...atTwo, section: 3 };
    assert.equal((await present(owner.id, atThree)).statusCode, 204);
    assert.deepEqual(await rows(), [3]);
    const gone = await read(reader.id, cursor);
    assert.equal(gone.statusCode, 404, gone.body);
    assert.equal(gone.json<{ code: string }>().code, 'LIVE_PRESENTATION_NOT_FOUND');
    assert.deepEqual((await read(reader.id)).json<LivePresentationPage>().items.map((item) => item.ref), [atThree]);

    // Another object is a new Show; the page's row stays as what was shown before it.
    const task: LivePresentationRef = { type: 'work', id: work.id, version: work.version };
    assert.equal((await present(owner.id, task)).statusCode, 204);
    assert.deepEqual(await rows(), [3, null]);
    // A saved version (History) carries no heading and reads as before.
    const version: LivePresentationRef = { type: 'material', id: doc.id, version: doc.version };
    assert.equal((await present(reader.id, version)).statusCode, 204);
    assert.deepEqual((await read(reader.id)).json<LivePresentationPage>().items.at(-1)!.ref, version);

    // A heading is a Wiki page's only, and a number the Contents can have.
    assert.equal((await present(owner.id, { ...task, section: 1 })).statusCode, 400);
    assert.equal((await present(owner.id, { ...atTwo, section: 1000 })).statusCode, 400);
    assert.equal((await present(owner.id, { ...atTwo, section: -1 })).statusCode, 400);

    // Only the person whose Show is the current one ends it: the owner's Show was replaced by the reader's, so the owner's stop changes
    // nothing, and someone outside the space is not told the call exists.
    assert.equal((await stop(owner.id)).statusCode, 204);
    assert.equal((await rows()).length, 3);
    assert.equal((await stop(outsider.id)).statusCode, 404);
    assert.equal((await rows()).length, 3);
    // The reader stops their own: the call has no Show for anyone, and the next read finds none.
    assert.equal((await stop(reader.id)).statusCode, 204);
    assert.deepEqual(await rows(), []);
    assert.deepEqual((await read(owner.id)).json<LivePresentationPage>().items, []);
    assert.equal((await stop(reader.id)).statusCode, 204, 'stopping again changes nothing');
  } finally { await app.close(); }
});
