import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { READING_TTL_MS, type NotificationReason, type PushPayload } from '@flux/contracts';
import { deliverPushJob, SEEN_WHILE_READING, type NotificationRecord, type PushSubscriptionRecord } from '@flux/core';
import { createReadingBoard } from '../../apps/worker/src/push/reading.js';

// "No push for what is on your screen" (#1643): Safari has no invisible push, so the server does not send it. A message in the place a person
// reads is skipped, a push goes once they left or the app went to the background, and what is no message is sent wherever they are.

const workspaceId = randomUUID();
const projectId = randomUUID();
const dmId = randomUUID();
const subscription: PushSubscriptionRecord = {
  id: randomUUID(), userId: 'user-1', sessionId: 'session-1', endpoint: 'https://fcm.googleapis.com/fcm/send/abc', p256dh: 'k', auth: 'a',
  expirationTime: null, deviceLabel: null, userAgent: null, createdAt: new Date(), lastSuccessAt: null, lastFailureAt: null, lastFailureStatus: null,
};
const record = (reason: NotificationReason | null, source: NotificationRecord['source'] = { workspaceId, type: 'project', id: projectId }): NotificationRecord => ({
  id: randomUUID(), userId: 'user-1', source, title: 'Ada wrote in Lamp', body: 'The camera works', url: '/projects/x', createdAt: new Date(), readAt: null, reason,
});

function delivery(notification: NotificationRecord, reading?: (userId: string, source: NotificationRecord['source']) => boolean) {
  const sent: PushPayload[] = [];
  return {
    sent,
    run: () => deliverPushJob({
      available: true,
      admitSend: async (_id, send) => ({ status: 'started' as const, response: await send() }),
      targets: {
        findTarget: async () => ({ subscription, notification, sessionActive: true }),
        deleteSubscription: async () => undefined, recordSuccess: async () => undefined, recordFailure: async () => undefined,
      },
      authorizer: { canRead: async () => ({ visible: true, allowed: true, workspaceId }) },
      sender: { send: async (_s, payload) => { sent.push(payload); return { kind: 'accepted' as const, status: 201 }; } },
      ...(reading ? { reading } : {}),
    }, { notificationId: notification.id, subscriptionId: subscription.id, userId: 'user-1' }),
  };
}

describe('push while the recipient reads the place (core)', () => {
  test('a message in the place being read is skipped, in any other place or once they left it is sent', async () => {
    for (const reason of ['message', 'reply', 'mention', 'question', 'dm'] as const) {
      const reading = delivery(record(reason), () => true);
      assert.deepEqual(await reading.run(), { outcome: 'skipped', reason: 'the recipient is reading this place' }, reason);
      assert.deepEqual(reading.sent, [], `${reason}: nothing left the server`);
    }
    const elsewhere = delivery(record('message'), () => false);
    assert.equal((await elsewhere.run()).outcome, 'sent');
    assert.equal(elsewhere.sent.length, 1);
    const without = delivery(record('message'));
    assert.equal((await without.run()).outcome, 'sent', 'a caller that does not know who reads sends as before');
  });

  test('only a message is spared: a call, a task given, a review, an approval or an invitation is sent to a person reading the place', async () => {
    for (const reason of ['call', 'assigned', 'review', 'approval', 'invitation'] as const) {
      assert.equal(SEEN_WHILE_READING.has(reason), false, reason);
      const reading = delivery(record(reason), () => true);
      assert.equal((await reading.run()).outcome, 'sent', reason);
    }
    assert.equal((await delivery(record(null), () => true).run()).outcome, 'sent', 'a notification made without a reason is not a message');
  });
});

describe('the worker\'s board of who reads what', () => {
  const notice = (userId: string, client: string, place: string | null) => JSON.stringify({ userId, client, place });

  test('a tab counts for its place until it says it left, or for the time it is believed', () => {
    let now = 1_000_000;
    const board = createReadingBoard(() => now);
    const project = { workspaceId, type: 'project' as const, id: projectId };
    const dm = { workspaceId, type: 'dm' as const, id: dmId };
    assert.equal(board.reading('ana', project), false, 'nobody reads anything at the start');
    board.hear(notice('ana', 'tab-one', `project:${projectId}`));
    assert.equal(board.reading('ana', project), true);
    assert.equal(board.reading('ana', dm), false, 'another place');
    assert.equal(board.reading('bo', project), false, 'another person');
    assert.equal(board.reading('ana', { workspaceId, type: 'workspace', id: projectId }), false, 'a workspace is no place to read');

    // A second tab keeps the person present when the first leaves; the last one leaving ends it.
    board.hear(notice('ana', 'tab-two', `project:${projectId}`));
    board.hear(notice('ana', 'tab-one', null));
    assert.equal(board.reading('ana', project), true);
    board.hear(notice('ana', 'tab-two', null));
    assert.equal(board.reading('ana', project), false, 'the push goes out as soon as the phone says it went to the background');

    // A tab that stops saying so (closed, no network) is believed only for READING_TTL_MS; a beat renews it.
    board.hear(notice('ana', 'tab-three', `dm:${dmId}`));
    now += READING_TTL_MS - 1;
    assert.equal(board.reading('ana', dm), true);
    board.hear(notice('ana', 'tab-three', `dm:${dmId}`));
    now += READING_TTL_MS - 1;
    assert.equal(board.reading('ana', dm), true, 'renewed');
    now += 2;
    assert.equal(board.reading('ana', dm), false, 'the time has passed');
    board.sweep();
    board.hear(notice('ana', 'tab-three', `dm:${dmId}`));
    assert.equal(board.reading('ana', dm), true, 'it can come back after a sweep');
  });

  test('anything that is not exactly a notice of the API is ignored', () => {
    const board = createReadingBoard();
    const project = { workspaceId, type: 'project' as const, id: projectId };
    for (const payload of ['', 'nope', '[]', JSON.stringify({ userId: 'ana' }), notice('ana', 'tab', 'project:not-a-uuid'), notice('ana', 'tab', `workspace:${projectId}`),
      notice('ana', 'x'.repeat(65), `project:${projectId}`), notice('', 'tab', `project:${projectId}`), JSON.stringify({ userId: 7, client: 'tab', place: `project:${projectId}` })]) {
      board.hear(payload);
      assert.equal(board.reading('ana', project), false, payload);
    }
  });
});
