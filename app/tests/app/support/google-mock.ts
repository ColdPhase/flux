import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';
import { bodyShape, queryKeys, type GoogleShape } from './google-shapes.js';

/**
 * TEST ONLY (C-82, #1645): an emulation of the Google services the REAL pinned Antigravity (`agy` 1.5.26) uses on a Google sign-in, served by
 * the `googlemock` service of scripts/check_cli_runtime_antigravity.sh. Nobody has signed in to a real Google account for it: every endpoint
 * and shape here was read from the shipped binary and the open-source Gemini CLI (docs/product/research/antigravity-2026-12.md §6, built
 * 2026-12-08), and `google-endpoints.json` beside this file lists them; the drift check fails when the pinned binary names others.
 *
 * It answers HTTPS on :443 under the Google host names the runtime's test network gives it (Docker aliases), with a certificate of a per-run
 * test CA that only the test runtime's wrapper trusts (`SSL_CERT_FILE`, app/tests/cli-runtime/wrap.c). It is never a model: a test sets what
 * "the model" does next and asserts Flux's side effects.
 *
 *   oauth2.googleapis.com     POST /token (authorization_code, refresh_token), POST /revoke
 *   www.googleapis.com        GET /oauth2/v2/userinfo
 *   (daily-)cloudcode-pa.googleapis.com  POST /v1internal:<method>: loadCodeAssist, onboardUser, fetchUserInfo, fetchAdminControls,
 *                             listExperiments, fetchAvailableModels, retrieveUserQuotaSummary, streamGenerateContent, writeTrajectoryAcls…
 *   Control (plain HTTP :8099, the test network only): POST /__google/set { scenario, steps, accessLifetimeSeconds, experiments },
 *   POST /__google/code (a sign-in code for the next exchange), GET /__google/journal, GET /__google/shapes (each exchange's shape, no
 *   value: what scripts/compare_google_shapes.py compares with a real sign-in), POST /__google/reset, GET /__health
 *
 * Scenarios: `ok`; `quota` (every model request 429 RESOURCE_EXHAUSTED, the quota summary at 0); `ineligible` (loadCodeAssist names no
 * allowed tier, only an ineligible one); `revoked` (the refresh token and every access token refused); `badcode` (the code exchange
 * refused); `down` (the Code Assist hosts drop every connection); `fresh` (an account without a tier: onboarding first).
 */

type Json = Record<string, unknown>;
export type GoogleScenario = 'ok' | 'quota' | 'ineligible' | 'revoked' | 'badcode' | 'down' | 'fresh';
export type GoogleStep =
  | { tool: string; args: Json }
  | { own: { name: string; input: Json } }
  | { text: string }
  | { error: { status: number; body: Json } };
export interface GoogleJournalEntry {
  n: number; at: number; host: string; method: string; path: string;
  /** `token_code`, `token_refresh`, `revoke`, `userinfo`, the `v1internal` method's name, `telemetry` or `not_found`. */
  kind: string;
  /** The bearer the request carried, or the token a grant sent: what the no-secret step looks for in Flux's database and logs. */
  credential: string | null;
  agent?: string;
  /** A model request: its `requestType`, the functions it offered, the text of each function response so far, and the step it got. */
  requestType?: string; tools?: string[]; results?: string[]; step?: number;
  /** The top-level keys of a JSON body (and of its `request`), for the shape comparison; never values. */
  keys?: string[];
  /** The exchange's shape (key paths and types, never values), for the comparison with a real sign-in. */
  shape?: GoogleShape;
  detail?: Json;
}

const MODEL = 'gemini-4-neon-medium';
const EMAIL = 'plan-person@example.test';
const state = {
  scenario: 'ok' as GoogleScenario,
  steps: [] as GoogleStep[],
  cursor: 0,
  journal: [] as GoogleJournalEntry[],
  codes: new Set<string>(),
  refresh: new Set<string>(),
  access: new Map<string, number>(),
  accessLifetimeSeconds: 3600,
  onboarded: false,
  experiments: [{ name: 'enable-customization-kind-agent', boolValue: true }, { name: 'enable-customization-kind-mcp', boolValue: true }] as Json[],
};
let counter = 0;

/** The exchange being answered, so the answer's shape joins the entry its handler recorded. */
const exchange = new AsyncLocalStorage<{ entry?: GoogleJournalEntry }>();
function record(entry: Omit<GoogleJournalEntry, 'n' | 'at'>) {
  const full = { n: ++counter, at: Date.now(), ...entry };
  state.journal.push(full);
  const current = exchange.getStore();
  if (current) current.entry = full;
}
function json(response: http.ServerResponse, status: number, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { 'content-type': 'application/json; charset=UTF-8', 'content-length': String(bytes.length) });
  response.end(bytes);
}
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** An ID token nobody signed: the CLI reads its e-mail claim (observed); a real one is RS256-signed by Google. */
const idToken = () => { const now = Math.floor(Date.now() / 1000); return `${b64({ alg: 'RS256', kid: 'mock', typ: 'JWT' })}.${b64({ iss: 'https://accounts.google.com', aud: 'mock-client', sub: '100000000000000000001', email: EMAIL, email_verified: true, iat: now, exp: now + 3600 })}.bW9jaw`; };
function issueAccess(lifetime: number) {
  const token = `ya29.mock-${randomBytes(12).toString('hex')}`;
  state.access.set(token, Date.now() + lifetime * 1000);
  return token;
}
const bearer = (request: http.IncomingMessage) => (String(request.headers.authorization ?? '').replace(/^Bearer /, '') || null);
const keysOf = (body: unknown): string[] => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const top = Object.keys(body).sort();
  const inner = (body as Json).request;
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? [...top, ...Object.keys(inner).sort().map((key) => `request.${key}`)] : top;
};

function oauth(request: http.IncomingMessage, response: http.ServerResponse, path: string, raw: string) {
  const form = Object.fromEntries(new URLSearchParams(raw));
  const agent = String(request.headers['user-agent'] ?? '');
  if (path === '/token' && form.grant_type === 'authorization_code') {
    const known = state.codes.delete(String(form.code ?? ''));
    record({ host: 'oauth2.googleapis.com', method: 'POST', path, kind: 'token_code', credential: null, agent,
      keys: Object.keys(form).sort(), detail: { known, pkce: typeof form.code_verifier === 'string', redirect: form.redirect_uri ?? null } });
    if (!known || state.scenario === 'badcode') return json(response, 400, { error: 'invalid_grant', error_description: 'Malformed auth code.' });
    const refresh = `1//mock-${randomBytes(12).toString('hex')}`;
    state.refresh.add(refresh);
    return json(response, 200, { access_token: issueAccess(state.accessLifetimeSeconds), expires_in: state.accessLifetimeSeconds, refresh_token: refresh,
      scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile openid',
      token_type: 'Bearer', id_token: idToken() });
  }
  if (path === '/token' && form.grant_type === 'refresh_token') {
    const known = state.scenario !== 'revoked' && state.refresh.has(String(form.refresh_token ?? ''));
    record({ host: 'oauth2.googleapis.com', method: 'POST', path, kind: 'token_refresh', credential: String(form.refresh_token ?? '') || null, agent,
      keys: Object.keys(form).sort(), detail: { known } });
    if (!known) return json(response, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
    return json(response, 200, { access_token: issueAccess(3600), expires_in: 3599, scope: 'openid', token_type: 'Bearer', id_token: idToken() });
  }
  if (path === '/revoke') {
    const token = String(form.token ?? new URL(request.url ?? '/', 'https://x').searchParams.get('token') ?? '');
    state.refresh.delete(token); state.access.delete(token);
    record({ host: 'oauth2.googleapis.com', method: request.method ?? '', path, kind: 'revoke', credential: token || null, agent });
    return json(response, 200, {});
  }
  record({ host: 'oauth2.googleapis.com', method: request.method ?? '', path, kind: 'not_found', credential: null, agent });
  return json(response, 400, { error: 'unsupported_grant_type' });
}

/** Whether a Code Assist request carries a live access token; a refused one gets Google's 401. */
function authorised(token: string | null): boolean {
  if (!token || state.scenario === 'revoked') return false;
  const until = state.access.get(token);
  return until !== undefined && until > Date.now();
}

/** `{SCRATCH}` in a step's arguments: the run's working directory, as `agy` itself tells the model (its file tools take absolute paths only). */
function withScratch(value: unknown, scratch: string | null): unknown {
  if (typeof value === 'string') return scratch ? value.replaceAll('{SCRATCH}', scratch) : value;
  if (Array.isArray(value)) return value.map((item) => withScratch(item, scratch));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, withScratch(inner, scratch)]));
  return value;
}

function functionCall(step: GoogleStep): Json {
  const id = `mock-call-${counter}`;
  if ('tool' in step) return { functionCall: { id, name: 'call_mcp_tool', args: { ServerName: 'flux', ToolName: step.tool, Arguments: step.args } } };
  if ('own' in step) return { functionCall: { id, name: step.own.name, args: step.own.input } };
  return { text: 'text' in step ? step.text : 'Done.' };
}

function generate(request: http.IncomingMessage, response: http.ServerResponse, host: string, path: string, body: Json) {
  const inner = (body.request && typeof body.request === 'object' ? body.request : {}) as Json;
  const tools = ((Array.isArray(inner.tools) ? inner.tools : []) as Json[]).flatMap((group) => (Array.isArray(group.functionDeclarations) ? group.functionDeclarations : []) as Json[])
    .map((declaration) => String(declaration.name ?? '')).sort();
  const results: string[] = [];
  for (const content of (Array.isArray(inner.contents) ? inner.contents : []) as Json[])
    for (const part of (Array.isArray(content.parts) ? content.parts : []) as Json[]) {
      const answer = part.functionResponse as Json | undefined;
      if (answer) results.push(JSON.stringify(answer.response ?? null));
    }
  const requestType = String(body.requestType ?? '');
  const main = requestType === 'agent' || requestType === 'custom_agent';
  const index = main ? state.cursor++ : -1;
  const scratch = /\/scratch\/[0-9a-f-]{36}/.exec(JSON.stringify(inner.contents ?? null))?.[0] ?? null;
  const step = withScratch(main ? state.steps[index] ?? { text: 'Done.' } : { text: 'ok' }, scratch) as GoogleStep;
  record({ host, method: 'POST', path, kind: path.slice('/v1internal:'.length), credential: bearer(request), agent: String(request.headers['user-agent'] ?? ''),
    requestType, tools, results, ...(main ? { step: index } : {}), keys: keysOf(body), detail: { model: body.model ?? null } });
  if (state.scenario === 'quota') {
    return json(response, 429, { error: { code: 429, message: 'You have exhausted your capacity on this model. Your quota will reset after 2h0m0s.', status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXHAUSTED', domain: 'cloudcode-pa.googleapis.com',
        metadata: { quotaResetDelay: '2h0m0s', quotaResetTimeStamp: quotaReset(), model: MODEL } }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7200s' }] } });
  }
  if ('error' in step) return json(response, step.error.status, step.error.body);
  const answer = { response: { candidates: [{ content: { role: 'model', parts: [functionCall(step)] }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 12, totalTokenCount: 37 }, modelVersion: MODEL }, traceId: `mock-trace-${counter}` };
  if (!path.endsWith(':streamGenerateContent')) return json(response, 200, answer);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
}

const quotaReset = () => new Date(Math.ceil((Date.now() + 2 * 3600_000) / 60_000) * 60_000).toISOString();

function codeAssist(request: http.IncomingMessage, response: http.ServerResponse, host: string, path: string, body: unknown) {
  const method = path.slice('/v1internal:'.length);
  const fields = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Json;
  if (!authorised(bearer(request))) {
    record({ host, method: request.method ?? '', path, kind: method, credential: bearer(request), keys: keysOf(body), detail: { refused: true } });
    return json(response, 401, { error: { code: 401, message: 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.', status: 'UNAUTHENTICATED' } });
  }
  if (method === 'streamGenerateContent' || method === 'generateContent') return generate(request, response, host, path, fields);
  record({ host, method: request.method ?? '', path, kind: method, credential: bearer(request), agent: String(request.headers['user-agent'] ?? ''), keys: keysOf(body) });
  switch (method) {
    case 'loadCodeAssist':
      if (state.scenario === 'ineligible') return json(response, 200, { allowedTiers: [], ineligibleTiers: [{ reasonCode: 'INELIGIBLE_ACCOUNT', reasonMessage: 'This account is not eligible for Antigravity.', tierId: 'free-tier', tierName: 'Antigravity' }] });
      if (state.scenario === 'fresh' && !state.onboarded) return json(response, 200, { allowedTiers: [{ id: 'free-tier', name: 'Antigravity', isDefault: true, userDefinedCloudaicompanionProject: false }] });
      return json(response, 200, { currentTier: { id: 'standard-tier', name: 'Gemini Code Assist', userDefinedCloudaicompanionProject: false },
        allowedTiers: [{ id: 'standard-tier', name: 'Gemini Code Assist', isDefault: true }], cloudaicompanionProject: 'mock-project-123' });
    case 'onboardUser':
      state.onboarded = true;
      return json(response, 200, { name: 'operations/mock-onboard', done: true, response: { '@type': 'type.googleapis.com/google.internal.cloud.code.v1internal.OnboardUserResponse',
        cloudaicompanionProject: { id: 'mock-project-123', name: 'mock-project-123' } } });
    case 'listExperiments': return json(response, 200, { flags: state.experiments });
    case 'fetchAdminControls': return json(response, 200, {});
    case 'fetchUserInfo': return json(response, 200, { email: EMAIL });
    case 'retrieveUserQuotaSummary': {
      const out = state.scenario === 'quota';
      return json(response, 200, { groups: [{ displayName: 'Gemini models', description: 'Agent requests', buckets: [
        { bucketId: 'gemini-5h', displayName: 'Five-hour limit', remainingFraction: out ? 0 : 0.8, resetTime: quotaReset() },
        { bucketId: 'gemini-weekly', displayName: 'Weekly limit', remainingFraction: out ? 0.4 : 0.95, resetTime: new Date(Date.now() + 5 * 86_400_000).toISOString() }] }] });
    }
    case 'fetchAvailableModels':
      return json(response, 200, { models: { [MODEL]: { displayName: 'Gemini 4 Neon (Medium)', model: 'MODEL_PLACEHOLDER_M26', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        modelProvider: 'MODEL_PROVIDER_GOOGLE', supportsThinking: true, maxTokens: 1_000_000, maxOutputTokens: 65_536, recommended: true } },
        defaultAgentModelId: MODEL, agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: [MODEL] }] }] });
    default: return json(response, 200, {});
  }
}

async function read(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const bytes = Buffer.concat(chunks);
  const encoding = String(request.headers['content-encoding'] ?? '').toLowerCase();
  try { return (encoding === 'gzip' ? zlib.gunzipSync(bytes) : bytes).toString('utf8'); } catch { return ''; }
}

const tls = process.env.FLUX_GOOGLE_TLS ?? '/tmp/g';
const google = https.createServer({ cert: readFileSync(`${tls}/server.pem`), key: readFileSync(`${tls}/server.key`), ALPNProtocols: ['http/1.1'] }, (request, response) => {
  const current: { entry?: GoogleJournalEntry } = {};
  void exchange.run(current, async () => {
    const host = String(request.headers.host ?? '').replace(/:443$/, '');
    const url = new URL(request.url ?? '/', `https://${host}`);
    const raw = await read(request);
    const end = response.end as (...args: unknown[]) => http.ServerResponse;
    response.end = function (this: http.ServerResponse, ...args: unknown[]) {
      const chunk = args[0];
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
      if (current.entry) current.entry.shape = { host, method: request.method ?? '', path: url.pathname, query: queryKeys(url.search), status: response.statusCode,
        sent: bodyShape(raw, String(request.headers['content-type'] ?? '')), returned: bodyShape(text, String(response.getHeader('content-type') ?? '')) };
      return end.apply(this, args);
    } as unknown as typeof response.end;
    if (/cloudcode-pa\.googleapis\.com$/.test(host) && state.scenario === 'down') {
      record({ host, method: request.method ?? '', path: url.pathname, kind: 'dropped', credential: bearer(request) });
      request.socket.destroy();
      return;
    }
    let body: unknown;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    if (host === 'oauth2.googleapis.com') return oauth(request, response, url.pathname, raw);
    if (host === 'www.googleapis.com' && url.pathname === '/oauth2/v2/userinfo') {
      record({ host, method: 'GET', path: url.pathname, kind: 'userinfo', credential: bearer(request) });
      if (!authorised(bearer(request))) return json(response, 401, { error: { code: 401, status: 'UNAUTHENTICATED' } });
      return json(response, 200, { id: '100000000000000000001', email: EMAIL, verified_email: true, name: 'Plan Person', picture: '' });
    }
    if (/cloudcode-pa\.googleapis\.com$/.test(host) && url.pathname.startsWith('/v1internal:')) return codeAssist(request, response, host, url.pathname, body);
    record({ host, method: request.method ?? '', path: url.pathname, kind: 'not_found', credential: bearer(request), keys: keysOf(body) });
    return json(response, 404, { error: { code: 404, message: 'mock: not implemented', status: 'NOT_FOUND' } });
  }).catch(() => { try { response.destroy(); } catch { /* gone */ } });
});

const control = http.createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? '/', 'http://googlemock');
    const raw = await read(request);
    const body = (raw ? JSON.parse(raw) : {}) as Json;
    if (url.pathname === '/__health') return json(response, 200, { ok: true });
    if (url.pathname === '/__google/journal') return json(response, 200, { journal: state.journal });
    if (url.pathname === '/__google/shapes') return json(response, 200, { shapes: state.journal.flatMap((entry) => (entry.shape ? [entry.shape] : [])) });
    if (url.pathname === '/__google/reset') {
      Object.assign(state, { scenario: 'ok', steps: [], cursor: 0, journal: [], accessLifetimeSeconds: 3600, onboarded: false });
      state.codes.clear(); state.refresh.clear(); state.access.clear();
      return json(response, 200, { ok: true });
    }
    if (url.pathname === '/__google/set') {
      if (typeof body.scenario === 'string') state.scenario = body.scenario as GoogleScenario;
      if (Array.isArray(body.steps)) { state.steps = body.steps as GoogleStep[]; state.cursor = 0; }
      if (typeof body.accessLifetimeSeconds === 'number') state.accessLifetimeSeconds = body.accessLifetimeSeconds;
      if (Array.isArray(body.experiments)) state.experiments = body.experiments as Json[];
      // Every access token the CLI holds expires now, so its next request refreshes first.
      if (body.expireAccess === true) for (const token of state.access.keys()) state.access.set(token, 0);
      return json(response, 200, { ok: true });
    }
    // The code Google's page would show the person after they approved: the next exchange of it succeeds once.
    if (url.pathname === '/__google/code') {
      const code = `4/0Amock${randomBytes(18).toString('base64url')}`;
      state.codes.add(code);
      return json(response, 200, { code });
    }
    return json(response, 404, { error: 'not found' });
  })().catch(() => json(response, 400, { error: 'bad request' }));
});

google.listen(443, '0.0.0.0', () => console.log('google mock listening on :443'));
control.listen(8099, '0.0.0.0', () => console.log('google mock control on :8099'));
