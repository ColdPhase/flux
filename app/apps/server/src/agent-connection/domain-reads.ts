import type { AgentToolRegistrar, ToolCall } from './tool-registry.js';
import { z } from 'zod';
import { citeMark, dayInZone, docHeadings, NO_OWNER_FILTER, TASK_DUE_FILTERS, TASK_PRIORITIES, viaName, type CiteKind, type TaskListFilters } from '@flux/contracts';
import { conversationUseCases, DomainError, getProject, NotFoundError } from '@flux/core';
import { accessPorts, docCommentRows, personTimeZones, schema, type Database, type DbExecutor } from '@flux/db';
import { eq } from 'drizzle-orm';
import { conversationStore } from '../conversation/store.js';
import { docUseCases } from '../docs/adapters.js';
import { workUseCases } from '../work/adapters.js';
import { taskDiscussionInTransaction } from '../work/task-discussions.js';
import { withAgentConnection } from './context.js';
import { spacePerson } from './space-person.js';
import { labelIdsOf } from './work-actions.js';
import { currentPassages } from '../doc-comments/anchors.js';
import { AUTHORS, messagesForAgents, withAgentLabels } from './authors.js';
import { toolError, toolResult } from './tool-results.js';
import { taskDiscussionSizes } from './search-reads.js';

const page = { limit: z.int().min(1).max(50).default(20), offset: z.int().min(0).max(10_000).default(0) };
const projectPage = z.object({ projectId: z.uuid(), ...page });
/** The toolbar's filters (C-93, #1696) as an agent gives them: a task matches one entry of each list given, and every list given must match. */
const taskFilters = {
  mine: z.boolean().optional().describe('Only the tasks you own.'),
  priority: z.array(z.enum(TASK_PRIORITIES)).min(1).max(4).optional().describe('Only these priorities: urgent, high, normal or low.'),
  labels: z.array(z.string().min(1).max(40)).min(1).max(10).optional().describe('Only tasks with one of these labels of the space, by name (flux_list_labels).'),
  owners: z.array(z.string().min(1).max(200)).min(1).max(20).optional().describe('Only tasks owned by one of these people of the space (name or user id); "nobody" is a task with no owner.'),
  due: z.array(z.enum(TASK_DUE_FILTERS)).min(1).max(4).optional().describe('Only these due days: overdue, today, week (today to the coming Sunday) or none (no date). Read in your owner\'s day.'),
};
const object = z.object({ projectId: z.uuid(), id: z.uuid() });
const chunk = { offset: z.int().min(0).max(100_000).default(0), version: z.int().min(1).optional() };
const TEXT_CHUNK = 20_000;
/**
 * A personal run's pages stay small, so a long read costs no more than it must and stays far from the route's safety
 * bound. The text page is 12,000 characters, and its encoded bytes (counted as the route counts them: the tool JSON
 * is encoded again in the content) stay under 12 KiB, leaving room for metadata.
 * Collections return at most 10 items per page. Continuation cursors are unchanged.
 */
const RUN_TEXT_CHUNK = 12_000;
const RUN_TEXT_ENCODED_BYTES = 12 * 1024;
const RUN_PAGE_LIMIT = 10;
/** How many of a page's headings a read lists: enough to cite a section of a long page, few enough to cost little (C-62). */
const SECTIONS_SHOWN = 40;
const annotations = { readOnlyHint: true };
/** Chunking always reports coverage; a continuation cannot silently switch source versions. */
function textChunk(body: string, version: number, offset: number, expected: number | undefined, run: boolean) {
  if (offset > 0 && expected === undefined)
    throw new DomainError(400, 'VERSION_REQUIRED', 'A continuation needs the source version from the first page');
  if (expected !== undefined && version !== expected)
    throw new DomainError(409, 'SOURCE_VERSION_CONFLICT', 'The source changed; read it again from the first page');
  const end = textPageEnd(body, offset, run);
  return { body: body.slice(offset, end), offset, totalLength: body.length, nextOffset: end < body.length ? end : null };
}

/** Where a page of text read from `offset` ends: 20,000 characters, or a run's smaller page (see {@link runChunkEnd}). */
export const textPageEnd = (body: string, offset: number, run: boolean) => run ? runChunkEnd(body, offset) : Math.min(body.length, offset + TEXT_CHUNK);

/** The end of a run's text page: at most 12,000 characters, shorter while its encoded size is over 12 KiB, never inside a surrogate pair. */
function runChunkEnd(body: string, offset: number) {
  let end = Math.min(body.length, offset + RUN_TEXT_CHUNK);
  while (end > offset + 1 && Buffer.byteLength(JSON.stringify(JSON.stringify(body.slice(offset, end))), 'utf8') > RUN_TEXT_ENCODED_BYTES)
    end = offset + Math.floor((end - offset) * 0.8);
  if (end < body.length && end - 1 > offset && /[\uD800-\uDBFF]/.test(body[end - 1]!)) end -= 1;
  return end;
}

/** An object a tool returns, with the mark that cites it in an answer (C-62): the agent copies `cite` and never composes one. */
const cited = <T extends { id: string }>(kind: CiteKind, item: T): T & { cite: string } => ({ ...item, cite: citeMark(kind, item.id) });
const citedItems = <T extends { id: string }>(kind: CiteKind, page: { items: T[] }) => ({ ...page, items: page.items.map((item) => cited(kind, item)) });

/** Canonical readers under the owner's rights. No separate MCP object model. */
export function registerAgentDomainReads(server: AgentToolRegistrar, db: Database) {
  const isRun = ({ claims }: ToolCall) => claims.run !== undefined;
  const pageLimit = (call: ToolCall, limit: number) => isRun(call) ? Math.min(limit, RUN_PAGE_LIMIT) : limit;
  const capped = <T extends { limit: number }>(call: ToolCall, query: T): T => ({ ...query, limit: pageLimit(call, query.limit) });
  /** A read of one space names every agent in it with its owner, "Assistant (Ada's agent)" (#1160). */
  async function result<T>({ claims }: ToolCall, projectId: string | null, read: Parameters<typeof withAgentConnection<T>>[4]) {
    try {
      return toolResult(await withAgentConnection(db, claims, 'read', projectId, async (context) =>
        projectId === null ? read(context) : withAgentLabels(context.tx, projectId, context.workspaceId, await read(context))));
    } catch (error) { return toolError(error); }
  }

  server.registerTool('flux_list_contexts', { title: 'List your Flux projects',
    description: 'List the projects you can read and this connection can still use.', inputSchema: z.object({}), annotations },
  (_input, call) => result(call, null, async ({ tx, reachable, principal, requireProject }) => {
    const projects = [];
    for (const id of await reachable()) {
      // A space the connection cannot use now (AI turned off there, access lost) is left out; the others are still listed (AG-10).
      try {
        await requireProject(id);
        const project = await getProject(principal, id, tx, accessPorts);
        projects.push({ id: project.id, name: project.name, workspaceId: project.workspaceId });
      } catch (error) { if (!(error instanceof DomainError)) throw error; }
    }
    return { projects };
  }));

  server.registerTool('flux_list_materials', { title: 'List Wiki pages by id',
    description: 'A page of the space\'s Wiki pages (every saved source is one): IDs, titles and versions, as citations name them. No private drafts.',
    inputSchema: projectPage, annotations }, ({ projectId, ...query }, call) => result(call, projectId, async ({ tx, principal }) =>
    ({ projectId, ...await conversationStore(tx).listSourceMaterials(principal, projectId, capped(call, query)) })));

  server.registerTool('flux_read_material', { title: 'Read a Wiki page by id',
    description: 'Read a Wiki page\'s text by its id (url is the link of a page that was a saved source) in 20,000-character pages; continue with nextOffset and the same version.',
    inputSchema: z.object({ projectId: z.uuid(), materialId: z.uuid(), ...chunk }), annotations },
  ({ projectId, materialId, offset, version }, call) => result(call, projectId, async ({ tx, principal, requireObject }) => {
    await requireObject(projectId, 'doc', materialId);
    const material = await conversationStore(tx).getMaterial(principal, materialId);
    return { projectId, materialId: material.materialId, version: material.version, title: material.title,
      url: material.url, updatedAt: material.updatedAt, ...textChunk(material.body, material.version, offset, version, isRun(call)) };
  }));

  // C-93, #1756: the tasks as the Tasks tab lists them: each column from top to bottom, kept by the toolbar's own filters (the same SQL; Mine is the agent's).
  server.registerTool('flux_list_work', { title: 'List native project tasks',
    description: 'A page of the project\'s tasks, each column from top to bottom (To do, Doing, Blocked, Done), with versions and links. Filter them like the Tasks toolbar: mine, '
      + 'priority (urgent), labels, owners, due (week is This week). A task matches one entry of each list given.',
    inputSchema: z.object({ projectId: z.uuid(), ...page, ...taskFilters }), annotations },
  async ({ projectId, mine, priority, labels, owners, due, ...query }, call) => {
    let named: { labelIds?: string[]; people?: string[] };
    try {
      // Names become ids before the read, as a change tool's do; a name the space has no one or no label for is refused in words that say what to do.
      const people: string[] = [];
      for (const one of owners ?? []) people.push(/^nobody$/i.test(one.trim()) ? NO_OWNER_FILTER : `human:${await spacePerson(db, call.claims, projectId, one)}`);
      named = { ...(labels ? { labelIds: await labelIdsOf(db, call, projectId, labels) } : {}), ...(owners ? { people: [...new Set(people)] } : {}) };
    } catch (error) { return toolError(error); }
    return result(call, projectId, async ({ tx, principal, connection }) => {
      const today = due ? dayInZone(new Date(), await personTimeZones(tx).get(connection.ownerUserId)) : undefined;
      const filters: TaskListFilters = { ...(mine ? { mine } : {}), ...(priority ? { priorities: priority } : {}), ...named, ...(due ? { due, today } : {}) };
      return citedItems('task', await workUseCases(tx).listTasks(principal, projectId, capped(call, query), filters));
    });
  });
  // C-89: the labels of a space, which a task is given by name.
  server.registerTool('flux_list_labels', { title: 'List the labels of a space',
    description: 'The space\'s labels: name, colour (teal, indigo, ochre, clay, sage, plum or grey) and how many tasks carry each. Set a task\'s labels by these names with flux_create_task or flux_update_task; make a new one with flux_create_label.',
    inputSchema: z.object({ projectId: z.uuid() }), annotations }, ({ projectId }, call) => result(call, projectId, async ({ tx, principal }) =>
    ({ projectId, ...await workUseCases(tx).listLabels(principal, projectId) })));
  server.registerTool('flux_get_work', { title: 'Read a native task',
    description: 'Read one task: its checklist (each item with its id, words, whether it is ticked, who ticked it and when), priority and labels too. With discussion.messages, flux_get_task_discussion reads what people said about it.',
    inputSchema: object, annotations }, ({ projectId, id }, call) => result(call, projectId, async ({ tx, principal, requireObject, workspaceId }) => {
    await requireObject(projectId, 'work', id);
    const work = cited('task', await workUseCases(tx).getWork(principal, id));
    // The task's discussion, when it holds messages (#1410): its facts are often there and not in the task itself.
    const messages = (await taskDiscussionSizes(tx, workspaceId, [id])).get(id);
    return messages ? { ...work, discussion: { messages } } : work;
  }));
  server.registerTool('flux_list_decisions', { title: 'List project decisions', description: 'A page of decisions: proposed, accepted and superseded.',
    inputSchema: projectPage, annotations }, ({ projectId, ...query }, call) => result(call, projectId, async ({ tx, principal }) => citedItems('decision', await workUseCases(tx).listDecisions(principal, projectId, capped(call, query)))));
  server.registerTool('flux_get_decision', { title: 'Read a project decision', description: 'Read one decision, its authors and status.',
    inputSchema: object, annotations }, ({ projectId, id }, call) => result(call, projectId, async ({ tx, principal, requireObject }) => {
    await requireObject(projectId, 'decision', id); return cited('decision', await workUseCases(tx).getDecision(principal, id));
  }));

  server.registerTool('flux_list_docs', { title: 'List project wiki',
    description: 'The space\'s Wiki as its page tree (C-83): titles, versions and states in the tree\'s order, each page after the page it is under, '
      + 'with parentId (null at the top level) and depth (0 at the top level). For how, what or why in the space, look here before you say you do not know.',
    inputSchema: projectPage, annotations }, ({ projectId, ...query }, call) => result(call, projectId, async ({ tx, principal }) => citedItems('doc', await docUseCases(tx).listTree(principal, projectId, capped(call, query)))));
  server.registerTool('flux_get_doc', { title: 'Read project wiki text',
    description: 'Read a Wiki page in 20,000-character pages; continue with nextOffset and the same version. For a how, what or why question about the space, read the page that fits, '
      + 'not only a search snippet. To cite it, copy its cite, or with a section from its sections (first page, in order) [doc:ID#2]. '
      + 'The first page also lists the open comment threads on passages of the page (comments: the quoted words, the passage as it reads now or null when its words were deleted, the messages); answer one with flux_reply_to_comment.',
    inputSchema: z.object({ projectId: z.uuid(), id: z.uuid(), ...chunk }), annotations },
  ({ projectId, id, offset, version }, call) => result(call, projectId, async ({ tx, principal, requireObject }) => {
    await requireObject(projectId, 'doc', id);
    const { body, html: _html, ...doc } = await docUseCases(tx).getDoc(principal, id);
    void _html;
    // The page's headings, as its Contents numbers them (C-62): an answer cites a section by its place in this list. Its open comment threads
    // (C-85 (23)) come on the first page too, each with the words its passage has now (null: on removed text).
    return { ...doc, cite: citeMark('doc', doc.id), ...(offset === 0 ? { sections: docHeadings(body).slice(0, SECTIONS_SHOWN), ...await openComments(tx, doc.id) } : {}),
      ...textChunk(body, doc.version, offset, version, isRun(call)) };
  }));

  server.registerTool('flux_list_conversations', { title: 'List project conversations', description: 'A page of project conversations.',
    inputSchema: projectPage, annotations }, ({ projectId, ...query }, call) => result(call, projectId, ({ tx, principal }) => conversationUseCases(conversationStore(tx)).listConversations(principal, projectId, capped(call, query))));
  server.registerTool('flux_get_conversation', { title: 'Read a project conversation',
    description: `Read up to 50 messages; use nextBeforeSequence for older ones. ${AUTHORS}`,
    inputSchema: z.object({ projectId: z.uuid(), id: z.uuid(), limit: z.int().min(1).max(50).default(20), beforeSequence: z.int().min(1).optional() }), annotations },
  ({ projectId, id, ...query }, call) => result(call, projectId, async ({ tx, principal, requireObject }) => {
    await requireObject(projectId, 'conversation', id);
    const conversation = await conversationUseCases(conversationStore(tx)).getConversation(principal, id, { ...query, limit: pageLimit(call, query.limit) });
    return { ...conversation, messages: await messagesForAgents(tx, projectId, conversation.messages) };
  }));

  // The task's one discussion (#868): the same audience as the task. The task names its project, which must be a selected one.
  server.registerTool('flux_get_task_discussion', { title: 'Read a task\'s discussion',
    description: `The people's and agents' messages about a task, up to 50; use messagePage.nextBeforeSequence for older ones. Reading creates nothing. ${AUTHORS}`,
    inputSchema: z.strictObject({ taskId: z.uuid(), limit: z.int().min(1).max(50).default(20), beforeSequence: z.int().min(1).optional() }), annotations },
  async ({ taskId, limit, beforeSequence }, call) => {
    // The lookup runs inside the checked transaction (AG-10): a space with AI off answers SPACE_AI_OFF.
    return result(call, null, async ({ tx, principal, requireProject, workspaceId }) => {
      const [task] = await tx.select({ projectId: schema.projectWorkItems.projectId }).from(schema.projectWorkItems).where(eq(schema.projectWorkItems.id, taskId));
      if (!task) throw new NotFoundError('Project', 'PROJECT_NOT_FOUND');
      await requireProject(task.projectId);
      const discussion = await taskDiscussionInTransaction(tx).getDiscussion(principal, taskId, { limit: pageLimit(call, limit), ...(beforeSequence === undefined ? {} : { beforeSequence }) });
      const root = discussion.root ? (await messagesForAgents(tx, task.projectId, [discussion.root]))[0]! : null;
      return withAgentLabels(tx, task.projectId, workspaceId, { ...discussion, root, messages: await messagesForAgents(tx, task.projectId, discussion.messages) });
    });
  });
}

/** The page's open comment threads for an agent (C-85 (23)), newest first, at most 50: what was quoted, where it reads now, the messages. */
async function openComments(tx: DbExecutor, docId: string) {
  const threads = (await docCommentRows(tx).list(docId, 200)).filter((thread) => thread.resolvedAt === null).slice(0, 50);
  if (!threads.length) return {};
  const passages = await currentPassages(tx, docId, threads);
  return { comments: threads.map((thread) => ({ id: thread.id, quote: thread.quote, passage: passages.get(thread.id) ?? null, startedOnVersion: thread.startedVersion,
    messages: thread.messages.map((message) => ({ id: message.id, author: viaName(message.author.name, message.author.via),
      body: message.body, at: message.createdAt.toISOString() })) })) };
}
