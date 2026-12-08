import http from 'node:http';
import https from 'node:https';
import { Resolver } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import type { LookupFunction } from 'node:net';
import zlib from 'node:zlib';
import { bodyShape, queryKeys, type GoogleShape } from './google-shapes.js';

/**
 * TEST ONLY (C-82, #1645): the recorder of a REAL Google sign-in, for the founder's own check (scripts/check_cli_runtime_antigravity.sh
 * --real-signin). It stands where the emulation (google-mock.ts) stands, under the same four Google host names on the test runtime's
 * network, with a certificate of a CA made for the run that only the test wrapper of `agy` trusts, and passes every request on, unchanged,
 * to the real Google host (resolved through public DNS, as the names point here on the runtime's network) and the answer back.
 *
 * What it keeps, in memory only, is each exchange's SHAPE: host, method, path, the query's parameter names, the status, and the key paths and
 * JSON types of what was sent and returned (google-shapes.ts), and of `listExperiments` only whether the two flags agents and MCP tools
 * need are on. It never keeps or prints a header, a value, a token, a code, an address, a
 * prompt or an answer: credentials pass through this process's memory on their way to Google and nowhere else. Nothing is written to disk.
 *
 *   Control (plain HTTP :8099, the test network only): GET /__google/shapes, GET /__health
 */

const HOSTS = new Set(['oauth2.googleapis.com', 'www.googleapis.com', 'daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com']);
const resolver = new Resolver();
resolver.setServers((process.env.FLUX_GOOGLE_RECORDER_DNS ?? '1.1.1.1,8.8.8.8').split(','));
const lookup: LookupFunction = (hostname, options, callback) => {
  resolver.resolve4(hostname).then((addresses) => {
    if (options.all) callback(null, addresses.map((address) => ({ address, family: 4 })));
    else callback(null, addresses[0]!, 4);
  }, (error: NodeJS.ErrnoException) => callback(error, '', 4));
};
const upstream = new https.Agent({ keepAlive: true, lookup });

/** The two flags custom agents and MCP tools need (research §6), as `listExperiments` answers them for this account: true, false or absent. */
const FLAGS = ['enable-customization-kind-agent', 'enable-customization-kind-mcp'];
function flagsOf(body: string): Record<string, boolean | 'absent'> {
  const found: Record<string, boolean | 'absent'> = Object.fromEntries(FLAGS.map((name) => [name, 'absent']));
  try {
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (!value || typeof value !== 'object') return;
      const item = value as Record<string, unknown>;
      if (typeof item.name === 'string' && FLAGS.includes(item.name)) found[item.name] = item.boolValue === true;
      Object.values(item).forEach(visit);
    };
    visit(JSON.parse(body));
  } catch { /* not JSON: every flag stays absent */ }
  return found;
}

const shapes: (GoogleShape & { n: number; ms: number; error?: string; flags?: Record<string, boolean | 'absent'> })[] = [];
let counter = 0;
const text = (bytes: Buffer, encoding: string | undefined) => {
  try { return (encoding === 'gzip' ? zlib.gunzipSync(bytes) : encoding === 'br' ? zlib.brotliDecompressSync(bytes) : encoding === 'deflate' ? zlib.inflateSync(bytes) : bytes).toString('utf8'); } catch { return ''; }
};
const read = (stream: NodeJS.ReadableStream) => new Promise<Buffer>((done, fail) => {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  stream.on('end', () => done(Buffer.concat(chunks)));
  stream.on('error', fail);
});

const tls = process.env.FLUX_GOOGLE_TLS ?? '/tmp/g';
const front = https.createServer({ cert: readFileSync(`${tls}/server.pem`), key: readFileSync(`${tls}/server.key`), ALPNProtocols: ['http/1.1'] }, (request, response) => {
  const host = String(request.headers.host ?? '').replace(/:443$/, '');
  const url = new URL(request.url ?? '/', `https://${host}`);
  const started = Date.now();
  const n = ++counter;
  void (async () => {
    const sent = await read(request);
    const entry = { n, ms: 0, host, method: request.method ?? '', path: url.pathname, query: queryKeys(url.search), status: 0,
      sent: bodyShape(text(sent, request.headers['content-encoding'] as string | undefined), String(request.headers['content-type'] ?? '')), returned: [] as string[] } as (typeof shapes)[number];
    shapes.push(entry);
    if (!HOSTS.has(host)) { entry.error = 'not a recorded host'; response.writeHead(421).end(); return; }
    const headers = { ...request.headers };
    delete headers['proxy-connection'];
    const out = https.request({ host, servername: host, port: 443, method: request.method, path: request.url, headers, agent: upstream }, (answer) => {
      entry.status = answer.statusCode ?? 0;
      response.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
      const chunks: Buffer[] = [];
      answer.on('data', (chunk: Buffer) => { chunks.push(chunk); response.write(chunk); });
      answer.on('end', () => {
        response.end();
        entry.ms = Date.now() - started;
        const body = text(Buffer.concat(chunks), answer.headers['content-encoding']);
        entry.returned = bodyShape(body, String(answer.headers['content-type'] ?? ''));
        if (url.pathname.endsWith(':listExperiments')) entry.flags = flagsOf(body);
      });
      answer.on('error', () => response.destroy());
    });
    out.on('error', (error: NodeJS.ErrnoException) => { entry.error = error.code ?? 'upstream error'; response.destroy(); });
    out.end(sent);
  })().catch(() => response.destroy());
});

const control = http.createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://googlemock').pathname;
  const body = path === '/__health' ? { ok: true } : path === '/__google/shapes' ? { shapes } : null;
  response.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? { error: 'not found' }));
});

front.listen(443, '0.0.0.0', () => console.log('google recorder listening on :443 (shapes only, nothing written)'));
control.listen(8099, '0.0.0.0', () => console.log('google recorder control on :8099'));
