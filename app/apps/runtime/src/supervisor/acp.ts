import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { asPerson, type Person } from './process.js';

// The allowlisted Agent Client Protocol client of Antigravity (C-82): `agy acp` speaks JSON-RPC 2.0 over stdio, one JSON object a line
// (agentclientprotocol.com, protocol version 1; observed with agy 1.5.26 on 2026-12-08). Flux may send ONLY the methods below; any other
// is refused here before anything is written. Of the CLI's own requests, Flux answers `session/request_permission` (the caller's policy)
// and refuses everything else (it offers no file system and no terminal of its own). Nothing the CLI prints is logged or kept: its
// `session/update` notifications go to the caller, its standard error is drained and dropped.

export const ACP_METHODS = ['initialize', 'session/new', 'session/set_model', 'session/prompt', 'logout'] as const;
export type AcpMethod = (typeof ACP_METHODS)[number];
/** The one notification Flux sends: Stop of a run (`session/cancel`). */
export const ACP_NOTIFICATIONS = ['session/cancel'] as const;

export class AcpMethodRefused extends Error {
  constructor(readonly method: string) {
    super('This ACP method is not on Flux\'s allowlist');
    this.name = 'AcpMethodRefused';
  }
}

/** An error the CLI answered with: its JSON-RPC code and its message, kept in memory only to classify the end of a run. */
export class AcpError extends Error {
  constructor(readonly code: number | null, message: string) {
    super(message);
    this.name = 'AcpError';
  }
}

export const allowedAcpMethod = (method: string): method is AcpMethod => (ACP_METHODS as readonly string[]).includes(method);

/**
 * The option of a permission request that carries the policy's choice: `allow_once` (or `reject_once`) before any other of its kind, so
 * an allowed call never becomes a standing rule of the CLI for later calls, which then would not ask; null when none is offered.
 */
export function permissionOption(options: readonly Record<string, unknown>[], choice: 'allow' | 'reject'): string | null {
  const ofKind = options.filter((entry) => typeof entry.optionId === 'string' && typeof entry.kind === 'string' && entry.kind.startsWith(choice));
  const option = ofKind.find((entry) => entry.kind === `${choice}_once`) ?? ofKind[0];
  return option ? option.optionId as string : null;
}

/** What Flux tells `initialize`: protocol version 1 and no file system or terminal of its own, so the CLI uses its own tools. */
export const ACP_INITIALIZE = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } as const;

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface AcpHandlers {
  /** A `session/update` notification's `update`. */
  onUpdate?: (update: Record<string, unknown>) => void;
  /** `session/request_permission`: the option the policy chose, by the option's `kind` (`allow_once`, `reject_once`, …). */
  onPermission?: (params: Record<string, unknown>) => 'allow' | 'reject';
  /** Any traffic at all from the CLI (a line read): for the run's no-event timer. */
  onActivity?: () => void;
  /** The stream broke: a line that is not JSON, too long, or the process ended. */
  onEnd?: (why: 'malformed' | 'exited' | 'closed', code: number | null) => void;
}

export interface AcpSession {
  readonly child: ChildProcessWithoutNullStreams;
  request(method: AcpMethod, params: Record<string, unknown>): Promise<unknown>;
  cancel(sessionId: string): void;
  /** Ends the process group: SIGKILL. */
  close(): void;
}

/**
 * Starts `file args` (the CLI, or the sandbox that starts it) and speaks ACP with it. The process runs as the person, in its own process
 * group, with exactly `env`; nothing is sent until the caller asks.
 */
export function openAcp(file: string, args: readonly string[], options: { env: Record<string, string>; cwd: string; person: Person; handlers?: AcpHandlers }): AcpSession {
  const child = spawn(file, [...args], { env: options.env, cwd: options.cwd, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'], ...asPerson(options.person) });
  const handlers = options.handlers ?? {};
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let closed = false;
  const write = (message: Record<string, unknown>) => { if (!closed && child.stdin.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); };
  const end = (why: 'malformed' | 'exited' | 'closed', code: number | null) => {
    if (closed) return;
    closed = true;
    for (const pending of waiting.values()) pending.reject(new AcpError(null, why));
    waiting.clear();
    handlers.onEnd?.(why, code);
  };
  const kill = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } };
  const answerAgent = (message: Record<string, unknown>) => {
    const id = message.id;
    if (typeof id !== 'number' && typeof id !== 'string') return;
    if (message.method === 'session/request_permission' && isObject(message.params) && handlers.onPermission) {
      const choice = handlers.onPermission(message.params);
      const options = Array.isArray(message.params.options) ? message.params.options.filter(isObject) : [];
      const optionId = permissionOption(options, choice === 'allow' ? 'allow' : 'reject');
      // No option of the kind asked for: the request is cancelled, which the CLI reads as "not allowed".
      write({ id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
      return;
    }
    write({ id, error: { code: -32601, message: 'Method not found' } });
  };
  let pending: Buffer = Buffer.alloc(0);
  child.stdout.on('data', (chunk: Buffer) => {
    if (closed) return;
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      const newline = pending.indexOf(0x0a);
      if (newline === -1) break;
      const line = pending.subarray(0, newline).toString('utf8').trim();
      pending = pending.subarray(newline + 1);
      if (!line) continue;
      let message: unknown;
      try { message = JSON.parse(line); } catch { kill(); end('malformed', null); return; }
      if (!isObject(message)) { kill(); end('malformed', null); return; }
      handlers.onActivity?.();
      if (typeof message.method === 'string') {
        if (message.id === undefined) {
          if (message.method === 'session/update' && isObject(message.params) && isObject(message.params.update)) handlers.onUpdate?.(message.params.update);
        } else answerAgent(message);
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const waiter = waiting.get(message.id);
      if (!waiter) continue;
      waiting.delete(message.id);
      if (isObject(message.error)) {
        const code = typeof message.error.code === 'number' ? message.error.code : null;
        waiter.reject(new AcpError(code, typeof message.error.message === 'string' ? message.error.message.slice(0, 500) : ''));
      } else waiter.resolve(message.result);
    }
    if (pending.length > MAX_LINE_BYTES) { kill(); end('malformed', null); }
  });
  child.stderr.on('data', () => undefined);
  child.stdin.on('error', () => undefined);
  child.on('error', () => end('exited', null));
  child.on('close', (code) => end('exited', code));
  return {
    child,
    request(method, params) {
      if (!allowedAcpMethod(method)) return Promise.reject(new AcpMethodRefused(method));
      if (closed) return Promise.reject(new AcpError(null, 'closed'));
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        write({ id, method, params });
      });
    },
    cancel(sessionId) { write({ method: ACP_NOTIFICATIONS[0], params: { sessionId } }); },
    close() { kill(); end('closed', null); },
  };
}
