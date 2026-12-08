import type { FastifyInstance } from 'fastify';
import { companyLanguagesPath, type SetCompanyLanguagesCommand } from '@flux/contracts';
import { readCompanyLanguages, setCompanyLanguages, type CompanyLanguagesPorts } from '@flux/core';
import { accessReader, companyLanguagesStore, type Database } from '@flux/db';
import type { SessionResolver } from '../identity/index.js';
import { useDomainErrors } from '../http/commands.js';

interface Options { db: Database; sessions: SessionResolver }

const ports: CompanyLanguagesPorts = { access: (db) => accessReader(db as Database), languages: (db) => companyLanguagesStore(db as Database) };

/**
 * Settings › Company › Languages (C-84, #1586): `GET` the list and what each language gives search and OCR (everyone in the company but a guest),
 * `PUT` the whole list in order (the owner). Setting the same list twice changes nothing, so it needs no Idempotency-Key. The worker follows a change:
 * it rebuilds the search index in the background and downloads the OCR packs the list needs.
 */
export async function companyLanguageRoutes(app: FastifyInstance, { db, sessions }: Options) {
  useDomainErrors(app);
  const principal = async (request: Parameters<SessionResolver['requirePrincipal']>[0]) => (await sessions.requirePrincipal(request)).principal;
  const path = companyLanguagesPath(':workspaceId');
  app.get<{ Params: { workspaceId: string } }>(path, async (request, reply) =>
    reply.header('cache-control', 'no-store').send(await readCompanyLanguages(await principal(request), request.params.workspaceId, db, ports)));
  app.put<{ Params: { workspaceId: string }; Body: SetCompanyLanguagesCommand }>(path, {
    schema: { body: { type: 'object', required: ['languages'], additionalProperties: false,
      properties: { languages: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 16 } } } } },
  }, async (request) => setCompanyLanguages(await principal(request), request.params.workspaceId, request.body, db, ports));
}
