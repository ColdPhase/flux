import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request, createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import Fastify from 'fastify';
import { accessPorts, createDatabase, EditingTransactionError } from '@flux/db';
import { createProject, createWorkspace } from '@flux/core';
import type { Doc } from '@flux/contracts';
import { registerIdentity, loadIdentityConfig } from '../../apps/server/src/identity/index.js';
import { docRoutes } from '../../apps/server/src/docs/routes.js';
import { editingRoutes } from '../../apps/server/src/editing/routes.js';
import { wikiAuthority } from '../../apps/server/src/editing/authority.js';
import { editingHTTPLifetime } from '../../apps/server/src/editing/http-lifetime.js';
import { apiEditingOutputBudget, EditingOutputBudget } from '../../apps/server/src/editing/output.js';
import { Browser } from './support/http.js';
import { expectStatus } from './support/people.js';
import { connectionString } from './support/db.js';

const preparationBytes = 24 * 1024 * 1024;
function signal() {
  let resolve = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function finite<T>(work: Promise<T>, label: string, ms = 3000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); })]); }
  finally { if (timer) clearTimeout(timer); }
}
async function observed(predicate: () => boolean | Promise<boolean>, label: string, ms = 1000) {
  const deadline = Date.now() + ms;
  while (!await predicate()) {
    assert.ok(Date.now() < deadline, label);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
interface Capture {
  close: ReturnType<typeof signal>; finish: ReturnType<typeof signal>; settled: ReturnType<typeof signal>;
  closes: number; finishes: number; workSettled: boolean; error: unknown; raw?: ServerResponse;
  serializations: number; serializationsAfterTerminal: number; sends: number; sendsAfterTerminal: number;
  writeHeads: number; writeHeadsAfterTerminal: number; writes: number; writesAfterTerminal: number; ends: number; endsAfterTerminal: number;
}
function capture(): Capture { return { close: signal(), finish: signal(), settled: signal(), closes: 0, finishes: 0, workSettled: false, error: null, serializations: 0, serializationsAfterTerminal: 0, sends: 0, sendsAfterTerminal: 0, writeHeads: 0, writeHeadsAfterTerminal: 0, writes: 0, writesAfterTerminal: 0, ends: 0, endsAfterTerminal: 0 }; }

/** Public PG query interposition ONLY: the real COMMIT completes before its response
 * is withheld/lost. No policy, native use case, SQL work or HTTP response is faked. */
async function fixture() {
  const database = createDatabase(connectionString);
  let remaining = 0, lost = false;
  let reached = signal(), release = signal();
  const failure = new Error('fixture: response lost AFTER actual PostgreSQL COMMIT');
  database.pool.on('connect', client => {
    const query = client.query;
    client.query = function (...args: unknown[]) {
      const statement = args[0];
      const text = typeof statement === 'string' ? statement : statement && typeof statement === 'object' && 'text' in statement ? statement.text : null;
      if (remaining && typeof text === 'string' && /^\s*commit\s*$/i.test(text)) {
        if (--remaining === 0) {
          return Promise.resolve(Reflect.apply(query, client, args)).then(async result => {
            reached.resolve(); await release.promise;
            if (lost) throw failure;
            return result;
          });
        }
      }
      return Reflect.apply(query, client, args);
    } as typeof client.query;
  });
  let handoffHeld = false, handoffReached = signal(), handoffRelease = signal();
  const beforeHandoff = async () => {
    if(!handoffHeld)return;handoffHeld = false;handoffReached.resolve();await handoffRelease.promise;
  };
  const app = Fastify(); const captures = new Map<string, Capture>();
  app.addHook('onRequest', async (incoming, reply) => {
    const id = incoming.headers['x-lifetime-fixture']; const current = typeof id === 'string' ? captures.get(id) : undefined;
    if (!current) return;
    current.raw = reply.raw;
    // Observe public write methods without replacing their result or transport.
    // No response body is retained by these primitive, bounded counters.
    const writeHead=reply.raw.writeHead, write=reply.raw.write, end=reply.raw.end;
    reply.raw.writeHead=function(this: ServerResponse,...args: unknown[]) {current.writeHeads++;if(current.closes||current.finishes)current.writeHeadsAfterTerminal++;return Reflect.apply(writeHead,this,args);} as typeof writeHead;
    reply.raw.write=function(this: ServerResponse,...args: unknown[]) {current.writes++;if(current.closes||current.finishes)current.writesAfterTerminal++;return Reflect.apply(write,this,args);} as typeof write;
    reply.raw.end=function(this: ServerResponse,...args: unknown[]) {current.ends++;if(current.closes||current.finishes)current.endsAfterTerminal++;return Reflect.apply(end,this,args);} as typeof end;
    reply.raw.on('close', () => { current.closes++; current.close.resolve(); });
    reply.raw.on('finish', () => { current.finishes++; current.finish.resolve(); });
  });
  app.addHook('preSerialization', async (incoming, _reply, payload) => {
    const id=incoming.headers['x-lifetime-fixture'];const current=typeof id==='string'?captures.get(id):undefined;
    if(current){current.serializations++;if(current.closes||current.finishes)current.serializationsAfterTerminal++;}
    return payload;
  });
  app.addHook('onSend', async (incoming, _reply, payload) => {
    const id=incoming.headers['x-lifetime-fixture'];const current=typeof id==='string'?captures.get(id):undefined;
    if(current){current.sends++;if(current.closes||current.finishes)current.sendsAfterTerminal++;}
    return payload;
  });
  app.addHook('onRoute', options => {
    const original = options.handler;
    options.handler = async function (incoming, reply) {
      const id = incoming.headers['x-lifetime-fixture']; const current = typeof id === 'string' ? captures.get(id) : undefined;
      try { return await original.call(this, incoming, reply); }
      catch (error) { if (current) current.error = error; throw error; }
      finally { if (current) { current.workSettled = true; current.settled.resolve(); } }
    };
  });
  const origin = 'http://127.0.0.1';
  // In-process instances share the API container's secret: the database's JWKS private key is
  // encrypted with it, so a fresh random secret cannot sign up (compose.test.yaml).
  const config = loadIdentityConfig({ FLUX_PUBLIC_ORIGIN: origin, FLUX_AUTH_SECRET: process.env.FLUX_AUTH_SECRET ?? randomBytes(32).toString('hex'), FLUX_AUTH_RATE_LIMIT: 'false' });
  const identity = registerIdentity(app, { db: database.db, config, mailer: null, openSignUp: true });
  const wiki = wikiAuthority(database, undefined, { beforeHandoff, outputBudget: apiEditingOutputBudget });
  await app.register(docRoutes, { db: database.db, sessions: identity });
  await app.register(editingRoutes, { sessions: identity, authority: wiki, outputBudget: apiEditingOutputBudget });
  const base = await app.listen({ host: '127.0.0.1', port: 0 }); const browser = new Browser(base, origin);
  // A failed setup releases what it opened, so the file's process can still exit and report.
  try {
    expectStatus(await browser.request('POST', '/api/auth/sign-up/email', { body: { name: 'Actual HTTP lifetime', email: `http-lifetime-${randomUUID()}@example.test`, password: 'actual public lifetime fixture password' } }), 200);
    const me = expectStatus(await browser.request('GET', '/api/v1/me'), 200) as { user: { id: string } };
    // Setup uses the actual authorized core/domain transaction; the tested page's
    // commands and all sessions/origin checks use real public HTTP routes.
    const principal = { kind: 'human' as const, id: me.user.id };
    const workspace = await createWorkspace(principal, { name: 'HTTP lifetime workspace' }, database.db, accessPorts);
    const project = await createProject(principal, workspace.id, { name: 'Current lifetime policy', visibility: 'restricted' }, database.db, accessPorts);
    const doc = expectStatus(await browser.request('POST', `/api/v1/projects/${project.id}/docs`, { body: { title: 'Protected wiki response', body: 'Actual saved original' } }), 201) as Doc;
    await observed(() => apiEditingOutputBudget.bytes === 0 && wiki.sqlActive === 0, 'Setup response and actual SQL continuations must settle');
    return {
      database, app, wiki, browser, base, origin, workspace, project, doc, actorId: me.user.id,
      watch(id = randomUUID()) { assert.ok(captures.size < 16); const value = capture(); captures.set(id, value); return { id, value }; },
      arm(commits: number, lose = false) { assert.equal(remaining, 0); remaining = commits; lost = lose; reached = signal(); release = signal(); return { reached: reached.promise, release: release.resolve, failure }; },
      pauseHandoff() { handoffHeld = true;handoffReached = signal();handoffRelease = signal();return { reached: handoffReached.promise,release: handoffRelease.resolve }; },
      async close() { release.resolve();handoffRelease.resolve(); await wiki.close(); await app.close(); await database.pool.end(); },
    };
  } catch (error) {
    await wiki.close(); await app.close(); await database.pool.end();
    throw error;
  }
}


function client(f: Awaited<ReturnType<typeof fixture>>, method: string, path: string, marker: string, body?: unknown, extra: Record<string, string> = {}) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const req = request(new URL(path, f.base), { method, agent: false, headers: { cookie: f.browser.cookieHeader(), origin: f.origin, 'x-lifetime-fixture': marker,
    ...extra, ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }) } });
  const complete = new Promise<{ status: number; text: string; replayed: string | string[] | undefined }>((resolve, reject) => {
    req.once('error', reject);
    req.once('response', response => {
      const chunks: Buffer[] = []; let bytes = 0;
      response.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 8 * 1024 * 1024) { req.destroy(new Error('Finite HTTP fixture output exceeded')); return; } chunks.push(chunk); });
      response.once('error', reject); response.once('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), replayed: response.headers['idempotent-replayed'] }));
    });
  });
  // Every rejection is observed immediately, including a deliberate real client abort.
  void complete.catch(() => {}); req.end(text);
  return { req, complete };
}

// A live map was the other kind of the next two tests until C-75 (#1688) removed the map.
test('actual wiki HTTP finish keeps source/wire charged through protected SQL settlement', { timeout: 15_000 }, async () => {
  const f = await fixture(); const watch = f.watch(); const boundary = f.arm(2);
  const path = `/api/v1/docs/${f.doc.id}/live`;
  const pending = client(f, 'GET', path, watch.id);
  try {
    await finite(boundary.reached, 'Actual protected response COMMIT must reach the finite boundary');
    const response = await finite(pending.complete, 'Actual protected HTTP response must finish'); assert.equal(response.status, 200);
    await finite(watch.value.finish.promise, 'Actual protected finish must be observed'); assert.equal(watch.value.workSettled, false);
    assert.ok(apiEditingOutputBudget.bytes > 0, 'Response/source ownership cannot disappear before the actual SQL return');
    assert.equal(f.wiki.sqlActive, 1); assert.equal((JSON.parse(response.text) as { body: string }).body, f.doc.body);
    boundary.release(); await finite(watch.value.settled.promise, 'Actual protected handler continuation must settle');
    assert.equal(apiEditingOutputBudget.bytes, 0); assert.equal(f.wiki.sqlActive, 0);
  } finally { boundary.release(); pending.req.destroy(); await pending.complete.catch(() => {}); await f.close(); }
});

test('actual wiki client close before its held protected SQL handoff releases after real route settlement', { timeout: 15_000 }, async () => {
  const f = await fixture(); const watch = f.watch(); const boundary = f.pauseHandoff();
  const path = `/api/v1/docs/${f.doc.id}/live`;
  const pending = client(f, 'GET', path, watch.id);
  try {
    // Explicit beforeHandoff boundary interposition: actual production SQL has read
    // and locked current authority; the synchronous handoff has not happened yet.
    await finite(boundary.reached, 'Actual protected SQL action must reach its held pre-handoff boundary');
    assert.equal(watch.value.workSettled, false);assert.ok(apiEditingOutputBudget.bytes > 0);
    const retained = apiEditingOutputBudget.bytes;
    pending.req.destroy();await finite(watch.value.close.promise, 'Actual client close must precede handoff');
    assert.equal(watch.value.finishes, 0);assert.equal(watch.value.closes, 1);
    assert.equal(apiEditingOutputBudget.bytes, retained, 'Early actual close must retain all SQL-held source/context');
    boundary.release();await finite(watch.value.settled.promise, 'Actual protected route must settle without another response event');
    assert.equal(apiEditingOutputBudget.bytes, 0);assert.equal(watch.value.closes, 1);assert.equal(watch.value.finishes, 0);
    assert.equal(f.wiki.sqlActive, 0);
    const healthy = expectStatus(await f.browser.request('GET', path), 200) as { body?: string; resourceId: string };
    assert.equal(healthy.resourceId, f.doc.id);assert.equal(healthy.body, f.doc.body);
    await observed(() => apiEditingOutputBudget.bytes === 0 && f.wiki.sqlActive === 0, 'A fresh current-rights response must still settle');
  } finally { boundary.release();pending.req.destroy();await pending.complete.catch(() => {});await f.close(); }
});

test('actual protected COMMIT-response loss preserves unknown classification and retires only after HTTP plus SQL settlement', { timeout: 15_000 }, async () => {
  const f = await fixture(); const watch = f.watch(); const boundary = f.arm(2, true);
  const pending = client(f, 'GET', `/api/v1/docs/${f.doc.id}/live`, watch.id);
  try {
    await finite(boundary.reached, 'Actual read COMMIT must execute before losing its response');
    const response = await finite(pending.complete, 'Already authorized current read was handed before the lost response'); assert.equal(response.status, 200);
    assert.equal((JSON.parse(response.text) as { body: string }).body, f.doc.body);
    assert.equal(watch.value.workSettled, false); assert.ok(apiEditingOutputBudget.bytes >= preparationBytes);
    boundary.release(); await finite(watch.value.settled.promise, 'Unknown actual transaction route must settle');
    assert.ok(watch.value.error instanceof EditingTransactionError); assert.equal(watch.value.error.outcome, 'unknown'); assert.equal(watch.value.error.cause, boundary.failure);
    assert.equal(apiEditingOutputBudget.bytes, 0); assert.equal(f.wiki.sqlActive, 0);
    assert.equal((expectStatus(await f.browser.request('GET', `/api/v1/docs/${f.doc.id}`), 200) as Doc).body, f.doc.body);
  } finally { boundary.release(); pending.req.destroy(); await pending.complete.catch(() => {}); await f.close(); }
});

test('pinned actual ServerResponse close before owner construction is terminal evidence; late retainer joins need no new event', { timeout: 5000 }, async () => {
  const budget = new EditingOutputBudget(); const closed = signal(); let raw: ServerResponse | undefined; let closes = 0;
  const server = createServer((_request, response) => { raw = response; response.once('close', () => { closes++; closed.resolve(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); assert.ok(address && typeof address !== 'string');
  const req = request({ host: '127.0.0.1', port: address.port, agent: false }); req.on('error', () => {}); req.end();
  try {
    await observed(() => !!raw, 'Real server response must be created'); req.destroy(); await finite(closed.promise, 'Real server response must close');
    assert.ok(raw); assert.equal('closed' in raw && raw.closed, true, 'Pinned public HTTP getter must match the actual already emitted close');
    const lifetime = editingHTTPLifetime(raw, budget); const release = budget.reserve(8192); lifetime.retain(release);
    assert.equal(lifetime.canSend, false); assert.ok(budget.bytes >= 8192); lifetime.settled(); lifetime.settled(); assert.equal(budget.bytes, 0); assert.equal(closes, 1);
  } finally { req.destroy(); server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
