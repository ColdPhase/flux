import { randomBytes } from 'node:crypto';
import { LIVE_CONTEXT_TYPES, LIVE_SECTION_MAX, type LiveContextRef, type LiveJoinGrant, type LivePresentationRef, type LiveSession } from '@flux/contracts';
import { InvalidInputError, NotFoundError, RuleViolationError } from '../access/errors.js';
import type { Principal } from '../principal.js';
import type { LivePorts, LiveSessionRecord } from './ports.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (value: unknown, name: string) => {
  if (typeof value !== 'string' || !UUID.test(value)) throw new InvalidInputError(`${name} must be a UUID`);
  return value;
};
const human = (principal: Principal) => {
  if (principal.kind !== 'human') throw new RuleViolationError('Only people join live media sessions', 'HUMAN_SESSION_REQUIRED');
};

/** Domain boundary; transport and persistence implement the ports, never authorize by themselves. */
export function liveUseCases(ports: LivePorts) {
  async function visible({ roomId, ...session }: LiveSessionRecord): Promise<LiveSession> {
    let participants: LiveSession['participants'];
    try { participants = await ports.media.participants(roomId); }
    catch { participants = null; }
    return { ...session, participants };
  }
  async function current(principal: Principal, sessionId: string): Promise<LiveSessionRecord> {
    const session = await ports.sessions.find(uuid(sessionId, 'sessionId'));
    if (!session) throw new NotFoundError('Live session', 'LIVE_SESSION_NOT_FOUND');
    await ports.access.requireProject(principal, session.projectId);
    return session;
  }

  return {
    async start(principal: Principal, context: LiveContextRef, clientSessionId: string): Promise<LiveSession> {
      human(principal);
      if (!context || !(LIVE_CONTEXT_TYPES as readonly string[]).includes(context.type))
        throw new InvalidInputError('context must name a space, conversation, work item or wiki doc');
      uuid(context.id, 'context.id');
      uuid(clientSessionId, 'clientSessionId');
      const { projectId } = await ports.access.resolveContext(principal, context);
      const session = await ports.sessions.createOrGet(principal, projectId, context, clientSessionId, ports.media.ensureRoom);
      if (session.state !== 'available') throw new RuleViolationError('This session has ended', 'LIVE_SESSION_ENDED');
      return visible(session);
    },

    async get(principal: Principal, sessionId: string): Promise<LiveSession> {
      human(principal);
      return ports.sessions.withRead(principal, uuid(sessionId, 'sessionId'), visible);
    },

    /**
     * `authSessionId` is the caller's authentication session. The grant works only through
     * the Flux signaling gate, and only with that same session's cookie (#128).
     */
    async join(principal: Principal, sessionId: string, authSessionId: string): Promise<LiveJoinGrant> {
      human(principal);
      if (typeof authSessionId !== 'string' || !authSessionId)
        throw new RuleViolationError('Live media needs a signed-in session', 'HUMAN_SESSION_REQUIRED');
      // 128 random bits; the SFU keeps it as participant metadata across token refreshes.
      const admission = { id: randomBytes(16).toString('base64url'), authSessionId };
      return ports.sessions.withAdmission(principal, uuid(sessionId, 'sessionId'), async (session) => {
        await ports.media.requireRoom(session.roomId);
        const grant = await ports.media.grant(session.roomId, principal.id, admission.id);
        return { session: await visible(session), mediaUrl: ports.mediaUrl, token: grant.token, expiresAt: grant.expiresAt.toISOString() };
      }, admission);
    },

    /**
     * Rechecked by the signaling gate before every connect, resume and reconnect: current
     * project and anchor access, and an available session. Returns the room the caller's
     * grant must name; an older generation's grant no longer matches it.
     */
    async signalRoom(principal: Principal, sessionId: string): Promise<string> {
      human(principal);
      return ports.sessions.withRead(principal, uuid(sessionId, 'sessionId'), async (session) => {
        if (session.state !== 'available') throw new NotFoundError('Live session', 'LIVE_SESSION_NOT_FOUND');
        return session.roomId;
      });
    },

    /**
     * Leave ends only the caller's current authentication session in this room (#128): its
     * admissions are revoked and their participants disconnected. The same person's other
     * tab or device stays connected; there is no all-device leave.
     */
    async leave(principal: Principal, sessionId: string, authSessionId: string): Promise<void> {
      human(principal);
      if (typeof authSessionId !== 'string' || !authSessionId)
        throw new RuleViolationError('Live media needs a signed-in session', 'HUMAN_SESSION_REQUIRED');
      const session = await ports.sessions.find(uuid(sessionId, 'sessionId'));
      if (!session) return;
      if (session.state === 'ending' || session.state === 'ended') return;
      // A person may disconnect their own media even after project access was revoked.
      const admissions = await ports.sessions.endAdmissions(session.id, principal, authSessionId);
      if (admissions.length) await ports.media.removeAdmissions(session.roomId, principal.id, admissions);
    },

    async present(principal: Principal, sessionId: string, ref: LivePresentationRef, clientEventId: string): Promise<void> {
      human(principal);
      const session = await current(principal, sessionId);
      if (session.state !== 'available') throw new RuleViolationError('This session has ended', 'LIVE_SESSION_ENDED');
      uuid(clientEventId, 'clientEventId');
      if (!ref || !['message', 'material', 'work'].includes(ref.type) || !Number.isInteger(ref.version) || ref.version < 1)
        throw new InvalidInputError('ref must name a versioned Flux object');
      uuid(ref.id, 'ref.id');
      const section = (ref as { section?: unknown }).section;
      if (section !== undefined && (ref.type !== 'material' || !Number.isInteger(section) || (section as number) < 0 || (section as number) > LIVE_SECTION_MAX))
        throw new InvalidInputError('section names a heading of a Wiki page');
      await ports.access.requirePresentation(principal, session.projectId, ref);
      await ports.sessions.present(session.id, principal, ref, clientEventId);
    },

    /** C-79 (#1661): Stop showing. Only the person whose Show is the session's current one ends it. */
    async stopShowing(principal: Principal, sessionId: string): Promise<void> {
      human(principal);
      const session = await current(principal, sessionId);
      if (session.state !== 'available') return;
      await ports.sessions.stopShowing(session.id, principal);
    },

    /** C-87 (#1722): the caller follows `presenterId` in this call (null: nobody). The room's people read it; nothing is stored. */
    async follow(principal: Principal, sessionId: string, presenterId: string | null): Promise<void> {
      human(principal);
      const session = await current(principal, sessionId);
      if (session.state !== 'available') return;
      if (presenterId !== null && (typeof presenterId !== 'string' || !presenterId || presenterId === principal.id || presenterId.length > 90
        || Array.from(presenterId).some((char) => char.codePointAt(0)! < 32 || char.codePointAt(0)! === 127)))
        throw new InvalidInputError('presenterId must name another person or be null');
      await ports.media.setFollowing(session.roomId, principal.id, presenterId);
    },

    /** C-88 (#1700): the caller's link is weak (or no longer): the room's people see the signal bars on their face. Nothing is stored. */
    async setLink(principal: Principal, sessionId: string, weak: boolean): Promise<void> {
      human(principal);
      const session = await current(principal, sessionId);
      if (session.state !== 'available') return;
      if (typeof weak !== 'boolean') throw new InvalidInputError('weak must be true or false');
      await ports.media.setLink(session.roomId, principal.id, weak);
    },

    async presentations(principal: Principal, sessionId: string, after: string | null = null, limit = 50) {
      human(principal);
      uuid(sessionId, 'sessionId');
      if (after !== null) uuid(after, 'after');
      if (!Number.isInteger(limit) || limit < 1 || limit > 50)
        throw new InvalidInputError('limit must be between 1 and 50');
      return ports.sessions.pagePresentations(principal, sessionId, after, limit);
    },
  };
}
