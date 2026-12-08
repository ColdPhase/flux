import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { parseRuntimeSwitch } from '@flux/runtime-protocol';
import { ANTIGRAVITY, CLAUDE_CODE } from './pins.js';

// `runtime-install` (F-022 "Operator switch and installation"): Flux never ships Claude Code in an
// image. When the operator enables `claude_code`, this one-shot service fetches the pinned version
// from Anthropic's release bucket, checks the GPG-signed manifest against the key fingerprint
// Anthropic publishes, checks the binary's SHA-256 against that manifest and installs it into the
// tools volume, which the slots mount read-only. When the operator enables `antigravity` (C-82, #1645), it
// downloads Google's pinned Antigravity tarball and installs its one binary only if the tarball's SHA-512 is
// the one Flux pins (Google signs nothing). It reaches only `downloads.claude.ai` and `storage.googleapis.com`,
// through `runtime-egress`'s install proxy. It is idempotent: a verified install of a pinned version is kept.

const run = promisify(execFile);
const TOOLS = '/opt/flux-tools/claude';
const log = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

async function exists(path: string) { return access(path).then(() => true, () => false); }

async function link(version: string) {
  await mkdir(join(TOOLS, 'bin'), { recursive: true });
  const temporary = join(TOOLS, 'bin', `.claude-${randomBytes(4).toString('hex')}`);
  await symlink(`../versions/${version}/claude`, temporary);
  await rename(temporary, join(TOOLS, 'bin', 'claude'));
  for (const old of await readdir(join(TOOLS, 'versions'))) if (old !== version) await rm(join(TOOLS, 'versions', old), { recursive: true, force: true });
}

async function sha256File(path: string) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** TEST ONLY: the fake `claude` of the test image, so the tools volume path is exercised without a download. */
async function installFake() {
  const fake = '/opt/flux-fakes/claude';
  if (!(await exists(fake))) throw new Error('FLUX_RUNTIME_INSTALL_SOURCE=test-fakes needs the test image (no /opt/flux-fakes)');
  const dir = join(TOOLS, 'versions', 'test-fake');
  await mkdir(dir, { recursive: true });
  await copyFile(fake, join(dir, 'claude'));
  await chmod(join(dir, 'claude'), 0o755);
  await link('test-fake');
  log({ event: 'installed', client: 'claude_code', version: 'test-fake', warning: 'TEST ONLY: fake Claude Code' });
}

async function fetchBytes(url: string, limit: number): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > limit) throw new Error(`${url} is larger than expected`);
  return bytes;
}

async function verifyManifest(manifest: Buffer, signature: Buffer): Promise<void> {
  const home = await mkdtemp('/tmp/flux-gpg-');
  try {
    await writeFile(join(home, 'manifest.json'), manifest);
    await writeFile(join(home, 'manifest.json.sig'), signature);
    const gpg = (args: string[]) => run('gpg', ['--homedir', home, '--batch', '--no-tty', ...args], { maxBuffer: 1024 * 1024 });
    await gpg(['--import', CLAUDE_CODE.signingKeyFile]);
    const { stdout: keys } = await gpg(['--with-colons', '--fingerprint']);
    if (!keys.split('\n').some((line) => line === `fpr:::::::::${CLAUDE_CODE.signingKeyFingerprint}:`)) throw new Error('The bundled signing key does not have the published fingerprint');
    const { stdout: status } = await gpg(['--status-fd', '1', '--verify', join(home, 'manifest.json.sig'), join(home, 'manifest.json')]);
    const valid = status.split('\n').some((line) => line.startsWith('[GNUPG:] VALIDSIG ') && line.trim().split(' ').includes(CLAUDE_CODE.signingKeyFingerprint));
    if (!valid) throw new Error('manifest.json is not signed by the Claude Code release key');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function installClaudeCode() {
  const { version, releases } = CLAUDE_CODE;
  const dir = join(TOOLS, 'versions', version);
  const platform = process.arch === 'arm64' ? 'linux-arm64-musl' : process.arch === 'x64' ? 'linux-x64-musl' : null;
  if (!platform) throw new Error(`No Claude Code build for ${process.arch}`);
  const manifestBytes = await fetchBytes(`${releases}/${version}/manifest.json`, 256 * 1024);
  const signature = await fetchBytes(`${releases}/${version}/manifest.json.sig`, 64 * 1024);
  await verifyManifest(manifestBytes, signature);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as { version?: unknown; platforms?: Record<string, { checksum?: unknown; size?: unknown }> };
  const entry = manifest.platforms?.[platform];
  if (manifest.version !== version || typeof entry?.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(entry.checksum)
    || typeof entry.size !== 'number' || !Number.isInteger(entry.size) || entry.size <= 0 || entry.size > 1024 * 1024 * 1024) {
    throw new Error(`The signed manifest has no valid ${platform} entry for ${version}`);
  }
  const verified = join(dir, '.verified');
  if (await exists(join(dir, 'claude')) && (await readFile(verified, 'utf8').catch(() => '')) === entry.checksum
    && (await sha256File(join(dir, 'claude'))) === entry.checksum) {
    await link(version);
    log({ event: 'kept', client: 'claude_code', version });
    return;
  }
  await mkdir(join(TOOLS, 'versions'), { recursive: true });
  const partial = join(TOOLS, 'versions', `.partial-${randomBytes(6).toString('hex')}`);
  await mkdir(partial);
  try {
    const response = await fetch(`${releases}/${version}/${platform}/claude`, { signal: AbortSignal.timeout(15 * 60_000) });
    if (!response.ok || !response.body) throw new Error(`The Claude Code ${version} download answered ${response.status}`);
    const hash = createHash('sha256');
    let size = 0;
    const counted = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).map((chunk: Buffer) => {
      size += chunk.length;
      if (size > (entry.size as number)) throw new Error('The download is larger than the signed manifest says');
      hash.update(chunk);
      return chunk;
    });
    await pipeline(counted, createWriteStream(join(partial, 'claude'), { mode: 0o755 }));
    if (size !== entry.size || hash.digest('hex') !== entry.checksum) throw new Error('The download does not match the signed manifest');
    await chmod(join(partial, 'claude'), 0o755);
    await writeFile(join(partial, '.verified'), entry.checksum);
    await rm(dir, { recursive: true, force: true });
    await rename(partial, dir);
  } finally {
    await rm(partial, { recursive: true, force: true });
  }
  await link(version);
  log({ event: 'installed', client: 'claude_code', version, platform, sha256: entry.checksum });
}

const AGY = '/opt/flux-tools/antigravity';

/** Antigravity's `antigravity` link to the verified version, then every other version goes. */
async function linkAntigravity(version: string) {
  const temporary = join(AGY, `.antigravity-${randomBytes(4).toString('hex')}`);
  await symlink(`versions/${version}/antigravity`, temporary);
  await rename(temporary, join(AGY, 'antigravity'));
  for (const old of await readdir(join(AGY, 'versions'))) if (old !== version) await rm(join(AGY, 'versions', old), { recursive: true, force: true });
}

async function sha512File(path: string) {
  const hash = createHash('sha512');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/**
 * Google's pinned Antigravity (C-82): the tarball of this machine's architecture, refused unless its SHA-512 is Flux's pin; then exactly one
 * regular file named `antigravity` is taken from it. The download and the unpacking happen in the tools volume (the installer's /tmp is small).
 */
async function installAntigravity() {
  const { version, builds, maxDownloadBytes, maxBinaryBytes } = ANTIGRAVITY;
  const build = process.arch === 'x64' ? builds.x64 : process.arch === 'arm64' ? builds.arm64 : null;
  if (!build) throw new Error(`No Antigravity build for ${process.arch}`);
  const dir = join(AGY, 'versions', version);
  // The kept binary's own hash, recorded at install, must still match: a changed file in the volume is installed again.
  const kept = (await readFile(join(dir, '.verified'), 'utf8').catch(() => '')).split('\n');
  if (kept[0] === build.sha512 && kept[1] && await exists(join(dir, 'antigravity')) && (await sha512File(join(dir, 'antigravity'))) === kept[1]) {
    await linkAntigravity(version);
    log({ event: 'kept', client: 'antigravity', version });
    return;
  }
  await mkdir(join(AGY, 'versions'), { recursive: true });
  const partial = join(AGY, 'versions', `.partial-${randomBytes(6).toString('hex')}`);
  await mkdir(partial);
  try {
    const response = await fetch(build.url, { signal: AbortSignal.timeout(15 * 60_000) });
    if (!response.ok || !response.body) throw new Error(`The Antigravity ${version} download answered ${response.status}`);
    const hash = createHash('sha512');
    let size = 0;
    const counted = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).map((chunk: Buffer) => {
      size += chunk.length;
      if (size > maxDownloadBytes) throw new Error('The Antigravity download is larger than expected');
      hash.update(chunk);
      return chunk;
    });
    const tarball = join(partial, 'download.tar.gz');
    await pipeline(counted, createWriteStream(tarball, { mode: 0o600 }));
    if (hash.digest('hex') !== build.sha512) throw new Error('The Antigravity download does not match the SHA-512 Flux pins');
    const unpacked = join(partial, 'unpacked');
    await mkdir(unpacked);
    // The verified tarball's listing first: one regular file, `antigravity`, and nothing else (no link, no directory, no path).
    const { stdout: listing } = await run('tar', ['-tzvf', tarball], { maxBuffer: 64 * 1024 });
    const entries = listing.split('\n').filter(Boolean);
    if (entries.length !== 1 || !entries[0]!.startsWith('-') || !/\s(\.\/)?antigravity$/.test(entries[0]!)) throw new Error('The Antigravity tarball does not hold exactly its one binary');
    await run('tar', ['-xzf', tarball, '-C', unpacked]);
    await rm(tarball, { force: true });
    const binary = join(unpacked, 'antigravity');
    const unpackedStat = await lstat(binary);
    if (!unpackedStat.isFile() || unpackedStat.size <= 0 || unpackedStat.size > maxBinaryBytes) throw new Error('The Antigravity binary has an unexpected size');
    await mkdir(join(partial, 'final'));
    await rename(binary, join(partial, 'final', 'antigravity'));
    await chmod(join(partial, 'final', 'antigravity'), 0o755);
    // The tarball's pinned hash, then the binary's own (what a later start compares).
    await writeFile(join(partial, 'final', '.verified'), `${build.sha512}\n${await sha512File(join(partial, 'final', 'antigravity'))}`);
    await rm(dir, { recursive: true, force: true });
    await rename(join(partial, 'final'), dir);
  } finally {
    await rm(partial, { recursive: true, force: true });
  }
  await linkAntigravity(version);
  log({ event: 'installed', client: 'antigravity', version, arch: process.arch, sha512: build.sha512 });
}

const clients = parseRuntimeSwitch(process.env.FLUX_AGENT_RUNTIME);
const source = process.env.FLUX_RUNTIME_INSTALL_SOURCE;
if (source && source !== 'test-fakes') throw new Error('FLUX_RUNTIME_INSTALL_SOURCE is test only and may only be test-fakes');
if (!clients.includes('claude_code')) log({ event: 'skipped', client: 'claude_code', reason: 'claude_code is not enabled; Codex is in the runtime image' });
else if (source) await installFake();
else await installClaudeCode();
// The fake runtimes have no fake Antigravity: its checks use the real pinned binary against an emulation (scripts/check_cli_runtime.sh).
if (!clients.includes('antigravity')) log({ event: 'skipped', client: 'antigravity', reason: 'antigravity is not enabled' });
else if (source) log({ event: 'skipped', client: 'antigravity', reason: 'TEST ONLY: no fake Antigravity' });
else await installAntigravity();
