import { PgBoss } from 'pg-boss';
import { assertExactMigrationLedger, createDatabase, FLUX_SCHEMA_VERSION, readAppliedMigrationVersions, readMigrationManifest } from '@flux/db';
import { loadAgentRuntimeConfig } from '@flux/core';
import { startAgentRuntimeReconciler } from './agent-runtime/index.js';
import { registerIdempotencyCleanup } from './jobs/idempotency-cleanup.js';
import { registerSearchChangesCleanup } from './jobs/search-changes-cleanup.js';
import { registerAssistantTick } from './assistant/index.js';
import { registerReminderTick } from './work-reminders/index.js';
import { registerSampleWorker } from './jobs/sample.js';
import { createVapidAuthorizer, registerPushWorker } from './push/index.js';
import { startReadingBoard } from './push/reading.js';
import { registerNotificationEmailWorker, startNotificationGenerator } from './notifications/index.js';
import { personalRunWorkerComposition, registerPersonalRunWorker } from './personal-runs/index.js';
import { workerRuntimeAvailability } from './personal-runs/runtime-standing.js';
import { registerSpaceAiSweep } from './space-ai/index.js';
import { registerApiKeyModelLists } from './ai-keys/model-lists.js';
import { registerPriceList } from './ai-keys/price-list.js';
import { startSearchVectors } from './search-vectors/index.js';
import { startFileText } from './file-text/index.js';
import { startVideoConversion } from './video/index.js';
import { startCompanyLanguages } from './languages/index.js';
import { startWorkspaceEncryption } from './workspace-encryption/index.js';
import { drainBacklogs } from './drain-backlogs.js';
import { guardSealedJobs } from './sealed-jobs.js';
import { startModelGateway } from './model-gateway/index.js';

// The worker's composition root (#82): environment, pool, pg-boss and signals; each job's
// handler lives in its registrar.
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const { pool, db } = createDatabase(connectionString);
assertExactMigrationLedger(await readMigrationManifest('packages/db/migrations', FLUX_SCHEMA_VERSION), await readAppliedMigrationVersions(pool));
// Idle polling (#862, #850): every queue is created with `notify` (tooling/migrate.ts), so a job wakes its worker over LISTEN/NOTIFY and a worker
// polls only as a backstop for delayed jobs and retries (60 s, set in drain-backlogs.ts). The scheduler's cron worker looks every 15 s (a schedule
// fires up to about 30 s late), and Flux uses no job flows, so pg-boss's flow resolver looks every two minutes. The LISTEN connection is checked
// once a minute (a silently dropped connection is noticed up to a minute later) and the queue settings are re-read every five. pg-boss's monitor
// stays at its 60 s: it also fails the jobs of a worker that stopped heartbeating, which is how a crashed worker's schedules are recovered. The
// instance registry (who is running, shown by getInstances) is beaten every five minutes, not every half minute.
const boss = new PgBoss({ connectionString, migrate: false, useListenNotify: true, notifyHeartbeatIntervalMs: 60_000,
  cronWorkerIntervalSeconds: 15, flowIntervalSeconds: 120, queueCacheIntervalSeconds: 300, instanceHeartbeatSeconds: 300 });
boss.on('error', (error) => console.error(error));
await boss.start();
// A woken worker keeps fetching until its queue is empty (one NOTIFY per transaction would otherwise leave a backlog to the 30 s backstop).
drainBacklogs(boss);
// F-030 Error paths: a failing job of an encrypted workspace stores and logs only the redacted error.
guardSealedJobs(boss, db, { injectFailures: !!process.env.FLUX_FIXTURE_TOKEN && process.env.FLUX_TEST_FAILURE_INJECTION === 'true' });
await registerSampleWorker(boss, db, process.env.HOSTNAME ?? 'worker');
// Who is looking at what, so a message on a person's screen is not pushed to their phone (#1643).
const reading = startReadingBoard(connectionString);
await registerPushWorker(boss, db, createVapidAuthorizer(), process.env, (userId, source) => reading.board.reading(userId, source));
// Notifications from committed events and their email (#116).
const email = await registerNotificationEmailWorker(boss, db);
const generator = startNotificationGenerator({ db, boss, connectionString, emailAvailable: email.available });
// Personal assistant runs (#68): the payload is a run id; every step rechecks the owner.
const agentRuntimeConfig = loadAgentRuntimeConfig(process.env);
const personalRuns = personalRunWorkerComposition(process.env, db, agentRuntimeConfig);
if (personalRuns.mode !== 'production') console.warn(JSON.stringify({ warning: 'TEST ONLY: personal runs use fixture connections and a mock provider', mode: personalRuns.mode }));
// The model gateway (#1441): API-key runs in the runtime reach their provider through the worker, which alone opens keys. Started first:
// the runs of pi (FLUX_AGENT_RUNTIME=pi) get their model tokens from it.
const modelGateway = await startModelGateway({ db, composition: personalRuns, runtime: agentRuntimeConfig, env: process.env });
const personalRunRecovery = await registerPersonalRunWorker(boss, db, { ...personalRuns, gateway: modelGateway.gateway });
// The owner's schedules (F-027 A8): the same personal-run path, one tick a minute.
const assistantRuns = { connections: personalRuns.connections, providerEnabled: personalRuns.compute.enabled,
  runtime: workerRuntimeAvailability(agentRuntimeConfig, db) };
await registerAssistantTick(boss, db, assistantRuns);
// People's own reminders on tasks (#1697): one tick a minute fires what is due.
await registerReminderTick(boss, db);
await registerIdempotencyCleanup(boss, db);
await registerSearchChangesCleanup(boss, db);
await registerSpaceAiSweep(boss, db);
// An API key's models, read with the key by the only process that opens one (#1218).
await registerApiKeyModelLists(boss, db);
// Flux's model prices, fetched every day from a maintained public list (#1465).
await registerPriceList(boss, db);
// Optional local embeddings (F-042, #1294): off unless FLUX_EMBEDDINGS_URL is set; woken by NOTIFY, no polling.
const searchVectors = await startSearchVectors({ db, connectionString });
// What is inside the files people send (C-63, #1382): read in a sandboxed child process, woken by NOTIFY, no polling. With the owner's chosen key (C-91, #1580)
// it also sends the pictures OCR could not read to that key's model, through the same provider adapters and key resolver as personal runs.
const fileText = await startFileText({ db, connectionString, handwriting: { compute: personalRuns.compute, connections: personalRuns.connections } });
// C-96 (#1761): sent videos are converted into one copy every supported browser plays, one at a time, at the lowest priority.
const videos = await startVideoConversion({ db, connectionString });
// C-84 (#1586): the search index and OCR's packs follow the company's languages.
const companyLanguages = await startCompanyLanguages({ db, connectionString });
// Encrypted workspaces (F-030): the keyring heartbeat and the resume job sent with every unlock.
const encryption = await startWorkspaceEncryption(boss, db, process.env, email.available);
// The `runtime` transport (F-022 T3): reconciles slot bindings at start and periodically; off by default.
const agentRuntime = startAgentRuntimeReconciler({ config: agentRuntimeConfig, db, pool, env: process.env, startNext: personalRunRecovery.startNextRequests });
console.log('Flux worker ready');
const stop = async () => { await reading.stop(); await modelGateway.stop(); await searchVectors.stop(); await fileText.stop(); await videos.stop(); await companyLanguages.stop(); encryption.stop(); await agentRuntime.stop(); await personalRunRecovery.stop(); await generator.stop(); await boss.stop(); email.close(); await pool.end(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
