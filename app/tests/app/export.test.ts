import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { before, describe, test } from 'node:test';
import { createDatabase, FLUX_SCHEMA_VERSION } from '@flux/db';
import Fastify from 'fastify';
import {
  NOTIFICATION_PREFERENCES_PATH,
  PROJECT_EXPORT_EXCLUDED,
  PROJECT_EXPORT_JSON_SCHEMA,
  projectExportPath,
  projectLabelsPath,
  taskChecklistItemPath,
  taskChecklistPath,
  type Conversation,
  type Decision,
  type Doc,
  type NotificationPreferences,
  type ProjectExport,
  type ProjectExportManifest,
  type Project,
  type WorkItem,
  type Workspace,
} from '@flux/contracts';
import { pool as connectionPool } from './support/db.js';
import { Browser, type ClientResponse } from './support/http.js';
import { createConnection } from './support/mcp-actions.js';
import { addMember, expectStatus, grant, person, project as createProject, workspace, type Person } from './support/people.js';
import { oldMap, oldThought } from './support/old-map.js';
import { editPage, savePage } from './support/pages.js';

// Project export (issue #123): only a manager exports; the document and bundle hold the
// project's conversation, Wiki pages with versions, project sketches with thoughts and
// links (kept from before C-75 removed the map), work, decisions with links, members and provenance,
// and never another project, a DM or a private sketch (checked with distinctive tokens).

const post = (someone: Person, path: string, body: unknown, headers?: Record<string, string>) => someone.browser.request('POST', path, { body, headers });
const json = <T>(response: ClientResponse, status: number, label?: string) => expectStatus(response, status, label) as T;

// The partner's quiet hours (#116) must stay out of the export. A bare clock time such as 21:15
// also occurs in every instant written at that minute ("…T21:15:03.000Z"), so a run at 21:15 UTC
// failed (#365). The markers are the JSON string values, quotes included, which an instant never
// forms; the control test below shows they still catch the preferences.
const QUIET_HOURS_MARKERS = ['Pacific/Chatham', '"21:15"', '"07:05"'] as const;
const leaked = (text: string, markers: readonly string[]) => markers.filter((marker) => text.includes(marker));

/** Reads a ustar archive: path → content. */
function untar(archive: Buffer) {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) => block.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const name = field(0, 100);
    const prefix = field(345, 155);
    const size = parseInt(field(124, 12).trim(), 8);
    const stored = block.subarray(148, 156).toString('ascii').replace(/[\0 ]+$/, '');
    const sum = [...block].reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    assert.equal(parseInt(stored, 8), sum, `tar checksum of ${name}`);
    files.set(prefix ? `${prefix}/${name}` : name, archive.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function validator() {
  // Fastify's own AJV (draft-07 with formats), strict: nothing removed or coerced.
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false, allErrors: true } } });
  app.post('/validate', { schema: { body: PROJECT_EXPORT_JSON_SCHEMA } }, async () => ({ ok: true }));
  await app.ready();
  return async (document: unknown) => {
    const response = await app.inject({ method: 'POST', url: '/validate', payload: document as object });
    return { valid: response.statusCode === 200, errors: response.body };
  };
}

describe('project export', () => {
  const tag = randomUUID().slice(0, 8);
  const token = (what: string) => `${what}-${tag}`;
  let owner: Person;
  let admin: Person;
  let partner: Person;
  let viewer: Person;
  let outsider: Person;
  let ws: Workspace;
  let lamp: Project;
  let other: Project;
  let conversation: Conversation;
  let materialId: string;
  let doc: Doc;
  let sketchId: string;
  let thoughtIds: string[];
  let work: WorkItem;
  let decision: Decision;
  let agentId: string;
  let connectionId: string;

  before(async () => {
    [owner, admin, partner, viewer, outsider] = await Promise.all(['export-owner', 'export-admin', 'export-partner', 'export-viewer', 'export-outsider'].map(person));
    ws = await workspace(owner, `Export space ${tag}`);
    await addMember(owner, ws.id, admin, 'admin');
    await addMember(owner, ws.id, partner, 'member');
    await addMember(owner, ws.id, viewer, 'member');
    lamp = await createProject(owner, ws.id, `Gesture lamp ${tag}`, 'restricted');
    other = await createProject(owner, ws.id, `Other project ${tag}`, 'workspace');
    await grant(owner, lamp.id, partner, 'contributor');
    await grant(owner, lamp.id, viewer, 'contributor');

    // A page a reply cites (what a saved source was before #1508), in two versions.
    materialId = (await savePage(owner.browser, lamp.id, { title: token('SOURCE-title'), body: token('SOURCE-body') })).materialId;
    await editPage(owner.browser, materialId, { expectedVersion: 1, body: token('SOURCE-body-v2') });

    conversation = json<Conversation>(await post(owner, `/api/v1/projects/${lamp.id}/conversations`,
      { body: token('MESSAGE-one'), clientMessageId: randomUUID() }), 201, 'conversation');
    json(await post(partner, `/api/v1/conversations/${conversation.id}/messages`,
      { body: token('MESSAGE-two'), clientMessageId: randomUUID(), source: { materialId, version: 1 } }), 201, 'reply');

    // A map of the space with two linked thoughts, kept from before C-75 (#1688) removed the map: the export keeps it.
    sketchId = (await oldMap({ workspaceId: ws.id, userId: owner.id, title: token('SKETCH-title'), projectId: lamp.id })).id;
    const root = await oldThought({ workspaceId: ws.id, sketchId, userId: owner.id, text: token('THOUGHT-root') });
    const leaf = await oldThought({ workspaceId: ws.id, sketchId, userId: partner.id, text: token('THOUGHT-leaf'), x: 240 });
    await connectionPool.query(`INSERT INTO sketch_links (id, workspace_id, sketch_id, from_id, to_id, label, created_by_user_id) VALUES ($1, $2, $3, $4, $5, 'because', $6)`,
      [randomUUID(), ws.id, sketchId, root.id, leaf.id, partner.id]);
    thoughtIds = [root.id, leaf.id];
    // A private sketch: never exported.
    const secret = await oldMap({ workspaceId: ws.id, userId: owner.id, title: token('PRIVATESKETCH-title') });
    await oldThought({ workspaceId: ws.id, sketchId: secret.id, userId: owner.id, text: token('PRIVATESKETCH-thought') });

    const messages = json<{ messages: { id: string }[] }>(await owner.browser.request('GET', `/api/v1/conversations/${conversation.id}`), 200).messages;
    work = json<WorkItem>(await post(owner, `/api/v1/projects/${lamp.id}/work`, {
      title: token('WORK-title'), owners: [{ kind: 'human', id: partner.id }], sources: [{ type: 'message', id: messages[0]!.id }],
    }), 201, 'work');
    // C-89: a priority, a label of the space and a checklist with an item the partner ticked ride with the task.
    const label = json<{ id: string }>(await post(owner, projectLabelsPath(lamp.id), { name: token('LABEL-name'), colour: 'teal' }), 201, 'label');
    json(await owner.browser.request('PATCH', `/api/v1/work/${work.id}`, { body: { priority: 'high', labelIds: [label.id], clientCommandId: randomUUID() },
      headers: { 'if-match': `"${work.version}"` } }), 200, 'priority and label');
    const first = json<WorkItem>(await post(owner, taskChecklistPath(work.id), { text: token('ITEM-one') }), 201, 'item one');
    json(await post(owner, taskChecklistPath(work.id), { text: token('ITEM-two') }), 201, 'item two');
    json(await partner.browser.request('PATCH', taskChecklistItemPath(work.id, first.checklist[0]!.id), { body: { done: true } }), 200, 'tick');
    work = json<WorkItem>(await owner.browser.request('GET', `/api/v1/work/${work.id}`), 200, 'task read');
    // The task was made from a thought too, before C-75.
    await connectionPool.query(`INSERT INTO project_object_links (id, workspace_id, project_id, role, from_type, from_id, to_type, to_id, created_by_kind, created_by_id)
      VALUES ($1, $2, $3, 'source', 'work', $4, 'thought', $5, 'human', $6)`, [randomUUID(), ws.id, lamp.id, work.id, thoughtIds[0], owner.id]);
    decision = json<Decision>(await post(partner, `/api/v1/projects/${lamp.id}/decisions`, { title: token('DECISION-title'), rationale: token('DECISION-rationale'), affects: [work.id] }), 201, 'decision');
    decision = json<Decision>(await post(owner, `/api/v1/decisions/${decision.id}/accept`, {}, { 'if-match': `"${decision.version}"` }), 200, 'accept');
    // The task is finished with the one line of what came of it (#868): the line opens the task's own thread (#154).
    work = json<WorkItem>(await partner.browser.request('PATCH', `/api/v1/work/${work.id}`, {
      body: { status: 'done', cameOfIt: token('CAMEOFIT-line'), clientCommandId: randomUUID() }, headers: { 'if-match': `"${work.version}"` },
    }), 200, 'finish');

    doc = json<Doc>(await post(owner, `/api/v1/projects/${lamp.id}/docs`, { title: token('DOC-title'), body: token('DOC-v1') }), 201, 'doc');
    doc = json<Doc>(await partner.browser.request('PATCH', `/api/v1/docs/${doc.id}`, {
      body: { body: `${token('DOC-v2')} see [work](flux:work/${work.id})` },
      headers: { 'if-match': `"${doc.version}"` },
    }), 200, 'doc v2');
    // The page named the root thought before C-75, so it keeps that mention.
    await connectionPool.query(`INSERT INTO project_object_links (id, workspace_id, project_id, role, from_type, from_id, to_type, to_id, created_by_kind, created_by_id)
      VALUES ($1, $2, $3, 'mentions', 'doc', $4, 'thought', $5, 'human', $6)`, [randomUUID(), ws.id, lamp.id, doc.id, thoughtIds[0], partner.id]);

    // An agent with an MCP connection (#52): its connection never leaves the instance.
    agentId = json<{ id: string }>(await post(owner, `/api/v1/workspaces/${ws.id}/agents`, { name: 'export-agent', owner: 'self' }), 201, 'agent').id;
    connectionId = (await createConnection(connectionPool, owner.browser, { agentId })).id;

    // Notification data of another person (#116): an extra delivery address and preferences.
    const address = await post(partner, '/api/v1/notification-addresses', { email: token('extra-address') + '@example.test' });
    assert.ok(address.status < 300, `notification address: ${address.status} ${address.text}`);
    json(await partner.browser.request('PATCH', '/api/v1/notification-preferences', {
      body: { quietHours: { enabled: true, start: '21:15', end: '07:05', timeZone: 'Pacific/Chatham' } },
    }), 200, 'notification preferences');
    json(await partner.browser.request('PUT', '/api/v1/notification-preferences/mutes', { body: { type: 'project', id: lamp.id, muted: true } }), 200, 'mute');

    // Content that must stay out: another project, a DM.
    json(await post(owner, `/api/v1/projects/${other.id}/conversations`, { body: token('OTHERPROJECT-message'), clientMessageId: randomUUID() }), 201, 'other conversation');
    json(await post(owner, `/api/v1/projects/${other.id}/docs`, { title: token('OTHERPROJECT-doc'), body: token('OTHERPROJECT-doc-body') }), 201, 'other doc');
    const dm = json<{ id: string }>(await post(owner, `/api/v1/workspaces/${ws.id}/dms`, { participantIds: [partner.id] }), 201, 'dm');
    json(await post(owner, `/api/v1/dms/${dm.id}/messages`, { body: token('DMSECRET-message'), clientMessageId: randomUUID() }), 201, 'dm message');
  });

  test('only a project manager can export; others get 403, an outsider 404', async () => {
    assert.equal((await outsider.browser.request('GET', projectExportPath(lamp.id))).status, 404);
    for (const someone of [partner, viewer]) assert.equal((await someone.browser.request('GET', projectExportPath(lamp.id))).status, 403);
    assert.equal((await outsider.browser.request('GET', `${projectExportPath(lamp.id)}?format=bundle`)).status, 404);
    assert.equal((await new Browser().request('GET', projectExportPath(lamp.id))).status, 401);
    assert.equal((await admin.browser.request('GET', projectExportPath(lamp.id))).status, 200, 'a workspace admin manages every project');
  });

  test('the document holds the project with versions, sketches, work and links, and nothing else', async () => {
    const response = await owner.browser.request('GET', projectExportPath(lamp.id));
    const data = json<ProjectExport>(response, 200, 'export');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual([data.format, data.formatVersion, data.provenance.reimportSupported], ['flux.project-export', 1, false]);
    assert.deepEqual(data.excluded, [...PROJECT_EXPORT_EXCLUDED]);
    assert.deepEqual([data.provenance.exportedBy.id, data.provenance.exportedBy.name], [owner.id, 'export-owner']);
    assert.equal(data.provenance.schemaVersion, FLUX_SCHEMA_VERSION);
    assert.deepEqual([data.project.id, data.project.name, data.project.visibility, data.project.workspace.id], [lamp.id, lamp.name, 'restricted', ws.id]);

    const people = new Map(data.people.map((someone) => [someone.id, [someone.access, someone.workspaceRole]]));
    assert.deepEqual(people.get(owner.id), ['manager', 'owner']);
    assert.deepEqual(people.get(admin.id), ['manager', 'admin']);
    assert.deepEqual(people.get(partner.id), ['contributor', 'member']);
    assert.deepEqual(people.get(viewer.id), ['contributor', 'member']);
    assert.equal(people.has(outsider.id), false);
    assert.deepEqual(data.grants.map((item) => [item.principal.id, item.role]).sort(), [[owner.id, 'manager'], [partner.id, 'contributor'], [viewer.id, 'contributor']].sort());
    assert.deepEqual(data.people.find((someone) => someone.id === agentId), { kind: 'agent', id: agentId, name: 'export-agent', access: 'manager', workspaceRole: null }, 'the agent has its owner\'s level (F-036 AG-3)');

    // The ordinary thread, and the work item's own thread that the finishing line (#154) created.
    assert.equal(data.conversations.length, 2);
    assert.deepEqual(data.conversations[0]!.messages.map((message) => [message.sequence, message.body, message.author.id]),
      [[1, token('MESSAGE-one'), owner.id], [2, token('MESSAGE-two'), partner.id]]);
    assert.deepEqual(data.conversations[0]!.messages[1]!.source, { materialId, version: 1 });
    assert.equal(data.conversations[0]!.messages.some((message) => Object.hasOwn(message, 'contribution')), false, 'ordinary messages carry no marker');
    assert.deepEqual(data.conversations[1]!.messages.map((message) => [message.sequence, message.body, message.author.id, message.contribution]),
      [[1, token('CAMEOFIT-line'), partner.id, { kind: 'came_of_it' }]]);

    // Every page is in the one list, oldest first: the cited source, then the page two people wrote.
    assert.deepEqual(data.docs.map((item) => item.id), [materialId, doc.id]);
    assert.deepEqual(data.docs[0]!.versions.map((version) => [version.version, version.body, version.url]), [[1, token('SOURCE-body'), null], [2, token('SOURCE-body-v2'), null]]);
    assert.equal(data.docs[0]!.currentVersion, 2);
    assert.deepEqual(data.docs[1]!.versions.map((version) => [version.version, version.reason, version.author.id]),
      [[1, 'Started the page', owner.id], [2, 'Edited the text', partner.id]]);
    assert.equal(data.docs[1]!.file, `docs/${doc.id}.md`);

    assert.equal(data.sketches.length, 1);
    assert.deepEqual(data.sketches[0]!.thoughts.map((thought) => thought.text), [token('THOUGHT-root'), token('THOUGHT-leaf')]);
    assert.deepEqual(data.sketches[0]!.links.map((link) => [link.fromId, link.toId, link.label]), [[thoughtIds[0], thoughtIds[1], 'because']]);

    assert.deepEqual(data.work.map((item) => [item.id, item.owners.map((owner) => owner.id)]), [[work.id, [partner.id]]]);
    // C-89: the priority, the checklist (who ticked it and when) and the label ids are the task's; the labels are the space's.
    const exported = data.work[0]!;
    assert.equal(exported.priority, 'high');
    assert.deepEqual(exported.checklist.map((item) => [item.text, item.done, item.doneBy?.id ?? null, item.doneAt !== null]),
      [[token('ITEM-one'), true, partner.id, true], [token('ITEM-two'), false, null, false]]);
    assert.deepEqual(exported.checklist.map((item) => item.id), work.checklist.map((item) => item.id));
    assert.deepEqual(data.labels.map((item) => [item.name, item.colour, item.createdBy.id]), [[token('LABEL-name'), 'teal', owner.id]]);
    assert.deepEqual(exported.labelIds, data.labels.map((item) => item.id));
    assert.deepEqual(data.decisions.map((item) => [item.id, item.status, item.decidedBy?.id]), [[decision.id, 'accepted', owner.id]]);
    assert.equal(Object.hasOwn(data, 'results'), false, 'a project has no results');
    const links = data.links.map((link) => `${link.from.type}:${link.role}:${link.to.type}:${link.to.id}`);
    for (const expected of [
      `work:source:thought:${thoughtIds[0]}`, `decision:affects:work:${work.id}`,
      `doc:mentions:thought:${thoughtIds[0]}`, `doc:mentions:work:${work.id}`,
    ]) assert.ok(links.includes(expected), `missing link ${expected} in ${links.join(', ')}`);
    assert.ok(data.links.some((link) => link.from.type === 'work' && link.role === 'source' && link.to.type === 'message'));

    const names = new Map(data.actors.map((actor) => [actor.id, actor.name]));
    for (const [someone, name] of [[owner, 'export-owner'], [partner, 'export-partner']] as const) assert.equal(names.get(someone.id), name);

    const text = JSON.stringify(data);
    assert.deepEqual(leaked(text, ['OTHERPROJECT', 'DMSECRET', 'PRIVATESKETCH', 'extra-address', ...QUIET_HOURS_MARKERS]), [], 'export leaks');
    for (const hidden of [connectionId, other.id, owner.email, partner.email, outsider.id]) assert.ok(!text.includes(hidden), `export leaks ${hidden}`);

    const validate = await validator();
    const checked = await validate(data);
    assert.ok(checked.valid, `export does not match its JSON Schema: ${checked.errors}`);
    const broken = await validate({ ...data, formatVersion: 2 });
    assert.equal(broken.valid, false, 'the schema rejects another format version');
    const extra = await validate({ ...data, dms: [] });
    assert.equal(extra.valid, false, 'the schema rejects unknown top-level parts');
  });

  test('GitHub task rules export dormant; repository bindings are withheld from every manager (JSON and bundle)', async () => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required');
    const { pool } = createDatabase(connectionString);
    try {
      const gh = await createProject(owner, ws.id, `GitHub export ${tag}`, 'workspace');
      assert.equal(json<ProjectExport>(await owner.browser.request('GET', projectExportPath(gh.id)), 200).githubSources, undefined, 'no GitHub, no section');
      const task = json<WorkItem>(await post(owner, `/api/v1/projects/${gh.id}/work`, { title: token('GH-task') }), 201, 'github task');
      const bindingId = randomUUID(); const generation = randomUUID();
      const SECRET = `SECRET-installation-${tag}`;
      await pool.query(`INSERT INTO github_bindings (id, workspace_id, project_id, installation_id, repository_id, owner, name, private, url, author_user_id, author_github_user_id, app_id, authorization_generation, state)
        VALUES ($1,$2,$3,'4242','777','lamp-team','firmware',true,'https://github.com/lamp-team/firmware',$4,'7001','9911',$5,'active')`, [bindingId, ws.id, gh.id, owner.id, generation]);
      await pool.query(`INSERT INTO github_credentials (user_id, generation, github_user_id, app_id, encrypted_tokens, state) VALUES ($1,$2,'7001','9911',$3,'active')`, [owner.id, generation, SECRET]);
      await pool.query(`INSERT INTO github_task_rules (task_id, workspace_id, project_id, mode, state, author_user_id, author_github_user_id, author_generation, app_id, expected_version, expected_status)
        VALUES ($1,$2,$3,'complete','active',$4,'7001',$5,'9911',$6,'open')`, [task.id, ws.id, gh.id, owner.id, generation, task.version]);
      await pool.query(`INSERT INTO github_rule_defaults (project_id, workspace_id, mode) VALUES ($1,$2,'ready')`, [gh.id, ws.id]);

      // A second manager with no GitHub authorization at all, and the owner who connected the repository, get the same export.
      for (const manager of [owner, admin]) {
        const data = json<ProjectExport>(await manager.browser.request('GET', projectExportPath(gh.id)), 200, 'github export');
        assert.deepEqual(data.githubSources, { dormant: true, defaultMode: 'ready', rules: [{ taskId: task.id, mode: 'complete', recordedState: 'active', enabled: false }] });
        const bundle = await fetch(new URL(`${projectExportPath(gh.id)}?format=bundle`, process.env.FLUX_API_URL ?? 'http://api:8080'), {
          headers: { cookie: manager.browser.cookieHeader(), origin: process.env.FLUX_PUBLIC_ORIGIN ?? '' },
        });
        assert.equal(bundle.status, 200);
        const files = untar(gunzipSync(Buffer.from(await bundle.arrayBuffer())));
        const everything = [data, ...files.values()].map((content) => (Buffer.isBuffer(content) ? content.toString('utf8') : JSON.stringify(content))).join('\n');
        // Negative control: the repository's identity is private GitHub fact that no manager's export may carry.
        for (const hidden of ['lamp-team', 'firmware', 'https://github.com/', generation, SECRET, bindingId]) assert.ok(!everything.includes(hidden), `export leaks ${hidden}`);
        assert.ok(!('bindings' in data.githubSources!), 'no bindings key');
        const checked = await (await validator())(data);
        assert.ok(checked.valid, `github export does not match its JSON Schema: ${checked.errors}`);
        const enabled = await (await validator())({ ...data, githubSources: { ...data.githubSources, rules: [{ ...data.githubSources!.rules[0], enabled: true }] } });
        assert.equal(enabled.valid, false, 'the schema rejects an enabled rule');
        const withBinding = await (await validator())({ ...data, githubSources: { ...data.githubSources, bindings: [] } });
        assert.equal(withBinding.valid, false, 'the schema rejects a bindings list');
      }
      // Revoking or disconnecting the binding changes nothing about what is withheld.
      await pool.query(`UPDATE github_bindings SET state='revoked' WHERE id=$1`, [bindingId]);
      const revoked = json<ProjectExport>(await admin.browser.request('GET', projectExportPath(gh.id)), 200, 'revoked export');
      assert.ok(!JSON.stringify(revoked).includes('firmware') && revoked.githubSources?.rules.length === 1);
      assert.equal(json<ProjectExport>(await owner.browser.request('GET', projectExportPath(lamp.id)), 200).githubSources, undefined, 'another project has none');
    } finally { await pool.end(); }
  });

  test('the leak check ignores instants at the quiet-hours minutes and catches the quiet hours themselves (#365)', async () => {
    const data = json<ProjectExport>(await owner.browser.request('GET', projectExportPath(lamp.id)), 200, 'export');
    const preferences = json<NotificationPreferences>(await partner.browser.request('GET', NOTIFICATION_PREFERENCES_PATH), 200, 'preferences');
    assert.deepEqual(preferences.quietHours, { enabled: true, start: '21:15', end: '07:05', timeZone: 'Pacific/Chatham' });
    // The export as a run at 21:15 or 07:05 UTC writes it, every instant at that minute; the old
    // bare '21:15' check failed on exactly this text.
    for (const minute of ['21:15', '07:05']) {
      const text = JSON.stringify(data).replace(/T\d{2}:\d{2}(?=:\d{2}(?:\.\d+)?Z)/g, `T${minute}`);
      assert.ok(text.includes(`T${minute}:`), 'the export carries instants');
      assert.deepEqual(leaked(text, QUIET_HOURS_MARKERS), [], `an instant at ${minute} is not a leak`);
    }
    // Negative control: the same export carrying the partner's preferences is caught on every marker.
    assert.deepEqual(leaked(JSON.stringify({ ...data, notificationPreferences: preferences }), QUIET_HOURS_MARKERS), [...QUIET_HOURS_MARKERS]);
  });

  test('the bundle is a tar.gz with project.json, docs as Markdown, the schema and a checked manifest', async () => {
    const response = await fetch(new URL(`${projectExportPath(lamp.id)}?format=bundle`, process.env.FLUX_API_URL ?? 'http://api:8080'), {
      headers: { cookie: owner.browser.cookieHeader(), origin: process.env.FLUX_PUBLIC_ORIGIN ?? '' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/gzip');
    assert.match(response.headers.get('content-disposition') ?? '', /^attachment; filename="flux-project-[0-9a-f]{8}-\d{8}T\d{6}Z\.tar\.gz"$/);
    const files = untar(gunzipSync(Buffer.from(await response.arrayBuffer())));
    const root = [...files.keys()][0]!.split('/')[0]!;
    const read = (path: string) => files.get(`${root}/${path}`);
    const manifest = JSON.parse(read('manifest.json')!.toString('utf8')) as ProjectExportManifest;
    assert.deepEqual(manifest.files.map((file) => file.path).sort(), ['README.md', `docs/${doc.id}.md`, `docs/${materialId}.md`, 'project.json', 'schema/project-export.v1.schema.json'].sort());
    for (const file of manifest.files) {
      const content = read(file.path)!;
      assert.equal(content.length, file.bytes, `${file.path} size`);
      assert.equal(createHash('sha256').update(content).digest('hex'), file.sha256, `${file.path} checksum`);
    }
    const data = JSON.parse(read('project.json')!.toString('utf8')) as ProjectExport;
    assert.equal(data.project.id, lamp.id);
    assert.equal(read(`docs/${doc.id}.md`)!.toString('utf8'), data.docs[1]!.versions[1]!.body);
    assert.deepEqual(JSON.parse(read('schema/project-export.v1.schema.json')!.toString('utf8')), JSON.parse(JSON.stringify(PROJECT_EXPORT_JSON_SCHEMA)));
    assert.match(read('README.md')!.toString('utf8'), /Re-import into Flux is not supported/);
    const everything = [...files.values()].map((content) => content.toString('utf8')).join('\n');
    for (const hidden of ['OTHERPROJECT', 'DMSECRET', 'PRIVATESKETCH']) assert.ok(!everything.includes(hidden), `bundle leaks ${hidden}`);
  });
});
