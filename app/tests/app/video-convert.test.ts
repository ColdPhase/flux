import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { constants, readdirSync } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { createVideoSandbox, playsEverywhere, refusal } from '../../apps/worker/src/video/sandbox.js';

// C-96 (#1761): the worker's converter on generated samples (never a real person's video): an HEVC phone-like MP4, an H.264 MP4 and a VP9 WebM, made here
// with the image's ffmpeg. Each run is the real sandboxed ffmpeg/ffprobe (`video-run`, built from apps/worker/native/sandbox.c, Landlock required).
const run = promisify(execFile);
const sandbox = createVideoSandbox();
let dir = '';

async function sample(name: string, video: string[], seconds = 2) {
  const path = join(dir, name);
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', String(seconds), ...video, path]);
  return path;
}

async function convert(input: string) {
  const out = join(dir, `${input.split('/').pop()}.copy.webm`);
  const handle = await open(out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try { return { result: await sandbox.convert(input, handle.fd), out }; } finally { await handle.close(); }
}

describe('a sent video is converted into VP9 and Opus in WebM in its sandbox (C-96)', () => {
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'flux-video-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  test('the sandbox and ffmpeg are in the image', () => { assert.equal(sandbox.unavailable, null); });

  test('a descriptor the worker holds without close-on-exec never reaches the program: only 0 to 3 stay (#1782)', async () => {
    const runner = join(import.meta.dirname, '../../apps/worker/native/video-run');
    const loader = `/lib/${readdirSync('/lib').find((name) => name.startsWith('ld-musl-'))}`;
    // Fds 3 to 9 are /dev/null here: 3 is the output the runner keeps, 4 to 9 stand for descriptors the worker opened and did not mark close-on-exec.
    const listed = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(runner, ['268435456', '10', '1', '3', '/lib', '/usr/lib', '/proc', '2', '/bin/busybox', loader, '/bin/busybox', 'ls', '-1', '/proc/self/fd'],
        { stdio: ['ignore', 'pipe', 'pipe', ...Array<'ignore'>(7).fill('ignore')], env: {}, cwd: '/' });
      let out = '', err = '';
      child.stdout!.on('data', (chunk: Buffer) => { out += chunk; });
      child.stderr!.on('data', (chunk: Buffer) => { err += chunk; });
      child.on('close', (code) => resolve({ code, out, err }));
    });
    assert.equal(listed.code, 0, listed.err);
    const open = listed.out.split('\n').filter(Boolean).map(Number);
    assert.deepEqual([0, 1, 2, 3].filter((fd) => !open.includes(fd)), [], `fds 0 to 3 stay: ${open}`);
    // `ls` holds one descriptor of its own to read the directory; none of the inherited 5 to 9 is there.
    assert.deepEqual(open.filter((fd) => fd >= 5), [], `no inherited descriptor above the output: ${open}`);
  });

  for (const [name, codec, video] of [
    ['hevc.mp4', 'hevc', ['-c:v', 'libx265', '-tag:v', 'hvc1', '-x265-params', 'log-level=error', '-c:a', 'aac']],
    ['h264.mov', 'h264', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']],
  ] as const) {
    test(`a ${codec} video gets a copy every supported browser plays, and the original is unchanged`, async () => {
      const input = await sample(name, [...video]);
      const before = (await stat(input)).size;
      const probed = await sandbox.probe(input);
      assert.ok(probed.ok, JSON.stringify(probed));
      assert.equal(probed.probe.video?.codec, codec);
      assert.deepEqual(probed.probe.audio, ['aac']);
      assert.equal(playsEverywhere(name.endsWith('.mov') ? 'mov' : 'mp4', probed.probe), false);
      assert.equal(refusal(probed.probe), null);
      const { result, out } = await convert(input);
      assert.deepEqual(result, { ok: true });
      const copy = await sandbox.probe(out);
      assert.ok(copy.ok);
      assert.deepEqual([copy.probe.video?.codec, copy.probe.video?.width, copy.probe.video?.height, copy.probe.audio], ['vp9', 640, 360, ['opus']]);
      assert.ok(copy.probe.durationSeconds! > 1.5 && copy.probe.durationSeconds! < 2.5);
      assert.equal(playsEverywhere('webm', copy.probe), true, 'the copy needs no copy of its own');
      assert.equal((await stat(input)).size, before);
    });
  }

  test('the probe says the picture as a person sees it: a phone video that is only turned by a flag is upright (#1761)', async () => {
    const flat = await sample('flat.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'], 1);
    const upright = join(dir, 'turned.mp4');
    // The same bytes with a display matrix of a quarter turn: stored 640 x 360, shown 360 x 640.
    await run('ffmpeg', ['-v', 'error', '-display_rotation:v', '90', '-i', flat, '-c', 'copy', upright]);
    const plain = await sandbox.probe(flat);
    const turned = await sandbox.probe(upright);
    assert.ok(plain.ok && turned.ok);
    assert.deepEqual([plain.probe.video?.width, plain.probe.video?.height], [640, 360]);
    assert.deepEqual([turned.probe.video?.width, turned.probe.video?.height], [360, 640]);
    const { result, out } = await convert(upright);
    assert.deepEqual(result, { ok: true });
    const copy = await sandbox.probe(out);
    assert.ok(copy.ok);
    assert.deepEqual([copy.probe.video?.width, copy.probe.video?.height], [360, 640], 'the copy is made upright, so it reads the same');
  });

  test('a VP9 and Opus WebM already plays everywhere: no copy', async () => {
    const input = await sample('vp9.webm', ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus'], 1);
    const probed = await sandbox.probe(input);
    assert.ok(probed.ok);
    assert.equal(playsEverywhere('webm', probed.probe), true);
  });

  // #1761: what a phone sends. Stored 1920 × 1080 and turned a quarter by a flag (1080 × 1920 as seen), H.264 High or HEVC, AAC in stereo at 48 kHz,
  // and its `moov` written after the picture (no faststart), so ffmpeg reads the end of the file before the beginning.
  for (const [name, codec, video] of [
    ['phone-h264.mp4', 'h264', ['-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-b:v', '8M']],
    ['phone-hevc.mp4', 'hevc', ['-c:v', 'libx265', '-tag:v', 'hvc1', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p', '-b:v', '8M']],
  ] as const) {
    test(`a phone's ${codec} video, turned by a flag and with its index at the end, gets an upright copy`, async () => {
      const flat = join(dir, `flat-${name}`);
      await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3',
        '-ac', '2', ...video, '-c:a', 'aac', '-b:a', '128k', flat]);
      const input = join(dir, name);
      await run('ffmpeg', ['-v', 'error', '-display_rotation:v', '90', '-i', flat, '-c', 'copy', input]);
      const bytes = await readFile(input);
      const boxes: string[] = [];
      for (let at = 0; at + 8 <= bytes.length && bytes.readUInt32BE(at) >= 8; at += bytes.readUInt32BE(at)) boxes.push(bytes.toString('latin1', at + 4, at + 8));
      assert.ok(boxes.indexOf('moov') > boxes.indexOf('mdat'), boxes.join(' '));
      const probed = await sandbox.probe(input);
      assert.ok(probed.ok, JSON.stringify(probed));
      assert.deepEqual([probed.probe.video, probed.probe.audio], [{ codec, width: 1080, height: 1920 }, ['aac']]);
      const { result, out } = await convert(input);
      assert.deepEqual(result, { ok: true });
      const copy = await sandbox.probe(out);
      assert.ok(copy.ok);
      assert.deepEqual([copy.probe.video, copy.probe.audio], [{ codec: 'vp9', width: 720, height: 1280 }, ['opus']]);
    });
  }

  test('bytes that are no video are refused, not converted', async () => {
    const input = join(dir, 'noise.mp4');
    await writeFile(input, Buffer.concat([Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0mp42isom'), Buffer.alloc(4096, 0x5a)]));
    const probed = await sandbox.probe(input);
    assert.ok(!probed.ok || refusal(probed.probe) !== null, JSON.stringify(probed));
    // A failed run says how it ended and what the program printed last, without the input's path (#1761).
    if (!probed.ok) assert.match(probed.detail ?? '', /^(exit \d+|SIG[A-Z0-9]+)(: (?![^]*flux-video-)[^]*)?$/, JSON.stringify(probed));
  });

  test('a video over the bounds is not converted: too long, too large, or of unknown length', () => {
    const video = { codec: 'hevc', width: 1920, height: 1080 };
    assert.equal(refusal({ durationSeconds: 31 * 60, video, audio: [] }), 'longer than 30 minutes');
    assert.equal(refusal({ durationSeconds: 10, video: { ...video, width: 7680, height: 4320 }, audio: [] }), 'larger than 3840 × 2160');
    assert.equal(refusal({ durationSeconds: null, video, audio: [] }), 'its length is not known');
  });

  test('the copy cannot grow past its bound: the kernel stops the run', async () => {
    const small = createVideoSandbox({ outputBytes: 4096 });
    const input = await sample('long.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'], 4);
    const out = join(dir, 'bounded.webm');
    const handle = await open(out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const result = await small.convert(input, handle.fd);
      assert.equal(result.ok, false);
      assert.ok(!result.ok && ['output', 'crashed'].includes(result.reason), JSON.stringify(result));
      assert.ok(!result.ok && /^(exit \d+|SIG[A-Z0-9]+)/.test(result.detail ?? '') && !result.detail!.includes(dir), JSON.stringify(result));
    } finally { await handle.close(); }
    assert.ok((await stat(out)).size <= 4096);
  });
});
