import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { agentOrientationUseCases, DomainError, normalizeAgentCheckpoint, type AgentConnectionContext } from '@flux/core';

const workspaceId = randomUUID(), projectId = randomUUID();
const context: AgentConnectionContext = { connectionId: randomUUID(), ownerUserId: randomUUID(), agentId: randomUUID(), computeSource: 'user_operated_external_client' };

test('orientation rejects malformed project ids and malformed/duplicate checkpoints before querying metadata', async () => {
  let queried = false;
  const reads = agentOrientationUseCases({ list: async () => { queried = true; return { items: [], total: 0 }; },
    find: async () => { queried = true; return null; } });
  await assert.rejects(reads.list(context, { workspaceId, projectId: 'not-a-project-id' }, 'work'),
    (error: unknown) => error instanceof DomainError && error.code === 'PROJECT_NOT_FOUND');
  for (const known of [[{ kind: 'conversation', id: randomUUID(), sequence: -1 }],
    [{ kind: 'work', id: randomUUID(), version: 2_147_483_648 }]]) {
    await assert.rejects(reads.changes(context, { workspaceId, projectId }, known as Parameters<typeof reads.changes>[2]));
  }
  const id = randomUUID();
  await assert.rejects(reads.changes(context, { workspaceId, projectId }, [{ kind: 'decision', id, version: 1 }, { kind: 'decision', id: id.toUpperCase(), version: 1 }]));
  assert.equal(queried, false);
  assert.throws(() => normalizeAgentCheckpoint({ kind: 'result', id, version: 1 } as never));
});

test('index adapters cannot cross scope', async () => {
  const id = randomUUID();
  const reference = { workspaceId, projectId, title: 'Canonical task', state: null, checkpoint: { kind: 'work' as const, id, version: 2 } };
  const reads = agentOrientationUseCases({ list: async () => ({ items: [reference], total: 1 }), find: async () => reference });
  const result = await reads.changes(context, { workspaceId, projectId }, [{ ...reference.checkpoint, version: 1 }]);
  assert.equal(result.changed.length, 1); assert.deepEqual(result.unchanged, []);
  assert.equal(result.coverage, 'supplied_references_only');
  const faulty = agentOrientationUseCases({ list: async () => ({ items: [{ ...reference, projectId: randomUUID() }], total: 1 }), find: async () => null });
  await assert.rejects(faulty.list(context, { workspaceId, projectId }, 'work'));
});
