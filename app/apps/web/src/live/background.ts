/**
 * The call's background processing (#1708, C-86; off the main thread since #1742, C-92), loaded the first time a background other than
 * None is chosen: the processor, its worker and the files they need, all served by Flux. Nothing here is requested before then, and
 * nothing from any other site, ever.
 *
 * The processor is LiveKit's `TrackProcessor` (set with `track.setProcessor`). The page only wires streams: the camera's frames
 * (`MediaStreamTrackProcessor.readable`) and the processed track's sink (`MediaStreamTrackGenerator.writable`) are transferred to one
 * dedicated worker (`background-worker.ts`), which segments, draws and writes each frame; the page does no work per frame.
 */
import type { ProcessorOptions, Track, TrackProcessor } from 'livekit-client';
import model from '../../background/selfie_segmenter.tflite?url';
import sand from '../../background/background-sand.webp?no-inline';
import slate from '../../background/background-slate.webp?no-inline';
import type { FromWorker, ToWorker, WorkerScene } from './background-protocol.js';

/** MediaPipe's loader script and WebAssembly (the SIMD build), copied from the pinned package by `build/mediapipe-plugin.ts`. */
const MEDIAPIPE_DIR: string = __FLUX_MEDIAPIPE_DIR__;
/** The two pictures made for Flux (`background/make_pictures.py`). */
const PICTURES = { sand, slate } as const;

/** Blur and its radius in pixels of the frame, or one of Flux's pictures. */
export type Scene = { blur: number } | { picture: keyof typeof PICTURES };

// Chromium's insertable streams (MediaStreamTrack Insertable Media Processing), on the window: not in TypeScript's DOM library.
interface TrackProcessorStream { readable: ReadableStream<VideoFrame> }
interface TrackGenerator extends MediaStreamTrack { writable: WritableStream<VideoFrame> }
type Streams = {
  MediaStreamTrackProcessor: new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => TrackProcessorStream;
  MediaStreamTrackGenerator: new (init: { kind: 'video' }) => TrackGenerator;
};

const decoded = new Map<keyof typeof PICTURES, Promise<ImageBitmap>>();
/** A picture is decoded once, by an image element (Flux's own file, no hand-written request), and copied to the worker with each scene. */
function decode(name: keyof typeof PICTURES): Promise<ImageBitmap> {
  let loading = decoded.get(name);
  if (!loading) {
    const image = new Image();
    image.src = PICTURES[name];
    loading = image.decode().then(() => createImageBitmap(image));
    loading.catch(() => decoded.delete(name));
    decoded.set(name, loading);
  }
  return loading;
}

const toWorker = async (scene: Scene): Promise<WorkerScene> => ('blur' in scene ? { blur: scene.blur } : { picture: await decode(scene.picture) });

export class BackgroundProcessor implements TrackProcessor<Track.Kind.Video> {
  readonly name = 'flux-background';
  processedTrack?: MediaStreamTrack;
  private worker: Worker | null = null;
  private generator: TrackGenerator | null = null;
  private next = 0;
  /** The camera track this pipe reads, and when the pipe was last handed to the worker (`performance.now()`): the page's no-frame watchdog (C-92). */
  private source: MediaStreamTrack | null = null;
  startedAt = 0;
  private readonly waiting = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();

  /** `onFrame` is told the milliseconds of each processed frame (the worker's own measure: segmentation and drawing). */
  constructor(private scene: Scene, private readonly onFrame: (ms: number) => void) {}

  private spawn(): Worker {
    // A classic worker (MediaPipe's loader needs `importScripts`), bundled by Vite as its own file under /assets/.
    const worker = new Worker(new URL('./background-worker.ts', import.meta.url), { name: 'flux-background' });
    worker.onmessage = (event: MessageEvent<FromWorker>) => {
      const message = event.data;
      if (message.type === 'frame') { this.onFrame(message.ms); return; }
      if (message.type === 'warn') { console.warn('The camera background dropped a frame:', message.message); return; }
      const waiter = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      if (message.type === 'done') waiter?.resolve(); else waiter?.reject(new Error(message.message));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      for (const waiter of this.waiting.values()) waiter.reject(new Error(event.message || 'The background worker failed.')); // i18n-skip: a developer's error, logged and never shown
      this.waiting.clear();
    };
    return worker;
  }

  private send(message: ToWorker, transfer: Transferable[] = []): Promise<void> {
    const worker = (this.worker ??= this.spawn());
    return new Promise<void>((resolve, reject) => {
      this.waiting.set(message.id, { resolve, reject });
      worker.postMessage(message, transfer);
    });
  }

  /** The camera is delivering frames to the worker, as far as the page can tell: its track is live, not muted by the system and not switched off. */
  get cameraGivesFrames(): boolean {
    const source = this.source;
    return !!source && source.readyState === 'live' && !source.muted && source.enabled;
  }

  /** Starts processing this camera track: resolves when the worker is ready, before its first processed frame. */
  async init(opts: ProcessorOptions<Track.Kind.Video>): Promise<void> {
    this.source = opts.track;
    const streams = globalThis as unknown as Streams;
    const source = new streams.MediaStreamTrackProcessor({ track: opts.track });
    const generator = new streams.MediaStreamTrackGenerator({ kind: 'video' });
    this.retire();
    this.generator = generator;
    this.processedTrack = generator;
    await this.send({ type: 'start', id: ++this.next, readable: source.readable, writable: generator.writable, scene: await toWorker(this.scene),
      assets: { mediapipe: new URL(MEDIAPIPE_DIR, location.href).href, model: new URL(model, location.href).href } },
    [source.readable as unknown as Transferable, generator.writable as unknown as Transferable]);
    this.startedAt = performance.now();
  }

  /** A new camera track (a device change): the same worker and model go on with it. */
  async restart(opts: ProcessorOptions<Track.Kind.Video>): Promise<void> {
    await this.init(opts);
  }

  /** Changes what is behind the person without a new track; the last frame stays until the new background is ready. */
  async switchTo(scene: Scene): Promise<void> {
    this.scene = scene;
    await this.send({ type: 'scene', id: ++this.next, scene: await toWorker(scene) });
  }

  async destroy(): Promise<void> {
    this.retire();
    const worker = this.worker;
    if (!worker) return;
    try { await Promise.race([this.send({ type: 'close', id: ++this.next }), new Promise((resolve) => setTimeout(resolve, 2000))]); }
    catch { /* the worker is ended below either way */ }
    worker.terminate();
    this.worker = null;
    this.waiting.clear();
  }

  /** The previous processed track is ended; its pipe in the worker ends with it. */
  private retire() {
    this.generator?.stop();
    this.generator = null;
  }
}
