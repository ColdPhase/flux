import type { FastifyInstance } from 'fastify';
import { READING_PATH, type ReadingCommand } from '@flux/contracts';
import { accessReader, readingNotices, type Database } from '@flux/db';
import { authorize, InvalidInputError, NotFoundError } from '@flux/core';
import type { SessionResolver } from '../identity/index.js';
import { commandRunner, useDomainErrors } from '../http/commands.js';
import { returnUseCases } from '../returns/adapters.js';

interface Options { db: Database; sessions: SessionResolver }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `PUT /api/v1/reading` (#1643, #1650): a tab says what it shows, and again every `READING_BEAT_MS` while it stays, or `place: null` when
 * it leaves or goes to the background. Nothing is stored: the worker hears it on a NOTIFY and skips the push for what its person is looking at,
 * and a space shown to its end moves its return point, so the person's other devices stop listing what was read here.
 * Idempotent by nature (the same report says the same thing), so it takes no Idempotency-Key. Only a signed-in person reads; an agent has no screen.
 */
export async function readingRoutes(app: FastifyInstance, { db, sessions }: Options) {
  useDomainErrors(app);
  const { principal } = commandRunner(db, sessions);
  const returns = returnUseCases(db);
  const notices = readingNotices(db);
  app.put<{ Body: ReadingCommand }>(READING_PATH, { schema: { body: {
    type: 'object', required: ['client', 'place'], additionalProperties: false,
    properties: {
      client: { type: 'string', minLength: 8, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' },
      place: { anyOf: [{ type: 'null' }, { type: 'object', required: ['type', 'id'], additionalProperties: false, properties: {
        type: { type: 'string', enum: ['project', 'dm'] }, id: { type: 'string', maxLength: 64 } } }] },
      atEnd: { type: 'boolean' },
    },
  } } }, async (request, reply) => {
    const who = await principal(request);
    if (who.kind !== 'human') throw new InvalidInputError('Only a person reads on a screen', 'READING_HUMAN_ONLY');
    const { client, place, atEnd } = request.body;
    if (place) {
      if (!UUID.test(place.id)) throw new InvalidInputError('The place needs a valid id', 'INVALID_PLACE');
      const id = place.id.toLowerCase();
      // The same read right as the place's own screen: a place the person cannot read is reported as a missing one.
      const read = place.type === 'project'
        ? await authorize(who, 'project.read', { type: 'project', id }, accessReader(db))
        : await authorize(who, 'dm.read', { type: 'dm', id }, accessReader(db));
      if (!read.allowed) throw new NotFoundError(place.type === 'project' ? 'Project' : 'Direct message', place.type === 'project' ? 'PROJECT_NOT_FOUND' : 'DM_NOT_FOUND');
      if (place.type === 'project' && atEnd) await returns.readThrough(who, { type: 'project', id });
      await notices.send({ userId: who.id, client, place: `${place.type}:${id}` });
    } else await notices.send({ userId: who.id, client, place: null });
    return reply.code(204).send();
  });
}
