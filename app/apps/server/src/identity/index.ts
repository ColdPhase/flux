import type { FastifyInstance } from 'fastify';
import { accessPorts, agentConnectionRepository, createSessionRepository, personLanguages, personLastActive, personTimeZones, type Database } from '@flux/db';
import { companyDisplayName } from '@flux/core';
import { sql } from 'drizzle-orm';
import type { ApiError, IdentityCapabilities } from '@flux/contracts';
import { createAuth, ensureOauthResource, sessionUpdateAgeSeconds, type FluxAuth } from './auth.js';
import { sessionCookieName } from './session-cookie.js';
import { registerAuthBridge } from './bridge.js';
import type { IdentityConfig, OidcConfig } from './config.js';
import { createSmtpMailer, type Mailer } from './mailer.js';
import { originViolation } from './origin.js';
import { createOauthRequests } from './oauth-flow.js';
import { createSignIns } from './sign-in.js';
import { createConfirmation, type Confirmation } from './confirmation.js';
import { createEmailClaims } from './claim.js';
import { registerClaimRoutes } from './claim-routes.js';
import { createLinkIntents } from './link.js';
import { registerLinkRoutes } from './link-routes.js';
import { cachedReachability, discoveryReachable, waitForDiscovery } from './discovery.js';
import { registerAgentOauthContext } from './oauth-context.js';
import { createDevices } from './devices.js';
import { registerIdentityRoutes } from './routes.js';
import { createActivityGate } from './last-active.js';
import { createSessionResolver, type SessionResolver } from './session.js';
import { registerBackchannelLogout } from './backchannel.js';
import { createIdpStanding, type IdpStanding } from './standing.js';
import { createOfflineStep } from './offline-step.js';
import { setupNotice } from './first-owner.js';
import { createSignUpLinks, type InviteSignUp } from './sign-up-links.js';
import { registerResetLinkRoutes } from './reset-links.js';
import { securityEvent } from '../security-log.js';

export { loadIdentityConfig, type IdentityConfig } from './config.js';
export type { InviteSignUp } from './sign-up-links.js';
export { UnauthenticatedError, type SessionContext, type SessionResolver } from './session.js';

export interface IdentityOptions {
  db: Database;
  config: IdentityConfig;
  /** Defaults to SMTP from config; pass null to force password reset unavailable. */
  mailer?: Mailer | null;
  /**
   * Paths whose POST skips the origin guard. TEST DEPLOYMENTS ONLY (#979): WebKit sends a Content-Security-Policy report with `Origin: null`,
   * and the report route (http/csp-reports.ts) only appends a bounded line to an in-memory list. Never set in an install.
   */
  originExemptPaths?: readonly string[];
  /** Invite links a sign-up may come from (F-035, #1471); the access module's `inviteSignUp`. Without it only the setup link makes an account. */
  invites?: InviteSignUp | null;
  /** A test deployment (fixture token and failure injection) also makes an account without a link (#1471). Never on an install. */
  openSignUp?: boolean;
}

export interface Identity extends SessionResolver {
  passwordReset: IdentityCapabilities['passwordReset'];
  auth: FluxAuth;
  confirmation: Confirmation;
  /** Null without a provider or with FLUX_OIDC_STANDING=off. */
  standing: IdpStanding | null;
}

/**
 * Starts identity before the server accepts requests. The OAuth resource row is ensured first, and a failure to do so stops the
 * server here (fail-fast, #916) instead of leaving Better Auth to log it and retry later; see `ensureOauthResource`.
 */
export async function startIdentity(app: FastifyInstance, options: IdentityOptions): Promise<Identity> {
  await ensureOauthResource(options.db, options.config.publicOrigin);
  return registerIdentity(app, options);
}

/**
 * Registers the origin guard, the Better Auth bridge and Flux session routes. Call it before
 * other routes so the origin guard hook applies to every state-changing request.
 */
export function registerIdentity(app: FastifyInstance, options: IdentityOptions): Identity {
  const { db, config } = options;
  const mailer = options.mailer === undefined ? (config.smtp ? createSmtpMailer(config.smtp) : null) : options.mailer;
  if (mailer) app.addHook('onClose', async () => mailer.close());
  const oauthRequests = createOauthRequests();
  const signIns = createSignIns();
  const idpStanding = config.oidc ? createIdpStanding({ db, oidc: config.oidc, authSecret: config.secret, log: app.log }) : null;
  const standing = config.oidc?.standing === 'refresh' ? idpStanding : null;
  const confirmation = createConfirmation(db, config.oidc, undefined, config.ssoOnly);
  const claims = createEmailClaims(db);
  const links = createLinkIntents(db);
  const onMailError = (error: unknown) => app.log.error({ error }, 'Password reset mail failed');
  const signUpLinks = createSignUpLinks({ db, setupToken: config.setupToken, invites: options.invites ?? null, open: options.openSignUp ?? false });
  const build = (oidc: OidcConfig | null) => createAuth({ db, config, installProvider: oidc !== null, mailer, oauthRequests, signIns, standing, confirmation, claims, links, log: app.log, onMailError, signUpLinks });
  // The OIDC plugin reads the provider's discovery document once, when its Better Auth instance starts, and
  // drops the provider if that read fails. The instance is therefore created at startup, and again once the
  // provider answers if it was down then (#310 AC-4), so no restart is needed. Routes hold this stable reference.
  let current: FluxAuth | null = null;
  let providerInstalled = false;
  let stopped = false;
  let retry: NodeJS.Timeout | undefined;
  const auth = new Proxy({} as FluxAuth, {
    get(_target, key) {
      if (!current) throw new Error('Identity is starting');
      return Reflect.get(current, key);
    },
  });
  const start = async (withProvider: boolean) => {
    const next = build(withProvider ? config.oidc : null);
    let timeout: NodeJS.Timeout | undefined;
    try {
      const context = await Promise.race([next.$context, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Identity provider initialization timed out')), 4000);
      })]);
      // generic-oauth logs a failed discovery and skips the provider without rejecting $context.
      if (withProvider && !context.socialProviders.some((provider) => provider.id === config.oidc?.providerId))
        throw new Error('Identity provider was not registered');
      if (!stopped) { current = next; providerInstalled = withProvider; }
    } finally { clearTimeout(timeout); }
  };
  // Retries with backoff (2 s doubling to 30 s) until the provider answers, then installs it once.
  const awaitProvider = (oidc: OidcConfig, delayMs = 2000) => {
    retry = setTimeout(async () => {
      if (stopped) return;
      if (await discoveryReachable(oidc)) {
        try {
          await start(true);
          // The provider that was down at the start is installed now: the sign-in page says so at once, not one answer later (#1023).
          reachable?.known(true);
          app.log.info({ issuer: oidc.issuer }, 'Single sign-on is available');
          return;
        } catch (error) {
          app.log.error({ error }, 'Single sign-on could not start; retrying');
        }
      }
      awaitProvider(oidc, Math.min(delayMs * 2, 30_000));
    }, delayMs);
    retry.unref();
  };
  app.addHook('onClose', async () => { stopped = true; clearTimeout(retry); });
  // Startup waits briefly for the provider: two probes stay inside Fastify's 10 s onReady limit. A provider that
  // is still down is then awaited in the background, so an outage at boot never stops Flux from starting.
  app.addHook('onReady', async () => {
    if (config.oidc && await waitForDiscovery(config.oidc, { attempts: 2 })) {
      try { await start(true); } catch (error) { app.log.warn({ error }, 'Identity provider initialization failed; retrying'); }
    }
    if (!current) await start(false);
    if (config.oidc && !providerInstalled) {
      app.log.warn({ issuer: config.oidc.issuer }, 'The identity provider did not answer; single sign-on is reported as not reachable until it does');
      awaitProvider(config.oidc);
    }
    // The first account comes from the setup link (#1471): say where it is while nobody has set the company up, or that it cannot exist.
    const notice = setupNotice(config, !!await accessPorts.workspaces(db).company());
    if (notice) app.log[notice.level](notice.text);
    // What startup found out is the first answer of the sign-in page, which then never waits for a probe of its own (#1023).
    reachable?.known(providerInstalled);
    await idpStanding?.reconcile();
    standing?.start();
    // Password-only accounts cannot sign in once SSO-only mode is on. Say how many, so the cutover is never silent (#315).
    if (config.ssoOnly) {
      const result = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM auth_users u
        WHERE EXISTS (SELECT 1 FROM auth_accounts c WHERE c.user_id = u.id AND c.provider_id = 'credential' AND c.password IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM auth_accounts p WHERE p.user_id = u.id AND p.provider_id <> 'credential')`);
      const stranded = Number(result.rows[0]?.n ?? 0);
      if (stranded > 0) app.log.warn({ accounts: stranded }, 'SSO-only mode: password-only accounts cannot sign in until they link the provider (run FLUX_SSO_MODE=prepare first)');
    }
  });
  app.addHook('onClose', async () => standing?.stop());
  // With an active sole provider, ordinary authentication is single sign-on only (F-024 S5a, #313).
  const sessions = createSessionResolver(auth, standing, confirmation, config.ssoOnly && config.oidc ? { db, providerId: config.oidc.providerId } : null,
    { db, maxAgeMs: config.sessionMaxAgeSeconds * 1000 },
    // #1178: a cookie Better Auth accepted is read again as one statement on its session row; Better Auth still renews and refuses.
    { db, cookieName: sessionCookieName(config.publicOrigin.startsWith('https:')), expiresInSeconds: config.sessionIdleSeconds,
      updateAgeSeconds: sessionUpdateAgeSeconds(config.sessionIdleSeconds) },
    // C-58 (#1225): a session that is used says so, at most once a minute for a person.
    createActivityGate((userId) => personLastActive(db).touch(userId), { onError: (error) => app.log.warn({ error }, 'Last active was not written') }));
  const passwordReset: IdentityCapabilities['passwordReset'] = mailer && !config.ssoOnly ? 'available' : 'unavailable';

  const exempt = new Set(options.originExemptPaths ?? []);
  app.addHook('onRequest', async (request, reply) => {
    if (exempt.size && request.method === 'POST' && exempt.has(request.url.split('?', 1)[0]!)) return;
    const violation = originViolation(request.method, request.headers, config.publicOrigin);
    if (violation) {
      // The Origin header is the sender's own text and is not copied: the reason says what was wrong with it (#997).
      securityEvent(request.log, { event: 'origin_refused', outcome: 'refused', reason: violation, route: request.routeOptions?.url ?? '/', ip: request.ip });
      // `origin` is the address Flux accepts, so the page can name it: the old loopback address of an install that has moved to its public one (#1471).
      return reply.code(403).send({ error: 'Forbidden', code: 'ORIGIN_REJECTED', reason: violation, origin: config.publicOrigin } satisfies ApiError & { reason: string; origin: string });
    }
  });

  const offlineStep = config.oidc && standing ? createOfflineStep({ oidc: config.oidc, publicOrigin: config.publicOrigin, authSecret: config.secret, standing }) : null;
  registerAuthBridge(app, { auth, publicOrigin: config.publicOrigin, passwordReset, oauthRequests, signIns, offlineStep, sessions, links });
  const reachable = config.oidc ? cachedReachability(config.oidc) : null;
  // The provider is offered from configuration; it is reachable only once installed and answering.
  const sso = async (): Promise<IdentityCapabilities['sso']> =>
    config.oidc && reachable ? { providerId: config.oidc.providerId, label: config.oidc.label, reachable: providerInstalled && await reachable() } : null;
  // Operators register this exact redirect URI with their identity provider (#113).
  if (config.oidc) app.log.info({ issuer: config.oidc.issuer, redirectUri: `${config.publicOrigin}/api/auth/callback/${config.oidc.providerId}` }, 'Single sign-on is on');
  registerIdentityRoutes(app, { sessions, devices: createDevices(db, config.secret, config.publicOrigin.startsWith('https:')), store: createSessionRepository(db), clients: agentConnectionRepository(db), timeZones: personTimeZones(db), languages: personLanguages(db), lastActive: personLastActive(db), passwordReset, signup: options.openSignUp ? 'open' : 'link', ssoOnly: config.ssoOnly, linkable: config.oidc !== null && config.ssoMode === 'prepare', sso,
    company: () => companyDisplayName(db, accessPorts), setup: async () => !config.ssoOnly && !await accessPorts.workspaces(db).company() });
  registerResetLinkRoutes(app, { db, sessions, publicOrigin: config.publicOrigin, ttlSeconds: config.passwordResetTtlSeconds, ssoOnly: config.ssoOnly, log: app.log });
  registerLinkRoutes(app, { db, sessions, links, ssoMode: config.ssoMode, publicOrigin: config.publicOrigin,
    provider: config.oidc ? { providerId: config.oidc.providerId, issuer: config.oidc.issuer, label: config.oidc.label } : null });
  registerClaimRoutes(app, { claims, publicOrigin: config.publicOrigin });
  if (config.oidc) registerBackchannelLogout(app, { db, oidc: config.oidc, standing, log: app.log });
  registerAgentOauthContext(app, db, sessions, auth, config.publicOrigin);

  return { ...sessions, passwordReset, auth, standing, confirmation };
}
