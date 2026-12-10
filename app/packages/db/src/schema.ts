import { sql } from 'drizzle-orm';
import { customType, pgTable, text, timestamp, date, uuid, integer, smallint, jsonb, boolean, bigserial, bigint, index, uniqueIndex, primaryKey, foreignKey, unique, check, type AnyPgColumn, type PgTableExtraConfigValue } from 'drizzle-orm/pg-core';
import { AGENT_MAY_DO, AGENT_OPERATIONS, withoutInvisibleFormat, type TaskRepeat, type AgentJsonValue, type AgentPostcondition, type CoWorkSourceRef } from '@flux/contracts';
import { AI_PROVIDER_KINDS, ASSISTANT_RUN_END_REASONS, type AiProviderKind, type AiRate } from '@flux/contracts';

/**
 * The name of a person, an agent or a connection (#1347): plain text in the database, and cleaned of direction controls and invisible format
 * characters wherever it is read through the schema, so a name stored before they were refused (or one that came from an identity provider or
 * an OAuth client) can never reorder or hide the text drawn beside it.
 */
const displayName = customType<{ data: string; driverData: string }>({ dataType: () => 'text', fromDriver: (value) => withoutInvisibleFormat(value) });

export const samples = pgTable('samples', {
  id: uuid('id').primaryKey(),
  title: text('title').notNull(),
  createdBy: text('created_by').notNull(),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const events = pgTable('events', {
  id: uuid('id').primaryKey(),
  kind: text('kind').notNull(),
  objectId: uuid('object_id').notNull(),
  actorId: text('actor_id').notNull(),
  data: jsonb('data').notNull(),
  // Added in migration 0003; null for pre-tenant fixture events.
  workspaceId: uuid('workspace_id').references((): AnyPgColumn => workspaces.id, { onDelete: 'cascade' }),
  // Added in migration 0004. Assigned by a trigger in commit order; the stream cursor.
  seq: bigserial('seq', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const outbox = pgTable('outbox', {
  id: uuid('id').primaryKey(),
  eventId: uuid('event_id').notNull().references(() => events.id),
  state: text('state').notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sampleResults = pgTable('sample_results', {
  sampleId: uuid('sample_id').primaryKey().references(() => samples.id),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  workerId: text('worker_id').notNull(),
});

// Better Auth core models (migration 0002). Better Auth owns login and session
// lifecycle only; Flux grants live in Flux tables. Keys match Better Auth field names.
export const authUsers = pgTable('auth_users', {
  id: text('id').primaryKey(),
  name: displayName('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  /** Raised by a password reset and by "Sign out all other devices" (migration 0036, #1031): device cookies of an older generation stop counting. */
  deviceGeneration: integer('device_generation').notNull().default(0),
  /** The IANA zone of the browser the person uses Flux in, saved by the web app when it differs (migration 0052, #1168, C-57); UTC until one has said. */
  timeZone: text('time_zone').notNull().default('UTC'),
  /** The language Flux speaks to the person, in the app and in their emails and push (migration 0124, #1586, C-95): a shipped code, 'en' until one is set. */
  interfaceLanguage: text('interface_language').notNull().default('en'),
  /** True while the language follows the person's browser (the default): the web app then saves the browser's language when it differs. */
  interfaceLanguageAuto: boolean('interface_language_auto').notNull().default(true),
  /** When the person's signed-in session was last active, at most one write a minute, null until then or while `showLastActive` is off (migration 0060, #1225, C-58). */
  lastActiveAt: timestamp('last_active_at', { withTimezone: true }),
  /** "Show when I was last active" (Settings › Account): on by default; off, nothing writes `lastActiveAt` and the one held was erased. */
  showLastActive: boolean('show_last_active').notNull().default(true),
  /** Home's first-steps card done for the person (migration 0078, #1438): null while it may show; set once, on every device, when they hide it or no step is left. */
  firstStepsHiddenAt: timestamp('first_steps_hidden_at', { withTimezone: true }),
  image: text('image'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A person's profile photo (F-039, #1226, migration 0062): `id` is its version in the immutable URL; the three WebP renditions are
 * file objects. A deleted row queues its objects in `file_garbage` (trigger), so a new photo, a removal and a deleted account all free them.
 */
export const personPhotos = pgTable('person_photos', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull().unique().references(() => authUsers.id, { onDelete: 'cascade' }),
  object64: uuid('object_64').notNull(),
  object128: uuid('object_128').notNull(),
  object256: uuid('object_256').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const authSessions = pgTable('auth_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  /** Carries, for one INSERT, the password version a check accepted (migration 0042, #1088); the trigger compares it and clears it, so it is never stored. */
  passwordVersionChecked: integer('password_version_checked'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index('auth_sessions_user_id_idx').on(table.userId)]);

export const authAccounts = pgTable('auth_accounts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
  scope: text('scope'),
  password: text('password'),
  /** Bumped by a trigger on every write of the password (migration 0042, #1088): what a password check is compared with at the write. */
  passwordVersion: integer('password_version').notNull().default(0),
  /** Carries, for one UPDATE, the version the change was checked against (migration 0042, #1088); the trigger compares it and clears it, so it is never stored. */
  passwordVersionExpected: integer('password_version_expected'),
  /** When the identity provider last confirmed this identity (migration 0071, #312); null for a password account. */
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('auth_accounts_user_id_idx').on(table.userId),
  uniqueIndex('auth_accounts_provider_account_idx').on(table.providerId, table.accountId),
]);

export const authVerifications = pgTable('auth_verifications', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index('auth_verifications_identifier_idx').on(table.identifier)]);

/**
 * A provider sign-in whose email is held by another account (migration 0091, #313). A pending row is the proof,
 * from the verified ID token, that this browser may ask to claim the address of an UNVERIFIED account; claiming
 * writes the audit trail. The token is a secret in a cookie; only its hash is stored.
 */
export const authEmailClaims = pgTable('auth_email_claims', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  providerId: text('provider_id').notNull(),
  subject: text('subject').notNull(),
  email: text('email').notNull(),
  heldBy: text('held_by').notNull(),
  state: text('state').notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  releasedEmail: text('released_email'),
});

/**
 * An explicit link of a password account to the one provider, before cutover (migration 0092, #315). Only the hash of
 * the browser's token is kept; `used` marks the identity linked, and an intent is never reused.
 */
export const authLinkIntents = pgTable('auth_link_intents', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull(),
  providerId: text('provider_id').notNull(),
  state: text('state').notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
}, (table) => [index('auth_link_intents_user_idx').on(table.userId)]);

/**
 * Password reset links (migration 0082, #1471): one row per link, mailed or made in Settings › Company or by `./flux reset-link`, keyed by
 * the hashed verification identifier Better Auth stores for its token. Never the token.
 */
export const passwordResetLinks = pgTable('password_reset_links', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  verificationIdentifier: text('verification_identifier').notNull().unique(),
  via: text('via').$type<'settings' | 'command' | 'email'>().notNull(),
  madeBy: text('made_by').references(() => authUsers.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
}, (table) => [index('password_reset_links_open_idx').on(table.userId).where(sql`used_at IS NULL AND stopped_at IS NULL`)]);

/** Operator re-keys and provider unlinks (migrations 0093/0095, #315). Old issuer fields stay NULL when history never recorded them. */
export const authIdentityAudit = pgTable('auth_identity_audit', {
  id: text('id').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  action: text('action').notNull(),
  userId: text('user_id').notNull(),
  providerId: text('provider_id').notNull(),
  oldIssuer: text('old_issuer'),
  newIssuer: text('new_issuer'),
  oldSubject: text('old_subject'),
  newSubject: text('new_subject'),
  actor: text('actor').notNull(),
  reason: text('reason').notNull(),
  mode: text('mode').notNull(),
}, (table) => [index('auth_identity_audit_user_idx').on(table.userId)]);

/** How a session signed in (migration 0066, #310): password or provider id, the IdP's `sid`, and when it vouched. */
export const authSessionIdentities = pgTable('auth_session_identities', {
  sessionId: text('session_id').primaryKey().references(() => authSessions.id, { onDelete: 'cascade' }),
  method: text('method').notNull(),
  idpSid: text('idp_sid'),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The standing check of a person's account at the identity provider (migration 0070, #311). The sealed
 * offline refresh token lives only here; backups keep this table's definition but not its rows.
 */
export const authIdpStanding = pgTable('auth_idp_standing', {
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  providerId: text('provider_id').notNull(),
  state: text('state').notNull().default('ok'),
  reason: text('reason'),
  refreshTokenEnc: text('refresh_token_enc'),
  /** The provider session (`sid`) the stored token was issued for (migration 0085, #314). */
  refreshTokenSid: text('refresh_token_sid'),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  stateChangedAt: timestamp('state_changed_at', { withTimezone: true }).notNull().defaultNow(),
  lastCheckAt: timestamp('last_check_at', { withTimezone: true }),
  lastOutcome: text('last_outcome'),
  nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull().defaultNow(),
  leaseId: text('lease_id'),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
}, (table) => [primaryKey({ columns: [table.userId, table.providerId] })]);

/** Seen back-channel logout token ids (migration 0073, #314): a `jti` is accepted once per provider until it expires. */
export const authLogoutTokens = pgTable('auth_logout_tokens', {
  providerId: text('provider_id').notNull(),
  jti: text('jti').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (table) => [primaryKey({ columns: [table.providerId, table.jti] }), index('auth_logout_tokens_expires_idx').on(table.expiresAt)]);

/**
 * Better Auth's per-address request limiter, kept in the database so every API process counts the same attempts (migration 0022, #990).
 * One row per `address|path`; `last_request` is milliseconds since the epoch, as Better Auth writes it.
 */
export const authRateLimits = pgTable('auth_rate_limits', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
}, (table) => [index('auth_rate_limits_last_request_idx').on(table.lastRequest)]);

/**
 * Wrong passwords per account (migration 0022, #990): the account's own back-off, which a change of address cannot get around. The key is a
 * hash of the lower-cased sign-in address, so a probe of an address nobody holds leaves no readable address here; an unknown address is counted
 * and slowed exactly like a real one. Every API process reads and writes the same row.
 */
export const authSignInThrottle = pgTable('auth_sign_in_throttle', {
  accountHash: text('account_hash').primaryKey(),
  failures: integer('failures').notNull(),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true }).notNull(),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
}, (table) => [index('auth_sign_in_throttle_last_failure_idx').on(table.lastFailureAt)]);

// Better Auth MCP/OAuth provider models (migration 0009).
export const jwks = pgTable("jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  alg: text("alg"),
  crv: text("crv"),
});

export const oauthClient = pgTable(
  "oauth_client",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: boolean("disabled").default(false),
    skipConsent: boolean("skip_consent"),
    enableEndSession: boolean("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: text("scopes").array(),
    clientCredentialsScopes: text("client_credentials_scopes")
      .array()
      .default([]),
    userId: text("user_id").references(() => authUsers.id, {
      onDelete: "cascade",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts").array(),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").array().notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris").array(),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: boolean(
      "backchannel_logout_session_required",
    ),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types").array(),
    responseTypes: text("response_types").array(),
    requirePKCE: boolean("require_pkce"),
    dpopBoundAccessTokens: boolean("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: jsonb("metadata"),
  },
  (table) => [index("oauthClient_userId_idx").on(table.userId)],
);

export const oauthResource = pgTable("oauth_resource", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes").array(),
  customClaims: jsonb("custom_claims"),
  dpopBoundAccessTokensRequired: boolean(
    "dpop_bound_access_tokens_required",
  ).default(false),
  disabled: boolean("disabled").default(false),
  createdAt: timestamp("created_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }),
  policyVersion: integer("policy_version").default(1),
  metadata: jsonb("metadata"),
});

export const oauthClientResource = pgTable(
  "oauth_client_resource",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: "cascade" }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("oauthClientResource_clientId_resourceId_uidx").on(
      table.clientId,
      table.resourceId,
    ),
    index("oauthClientResource_clientId_idx").on(table.clientId),
    index("oauthClientResource_resourceId_idx").on(table.resourceId),
  ],
);

export const oauthRefreshToken = pgTable(
  "oauth_refresh_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => authSessions.id, {
      onDelete: "set null",
    }),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: timestamp("rotation_replay_expires_at", { withTimezone: true }),
    authTime: timestamp("auth_time", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    index("oauthRefreshToken_clientId_idx").on(table.clientId),
    index("oauthRefreshToken_sessionId_idx").on(table.sessionId),
    index("oauthRefreshToken_userId_idx").on(table.userId),
    index("oauthRefreshToken_authorizationCodeId_idx").on(
      table.authorizationCodeId,
    ),
  ],
);

export const oauthAccessToken = pgTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => authSessions.id, {
      onDelete: "set null",
    }),
    userId: text("user_id").references(() => authUsers.id, {
      onDelete: "cascade",
    }),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    refreshId: text("refresh_id").references(() => oauthRefreshToken.id, {
      onDelete: "cascade",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    revoked: timestamp("revoked", { withTimezone: true }),
    confirmation: jsonb("confirmation"),
    scopes: text("scopes").array().notNull(),
  },
  (table) => [
    index("oauthAccessToken_clientId_idx").on(table.clientId),
    index("oauthAccessToken_sessionId_idx").on(table.sessionId),
    index("oauthAccessToken_userId_idx").on(table.userId),
    index("oauthAccessToken_authorizationCodeId_idx").on(
      table.authorizationCodeId,
    ),
    index("oauthAccessToken_refreshId_idx").on(table.refreshId),
  ],
);

export const oauthConsent = pgTable(
  "oauth_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    userId: text("user_id").references(() => authUsers.id, {
      onDelete: "cascade",
    }),
    referenceId: text("reference_id"),
    resources: text("resources").array(),
    requestedUserInfoClaims: text("requested_user_info_claims").array(),
    scopes: text("scopes").array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("oauthConsent_clientId_idx").on(table.clientId),
    index("oauthConsent_userId_idx").on(table.userId),
  ],
);

export const oauthClientAssertion = pgTable("oauth_client_assertion", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});


// Workspaces, membership, projects, grants and agents (migration 0003). The SQL
// migration is authoritative; composite foreign keys reject cross-workspace links.
export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  createdBy: text('created_by').notNull().references(() => authUsers.id),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  // F-030 (#655, migration 0119): chosen at creation, immutable (trigger). The key tables are read by
  // repositories/workspace-encryption.ts with plain SQL.
  encrypted: boolean('encrypted').notNull().default(false),
  creationId: uuid('creation_id'),
  /** F-037 (#874, migration 0003): the one company workspace setup makes; at most one row has it. */
  company: boolean('company').notNull().default(false),
  /** F-037, F-030 (#874, migration 0018): the company an encrypted space hides behind; null for every other workspace. */
  companyWorkspaceId: uuid('company_workspace_id').references((): AnyPgColumn => workspaces.id, { onDelete: 'cascade' }),
});

/**
 * The AI switch of a space (F-037, #874; it replaces the F-029 workspace lock): one row per project, written by a trigger when
 * the space is made (migration 0007). `epoch` grows on every state change; AI work rows record the epoch they were admitted
 * under (`ai_epoch`, no default). An encrypted space is always blocked.
 */
export const projectAiPolicies = pgTable('project_ai_policies', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  state: text('state', { enum: ['allowed', 'blocked'] }).notNull(),
  epoch: bigint('epoch', { mode: 'number' }).notNull().default(1),
  changedBy: text('changed_by').references(() => authUsers.id, { onDelete: 'set null' }),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
});

export const workspaceMembers = pgTable('workspace_members', {
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  role: text('role', { enum: ['owner', 'admin', 'member', 'guest'] }).notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.workspaceId, table.userId] }),
  index('workspace_members_user_idx').on(table.userId),
]);

/** People who left the company or were removed: Settings › Company lists them with Restore. Joining again clears the row. */
export const workspaceRemovedPeople = pgTable('workspace_removed_people', {
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  removedBy: text('removed_by').notNull(),
  removedAt: timestamp('removed_at', { withTimezone: true }).notNull().defaultNow(),
  /** What Restore brings back (migration 0089, #1424 F): the role they had, and the spaces and direct messages they were in. */
  role: text('role', { enum: ['owner', 'admin', 'member', 'guest'] }).notNull(),
  kept: jsonb('kept').$type<RemovedPersonKept>().notNull(),
}, (table) => [primaryKey({ columns: [table.workspaceId, table.userId] })]);

/** `workspace_removed_people.kept`: ids, roles and times only. */
export interface RemovedPersonKept {
  /** `adminHeld`: a guest's space admin role held for when they are a member again (migration 0095), kept through removal and Restore. */
  spaces: { id: string; role: 'manager' | 'contributor'; adminHeld?: true }[];
  dms: { id: string; joinedAt: string }[];
}

/** F-035 (#763 PE-2): a one-time invite link to a workspace. Only the SHA-256 of the token is stored (migration 0137). */
export const workspaceInvites = pgTable('workspace_invites', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  role: text('role', { enum: ['admin', 'member', 'guest'] }).notNull(),
  email: text('email'),
  tokenHash: text('token_hash').notNull().unique(),
  createdBy: text('created_by').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: text('revoked_by').references(() => authUsers.id, { onDelete: 'set null' }),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  acceptedBy: text('accepted_by').references(() => authUsers.id, { onDelete: 'set null' }),
  /** A space the person is also added to on joining (migration 0078, #1438: a space's Add people invites by email); gone with the space. */
  spaceId: uuid('space_id').references((): AnyPgColumn => projects.id, { onDelete: 'set null' }),
}, (table) => [
  index('workspace_invites_pending_idx').on(table.workspaceId, table.createdAt.desc()).where(sql`revoked_at IS NULL AND accepted_at IS NULL`),
]);

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  visibility: text('visibility', { enum: ['workspace', 'restricted'] }).notNull().default('workspace'),
  createdBy: text('created_by').notNull(),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [unique().on(table.workspaceId, table.id)]);

/**
 * A space's icon (F-040, #1227, migration 0063): an emoji, or a picture whose `picture` is its version in the immutable URL and whose
 * renditions are file objects. No row keeps the letter. A deleted row queues its objects in `file_garbage` (trigger); an encrypted
 * workspace's space never has a row (`a_sealed_workspace_refused`).
 */
export const spaceIcons = pgTable('space_icons', {
  projectId: uuid('project_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  emoji: text('emoji'),
  picture: uuid('picture').unique(),
  object64: uuid('object_64'),
  object128: uuid('object_128'),
  object256: uuid('object_256'),
  changedBy: text('changed_by').notNull(),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
]);

export const agents = pgTable('agents', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  name: displayName('name').notNull(),
  /** Every agent belongs to one person and acts with exactly that person's rights (F-036, #855). */
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  createdBy: text('created_by').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [unique().on(table.workspaceId, table.id)]);

export const projectGrants = pgTable('project_grants', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  userId: text('user_id').notNull(),
  role: text('role', { enum: ['manager', 'contributor'] }).notNull(),
  /** Migration 0095: an admin grant its person lost by becoming a guest; it is theirs again when they stop being one. */
  adminHeld: boolean('admin_held').notNull().default(false),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.userId], foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId] }).onDelete('cascade'),
]);

// Web Push subscriptions per user and device, and the in-app inbox (migration 0005, issue #41).
export const pushSubscriptions = pgTable('push_subscriptions', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  // The session that subscribed; ending that session deletes the subscription (cascade).
  sessionId: text('session_id').notNull().references(() => authSessions.id, { onDelete: 'cascade' }),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  expirationTime: timestamp('expiration_time', { withTimezone: true }),
  deviceLabel: text('device_label'),
  userAgent: text('user_agent'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true }),
  lastFailureStatus: integer('last_failure_status'),
}, (table) => [
  index('push_subscriptions_user_id_idx').on(table.userId),
  index('push_subscriptions_session_id_idx').on(table.sessionId),
]);

export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  // The object the notification is about; its `<type>.read` decides who may see the row.
  sourceType: text('source_type').$type<'workspace' | 'project' | 'dm'>().notNull(),
  sourceId: uuid('source_id').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull().default(''),
  url: text('url'),
  readAt: timestamp('read_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // Migration 0015 (#116): why it exists, the event it came from, and whether the inbox lists it.
  // 0119 also allows 'security' (F-030): Inbox-only rows written by repositories/workspace-encryption.ts, never sent.
  reason: text('reason').$type<'mention' | 'question' | 'reply' | 'dm' | 'assigned' | 'review' | 'invitation' | 'approval' | 'call' | 'message' | 'reminder'>(),
  eventId: uuid('event_id'),
  inInbox: boolean('in_inbox').notNull().default(true),
  // Migration 0117 (F-029): came from AI work, set by whoever writes the row (no default: a writer that forgets it fails). While the workspace's AI is off it is hidden and never sent.
  aiOrigin: boolean('ai_origin').notNull(),
  // Migration 0084 (#1424 decision 1): the asker's notice of an answer to their question, set by the generator from the answer it found.
  answer: boolean('answer').notNull().default(false),
  // Migration 0087 (personas-28): who it comes from, the one its title names (`human:<id>`, `agent:<id>`), set by the generator.
  fromActor: text('from_actor'),
}, (table) => [
  check('notifications_answer_reason', sql`NOT ${table.answer} OR ${table.reason} IN ('mention', 'question')`),
  index('notifications_user_created_idx').on(table.userId, table.createdAt.desc()),
  index('notifications_source_idx').on(table.sourceType, table.sourceId),
  // Migration 0094 (sweep-34 C1): the rows that can be items of the Inbox's "Needs you" queue, read however many others are newer.
  index('notifications_needs_idx').on(table.userId, table.createdAt.desc(), table.id.desc())
    .where(sql`in_inbox AND reason IN ('mention', 'question', 'invitation', 'assigned', 'reminder')`),
  // Migration 0094: the unread rows, for the tab's "(N)" (#1243 `notifying`), counted however many read ones are newer.
  index('notifications_unread_idx').on(table.userId, table.createdAt.desc(), table.id.desc()).where(sql`in_inbox AND read_at IS NULL`),
]);
/**
 * A person's own reminder on a task (migration 0125, #1697, C-94): one for each person and task, visible to nobody else. The worker's tick takes a row
 * that is due, removes it and records the event that makes the Inbox item, in one transaction, so a reminder fires once. A deleted task takes its
 * reminders (the foreign key cascades); a task the person can no longer read fires nothing.
 */
export const taskReminders = pgTable('task_reminders', {
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  workId: uuid('work_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  remindAt: timestamp('remind_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.workId] }),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  index('task_reminders_due_idx').on(table.remindAt),
]);
// What a person did with an item of their Inbox "Needs you" queue (migration 0063, #342).
export const needsYouStates = pgTable('needs_you_states', {
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  itemKey: text('item_key').notNull(),
  state: text('state', { enum: ['done', 'declined', 'snoozed'] }).notNull(),
  until: timestamp('until', { withTimezone: true }),
  untilWorkId: uuid('until_work_id'),
  /** What a Done that changed a task puts back on Undo or Put back (migration 0092): ids and numbers only. */
  restore: jsonb('restore').$type<{ workId: string; version: number; to: 'open' | 'blocked'; waitingForUserId?: string; waitingOn?: { kind: 'decision' | 'task'; id: string }; wait?: true }>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.userId, table.itemKey] })]);
// Per-recipient stream index (migration 0004), written by recordEvent.
export const eventAudience = pgTable('event_audience', {
  recipient: text('recipient').notNull(),
  seq: bigint('seq', { mode: 'number' }).notNull(),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'cascade' }),
}, (table) => [primaryKey({ columns: [table.recipient, table.seq] }), index('event_audience_event_idx').on(table.eventId)]);

// Idempotency keys (migration 0004).
export const idempotencyKeys = pgTable('idempotency_keys', {
  id: uuid('id').primaryKey(),
  principal: text('principal').notNull(),
  workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
  operation: text('operation').notNull(),
  key: text('key').notNull(),
  requestHash: text('request_hash').notNull(),
  responseStatus: integer('response_status').notNull(),
  responseBody: jsonb('response_body'),
  responseEtag: text('response_etag'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (table) => [index('idempotency_keys_expiry_idx').on(table.expiresAt)]);

// Conversation and immutable material snapshots (migration 0006).
export const projectConversations = pgTable('project_conversations', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  createdBy: text('created_by'),
  createdByAgentId: uuid('created_by_agent_id'),
  nextSequence: integer('next_sequence').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.workspaceId, table.projectId, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.createdByAgentId], foreignColumns: [agents.workspaceId, agents.id] }),
  check('project_conversation_exact_actor', sql`num_nonnulls(${table.createdBy}, ${table.createdByAgentId}) = 1`),
]);

export const projectMaterials = pgTable('project_materials', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  /** Exactly one actor (migration 0043, #152): a person, or the agent that started a doc under a standing grant. */
  createdBy: text('created_by'),
  createdByAgentId: uuid('created_by_agent_id'),
  currentVersion: integer('current_version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * The page tree (C-83, #1649, migration 0118): the page this one is under (a page of the same space; null at the top level) and its place
   * among its siblings. Beside the page, never in its text: a move makes no version. Siblings read by place, then title, then id.
   */
  parentId: uuid('parent_id'),
  position: integer('position').notNull().default(0),
}, (table) => [
  unique().on(table.workspaceId, table.projectId, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.createdByAgentId], foreignColumns: [agents.workspaceId, agents.id] }),
  check('project_material_exact_actor', sql`num_nonnulls(${table.createdBy}, ${table.createdByAgentId}) = 1`),
]);

export const projectMaterialVersions = pgTable('project_material_versions', {
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  materialId: uuid('material_id').notNull(),
  version: integer('version').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  /** The link of a page that was a saved source (#1508, migration 0107); each later version keeps it. Nothing else writes one. */
  url: text('url'),
  /** Exactly one actor (migration 0043, #152): a person, or the agent that wrote a doc version under a standing grant. */
  authorId: text('author_id'),
  authorAgentId: uuid('author_agent_id'),
  /** Why this version was made (#112). */
  reason: text('reason').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.materialId, table.version] }),
  unique().on(table.workspaceId, table.projectId, table.materialId, table.version),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.materialId], foreignColumns: [projectMaterials.workspaceId, projectMaterials.projectId, projectMaterials.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.authorAgentId], foreignColumns: [agents.workspaceId, agents.id] }),
  check('project_material_version_exact_actor', sql`num_nonnulls(${table.authorId}, ${table.authorAgentId}) = 1`),
]);

/**
 * 0120 (C-85, #1648): a thread of comments on a passage of a Wiki page, stored apart from its Markdown. The passage is two Yjs relative
 * positions in a generation of the page's shared text, or two offsets into the first text of a generation a native write started (the
 * server carried it there), or nothing once it was not found (on removed text). `quote` is sealed in an encrypted space.
 */
export const docComments = pgTable('doc_comments', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  docId: uuid('doc_id').notNull(),
  authorId: text('author_id').references(() => authUsers.id, { onDelete: 'set null' }),
  quote: text('quote').notNull(),
  startedVersion: integer('started_version').notNull(),
  anchorGeneration: uuid('anchor_generation'),
  anchorStart: text('anchor_start'),
  anchorEnd: text('anchor_end'),
  anchorFrom: integer('anchor_from'),
  anchorTo: integer('anchor_to'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolvedBy: text('resolved_by').references(() => authUsers.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('doc_comments_identity').on(table.workspaceId, table.projectId, table.docId, table.id),
  foreignKey({ name: 'doc_comments_doc_fkey', columns: [table.workspaceId, table.projectId, table.docId], foreignColumns: [projectMaterials.workspaceId, projectMaterials.projectId, projectMaterials.id] }).onDelete('cascade'),
  index('doc_comments_doc_idx').on(table.docId, table.createdAt.desc()),
  index('doc_comments_author_idx').on(table.authorId),
  index('doc_comments_resolved_by_idx').on(table.resolvedBy),
  check('doc_comments_anchor', sql`(${table.anchorGeneration} IS NULL AND ${table.anchorStart} IS NULL AND ${table.anchorEnd} IS NULL AND ${table.anchorFrom} IS NULL AND ${table.anchorTo} IS NULL)
        OR (${table.anchorGeneration} IS NOT NULL AND ${table.anchorStart} IS NOT NULL AND ${table.anchorEnd} IS NOT NULL AND ${table.anchorFrom} IS NULL AND ${table.anchorTo} IS NULL)
        OR (${table.anchorGeneration} IS NOT NULL AND ${table.anchorStart} IS NULL AND ${table.anchorEnd} IS NULL AND ${table.anchorFrom} IS NOT NULL AND ${table.anchorTo} IS NOT NULL
            AND ${table.anchorFrom} >= 0 AND ${table.anchorTo} > ${table.anchorFrom})`),
  check('doc_comments_resolved', sql`${table.resolvedAt} IS NOT NULL OR ${table.resolvedBy} IS NULL`),
]);

/** 0120 (C-85): a message of a comment thread, by a person (`via` the local client that posted for them, LC-2); `body` sealed in an encrypted space. */
export const docCommentMessages = pgTable('doc_comment_messages', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  docId: uuid('doc_id').notNull(),
  commentId: uuid('comment_id').notNull(),
  authorId: text('author_id').references(() => authUsers.id, { onDelete: 'set null' }),
  via: text('via'),
  body: text('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: 'doc_comment_messages_comment_fkey', columns: [table.workspaceId, table.projectId, table.docId, table.commentId], foreignColumns: [docComments.workspaceId, docComments.projectId, docComments.docId, docComments.id] }).onDelete('cascade'),
  index('doc_comment_messages_comment_idx').on(table.commentId, table.createdAt, table.id),
  index('doc_comment_messages_author_idx').on(table.authorId),
]);

export const projectMessages = pgTable('project_messages', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  authorId: text('author_id'),
  authorAgentId: uuid('author_agent_id'),
  clientMessageId: uuid('client_message_id').notNull(),
  requestFingerprint: text('request_fingerprint').notNull(),
  sequence: integer('sequence').notNull(),
  body: text('body').notNull(),
  sourceMaterialId: uuid('source_material_id'),
  sourceMaterialVersion: integer('source_material_version'),
  /** The page this message cited was deleted (#941): the citation is cleared and the message says so. */
  sourceDeleted: boolean('source_deleted').notNull().default(false),
  /** Plain text unless an explicit native effect (#154, migration 0040) says otherwise. */
  contributionKind: text('contribution_kind', { enum: ['text', 'blocker', 'handoff', 'came_of_it'] }).notNull().default('text'),
  /** How many published files belong to this message (#154, migration 0045); text or at least one file. */
  attachmentCount: smallint('attachment_count').notNull().default(0),
  /** 0022 (#842): the agent whose answer its author posted with Show everyone ("Ada · via Assistant"). */
  via: text('via'),
  /** 0059 (#1232): that agent's colour, so every reader sees its Kreska ("Hubert's Assistant"); null for a local client's post. */
  viaColour: text('via_colour').$type<import('@flux/contracts').AgentColour>(),
  /** The assistant's Undo took this message back (migration 0129, #68): the text is the fixed marker and the row keeps its place. */
  removedAt: timestamp('removed_at', { withTimezone: true }),
  /** The author changed the words after sending them (migration 0029, #1006); the earlier words are not kept. */
  editedAt: timestamp('edited_at', { withTimezone: true }),
  /**
   * Flux wrote this line for an in-app agent: its run report, its question to another agent, the answer or a status line (migration
   * 0040, C-51). The five-in-a-row limit of a task's discussion neither counts nor refuses it; only an agent's line can be one.
   */
  byFlux: boolean('by_flux').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.conversationId, table.sequence),
  unique('project_messages_file_identity').on(table.workspaceId, table.projectId, table.id),
  unique('project_messages_root_identity').on(table.conversationId, table.id, table.sequence),
  unique().on(table.projectId, table.authorId, table.clientMessageId),
  unique().on(table.projectId, table.authorAgentId, table.clientMessageId),
  foreignKey({ columns: [table.workspaceId, table.authorAgentId], foreignColumns: [agents.workspaceId, agents.id] }),
  check('project_message_exact_actor', sql`num_nonnulls(${table.authorId}, ${table.authorAgentId}) = 1`),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.conversationId], foreignColumns: [projectConversations.workspaceId, projectConversations.projectId, projectConversations.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.sourceMaterialId, table.sourceMaterialVersion], foreignColumns: [projectMaterialVersions.workspaceId, projectMaterialVersions.projectId, projectMaterialVersions.materialId, projectMaterialVersions.version] }),
  check('project_message_source_deleted', sql`NOT ${table.sourceDeleted} OR (${table.sourceMaterialId} IS NULL AND ${table.sourceMaterialVersion} IS NULL)`),
  check('project_message_contribution_kind', sql`${table.contributionKind} IN ('text', 'blocker', 'handoff', 'came_of_it')`),
  check('project_message_attachment_count', sql`${table.attachmentCount} BETWEEN 0 AND 10`),
  check('project_message_body_or_attachments', sql`length(btrim(${table.body})) <= 100000 AND (length(btrim(${table.body})) >= 1 OR ${table.attachmentCount} > 0)`),
  check('project_message_by_flux_agent', sql`NOT ${table.byFlux} OR ${table.authorAgentId} IS NOT NULL`),
]);

/**
 * A stored file (#154, migration 0045): staged privately by its uploader, then published once as an
 * attachment of exactly one message. Its bytes are in the files volume under this server-selected id.
 */
export const fileGarbage = pgTable('file_garbage', {
  id: uuid('id').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const projectFiles = pgTable('project_files', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  /** Null for a direct message's file (migration 0076, #1438): exactly one of `projectId` and `dmId` is set. */
  projectId: uuid('project_id'),
  /** The conversation a direct message's file belongs to, and the message of it once sent; null for a space's. */
  dmId: uuid('dm_id'),
  dmMessageId: uuid('dm_message_id'),
  /** The agent whose private chat a chat's file belongs to (migration 0079, #1438), and the owner's request (a run) it was sent with; null elsewhere. */
  agentId: uuid('agent_id'),
  runId: uuid('run_id').references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  uploaderId: text('uploader_id').references(() => authUsers.id),
  uploaderAgentId: uuid('uploader_agent_id'),
  uploadId: uuid('upload_id').notNull(),
  replayOf: uuid('replay_of'),
  name: text('name').notNull(),
  state: text('state', { enum: ['receiving', 'ready'] }).notNull(),
  reservedBytes: integer('reserved_bytes').notNull(),
  size: integer('size'),
  sha256: text('sha256'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  readyAt: timestamp('ready_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  messageId: uuid('message_id'),
  position: smallint('position'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  /** #252: the map thought this file is the image of (no foreign key, like a placement); null unless published there. */
  thoughtId: uuid('thought_id'),
  /** F-030 (0119): the key version of the stored object; null for a plain workspace. */
  keyVersion: integer('key_version'),
  /** #469 (0122): what the bytes said at upload; null when the kind is not read or the bytes did not say. */
  pageCount: integer('page_count'),
  rowCount: integer('row_count'),
  durationMs: integer('duration_ms'),
  /** C-61 (0071): the container a video's bytes were recognised as; null for every other file and for any file of an encrypted space. */
  videoContainer: text('video_container', { enum: ['mp4', 'webm', 'mov'] }),
  /** C-61 (0071): the staged video this file is the poster of (no foreign key, like a thought's image: a poster never outlives its video's message). */
  posterOf: uuid('poster_of'),
  /**
   * C-96 (0127, #1761): a sent video of a plain place, from `preparing` to `ready` or `failed`; null for every other file. `videoCopy` is the object of its
   * converted copy (VP9 and Opus in WebM), with its size and SHA-256: what `GET /api/v1/files/:id/video` serves once it is there.
   */
  videoState: text('video_state', { enum: ['preparing', 'ready', 'failed'] }),
  videoCopy: uuid('video_copy'),
  videoCopySize: integer('video_copy_size'),
  videoCopySha256: text('video_copy_sha256'),
  /** C-96 (0128, #1761): the video's picture as a person sees it (a turned phone video upright), from the worker's probe; both or neither. */
  videoWidth: integer('video_width'),
  videoHeight: integer('video_height'),
  /** C-69 (0103): a PDF the worker read and found no text in (a scan or a picture); its pages' pictures are `file_page_pictures`. */
  noText: boolean('no_text').notNull().default(false),
  /**
   * C-85 (0117, #1711): the Wiki page of the file's space this picture or file belongs to; published the moment it is stored, never staged,
   * and gone with its page. Null for every other file.
   */
  docId: uuid('doc_id'),
}, (table) => [
  unique().on(table.messageId, table.position),
  uniqueIndex('project_files_thought_idx').on(table.thoughtId).where(sql`${table.thoughtId} IS NOT NULL`),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.messageId], foreignColumns: [projectMessages.workspaceId, projectMessages.projectId, projectMessages.id] }),
  uniqueIndex('project_files_human_upload_idx').on(table.projectId, table.uploaderId, table.uploadId).where(sql`${table.uploaderId} IS NOT NULL`),
  uniqueIndex('project_files_agent_upload_idx').on(table.projectId, table.uploaderAgentId, table.uploadId).where(sql`${table.uploaderAgentId} IS NOT NULL`),
  index('project_files_expiry_idx').on(table.expiresAt).where(sql`${table.publishedAt} IS NULL`),
  index('project_files_poster_idx').on(table.posterOf).where(sql`${table.posterOf} IS NOT NULL`),
  uniqueIndex('project_files_video_copy_idx').on(table.videoCopy).where(sql`${table.videoCopy} IS NOT NULL`),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.dmId], foreignColumns: [dms.workspaceId, dms.id] }).onDelete('cascade'),
  uniqueIndex('project_files_dm_upload_idx').on(table.dmId, table.uploaderId, table.uploadId).where(sql`${table.dmId} IS NOT NULL AND ${table.uploaderId} IS NOT NULL`),
  uniqueIndex('project_files_dm_message_position_idx').on(table.dmMessageId, table.position).where(sql`${table.dmMessageId} IS NOT NULL`),
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }).onDelete('cascade'),
  uniqueIndex('project_files_chat_upload_idx').on(table.agentId, table.uploaderId, table.uploadId).where(sql`${table.agentId} IS NOT NULL AND ${table.uploaderId} IS NOT NULL`),
  uniqueIndex('project_files_run_position_idx').on(table.runId, table.position).where(sql`${table.runId} IS NOT NULL`),
  foreignKey({ columns: [table.workspaceId, table.uploaderAgentId], foreignColumns: [agents.workspaceId, agents.id] }),
  check('project_file_exact_uploader', sql`num_nonnulls(${table.uploaderId}, ${table.uploaderAgentId}) = 1`),
]);

// One person's agent for a local MCP client (#52). It reaches what its owner reaches; Ask me first decides the rest (#859).
export const agentConnections = pgTable('agent_connections', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').notNull(),
  name: displayName('name').notNull().default('External connection'),
  clientDesignation: text('client_designation', { enum: ['claude_code', 'codex', 'other'] }).notNull().default('other'),
  computeSource: text('compute_source', { enum: ['user_operated_claude_code', 'user_operated_external_client', 'owner_assistant'] }).notNull().default('user_operated_external_client'),
  /** Ask me first (0003, F-036 AG-3, #855; 0073, #1419): `act` off (Do it and tell me), `ask` on. "Only read" went in 0073. */
  mayDo: text('may_do', { enum: AGENT_MAY_DO }).notNull().default('act'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.workspaceId, table.id),
  index('agent_connections_owner_idx').on(table.ownerUserId, table.createdAt, table.id),
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
]);

/**
 * The AI setup of one of a person's agents (F-036 AG-1, #857): its rights connection (which holds Ask me first, 0003/#855),
 * its saved instructions, its colour and the model it runs on. The first agent of a person answers `/ai`. An agent without a row
 * here is an identity only (a local client's, or one nobody gave a model).
 */
export const assistantSettings = pgTable('assistant_settings', {
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').notNull().primaryKey(), connectionId: uuid('connection_id').notNull().unique(),
  /** 0008 (#857): plain text, at most 4000 characters. */
  instructions: text('instructions').notNull().default(''),
  /** 0008: one of the agent colours (`AGENT_COLOURS`). */
  colour: text('colour').$type<import('@flux/contracts').AgentColour>().notNull().default('ink'),
  /** 0008: `runtime`, the owner's own Claude Code or Codex (a plan); `server`, their API key `apiKeyId`. */
  engine: text('engine', { enum: ['server', 'runtime'] }).notNull(),
  apiKeyId: uuid('api_key_id'),
  /** The provider of the model's connection; on a plan it names the CLI (`openai`: Codex, else Claude Code). */
  provider: text('provider').$type<AiProviderKind>().notNull(),
  /** The agent's one model, from its connection's list (F-027 AST-11); null reads as that connection's default. */
  model: text('model'),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
  foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [agentConnections.workspaceId, agentConnections.id] }).onDelete('cascade'),
  index('assistant_settings_owner_idx').on(table.ownerUserId, table.createdAt, table.agentId),
]);

/** What an agent was told to remember (0008, F-036 AG-1). Only its owner reads or changes the list. */
export const agentMemoryItems = pgTable('agent_memory_items', {
  id: uuid('id').primaryKey(),
  agentId: uuid('agent_id').notNull().references(() => assistantSettings.agentId, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull(),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  body: text('body').notNull(),
  source: text('source').notNull().default('Added by you'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index('agent_memory_items_agent_idx').on(table.agentId, table.createdAt, table.id)]);

/** One durable binding of an OAuth client to the person's connection for it; the token's grant reference points here. */
export const agentOauthBindings = pgTable('agent_oauth_bindings', {
  id: uuid('id').primaryKey(),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id),
  connectionId: uuid('connection_id').notNull().references(() => agentConnections.id),
  clientId: text('client_id').notNull(),
  generation: integer('generation').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // How the sign-in that last consented to this grant happened (migration 0083, #310 AC-3). Kept after the browser session ends.
  authMethod: text('auth_method'),
  authIdpSid: text('auth_idp_sid'),
  authConfirmedAt: timestamp('auth_confirmed_at', { withTimezone: true }),
}, (table) => [unique().on(table.ownerUserId, table.connectionId, table.clientId)]);

/** Immutable authentication provenance for one minted OAuth authorization-code family (#310, 0086). */
export const oauthGrantAuthentication = pgTable('oauth_grant_authentication', {
  authorizationCodeId: text('authorization_code_id').primaryKey(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  referenceId: text('reference_id').notNull(),
  authMethod: text('auth_method').notNull(),
  authIdpSid: text('auth_idp_sid'),
  authConfirmedAt: timestamp('auth_confirmed_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Server-issued runtime identity, bound to one actual OAuth binding/generation. */
export const agentRuntimeSessions = pgTable('agent_runtime_sessions', {
  id: uuid('id').primaryKey(),
  bindingId: uuid('binding_id').notNull().references(() => agentOauthBindings.id),
  bindingGeneration: integer('binding_generation').notNull(),
  clientSessionId: uuid('client_session_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id),
  agentId: uuid('agent_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  unique().on(table.bindingId, table.clientSessionId),
  unique().on(table.connectionId, table.id),
  foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [agentConnections.workspaceId, agentConnections.id] }),
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
]);

/** The durable command ledger of coordination (claims, units, requests) and the task-thread posts. No TTL replay cache. */
export const agentCommandReceipts = pgTable('agent_command_receipts', {
  connectionId: uuid('connection_id').notNull(),
  clientCommandId: uuid('client_command_id').notNull(),
  runtimeSessionId: uuid('runtime_session_id').notNull(),
  bindingId: uuid('binding_id').notNull().references(() => agentOauthBindings.id),
  bindingGeneration: integer('binding_generation').notNull(),
  fingerprint: text('fingerprint').notNull(),
  operation: text('operation', { enum: AGENT_OPERATIONS }).notNull(),
  projectId: uuid('project_id').notNull(),
  value: jsonb('value').$type<AgentJsonValue>().notNull(),
  postconditions: jsonb('postconditions').$type<AgentPostcondition[]>().notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.connectionId, table.clientCommandId] }),
  foreignKey({ columns: [table.connectionId, table.runtimeSessionId], foreignColumns: [agentRuntimeSessions.connectionId, agentRuntimeSessions.id] }),
  // The Agents view's latest-activity read per connection and project (migration 0062, #347).
  index('agent_command_receipts_activity_idx').on(table.connectionId, table.projectId, table.completedAt.desc()),
]);

// The co-work playbook a client reports having loaded for one runtime session (migration 0041, #160).
// Compatibility evidence only; it authorizes nothing.
export const agentPlaybookAcknowledgments = pgTable('agent_playbook_acknowledgments', {
  runtimeSessionId: uuid('runtime_session_id').primaryKey().references(() => agentRuntimeSessions.id, { onDelete: 'cascade' }),
  bundleId: text('bundle_id').notNull(),
  version: text('version').notNull(),
  digest: text('digest').notNull(),
  acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }).notNull().defaultNow(),
});

// A person ended an external agent's work on a task (migration 0065, #347 S13). The task, its owner and its co-work
// units change through their own commands in the same transaction; this is the record of who did it and when.
export const agentStops = pgTable('agent_stops', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  taskId: uuid('task_id').notNull(),
  agentId: uuid('agent_id').notNull(),
  stoppedBy: text('stopped_by').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  unitsStopped: integer('units_stopped').notNull(),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('agent_stops_project_idx').on(table.projectId, table.stoppedAt.desc()),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.taskId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }).onDelete('cascade'),
]);

// An agent's question to a person with ready-made answers (migration 0065, #347 S14). The question is the agent's
// ordinary message; this adds the options and, once given, the single answer (a chosen option or free text).
export const agentQuestions = pgTable('agent_questions', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  conversationId: uuid('conversation_id').notNull(),
  messageId: uuid('message_id').notNull().unique(),
  taskId: uuid('task_id'),
  agentId: uuid('agent_id').notNull(),
  askedUserId: text('asked_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  question: text('question').notNull(),
  options: jsonb('options').$type<string[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  answeredOption: integer('answered_option'),
  answerText: text('answer_text'),
  answeredBy: text('answered_by').references(() => authUsers.id, { onDelete: 'set null' }),
  answerMessageId: uuid('answer_message_id'),
  answeredAt: timestamp('answered_at', { withTimezone: true }),
}, (table) => [
  index('agent_questions_project_idx').on(table.projectId, table.createdAt.desc()),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.conversationId], foreignColumns: [projectConversations.workspaceId, projectConversations.projectId, projectConversations.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.messageId], foreignColumns: [projectMessages.workspaceId, projectMessages.projectId, projectMessages.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }).onDelete('cascade'),
]);

// Sketches: thoughts on a map and the links between them (migration 0007, issue #69).
export const sketches = pgTable('sketches', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  scope: text('scope', { enum: ['project', 'private'] }).notNull(),
  projectId: uuid('project_id'),
  title: text('title').notNull(),
  createdByUserId: text('created_by_user_id').references(() => authUsers.id),
  createdByAgentId: uuid('created_by_agent_id'),
  // Everyone who changed it after it was made, as `human:<id>` or `agent:<id>` (F-036 Terms "Yours").
  editedBy: text('edited_by').array().notNull().default(sql`'{}'::text[]`),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.workspaceId, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.createdByAgentId], foreignColumns: [agents.workspaceId, agents.id] }),
  index('sketches_workspace_idx').on(table.workspaceId, table.updatedAt.desc(), table.id),
  // One private map for each person in a company (migration 0020).
  uniqueIndex('sketches_one_private_map_idx').on(table.workspaceId, table.createdByUserId).where(sql`${table.scope} = 'private'`),
]);

export const sketchThoughts = pgTable('sketch_thoughts', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  sketchId: uuid('sketch_id').notNull(),
  text: text('text').notNull(),
  x: integer('x').notNull(),
  y: integer('y').notNull(),
  width: integer('width').notNull().default(184),
  height: integer('height').notNull().default(72),
  shape: text('shape', { enum: ['card', 'pill', 'circle'] }).notNull().default('card'),
  // The message a thought was started from (migration 0025, #96).
  sourceAuthorId: text('source_author_id').references(() => authUsers.id),
  sourceAuthorAgentId: uuid('source_author_agent_id').references(() => agents.id),
  /** A snapshot of the message author's name: cleaned when read, as every name is (#1347). */
  sourceAuthorName: displayName('source_author_name'),
  sourceSentAt: timestamp('source_sent_at', { withTimezone: true }),
  sourceProjectMessageId: uuid('source_project_message_id'),
  createdByUserId: text('created_by_user_id').references(() => authUsers.id),
  createdByAgentId: uuid('created_by_agent_id'),
  // Everyone who changed it after it was made, as `human:<id>` or `agent:<id>` (F-036 Terms "Yours").
  editedBy: text('edited_by').array().notNull().default(sql`'{}'::text[]`),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.sketchId, table.id),
  foreignKey({ columns: [table.workspaceId, table.sketchId], foreignColumns: [sketches.workspaceId, sketches.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.sourceProjectMessageId], foreignColumns: [projectMessages.id] }),
  index('sketch_thoughts_sketch_idx').on(table.sketchId, table.createdAt, table.id),
]);

export const sketchLinks = pgTable('sketch_links', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  sketchId: uuid('sketch_id').notNull(),
  fromId: uuid('from_id').notNull(),
  toId: uuid('to_id').notNull(),
  label: text('label'),
  createdByUserId: text('created_by_user_id').references(() => authUsers.id),
  createdByAgentId: uuid('created_by_agent_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ columns: [table.workspaceId, table.sketchId], foreignColumns: [sketches.workspaceId, sketches.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.sketchId, table.fromId], foreignColumns: [sketchThoughts.sketchId, sketchThoughts.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.sketchId, table.toId], foreignColumns: [sketchThoughts.sketchId, sketchThoughts.id] }).onDelete('cascade'),
]);

// Work items, decisions and their links (migration 0008, #101).
export const projectDecisions = pgTable('project_decisions', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  title: text('title').notNull(),
  rationale: text('rationale').notNull().default(''),
  status: text('status', { enum: ['proposed', 'accepted', 'superseded'] }).notNull().default('proposed'),
  proposedByKind: text('proposed_by_kind', { enum: ['human', 'agent'] }).notNull(),
  proposedById: text('proposed_by_id').notNull(),
  decidedBy: text('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  supersedesId: uuid('supersedes_id'),
  supersededById: uuid('superseded_by_id'),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.workspaceId, table.projectId, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
]);

export const projectWorkItems = pgTable('project_work_items', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  /**
   * The task's number in its project, shown as "#12" (#276, migration 0055). A trigger takes it from the
   * project's own sequence on every insert and refuses changes; the default only lets inserts leave it out.
   */
  number: integer('number').notNull().default(0),
  title: text('title').notNull(),
  outcome: text('outcome').notNull().default(''),
  status: text('status', { enum: ['open', 'in_progress', 'blocked', 'done'] }).notNull().default('open'),
  blocker: text('blocker'),
  /** Who a blocked task waits for (#550, migration 0102); null unless blocked. At most one of the three "waiting for" columns is set (#868, migration 0035). */
  waitingForUserId: text('waiting_for_user_id').references(() => authUsers.id, { onDelete: 'set null' }),
  /** A decision a blocked task waits for (#868): it goes back to Doing when the decision is accepted. */
  waitingForDecisionId: uuid('waiting_for_decision_id').references((): AnyPgColumn => projectDecisions.id, { onDelete: 'set null' }),
  /** Another task a blocked task waits for (#868): it goes back to Doing when that task is done. */
  waitingForWorkId: uuid('waiting_for_work_id').references((): AnyPgColumn => projectWorkItems.id, { onDelete: 'set null' }),
  /** Done · dropped (#868): the task was dropped, not finished. Only while done. */
  dropped: boolean('dropped').notNull().default(false),
  /** The one optional line at Done, "what came of it" (#868). Sealed in an encrypted space. Only while done. */
  cameOfIt: text('came_of_it'),
  /** The calendar day it is due (#488, migration 0108): `YYYY-MM-DD`, no time zone, no time; null for none. */
  dueOn: date('due_on', { mode: 'string' }),
  /** How the task repeats (migration 0125, #1698, C-94): `{unit, every, weekdays | monthDay}`; null for a task that does not. Only with a due day. */
  repeat: jsonb('repeat').$type<TaskRepeat>(),
  /** The task whose Done made this one the next of a repeating task (migration 0125); at most one task per task, so a double Done makes one. */
  repeatsFrom: uuid('repeats_from').references((): AnyPgColumn => projectWorkItems.id, { onDelete: 'set null' }),
  createdByKind: text('created_by_kind', { enum: ['human', 'agent'] }).notNull(),
  createdById: text('created_by_id').notNull(),
  clientCommandId: uuid('client_command_id'),
  requestFingerprint: text('request_fingerprint'),
  creationOrigin: text('creation_origin', { enum: ['native_agent', 'ai_proposal', 'human'] }),
  creationBaselineVersion: integer('creation_baseline_version'),
  creationBaseline: jsonb('creation_baseline'),
  firstPersistedUseAt: timestamp('first_persisted_use_at', { withTimezone: true }),
  creationRevertedAt: timestamp('creation_reverted_at', { withTimezone: true }),
  creationRevertedByKind: text('creation_reverted_by_kind', { enum: ['human', 'agent'] }),
  creationRevertedById: text('creation_reverted_by_id'),
  creationReversionNoticeId: uuid('creation_reversion_notice_id'),
  /**
   * The task's checklist (C-89, migration 0122; before it "Done when": a list of statements, #152). The column keeps its old name because a
   * sealed value is bound to it. Items are `{id, text, done, doneBy, doneAt}`; a sealed value from before 0122, which a migration cannot open, is
   * still a list of statements: read it with `readChecklist` (checklist.ts), never directly.
   */
  criteria: jsonb('criteria').$type<(import('./checklist.js').StoredChecklistItem | string)[]>().notNull().default(sql`'[]'::jsonb`),
  /** Urgent, High, Normal or Low (#1693, migration 0122). */
  priority: text('priority', { enum: ['urgent', 'high', 'normal', 'low'] }).notNull().default('normal'),
  /**
   * The task's place in the column of its status, shared by everyone in the space (C-93, migration 0126): a key of letters and digits, ascending is top
   * to bottom. A trigger gives a new task, and a task whose status changes, the top of its column; the column's order is (order_key, id).
   */
  orderKey: text('order_key').notNull().default(''),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.workspaceId, table.projectId, table.id),
  uniqueIndex('project_work_creation_command_idx').on(table.projectId, table.createdByKind, table.createdById, table.clientCommandId),
  uniqueIndex('project_work_repeats_from_idx').on(table.repeatsFrom).where(sql`repeats_from IS NOT NULL`),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
]);

/**
 * A task's owners (#1669, C-76, migration 0121): everyone who is to do it, each a person or an agent of the space, at most once, in the
 * order they were added (`position`, gaps left by a removal stay). The rows go with their task.
 */
export const projectWorkOwners = pgTable('project_work_owners', {
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  workId: uuid('work_id').notNull(),
  position: integer('position').notNull(),
  userId: text('user_id').references(() => authUsers.id),
  agentId: uuid('agent_id').references((): AnyPgColumn => agents.id),
}, (table) => [
  primaryKey({ columns: [table.workId, table.position] }),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  check('project_work_owners_one', sql`num_nonnulls(${table.userId}, ${table.agentId}) = 1`),
  check('project_work_owners_position_check', sql`${table.position} >= 0`),
  uniqueIndex('project_work_owners_user_idx').on(table.workId, table.userId).where(sql`${table.userId} IS NOT NULL`),
  uniqueIndex('project_work_owners_agent_idx').on(table.workId, table.agentId).where(sql`${table.agentId} IS NOT NULL`),
  index('project_work_owners_person_idx').on(table.workspaceId, table.userId).where(sql`${table.userId} IS NOT NULL`),
  index('project_work_owners_held_idx').on(table.agentId).where(sql`${table.agentId} IS NOT NULL`),
]);

/**
 * A space's labels (#1694, C-89, migration 0122): a name of 1 to 40 characters, unique in the space whatever its case, and one of seven colours.
 * The name is content: sealed in an encrypted space, where the application checks its uniqueness (ciphertext cannot be compared).
 */
export const projectLabels = pgTable('project_labels', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  name: text('name').notNull(),
  colour: text('colour', { enum: ['teal', 'indigo', 'ochre', 'clay', 'sage', 'plum', 'grey'] }).notNull(),
  createdByKind: text('created_by_kind', { enum: ['human', 'agent'] }).notNull(),
  createdById: text('created_by_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('project_labels_identity').on(table.workspaceId, table.projectId, table.id),
  uniqueIndex('project_labels_name_idx').on(table.projectId, sql`lower(${table.name})`),
  index('project_labels_project_idx').on(table.projectId, table.createdAt, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  check('project_labels_name_check', sql`flux_is_sealed(${table.name}) OR char_length(${table.name}) BETWEEN 1 AND 40`),
]);

/** The labels of a task (#1694, migration 0122), in the order they were added; at most 10 (a trigger). The rows go with the task and with the label. */
export const projectWorkLabels = pgTable('project_work_labels', {
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  workId: uuid('work_id').notNull(),
  labelId: uuid('label_id').notNull(),
  position: integer('position').notNull(),
}, (table) => [
  primaryKey({ columns: [table.workId, table.labelId] }),
  index('project_work_labels_label_idx').on(table.labelId, table.workId),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.labelId], foreignColumns: [projectLabels.workspaceId, projectLabels.projectId, projectLabels.id] }).onDelete('cascade'),
  check('project_work_labels_position_check', sql`${table.position} >= 0`),
]);

/** Direct same-project prerequisites of a task (#152, migration 0039); the task may start once all are done. */
export const projectTaskDependencies = pgTable('project_task_dependencies', {
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  taskId: uuid('task_id').notNull(),
  prerequisiteId: uuid('prerequisite_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.taskId, table.prerequisiteId] }),
  check('project_task_dependency_not_self', sql`${table.taskId} <> ${table.prerequisiteId}`),
  index('project_task_dependencies_task_idx').on(table.taskId, table.prerequisiteId),
  index('project_task_dependencies_prerequisite_idx').on(table.prerequisiteId, table.taskId),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.taskId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.prerequisiteId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
]);

/**
 * Immutable native plan correlation (#152, migration 0039): one exact plan revision and key produced one task,
 * with the normalized creation fingerprint and the task's original version. Not an agent receipt or grant.
 */
export const projectTaskPlanIntents = pgTable('project_task_plan_intents', {
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  materialId: uuid('material_id').notNull(),
  materialVersion: integer('material_version').notNull(),
  intentKey: text('intent_key').notNull(),
  taskId: uuid('task_id').notNull().unique(),
  creationFingerprint: text('creation_fingerprint').notNull(),
  taskVersion: integer('task_version').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.materialId, table.materialVersion, table.intentKey] }),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.materialId, table.materialVersion], foreignColumns: [projectMaterialVersions.workspaceId, projectMaterialVersions.projectId, projectMaterialVersions.materialId, projectMaterialVersions.version] }),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.taskId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }),
]);

// Durable compact creation notices, never synthetic conversation roots (#154, migration 0033).
export const projectTaskNotices = pgTable('project_task_notices', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  workId: uuid('work_id').notNull(),
  kind: text('kind', { enum: ['task.created', 'task.creation_reverted'] }).notNull(),
  createdByKind: text('created_by_kind', { enum: ['human', 'agent'] }).notNull(),
  createdById: text('created_by_id').notNull(),
  sources: jsonb('sources').$type<import('@flux/contracts').ObjectRef[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (table) => [
  unique().on(table.workId, table.kind),
  unique('task_notice_scope_identity').on(table.workspaceId, table.projectId, table.workId, table.id),
  index('project_task_notices_project_idx').on(table.projectId, table.createdAt, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
]);

/** One short conversation line each time a task becomes blocked or unblocked (#550, migration 0102). */
export const projectTaskUpdates = pgTable('project_task_updates', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  workId: uuid('work_id').notNull(),
  kind: text('kind', { enum: ['task.blocked', 'task.unblocked', 'task.resumed'] }).notNull(),
  createdByKind: text('created_by_kind', { enum: ['human', 'agent'] }).notNull(),
  createdById: text('created_by_id').notNull(),
  waitingForUserId: text('waiting_for_user_id').references(() => authUsers.id, { onDelete: 'set null' }),
  reason: text('reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('project_task_updates_project_idx').on(table.projectId, table.createdAt.desc(), table.id.desc()),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
]);

/** One row per changed status, owner, due date, title or description of a task, with who made it (#488, migration 0108; the description: C-81, migration 0113). */
export const projectTaskActivity = pgTable('project_task_activity', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  workId: uuid('work_id').notNull(),
  kind: text('kind', { enum: ['status', 'owner', 'due', 'title', 'description', 'priority', 'repeat', 'labels', 'checklist', 'parent', 'subtask'] }).notNull(),
  actorKind: text('actor_kind', { enum: ['human', 'agent'] }).notNull(),
  actorId: text('actor_id').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('project_task_activity_work_idx').on(table.workId, table.createdAt.desc(), table.id.desc()),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
]);

/** Exact immutable reversion command receipts, separate from the native update receipts. */
export const taskCreationUndoReceipts = pgTable('task_creation_undo_receipts', {
  workspaceId: uuid('workspace_id').notNull(), projectId: uuid('project_id').notNull(),
  actorKind: text('actor_kind', { enum: ['human', 'agent'] }).notNull(), actorId: text('actor_id').notNull(),
  clientCommandId: uuid('client_command_id').notNull(), requestFingerprint: text('request_fingerprint').notNull(),
  workId: uuid('work_id').notNull(), noticeId: uuid('notice_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.actorKind, table.actorId, table.clientCommandId] }),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId, table.noticeId], foreignColumns: [projectTaskNotices.workspaceId, projectTaskNotices.projectId, projectTaskNotices.workId, projectTaskNotices.id] }),
]);

/** A task never manufactures a conversation. Its first genuine message binds the root. */
export const projectTaskDiscussions = pgTable('project_task_discussions', {
  workId: uuid('work_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  conversationId: uuid('conversation_id').notNull().unique(),
  rootMessageId: uuid('root_message_id').notNull().unique(),
  rootSequence: integer('root_sequence').notNull().default(1),
}, (table) => [
  check('project_task_discussion_root_sequence', sql`${table.rootSequence} = 1`),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.conversationId], foreignColumns: [projectConversations.workspaceId, projectConversations.projectId, projectConversations.id] }),
  foreignKey({ columns: [table.conversationId, table.rootMessageId, table.rootSequence], foreignColumns: [projectMessages.conversationId, projectMessages.id, projectMessages.sequence] }),
]);

/**
 * A decision's one discussion (#1424, migration 0090): as a task's, its first message creates one conversation of the space and binds it
 * here, to its sequence-1 root; later messages are replies in it. The card in the stream and the decision's panel show the same thread.
 */
export const projectDecisionDiscussions = pgTable('project_decision_discussions', {
  decisionId: uuid('decision_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  conversationId: uuid('conversation_id').notNull().unique(),
  rootMessageId: uuid('root_message_id').notNull().unique(),
  rootSequence: integer('root_sequence').notNull().default(1),
}, (table) => [
  check('project_decision_discussions_root_sequence_check', sql`${table.rootSequence} = 1`),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.decisionId], foreignColumns: [projectDecisions.workspaceId, projectDecisions.projectId, projectDecisions.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.conversationId], foreignColumns: [projectConversations.workspaceId, projectConversations.projectId, projectConversations.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.conversationId, table.rootMessageId, table.rootSequence], foreignColumns: [projectMessages.conversationId, projectMessages.id, projectMessages.sequence] }).onDelete('cascade'),
]);

/**
 * The tasks an acceptance resumed (#1424 round 8, migration 0091), with each one's version right after: the acceptance's Undo puts exactly
 * those back to Blocked, and only while none of them changed since.
 */
export const projectDecisionResumptions = pgTable('project_decision_resumptions', {
  decisionId: uuid('decision_id').notNull(),
  workId: uuid('work_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  version: integer('version').notNull(),
  // The reason the task waited with (sealed in an encrypted space), put back by the Undo.
  blocker: text('blocker'),
}, (table) => [
  primaryKey({ columns: [table.decisionId, table.workId] }),
  index('project_decision_resumptions_work_idx').on(table.workId),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.decisionId], foreignColumns: [projectDecisions.workspaceId, projectDecisions.projectId, projectDecisions.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
]);

/**
 * One receipt per real actor, project, operation and client command UUID (#154, migration 0040). It keeps the
 * produced object, the produced task version and the contribution messages for an exact replay; it is not the
 * #152 connection-command ledger and never debits a grant.
 */
export const nativeCommandReceipts = pgTable('native_command_receipts', {
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  actorKind: text('actor_kind', { enum: ['human', 'agent'] }).notNull(),
  actorId: text('actor_id').notNull(),
  operation: text('operation', { enum: ['work.update'] }).notNull(),
  clientCommandId: uuid('client_command_id').notNull(),
  requestFingerprint: text('request_fingerprint').notNull(),
  workId: uuid('work_id').notNull(),
  workVersion: integer('work_version').notNull(),
  messageIds: uuid('message_ids').array().notNull().default(sql`'{}'`),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.projectId, table.actorKind, table.actorId, table.operation, table.clientCommandId] }),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
]);

export const projectObjectLinks = pgTable('project_object_links', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  role: text('role', { enum: ['source', 'affects', 'related', 'mentions', 'part_of'] }).notNull(),
  fromType: text('from_type', { enum: ['work', 'decision', 'doc'] }).notNull(),
  fromId: uuid('from_id').notNull(),
  toType: text('to_type', { enum: ['message', 'thought', 'material', 'work', 'decision', 'doc', 'sketch'] }).notNull(),
  toId: uuid('to_id').notNull(),
  toVersion: integer('to_version'),
  createdByKind: text('created_by_kind', { enum: ['human', 'agent'] }).notNull(),
  createdById: text('created_by_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('project_object_links_to_idx').on(table.toId),
  index('project_object_links_from_idx').on(table.fromId),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
]);
// A project-visible agent suggestion citing one immutable, current source revision (#52).
// Its separate identity prevents a tool call from publishing a material as accepted truth.
export const agentProposals = pgTable('agent_proposals', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  agentId: uuid('agent_id').notNull(),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id),
  computeSource: text('compute_source', { enum: ['user_operated_claude_code', 'user_operated_external_client', 'owner_assistant'] }).notNull(),
  sourceMaterialId: uuid('source_material_id').notNull(),
  sourceMaterialVersion: integer('source_material_version').notNull(),
  clientCommandId: uuid('client_command_id').notNull(),
  requestFingerprint: text('request_fingerprint').notNull(),
  fact: text('fact').notNull(),
  interpretation: text('interpretation').notNull(),
  suggestedAction: text('suggested_action').notNull(),
  status: text('status', { enum: ['proposed', 'dismissed'] }).notNull().default('proposed'),
  dismissedBy: text('dismissed_by').references(() => authUsers.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.agentId, table.projectId, table.clientCommandId),
  index('agent_proposals_project_idx').on(table.projectId, table.createdAt, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.sourceMaterialId, table.sourceMaterialVersion], foreignColumns: [projectMaterialVersions.workspaceId, projectMaterialVersions.projectId, projectMaterialVersions.materialId, projectMaterialVersions.version] }),
]);

/** One model of a key's stored list (#1218). */
export interface StoredListedModel { id: string; name: string | null; family: string; createdAt: string | null }

export const backgroundComputeConnections = pgTable('background_compute_connections', {
  id: uuid('id').primaryKey(),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  // F-020 (#179, migration 0042): any supported provider and a bounded model id.
  provider: text('provider', { enum: AI_PROVIDER_KINDS }).notNull(),
  model: text('model').notNull(),
  /** `openai_compatible` only. */
  baseUrl: text('base_url'),
  /** The owner's label, e.g. "Work OpenRouter" (PROV-1: an owner may keep several connections). */
  name: text('name').notNull(),
  /** Micro-dollars per 1M tokens; all null when no price is known. */
  inputPriceMicrosPerMTok: integer('input_price_micros_per_mtok'),
  outputPriceMicrosPerMTok: integer('output_price_micros_per_mtok'),
  /** 'list': Flux's price list (#1465); 'owner': the owner's. A list price is replaced by the list's current one when read. */
  priceSource: text('price_source', { enum: ['list', 'owner'] }),
  priceCheckedOn: date('price_checked_on', { mode: 'string' }),
  encryptedKey: text('encrypted_key'),
  keyLastFour: text('key_last_four').notNull(),
  keyFingerprint: text('key_fingerprint').notNull(),
  /** The key's one daily budget (0003, #854): the only limit on what runs on it. */
  dailyBudgetCents: integer('daily_budget_cents').notNull(),
  /** The IANA time zone whose midnight starts the key's day. */
  timeZone: text('time_zone').notNull().default('UTC'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  /** The last list of models the provider gave for this key (0054, #1218); null before the first. */
  listedModels: jsonb('listed_models').$type<StoredListedModel[]>(),
  modelsListedAt: timestamp('models_listed_at', { withTimezone: true }),
  /** The last attempt to list, whatever its outcome: a key is listed again when this is over 6 hours old. */
  modelsCheckedAt: timestamp('models_checked_at', { withTimezone: true }),
  modelsListStatus: text('models_list_status', { enum: ['listed', 'key_refused', 'unavailable', 'refused'] }),
  /** Prices the owner entered for this key's models that Flux's price list does not price, by model id. */
  modelPrices: jsonb('model_prices').$type<Record<string, { inputMicrosPerMTok: number; outputMicrosPerMTok: number }>>().notNull().default({}),
  /** Models in an earlier list that a later one no longer had: "no longer offered" (their agents pause). */
  retiredModels: text('retired_models').array().notNull().default([]),
}, (table) => [
  index('background_compute_connections_owner_idx').on(table.ownerUserId, table.createdAt, table.id),
]);

/**
 * 0083 (#1441, RT-1 rule 2): one check that a model of an API key calls tools. The server sent the provider one small request with one
 * tool, `ping`, and asked the model to call it; `callsTools` says whether it did. `chargedMicros` is what the request cost, charged to
 * the key's day like any request (CA-3). A key + model with a row that `callsTools` is not checked again.
 */
export const apiKeyChecks = pgTable('api_key_checks', {
  id: uuid('id').primaryKey(),
  connectionId: uuid('connection_id').notNull().references(() => backgroundComputeConnections.id, { onDelete: 'cascade' }),
  model: text('model').notNull(),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
  chargedMicros: bigint('charged_micros', { mode: 'number' }).notNull(),
  callsTools: boolean('calls_tools').notNull(),
}, (table) => [
  index('api_key_checks_connection_idx').on(table.connectionId, table.checkedAt),
]);

/** The model price lists (0081, #1465): one row per list, the last one fetched that passed every check. */
export const aiPriceLists = pgTable('ai_price_lists', {
  list: text('list', { enum: ['litellm', 'openrouter'] }).primaryKey(),
  fetchedOn: date('fetched_on', { mode: 'string' }).notNull(),
  source: text('source').notNull(),
  prices: jsonb('prices').$type<Partial<Record<AiProviderKind, Record<string, AiRate>>>>().notNull(),
  storedAt: timestamp('stored_at', { withTimezone: true }).notNull().defaultNow(),
});

// Durable project-bound live sessions and identifier-only presentation trace (#61).
// Access belongs to the existing project policy; media room IDs do not encode titles or users.
export const liveSessions = pgTable('live_sessions', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  conversationId: uuid('conversation_id'),
  workId: uuid('work_id'),
  sketchId: uuid('sketch_id'),
  docId: uuid('doc_id'),
  createdBy: text('created_by').notNull().references(() => authUsers.id),
  clientSessionId: uuid('client_session_id').notNull(),
  state: text('state', { enum: ['available', 'rotating', 'ending', 'ended'] }).notNull().default('available'),
  generation: integer('generation').notNull().default(1),
  roomId: text('room_id').notNull().unique(),
  emptySince: timestamp('empty_since', { withTimezone: true }),
  lastGrantAt: timestamp('last_grant_at', { withTimezone: true }),
  connectedOnce: boolean('connected_once').notNull().default(false),
  /** Migration 0056 (F-041): who has been in the call, first join first, as the media server reported them. */
  joinedBy: text('joined_by').array().notNull().default([]),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.createdBy, table.clientSessionId),
  unique().on(table.workspaceId, table.projectId, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.conversationId], foreignColumns: [projectConversations.workspaceId, projectConversations.projectId, projectConversations.id] }),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.workId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.sketchId], foreignColumns: [sketches.workspaceId, sketches.projectId, sketches.id] }),
  // No foreign key on the page (#941): a deleted page ends its room, and the ended session keeps the id as history. The trigger
  // live_sessions_doc_in_space (migration 0030) keeps what the key held: a session's page is a page of its own space.
  index('live_sessions_project_idx').on(table.projectId, table.createdAt.desc(), table.id.desc()),
  index('live_sessions_lifecycle_idx').on(table.state, table.updatedAt, table.id),
]);

/** Durable admission fence for access changes that also retire LiveKit rooms. */
export const liveAccessFences = pgTable('live_access_fences', {
  scopeKey: text('scope_key').primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const livePresentations = pgTable('live_presentations', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  sessionId: uuid('session_id').notNull(),
  generation: integer('generation').notNull(),
  createdBy: text('created_by').notNull().references(() => authUsers.id),
  clientEventId: uuid('client_event_id').notNull(),
  refType: text('ref_type', { enum: ['message', 'material', 'work', 'sketch'] }).notNull(),
  refId: uuid('ref_id').notNull(),
  refVersion: integer('ref_version').notNull(),
  selectedThoughtIds: uuid('selected_thought_ids').array().notNull().default([]),
  /** Migration 0114 (C-79): a Wiki page shown live, at its `section-N` heading (0: the top); null for a saved version. */
  refSection: smallint('ref_section'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.sessionId, table.createdBy, table.clientEventId),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.sessionId], foreignColumns: [liveSessions.workspaceId, liveSessions.projectId, liveSessions.id] }).onDelete('cascade'),
  index('live_presentations_session_idx').on(table.sessionId, table.createdAt, table.id),
]);

/** Identifier-only session invitations. Replies select a navigation choice. */
export const liveInvitations = pgTable('live_invitations', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  sessionId: uuid('session_id').notNull(),
  inviterId: text('inviter_id').notNull().references(() => authUsers.id),
  recipientId: text('recipient_id').notNull().references(() => authUsers.id),
  response: text('response', { enum: ['pending', 'later', 'text'] }).notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  respondedAt: timestamp('responded_at', { withTimezone: true }),
}, (table) => [
  unique().on(table.sessionId, table.recipientId),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.sessionId],
    foreignColumns: [liveSessions.workspaceId, liveSessions.projectId, liveSessions.id] }).onDelete('cascade'),
  index('live_invitations_recipient_idx').on(table.recipientId, table.createdAt.desc(), table.id.desc()),
]);
/**
 * A media admission bound to the auth session that requested it (#128). The id is the
 * LiveKit participant metadata; a trigger revokes rows when their session row is deleted.
 */
export const liveAdmissions = pgTable('live_admissions', {
  id: text('id').primaryKey(),
  liveSessionId: uuid('live_session_id').notNull().references(() => liveSessions.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  authSessionId: text('auth_session_id').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  index('live_admissions_session_idx').on(table.liveSessionId, table.userId, table.issuedAt.desc()),
]);
// Direct messages: private conversations between people of one workspace (migration 0010, issue #107).
export const dms = pgTable('dms', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['pair', 'group'] }).notNull(),
  pairKey: text('pair_key'),
  title: text('title'),
  createdBy: text('created_by').notNull().references(() => authUsers.id),
  version: integer('version').notNull().default(1),
  nextSequence: integer('next_sequence').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
}, (table) => [
  unique().on(table.workspaceId, table.id),
  unique().on(table.workspaceId, table.pairKey),
]);

export const dmParticipants = pgTable('dm_participants', {
  workspaceId: uuid('workspace_id').notNull(),
  dmId: uuid('dm_id').notNull(),
  userId: text('user_id').notNull(),
  joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.dmId, table.userId] }),
  foreignKey({ columns: [table.workspaceId, table.dmId], foreignColumns: [dms.workspaceId, dms.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.userId], foreignColumns: [workspaceMembers.workspaceId, workspaceMembers.userId] }).onDelete('cascade'),
  index('dm_participants_user_idx').on(table.workspaceId, table.userId, table.dmId),
]);

/**
 * 0110 (C-73, #1591): each participant's own "Turn off AI in this conversation". AI is off in a conversation while it has a row; a person
 * adds and deletes only their own. It goes with their place in the conversation.
 */
export const dmAiOff = pgTable('dm_ai_off', {
  workspaceId: uuid('workspace_id').notNull(),
  dmId: uuid('dm_id').notNull(),
  userId: text('user_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.dmId, table.userId] }),
  foreignKey({ columns: [table.dmId, table.userId], foreignColumns: [dmParticipants.dmId, dmParticipants.userId] }).onDelete('cascade'),
]);

export const dmMessages = pgTable('dm_messages', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  dmId: uuid('dm_id').notNull(),
  authorId: text('author_id').notNull().references(() => authUsers.id),
  clientMessageId: uuid('client_message_id').notNull(),
  requestFingerprint: text('request_fingerprint').notNull(),
  sequence: integer('sequence').notNull(),
  body: text('body').notNull(),
  /** Null for a root; a reply names a root of the same DM (migration 0103, #536). */
  threadRootId: uuid('thread_root_id'),
  /** The author changed the words (migration 0029, #1006); the earlier words are not kept. */
  editedAt: timestamp('edited_at', { withTimezone: true }),
  /** The author deleted the message (migration 0029, #1006): the text is the fixed marker and the row keeps its place. */
  removedAt: timestamp('removed_at', { withTimezone: true }),
  /** 0022 (#842): the agent whose answer the author posted with Show everyone. */
  via: text('via'),
  /** 0059 (#1232): that agent's colour, so every reader sees its Kreska ("Hubert's Assistant"). */
  viaColour: text('via_colour').$type<import('@flux/contracts').AgentColour>(),
  /**
   * 0022 (#842): `ai_used` is the line "Ada used AI here (Claude)": its body names the company that receives the conversation. 0110 (C-73):
   * `ai_off` and `ai_on` are the lines of a change of someone's "AI off"; the body names who still keeps it off.
   */
  kind: text('kind', { enum: ['text', 'ai_used', 'ai_off', 'ai_on'] }).notNull().default('text'),
  /** 0076 (#1438): how many files the message carries; a message with files may have no words. */
  attachmentCount: smallint('attachment_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.dmId, table.sequence),
  unique().on(table.dmId, table.authorId, table.clientMessageId),
  foreignKey({ columns: [table.workspaceId, table.dmId], foreignColumns: [dms.workspaceId, dms.id] }).onDelete('cascade'),
]);

/**
 * What a message cites (#469, migration 0122): a map thought or another message, by id only. The cards are resolved per
 * reader when the message is read; the owner is a project message or a DM message, and its rows go with it.
 */
export const messageReferences = pgTable('message_references', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  projectMessageId: uuid('project_message_id').references(() => projectMessages.id, { onDelete: 'cascade' }),
  dmMessageId: uuid('dm_message_id').references(() => dmMessages.id, { onDelete: 'cascade' }),
  position: smallint('position').notNull(),
  kind: text('kind', { enum: ['thought'] }).notNull(),
  targetId: uuid('target_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('message_references_project_position_idx').on(table.projectMessageId, table.position).where(sql`${table.projectMessageId} IS NOT NULL`),
  uniqueIndex('message_references_dm_position_idx').on(table.dmMessageId, table.position).where(sql`${table.dmMessageId} IS NOT NULL`),
  index('message_references_target_idx').on(table.targetId),
  check('message_references_one_owner', sql`num_nonnulls(${table.projectMessageId}, ${table.dmMessageId}) = 1`),
  check('message_references_kind', sql`${table.kind} IN ('thought', 'message')`),
  check('message_references_position', sql`${table.position} BETWEEN 0 AND 3`),
]);

/** Who observed which DM message (migration 0103, #534). Reads always join the current participants. */
export const dmMessageObservations = pgTable('dm_message_observations', {
  workspaceId: uuid('workspace_id').notNull(),
  dmId: uuid('dm_id').notNull(),
  messageId: uuid('message_id').notNull(),
  viewerId: text('viewer_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.messageId, table.viewerId] }),
  index('dm_message_observations_viewer_idx').on(table.dmId, table.viewerId),
]);

/**
 * A person's read mark in a direct message (migration 0084, #1424 decision 10): the DM is read through `read_through` (a sequence). Only
 * "Mark all as read" (#1250) writes it; what the person observed, and their own messages, read the DM too.
 */
export const dmReads = pgTable('dm_reads', {
  workspaceId: uuid('workspace_id').notNull(),
  dmId: uuid('dm_id').notNull(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  readThrough: integer('read_through').notNull(),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.dmId, table.userId] }),
  foreignKey({ name: 'dm_reads_dm_fkey', columns: [table.workspaceId, table.dmId], foreignColumns: [dms.workspaceId, dms.id] }).onDelete('cascade'),
  index('dm_reads_user_idx').on(table.userId),
  check('dm_reads_read_through_check', sql`${table.readThrough} >= 0`),
]);

/** Who observed which project message, roots and thread replies alike (migration 0103, #534). */
export const projectMessageObservations = pgTable('project_message_observations', {
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  messageId: uuid('message_id').notNull(),
  viewerId: text('viewer_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.messageId, table.viewerId] }),
  index('project_message_observations_viewer_idx').on(table.projectId, table.viewerId),
]);

// Return points: where each person last looked at a place (migration 0009, issue #106).
export const returnPoints = pgTable('return_points', {
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  placeKey: text('place_key').notNull(),
  placeType: text('place_type', { enum: ['home', 'project', 'conversation'] }).notNull(),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  conversationId: uuid('conversation_id').references(() => projectConversations.id, { onDelete: 'cascade' }),
  seq: bigint('seq', { mode: 'number' }).notNull(),
  savedAt: timestamp('saved_at', { withTimezone: true }).notNull().defaultNow(),
  previousSeq: bigint('previous_seq', { mode: 'number' }),
  previousSavedAt: timestamp('previous_saved_at', { withTimezone: true }),
}, (table) => [primaryKey({ columns: [table.userId, table.placeKey] })]);

// The order of a person's Spaces list (migration 0061, #1250): the spaces they moved, from position 0. Everyone is never stored.
export const spaceOrder = pgTable('space_order', {
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
}, (table) => [primaryKey({ columns: [table.userId, table.projectId] })]);

// Notification generation, preferences, delivery addresses and the email outbox (migration 0015, #116).
export const notificationCursor = pgTable('notification_cursor', {
  id: text('id').primaryKey(),
  seq: bigint('seq', { mode: 'number' }).notNull(),
});

export const notificationGenerationFailures = pgTable('notification_generation_failures', {
  eventId: uuid('event_id').primaryKey(),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deadAt: timestamp('dead_at', { withTimezone: true }),
});

export const notificationVerificationSends = pgTable('notification_verification_sends', {
  userId: text('user_id').primaryKey(),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  sent: integer('sent').notNull(),
  lastSentAt: timestamp('last_sent_at', { withTimezone: true }).notNull(),
});

/**
 * Confirmation-link sends to one address, whichever account asks (0038, #1056). The key is a SHA-256 of the lower-cased address,
 * so a stranger's address can be limited without being stored.
 */
export const notificationAddressSends = pgTable('notification_address_sends', {
  addressHash: text('address_hash').primaryKey(),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  sent: integer('sent').notNull(),
  lastSentAt: timestamp('last_sent_at', { withTimezone: true }).notNull(),
}, (table) => [index('notification_address_sends_last_idx').on(table.lastSentAt)]);

export const notificationPreferences = pgTable('notification_preferences', {
  userId: text('user_id').primaryKey().references(() => authUsers.id, { onDelete: 'cascade' }),
  level: text('level').$type<'needsYou' | 'everything' | 'nothing'>().notNull().default('needsYou'),
  emailMe: boolean('email_me').notNull().default(true),
  /** 0031 (C-49): the sign-in address's own switch; an extra address's is its row's `enabled`. */
  accountEnabled: boolean('account_enabled').notNull().default(true),
  quietEnabled: boolean('quiet_enabled').notNull().default(false),
  quietStart: integer('quiet_start').notNull().default(1320),
  quietEnd: integer('quiet_end').notNull().default(420),
  timeZone: text('time_zone').notNull().default('UTC'),
  /** Migration 0064 (#1243): "Sound for messages", off by default, and "Sound when someone calls me", on by default. */
  soundMessages: boolean('sound_messages').notNull().default(false),
  soundCalls: boolean('sound_calls').notNull().default(true),
  /** Migration 0070 (#1346): "Hide previews", off by default: a push says only who and where, never what was written. */
  hidePreviews: boolean('hide_previews').notNull().default(false),
  /** Migration 0109 (F-027 A8): the assistant writes the summary's text; the plain one is the fallback. */
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const notificationMutes = pgTable('notification_mutes', {
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  sourceType: text('source_type').$type<'project' | 'dm'>().notNull(),
  sourceId: uuid('source_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.userId, table.sourceType, table.sourceId] })]);

/** Migration 0057 (#1249): a person's own choice to follow or unfollow a thread; absent, the defaults of `candidatesFor` apply. */
export const notificationFollows = pgTable('notification_follows', {
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  conversationId: uuid('conversation_id').notNull().references(() => projectConversations.id, { onDelete: 'cascade' }),
  following: boolean('following').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.conversationId] }),
  index('notification_follows_conversation_idx').on(table.conversationId),
]);

export const notificationAddresses = pgTable('notification_addresses', {
  id: uuid('id').primaryKey(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  /** 0031 (C-49): this address's own switch; nothing goes to it while off, or before `verifiedAt`. */
  enabled: boolean('enabled').notNull().default(true),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('notification_addresses_user_email_idx').on(table.userId, sql`lower(${table.email})`),
  index('notification_addresses_user_created_idx').on(table.userId, table.createdAt),
]);

export const notificationAddressTokens = pgTable('notification_address_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  addressId: uuid('address_id').notNull().references(() => notificationAddresses.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const notificationEmails = pgTable('notification_emails', {
  id: uuid('id').primaryKey(),
  notificationId: uuid('notification_id').notNull().references(() => notifications.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  addressKind: text('address_kind').$type<'account' | 'extra'>().notNull(),
  /** 0031: the extra address this copy is for; null for the sign-in address and once the address is removed. */
  addressId: uuid('address_id').references(() => notificationAddresses.id, { onDelete: 'set null' }),
  address: text('address'),
  status: text('status').$type<'queued' | 'sending' | 'sent' | 'skipped'>().notNull().default('queued'),
  skipReason: text('skip_reason'),
  attempts: integer('attempts').notNull().default(0),
  unsubscribeHash: text('unsubscribe_hash').unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  lastError: text('last_error'),
  lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('notification_emails_account_idx').on(table.notificationId).where(sql`${table.addressKind} = 'account'`),
  uniqueIndex('notification_emails_extra_idx').on(table.notificationId, table.addressId).where(sql`${table.addressKind} = 'extra' AND ${table.addressId} IS NOT NULL`),
]);

// Owner-invoked personal assistant runs (migration 0024, #68, O-008). No key material is stored.
export const personalRuns = pgTable('personal_runs', {
  /** 0115 (F-029): the workspace AI policy epoch this item was admitted under; no default. */
  aiEpoch: bigint('ai_epoch', { mode: 'number' }),
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  /** 0022 (#842): a run's place is a space (`projectId`, with `conversationId` unless it is the space's main conversation), a direct message (`dmId`) or none: the private chat with its agent. */
  projectId: uuid('project_id'),
  conversationId: uuid('conversation_id'),
  dmId: uuid('dm_id'),
  /** 0032 (#1016): the root message of the DM thread the run belongs to; null for the DM's main line. */
  dmThreadRootId: uuid('dm_thread_root_id'),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').notNull(),
  connectionId: uuid('connection_id'),
  clientRunId: uuid('client_run_id').notNull(),
  requestFingerprint: text('request_fingerprint').notNull(),
  kind: text('kind', { enum: ['ask', 'summarize', 'map_thought', 'scheduled', 'task', 'task_answer'] }).notNull(),
  /** 0009 (#841): the run that asked this run's question, and how many questions in a row led here. */
  askedByRunId: uuid('asked_by_run_id').references((): AnyPgColumn => personalRuns.id, { onDelete: 'set null' }),
  exchangeTurn: smallint('exchange_turn').notNull().default(0),
  /** 0008 (#856): the task a `task` run works on; its place is the task's discussion. */
  workId: uuid('work_id').references((): AnyPgColumn => projectWorkItems.id, { onDelete: 'cascade' }),
  /** 0008 (#856): who pressed Stop, so the owner is told. */
  stopRequestedBy: text('stop_requested_by').references(() => authUsers.id, { onDelete: 'set null' }),
  prompt: text('prompt').notNull(),
  /** 0079 (#1438): how many files the owner sent with a request in its agent's chat; such a request may have no words. */
  attachmentCount: smallint('attachment_count').notNull().default(0),
  targetSketchId: uuid('target_sketch_id'),
  targetThoughtId: uuid('target_thought_id'),
  continuesRunId: uuid('continues_run_id').references((): AnyPgColumn => personalRuns.id, { onDelete: 'set null' }),
  retryOfRunId: uuid('retry_of_run_id').references((): AnyPgColumn => personalRuns.id, { onDelete: 'set null' }),
  status: text('status', { enum: ['queued', 'reading', 'dispatching', 'completed', 'truncated', 'stopped', 'denied', 'paused',
    'revoked', 'cap_reached', 'unavailable', 'input_too_large', 'provider_failed'] }).notNull().default('queued'),
  stoppedAtStage: text('stopped_at_stage', { enum: ['before_read', 'before_dispatch', 'before_commit'] }),
  stopRequestedAt: timestamp('stop_requested_at', { withTimezone: true }),
  costState: text('cost_state', { enum: ['reserved', 'released', 'observed', 'unknown'] }).notNull().default('reserved'),
  reservedMicros: integer('reserved_micros').notNull(),
  /** When the money was held: the key's day it counts on (#854). */
  reservedAt: timestamp('reserved_at', { withTimezone: true }).notNull().defaultNow(),
  /** The most one request of this run can cost at the key's price. */
  largestRequestMicros: integer('largest_request_micros'),
  chargedMicros: integer('charged_micros').notNull().default(0),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  /** The connection's provider the run was sent to (0042, F-020). */
  provider: text('provider', { enum: AI_PROVIDER_KINDS }).notNull(),
  model: text('model').notNull(),
  answerBody: text('answer_body'),
  answerTruncated: boolean('answer_truncated').notNull().default(false),
  answerSources: jsonb('answer_sources').$type<unknown[]>().notNull().default([]),
  committedAt: timestamp('committed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  // 0100 (F-022 T5, F-027 A2): the engine, the run's own end states and its run token. The token itself is
  // never stored: only the hash of the worker's one-time minting nonce, its id, expiry and exact tools.
  engine: text('engine', { enum: ['server', 'runtime'] }).notNull().default('server'),
  endReason: text('end_reason', { enum: ASSISTANT_RUN_END_REASONS }),
  planLimitResetsAt: timestamp('plan_limit_resets_at', { withTimezone: true }),
  /** 0003 (#854): a request paused by its connection's limit waits, queued, until this time. */
  resumeAt: timestamp('resume_at', { withTimezone: true }),
  stopAcknowledgedAt: timestamp('stop_acknowledged_at', { withTimezone: true }),
  answerRedacted: boolean('answer_redacted').notNull().default(false),
  runTokenNonceHash: text('run_token_nonce_hash'),
  runTokenJti: uuid('run_token_jti'),
  runTokenExpiresAt: timestamp('run_token_expires_at', { withTimezone: true }),
  runTokenClosedAt: timestamp('run_token_closed_at', { withTimezone: true }),
  runTools: text('run_tools').array().notNull().default(sql`'{}'::text[]`),
  mcpResultBytes: integer('mcp_result_bytes').notNull().default(0),
  mcpLimit: text('mcp_limit', { enum: ['call', 'run'] }),
  // 0108 (F-027 A4): what started the run; a background run carries its short name for the lane's lines.
  authority: text('authority', { enum: ['owner_request', 'owner_schedule'] }).notNull().default('owner_request'),
  backgroundLabel: text('background_label'),
  /** 0109 (F-027 A8): a background run's answer is not shown in its conversation (it is kept in Recent). */
  /** 0022 (#842): the answer is its owner's alone; Show everyone posted it, Dismiss put it away. */
  shownAt: timestamp('shown_at', { withTimezone: true }),
  dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
  /** 0075 (#1441): the model gateway's token of a run on an API key in the runtime: its SHA-256 and expiry only, cleared when it closes. */
  gatewayTokenHash: text('gateway_token_hash'),
  gatewayTokenExpiresAt: timestamp('gateway_token_expires_at', { withTimezone: true }),
}, (table) => [
  unique().on(table.ownerUserId, table.clientRunId),
  uniqueIndex('personal_runs_gateway_token_idx').on(table.gatewayTokenHash).where(sql`${table.gatewayTokenHash} IS NOT NULL`),
  unique().on(table.workspaceId, table.projectId, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.conversationId], foreignColumns: [projectConversations.workspaceId, projectConversations.projectId, projectConversations.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }).onDelete('cascade'),
]);

/** 0022 (#842): what an agent says on its own in its private chat, each line about one run (a report, "Stopped by Maja"). The owner's words and the answers are runs. */
export const agentChatMessages = pgTable('agent_chat_messages', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  agentId: uuid('agent_id').notNull().references(() => assistantSettings.agentId, { onDelete: 'cascade' }),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  /** Null for a schedule's firing that could not start (0024, C-53). */
  runId: uuid('run_id').references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  body: text('body').notNull(),
  /** 0024 (#858): a schedule's line: `{ title, words, failed }`. */
  schedule: jsonb('schedule').$type<{ title: string; words: string; failed: boolean }>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [unique().on(table.agentId, table.key)]);

/**
 * 0112 (C-74, #1615): a pinned message. The conversation is one of a space, a direct message or a person's chat with their own agent, and
 * the message one of its own (in an agent's chat a run's request or answer, or one of the agent's lines). Pinned at most once; the row goes
 * with the conversation, the message and the run, and outlives the person who pinned it (`pinnedBy` then empty). Never the words.
 */
export const messagePins = pgTable('message_pins', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  dmId: uuid('dm_id').references(() => dms.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').references(() => assistantSettings.agentId, { onDelete: 'cascade' }),
  projectMessageId: uuid('project_message_id').references(() => projectMessages.id, { onDelete: 'cascade' }),
  dmMessageId: uuid('dm_message_id').references(() => dmMessages.id, { onDelete: 'cascade' }),
  runId: uuid('run_id').references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  runPart: text('run_part', { enum: ['prompt', 'answer'] }),
  agentChatMessageId: uuid('agent_chat_message_id').references(() => agentChatMessages.id, { onDelete: 'cascade' }),
  pinnedBy: text('pinned_by').references(() => authUsers.id, { onDelete: 'set null' }),
  pinnedAt: timestamp('pinned_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('message_pins_project_message_idx').on(table.projectMessageId).where(sql`${table.projectMessageId} IS NOT NULL`),
  uniqueIndex('message_pins_dm_message_idx').on(table.dmMessageId).where(sql`${table.dmMessageId} IS NOT NULL`),
  uniqueIndex('message_pins_run_idx').on(table.runId, table.runPart).where(sql`${table.runId} IS NOT NULL`),
  uniqueIndex('message_pins_agent_chat_message_idx').on(table.agentChatMessageId).where(sql`${table.agentChatMessageId} IS NOT NULL`),
  index('message_pins_project_idx').on(table.projectId, table.pinnedAt.desc()).where(sql`${table.projectId} IS NOT NULL`),
  index('message_pins_dm_idx').on(table.dmId, table.pinnedAt.desc()).where(sql`${table.dmId} IS NOT NULL`),
  index('message_pins_agent_idx').on(table.agentId, table.pinnedAt.desc()).where(sql`${table.agentId} IS NOT NULL`),
  index('message_pins_pinned_by_idx').on(table.pinnedBy),
  check('message_pins_one_place', sql`num_nonnulls(${table.projectId}, ${table.dmId}, ${table.agentId}) = 1`),
  check('message_pins_one_message', sql`num_nonnulls(${table.projectMessageId}, ${table.dmMessageId}, ${table.runId}, ${table.agentChatMessageId}) = 1`),
  check('message_pins_message_of_place', sql`(${table.projectId} IS NULL) = (${table.projectMessageId} IS NULL) AND (${table.dmId} IS NULL) = (${table.dmMessageId} IS NULL)
      AND (${table.agentId} IS NULL) = (${table.runId} IS NULL AND ${table.agentChatMessageId} IS NULL)`),
  check('message_pins_run_part', sql`(${table.runId} IS NULL) = (${table.runPart} IS NULL) AND (${table.runPart} IS NULL OR ${table.runPart} IN ('prompt', 'answer'))`),
]);

/**
 * 0066 (#1217, C-59): a picture an agent attached to its answer in its private chat: the run's own, its owner's alone, its bytes in the files
 * volume under `id`. Deleted with its run; the bytes then go to `file_garbage` (a trigger).
 */
export const personalRunPictures = pgTable('personal_run_pictures', {
  id: uuid('id').primaryKey(),
  runId: uuid('run_id').notNull().references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  size: integer('size').notNull(),
  sha256: text('sha256').notNull(),
  position: smallint('position').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [unique('personal_run_pictures_position').on(table.runId, table.position)]);

/** 0079 (#1438, C-64): the text of a file sent in an agent's chat, read by the file-text worker for that chat's runs only; never a search row. */
export const agentChatFileText = pgTable('agent_chat_file_text', {
  fileId: uuid('file_id').notNull().references(() => projectFiles.id, { onDelete: 'cascade' }),
  part: integer('part').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  agentId: uuid('agent_id').notNull(),
  page: integer('page'),
  body: text('body').notNull(),
}, (table) => [primaryKey({ columns: [table.fileId, table.part] })]);

/** 0022 (#842): until when the owner has read one agent's chat. */
export const agentChatReads = pgTable('agent_chat_reads', {
  agentId: uuid('agent_id').primaryKey().references(() => assistantSettings.agentId, { onDelete: 'cascade' }),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 0008 (#856, F-036 AG-5): the former setting "When someone assigns a task to me: Give it to [agent]". Nothing reads or writes it since
 * #1419 (founder decision, 2026-11-13): a task reaches an agent only by its Owner field. The table stays, unused, so no migration drops it.
 */
export const agentTaskTaking = pgTable('agent_task_taking', {
  ownerUserId: text('owner_user_id').primaryKey().references(() => authUsers.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').notNull().references(() => agents.id, { onDelete: 'cascade' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** 0008 (#856): what the server must act on, written in the transaction that caused it and drained when the API is told. */
export const agentTaskEvents = pgTable('agent_task_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: text('kind', { enum: ['assigned', 'started', 'finished', 'released'] }).notNull(),
  workId: uuid('work_id').notNull().references(() => projectWorkItems.id, { onDelete: 'cascade' }),
  runId: uuid('run_id').references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  ownerUserId: text('owner_user_id'),
  ownerAgentId: uuid('owner_agent_id'),
  byKind: text('by_kind'),
  byId: text('by_id'),
  attempts: integer('attempts').notNull().default(0),
  nextTryAt: timestamp('next_try_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  handledAt: timestamp('handled_at', { withTimezone: true }),
});

/**
 * The addresses the server sent a request to for a run's agent (#918, migration 0013; #953, migration 0019): the run's answer ends with
 * them, the pages that came back and the others. `finalUrl` is the address requested (each redirect hop is one row), `outcome` what became
 * of it, `writable` whether what a run writes may hold it (C-30, migration 0051, #1156): set when it is asked, so a list of it is written
 * without the run's kept text. The page's text is never kept.
 */
export const personalRunWebReads = pgTable('personal_run_web_reads', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  url: text('url').notNull(),
  finalUrl: text('final_url').notNull(),
  title: text('title'),
  outcome: text('outcome', { enum: ['asked', 'read', 'redirected', 'blocked', 'unreachable', 'timeout', 'status', 'type', 'redirects', 'invalid', 'empty'] }).notNull().default('read'),
  writable: boolean('writable').notNull().default(false),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index('personal_run_web_reads_run_idx').on(table.runId, table.readAt)]);

/**
 * 0041 (#954): what each web search of a run brought: its queries, results and cited addresses (C-30); the CLI's searches since #1065.
 */
export const personalRunWebSearches = pgTable('personal_run_web_searches', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  queries: text('queries').array().notNull().default(sql`'{}'`),
  results: text('results').array().notNull().default(sql`'{}'`),
  cited: text('cited').array().notNull().default(sql`'{}'`),
  searchedAt: timestamp('searched_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [index('personal_run_web_searches_run_idx').on(table.runId, table.searchedAt)]);

/**
 * 0049 (#1065, C-30): the private Flux text a run has read (what people, the company and its tools wrote in its brief, and each Flux tool
 * result), compared-ready, so the server can refuse a web address that carries a fragment of it; and the links written in it. Kept only for
 * that check and only while the run is in flight: 0050's trigger deletes it when the run ends (#1136), whatever ends it.
 */
export const personalRunPrivateTexts = pgTable('personal_run_private_texts', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  body: text('body').notNull(),
  addresses: text('addresses').array().notNull().default(sql`'{}'`),
  readAt: timestamp('read_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (table) => [index('personal_run_private_texts_run_idx').on(table.runId)]);

/**
 * 0074 (#1381, C-62): the objects a run's own Flux tools returned to be cited (each result's `cite` fields), once each. Only a mark of one of them
 * becomes a source of the answer. Kept only while the run is in flight, like the private text above: 0074's trigger deletes it when the run ends.
 */
export const personalRunCites = pgTable('personal_run_cites', {
  runId: uuid('run_id').notNull().references((): AnyPgColumn => personalRuns.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['doc', 'task', 'decision', 'message'] }).notNull(),
  objectId: uuid('object_id').notNull(),
}, (table) => [primaryKey({ name: 'personal_run_cites_pkey', columns: [table.runId, table.kind, table.objectId] })]);

/** The agent change log (migration 0104, F-027 A3 #403; reasons and states of 0003, F-036 #855): one row per effect call of a run. */
export const ASSISTANT_CHANGE_STATES = ['applied', 'waiting', 'applied_after_wait', 'skipped', 'undone', 'refused'] as const;
export const ASSISTANT_WAIT_REASONS = ['ask', 'removal', 'others', 'tells'] as const;
export const assistantChanges = pgTable('assistant_changes', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  /** An assistant run's change; null for a local client's, which names its connection instead (0008, #859). */
  runId: uuid('run_id'),
  connectionId: uuid('connection_id').references(() => agentConnections.id, { onDelete: 'cascade' }),
  /** The conversation a local client's message went to, so its change line shows on that message. */
  conversationId: uuid('conversation_id'),
  /** 0047 (#868): the task, Wiki page or map the change is about (the map, for a thought, link or move on it), so its line shows there. */
  scopeId: uuid('scope_id'),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  agentId: uuid('agent_id').notNull(),
  clientCommandId: uuid('client_command_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  tool: text('tool').notNull(),
  operation: text('operation').notNull(),
  objectType: text('object_type', { enum: ['work', 'doc', 'map', 'thought', 'link', 'message', 'decision', 'picture', 'file'] }).notNull(),
  objectId: uuid('object_id'),
  objectTitle: text('object_title').notNull().default(''),
  state: text('state', { enum: ASSISTANT_CHANGE_STATES }).notNull(),
  waitReason: text('wait_reason', { enum: ASSISTANT_WAIT_REASONS }),
  authority: text('authority', { enum: ['owner_request', 'owner_approval'] }),
  preparedCommand: jsonb('prepared_command').$type<{ tool: string; args: Record<string, unknown> }>(),
  beforeVersion: integer('before_version'),
  afterVersion: integer('after_version'),
  receipt: jsonb('receipt').$type<Record<string, unknown>>(),
  refusal: text('refusal'),
  /** The other person: the maker of another person's thing, or the person a task is for. */
  otherUserId: text('other_user_id').references(() => authUsers.id, { onDelete: 'set null' }),
  /** 0043 (#1089): the person a run's waiting change would notify, also when it waits for another reason; its card shows who reads what. */
  toldUserId: text('told_user_id').references(() => authUsers.id, { onDelete: 'set null' }),
  decidedBy: text('decided_by').references(() => authUsers.id, { onDelete: 'set null' }),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique().on(table.runId, table.clientCommandId),
  uniqueIndex('assistant_changes_connection_command_idx').on(table.connectionId, table.clientCommandId).where(sql`${table.connectionId} IS NOT NULL`),
  index('assistant_changes_run_idx').on(table.runId, table.createdAt),
  index('assistant_changes_connection_idx').on(table.connectionId, table.createdAt).where(sql`${table.connectionId} IS NOT NULL`),
  index('assistant_changes_conversation_idx').on(table.conversationId, table.createdAt).where(sql`${table.conversationId} IS NOT NULL`),
  index('assistant_changes_scope_idx').on(table.projectId, table.scopeId, table.createdAt).where(sql`${table.scopeId} IS NOT NULL`),
  check('assistant_changes_source_check', sql`num_nonnulls(${table.runId}, ${table.connectionId}) = 1`),
  foreignKey({ columns: [table.workspaceId, table.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.runId], foreignColumns: [personalRuns.workspaceId, personalRuns.projectId, personalRuns.id] }).onDelete('cascade'),
  foreignKey({ name: 'assistant_changes_conversation_fk', columns: [table.workspaceId, table.projectId, table.conversationId],
    foreignColumns: [projectConversations.workspaceId, projectConversations.projectId, projectConversations.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.agentId], foreignColumns: [agents.workspaceId, agents.id] }).onDelete('cascade'),
]);

/** The owner's schedules and their history (migration 0109, F-027 A8 #408, AST-7). Owner-only. */
export const ASSISTANT_JOB_KINDS = ['daily', 'weekdays', 'weekly', 'hourly', 'cron', 'once'] as const;
export const assistantJobs = pgTable('assistant_jobs', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  /** 0024 (#858): the agent the schedule belongs to; it runs in that agent's private chat and posts its results there. */
  agentId: uuid('agent_id').notNull().references(() => assistantSettings.agentId, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  text: text('text').notNull(),
  scheduleKind: text('schedule_kind', { enum: ASSISTANT_JOB_KINDS }).notNull(),
  schedule: jsonb('schedule').$type<Record<string, unknown>>().notNull(),
  timeZone: text('time_zone').notNull(),
  enabled: boolean('enabled').notNull().default(false),
  prepared: boolean('prepared').notNull().default(false),
  preparedRunId: uuid('prepared_run_id').references(() => personalRuns.id, { onDelete: 'set null' }),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  version: integer('version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const assistantJobRuns = pgTable('assistant_job_runs', {
  id: uuid('id').primaryKey(),
  jobId: uuid('job_id').notNull().references(() => assistantJobs.id, { onDelete: 'cascade' }),
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  firedAt: timestamp('fired_at', { withTimezone: true }).notNull(),
  firedBy: text('fired_by', { enum: ['schedule', 'now'] }).notNull(),
  runId: uuid('run_id').references(() => personalRuns.id, { onDelete: 'set null' }),
  state: text('state', { enum: ['running', 'done', 'skipped', 'failed'] }).notNull(),
  resultLine: text('result_line').notNull().default(''),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (table) => [unique().on(table.jobId, table.firedAt, table.firedBy)]);

/** The owner saw the note about background use of a subscription, once per account (AST-2.1). */
export const assistantBackgroundNotes = pgTable('assistant_background_notes', {
  ownerUserId: text('owner_user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  accountKey: text('account_key').notNull(),
  noteVersion: text('note_version').notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.ownerUserId, table.accountKey] })]);

// Durable co-work control metadata (#153, migration0035). Domain content stays native.
export const coworkConnectionSlots = pgTable('cowork_connection_slots', {
  connectionId: uuid('connection_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
}, (table) => [
  foreignKey({ columns: [table.workspaceId, table.connectionId], foreignColumns: [agentConnections.workspaceId, agentConnections.id] }).onDelete('cascade'),
]);

export const coworkUnits = pgTable('cowork_units', {
  /** 0115 (F-029): the workspace AI policy epoch this item was admitted under; no default. */
  aiEpoch: bigint('ai_epoch', { mode: 'number' }).notNull(),
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  taskId: uuid('work_id').notNull(),
  runId: uuid('run_id').notNull(),
  lineageTaskId: uuid('lineage_work_id').notNull(),
  unitKey: text('unit_key').notNull(),
  role: text('role', { enum: ['execute', 'review', 'plan'] }).notNull(),
  assignmentConnectionId: uuid('assignment_connection_id').notNull(),
  state: text('state', { enum: ['pending', 'claimed', 'paused', 'completed', 'stopped'] }).notNull().default('pending'),
  generation: integer('generation').notNull().default(0),
  version: integer('version').notNull().default(1),
  leaseId: uuid('lease_id'),
  leaseSessionId: text('lease_session_id'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  checkpointId: uuid('checkpoint_id'),
  /** 0054: the exact native outcome reference of a completed unit; null otherwise. */
  outcomeRef: jsonb('outcome_ref').$type<CoWorkSourceRef>(),
  /** 0107: the connection that handed this still-pending unit over; a claim, renewal, release or decline clears it. */
  transferredFromConnectionId: uuid('transferred_from_connection_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
  unique().on(table.workspaceId, table.projectId, table.id),
  unique().on(table.workspaceId, table.projectId, table.taskId, table.runId, table.unitKey),
  unique().on(table.workspaceId, table.projectId, table.taskId, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.lineageTaskId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.taskId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.id, table.checkpointId], foreignColumns: [coworkCheckpoints.workspaceId, coworkCheckpoints.projectId, coworkCheckpoints.unitId, coworkCheckpoints.id] }),
  index('cowork_units_connection_idx').on(table.assignmentConnectionId, table.state, table.leaseExpiresAt),
  index('cowork_units_work_idx').on(table.workspaceId, table.projectId, table.taskId),
]);

export const coworkCheckpoints = pgTable('cowork_checkpoints', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  projectId: uuid('project_id').notNull(),
  unitId: uuid('unit_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  runtimeSessionId: text('runtime_session_id').notNull(),
  generation: integer('generation').notNull(),
  progress: jsonb('progress').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
  unique().on(table.workspaceId, table.projectId, table.unitId, table.id),
  foreignKey({ columns: [table.workspaceId, table.projectId, table.unitId], foreignColumns: [coworkUnits.workspaceId, coworkUnits.projectId, coworkUnits.id] }).onDelete('cascade'),
]);

// Project GitHub App integration (#74). Credentials/inbox are internal; public
// facts require current Flux + GitHub repository proof, including history reads.
export const githubCredentials = pgTable('github_credentials', {
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  host: text('host').notNull().default('github.com'), generation: uuid('generation').notNull(),
  githubUserId: text('github_user_id').notNull(), appId: text('app_id').notNull(),
  encryptedTokens: text('encrypted_tokens'), expiresAt: timestamp('expires_at', { withTimezone: true }),
  refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }),
  state: text('state', { enum: ['active', 'refreshing', 'uncertain', 'revoked'] }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.host] })]);
export const githubOauthFlows = pgTable('github_oauth_flows', {
  stateHash: text('state_hash').primaryKey(), id: uuid('id').notNull(),
  userId: text('user_id').notNull().references(() => authUsers.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull().references(() => authSessions.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull(), projectId: uuid('project_id').notNull(),
  purpose: text('purpose', { enum: ['authorize', 'install'] }).notNull(),
  encryptedVerifier: text('encrypted_verifier'), expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
}, (t) => [foreignKey({ columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade')]);
export const githubBindings = pgTable('github_bindings', {
  id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull(), projectId: uuid('project_id').notNull(),
  host: text('host').notNull().default('github.com'), installationId: text('installation_id').notNull(), repositoryId: text('repository_id').notNull(),
  owner: text('owner').notNull(), name: text('name').notNull(), private: boolean('private').notNull(), url: text('url').notNull(),
  authorUserId: text('author_user_id').references(() => authUsers.id, { onDelete: 'set null' }),
  authorGithubUserId: text('author_github_user_id').notNull(), appId: text('app_id').notNull(), authorizationGeneration: uuid('authorization_generation').notNull(),
  state: text('state', { enum: ['active', 'disconnected', 'revoked'] }).notNull().default('active'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique().on(t.workspaceId, t.projectId, t.id), unique().on(t.projectId, t.host, t.repositoryId),
  foreignKey({ columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade')]);
export const githubTaskLinks = pgTable('github_task_links', {
  id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull(), projectId: uuid('project_id').notNull(),
  taskId: uuid('task_id').notNull(), bindingId: uuid('binding_id').notNull(), pullId: text('pull_id').notNull(),
  role: text('role', { enum: ['required_output', 'related'] }).notNull(),
  facts: jsonb('facts').$type<import('@flux/contracts').GithubPullFacts>().notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
  state: text('state', { enum: ['current', 'stale', 'unavailable'] }).notNull().default('current'),
}, (t) => [unique().on(t.taskId, t.bindingId, t.pullId, t.role),
  foreignKey({ columns: [t.workspaceId, t.projectId, t.taskId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.workspaceId, t.projectId, t.bindingId], foreignColumns: [githubBindings.workspaceId, githubBindings.projectId, githubBindings.id] }).onDelete('cascade')]);
export const githubDeliveries = pgTable('github_deliveries', {
  id: text('id').primaryKey(), appId: text('app_id').notNull(), digest: text('digest').notNull(), event: text('event').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  installationId: text('installation_id'), repositoryId: text('repository_id'), providerObjectId: text('provider_object_id'),
  targetBindingId: uuid('target_binding_id').references(() => githubBindings.id, { onDelete: 'set null' }),
  origin: text('origin', { enum: ['webhook', 'reconcile'] }).notNull(), receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});
export const githubProcessing = pgTable('github_processing', {
  deliveryId: text('delivery_id').notNull().references(() => githubDeliveries.id, { onDelete: 'cascade' }),
  bindingId: uuid('binding_id').notNull().references(() => githubBindings.id, { onDelete: 'cascade' }),
  state: text('state', { enum: ['pending', 'completed'] }).notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0), nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  errorCode: text('error_code'),
}, (t) => [primaryKey({ columns: [t.deliveryId, t.bindingId] }), index('github_processing_due_idx').on(t.state, t.nextAttemptAt)]);
// "Let linked PRs move this task" (#74 G-1a, migration 0052): one rule per task, its automatic changes and the project default.
const WORK_STATUS = ['open', 'in_progress', 'blocked', 'done'] as const;
export const githubTaskRules = pgTable('github_task_rules', {
  taskId: uuid('task_id').primaryKey(), workspaceId: uuid('workspace_id').notNull(), projectId: uuid('project_id').notNull(),
  mode: text('mode', { enum: ['complete', 'ready'] }).notNull(),
  state: text('state', { enum: ['active', 'suspended', 'off'] }).notNull(),
  suspendedReason: text('suspended_reason', { enum: ['manual_change', 'author_access', 'repository_unavailable'] }),
  authorUserId: text('author_user_id').references(() => authUsers.id, { onDelete: 'set null' }),
  authorGithubUserId: text('author_github_user_id').notNull(), authorGeneration: uuid('author_generation').notNull(), appId: text('app_id').notNull(),
  expectedVersion: integer('expected_version').notNull(), expectedStatus: text('expected_status', { enum: WORK_STATUS }).notNull(),
  expectedBlocker: text('expected_blocker'), blockedBy: text('blocked_by', { enum: ['check', 'closed'] }),
  readyToClose: boolean('ready_to_close').notNull().default(false),
  revision: integer('revision').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [foreignKey({ columns: [t.workspaceId, t.projectId, t.taskId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade')]);
export const githubTaskRuleChanges = pgTable('github_task_rule_changes', {
  id: uuid('id').primaryKey(), workspaceId: uuid('workspace_id').notNull(), projectId: uuid('project_id').notNull(), taskId: uuid('task_id').notNull(),
  code: text('code', { enum: ['pull_open', 'pull_reopened', 'check_failed', 'checks_passed', 'pull_closed', 'merged_done', 'merged_ready', 'suspended_manual', 'suspended_access', 'suspended_repository'] }).notNull(),
  fromStatus: text('from_status', { enum: WORK_STATUS }).notNull(), toStatus: text('to_status', { enum: WORK_STATUS }).notNull(),
  blocker: text('blocker'), readyToClose: boolean('ready_to_close').notNull(),
  authorUserId: text('author_user_id').references(() => authUsers.id, { onDelete: 'set null' }),
  linkId: uuid('link_id'), pullNumber: integer('pull_number'), headSha: text('head_sha'), checkName: text('check_name'),
  deliveryId: text('delivery_id'), bindingId: uuid('binding_id').notNull(), origin: text('origin', { enum: ['webhook', 'reconcile', 'binding'] }).notNull(),
  taskVersion: integer('task_version').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique().on(t.taskId, t.deliveryId, t.bindingId), index('github_task_rule_changes_task_idx').on(t.taskId, t.createdAt, t.id),
  foreignKey({ columns: [t.workspaceId, t.projectId, t.taskId], foreignColumns: [projectWorkItems.workspaceId, projectWorkItems.projectId, projectWorkItems.id] }).onDelete('cascade')]);
export const githubRuleDefaults = pgTable('github_rule_defaults', {
  projectId: uuid('project_id').primaryKey(), workspaceId: uuid('workspace_id').notNull(),
  mode: text('mode', { enum: ['complete', 'ready'] }),
  setByUserId: text('set_by_user_id').references(() => authUsers.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [foreignKey({ columns: [t.workspaceId, t.projectId], foreignColumns: [projects.workspaceId, projects.id] }).onDelete('cascade')]);

// #228: committed shared wiki heads, retired generations and immutable author/update history.
// Authorization remains in core; each writer locks the native material before this head.
export const docLiveHeads = pgTable('doc_live_heads', {
  docId: uuid('doc_id').primaryKey(), workspaceId: uuid('workspace_id').notNull(), projectId: uuid('project_id').notNull(),
  generation: uuid('generation').notNull(), sequence: bigint('sequence', { mode: 'number' }).notNull().default(0),
  body: text('body').notNull(), hash: text('hash').notNull(), savedVersion: integer('saved_version').notNull(),
  savedSequence: bigint('saved_sequence', { mode: 'number' }).notNull().default(0),
  /** The codec state snapshot at snapshotSequence; the logged updates after it complete the state (0084). */
  codecState: jsonb('codec_state').$type<Record<string, unknown>>(),
  snapshotSequence: bigint('snapshot_sequence', { mode: 'number' }).notNull().default(0),
  /** Changes with every codec state change (commit, enrollment, initialization, retirement). */
  revision: bigint('revision', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  foreignKey({ columns: [t.workspaceId, t.projectId, t.docId], foreignColumns: [projectMaterials.workspaceId, projectMaterials.projectId, projectMaterials.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.workspaceId, t.projectId, t.docId, t.savedVersion], foreignColumns: [projectMaterialVersions.workspaceId, projectMaterialVersions.projectId, projectMaterialVersions.materialId, projectMaterialVersions.version] }),
  check('doc_live_head_sequence', sql`${t.sequence} BETWEEN 0 AND 9007199254740991 AND ${t.savedSequence} BETWEEN 0 AND ${t.sequence}`),
  check('doc_live_head_hash', sql`${t.hash} ~ '^[a-f0-9]{64}$'`),
  check('doc_live_head_body', sql`char_length(${t.body}) <= 100000`),
  check('doc_live_head_codec_bytes', sql`${t.codecState} IS NULL OR octet_length(${t.codecState}::text) <= 8388608`),
  check('doc_live_head_snapshot', sql`${t.snapshotSequence} BETWEEN 0 AND ${t.sequence} AND ${t.revision} BETWEEN 0 AND 9007199254740991`),
]);

/** A native clean write changes generation, preserving the old ledger/receipts rather than rewriting them. */
export const docLiveArchives = pgTable('doc_live_archives', {
  docId: uuid('doc_id').notNull().references(() => projectMaterials.id, { onDelete: 'cascade' }),
  generation: uuid('generation').notNull(), sequence: bigint('sequence', { mode: 'number' }).notNull(),
  body: text('body').notNull(), hash: text('hash').notNull(), savedVersion: integer('saved_version').notNull(),
  savedSequence: bigint('saved_sequence', { mode: 'number' }).notNull(), codecState: jsonb('codec_state').$type<Record<string, unknown>>(),
  /** Snapshot position of codecState; NULL on archives from before 0084, whose state is complete. */
  snapshotSequence: bigint('snapshot_sequence', { mode: 'number' }),
  retiredAt: timestamp('retired_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.docId, t.generation] }),
  check('doc_live_archive_sequence', sql`${t.sequence} BETWEEN 0 AND 9007199254740991 AND ${t.savedSequence} BETWEEN 0 AND ${t.sequence}`),
  check('doc_live_archive_hash', sql`${t.hash} ~ '^[a-f0-9]{64}$'`),
  check('doc_live_archive_body', sql`char_length(${t.body}) <= 100000`),
  check('doc_live_archive_codec_bytes', sql`${t.codecState} IS NULL OR octet_length(${t.codecState}::text) <= 8388608`),
  check('doc_live_archive_snapshot', sql`${t.snapshotSequence} IS NULL OR ${t.snapshotSequence} BETWEEN 0 AND ${t.sequence}`)]);

/** A semantic no-op has an immutable receipt but no contributing journal sequence. */
export const docLiveUpdates = pgTable('doc_live_updates', {
  docId: uuid('doc_id').notNull().references(() => projectMaterials.id, { onDelete: 'cascade' }), generation: uuid('generation').notNull(),
  sequence: bigint('sequence', { mode: 'number' }).notNull(), actorId: text('actor_id').notNull().references(() => authUsers.id),
  commandId: uuid('command_id').notNull(), fingerprint: text('fingerprint').notNull(), bytes: text('bytes').notNull(),
  /** The ledger entries this update appended (0084); NULL before 0084, when heads held the whole state. */
  ledger: jsonb('ledger').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.docId, t.generation, t.sequence] }), unique().on(t.actorId, t.commandId),
  check('doc_live_update_sequence', sql`${t.sequence} BETWEEN 1 AND 9007199254740991`),
  check('doc_live_update_fingerprint', sql`${t.fingerprint} ~ '^[a-f0-9]{64}$'`),
  check('doc_live_update_bytes', sql`octet_length(${t.bytes}) <= 11184812`),
  check('doc_live_update_ledger', sql`${t.ledger} IS NULL OR (jsonb_typeof(${t.ledger}) = 'object' AND octet_length(${t.ledger}::text) <= 8388608)`)]);

/** Ownership never expires or changes; only the active instance lease is renewable. */
export const docLiveReplicas = pgTable('doc_live_replicas', {
  docId: uuid('doc_id').notNull().references(() => projectMaterials.id, { onDelete: 'cascade' }), generation: uuid('generation').notNull(),
  replicaId: bigint('replica_id', { mode: 'number' }).notNull(),
  ownerKind: text('owner_kind', { enum: ['human', 'server'] }).notNull().default('human'),
  actorId: text('actor_id').references(() => authUsers.id),
  instanceId: uuid('instance_id').notNull(), connectionId: uuid('connection_id'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.docId, t.generation, t.replicaId] }),
  check('doc_live_replica_owner', sql`(${t.ownerKind} = 'human' AND ${t.actorId} IS NOT NULL) OR (${t.ownerKind} = 'server' AND ${t.actorId} IS NULL)`),
  check('doc_live_replica_id', sql`${t.replicaId} BETWEEN 0 AND 9007199254740991`)]);

export const docLiveSnapshots = pgTable('doc_live_snapshots', {
  docId: uuid('doc_id').notNull(), version: integer('version').notNull(), workspaceId: uuid('workspace_id').notNull(), projectId: uuid('project_id').notNull(),
  generation: uuid('generation').notNull(), fromSequence: bigint('from_sequence', { mode: 'number' }).notNull(),
  toSequence: bigint('to_sequence', { mode: 'number' }).notNull(), hash: text('hash').notNull(),
  contributors: jsonb('contributors').$type<{ kind: 'human'; id: string }[]>().notNull(),
}, (t) => [primaryKey({ columns: [t.docId, t.version] }),
  foreignKey({ columns: [t.workspaceId, t.projectId, t.docId, t.version], foreignColumns: [projectMaterialVersions.workspaceId, projectMaterialVersions.projectId, projectMaterialVersions.materialId, projectMaterialVersions.version] }).onDelete('cascade'),
  check('doc_live_snapshot_interval', sql`${t.fromSequence} BETWEEN 0 AND ${t.toSequence} AND ${t.toSequence} <= 9007199254740991`),
  check('doc_live_snapshot_hash', sql`${t.hash} ~ '^[a-f0-9]{64}$'`),
  check('doc_live_snapshot_contributors', sql`jsonb_typeof(${t.contributors}) = 'array' AND octet_length(${t.contributors}::text) <= 8388608`)]);

/** Shared across all rooms/operations: an actor's UUID cannot change namespace or payload. */
export const liveEditingIntents = pgTable('live_editing_intents', {
  actorId: text('actor_id').notNull().references(() => authUsers.id), commandId: uuid('command_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(), kind: text('kind', { enum: ['wiki', 'map'] }).notNull(),
  resourceId: uuid('resource_id').notNull(), generation: uuid('generation').notNull(), operation: text('operation').notNull(),
  fingerprint: text('fingerprint').notNull(), byteLength: integer('byte_length').notNull(),
  receipt: jsonb('receipt').$type<Record<string, unknown>>().notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.actorId, t.commandId] }),
  check('live_editing_intent_kind', sql`${t.kind} IN ('wiki','map')`),
  check('live_editing_intent_fingerprint', sql`${t.fingerprint} ~ '^[a-f0-9]{64}$'`),
  check('live_editing_intent_bytes', sql`${t.byteLength} BETWEEN 0 AND 8388608`),
  check('live_editing_intent_receipt', sql`jsonb_typeof(${t.receipt}) = 'object' AND octet_length(${t.receipt}::text) <= 8388608`)]);

/** Current server-identified cursor leases; no saved/source/history projection reads this table. */
export const docLivePresence = pgTable('doc_live_presence', {
  connectionId: uuid('connection_id').primaryKey(), docId: uuid('doc_id').notNull().references(() => projectMaterials.id, { onDelete: 'cascade' }),
  generation: uuid('generation').notNull(), actorId: text('actor_id').notNull().references(() => authUsers.id),
  sessionId: text('session_id').notNull().references(() => authSessions.id, { onDelete: 'cascade' }),
  cursor: jsonb('cursor').$type<{ anchor: string; head: string }>().notNull(),
  /** The person's slot in this room (0116): the smallest free one when they first appeared, kept while they stay. */
  slot: smallint('slot').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (t) => [check('doc_live_presence_cursor', sql`jsonb_typeof(${t.cursor}) = 'object' AND octet_length(${t.cursor}::text) <= 4096`)]);


export const mapLiveHeads = pgTable('map_live_heads', {
  sketchId: uuid('sketch_id').primaryKey().references(() => sketches.id,{onDelete:'cascade'}),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id), generation: uuid('generation').notNull(),
  sequence: bigint('sequence',{mode:'number'}).notNull().default(0), updatedAt: timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},t=>[unique().on(t.sketchId,t.generation),foreignKey({columns:[t.workspaceId,t.sketchId],foreignColumns:[sketches.workspaceId,sketches.id]}).onDelete('cascade'),check('map_live_head_sequence',sql`${t.sequence} BETWEEN 0 AND 9007199254740991`)]);
export const mapLiveJournal = pgTable('map_live_journal', {
  sketchId: uuid('sketch_id').notNull().references(() => sketches.id,{onDelete:'cascade'}), generation: uuid('generation').notNull(),
  sequence: bigint('sequence',{mode:'number'}).notNull(), actorKind: text('actor_kind',{enum:['human','agent']}).notNull(),
  actorId: text('actor_id').notNull(), commandId: uuid('command_id').notNull(), fingerprint:text('fingerprint').notNull(),
  change: jsonb('change').$type<Record<string,unknown>>().notNull(), createdAt: timestamp('created_at',{withTimezone:true}).notNull().defaultNow(),
},(t)=>[primaryKey({columns:[t.sketchId,t.generation,t.sequence]}),unique().on(t.actorKind,t.actorId,t.commandId),check('map_live_journal_sequence',sql`${t.sequence} BETWEEN 1 AND 9007199254740991`),check('map_live_journal_actor',sql`${t.actorKind} IN ('human','agent')`),check('map_live_journal_fingerprint',sql`${t.fingerprint} ~ '^[a-f0-9]{64}$'`),check('map_live_journal_bytes',sql`jsonb_typeof(${t.change})='object' AND octet_length(${t.change}::text)<=8388608`)]);
export const mapLiveObjectVersions = pgTable('map_live_object_versions', {
  kind:text('kind',{enum:['thought','link']}).notNull(), objectId:uuid('object_id').notNull(),
  sketchId:uuid('sketch_id').notNull().references(() => sketches.id,{onDelete:'cascade'}), version:bigint('version',{mode:'number'}).notNull(),
},(t)=>[primaryKey({columns:[t.kind,t.objectId]}),check('map_live_object_kind',sql`${t.kind} IN ('thought','link')`),check('map_live_object_version',sql`${t.version} BETWEEN 1 AND 9007199254740991`)]);
export const mapLiveUndone = pgTable('map_live_undone', {
  sketchId:uuid('sketch_id').notNull(),generation:uuid('generation').notNull(),
  originalSequence:bigint('original_sequence',{mode:'number'}).notNull(),inverseSequence:bigint('inverse_sequence',{mode:'number'}).notNull(),
},(t)=>[primaryKey({columns:[t.sketchId,t.generation,t.originalSequence]}),
  foreignKey({columns:[t.sketchId,t.generation,t.originalSequence],foreignColumns:[mapLiveJournal.sketchId,mapLiveJournal.generation,mapLiveJournal.sequence]}).onDelete('cascade'),
  foreignKey({columns:[t.sketchId,t.generation,t.inverseSequence],foreignColumns:[mapLiveJournal.sketchId,mapLiveJournal.generation,mapLiveJournal.sequence]}).onDelete('cascade')]);
export const mapLiveGestures = pgTable('map_live_gestures', {
  leaseId:uuid('lease_id').primaryKey(),sketchId:uuid('sketch_id').notNull().references(()=>sketches.id,{onDelete:'cascade'}),
  generation:uuid('generation').notNull(),gestureId:uuid('gesture_id').notNull(),actorId:text('actor_id').notNull().references(()=>authUsers.id),
  sessionId:text('session_id').notNull().references(()=>authSessions.id,{onDelete:'cascade'}),connectionId:uuid('connection_id'),
  sequence:bigint('sequence',{mode:'number'}).notNull().default(0),
  thoughts:jsonb('thoughts').$type<{id:string;expectedVersion:number}[]>().notNull(),
  positions:jsonb('positions').$type<{id:string;x:number;y:number;width?:number;height?:number}[]>().notNull().default([]),
  expiresAt:timestamp('expires_at',{withTimezone:true}).notNull(),
},(t)=>[unique().on(t.actorId,t.sessionId,t.sketchId,t.generation,t.gestureId),foreignKey({columns:[t.sketchId,t.generation],foreignColumns:[mapLiveHeads.sketchId,mapLiveHeads.generation]}).onDelete('cascade'),check('map_live_gesture_sequence',sql`${t.sequence} BETWEEN 0 AND 9007199254740991`),check('map_live_gesture_thoughts',sql`jsonb_typeof(${t.thoughts})='array' AND jsonb_array_length(${t.thoughts}) BETWEEN 1 AND 200 AND octet_length(${t.thoughts}::text)<=65536`),check('map_live_gesture_positions',sql`jsonb_typeof(${t.positions})='array' AND jsonb_array_length(${t.positions})<=200 AND octet_length(${t.positions}::text)<=65536`)]);
export const mapLivePresence = pgTable('map_live_presence', {
  connectionId:uuid('connection_id').primaryKey(),sketchId:uuid('sketch_id').notNull().references(()=>sketches.id,{onDelete:'cascade'}),
  generation:uuid('generation').notNull(),actorId:text('actor_id').notNull().references(()=>authUsers.id),
  sessionId:text('session_id').notNull().references(()=>authSessions.id,{onDelete:'cascade'}),
  selected:jsonb('selected').$type<string[]>().notNull(),cursor:jsonb('cursor').$type<{x:number;y:number}>(),
  /** The person's slot in this room (0116): the smallest free one when they first appeared, kept while they stay. */
  slot:smallint('slot').notNull().default(0),
  expiresAt:timestamp('expires_at',{withTimezone:true}).notNull(),
},t=>[foreignKey({columns:[t.sketchId,t.generation],foreignColumns:[mapLiveHeads.sketchId,mapLiveHeads.generation]}).onDelete('cascade'),check('map_live_presence_selected',sql`jsonb_typeof(${t.selected})='array' AND jsonb_array_length(${t.selected})<=16`),check('map_live_presence_cursor',sql`${t.cursor} IS NULL OR jsonb_typeof(${t.cursor})='object' AND octet_length(${t.cursor}::text)<=256`)]);
