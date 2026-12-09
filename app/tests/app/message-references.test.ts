import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import type { Conversation, ConversationMessage, ConversationRootWindow, Dm, DmMessage, Project, Workspace } from '@flux/contracts';
import { pool } from './support/db.js';
import { oldMap, oldReferences, oldThought } from './support/old-map.js';
import { addMember, expectStatus, grant, removeFromSpace, person, project, workspace, type Person } from './support/people.js';

// Message references (#469, F-026 §6) after C-75 (#1688) removed the map: nothing new cites a map thought, and a message that cited one
// before keeps its rows (only the kind and the id). Its card is the thought's first line and its map's title, as plain words that open
// nothing, made for each reader after that reader's own access to the thought is decided, so a card never shows a thought its reader may not read.

describe('message references kept from before the map was removed', () => {
  let ada: Person;       // owns the workspace; reads everything below
  let jonas: Person;     // member of the workspace; no grant on the restricted project
  let marek: Person;     // member with a contributor grant on the restricted project only
  let kai: Person;       // member of the workspace, in no DM and on no restricted project
  let ws: Workspace;
  let open: Project;       // workspace-visible: every member reads and writes it
  let secret: Project;     // restricted: Ada and Marek
  let dmAdaJonas: Dm;

  const map = (who: Person, title: string, projectId?: string) => oldMap({ workspaceId: ws.id, userId: who.id, title, projectId });
  const thought = async (who: Person, sketchId: string, text: string) => (await oldThought({ workspaceId: ws.id, sketchId, userId: who.id, text })).id;
  const started = async (who: Person, projectId: string, body: string) =>
    expectStatus(await who.browser.request('POST', `/api/v1/projects/${projectId}/conversations`, { body: { body, clientMessageId: randomUUID() } }), 201, 'start') as Conversation;
  const read = async (who: Person, conversationId: string) =>
    expectStatus(await who.browser.request('GET', `/api/v1/conversations/${conversationId}`), 200, 'read') as Conversation;
  /** A conversation whose opening message cited these thoughts. */
  const citing = async (who: Person, projectId: string, body: string, thoughtIds: string[]) => {
    const conversation = await started(who, projectId, body);
    await oldReferences({ workspaceId: ws.id, projectMessageId: conversation.messages[0]!.id, thoughtIds });
    return conversation;
  };

  before(async () => {
    [ada, jonas, marek, kai] = await Promise.all(['ref-ada', 'ref-jonas', 'ref-marek', 'ref-kai'].map(person));
    ws = await workspace(ada, 'Community garden');
    for (const member of [jonas, marek, kai]) await addMember(ada, ws.id, member, 'member');
    open = await project(ada, ws.id, 'Garden sensors', 'workspace');
    secret = await project(ada, ws.id, 'Board matters', 'restricted');
    await grant(ada, secret.id, marek, 'contributor');
    dmAdaJonas = expectStatus(await ada.browser.request('POST', `/api/v1/workspaces/${ws.id}/dms`, { body: { participantIds: [jonas.id] } }), 201) as Dm;
  });

  test('a kept reference is a card of words for the reader: the first line, its author and its map, and nothing to open', async () => {
    const enclosure = await map(ada, 'Enclosure ideas', open.id);
    const idea = await thought(ada, enclosure.id, 'Solar panel on the enclosure?\nSecond line stays out of the title');
    const conversation = await citing(jonas, open.id, 'What about this one?', [idea]);
    const card = (await read(jonas, conversation.id)).messages[0]!.references![0]!;
    assert.deepEqual(card, { kind: 'thought', state: 'available', title: 'Solar panel on the enclosure?', author: 'ref-ada', at: card.state === 'available' ? card.at : '',
      place: 'Enclosure ideas' }, 'no target: the card opens nothing');
    // The same card in the space's stream and the thread, for another reader of the space.
    const roots = expectStatus(await kai.browser.request('GET', `/api/v1/projects/${open.id}/conversation-roots`), 200) as ConversationRootWindow;
    assert.deepEqual(roots.roots.find((root) => root.conversationId === conversation.id)!.message.references, [card]);
    assert.deepEqual((await read(kai, conversation.id)).messages[0]!.references, [card]);
    const plain = await started(ada, open.id, 'Plain');
    assert.equal('references' in plain.messages[0]!, false, 'no empty list is added to a message that cites nothing');
  });

  test('nothing new cites a thought: `references` is no part of a message now, so a message, a reply, a task\'s discussion and a direct message drop it and write none', async () => {
    const enclosure = await map(ada, 'Refused map', open.id);
    const idea = await thought(ada, enclosure.id, 'Not citable now');
    const references = [{ kind: 'thought', id: idea }];
    const root = await started(ada, open.id, 'Thread for refusals');
    const task = expectStatus(await ada.browser.request('POST', `/api/v1/projects/${open.id}/work`, { body: { title: 'Check the vent' } }), 201) as { id: string };
    const attempts: [string, string, Record<string, unknown>][] = [
      ['start', `/api/v1/projects/${open.id}/conversations`, {}],
      ['reply', `/api/v1/conversations/${root.id}/messages`, {}],
      ['discussion', `/api/v1/work/${task.id}/discussion`, { kind: 'text' }],
      ['direct message', `/api/v1/dms/${dmAdaJonas.id}/messages`, {}],
    ];
    // Like any field a message does not have, it is dropped when the request is read (Fastify's schema), and the words are sent.
    for (const [name, path, extra] of attempts) {
      const response = await ada.browser.request('POST', path, { body: { body: 'Citing the map', clientMessageId: randomUUID(), ...extra, references } });
      assert.equal(response.status, 201, `${name}: ${response.text.slice(0, 160)}`);
      assert.equal(response.text.includes(idea), false, `${name}: the answer names no thought`);
    }
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM message_references WHERE target_id = $1', [idea])).rows[0].n, 0);
  });

  test('access is decided at every read: another space\'s thought, someone\'s own map, a revoked grant and a removed thought are the same unavailable card', async () => {
    const board = await map(ada, 'Board sketch', secret.id);
    const fee = await thought(ada, board.id, 'Raise the fee by 5%');
    const hold = await thought(ada, board.id, 'Hold the fee');
    const own = await map(ada, 'Private notes');
    const mine = await thought(ada, own.id, 'My own private thought');
    // A message of the open space cited the board's thought and Ada's own: Kai reads the space but neither of them.
    const cited = await citing(ada, open.id, 'Thinking about these', [fee, mine]);
    assert.deepEqual((await read(ada, cited.id)).messages[0]!.references!.map((card) => card.state), ['available', 'available']);
    const forKai = await read(kai, cited.id);
    assert.deepEqual(forKai.messages[0]!.references, [{ kind: 'thought', state: 'unavailable' }, { kind: 'thought', state: 'unavailable' }]);
    for (const hidden of ['Raise the fee', 'Board sketch', 'private thought', 'Private notes', fee, mine]) assert.equal(JSON.stringify(forKai).includes(hidden), false, hidden);
    // A reply in the restricted space, in the order it cited them.
    const root = await started(ada, secret.id, 'Fee discussion');
    const sent = expectStatus(await marek.browser.request('POST', `/api/v1/conversations/${root.id}/messages`, { body: { body: 'Citing the sketch twice', clientMessageId: randomUUID() } }), 201) as ConversationMessage;
    await oldReferences({ workspaceId: ws.id, projectMessageId: sent.id, thoughtIds: [fee, hold] });
    assert.deepEqual((await read(marek, root.id)).messages.at(-1)!.references!.map((card) => card.state === 'available' && card.title), ['Raise the fee by 5%', 'Hold the fee']);
    // Marek's access goes: he no longer reads the space at all.
    await removeFromSpace(ada, secret.id, marek);
    expectStatus(await marek.browser.request('GET', `/api/v1/conversations/${root.id}`), 404);
    // The thought is removed from its map: its card is unavailable, the one beside it is not.
    await pool.query('DELETE FROM sketch_thoughts WHERE id = $1', [fee]);
    assert.deepEqual((await read(ada, root.id)).messages.at(-1)!.references!.map((card) => card.state), ['unavailable', 'available']);
    // The citing message owns its rows.
    await pool.query('DELETE FROM project_conversations WHERE id = $1', [root.id]);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM message_references WHERE project_message_id = $1', [sent.id])).rows[0].n, 0);
  });

  test('a direct message that cited a thought shows its card to the DM\'s participants, in the DM and its thread', async () => {
    const enclosure = await map(ada, 'Enclosure ideas', open.id);
    const idea = await thought(ada, enclosure.id, 'Vent on the north wall');
    const sent = expectStatus(await jonas.browser.request('POST', `/api/v1/dms/${dmAdaJonas.id}/messages`, { body: { body: 'This one', clientMessageId: randomUUID() } }), 201) as DmMessage;
    await oldReferences({ workspaceId: ws.id, dmMessageId: sent.id, thoughtIds: [idea] });
    const page = expectStatus(await ada.browser.request('GET', `/api/v1/dms/${dmAdaJonas.id}`), 200) as Dm;
    const card = page.messages.find((item) => item.id === sent.id)!.references;
    assert.deepEqual(card?.map((item) => item.state === 'available' && [item.title, item.place]), [['Vent on the north wall', 'Enclosure ideas']]);
    expectStatus(await marek.browser.request('GET', `/api/v1/dms/${dmAdaJonas.id}`), 404, 'Marek reads none of the DM');
    const thread = expectStatus(await jonas.browser.request('GET', `/api/v1/dms/${dmAdaJonas.id}/threads/${sent.id}`), 200) as { root: DmMessage; replies: DmMessage[] };
    assert.deepEqual(thread.root.references, card);
  });
});
