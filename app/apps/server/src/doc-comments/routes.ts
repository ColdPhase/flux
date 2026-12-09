import type { FastifyInstance } from 'fastify';
import { docCommentMessagesPath, docCommentResolvedPath, docCommentsPath, DOC_COMMENT_LIMITS } from '@flux/contracts';
import type { Database } from '@flux/db';
import type { SessionResolver } from '../identity/index.js';
import { useDomainErrors } from '../http/commands.js';
import { docCommentUseCases } from './adapters.js';

interface Options { db: Database; sessions: SessionResolver }

const body = { type: 'string', minLength: 1, maxLength: DOC_COMMENT_LIMITS.body } as const;
const startSchema = { type: 'object', additionalProperties: false, required: ['anchor', 'quote', 'body'], properties: {
  anchor: { type: 'object', additionalProperties: false, required: ['generation', 'start', 'end'], properties: {
    generation: { type: 'string', maxLength: 36 }, start: { type: 'string', maxLength: 400 }, end: { type: 'string', maxLength: 400 } } },
  quote: { type: 'string', minLength: 1, maxLength: DOC_COMMENT_LIMITS.quote }, body } } as const;

/**
 * Comments on a passage of a Wiki page (C-85, #1648): `GET` and `POST <page>/comments` list the page's threads and start one, `POST
 * <thread>/messages` answers in it and `PUT <thread>/resolved` resolves or reopens it. Each change answers the thread. Only a signed-in
 * person's session reaches them; a local client answers with `flux_reply_to_comment`.
 */
export async function docCommentRoutes(app: FastifyInstance, { db, sessions }: Options) {
  useDomainErrors(app);
  const use = docCommentUseCases(db);
  const principal = async (request: Parameters<SessionResolver['requirePrincipal']>[0]) => (await sessions.requirePrincipal(request)).principal;
  app.get<{ Params: { docId: string } }>(docCommentsPath(':docId'), async (request, reply) =>
    reply.header('cache-control', 'no-store').send(await use.list(await principal(request), request.params.docId)));
  app.post<{ Params: { docId: string }; Body: { anchor: { generation: string; start: string; end: string }; quote: string; body: string } }>(docCommentsPath(':docId'),
    { schema: { body: startSchema } }, async (request, reply) => reply.code(201).send(await use.start(await principal(request), request.params.docId, request.body)));
  app.post<{ Params: { commentId: string }; Body: { body: string } }>(docCommentMessagesPath(':commentId'),
    { schema: { body: { type: 'object', additionalProperties: false, required: ['body'], properties: { body } } } },
    async (request, reply) => reply.code(201).send((await use.reply(await principal(request), request.params.commentId, request.body)).thread));
  app.put<{ Params: { commentId: string }; Body: { resolved: boolean } }>(docCommentResolvedPath(':commentId'),
    { schema: { body: { type: 'object', additionalProperties: false, required: ['resolved'], properties: { resolved: { type: 'boolean' } } } } },
    async (request) => use.resolve(await principal(request), request.params.commentId, request.body));
}
