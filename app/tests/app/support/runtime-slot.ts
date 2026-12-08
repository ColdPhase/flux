import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { RuntimeClient } from '@flux/runtime-protocol';
import { FAKE_CODEX_CATALOG } from '../../../apps/runtime/src/fakes/fake-models.js';
import type { SupervisorConfig } from '../../../apps/runtime/src/supervisor/handlers.js';
import { createSupervisorServer } from '../../../apps/runtime/src/supervisor/server.js';
import { fluxCodexCatalog } from '../../../apps/runtime/src/supervisor/templates.js';
import { PI_PATHS } from '../../../apps/runtime/src/supervisor/pi.js';

// An in-process runtime slot for the core tests (F-022 T3): a real supervisor over temporary `/data`
// and `/tmp` directories, with the TEST ONLY fake CLIs from the built workspace behind small wrappers.

export const slotSecret = () => randomBytes(24).toString('base64url');

export interface TestSlot {
  config: SupervisorConfig;
  url: string;
  close(): Promise<void>;
}

async function fakeWrapper(dir: string, name: 'claude' | 'codex') {
  const path = join(dir, name);
  const script = resolve(`apps/runtime/dist/fakes/fake-${name}.js`);
  await writeFile(path, `#!/bin/sh\nexec ${process.execPath} ${script} "$@"\n`);
  await chmod(path, 0o755);
  return path;
}

export async function startTestSlot(options: { slot?: string; enabled?: RuntimeClient[]; bindingLimitBytes?: number; cliTimeoutMs?: number; withClis?: boolean;
  /** T5: where the CLI reaches the Flux MCP route (the API in the test stack). */
  mcpUrl?: string;
  /** T4: the sign-in console's timers and lifetime. */
  console?: Pick<SupervisorConfig, 'clock' | 'consoleLifetimeMs'>;
  /**
   * #1437: the CLIs keep their own tools. Landlock needs the runtime container (scripts/check_runtime_sandbox.sh proves it there); here the
   * sandbox is a stand-in that only passes through (`cli … -- <cli> <args>` starts the CLI, its `bash` is /bin/sh), so the supervisor's own
   * part (templates, scratch, read-back, clean-up) is what is tested.
   */
  ownTools?: boolean;
  /**
   * #1441: API-key runs in the REAL pinned pi (the test image has it where the runtime does, /opt/flux-runtime/pi), started through the
   * workspace's built launcher, with its model requests going to `modelOrigin` (a fake gateway, at the real gateway's paths).
   */
  pi?: { modelOrigin: string; diagnostics?: SupervisorConfig['piDiagnostics'] } } = {}): Promise<TestSlot> {
  const root = await mkdtemp(join(tmpdir(), 'flux-slot-'));
  const dataDir = join(root, 'data');
  const tmpDir = join(root, 'tmp');
  const bin = join(root, 'bin');
  await mkdir(dataDir, { mode: 0o700 });
  await mkdir(tmpDir);
  await mkdir(bin);
  const withClis = options.withClis ?? true;
  // Flux's reviewed copy of the pinned Codex's catalog (the image's `models.json`), which a run cuts its own from (#1332).
  const codexCatalogPath = join(root, 'models.json');
  await writeFile(codexCatalogPath, JSON.stringify(fluxCodexCatalog(FAKE_CODEX_CATALOG)));
  const scratchRoot = join(root, 'scratch');
  let sandbox: SupervisorConfig['sandbox'] = null;
  if (options.ownTools) {
    await mkdir(scratchRoot, { mode: 0o711 });
    await mkdir(join(bin, 'sandbox'));
    const binary = join(bin, 'sandbox', 'flux-sandbox');
    // A stand-in for the sandbox (no Landlock here): `read <scratch> <path> <max>` (flux_attach_file's reader, #1437) writes the regular file
    // out, 2 when there is none; `broker` (#1437) says it listens and waits to be ended; `cli` runs the CLI as it is.
    await writeFile(binary, '#!/bin/sh\nif [ "$1" = read ]; then [ -f "$2/$3" ] && [ ! -L "$2/$3" ] || exit 2; exec cat -- "$2/$3"; fi\n'
      + 'if [ "$1" = broker ]; then echo ready; exec sleep 3600; fi\n[ "$1" = cli ] || exit 2\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n');
    await writeFile(join(bin, 'sandbox', 'bash'), '#!/bin/sh\nexec /bin/sh "$@"\n');
    await chmod(binary, 0o755);
    await chmod(join(bin, 'sandbox', 'bash'), 0o755);
    sandbox = { binary, shell: join(bin, 'sandbox', 'bash'), bin: join(bin, 'sandbox'), abi: 6, scratchRoot };
  }
  const config: SupervisorConfig = {
    slot: options.slot ?? 'runtime-1',
    secret: slotSecret(),
    bootId: randomUUID(),
    dataDir,
    tmpDir,
    // Unprivileged here; scripts/check_runtime_people.sh proves the separate user ids in a container with the real capabilities.
    separate: false,
    capacity: 2,
    enabled: options.enabled ?? ['claude_code', 'codex'],
    cliPaths: withClis
      // No fake Antigravity: its checks run the real pinned binary against the Google emulation (scripts/check_cli_runtime_antigravity.sh).
      ? { claude_code: await fakeWrapper(bin, 'claude'), codex: await fakeWrapper(bin, 'codex'), antigravity: join(bin, 'missing-antigravity') }
      : { claude_code: join(bin, 'missing-claude'), codex: join(bin, 'missing-codex'), antigravity: join(bin, 'missing-antigravity') },
    codexCatalogPath,
    egressHost: 'runtime-egress',
    bindingLimitBytes: options.bindingLimitBytes ?? 256 * 1024 * 1024,
    cliTimeoutMs: options.cliTimeoutMs ?? 10_000,
    ...(options.mcpUrl ? { mcpUrl: options.mcpUrl } : {}),
    ...options.console,
    sandbox,
    ...(options.pi ? { pi: true, modelOrigin: options.pi.modelOrigin, ...(options.pi.diagnostics ? { piDiagnostics: options.pi.diagnostics } : {}), piPaths: { ...PI_PATHS, node: process.execPath, launcher: resolve('apps/runtime/dist/supervisor/pi-launch.js') } } : {}),
  };
  const { server } = createSupervisorServer(config);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    config,
    url: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((done) => server.close(() => done()));
      // A CLI the test just killed may still be writing into its binding while the tree goes (ENOTEMPTY): retry the removal (#1061).
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

export function portOf(url: string) { return Number(new URL(url).port); }

/** What claims a slot row: a `pg` pool or client, or one connection in an open transaction (the claim then ends with it). */
export interface SlotRows {
  query(text: string, values: unknown[]): Promise<{ rowCount: number | null }>;
}

/**
 * Names that tests use as they are and never put in the shared database: `runtime-1` is the test stack's own runtime, and the core tests'
 * in-process managers know `runtime-1`, `runtime-2` and `runtime-12`. No claim hands them out.
 */
const FIXED_SLOT_NAMES = new Set(['runtime-1', 'runtime-2', 'runtime-12']);

/**
 * Claims a runtime slot name nobody else holds in the shared test database, with its row, and returns the name. A slot name is
 * `runtime-<1..999>` (`agent_runtime_slots_slot_check`), so it cannot carry a random id, and the suite's files run together on one database,
 * some leaving their rows behind (out of the pool): the insert is the claim (`ON CONFLICT DO NOTHING RETURNING` says whether the name was
 * free, waiting for a concurrent insert of the same name to end), and another name is tried. A test that starts its own slot claims the name
 * first with `state: 'unknown'` (the binder never places anyone there) and makes it ready once the slot runs. Remove the slot's bindings
 * before its row: the shared stack's binder may have given a ready test slot to another test's person.
 */
export async function claimRuntimeSlot(rows: SlotRows, row: { state?: 'ready' | 'unknown'; bootId?: string; capacity?: number } = {}): Promise<string> {
  const names = Array.from({ length: 999 }, (_, index) => `runtime-${index + 1}`).filter((name) => !FIXED_SLOT_NAMES.has(name));
  for (let index = names.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [names[index], names[other]] = [names[other]!, names[index]!];
  }
  for (const slot of names) {
    const claimed = await rows.query(`INSERT INTO agent_runtime_slots(slot, state, boot_id, capacity) VALUES ($1, $2, $3, $4) ON CONFLICT (slot) DO NOTHING RETURNING slot`,
      [slot, row.state ?? 'ready', row.bootId ?? null, row.capacity ?? null]);
    if (claimed.rowCount === 1) return slot;
  }
  throw new Error('every runtime slot name is taken');
}
