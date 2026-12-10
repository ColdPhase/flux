import { createLocalVideoTrack, type LocalVideoTrack, type VideoResolution } from 'livekit-client';
import type { DeviceChoice } from './audio-prefs.js';
import { say, type Say } from '../i18n/say.js';
import {
  backgroundWord, median, missingCameraNote, readCamera, simdSupported, slowPercentile, tooSlow, SLOW_WARMUP, writeCamera,
  type Background, type CameraPrefs,
} from './camera-prefs.js';

/**
 * The camera of a call (#1708, C-86): its device and its background are one choice, made once and remembered on this browser. It is the
 * only module that changes the camera's capture or its background, for the preview before a call and for the call itself, like `CallAudio`
 * for sound; the interface reads a plain snapshot and calls a few verbs. A background is made on this device, before anything is sent.
 *
 * - A camera with a background is handed out only after its first processed frame: the worker passes on no frame it has not drawn over
 *   its background (`background-worker.ts`), and waiting for the first one also proves the background works on this device. The preview
 *   has run it by the time Join publishes the same track.
 * - A background chosen while the camera is already sending applies when the processor is ready; until then the plain picture is what
 *   goes out, and the snapshot says so (`exposed`).
 * - None removes the processor, so a camera without a background costs nothing.
 * - Where the browser cannot do it, or the processor cannot start, the camera works as it is and the snapshot says it cannot (`canBackground`).
 * - After the first frame a watchdog watches the processed frames: when none comes for `STALL_MS` while the camera is still giving frames
 *   (a lost GPU, every frame failing), it takes the same single path as a failed start (`fail`): the plain camera, the same sentence. No retry.
 */

/** Up to 1080p30; simulcast sends smaller layers too, and only the layers someone shows (#59 §7). */
export const CAMERA_CAPTURE: VideoResolution = { width: 1920, height: 1080, frameRate: 30 };
/** The longest the first processed frame is waited for: the files, the model and the first frames on a slow device. */
const READY_MS = 15_000;
/** No processed frame for this long while the camera gives frames: the background has stopped (C-92). A frame takes tens of milliseconds and a healthy camera
 *  gives one every 0.2 s at worst, so 3 s is over ten times the slowest normal gap and rides out a GC or GPU hiccup of a second or two; a false trip costs
 *  the background until the page is loaded again, a late one a frozen picture for others, so it is neither shorter nor much longer. */
const STALL_MS = 3000;
/** How often the watchdog looks; a stall is found within STALL_MS + this. */
const WATCH_MS = 1000;
/** How often the rule for a slow device is read, in frames. */
const SLOW_EVERY = 10;
/** A calm blur: the subject stays sharp and the room is soft enough that nobody can read what is behind. */
const BLUR_RADIUS = 12;

export interface CameraSnapshot {
  devices: DeviceChoice[];
  /** What the select shows: a device id, or `default`. */
  deviceId: string;
  background: Background;
  /** This browser can change the background, and the processor started (or has not failed yet). */
  canBackground: boolean;
  /** The files and the processor are being made ready for the background that was chosen. */
  preparing: boolean;
  /** A camera that is being sent shows the plain picture until the background is ready. */
  exposed: boolean;
  /** The device cannot keep a background at 15 frames a second. */
  slow: boolean;
  /** A calm sentence to keep in view while the choice is open (a camera that went missing). */
  notice: Say | null;
  /** More than one camera: Switch camera on a phone. */
  several: boolean;
}

type Wrapper = import('./background.js').BackgroundProcessor;

interface Running {
  processor: Wrapper;
  /** Milliseconds of each processed frame, the newest last (the worker's own measure: segmentation and drawing). */
  times: number[];
  frames: number;
  ready: boolean;
  /** When the newest processed frame arrived (`performance.now()`); the watchdog's clock. */
  last: number;
}

/**
 * One rule, asked of the browser and not read from a table (C-92): a background is made in a worker, so the browser must hand a camera's
 * frames to a worker and take the processed ones back (`MediaStreamTrackProcessor` and `MediaStreamTrackGenerator` on the page, whose
 * streams are transferred), draw with WebGL 2 on an `OffscreenCanvas`, and run WebAssembly SIMD (the only MediaPipe build served).
 */
export function browserCanProcess(): boolean {
  try {
    const streams = globalThis as { MediaStreamTrackGenerator?: unknown; MediaStreamTrackProcessor?: unknown };
    if (typeof streams.MediaStreamTrackProcessor !== 'function' || typeof streams.MediaStreamTrackGenerator !== 'function') return false;
    if (typeof Worker === 'undefined' || typeof VideoFrame === 'undefined' || typeof createImageBitmap === 'undefined') return false;
    if (typeof OffscreenCanvas === 'undefined' || !new OffscreenCanvas(1, 1).getContext('webgl2')) return false;
    return simdSupported();
  } catch { return false; }
}

function storage(): Storage | null {
  try { return localStorage; } catch { return null; }
}

const errorName = (error: unknown) => (error instanceof DOMException || error instanceof Error ? error.name : '');

/** The real cameras: usable ids only. */
function realCameras(list: MediaDeviceInfo[]): DeviceChoice[] {
  return list.filter((device) => device.kind === 'videoinput' && device.deviceId !== '').map((device) => ({ id: device.deviceId, label: device.label }));
}

/** What the select lists: the default first, then each camera under its name, or "Camera 2" while the browser hides names. */
function listed(real: DeviceChoice[]): DeviceChoice[] {
  let count = 0;
  return [{ id: 'default', label: '', say: say('call.default') }, ...real.map((device) => (device.label ? device : { id: device.id, label: '', say: say('call.camera.numbered', { n: ++count }) }))];
}

export class CameraControl {
  private prefs: CameraPrefs = readCamera(storage());
  private known: DeviceChoice[] = [];
  private notice: Say | null = null;
  private processable = browserCanProcess();
  private preparing = 0;
  private slow = false;
  /** The camera tracks this choice applies to: the preview's, and the call's once it is published. */
  private readonly tracks = new Map<LocalVideoTrack, Running | null>();
  /** Tracks that are being sent: until their background is ready they show the plain picture. */
  private readonly sending = new Set<LocalVideoTrack>();
  private resolution: VideoResolution = CAMERA_CAPTURE;
  private library: Promise<typeof import('./background.js')> | null = null;
  private snapshot: CameraSnapshot;
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.snapshot = this.build();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  // ---- Devices ----

  async refreshDevices(): Promise<void> {
    let list: MediaDeviceInfo[];
    try { list = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
    this.known = realCameras(list);
    // A remembered camera that is no longer there: the default, and one calm sentence.
    if (this.prefs.id && this.known.length > 0 && !this.known.some((device) => device.id === this.prefs.id)) this.forget();
    this.emit();
  }

  private forget() {
    const label = this.prefs.label;
    this.setPrefs({ ...this.prefs, id: null, label: null });
    this.notice = missingCameraNote(label);
  }

  /** Options for capturing the camera with what the person chose. A restart without a device is the default one. */
  private options(resolution = this.resolution) {
    return this.prefs.id ? { resolution, deviceId: { exact: this.prefs.id } } : { resolution };
  }

  /**
   * Captures the camera for the preview or for publishing, with its background already made when one is chosen. A chosen device that cannot
   * start falls back to the default one. The caller owns the track and stops it; `release` is for the choice to forget it.
   */
  async capture(resolution: VideoResolution = CAMERA_CAPTURE): Promise<LocalVideoTrack> {
    this.resolution = resolution;
    await this.refreshDevices();
    let track: LocalVideoTrack;
    try { track = await createLocalVideoTrack(this.options()); }
    catch (error) {
      if (!this.prefs.id || !['OverconstrainedError', 'NotFoundError'].includes(errorName(error))) throw error;
      this.forget();
      track = await createLocalVideoTrack(this.options());
    }
    this.tracks.set(track, null);
    void this.refreshDevices();
    try { await this.apply(track); }
    catch (error) { this.release(track); track.stop(); throw error; }
    return track;
  }

  /** The track is being sent (published) from now on, or no longer: a background that is not ready shows the plain picture meanwhile. */
  sendingNow(track: LocalVideoTrack, on: boolean) {
    if (on) this.sending.add(track); else this.sending.delete(track);
    this.emit();
  }

  /** The track is gone: its processor went with it (`LocalTrack.stop` destroys it). */
  release(track: LocalVideoTrack) {
    this.tracks.delete(track);
    this.sending.delete(track);
    this.refreshSlow();
    this.emit();
  }

  async setDevice(id: string): Promise<void> {
    const wanted = id === 'default' ? null : id;
    this.notice = null;
    this.setPrefs({ ...this.prefs, id: wanted, label: wanted ? this.known.find((device) => device.id === wanted)?.label || null : null });
    for (const track of this.live()) await this.restart(track);
  }

  /** The next camera in the list, for a phone with a front and a back one. */
  async next(): Promise<void> {
    const ids = this.known.map((device) => device.id);
    if (ids.length < 2) return;
    const at = ids.indexOf(this.prefs.id ?? ids[0]!);
    await this.setDevice(ids[(at + 1) % ids.length]!);
  }

  private async restart(track: LocalVideoTrack) {
    try { await track.restartTrack(this.options()); return; } catch { /* the default camera is tried next */ }
    this.forget();
    try { await track.restartTrack(this.options()); } catch { /* the track's own ending tells the person */ }
  }

  // ---- The background ----

  async setBackground(background: Background): Promise<void> {
    if (background === this.prefs.background) return;
    this.setPrefs({ ...this.prefs, background });
    for (const track of this.live()) await this.apply(track);
  }

  /** The tracks that are still capturing; a stopped one is forgotten. */
  private live(): LocalVideoTrack[] {
    for (const track of [...this.tracks.keys()]) {
      if (track.mediaStreamTrack.readyState === 'ended') this.release(track);
    }
    return [...this.tracks.keys()];
  }

  private load() {
    return (this.library ??= import('./background.js').catch((error: unknown) => { this.library = null; throw error; }));
  }

  /** Makes the chosen background the one this track shows. Never throws for the background itself: that cannot start, and the camera goes on without it. */
  private async apply(track: LocalVideoTrack): Promise<void> {
    const wanted = this.prefs.background;
    const running = this.tracks.get(track) ?? null;
    if (wanted === 'none' || !this.processable) {
      if (running) {
        this.tracks.set(track, null);
        try { await track.stopProcessor(); } catch { /* the camera's own ending tells the person */ }
        this.refreshSlow();
      }
      return;
    }
    this.preparing += 1;
    this.emit();
    try {
      const library = await this.load();
      const scene = wanted === 'blur' ? { blur: BLUR_RADIUS } : { picture: wanted };
      if (running && track.getProcessor() === running.processor) { await running.processor.switchTo(scene); return; }
      const entry: Running = { processor: undefined as unknown as Wrapper, times: [], frames: 0, ready: false, last: 0 };
      let first!: () => void;
      const processed = new Promise<void>((resolve) => { first = resolve; });
      entry.processor = new library.BackgroundProcessor(scene, (ms) => {
        entry.frames += 1;
        entry.last = performance.now();
        if (entry.frames > SLOW_WARMUP) entry.times.push(ms);
        if (entry.times.length > 120) entry.times.splice(0, entry.times.length - 60);
        if (!entry.ready) { entry.ready = true; first(); }
        if (entry.frames % SLOW_EVERY === 0) this.refreshSlow();
      });
      try { await track.setProcessor(entry.processor); }
      catch (error) { void entry.processor.destroy(); throw error; }
      this.tracks.set(track, entry);
      let timer = 0;
      const late = new Promise<never>((_resolve, reject) => { timer = window.setTimeout(() => reject(new Error('The background did not start in time.')), READY_MS); });
      try { await Promise.race([processed, late]); } finally { window.clearTimeout(timer); }
      this.watch(track, entry);
    } catch (error) {
      // The files did not load, the GPU would not start the model, or the first frame never came.
      await this.fail(track, error instanceof Error ? error.message : String(error));
    } finally {
      this.preparing -= 1;
      this.emit();
    }
  }

  /**
   * The one way a background fails, whether it never started or stopped later: this browser cannot change the background. The camera goes on
   * as it is (the processor is removed, so others see the plain moving picture) and the choice says so; the next load of the page tries
   * again, and nothing here retries. The reason is left in the console for support.
   */
  private async fail(track: LocalVideoTrack, reason: string): Promise<void> {
    console.warn('The camera background could not go on:', reason);
    this.processable = false;
    this.tracks.set(track, null);
    this.emit();
    try { await track.stopProcessor(); } catch { /* nothing to stop */ }
  }

  /** The no-frame watchdog: runs while this entry is the track's processor, and ends with it (a new background, None, a stopped camera). */
  private watch(track: LocalVideoTrack, entry: Running) {
    let looked = performance.now();
    entry.last = looked;
    const timer = window.setInterval(() => {
      const now = performance.now();
      // The page itself was paused (a sleeping laptop, a frozen tab): it says nothing about the worker, so it counts from now.
      const paused = now - looked > STALL_MS;
      looked = now;
      if (this.tracks.get(track) !== entry || track.mediaStreamTrack.readyState === 'ended') { window.clearInterval(timer); return; }
      // A camera that gives no frames (muted by the system, switched off, being restarted) is not the background's doing; it counts from when it is back.
      if (paused || !entry.processor.cameraGivesFrames) { entry.last = now; return; }
      if (now - Math.max(entry.last, entry.processor.startedAt) < STALL_MS) return;
      window.clearInterval(timer);
      void this.fail(track, 'No processed frame came for 3 seconds.'); // i18n-skip: a developer's reason, logged and never shown
    }, WATCH_MS);
  }

  private refreshSlow() {
    const slow = [...this.tracks.values()].some((entry) => !!entry && tooSlow(entry.times));
    if (slow === this.slow) return;
    this.slow = slow;
    this.emit();
  }

  /** The measured cost of the background on this device, for the call's diagnostics; null while none is running. */
  diagnostics(): { background: string; median: number; p95: number } | null {
    for (const entry of this.tracks.values()) {
      if (!entry) continue;
      const mid = median(entry.times);
      const top = slowPercentile(entry.times) ?? mid;
      if (mid !== null && top !== null) return { background: backgroundWord(this.prefs.background), median: mid, p95: top };
    }
    return null;
  }

  // ---- State ----

  private setPrefs(next: CameraPrefs) {
    this.prefs = next;
    writeCamera(storage(), next);
    this.emit();
  }

  private build(): CameraSnapshot {
    const { prefs } = this;
    let devices = listed(this.known);
    // Before the browser names its devices, a remembered one still shows as chosen.
    if (prefs.id && this.known.length === 0) devices = [...devices, { id: prefs.id, label: prefs.label ?? '', ...(prefs.label ? {} : { say: say('call.camera.chosen') }) }];
    const exposed = this.preparing > 0 && prefs.background !== 'none' && [...this.sending].some((track) => this.tracks.has(track));
    return {
      devices, deviceId: prefs.id ?? 'default', background: prefs.background,
      canBackground: this.processable, preparing: this.preparing > 0, exposed,
      slow: this.slow && prefs.background !== 'none', notice: this.notice,
      several: this.known.length > 1,
    };
  }

  private emit() {
    this.snapshot = this.build();
    for (const listener of this.listeners) listener();
  }
}
