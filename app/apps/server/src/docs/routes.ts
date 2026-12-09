import type { FastifyInstance } from 'fastify';
import {
  DOC_LIMITS,
  docMovePath,
  docPath,
  docSectionsPath,
  docVersionPath,
  docVersionsPath,
  projectDocPreviewPath,
  projectDocsPath,
  type AddDocSectionCommand,
  type CreateDocCommand,
  type DocPreviewCommand,
  type DocSummary,
  type MoveDocCommand,
  type PageQuery,
  type UpdateDocCommand,
} from '@flux/contracts';
import { assertAuthorized, type ResourceRef } from '@flux/core';
import { accessReader, schema, type DbExecutor, type Database } from '@flux/db';
import { eq } from 'drizzle-orm';
import type { SessionResolver } from '../identity/index.js';
import { commandRunner, expectedVersion, useDomainErrors, versionEtag, type ReplayCheck } from '../http/commands.js';
import { docUseCases } from './adapters.js';
import { projectAuthorOwners, scopedPrincipal } from '../conversation/author-owners.js';

interface Options { db: Database; sessions: SessionResolver }

const page = { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer' }, offset: { type: 'integer' } } } as const;
const title = { type: 'string', minLength: 1, maxLength: DOC_LIMITS.title } as const;
const body = { type: 'string', maxLength: DOC_LIMITS.body } as const;
/** Why a save is the version it is (a restore, a kept text, a file); the server writes the sentence from it, nobody types one. */
const cause = { type: 'object', required: ['kind'], additionalProperties: false, properties: {
  kind: { type: 'string', enum: ['import', 'restore', 'keep_mine', 'page_left'] }, version: { type: 'integer', minimum: 1 },
  fileName: { type: 'string', minLength: 1, maxLength: DOC_LIMITS.fileName } } } as const;
const source = { type: 'object', required: ['type', 'id'], additionalProperties: false,
  properties: { type: { type: 'string', enum: ['decision'] }, id: { type: 'string' } } } as const;
const version = { type: 'integer', minimum: 1 } as const;

const pageId = { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' } as const;
const nullablePage = { anyOf: [pageId, { type: 'null' }] } as const;
const createDoc = { type: 'object', required: ['title'], additionalProperties: false, properties: { title, body, cause, from: source, parentId: pageId } } as const;
/** C-83: under `parentId` (null: the top level), after `after` (null: first; absent: last). */
const moveDoc = { type: 'object', required: ['parentId'], additionalProperties: false, properties: { parentId: nullablePage, after: nullablePage } } as const;
const updateDoc = { type: 'object', additionalProperties: false, minProperties: 1, properties: { title, body, cause, expectedVersion: version } } as const;
const addSection = { type: 'object', required: ['from'], additionalProperties: false, properties: { from: source, expectedVersion: version, under: { type: 'string', maxLength: 300 } } } as const;
const preview = { type: 'object', required: ['body'], additionalProperties: false, properties: { body } } as const;

/** A replay needs current read access to the project named in the stored response. */
const projectReader: ReplayCheck = (principal, stored, db) =>
  assertAuthorized(principal, 'project.read', { type: 'project', id: String((stored as { projectId?: unknown } | null)?.projectId ?? '') }, accessReader(db));

/**
 * The last change of each doc in one project: an agent author keeps its scoped owner while that person is in the
 * project's current audience (#339 AC-2), the same boundary as preserved message history.
 */
export async function scopedUpdaters(db: Database, items: DocSummary[]): Promise<DocSummary[]> {
  const agents = [...new Set(items.flatMap((item) => item.updatedBy.kind === 'agent' ? [item.updatedBy.id] : []))];
  if (!agents.length) return items;
  // A project's list page is one project and at most 100 rows, inside the owner read's bound.
  const { projectId, workspaceId } = items[0]!;
  const owners = await projectAuthorOwners(db, projectId, workspaceId, agents);
  return items.map((item) => ({ ...item, updatedBy: scopedPrincipal(item.updatedBy, owners) }));
}

/**
 * `/api/v1` doc routes (#112). Each handler resolves the current session and calls one core use
 * case, which authorizes. POST/PATCH accept `Idempotency-Key`; an edit and "Add to docs" on an
 * existing doc need `If-Match` (or `expectedVersion`). Responses with a version carry `ETag`.
 */
/** A doc's project as an idempotency scope (F-030 S2a-2), resolved after the session check; null for an unknown id. */
const docScope = (docId: string) => async (conn: Database): Promise<ResourceRef | null> => {
  if (!/^[0-9a-f-]{36}$/i.test(docId)) return null;
  const [row] = await (conn as unknown as DbExecutor).select({ projectId: schema.projectMaterials.projectId }).from(schema.projectMaterials)
    .where(eq(schema.projectMaterials.id, docId));
  return row ? { type: 'project', id: row.projectId } : null;
};

export async function docRoutes(app: FastifyInstance, { db, sessions }: Options) {
  useDomainErrors(app);
  const { principal, command } = commandRunner(db, sessions);
  const docs = docUseCases(db);
  const projectScope = (id: string): ResourceRef => ({ type: 'project', id });

  app.get<{ Params: { projectId: string }; Querystring: PageQuery }>(projectDocsPath(':projectId'), { schema: { querystring: page } },
    async (request) => {
      const found = await docs.listProjectDocs(await principal(request), request.params.projectId, request.query);
      return { ...found, items: await scopedUpdaters(db, found.items) };
    });
  app.post<{ Params: { projectId: string }; Body: CreateDocCommand }>(projectDocsPath(':projectId'), { schema: { body: createDoc } },
    async (request, reply) => command(request, reply, {
      operation: `POST ${projectDocsPath(':projectId')}`, scope: projectScope(request.params.projectId), status: 201, etag: true,
      run: (actor, conn) => docUseCases(conn).createDoc(actor, request.params.projectId, request.body),
      replay: projectReader,
    }));
  app.post<{ Params: { projectId: string }; Body: DocPreviewCommand }>(projectDocPreviewPath(':projectId'), { schema: { body: preview } },
    async (request) => docs.preview(await principal(request), request.params.projectId, request.body));

  app.get<{ Params: { docId: string } }>(docPath(':docId'), async (request, reply) => {
    const doc = await docs.getDoc(await principal(request), request.params.docId);
    return reply.header('etag', versionEtag(doc)).send(doc);
  });
  app.patch<{ Params: { docId: string }; Body: UpdateDocCommand }>(docPath(':docId'), { schema: { body: updateDoc } },
    async (request, reply) => command(request, reply, {
      operation: `PATCH ${docPath(':docId')}`, scope: docScope(request.params.docId), etag: true,
      run: (actor, conn) => docUseCases(conn).updateDoc(actor, request.params.docId, request.body, expectedVersion(request)),
      replay: projectReader,
    }));
  // Deleting a page for everyone (#941) needs the version the caller saw, like an edit; a retry after the page is gone is 404.
  app.delete<{ Params: { docId: string } }>(docPath(':docId'), async (request, reply) => command(request, reply, {
    operation: `DELETE ${docPath(':docId')}`, scope: docScope(request.params.docId), status: 204,
    run: (actor, conn) => docUseCases(conn).deleteDoc(actor, request.params.docId, expectedVersion(request)),
    replay: projectReader,
  }));
  // A move in the space's page tree (C-83, #1649): no text and no version change, so no If-Match; a retry with its key is one move.
  app.post<{ Params: { docId: string }; Body: MoveDocCommand }>(docMovePath(':docId'), { schema: { body: moveDoc } },
    async (request, reply) => command(request, reply, {
      operation: `POST ${docMovePath(':docId')}`, scope: docScope(request.params.docId),
      run: (actor, conn) => docUseCases(conn).moveDoc(actor, request.params.docId, request.body),
      replay: projectReader,
    }));
  app.post<{ Params: { docId: string }; Body: AddDocSectionCommand }>(docSectionsPath(':docId'), { schema: { body: addSection } },
    async (request, reply) => command(request, reply, {
      operation: `POST ${docSectionsPath(':docId')}`, scope: docScope(request.params.docId), etag: true,
      run: (actor, conn) => docUseCases(conn).addSection(actor, request.params.docId, request.body, expectedVersion(request)),
      replay: projectReader,
    }));
  app.get<{ Params: { docId: string }; Querystring: PageQuery }>(docVersionsPath(':docId'), { schema: { querystring: page } },
    async (request) => docs.listVersions(await principal(request), request.params.docId, request.query));
  app.get<{ Params: { docId: string; version: string } }>(docVersionPath(':docId', ':version' as unknown as number),
    async (request) => docs.getVersion(await principal(request), request.params.docId, request.params.version));
}
