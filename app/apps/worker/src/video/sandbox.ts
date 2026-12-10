import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The bounds of one conversion (C-96, #1761). ffmpeg parses untrusted bytes, so every run (the probe of the original, the conversion, the probe of the copy)
 * is a process of its own that the kernel bounds before it reads a byte (launcher.ts and `run` of apps/worker/native/sandbox.c): no network, no file
 * opened for writing (the copy is a file the worker opened, handed over as fd 3), nothing read but its libraries and the one input (Landlock, required),
 * nothing executed but itself, its memory, CPU time and output size in the kernel, an empty environment. This process also kills it at the wall time
 * and at the resident-memory bound, reads at most `outputBytes` of what it prints, and runs it at the lowest priority, so the API, file reading, OCR,
 * handwriting and jobs always go first. ffmpeg itself is told to open only `file` (and the `fd` of the copy), only the MP4/MOV and WebM demuxers and only
 * the decoders below, and to decode no picture larger than `pixels`.
 */
export const VIDEO_LIMITS = {
  /** A video longer than this (or whose length its container does not say) is not converted: it plays as sent. */
  seconds: 30 * 60,
  /** The largest picture decoded: a 4K phone video. */
  pixels: 3840 * 2160,
  /** The copy's longest side. */
  side: 1280,
  memoryBytes: 320 * 1024 * 1024,
  cpuSeconds: 2 * 60 * 60,
  timeoutMs: 60 * 60_000,
  /** The copy's largest size: its run is killed by the kernel past it. */
  outputBytes: 512 * 1024 * 1024,
  probe: { memoryBytes: 192 * 1024 * 1024, cpuSeconds: 30, timeoutMs: 60_000, outputBytes: 64 * 1024 },
  /** A job's lease: a worker that died mid-run leaves its video to be claimed again after it, three times at most. */
  leaseMs: 75 * 60_000,
  attempts: 3,
} as const;

/** The demuxers (MP4/MOV and WebM, what C-61 stores as a video) and the decoders ffmpeg may open. */
export const VIDEO_FORMATS = 'mov,matroska';
export const VIDEO_DECODERS = 'h264,hevc,mpeg4,vp8,vp9,libdav1d,aac,mp3,opus,vorbis,flac,alac,pcm_s16le,pcm_s16be,pcm_s24le';

export type VideoFailure = 'timeout' | 'memory' | 'output' | 'crashed' | 'unconfined';
export interface VideoProbe { durationSeconds: number | null; video: { codec: string; width: number; height: number } | null; audio: string[] }
export type ProbeResult = { ok: true; probe: VideoProbe } | { ok: false; reason: VideoFailure; detail?: string };
export type ConvertResult = { ok: true } | { ok: false; reason: VideoFailure; detail?: string };

export interface VideoSandbox {
  /** Why nothing can be converted here, or null when the sandbox and ffmpeg are in place. */
  unavailable: string | null;
  probe(path: string): Promise<ProbeResult>;
  /** Converts `path` into VP9 and Opus in WebM, written to `output` (an open file descriptor). */
  convert(path: string, output: number): Promise<ConvertResult>;
}

export interface VideoSandboxOptions { addon?: string; ffmpeg?: string; ffprobe?: string; node?: string; timeoutMs?: number; memoryBytes?: number; /** Test support: the copy's bound in place of `VIDEO_LIMITS.outputBytes`. */ outputBytes?: number }

const here = dirname(fileURLToPath(import.meta.url));
const workerRoot = join(here, '..', '..');
const UNCONFINED = 70;
/** The lowest priority: a conversion never takes the CPU from anything else. */
const NICENESS = 19;

function residentBytes(pid: number): number {
  try { return Number(readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096; } catch { return 0; }
}

/** The musl dynamic loader the programs start with (Alpine): it must be executable for them. */
function loader(): string | null {
  try { const name = readdirSync('/lib').find((entry) => entry.startsWith('ld-musl-')); return name ? join('/lib', name) : null; } catch { return null; }
}

export function createVideoSandbox(options: VideoSandboxOptions = {}): VideoSandbox {
  const addon = options.addon ?? join(workerRoot, 'native', 'sandbox.node');
  const ffmpeg = options.ffmpeg ?? '/usr/bin/ffmpeg';
  const ffprobe = options.ffprobe ?? '/usr/bin/ffprobe';
  const node = options.node ?? process.execPath;
  const launcher = [join(here, 'launcher.js'), join(workerRoot, 'dist', 'video', 'launcher.js')].find((path) => existsSync(path)) ?? null;
  const ld = loader();
  const unavailable = process.platform !== 'linux' ? 'converting videos needs Linux'
    : !existsSync(ffmpeg) || !existsSync(ffprobe) ? `ffmpeg is not installed (${ffmpeg}, ${ffprobe})`
      : !existsSync(addon) ? `the kernel sandbox is not built (${addon})`
        : !launcher ? 'the video launcher is not built (apps/worker/dist/video/launcher.js)'
          : !ld ? 'the musl dynamic loader was not found in /lib' : null;

  type Ran = { ok: true; out: Buffer } | { ok: false; reason: VideoFailure; detail?: string };
  const run = (program: string, args: readonly string[], input: string, bounds: { memoryBytes: number; cpuSeconds: number; timeoutMs: number; outputBytes: number },
    output?: number) => new Promise<Ran>((resolve) => {
    const config = JSON.stringify({ memoryBytes: bounds.memoryBytes, cpuSeconds: bounds.cpuSeconds, outputBytes: output === undefined ? 1 : options.outputBytes ?? VIDEO_LIMITS.outputBytes,
      reads: ['/lib', '/usr/lib', input], executables: [program, ld], path: program, argv: [program, ...args] });
    // The launcher may read itself, the addon and the package.json that says how its files load, and nothing else; it runs no child and no worker.
    const permissions = ['--permission', `--allow-fs-read=${launcher}`, `--allow-fs-read=${addon}`, `--allow-fs-read=${join(workerRoot, 'package.json')}`, '--allow-addons'];
    const child = spawn(node, [...permissions, launcher!, addon, config], { stdio: ['ignore', 'pipe', 'pipe', ...(output === undefined ? [] : [output])], env: {}, cwd: '/', windowsHide: true });
    if (child.pid) try { setPriority(child.pid, NICENESS); } catch { /* the default priority */ }
    const out: Buffer[] = [];
    let size = 0;
    let diagnostics = '';
    let verdict: VideoFailure | null = null;
    let settled = false;
    const stop = (reason: VideoFailure) => { if (!verdict) { verdict = reason; child.kill('SIGKILL'); } };
    // The launcher is Node until it becomes the program: its own memory is not the program's, so the watch starts once it has.
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs ?? bounds.timeoutMs);
    const watch = setInterval(() => { if (child.pid && residentBytes(child.pid) > (options.memoryBytes ?? bounds.memoryBytes) && becameProgram(child.pid, program)) stop('memory'); }, 250);
    const done = (result: Ran) => { if (!settled) { settled = true; clearTimeout(timer); clearInterval(watch); resolve(result); } };
    child.stdout!.on('data', (chunk: Buffer) => { size += chunk.length; if (size > bounds.outputBytes) stop('output'); else out.push(chunk); });
    child.stderr!.on('data', (chunk: Buffer) => { if (diagnostics.length < 2048) diagnostics += chunk.toString('utf8', 0, 512); });
    child.on('error', (error) => done({ ok: false, reason: 'crashed', detail: error.message }));
    child.on('close', (code, signal) => {
      if (verdict) return done({ ok: false, reason: verdict });
      if (code === UNCONFINED) return done({ ok: false, reason: 'unconfined', detail: diagnostics.trim().slice(0, 300) });
      // SIGXFSZ: the copy reached its bound in the kernel; SIGXCPU or SIGKILL after it: its CPU time.
      if (signal === 'SIGXFSZ') return done({ ok: false, reason: 'output' });
      if (signal === 'SIGXCPU') return done({ ok: false, reason: 'timeout' });
      if (code !== 0) return done({ ok: false, reason: 'crashed', detail: `${signal ?? `exit ${code}`}: ${diagnostics.trim().slice(0, 300)}` });
      return done({ ok: true, out: Buffer.concat(out) });
    });
  });

  const common = ['-nostdin', '-hide_banner', '-v', 'error', '-protocol_whitelist', 'file,fd', '-format_whitelist', VIDEO_FORMATS, '-codec_whitelist', VIDEO_DECODERS];
  return {
    unavailable,
    async probe(path) {
      if (unavailable) throw new Error(unavailable);
      const ran = await run(ffprobe, [...common.slice(1), '-show_entries', 'stream=codec_type,codec_name,width,height:stream_side_data=rotation:format=duration', '-of', 'json', `file:${path}`],
        path, VIDEO_LIMITS.probe);
      if (!ran.ok) return ran;
      try { return { ok: true, probe: probed(JSON.parse(ran.out.toString('utf8'))) }; }
      catch { return { ok: false, reason: 'crashed', detail: 'ffprobe answered with something that is not JSON' }; }
    },
    async convert(path, output) {
      if (unavailable) throw new Error(unavailable);
      const side = VIDEO_LIMITS.side;
      const ran = await run(ffmpeg, [...common, '-threads', '1', '-filter_threads', '1', '-max_pixels', String(VIDEO_LIMITS.pixels), '-i', `file:${path}`,
        '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
        '-vf', `scale=w=min(${side}\\,iw):h=min(${side}\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p`,
        '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-lag-in-frames', '0', '-b:v', '0', '-crf', '34', '-threads', '2',
        '-c:a', 'libopus', '-b:a', '96k', '-ac', '2', '-t', String(VIDEO_LIMITS.seconds), '-f', 'webm', '-fd', '3', 'fd:'],
      path, { memoryBytes: VIDEO_LIMITS.memoryBytes, cpuSeconds: VIDEO_LIMITS.cpuSeconds, timeoutMs: VIDEO_LIMITS.timeoutMs, outputBytes: 64 * 1024 }, output);
      return ran.ok ? { ok: true } : ran;
    },
  };
}

/** Whether the child is already the program (its executable), not the Node launcher it starts as. */
function becameProgram(pid: number, program: string): boolean {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] === program; } catch { return false; }
}

/** Whether the stream's display matrix turns its picture a quarter or three quarters of a turn. */
function turned(stream: Record<string, unknown>): boolean {
  const list = Array.isArray(stream.side_data_list) ? stream.side_data_list.slice(0, 8) as Record<string, unknown>[] : [];
  return list.some((item) => typeof item?.rotation === 'number' && Math.abs(Math.round(item.rotation)) % 180 === 90);
}

/** What ffprobe said, kept only as plain values within bounds. */
function probed(value: unknown): VideoProbe {
  const { streams, format } = (value ?? {}) as { streams?: unknown; format?: { duration?: unknown } };
  const list = Array.isArray(streams) ? streams.slice(0, 64) as Record<string, unknown>[] : [];
  const text = (item: unknown) => typeof item === 'string' && /^[a-z0-9_]{1,32}$/.test(item) ? item : null;
  const whole = (item: unknown) => Number.isInteger(item) && (item as number) > 0 && (item as number) <= 65_536 ? item as number : null;
  const first = list.find((stream) => stream.codec_type === 'video' && text(stream.codec_name) && whole(stream.width) && whole(stream.height));
  const duration = Number(format?.duration);
  return {
    durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
    // A phone's video is stored as it was filmed and turned by a flag: its picture as a person sees it (and as the copy is made, upright) swaps the sides at 90 or 270 degrees.
    video: first ? (turned(first) ? { codec: text(first.codec_name)!, width: whole(first.height)!, height: whole(first.width)! } : { codec: text(first.codec_name)!, width: whole(first.width)!, height: whole(first.height)! }) : null,
    audio: list.filter((stream) => stream.codec_type === 'audio').map((stream) => text(stream.codec_name)).filter((name): name is string => !!name),
  };
}

/** C-96: an original every supported browser already plays (WebM, VP8 or VP9, Opus or Vorbis or no sound) needs no copy. */
export const playsEverywhere = (container: string, probe: VideoProbe) => container === 'webm' && !!probe.video && ['vp8', 'vp9'].includes(probe.video.codec)
  && probe.audio.every((codec) => codec === 'opus' || codec === 'vorbis');

/** Why a video is not converted (it plays as sent), or null when it is within the bounds. */
export function refusal(probe: VideoProbe): string | null {
  if (!probe.video) return 'no picture the converter can decode';
  if (probe.video.width * probe.video.height > VIDEO_LIMITS.pixels) return 'larger than 3840 × 2160';
  if (probe.durationSeconds === null) return 'its length is not known';
  if (probe.durationSeconds > VIDEO_LIMITS.seconds) return 'longer than 30 minutes';
  return null;
}
