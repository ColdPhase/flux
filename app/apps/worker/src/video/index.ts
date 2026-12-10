import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { recordEvent } from '@flux/core';
import { listen, VIDEO_CHANNEL, videoRows, type Database, type VideoJob } from '@flux/db';
import { eventPorts } from '../events.js';
import { createVideoSandbox, playsEverywhere, refusal, VIDEO_LIMITS, type VideoSandbox } from './sandbox.js';

// C-96 (#1761): a sent video of a plain place is converted here into one copy every supported browser plays (VP9 and Opus in WebM). The trigger of
// migration 0127 queues it when its message is sent (and that migration queued the videos already there); this worker wakes on its NOTIFY and converts
// ONE video at a time, in the sandbox (sandbox.ts), at the lowest priority. The original is never changed. The copy is written in the worker's own
// directory of the files volume, checked (probed again: VP9 in WebM), hashed, moved into the objects' layout under a new id and recorded with the video's
// row in one transaction; a video deleted meanwhile hands its copy to the cleanup. A video the sandbox cannot convert (too large, too long, malformed or
// hostile) is `failed` and plays as sent, never tried again; only the worker's own errors (the database, the disk) leave the job for its lease to end.
// Nothing is ever converted without the sandbox: where it cannot be had (no ffmpeg or addon, a kernel without Landlock) each video is `failed` as well,
// the one clear outcome, and the reason is logged once; a video is never left `preparing` for a sandbox that will not come.

type Log = (message: string, details?: Record<string, unknown>) => void;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface VideoConversionOptions {
  db: Database;
  connectionString: string;
  env?: NodeJS.ProcessEnv;
  /** Test support: the sandbox in place of the real one. */
  sandbox?: VideoSandbox;
  log?: Log;
}

async function realDirectory(path: string, create = false) {
  if (create) try { await mkdir(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe attachment directory');
}

async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** The SHA-256 and size of a file, read as a stream. */
async function digest(path: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { for await (const chunk of handle.createReadStream({ autoClose: false })) { hash.update(chunk as Buffer); size += (chunk as Buffer).length; } }
  finally { await handle.close(); }
  return { size, sha256: hash.digest('hex') };
}

export async function startVideoConversion(options: VideoConversionOptions) {
  const { db, connectionString, env = process.env, log = (message, details) => console.warn(message, details ?? {}) } = options;
  const sandbox = options.sandbox ?? createVideoSandbox();
  /** Why this worker converts nothing (its sandbox cannot be had), or null. Set once, logged once; every video is then `failed`, never run unconfined. */
  let sandboxless: string | null = null;
  const refuse = (reason: string) => {
    if (sandboxless) return;
    sandboxless = reason;
    log('Videos are not converted: nothing is converted without its sandbox; each plays as it was sent', { reason });
  };
  if (sandbox.unavailable) refuse(sandbox.unavailable);
  const filesDir = env.FLUX_FILES_DIR ?? '/data/files';
  const attachments = join(filesDir, 'attachments');
  const objects = join(attachments, 'objects');
  // The worker's own directory, on the files volume so a finished copy moves into the objects' layout by a rename; what a dead run left is removed here.
  const work = join(attachments, 'video-work');
  await realDirectory(attachments, true);
  await realDirectory(work, true);
  for (const name of await readdir(work)) await unlink(join(work, name)).catch(() => undefined);
  const rows = videoRows(db);
  let running = false;
  let again = false;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const original = async (job: VideoJob) => {
    if (!UUID.test(job.fileId)) throw new Error('Invalid internal attachment object id');
    for (const path of [attachments, objects, join(objects, job.fileId.slice(0, 2))]) await realDirectory(path);
    const path = join(objects, job.fileId.slice(0, 2), job.fileId);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== job.size) throw new Error('The stored video is missing or is not the size it was stored with');
    return path;
  };

  // The pages that drew the video while it was `preparing` learn that it is done (`<place>.video_ready.v1`, about the space, the conversation or the run;
  // the frame then asks for its own video's state). A failure to tell is logged: the video's outcome stands, and a frame reads it again on its next load.
  const announce = async (fileId: string) => {
    try {
      const place = await rows.place(fileId);
      if (place) await db.transaction((tx) => recordEvent(eventPorts(tx), place.actor, place.workspaceId, `${place.kind}.video_ready.v1`, place.objectId, { fileId }));
    } catch (error) { log('A video is done but the pages that show it could not be told', { file: fileId, error: (error as Error).message }); }
  };

  const convertOne = async (job: VideoJob) => {
    const started = Date.now();
    // A failed run is logged with its step and why it ended (its exit code or signal and the last lines it printed, sandbox.ts), never with a path.
    const finish = async (state: 'ready' | 'failed', outcome: string, copy: { id: string; size: number; sha256: string } | null = null,
      failure?: { step: 'probe' | 'convert' | 'check'; detail?: string }) => {
      const took = await rows.finish(job.fileId, state, copy);
      if (took) await announce(job.fileId);
      console.log(JSON.stringify({ job: 'video.convert', file: job.fileId, ms: Date.now() - started, outcome, ...(copy ? { bytes: copy.size } : {}),
        ...(failure ? { step: failure.step, ...(failure.detail ? { detail: failure.detail } : {}) } : {}) }));
    };
    // The kernel would not confine a run (exit 70 of the runner, sandbox.ts): this and every later video plays as sent.
    if (sandboxless) return finish('failed', 'unconfined');
    const input = await original(job);
    const probed = await sandbox.probe(input);
    if (!probed.ok && probed.reason === 'unconfined') refuse(probed.detail || 'the run could not confine itself');
    if (!probed.ok) return finish('failed', probed.reason, null, { step: 'probe', detail: probed.detail });
    // The frame's shape: known as soon as the probe has read the picture, while the copy is still being made.
    if (probed.probe.video) await rows.measured(job.fileId, probed.probe.video.width, probed.probe.video.height);
    if (playsEverywhere(job.container, probed.probe)) return finish('ready', 'plays-everywhere');
    const refused = refusal(probed.probe);
    if (refused) return finish('failed', refused);
    const id = randomUUID();
    const scratch = join(work, id);
    const output = await open(scratch, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let moved = false;
    try {
      let converted;
      try { converted = await sandbox.convert(input, output.fd); await output.sync(); } finally { await output.close(); }
      if (!converted.ok && converted.reason === 'unconfined') refuse(converted.detail || 'the run could not confine itself');
      if (!converted.ok) return await finish('failed', converted.reason, null, { step: 'convert', detail: converted.detail });
      // The copy is checked as it would be served: a WebM whose picture is VP9 within the copy's side.
      const copy = await sandbox.probe(scratch);
      if (!copy.ok || !copy.probe.video || copy.probe.video.codec !== 'vp9' || Math.max(copy.probe.video.width, copy.probe.video.height) > VIDEO_LIMITS.side)
        return await finish('failed', 'the copy is not what was asked for', null, { step: 'check', detail: copy.ok ? undefined : copy.detail });
      const { size, sha256 } = await digest(scratch);
      if (size < 1) return await finish('failed', 'empty');
      const shard = join(objects, id.slice(0, 2));
      await realDirectory(objects);
      await realDirectory(shard, true);
      await rename(scratch, join(shard, id));
      moved = true;
      await syncDirectory(shard);
      await finish('ready', 'converted', { id, size, sha256 });
    } catch (error) {
      // The worker's own failure after the move: the copy no row names is removed, and the job is tried again after its lease.
      if (moved) await unlink(join(objects, id.slice(0, 2), id)).catch(() => undefined);
      throw error;
    } finally {
      if (!moved) await unlink(scratch).catch(() => undefined);
    }
  };

  const tick = async () => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        for (;;) {
          if (stopped) break;
          const job = await rows.claim(VIDEO_LIMITS.leaseMs, VIDEO_LIMITS.attempts);
          if (!job) break;
          try { await convertOne(job); }
          catch (error) { log('A video could not be converted; its job is tried again later', { file: job.fileId, attempt: job.attempts, error: (error as Error).message }); }
        }
      } while (again && !stopped);
      const next = stopped ? null : await rows.nextLeaseEnd(VIDEO_LIMITS.leaseMs);
      if (next) { clearTimeout(retry); retry = setTimeout(() => void tick(), Math.max(0, next.getTime() - Date.now()) + 1000).unref(); }
    } catch (error) {
      log('The video converter could not reach the database; trying again later', { error: (error as Error).message });
      clearTimeout(retry);
      retry = setTimeout(() => void tick(), 30_000).unref();
    } finally {
      running = false;
    }
  };

  const listener = listen(connectionString, VIDEO_CHANNEL, () => void tick(), () => void tick(), (error) => log('Video listener interrupted', { error: error.message }));
  void tick();
  return {
    tick,
    async stop() {
      stopped = true;
      clearTimeout(retry);
      await listener.close();
    },
  };
}
