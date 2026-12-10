import type { FastifyInstance } from 'fastify';
import { companyHandwritingPath, type SetCompanyHandwritingCommand } from '@flux/contracts';
import { readCompanyHandwriting, setCompanyHandwriting, type CompanyHandwritingPorts } from '@flux/core';
import { accessReader, companyHandwritingStore, personalConnectionLookup, type Database } from '@flux/db';
import type { SessionResolver } from '../identity/index.js';
import { useDomainErrors } from '../http/commands.js';

interface Options { db: Database; sessions: SessionResolver }

const ports: CompanyHandwritingPorts = {
  access: (db) => accessReader(db as Database), handwriting: (db) => companyHandwritingStore(db as Database), connections: (db) => personalConnectionLookup(db as Database),
};

/**
 * Settings › Company › Handwriting (C-91, #1580): `GET` which key reads the pictures OCR could not, what it would cost and what waits (everyone in the company
 * but a guest), `PUT` the owner's choice of one of their own keys or none (the owner). Choosing the same key twice changes nothing, so it needs no Idempotency-Key.
 * The worker follows a change: it begins to read the pictures that wait, or stops.
 */
export async function companyHandwritingRoutes(app: FastifyInstance, { db, sessions }: Options) {
  useDomainErrors(app);
  const principal = async (request: Parameters<SessionResolver['requirePrincipal']>[0]) => (await sessions.requirePrincipal(request)).principal;
  const path = companyHandwritingPath(':workspaceId');
  app.get<{ Params: { workspaceId: string } }>(path, async (request, reply) =>
    reply.header('cache-control', 'no-store').send(await readCompanyHandwriting(await principal(request), request.params.workspaceId, db, ports)));
  app.put<{ Params: { workspaceId: string }; Body: SetCompanyHandwritingCommand }>(path, {
    schema: { body: { type: 'object', required: ['connectionId'], additionalProperties: false,
      properties: { connectionId: { anyOf: [{ type: 'null' }, { type: 'string', format: 'uuid' }] } } } },
  }, async (request) => setCompanyHandwriting(await principal(request), request.params.workspaceId, request.body, db, ports));
}
