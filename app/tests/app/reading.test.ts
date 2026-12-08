import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { Conversation, Project, ReturnSummary, Workspace } from '@flux/contracts';
import { listen, READING_CHANNEL, type ReadingNotice } from '@flux/db';
import { connectionString } from './support/db.js';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';

// What a tab is reading (#1643, #1650): the report authorizes the place like its own screen, a space shown to its end moves the reader's return
// point (Home's "New messages" empties, on the server, whatever device read it), and the worker is told through a NOTIFY, nothing stored.

const say = async (someone: Person, projectId: string, body: string) =>
  expectStatus(await someone.browser.request('POST', `/api/v1/projects/${projectId}/conversations`, { body: { body, clientMessageId: randomUUID() } }), 201, 'a root') as Conversation;
const news = async (someone: Person, projectId: string) =>
  (expectStatus(await someone.browser.request('GET', `/api/v1/return?place=project&id=${projectId}`), 200, 'summary') as ReturnSummary).items.filter((item) => item.source.type === 'message');
const report = (someone: Person, body: unknown) => someone.browser.request('PUT', '/api/v1/reading', { body });

describe('reading report', () => {
  let ari: Person;
  let nia: Person;
  let outsider: Person;
  let ws: Workspace;
  let lamp: Project;
  const heard: ReadingNotice[] = [];
  let listener: { close(): Promise<void> };

  before(async () => {
    [ari, nia, outsider] = await Promise.all(['Ari', 'Nia', 'Olek'].map(person));
    ws = await workspace(ari, 'Studio');
    await addMember(ari, ws.id, nia, 'member');
    await addMember(ari, ws.id, outsider, 'member');
    lamp = await createProject(ari, ws.id, 'Gesture lamp', 'restricted');
    await grant(ari, lamp.id, nia, 'contributor');
    listener = listen(connectionString, READING_CHANNEL, (payload) => { heard.push(JSON.parse(payload) as ReadingNotice); });
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  after(async () => { await listener.close(); });

  test('a space read to its end moves the return point: its messages are no longer new, and the next one is the only new one', async () => {
    await say(ari, lamp.id, 'First thought about the lamp');
    await say(ari, lamp.id, 'Second thought about the lamp');
    assert.equal((await news(nia, lamp.id)).length, 2, 'two messages are new to Nia');
    const client = `tab-${randomUUID()}`;

    // On screen but not at the end: nothing was read through.
    assert.equal((await report(nia, { client, place: { type: 'project', id: lamp.id } })).status, 204);
    assert.equal((await report(nia, { client, place: { type: 'project', id: lamp.id }, atEnd: false })).status, 204);
    assert.equal((await news(nia, lamp.id)).length, 2, 'a tab that is not at the end reads nothing');

    assert.equal((await report(nia, { client, place: { type: 'project', id: lamp.id }, atEnd: true })).status, 204);
    assert.deepEqual(await news(nia, lamp.id), [], 'read to the end: the server no longer lists them');

    await say(ari, lamp.id, 'Third thought, after Nia read');
    const after = await news(nia, lamp.id);
    assert.equal(after.length, 1);
    assert.match(after[0]!.detail ?? after[0]!.text, /Third thought/);
    // It only moves forward: another report at the end does not bring older things back, and Ari's own view is untouched.
    assert.equal((await report(nia, { client, place: { type: 'project', id: lamp.id }, atEnd: true })).status, 204);
    assert.deepEqual(await news(nia, lamp.id), []);
  });

  test('every report is told to the worker, once a person and a tab, and leaving says null; nothing is stored', async () => {
    heard.length = 0;
    const client = `tab-${randomUUID()}`;
    assert.equal((await report(nia, { client, place: { type: 'project', id: lamp.id } })).status, 204);
    assert.equal((await report(nia, { client, place: null })).status, 204);
    for (let wait = 0; wait < 40 && heard.length < 2; wait += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(heard.map(({ userId, client: tab, place }) => ({ userId, tab, place })), [
      { userId: nia.id, tab: client, place: `project:${lamp.id}` },
      { userId: nia.id, tab: client, place: null },
    ]);
  });

  test('a place the person cannot read is not found, a malformed report is refused', async () => {
    const client = `tab-${randomUUID()}`;
    const closed = await report(outsider, { client, place: { type: 'project', id: lamp.id }, atEnd: true });
    assert.equal(closed.status, 404);
    assert.equal((closed.json as { code: string }).code, 'PROJECT_NOT_FOUND');
    assert.equal((await report(outsider, { client, place: { type: 'dm', id: randomUUID() } })).status, 404);
    assert.equal((await report(nia, { client, place: { type: 'project', id: 'not-a-uuid' } })).status, 400);
    assert.equal((await report(nia, { client: 'x', place: null })).status, 400, 'a tab id has at least 8 characters');
    assert.equal((await nia.browser.request('PUT', '/api/v1/reading', { body: {}, headers: {} })).status, 400);
  });
});
