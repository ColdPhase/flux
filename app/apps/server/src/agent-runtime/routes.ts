import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  AGENT_RUNTIME_BINDING_PATH, AGENT_RUNTIME_CHECK_PATH, AGENT_RUNTIME_CLIENTS, AGENT_RUNTIME_CONSOLE_PATH, AGENT_RUNTIME_CONSOLE_RESUME_PATH, AGENT_RUNTIME_ERRORS, AGENT_RUNTIME_NOTICE_PATH,
  AGENT_RUNTIME_PATH, AGENT_RUNTIME_SIGN_OUT_PATH, ANTIGRAVITY_SIGN_IN_METHODS, CLAUDE_CODE_SIGN_IN_METHODS, CODEX_SIGN_IN_METHODS,
  type AgentRuntimeClient, type AgentRuntimeConsoleResume, type AgentRuntimeConsoleTicket,
} from '@flux/contracts';
import { agentRuntimeUseCases, InvalidInputError, type AgentRuntimeConfig } from '@flux/core';
import { agentRuntimeStore, isCompanyGuest, type Database } from '@flux/db';
import { createRuntimeManagerClient, runtimeManagerPort } from '@flux/runtime-protocol';
import type { SessionResolver } from '../identity/index.js';
import { requireNotGuest } from '../access/guest-no-ai.js';
import { forbidden, UNAUTHENTICATED, useDomainErrors } from '../http/errors.js';
import { accountFingerprinter, CONSOLE_METHODS, ConsoleTickets, serveBrowserConsole, type LiveConsole } from './console.js';

/**
 * The owner's agent runtime (F-022 AIM-3). T3 #278: `GET /api/v1/agent-runtime`, `POST` and `DELETE
 * /api/v1/agent-runtime/binding`. T4 #279: the Claude Code sign-in console (`POST` and WebSocket at
 * `/api/v1/agent-runtime/console`), sign-out, a status check and dismissing the account-change notice.
 *
 * The session is the owner; no request names a slot, a binding or another person. The binding routes
 * take no input at all. The T4 routes take exactly `{client}` (and `method` for the console), from fixed
 * lists; any other field, a query parameter or an unknown value is refused. Nothing accepts a token, a
 * key, a session or a credential file. With FLUX_AGENT_RUNTIME empty the status says the instance has
 * not enabled it and the commands answer AGENT_RUNTIME_OFF.
 */
export async function agentRuntimeRoutes(app: FastifyInstance, { db, sessions, config, secret, publicOrigin, afterSignIn }: {
  db: Database; sessions: SessionResolver; config: AgentRuntimeConfig; secret: string; publicOrigin: string;
  /** Called after a plan's sign-in was recorded (the first connection gives the person Assistant). */
  afterSignIn?: (ownerUserId: string) => Promise<void>;
}) {
  useDomainErrors(app);
  const store = agentRuntimeStore(db);
  const manager = config.manager ? runtimeManagerPort(createRuntimeManagerClient(config.manager)) : null;
  const runtime = agentRuntimeUseCases(config, store, manager, { accountFingerprint: accountFingerprinter(secret) });
  const tickets = new ConsoleTickets(secret);
  const consoles = new Map<string, () => void>();
  const liveConsoles = new Map<string, LiveConsole>();
  app.addHook('onClose', async () => { for (const end of [...consoles.values()]) end(); });
  // F-022 "Commercial Terms": Flux records the operator's statement and its date; it does not verify it.
  if (config.commercialTermsAgreedOn) await store.recordCommercialTerms(config.commercialTermsAgreedOn);

  const noQuery = (request: FastifyRequest) => {
    const query = request.query as Record<string, unknown> | undefined;
    if (query && Object.keys(query).length) throw new InvalidInputError('This request takes no parameters', 'AGENT_RUNTIME_NO_INPUT');
  };
  const owner = async (request: FastifyRequest) => {
    noQuery(request);
    const body = request.body as unknown;
    if (body !== undefined && body !== null && !(typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0)) {
      throw new InvalidInputError('This request takes no fields', 'AGENT_RUNTIME_NO_INPUT');
    }
    return (await sessions.requirePrincipal(request)).user.id;
  };
  /** Exactly the named fields, each from its fixed list. */
  const fields = <T extends Record<string, readonly string[]>>(request: FastifyRequest, allowed: T): { [K in keyof T]: T[K][number] } => {
    noQuery(request);
    const body = request.body as Record<string, unknown> | null | undefined;
    const valid = typeof body === 'object' && body !== null && !Array.isArray(body)
      && Object.keys(body).sort().join(',') === Object.keys(allowed).sort().join(',')
      && Object.entries(allowed).every(([key, values]) => typeof body[key] === 'string' && values.includes(body[key] as string));
    if (!valid) throw new InvalidInputError('This request takes exactly the program (and, for a sign-in, the method)', AGENT_RUNTIME_ERRORS.invalidInput);
    return body as { [K in keyof T]: T[K][number] };
  };
  const clientOf = (request: FastifyRequest) => fields(request, { client: AGENT_RUNTIME_CLIENTS }).client as AgentRuntimeClient;
  const noStore = { 'cache-control': 'no-store' };

  // A guest of the company has no AI (AG-2): their place and sign-ins are kept, but the status shows none of them and every change of them is
  // refused, until they are a member again (C-50, #1059). Connecting one is refused the same way (#959).
  app.get(AGENT_RUNTIME_PATH, async (request, reply) => {
    const userId = await owner(request);
    return reply.headers(noStore).send(await runtime.status(userId, { hidden: await isCompanyGuest(db, userId) }));
  });
  app.post(AGENT_RUNTIME_BINDING_PATH, async (request, reply) => {
    const userId = await owner(request);
    await requireNotGuest(db, userId);
    return reply.headers(noStore).send(await runtime.bind(userId));
  });
  app.delete(AGENT_RUNTIME_BINDING_PATH, async (request, reply) => {
    const userId = await owner(request);
    await requireNotGuest(db, userId);
    return reply.code(202).headers(noStore).send(await runtime.remove(userId));
  });

  // The console: a ticket for this owner and this session, for one method of the fixed list.
  app.post(AGENT_RUNTIME_CONSOLE_PATH, async (request, reply) => {
    const session = await sessions.requirePrincipal(request);
    await requireNotGuest(db, session.user.id);
    const { client, method } = fields(request, { client: AGENT_RUNTIME_CLIENTS, method: [...CLAUDE_CODE_SIGN_IN_METHODS, ...CODEX_SIGN_IN_METHODS, ...ANTIGRAVITY_SIGN_IN_METHODS] });
    if (!CONSOLE_METHODS[client as AgentRuntimeClient].includes(method)) throw new InvalidInputError('This sign-in method belongs to the other program', AGENT_RUNTIME_ERRORS.invalidInput);
    // Checks the switch, the program and the slot now, so the person hears why before any terminal opens.
    await runtime.consoleTarget(session.user.id, client);
    const ticket: AgentRuntimeConsoleTicket = tickets.issue({ ownerUserId: session.user.id, client: client as AgentRuntimeClient, method }, session.sessionId);
    return reply.headers(noStore).send(ticket);
  });
  // After a reload: a fresh single-use ticket for this session's own pending sign-in, or 404. Another
  // session or owner learns nothing (F-027 AST-1.5/1.6).
  app.post(AGENT_RUNTIME_CONSOLE_RESUME_PATH, async (request, reply) => {
    const session = await sessions.requirePrincipal(request);
    await requireNotGuest(db, session.user.id);
    const { client } = fields(request, { client: AGENT_RUNTIME_CLIENTS });
    const live = liveConsoles.get(session.user.id);
    if (!live || live.sessionId !== session.sessionId || live.client !== client) return reply.code(404).headers(noStore).send({ error: 'No sign-in is waiting in this session', code: 'AGENT_RUNTIME_NO_PENDING_SIGN_IN' });
    const ticket = tickets.issue({ ownerUserId: session.user.id, client: live.client, method: live.method, reattach: true }, session.sessionId);
    const body: AgentRuntimeConsoleResume = { ...ticket, client: live.client, method: live.method };
    return reply.headers(noStore).send(body);
  });
  const attached = new WeakMap<FastifyRequest, { userId: string; sessionId: string }>();
  app.get(AGENT_RUNTIME_CONSOLE_PATH, {
    websocket: true,
    preValidation: async (request, reply) => {
      // Browsers always send Origin on a WebSocket upgrade; only the public origin may use the cookie.
      if (request.headers.origin !== publicOrigin) return reply.code(403).send(forbidden('ORIGIN_REJECTED'));
      const query = request.query as Record<string, unknown> | undefined;
      if (query && Object.keys(query).length) return reply.code(400).send({ error: 'This request takes no parameters', code: 'AGENT_RUNTIME_NO_INPUT' });
      const session = await sessions.resolveSession(request.headers);
      if (!session) return reply.code(401).send(UNAUTHENTICATED);
      if (!config.manager || !config.clients.length) return reply.code(409).send({ error: 'The agent runtime is off on this instance', code: AGENT_RUNTIME_ERRORS.off });
      attached.set(request, { userId: session.user.id, sessionId: session.sessionId });
    },
  }, (socket, request) => {
    const owner = attached.get(request);
    attached.delete(request);
    if (!owner || !config.manager) { socket.close(4401, 'Session ended'); return; }
    const headers = { cookie: request.headers.cookie };
    serveBrowserConsole(socket, owner, {
      runtime, tickets, manager: config.manager, open: consoles, live: liveConsoles,
      sessionAlive: async () => (await sessions.resolveSession(headers))?.sessionId === owner.sessionId,
      ...(afterSignIn ? { afterSignIn } : {}),
    });
  });

  app.post(AGENT_RUNTIME_SIGN_OUT_PATH, async (request, reply) => {
    const { user, sessionId } = await sessions.requirePrincipal(request);
    await requireNotGuest(db, user.id);
    return reply.headers(noStore).send(await runtime.signOut(user.id, clientOf(request), sessionId));
  });
  app.post(AGENT_RUNTIME_CHECK_PATH, async (request, reply) => {
    const { user, sessionId } = await sessions.requirePrincipal(request);
    await requireNotGuest(db, user.id);
    return reply.headers(noStore).send(await runtime.check(user.id, clientOf(request), sessionId));
  });
  app.post(AGENT_RUNTIME_NOTICE_PATH, async (request, reply) => {
    const { user } = await sessions.requirePrincipal(request);
    await requireNotGuest(db, user.id);
    return reply.headers(noStore).send(await runtime.dismissAccountNotice(user.id, clientOf(request)));
  });
}
