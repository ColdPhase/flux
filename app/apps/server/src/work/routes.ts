import { policyWorkAccess } from './access.js';
import type { FastifyInstance } from 'fastify';
import {
  CHECKLIST_LIMITS,
  LABEL_COLOURS,
  LABEL_LIMITS,
  TASK_PRIORITIES,
  labelPath,
  projectLabelsPath,
  taskChecklistItemPath,
  taskChecklistPath,
  taskPlacePath,
  type PlaceTaskCommand,
  taskReminderPath,
  type SetTaskReminderCommand,
  taskCreationUndoPath,
  taskWaitingDonePath,
  type UndoTaskCreationCommand,
  decisionAcceptPath,
  decisionWithdrawPath, decisionUnacceptPath,
  decisionPath,
  projectDecisionsPath,
  projectLinksPath,
  projectWorkPath,
  projectObjectNoticesPath,
  projectTaskNoticesPath,
  taskActivityPath,
  taskDiscussionPath,
  WORK_LIMITS,
  WORK_STATUSES,
  workItemPath,
  workspaceAssignedWorkPath,
  workspaceGivenWorkPath,
  type AcceptDecisionCommand,
  type AddChecklistItemCommand,
  type ChangeChecklistItemCommand,
  type CreateLabelCommand,
  type UpdateLabelCommand,
  type CreateObjectLinkCommand,
  type CreateWorkCommand,
  type PageQuery,
  type ProposeDecisionCommand,
  type UpdateWorkCommand,
  type ConversationWindowQuery,
  type TaskActivityQuery,
  type TaskContributionCommand,
} from '@flux/contracts';
import { assertAuthorized, ConflictError, InvalidInputError, type ResourceRef, type FileStorage } from '@flux/core';
import { accessReader, workRows, type DbExecutor, type Database } from '@flux/db';
import type { SessionResolver } from '../identity/index.js';
import { commandRunner, expectedVersion, useDomainErrors, versionEtag, type ReplayCheck } from '../http/commands.js';
import { workRepository, workUseCases } from './adapters.js';
import { taskDiscussionUseCases } from './task-discussions.js';

interface Options { db: Database; sessions: SessionResolver; storage: FileStorage }

const page = { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer' }, offset: { type: 'integer' } } } as const;
const title = { type: 'string', minLength: 1, maxLength: WORK_LIMITS.title } as const;
const principalRef = { type: ['object', 'null'], required: ['kind', 'id'], additionalProperties: false,
  properties: { kind: { type: 'string', enum: ['human', 'agent'] }, id: { type: 'string', minLength: 1 } } } as const;
const waitingOn = { type: ['object', 'null'], required: ['kind', 'id'], additionalProperties: false,
  properties: { kind: { type: 'string', enum: ['decision', 'task'] }, id: { type: 'string', minLength: 1 } } } as const;
const objectRef = { type: 'object', required: ['type', 'id'], additionalProperties: false,
  properties: { type: { type: 'string', enum: ['message', 'material', 'work', 'decision', 'doc'] }, id: { type: 'string' }, version: { type: 'integer' } } } as const;
const refs = { type: 'array', maxItems: WORK_LIMITS.links, items: objectRef } as const;
const ids = { type: 'array', maxItems: WORK_LIMITS.links, items: { type: 'string' } } as const;
const status = { type: 'string', enum: [...WORK_STATUSES] } as const;
const version = { type: 'integer', minimum: 1 } as const;
// A calendar date (#488). Core checks that the day exists and the year is 1970-9999; the schema fixes the type and size.
const dueOn = { type: ['string', 'null'], maxLength: 10 } as const;
// Plan fields (#152). Core trims and bounds them exactly; the schema only fixes their shape and size.
// A task's checklist is made with its items' words (C-89); the items then change one at a time. Core trims and bounds each exactly.
const checklist = { type: 'array', maxItems: CHECKLIST_LIMITS.items, items: { type: 'string' } } as const;
const priority = { type: 'string', enum: [...TASK_PRIORITIES] } as const;
// How a task repeats (#1698): core checks the rule exactly; the schema fixes the type and size.
const repeat = { type: ['object', 'null'], maxProperties: 3 } as const;
const labelIds = { type: 'array', maxItems: LABEL_LIMITS.perTask, items: { type: 'string' } } as const;
const dependencyIds = { type: 'array', maxItems: WORK_LIMITS.dependencies, items: { type: 'string' } } as const;
const planIntent = { type: ['object', 'null'], required: ['materialId', 'version', 'intentKey'], additionalProperties: false,
  properties: { materialId: { type: 'string' }, version: { type: 'integer' }, intentKey: { type: 'string' } } } as const;

// A task's owners (#1669): everyone who is to do it, a list of people and agents. Core checks each one and that none is named twice.
const owners = { type: 'array', maxItems: WORK_LIMITS.owners, items: { type: 'object', required: ['kind', 'id'], additionalProperties: false,
  properties: { kind: { type: 'string', enum: ['human', 'agent'] }, id: { type: 'string', minLength: 1 } } } } as const;

const createWork = { type: 'object', required: ['title'], additionalProperties: false, properties: {
  title, outcome: { type: 'string', maxLength: WORK_LIMITS.outcome }, owners, status, waitingFor: principalRef, waitingOn, dueOn,
  blocker: { type: 'string', maxLength: WORK_LIMITS.blocker }, sources: refs, related: refs, clientCommandId: { type: 'string', format: 'uuid' },
  checklist, priority, repeat, labelIds, dependencyIds, planIntent, parentId: { type: 'string', format: 'uuid' },
} } as const;
const updateWork = { type: 'object', additionalProperties: false, minProperties: 1, properties: {
  title, outcome: { type: 'string', maxLength: WORK_LIMITS.outcome }, owners, status, waitingFor: principalRef, waitingOn, dropped: { type: 'boolean' }, cameOfIt: { type: ['string', 'null'], maxLength: 2000 }, dueOn,
  restore: { type: 'boolean', enum: [true] },
  blocker: { type: ['string', 'null'], maxLength: WORK_LIMITS.blocker }, expectedVersion: version,
  expectedGithubRuleRevision: { type: 'integer', minimum: 0 },
  clientCommandId: { type: 'string', format: 'uuid' },
  priority, repeat, labelIds, dependencyIds,
  // C-81: the task it is part of; null makes it a task of its own.
  parentId: { type: ['string', 'null'], format: 'uuid' },
} } as const;
const addItem = { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string' }, id: { type: 'string', format: 'uuid' }, at: { type: 'integer', minimum: 0, maximum: CHECKLIST_LIMITS.items } } } as const;
const changeItem = { type: 'object', additionalProperties: false, minProperties: 1, properties: { text: { type: 'string' }, done: { type: 'boolean' } } } as const;
const placeTask = { type: 'object', additionalProperties: false, minProperties: 1, maxProperties: 1,
  properties: { before: { type: 'string', format: 'uuid' }, after: { type: 'string', format: 'uuid' }, edge: { type: 'string', enum: ['top', 'bottom'] } } } as const;
const createLabel = { type: 'object', required: ['name', 'colour'], additionalProperties: false,
  properties: { name: { type: 'string' }, colour: { type: 'string', enum: [...LABEL_COLOURS] } } } as const;
const updateLabel = { type: 'object', additionalProperties: false, minProperties: 1,
  properties: { name: { type: 'string' }, colour: { type: 'string', enum: [...LABEL_COLOURS] } } } as const;
const proposeDecision = { type: 'object', required: ['title'], additionalProperties: false, properties: {
  title, rationale: { type: 'string', maxLength: WORK_LIMITS.rationale }, supersedes: { type: 'string' }, sources: refs, affects: ids,
} } as const;
const acceptDecision = { type: 'object', additionalProperties: false, properties: { expectedVersion: version } } as const;
const createLink = { type: 'object', required: ['from', 'to'], additionalProperties: false, properties: {
  from: { type: 'object', required: ['type', 'id'], additionalProperties: false, properties: { type: { type: 'string', enum: ['work', 'decision'] }, id: { type: 'string' } } },
  to: objectRef,
} } as const;

/** A replay needs current read access to the project named in the stored response. */
const projectReader: ReplayCheck = (principal, body, db) =>
  assertAuthorized(principal, 'project.read', { type: 'project', id: String((body as { projectId?: unknown } | null)?.projectId ?? '') }, accessReader(db));

/**
 * `/api/v1` work and decision routes (#101). Each handler resolves the current session
 * and calls one core use case, which authorizes. Every POST/PATCH accepts `Idempotency-Key`;
 * changing work and accepting a decision need `If-Match` (or `expectedVersion`).
 */
export async function workRoutes(app: FastifyInstance, { db, sessions, storage }: Options) {
  useDomainErrors(app);
  const { principal, command } = commandRunner(db, sessions);
  const work = workUseCases(db);
  const projectScope = (id: string): ResourceRef => ({ type: 'project', id });
  /** The project of a task or decision as an idempotency scope, resolved after the session check; null for an unknown id. */
  const locatedScope = (type: 'work' | 'decision', id: string) => async (conn: Database): Promise<ResourceRef | null> => {
    const located = /^[0-9a-f-]{36}$/i.test(id) ? await workRows(conn as unknown as DbExecutor).locate(type, id) : null;
    return located ? projectScope(located.projectId) : null;
  };

  const discussion = taskDiscussionUseCases(db, storage);
  app.get<{ Params: { workId: string }; Querystring: ConversationWindowQuery }>(taskDiscussionPath(':workId'),
    { schema: { querystring: { type: 'object', additionalProperties: false,
      properties: { limit: { type: 'integer' }, beforeSequence: { type: 'integer' } } } } },
    async (request) => discussion.getDiscussion(await principal(request), request.params.workId, request.query));
  app.post<{ Params: { workId: string }; Body: TaskContributionCommand }>(taskDiscussionPath(':workId'),
    { preValidation: async (request) => {
      // Reject attempted authorship before AJV can strip additional fields.
      if (request.body && (Object.hasOwn(request.body, 'author') || Object.hasOwn(request.body, 'authorId')))
        throw new InvalidInputError('The authenticated actor supplies message authorship');
    }, schema: { body: { type: 'object', required: ['body', 'clientMessageId'], additionalProperties: false,
      properties: { body: { type: 'string', minLength: 0, maxLength: 100_000 }, attachmentIds: { type: 'array', maxItems: 10, items: { type: 'string' } }, clientMessageId: { type: 'string' },
        kind: { type: 'string', enum: ['text', 'handoff'] },
        source: { type: 'object', required: ['materialId', 'version'], additionalProperties: false,
          properties: { materialId: { type: 'string' }, version: { type: 'integer' } } } } } } },
    async (request, reply) => reply.code(201).send(await discussion.contribute(await principal(request), request.params.workId, request.body)));

  // The same readers as the task itself: a task the caller cannot read is the same 404 as GET /work/:workId (#488).
  app.get<{ Params: { workId: string }; Querystring: TaskActivityQuery }>(taskActivityPath(':workId'),
    { schema: { querystring: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer' }, before: { type: 'string', maxLength: 200 } } } } },
    async (request) => work.getTaskActivity(await principal(request), request.params.workId, request.query));

  app.get<{ Params: { projectId: string }; Querystring: PageQuery }>(projectTaskNoticesPath(':projectId'), { schema: { querystring: page } },
    async (request) => work.listTaskNotices(await principal(request), request.params.projectId, request.query));

  // The decisions the conversation announces (#694); the project's audience, like the task notices.
  app.get<{ Params: { projectId: string }; Querystring: PageQuery }>(projectObjectNoticesPath(':projectId'), { schema: { querystring: page } },
    async (request) => work.listObjectNotices(await principal(request), request.params.projectId, request.query));

  app.get<{ Params: { projectId: string }; Querystring: PageQuery }>(projectWorkPath(':projectId'), { schema: { querystring: page } },
    async (request) => work.listWork(await principal(request), request.params.projectId, request.query));
  app.post<{ Params: { projectId: string }; Body: CreateWorkCommand }>(projectWorkPath(':projectId'), { schema: { body: createWork } },
    async (request, reply) => command(request, reply, {
      operation: `POST ${projectWorkPath(':projectId')}`, scope: projectScope(request.params.projectId), status: 201, etag: true,
      run: (actor, conn) => workUseCases(conn).createWork(actor, request.params.projectId, request.body),
      replay: async (actor, body, conn) => {
        await policyWorkAccess(conn).requireProject(actor, 'write', request.params.projectId, { lock: true });
        await projectReader(actor, body, conn);
        // The transport cache retains this task fence until its stored response is
        // chosen. A lifecycle read alone can race Undo after the replay callback.
        await workRepository(conn).prepareTaskUse([String((body as { id: string }).id)]);
        const current = await workUseCases(conn).getWork(actor, String((body as { id: string }).id));
        if (current.lifecycle?.state === 'creation_reverted') throw new ConflictError('Task creation was undone; open its history', 'TASK_CREATION_REVERTED');
      },
    }));
  app.get<{ Params: { workId: string } }>(workItemPath(':workId'), async (request, reply) => {
    const item = await work.getWork(await principal(request), request.params.workId);
    return reply.header('etag', versionEtag(item)).send(item);
  });
  app.post<{ Params: { workId: string }; Body: UndoTaskCreationCommand }>(taskCreationUndoPath(':workId'),
    { schema: { body: { type: 'object', additionalProperties: false, required: ['clientCommandId', 'expectedVersion'],
      properties: { clientCommandId: { type: 'string', format: 'uuid' }, expectedVersion: version } } } },
    async (request) => work.undoTaskCreation(await principal(request), request.params.workId, request.body));
  // The person a blocked task waits for says they are done (#868): reading the space is enough, the task's version is the If-Match.
  app.post<{ Params: { workId: string } }>(taskWaitingDonePath(':workId'), async (request, reply) => {
    const item = await work.resolveWaiting(await principal(request), request.params.workId, expectedVersion(request));
    return reply.header('etag', versionEtag(item)).send(item);
  });
  app.patch<{ Params: { workId: string }; Body: UpdateWorkCommand }>(workItemPath(':workId'), { schema: { body: updateWork },
    // A plan intent is immutable: say so instead of letting the schema silently drop the field.
    preValidation: async (request) => {
      if (request.body && typeof request.body === 'object' && Object.hasOwn(request.body, 'planIntent'))
        throw new InvalidInputError('A task keeps the plan intent it was created with', 'PLAN_INTENT_IMMUTABLE');
    } },
    async (request, reply) => command(request, reply, {
      operation: `PATCH ${workItemPath(':workId')}`, scope: locatedScope('work', request.params.workId), etag: true,
      run: (actor, conn) => workUseCases(conn).updateWork(actor, request.params.workId, request.body, expectedVersion(request), undefined, { endsClientHold: true }),
      replay: projectReader,
    }));

  // The items of a task's checklist (C-89): each is its own command, made on the list as it is now and carrying no version, so two ticks at once
  // both land. They answer with the task, whose version they moved.
  app.post<{ Params: { workId: string }; Body: AddChecklistItemCommand }>(taskChecklistPath(':workId'), { schema: { body: addItem } },
    async (request, reply) => {
      const item = await work.addChecklistItem(await principal(request), request.params.workId, request.body);
      return reply.code(201).header('etag', versionEtag(item)).send(item);
    });
  // The place of a task in its column (C-93, #1695), shared by the space: it carries no version, so two drags at once both land.
  app.post<{ Params: { workId: string }; Body: PlaceTaskCommand }>(taskPlacePath(':workId'), { schema: { body: placeTask } },
    async (request, reply) => {
      const item = await work.placeTask(await principal(request), request.params.workId, request.body);
      return reply.header('etag', versionEtag(item)).send(item);
    });
  app.patch<{ Params: { workId: string; itemId: string }; Body: ChangeChecklistItemCommand }>(taskChecklistItemPath(':workId', ':itemId'), { schema: { body: changeItem } },
    async (request, reply) => {
      const item = await work.changeChecklistItem(await principal(request), request.params.workId, request.params.itemId, request.body);
      return reply.header('etag', versionEtag(item)).send(item);
    });
  app.delete<{ Params: { workId: string; itemId: string } }>(taskChecklistItemPath(':workId', ':itemId'), async (request, reply) => {
    const item = await work.removeChecklistItem(await principal(request), request.params.workId, request.params.itemId);
    return reply.header('etag', versionEtag(item)).send(item);
  });

  // A person's own reminder on a task (#1697, C-94): read, set and cleared by that person alone, who needs only the right to read the task.
  app.get<{ Params: { workId: string } }>(taskReminderPath(':workId'), async (request, reply) => reply.header('cache-control', 'no-store').send(await work.getReminder(await principal(request), request.params.workId)));
  app.put<{ Params: { workId: string }; Body: SetTaskReminderCommand }>(taskReminderPath(':workId'), { schema: { body: { type: 'object', required: ['at'], additionalProperties: false,
    properties: { at: { type: 'string', maxLength: 40 } } } } }, async (request) => work.setReminder(await principal(request), request.params.workId, request.body));
  app.delete<{ Params: { workId: string } }>(taskReminderPath(':workId'), async (request) => work.clearReminder(await principal(request), request.params.workId));

  // The labels of a space (C-89): anyone who can change its tasks makes one (never a guest); renaming and deleting are its admins'.
  app.get<{ Params: { projectId: string } }>(projectLabelsPath(':projectId'), async (request) => work.listLabels(await principal(request), request.params.projectId));
  app.post<{ Params: { projectId: string }; Body: CreateLabelCommand }>(projectLabelsPath(':projectId'), { schema: { body: createLabel } },
    async (request, reply) => reply.code(201).send(await work.createLabel(await principal(request), request.params.projectId, request.body)));
  app.patch<{ Params: { labelId: string }; Body: UpdateLabelCommand }>(labelPath(':labelId'), { schema: { body: updateLabel } },
    async (request) => work.updateLabel(await principal(request), request.params.labelId, request.body));
  app.delete<{ Params: { labelId: string } }>(labelPath(':labelId'), async (request, reply) => {
    await work.deleteLabel(await principal(request), request.params.labelId);
    return reply.status(204).send();
  });

  app.get<{ Params: { projectId: string }; Querystring: PageQuery }>(projectDecisionsPath(':projectId'), { schema: { querystring: page } },
    async (request) => work.listDecisions(await principal(request), request.params.projectId, request.query));
  app.post<{ Params: { projectId: string }; Body: ProposeDecisionCommand }>(projectDecisionsPath(':projectId'), { schema: { body: proposeDecision } },
    async (request, reply) => command(request, reply, {
      operation: `POST ${projectDecisionsPath(':projectId')}`, scope: projectScope(request.params.projectId), status: 201, etag: true,
      run: (actor, conn) => workUseCases(conn).proposeDecision(actor, request.params.projectId, request.body),
      replay: projectReader,
    }));
  app.get<{ Params: { decisionId: string } }>(decisionPath(':decisionId'), async (request, reply) => {
    const decision = await work.getDecision(await principal(request), request.params.decisionId);
    return reply.header('etag', versionEtag(decision)).send(decision);
  });
  app.post<{ Params: { decisionId: string }; Body: AcceptDecisionCommand }>(decisionAcceptPath(':decisionId'), { schema: { body: acceptDecision } },
    async (request, reply) => command(request, reply, {
      // F-030: scoped to the decision's project, so an encrypted workspace's stored response is sealed (the body carries the title).
      operation: `POST ${decisionAcceptPath(':decisionId')}`, scope: locatedScope('decision', request.params.decisionId), etag: true,
      run: (actor, conn) => workUseCases(conn).acceptDecision(actor, request.params.decisionId, expectedVersion(request)),
      replay: projectReader,
    }));

  // Its accepter takes an acceptance back with Undo (#1424 round 8): proposed again, the replaced decision back, the resumed tasks waiting again.
  app.post<{ Params: { decisionId: string } }>(decisionUnacceptPath(':decisionId'), async (request, reply) => {
    const decision = await work.unacceptDecision(await principal(request), request.params.decisionId, expectedVersion(request));
    return reply.header('etag', versionEtag(decision)).send(decision);
  });

  // Its proposer takes a proposal back with Undo (#1424 L): gone for everyone, with its notifications and Inbox items. If-Match is its version.
  app.post<{ Params: { decisionId: string } }>(decisionWithdrawPath(':decisionId'), async (request, reply) => {
    await work.withdrawDecision(await principal(request), request.params.decisionId, expectedVersion(request));
    return reply.status(204).send();
  });

  app.post<{ Params: { projectId: string }; Body: CreateObjectLinkCommand }>(projectLinksPath(':projectId'), { schema: { body: createLink } },
    async (request, reply) => command(request, reply, {
      operation: `POST ${projectLinksPath(':projectId')}`, scope: projectScope(request.params.projectId), status: 201,
      run: (actor, conn) => workUseCases(conn).createLink(actor, request.params.projectId, request.body),
      replay: projectReader,
    }));

  app.get<{ Params: { workspaceId: string }; Querystring: PageQuery }>(workspaceAssignedWorkPath(':workspaceId'), { schema: { querystring: page } },
    async (request) => work.listAssigned(await principal(request), request.params.workspaceId, request.query));
  app.get<{ Params: { workspaceId: string }; Querystring: PageQuery }>(workspaceGivenWorkPath(':workspaceId'), { schema: { querystring: page } },
    async (request) => work.listGiven(await principal(request), request.params.workspaceId, request.query));
}
