import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import type { Conversation } from '@flux/contracts';
import { liveLinkPath } from '@flux/contracts';
import { liveAccess } from '../../apps/server/src/live/access.js';
import { createLiveMedia, liveMediaConfig, participantIdentity } from '../../apps/server/src/live/media.js';
import { liveRoutes } from '../../apps/server/src/live/routes.js';
import { liveSessionStore } from '../../apps/server/src/live/store.js';
import type { SessionResolver } from '../../apps/server/src/identity/index.js';
import { db } from './support/db.js';
import { addMember, expectStatus, grant, person, project, workspace } from './support/people.js';

// C-88 (#1700): a weak link is one attribute of the person's media participants, written by the server (a client has no write access to its
// own attributes), and the media adapter writes it to every participant of that person and to nobody else's.
test('the media adapter writes the link field to each of the person\'s participants and removes it when the link is good', async () => {
  const room = `live_${randomUUID().replaceAll('-', '')}`;
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const first = participantIdentity('user-a', 'A'.repeat(22));
  const second = participantIdentity('user-a', 'B'.repeat(22));
  const other = participantIdentity('user-b', 'C'.repeat(22));
  const held = [first, second, other].map((identity) => ({ identity, state: 'ACTIVE', metadata: 'x', joinedAt: '1' }));
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += String(chunk); });
    request.on('end', () => {
      const method = /\/twirp\/livekit\.RoomService\/(\w+)/.exec(request.url ?? '')?.[1] ?? '';
      const body = JSON.parse(raw || '{}') as { room?: string; identity?: string };
      calls.push({ method, body });
      response.setHeader('content-type', 'application/json');
      if (method === 'ListParticipants') return void response.end(JSON.stringify({ participants: body.room === room ? held : [] }));
      response.end(JSON.stringify({ identity: body.identity }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const media = createLiveMedia(liveMediaConfig({ FLUX_LIVEKIT_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      FLUX_LIVEKIT_API_KEY: 'linktestkey', FLUX_LIVEKIT_API_SECRET: 'linktestsecretwithatleast32characters',
      FLUX_LIVEKIT_ALLOW_INSECURE_LOCAL: 'true' }, 'http://127.0.0.1:18129'));
    await media.setLink(room, 'user-a', true);
    const updates = () => calls.filter((call) => call.method === 'UpdateParticipant');
    assert.deepEqual(updates().map((call) => call.body.identity).sort(), [first, second].sort(), 'both windows of the person, nobody else');
    for (const update of updates()) assert.deepEqual(update.body.attributes, { link: 'weak' });
    // The empty value is what the media server reads as "remove the field".
    calls.length = 0;
    await media.setLink(room, 'user-a', false);
    for (const update of updates()) assert.deepEqual(update.body.attributes, { link: '' });
    assert.equal(updates().length, 2);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('Link is a member\'s call: it writes the caller\'s own field, in this call\'s room, and nothing else', { timeout: 120_000 }, async () => {
  const owner = await person('live-link-owner');
  const reader = await person('live-link-reader');
  const outsider = await person('live-link-outsider');
  const ws = await workspace(owner, 'Live link');
  await addMember(owner, ws.id, reader, 'member');
  await addMember(owner, ws.id, outsider, 'member');
  const place = await project(owner, ws.id, 'Link project', 'restricted');
  await grant(owner, place.id, reader, 'contributor');
  const conversation = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/conversations`, {
    body: { body: 'A call on a weak link', clientMessageId: randomUUID() },
  }), 201) as Conversation;
  const store = liveSessionStore(db);
  const session = await store.createOrGet({ kind: 'human', id: owner.id }, place.id,
    { type: 'conversation', id: conversation.id }, randomUUID(), async () => {});
  const writes: { roomId: string; userId: string; weak: boolean }[] = [];
  const media = {
    async ensureRoom() {}, async requireRoom() {},
    async grant() { return { token: 'unused', expiresAt: new Date() }; },
    async participants() { return []; }, async occupancy() { return 0; },
    async removeAdmissions() {}, async deleteRoom() {}, async setFollowing() {},
    async setLink(roomId: string, userId: string, weak: boolean) { writes.push({ roomId, userId, weak }); },
  };
  const identity = { async requirePrincipal(request: FastifyRequest) {
    return { principal: { kind: 'human' as const, id: String(request.headers['x-person-id'] ?? '') } };
  } } as SessionResolver;
  const app = Fastify({ logger: false });
  await app.register(liveRoutes, { sessions: identity, ports: { access: liveAccess(db), sessions: store, mediaUrl: 'wss://example.test', media } });
  const link = (personId: string, body: unknown) => app.inject({
    method: 'POST', url: liveLinkPath(session.id), headers: { 'x-person-id': personId }, payload: body as object });
  try {
    assert.equal((await link(reader.id, { weak: true })).statusCode, 204);
    assert.equal((await link(reader.id, { weak: false })).statusCode, 204);
    assert.deepEqual(writes, [{ roomId: session.roomId, userId: reader.id, weak: true }, { roomId: session.roomId, userId: reader.id, weak: false }]);
    // Someone with no access to the space is not told the call exists, and nothing is written for them.
    assert.equal((await link(outsider.id, { weak: true })).statusCode, 404);
    assert.equal(writes.length, 2);
    // A yes or a no: no body without one, and no word for it that is neither.
    for (const body of [{}, { weak: 'yes' }, { weak: {} }]) assert.equal((await link(reader.id, body)).statusCode, 400, JSON.stringify(body));
    assert.equal(writes.length, 2);
  } finally { await app.close(); }
});
