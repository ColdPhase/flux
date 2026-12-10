import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';
import { oneStatementAtATime } from './one-statement-at-a-time.js';

export { schema };
export type { Database, DatabaseHandle, Executor, Transaction } from './handles.js';
export { sql } from 'drizzle-orm';
export type { SQL } from 'drizzle-orm';
export * from './repositories/sessions.js';
export * from './repositories/person-time-zone.js';
export * from './repositories/person-language.js';
export * from './repositories/reset-links.js';
export * from './repositories/person-photos.js';
export * from './repositories/space-icons.js';
export * from './repositories/person-last-active.js';
export * from './repositories/runtime-auth-operations.js';
export * from './repositories/agent-proposals.js';
export * from './repositories/agent-connections.js';
export * from './repositories/agent-tasks.js';
export * from './repositories/personal-run-web-reads.js';
export * from './session-lock.js';
export { oneStatementAtATime } from './one-statement-at-a-time.js';
export { commitWithoutFlush, executePrepared, preparedTemplate, queryPrepared } from './prepared.js';
export { afterDeadlock, isDeadlock } from './deadlock.js';
export * from './repositories/space-ai.js';
export * from './repositories/access.js';
export { workspaceRepository } from './repositories/workspaces.js';
export { workspaceInviteRepository } from './repositories/workspace-invites.js';
export { projectRepository } from './repositories/projects.js';
export { agentRepository } from './repositories/agents.js';
export { accessPorts } from './repositories/access-ports.js';
export * from './repositories/workspace-encryption.js';
export * from './repositories/key-rotation.js';
export * from './sealed-columns.js';
export * from './sealed-search.js';
export * from './sealing.js';
export * from './repositories/agent-reach.js';
export * from './repositories/dm-ai.js';
export * from './repositories/agent-project-objects.js';
export * from './repositories/idp-standing.js';
export * from './repositories/idp-logout.js';
export * from './migrations/ledger.js';
export * from './repositories/ai-price-list.js';
export { readRepeat } from './repeat.js';
export * from './repositories/task-reminders.js';
// Highest numbered file in packages/db/migrations. The API refuses other versions.
export const FLUX_SCHEMA_VERSION = 128;
// pg-boss 12.41.0 declares schema 48. Update this with the pinned package: `node tooling/dist/migrate.js` (./flux up and
// ./flux upgrade) moves an existing queue schema to it, so an install of v0.2.2 (46) gets 47 and 48, two added nullable columns (#1702).
export const PG_BOSS_SCHEMA_VERSION = 48;

// A session left idle inside a transaction for this long is ended by PostgreSQL (#234). Flux never
// waits on anything outside the database inside a transaction, so only an abandoned client hits it.
export const IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;

/**
 * How long a pool waits to hand out a connection, whether queued behind busy clients or opening a new
 * one. 1.5 s by default; `FLUX_DB_CONNECT_TIMEOUT_MS` sets it. The Docker test stack sets 10 s for new
 * connections and short waits while other stacks share the host (#271, docs/development/containers.md).
 */
export const DEFAULT_DB_CONNECT_TIMEOUT_MS = 1500;
export function databaseConnectTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FLUX_DB_CONNECT_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_DB_CONNECT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 100 || value > 60_000) throw new Error('FLUX_DB_CONNECT_TIMEOUT_MS must be an integer from 100 to 60000');
  return value;
}

/**
 * Flux's connections never JIT-compile (#298). Its statements are short reads and writes; when a
 * policy filter inflates a plan's estimate past `jit_above_cost`, compiling took 50–300 ms for
 * statements that execute in a few milliseconds (docs/development/performance-2026-10.md).
 */
export const DATABASE_SESSION_OPTIONS = `-c idle_in_transaction_session_timeout=${IDLE_IN_TRANSACTION_TIMEOUT_MS} -c jit=off`;

/**
 * How long an unused connection stays open. node-postgres closes it after 10 s by default, and the periodic work of an idle
 * Flux (a minute tick, 15 to 30 s sweeps) is slower than that, so every run opened a new PostgreSQL process: 34 per minute
 * with nobody signed in (#862). Longer than the slowest of those periods, so idle work reuses its connection.
 */
export const DATABASE_IDLE_CONNECTION_MS = 120_000;

export function createDatabase(connectionString: string, connectTimeoutMs = databaseConnectTimeoutMs(),
  options: { queryTimeoutMs?: number; max?: number; onError?: (error: Error) => void } = {}) {
  // A client whose BEGIN or ROLLBACK fails is destroyed by the drizzle-orm patch in app/patches (#234). The key
  // rotation's own small pool allows longer statements (whole-table scans, VACUUM, CHECKPOINT; F-030 S2c).
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: connectTimeoutMs, query_timeout: options.queryTimeoutMs ?? 2000,
    idleTimeoutMillis: DATABASE_IDLE_CONNECTION_MS, options: DATABASE_SESSION_OPTIONS, ...(options.max ? { max: options.max } : {}) });
  // A database restart or failover ends every connection with an `error` event (57P01). An EventEmitter with no
  // listener turns that into an uncaught exception that stops the process (#889), so every pool made here has one:
  // an idle connection reports to the pool, which drops it, and the next query opens a new one.
  const report = options.onError ?? ((error: Error) => console.error('Database connection interrupted', error));
  pool.on('error', report);
  // A connection that is checked out has the pool's listener removed; it reports on the client itself, between two
  // queries of a transaction for instance. The query or the COMMIT that follows fails by itself, and this listener only keeps
  // the event from crashing the process. It does not clean up: node-postgres marks the client unusable when the event arrives, and
  // the pool drops such a client when it is released. A client released between a killed statement and that moment goes back to the
  // pool, and the next query on it fails (it rejects, it does not hang) before the pool drops it. Code that holds a client itself
  // and sees it fail passes the error to `release` (`holdingSessionLock` does).
  pool.on('connect', (client) => { client.on('error', () => undefined); oneStatementAtATime(client); });
  const db = drizzle({ client: pool, schema });
  return { pool, db };
}
export * from './repositories/push.js';
export { inviteNoticeRows } from './repositories/invite-notices.js';
export * from './repositories/stream.js';
export * from './repositories/work.js';
export * from './repositories/task-labels.js';
export * from './repositories/task-order.js';
export * from './checklist.js';
export * from './repositories/work-read-keys.js';
export * from './repositories/work-read-visibility.js';
export * from './repositories/work-read-objects.js';
export * from './repositories/work-read-references.js';
export * from './repositories/work-read-summary.js';
export * from './repositories/work-read-associations.js';
export * from './repositories/task-graph.js';
export * from './repositories/task-discussions.js';
export * from './repositories/direct-messages.js';
export * from './repositories/docs.js';
export * from './repositories/doc-live.js';
export * from './repositories/sample.js';
export * from './repositories/fixture-oauth-clients.js';
export * from './repositories/idempotency.js';
export * from './repositories/events.js';
export * from './repositories/artifact-task-associations.js';
export * from './repositories/artifact-use.js';

/** PostgreSQL channel notified (payload: seq) after an event with a workspace commits; wakes stream connections. */
export const EVENTS_CHANNEL = 'flux_events';

export interface NotificationListener {
  close(): Promise<void>;
}

/**
 * Keeps one dedicated connection LISTENing on `channel` and reconnects after errors.
 * Notifications are wake-ups only; callers must re-read the table they describe.
 * `onReconnect` fires after each (re)connection so callers can catch up on anything missed.
 */
export function listen(connectionString: string, channel: string, onNotify: (payload: string) => void, onReconnect: () => void = () => undefined, onError: (error: Error) => void = () => undefined): NotificationListener {
  let current: pg.Client | null = null;
  let closed = false;
  let generation = 0;
  let timer: NodeJS.Timeout | null = null;
  const connect = async () => {
    if (closed) return;
    const next = new pg.Client({ connectionString });
    const attempt = ++generation;
    let lost = false;
    let ready = false;
    current = next; // Fence the attempt before either awaited connect or LISTEN.
    const live = () => !closed && !lost && current === next && generation === attempt;
    const fail = (error: Error) => {
      if (!live()) return;
      lost = true;
      ready = false;
      current = null;
      generation++;
      void next.end().catch(() => undefined);
      if (!closed && !timer) timer = setTimeout(() => { timer = null; void connect(); }, 1000);
      onError(error);
    };
    next.on('notification', (message) => { if (live() && ready && message.channel === channel) onNotify(message.payload ?? ''); });
    next.on('error', fail);
    next.on('end', () => fail(new Error('Notification listener ended')));
    try {
      await next.connect();
      if (!live()) { await next.end().catch(() => undefined); return; }
      await next.query(`LISTEN ${pg.escapeIdentifier(channel)}`);
      if (!live()) { await next.end().catch(() => undefined); return; }
      ready = true;
      onReconnect();
    } catch (error) { fail(error as Error); }
  };
  void connect();
  return {
    async close() {
      closed = true;
      generation++;
      if (timer) clearTimeout(timer);
      timer = null;
      const closing = current;
      current = null;
      await closing?.end().catch(() => undefined);
    },
  };
}
export * from './repositories/returns.js';
export * from './repositories/first-steps.js';
export * from './repositories/sidebar.js';
export * from './repositories/background-connections.js';
export * from './repositories/personal-connections.js';
export * from './repositories/api-key-spend.js';
export * from './repositories/api-key-checks.js';
export * from './background-key-crypto.js';
export * from './repositories/notifications.js';
export * from './repositories/needs-you.js';
export * from './repositories/search.js';
export * from './repositories/search-vectors.js';
export * from './repositories/file-text.js';
export * from './repositories/company-languages.js';
export * from './repositories/handwriting.js';
export * from './repositories/search-index.js';
export * from './repositories/personal-runs.js';
export * from './repositories/personal-run-tokens.js';
export * from './repositories/assistant-changes.js';
export * from './repositories/assistant-removals.js';
export { assistantJobRows } from './repositories/assistant-jobs.js';
export * from './repositories/project-export.js';
export * from './repositories/operations.js';

export * from './repositories/typing.js';
export * from './repositories/run-text.js';
export * from './repositories/reading.js';
export * from './repositories/cowork.js';
export * from './repositories/cowork-references.js';
export * from './repositories/cowork-unit-creation.js';
export * from './repositories/cowork-unit-transitions.js';
export * from './repositories/github.js';
export * from './repositories/agent-execution.js';
export * from './repositories/agent-orientation.js';
export * from './repositories/agent-stops.js';
export * from './repositories/agent-questions.js';
export * from './repositories/agent-playbook.js';

export * from './repositories/live-editing.js';
export * from './editing-transactions.js';


export * from './repositories/files.js';
export * from './repositories/video-copies.js';
export * from './repositories/message-references.js';
export * from './repositories/message-pins.js';
export * from './repositories/doc-comments.js';
export * from './repositories/message-changes.js';
export * from './repositories/task-use.js';
export * from './repositories/artifact-task-associations.js';
export * from './repositories/artifact-use.js';
export * from './repositories/task-targets.js';
export * from './repositories/notification-lifecycle.js';
export * from './repositories/agent-runtime.js';

export { assistantSettingsRows, type AgentSetup, type AgentSetupChanges, type AssistantAuthority } from './repositories/assistant-settings.js';


export { lockAssistantOwner } from './repositories/assistant-lock.js';
