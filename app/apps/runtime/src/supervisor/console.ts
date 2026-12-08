import type { Duplex } from 'node:stream';
import {
  CONSOLE_LIMITS, ConsoleFrameReader, ConsoleLink, encodeControl, encodeOutput, parseSupervisorRequest,
  type ClientStatus, type SupervisorError, type SupervisorFrame, type SupervisorRequest,
} from '@flux/runtime-protocol';
import { clearClientFiles, clearLeftovers, clearScratch, clientHome, openBinding } from './data.js';
import { claudeSignInReader, deviceSignInReader, googleSignInReader } from './device.js';
import { clientStatusRead, installedClient, type SupervisorConfig } from './handlers.js';
import { resetAntigravityHome } from './antigravity.js';
import { asPerson, endProcesses, type Person } from './process.js';
import { realClock, signalGroup, spawnPty as nodePty, type PtyProcess } from './pty.js';
import { cliEnvironment, loginArgv } from './templates.js';

// The supervisor's side of the sign-in console (F-022 "Sign-in as in a terminal", T4 #279). After the
// upgrade, the first frame must be a login request of the closed set (client, method from the fixed
// list, binding, terminal size). The supervisor runs exactly that method's fixed command in a PTY: not a
// shell, with the clean CLI environment plus TERM. It relays the PTY's output and the owner's input,
// in memory only, and never logs either. The PTY ends when the command exits, when the connection
// closes, or after 15 minutes. Completion is reported only from the CLI's own status command, run
// after the login command ended. The console holds the person's serial lane for its whole life, so a
// sign-in never overlaps a status, a run or a sign-out of theirs.

export interface ConsoleLane { readonly busy: boolean; tryRun(task: () => Promise<void>): Promise<void> | null }

/** What a console needs from the server: the person's lane, whether they are being removed, and where their consoles are listed. */
export interface ConsoleHost {
  laneOf(bindingId: string): ConsoleLane;
  removing(bindingId: string): boolean;
  /** Registers a way to end this console; a release ends them first, so it never waits for a console's 15 minutes. */
  opened(bindingId: string, end: () => void): () => void;
}

/** Bounded physical lane wait only; API admission requires settled work or full recovery first. */
const LANE_WAIT_MS = 3_000;

type LoginRequest = Extract<SupervisorRequest, { kind: 'login' }>;
type Ending = 'exited' | 'timed_out' | 'disconnected';

/** How long a process group gets after SIGHUP/SIGTERM before SIGKILL. */
export const CONSOLE_KILL_GRACE_MS = 2_000;

export function serveConsole(config: SupervisorConfig, host: ConsoleHost, socket: Duplex, head: Buffer): void {
  const clock = config.clock ?? realClock;
  const spawn = config.spawnPty ?? nodePty;
  const lifetimeMs = config.consoleLifetimeMs ?? CONSOLE_LIMITS.lifetimeMs;
  const link = new ConsoleLink(socket, new ConsoleFrameReader('to_supervisor'));
  const send = (frame: Exclude<SupervisorFrame, { t: 'run' }>) => link.send(encodeControl(frame));
  const refuse = (code: SupervisorError) => { send({ t: 'error', code }); link.close(); };
  let opened = false;
  let running: { pty: PtyProcess; stop: (why: Ending) => void } | null = null;
  let closed: (() => void) | null = null;
  const openTimer = clock.setTimeout(() => { if (!opened) { opened = true; refuse('invalid_request'); } }, CONSOLE_LIMITS.openWithinMs);

  async function start(request: LoginRequest) {
    send({ t: 'accepted', kind: 'login', bootId: config.bootId });
    if (!config.enabled.includes(request.client)) { refuse('client_off'); return; }
    if (host.removing(request.bindingId)) { refuse('busy'); return; }
    const lane = host.laneOf(request.bindingId);
    closed = host.opened(request.bindingId, () => link.destroy());
    for (const waitUntil = Date.now() + LANE_WAIT_MS; lane.busy && link.open && Date.now() < waitUntil;) await new Promise((resume) => setTimeout(resume, 100));
    if (!link.open) return;
    const ran = lane.tryRun(async () => {
      // Directory/boot checked inside the admitted lane, never captured before
      // cancellation/release could drain and remove the previous binding.
      if (!link.open) return;
      if (request.bootId !== config.bootId) { refuse('invalid_request'); return; }
      const binding = await openBinding(config.dataDir, request.bindingId, config.separate);
      if (!binding.ok) { refuse(binding.code); return; }
      if (!(await installedClient(config, request.client))) { refuse('not_installed'); return; }
      // Antigravity's home is made the first time it is needed (C-82); its sign-in runs outside the sandbox, so its home holds only the login.
      if (!(await clientHome(binding.dir, request.client, binding.person))
        || (request.client === 'antigravity' && !(await resetAntigravityHome(binding.dir, binding.person)))) { refuse('binding_unsafe'); return; }
      await login(request, binding.dir, binding.person);
    });
    if (!ran) refuse('busy');
    else await ran;
  }

  /** What a sign-in left goes with it: no process of theirs, and nothing in their scratch or the shared /tmp. */
  async function tidy(dir: string, person: Person) {
    if (await endProcesses(person)) { await clearScratch(dir, person); await clearLeftovers(config.tmpDir, person); }
  }

  function login(request: LoginRequest, dir: string, person: Person): Promise<void> {
    return new Promise((done) => {
      if (!link.open) { done(); return; }
      let ending: Ending | null = null;
      let output = 0;
      let killTimer: unknown = null;
      const pty = spawn(config.cliPaths[request.client], loginArgv(request.client, request.method), {
        cols: request.cols, rows: request.rows, cwd: request.client === 'antigravity' ? `${dir}/tmp` : dir,
        env: { ...cliEnvironment(request.client, dir, config.egressHost), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
        ...asPerson(person),
      });
      const stop = (why: Ending) => {
        if (ending) return;
        ending = why;
        clock.clearTimeout(lifetime);
        signalGroup(pty.pid, 'SIGHUP');
        signalGroup(pty.pid, 'SIGTERM');
        killTimer = clock.setTimeout(() => signalGroup(pty.pid, 'SIGKILL'), CONSOLE_KILL_GRACE_MS);
      };
      const lifetime = clock.setTimeout(() => stop('timed_out'), lifetimeMs);
      running = { pty, stop };
      // The sign-in URL (Claude Code) or the URL, code and Journey 6's two failures (ChatGPT device sign-in), read in memory (device.ts).
      const device = request.client === 'codex' ? (request.method === 'device_code' ? deviceSignInReader() : null)
        : request.client === 'antigravity' ? googleSignInReader() : claudeSignInReader();
      pty.onData((data) => {
        if (ending === 'disconnected') return;
        const bytes = Buffer.from(data, 'utf8');
        output += bytes.length;
        // More output than any sign-in prints: end it like a lost connection.
        if (output > CONSOLE_LIMITS.outputTotalBytes) { stop('disconnected'); link.destroy(); return; }
        link.send(encodeOutput(bytes));
        for (const frame of device?.feed(data) ?? []) send(frame);
      });
      pty.onExit(({ exitCode }) => {
        clock.clearTimeout(lifetime);
        if (killTimer !== null) clock.clearTimeout(killTimer);
        // Nothing the command started may outlive it.
        signalGroup(pty.pid, 'SIGKILL');
        running = null;
        const how = ending ?? 'exited';
        if (how === 'disconnected' || !link.open) { void tidy(dir, person).finally(done); return; }
        send({ t: 'console', state: how });
        void finish(request, dir, person, how, how === 'exited' ? exitCode : null).finally(done);
      });
      send({ t: 'console', state: 'started' });
    });
  }

  async function finish(request: LoginRequest, dir: string, person: Person, ended: 'exited' | 'timed_out', exitCode: number | null) {
    let status: ClientStatus;
    let notEligible: boolean;
    try { ({ status, notEligible } = await clientStatusRead(config, request.client, dir, person)); } catch { refuse('internal'); return; }
    await tidy(dir, person);
    // Google signed the person in but refused the account for Antigravity (C-82): no sign-in stays, and the card says why.
    if (notEligible) {
      send({ t: 'signin', e: 'problem', problem: 'not_eligible' });
      await clearClientFiles(dir, request.client, person);
    }
    send({ t: 'result', result: { kind: 'login', client: request.client, ended, exitCode: exitCode === null ? null : Math.max(-1, Math.min(255, exitCode)), status } });
    link.close();
  }

  link.onFrame((frame) => {
    if (!opened) {
      opened = true;
      clock.clearTimeout(openTimer);
      if (frame.type !== 'open') { refuse('invalid_request'); return; }
      const parsed = parseSupervisorRequest('login', frame.body);
      if (!parsed.ok) { refuse(parsed.code); return; }
      void start(parsed.request as LoginRequest).catch(() => refuse('internal'));
      return;
    }
    // A second login request on the same console is a protocol violation: the console ends.
    if (frame.type === 'open') { link.destroy(); return; }
    if (!running) return;
    if (frame.type === 'input') running.pty.write(frame.data);
    else running.pty.resize(frame.cols, frame.rows);
  });
  link.onEnd(() => {
    closed?.();
    clock.clearTimeout(openTimer);
    running?.stop('disconnected');
  });
  link.start(head);
}
