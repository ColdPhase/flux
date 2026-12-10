import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import type { Conversation, Doc, LivePresentationPage, LivePresentationRef } from '@flux/contracts';
import { liveFollowingPath, livePresentPath, livePresentationsPath } from '@flux/contracts';
import { liveAccess } from '../../apps/server/src/live/access.js';
import { createLiveMedia, liveMediaConfig, participantIdentity } from '../../apps/server/src/live/media.js';
import { liveRoutes } from '../../apps/server/src/live/routes.js';
import { endShowWhenLeft } from '../../apps/server/src/live/show-end.js';
import { liveSessionStore } from '../../apps/server/src/live/store.js';
import type { SessionResolver } from '../../apps/server/src/identity/index.js';
import { db } from './support/db.js';
import { addMember, expectStatus, grant, person, project, workspace } from './support/people.js';

// C-87 (#1722): who follows whom is one attribute of the follower's media participant, written by the server, and the media adapter
// writes it to every participant of the follower and to nobody else's.
test('the media adapter writes the follow field to each of the follower\'s participants, and announces a newcomer without keeping anything', async () => {
  const room = `live_${randomUUID().replaceAll('-', '')}`;
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const held = new Map<string, { identity: string; state: string; metadata: string; joinedAt: string }[]>();
  const first = participantIdentity('user-a', 'A'.repeat(22));
  const second = participantIdentity('user-a', 'B'.repeat(22));
  const other = participantIdentity('user-b', 'C'.repeat(22));
  held.set(room, [first, second, other].map((identity) => ({ identity, state: 'ACTIVE', metadata: 'x', joinedAt: '1' })));
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += String(chunk); });
    request.on('end', () => {
      const method = /\/twirp\/livekit\.RoomService\/(\w+)/.exec(request.url ?? '')?.[1] ?? '';
      const body = JSON.parse(raw || '{}') as { room?: string; identity?: string };
      calls.push({ method, body });
      response.setHeader('content-type', 'application/json');
      if (method === 'ListParticipants') return void response.end(JSON.stringify({ participants: held.get(body.room ?? '') ?? [] }));
      if (method === 'UpdateParticipant' && !held.get(body.room ?? '')?.some((participant) => participant.identity === body.identity))
        return void response.writeHead(404).end(JSON.stringify({ code: 'not_found', msg: 'participant not found' }));
      response.end(JSON.stringify({ identity: body.identity }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const media = createLiveMedia(liveMediaConfig({ FLUX_LIVEKIT_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      FLUX_LIVEKIT_API_KEY: 'followtestkey', FLUX_LIVEKIT_API_SECRET: 'followtestsecretwithatleast32characters',
      FLUX_LIVEKIT_ALLOW_INSECURE_LOCAL: 'true' }, 'http://127.0.0.1:18129'));
    await media.setFollowing(room, 'user-a', 'user-b');
    const updates = calls.filter((call) => call.method === 'UpdateParticipant');
    assert.deepEqual(updates.map((call) => call.body.identity).sort(), [first, second].sort(), 'both windows of the follower, nobody else');
    for (const update of updates) assert.deepEqual(update.body.attributes, { following: 'user-b' });
    // Stopping writes the empty value, which the media server reads as "remove the field".
    calls.length = 0;
    await media.setFollowing(room, 'user-a', null);
    for (const update of calls.filter((call) => call.method === 'UpdateParticipant')) assert.deepEqual(update.body.attributes, { following: '' });

    // A newcomer's announcement keeps no field, and nothing of what the person set meanwhile is touched.
    calls.length = 0;
    await media.announceParticipant(room, other);
    assert.deepEqual(calls.map((call) => ({ method: call.method, attributes: call.body.attributes })), [{ method: 'UpdateParticipant', attributes: { announce: '' } }]);
    // A participant that left meanwhile is not an error.
    await media.announceParticipant(room, participantIdentity('user-gone', 'D'.repeat(22)));
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('Follow is a member\'s call, a closed tab ends only its presenter\'s Show, and another window keeps it', { timeout: 120_000 }, async () => {
  const owner = await person('live-follow-owner');
  const reader = await person('live-follow-reader');
  const outsider = await person('live-follow-outsider');
  const ws = await workspace(owner, 'Live follow');
  await addMember(owner, ws.id, reader, 'member');
  await addMember(owner, ws.id, outsider, 'member');
  const place = await project(owner, ws.id, 'Follow project', 'restricted');
  await grant(owner, place.id, reader, 'contributor');
  const conversation = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/conversations`, {
    body: { body: 'Let us read it together', clientMessageId: randomUUID() },
  }), 201) as Conversation;
  const doc = expectStatus(await owner.browser.request('POST', `/api/v1/projects/${place.id}/docs`, {
    body: { title: 'Synthetic follow page', body: '## One\n\nA\n\n## Two\n\nB' },
  }), 201) as Doc;
  const store = liveSessionStore(db);
  const session = await store.createOrGet({ kind: 'human', id: owner.id }, place.id,
    { type: 'conversation', id: conversation.id }, randomUUID(), async () => {});
  const writes: { roomId: string; userId: string; presenterId: string | null }[] = [];
  const inRoom = new Set<string>([owner.id, reader.id]);
  const media = {
    async ensureRoom() {}, async requireRoom() {},
    async grant() { return { token: 'unused', expiresAt: new Date() }; },
    async participants() { return [...inRoom].map((userId) => ({ userId, joinedAt: new Date().toISOString() })); },
    async occupancy() { return inRoom.size; },
    async removeAdmissions() {}, async deleteRoom() {},
    async setFollowing(roomId: string, userId: string, presenterId: string | null) { writes.push({ roomId, userId, presenterId }); },
    async setLink() {},
  };
  const identity = { async requirePrincipal(request: FastifyRequest) {
    return { principal: { kind: 'human' as const, id: String(request.headers['x-person-id'] ?? '') } };
  } } as SessionResolver;
  const app = Fastify({ logger: false });
  await app.register(liveRoutes, { sessions: identity, ports: { access: liveAccess(db), sessions: store, mediaUrl: 'wss://example.test', media } });
  const follow = (personId: string, body: unknown) => app.inject({
    method: 'POST', url: liveFollowingPath(session.id), headers: { 'x-person-id': personId }, payload: body as object });
  const present = (personId: string, ref: LivePresentationRef) => app.inject({
    method: 'POST', url: livePresentPath(session.id), headers: { 'x-person-id': personId }, payload: { ref, clientEventId: randomUUID() } });
  const shownBy = async () => (await app.inject({ method: 'GET', url: livePresentationsPath(session.id), headers: { 'x-person-id': owner.id } }))
    .json<LivePresentationPage>().items.map((item) => item.createdBy);
  const left = endShowWhenLeft(db, media);
  try {
    // Follow writes the caller's own field, in this call's room, and nothing else; stopping is the same call with null.
    assert.equal((await follow(reader.id, { presenterId: owner.id })).statusCode, 204);
    assert.equal((await follow(reader.id, { presenterId: null })).statusCode, 204);
    assert.deepEqual(writes, [{ roomId: session.roomId, userId: reader.id, presenterId: owner.id },
      { roomId: session.roomId, userId: reader.id, presenterId: null }]);
    // Someone with no access to the space is not told the call exists, and nothing is written for them.
    assert.equal((await follow(outsider.id, { presenterId: owner.id })).statusCode, 404);
    assert.equal(writes.length, 2);
    // A person follows another person: never themselves, never an empty or oversized id, never a missing field.
    for (const body of [{ presenterId: reader.id }, { presenterId: '' }, { presenterId: 'x'.repeat(91) }, {}])
      assert.equal((await follow(reader.id, body)).statusCode, 400, JSON.stringify(body));
    assert.equal(writes.length, 2);

    // The owner shows a page; the reader's departure changes nothing, and neither does the owner's while another window of theirs is in the call.
    const atTwo: LivePresentationRef = { type: 'material', id: doc.id, version: doc.version, section: 2 };
    assert.equal((await present(owner.id, atTwo)).statusCode, 204);
    const readerWindow = participantIdentity(reader.id, 'A'.repeat(22));
    const ownerWindow = participantIdentity(owner.id, 'B'.repeat(22));
    inRoom.delete(reader.id);
    await left(session.id, session.roomId, readerWindow);
    assert.deepEqual(await shownBy(), [owner.id], 'someone else leaving does not end it');
    await left(session.id, session.roomId, ownerWindow);
    assert.deepEqual(await shownBy(), [owner.id], 'the presenter has another window in the call');
    await left(session.id, session.roomId, 'someone-else-entirely');
    assert.deepEqual(await shownBy(), [owner.id], 'an identity that is not a Flux person is ignored');

    // The presenter's last participant leaves (a closed tab runs no Leave): their Show ends, and ending it again changes nothing.
    inRoom.delete(owner.id);
    await left(session.id, session.roomId, ownerWindow);
    assert.deepEqual(await shownBy(), []);
    await left(session.id, session.roomId, ownerWindow);

    // Only the current Show is ended (the latest one, as Stop showing has it): the reader's newer Show is the current one, so the owner's
    // leaving changes nothing, and the reader's leaving ends the call's Show.
    inRoom.add(owner.id);
    inRoom.add(reader.id);
    assert.equal((await present(owner.id, atTwo)).statusCode, 204);
    assert.equal((await present(reader.id, { ...atTwo, section: 1 })).statusCode, 204);
    inRoom.delete(owner.id);
    const before = await shownBy();
    await left(session.id, session.roomId, ownerWindow);
    assert.deepEqual(await shownBy(), before, 'the owner is not the one showing now');
    assert.ok((await shownBy()).includes(reader.id));
    inRoom.delete(reader.id);
    await left(session.id, session.roomId, readerWindow);
    assert.deepEqual(await shownBy(), []);
  } finally { await app.close(); }
});
