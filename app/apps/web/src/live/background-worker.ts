/**
 * The camera background's worker (#1742, C-92): segmentation and drawing run here, never on the page's main thread, so a background
 * costs the page no long task. It is a classic worker: MediaPipe loads its WebAssembly loader with `importScripts` when there is no
 * document. The page hands it the camera's frames and the sink of the processed track as transferred streams
 * (`MediaStreamTrackProcessor.readable`, `MediaStreamTrackGenerator.writable`); a frame leaves only after it was drawn over its
 * background, so the camera's plain picture never reaches the processed track. Every file comes from Flux (`assets` of `start`).
 */
import { FilesetResolver, ImageSegmenter } from '@mediapipe/tasks-vision';
import { setupGl } from './background-gl.js';
import type { FromWorker, ToWorker, WorkerScene } from './background-protocol.js';

const scope = self as unknown as { onmessage: ((event: MessageEvent<ToWorker>) => void) | null; postMessage(message: FromWorker): void };
const post = (message: FromWorker) => scope.postMessage(message);

const canvas = new OffscreenCanvas(1, 1);
let gl: ReturnType<typeof setupGl> | null = null;
let segmenter: ImageSegmenter | null = null;
const pictures = new Map<string, Promise<ImageBitmap>>();
/** The pipe that runs now; a newer start or a stop ends it. */
let warned = false;
let pipe: { reader: ReadableStreamDefaultReader<VideoFrame>; writer: WritableStreamDefaultWriter<VideoFrame> } | null = null;

function picture(url: string): Promise<ImageBitmap> {
  let loading = pictures.get(url);
  if (!loading) {
    loading = fetch(url).then((response) => {
      if (!response.ok) throw new Error(`The picture did not load (${response.status}).`);
      return response.blob();
    }).then((blob) => createImageBitmap(blob));
    loading.catch(() => pictures.delete(url));
    pictures.set(url, loading);
  }
  return loading;
}

async function scene(next: WorkerScene) {
  await gl!.setScene('blur' in next ? { blur: next.blur } : { picture: await picture(next.picture) });
}

/** The segmenter and the drawing, made once for the worker's life; a new camera (a device change) reuses them. */
async function prepare(assets: { mediapipe: string; model: string }) {
  if (segmenter) return;
  gl ??= setupGl(canvas);
  const files = await FilesetResolver.forVisionTasks(assets.mediapipe);
  segmenter = await ImageSegmenter.createFromOptions(files, {
    baseOptions: { modelAssetPath: assets.model, delegate: 'GPU' },
    canvas, runningMode: 'VIDEO', outputCategoryMask: false, outputConfidenceMasks: true,
  });
}

/** One frame: the mask, the background, the frame over it. Null when it could not be made; the plain frame is never passed on. */
async function process(frame: VideoFrame): Promise<VideoFrame | null> {
  if (!gl || !segmenter || frame.codedWidth === 0 || frame.codedHeight === 0) return null;
  gl.begin(frame);
  let masked = false;
  // Synchronous: the callback runs before it returns, and its masks are valid only inside it.
  segmenter.segmentForVideo(frame, performance.now(), (result) => {
    const masks = result.confidenceMasks;
    const mask = masks?.[0];
    // Several masks are one per category, the background first; one mask is the person.
    if (mask) { gl!.mask(mask.getAsWebGLTexture(), (masks?.length ?? 0) > 1); masked = true; }
    result.close();
  });
  if (!masked) return null;
  await gl.render();
  return new VideoFrame(canvas, { timestamp: frame.timestamp });
}

async function run(readable: ReadableStream<VideoFrame>, writable: WritableStream<VideoFrame>) {
  const current = { reader: readable.getReader(), writer: writable.getWriter() };
  pipe = current;
  try {
    for (;;) {
      const { value: frame, done } = await current.reader.read();
      if (done || pipe !== current) { frame?.close(); break; }
      const started = performance.now();
      let out: VideoFrame | null = null;
      try { out = await process(frame); }
      catch (error) {
        out = null;
        // The frame is dropped, never passed on plain; the first failure is told to the page for its console.
        if (!warned) { warned = true; post({ type: 'warn', message: error instanceof Error ? error.message : String(error) }); }
      } finally { frame.close(); }
      if (!out) continue;
      const ms = performance.now() - started;
      if (pipe !== current) { out.close(); break; }
      await current.writer.write(out);
      post({ type: 'frame', ms });
    }
  } catch { /* the page stopped the camera or the processed track */ }
  finally { void end(current); }
}

/** Ends a pipe: stops reading the camera (its track keeps going) and closes the processed track's sink. */
async function end(current: NonNullable<typeof pipe>) {
  if (pipe === current) pipe = null;
  await current.reader.cancel().catch(() => undefined);
  await current.writer.close().catch(() => undefined);
}

let queue: Promise<unknown> = Promise.resolve();

scope.onmessage = (event) => {
  const message = event.data;
  // One message at a time, in order: a scene chosen during a start applies after it.
  queue = queue.then(async () => {
    try {
      if (message.type === 'start') {
        if (pipe) await end(pipe);
        await prepare(message.assets);
        await scene(message.scene);
        void run(message.readable, message.writable);
      } else if (message.type === 'scene') {
        await scene(message.scene);
      } else if (message.type === 'stop') {
        if (pipe) await end(pipe);
      } else {
        if (pipe) await end(pipe);
        segmenter?.close();
        segmenter = null;
        gl?.release();
        gl = null;
      }
      post({ type: 'done', id: message.id });
    } catch (error) {
      post({ type: 'failed', id: message.id, message: error instanceof Error ? error.message : String(error) });
    }
  });
};
