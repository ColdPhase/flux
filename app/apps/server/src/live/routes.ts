import type { FastifyInstance } from 'fastify';
import type { LiveContextRef, LivePresentationRef, PresentLiveContextCommand, SetLiveFollowingCommand, SetLiveLinkCommand, StartLiveSessionCommand } from '@flux/contracts';
import { LIVE_CONTEXT_TYPES, LIVE_SECTION_MAX, LIVE_SESSIONS_PATH, liveJoinPath, liveLeavePath, liveFollowingPath, liveLinkPath, livePresentPath, livePresentationsPath, liveSessionPath, liveStopShowingPath } from '@flux/contracts';
import { DomainError, liveUseCases, RateLimitedError, type LivePorts } from '@flux/core';
import type { SessionResolver } from '../identity/index.js';
import { useDomainErrors } from '../http/commands.js';
import type { LiveLifecycle } from './lifecycle.js';
import type { JoinRateLimiter } from './rate-limit.js';
import type { LiveRevocationCoordinator } from './revocation.js';

interface Options { ports: LivePorts; sessions: SessionResolver; lifecycle?: Pick<LiveLifecycle, 'reconcile'>;
  revocation?: Pick<LiveRevocationCoordinator, 'recoverMissingRoom'>;
  /** Per-user join limit of this API instance, created by the composition root. */
  joinLimiter?: JoinRateLimiter }

const id = { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' } as const;
const context = { type: 'object', required: ['type', 'id'], additionalProperties: false,
  properties: { type: { type: 'string', enum: [...LIVE_CONTEXT_TYPES] }, id } } as const;
const presentation = { type: 'object', required: ['type', 'id', 'version'], additionalProperties: false,
  properties: { type: { type: 'string', enum: ['message', 'material', 'work'] }, id,
    version: { type: 'integer', minimum: 1 }, section: { type: 'integer', minimum: 0, maximum: LIVE_SECTION_MAX } } } as const;

/** API policy runs before transport grants; the browser starts with all devices off. */
export async function liveRoutes(app: FastifyInstance, { ports, sessions, lifecycle, revocation, joinLimiter }: Options) {
  useDomainErrors(app);
  // A limited join says when to try again (HTTP 429 + Retry-After).
  app.addHook('onError', async (_request, reply, error) => {
    if (error instanceof RateLimitedError) reply.header('retry-after', String(error.retryAfterSeconds));
  });
  const live = liveUseCases(ports);
  const principal = async (request: Parameters<SessionResolver['requirePrincipal']>[0]) => (await sessions.requirePrincipal(request)).principal;

  app.post<{ Body: StartLiveSessionCommand }>(LIVE_SESSIONS_PATH, {
    schema: { body: { type: 'object', required: ['context', 'clientSessionId'], additionalProperties: false,
      properties: { context, clientSessionId: id } } },
  }, async (request, reply) => reply.code(201).send(await live.start(await principal(request), request.body.context as LiveContextRef, request.body.clientSessionId)));

  app.get<{ Params: { sessionId: string } }>(liveSessionPath(':sessionId'),
    async (request) => live.get(await principal(request), request.params.sessionId));

  app.post<{ Params: { sessionId: string } }>(liveJoinPath(':sessionId'), async (request) => {
    const { principal: caller, sessionId: authSessionId } = await sessions.requirePrincipal(request);
    // Counted before any database or SFU work, so a runaway client stays cheap.
    joinLimiter?.take(caller.id);
    // The grant is admitted only with this same cookie session at the signaling gate (#128).
    try { return await live.join(caller, request.params.sessionId, authSessionId); }
    catch (error) {
      if (!revocation || !(error instanceof DomainError) ||
        !['LIVE_ROOM_GONE', 'LIVE_SESSION_ROTATING'].includes(error.code)) throw error;
      await revocation.recoverMissingRoom(request.params.sessionId);
      // This is a new admission, including current project and anchor checks.
      return live.join(caller, request.params.sessionId, authSessionId);
    }
  });

  app.post<{ Params: { sessionId: string } }>(liveLeavePath(':sessionId'), async (request, reply) => {
    // Only this device's session leaves; the person's other sessions stay connected (#128).
    const { principal: caller, sessionId: authSessionId } = await sessions.requirePrincipal(request);
    await live.leave(caller, request.params.sessionId, authSessionId);
    await lifecycle?.reconcile(request.params.sessionId);
    return reply.code(204).send();
  });

  app.post<{ Params: { sessionId: string }; Body: PresentLiveContextCommand }>(livePresentPath(':sessionId'), {
    schema: { body: { type: 'object', required: ['ref', 'clientEventId'], additionalProperties: false,
      properties: { ref: presentation, clientEventId: id } } },
  }, async (request, reply) => {
    await live.present(await principal(request), request.params.sessionId, request.body.ref as LivePresentationRef, request.body.clientEventId);
    return reply.code(204).send();
  });

  // C-79 (#1661): Stop showing ends the caller's Show for everyone in the call.
  app.post<{ Params: { sessionId: string } }>(liveStopShowingPath(':sessionId'), {
    schema: { params: { type: 'object', required: ['sessionId'], properties: { sessionId: id } } },
  }, async (request, reply) => {
    await live.stopShowing(await principal(request), request.params.sessionId);
    return reply.code(204).send();
  });

  // C-87 (#1722): Follow tells the room who the caller follows, so the presenter's line can name them.
  app.post<{ Params: { sessionId: string }; Body: SetLiveFollowingCommand }>(liveFollowingPath(':sessionId'), {
    schema: { params: { type: 'object', required: ['sessionId'], properties: { sessionId: id } },
      body: { type: 'object', required: ['presenterId'], additionalProperties: false,
        properties: { presenterId: { type: ['string', 'null'], minLength: 1, maxLength: 90 } } } },
  }, async (request, reply) => {
    await live.follow(await principal(request), request.params.sessionId, request.body.presenterId);
    return reply.code(204).send();
  });

  // C-88 (#1700): the caller's own link is weak (or no longer): the room's people see the signal bars on their face.
  app.post<{ Params: { sessionId: string }; Body: SetLiveLinkCommand }>(liveLinkPath(':sessionId'), {
    schema: { params: { type: 'object', required: ['sessionId'], properties: { sessionId: id } },
      body: { type: 'object', required: ['weak'], additionalProperties: false, properties: { weak: { type: 'boolean' } } } },
  }, async (request, reply) => {
    await live.setLink(await principal(request), request.params.sessionId, request.body.weak);
    return reply.code(204).send();
  });

  app.get<{ Params: { sessionId: string }; Querystring: { after?: string; limit?: number } }>(
    livePresentationsPath(':sessionId'), {
      schema: { params: { type: 'object', required: ['sessionId'], properties: { sessionId: id } },
        querystring: { type: 'object', additionalProperties: false,
          properties: { after: id, limit: { type: 'integer', minimum: 1, maximum: 50 } } } },
    }, async (request) => live.presentations(await principal(request), request.params.sessionId,
      request.query.after ?? null, request.query.limit ?? 50));
}
