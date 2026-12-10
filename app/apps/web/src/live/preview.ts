import type { LocalAudioTrack, LocalTrack, LocalVideoTrack } from 'livekit-client';
import type { CallAudio } from './call-audio.js';
import type { CameraControl } from './camera.js';
import { alreadyAllowed, recalledStart, rememberStart, startsOn } from './start-state.js';
import type { DeviceKind, DeviceStatus, VideoRef } from './media.js';
import { say } from '../i18n/say.js';

/**
 * The preview before a call (#1706, C-86): your camera and microphone as they are, before anyone else sees or hears them. The tracks are
 * local: they belong to no room, so the media server sees no participant and no track, and nothing is sent. Join publishes these same
 * tracks (`take`), with no second capture and no second prompt; Cancel stops them, so the camera's light goes off.
 *
 * It starts as the devices were last turned on or off on this browser, but only where the browser already allows them: opening the preview
 * asks for nothing. Turning a device on asks the browser then. The microphone follows the Audio settings (`CallAudio`), the camera the
 * Camera choice (`CameraControl`), so the preview shows what the call will send.
 */

type PreviewKind = Exclude<DeviceKind, 'screen'>;

export interface PreviewSnapshot {
  mic: DeviceStatus;
  camera: DeviceStatus;
  /** Your camera, for a video element; null while it is off. */
  video: VideoRef | null;
  /** The level meter: it listens only while the microphone is on. */
  meter: 'off' | 'starting' | 'live' | 'unavailable';
}

const OFF: DeviceStatus = { state: 'off', note: null };

export class PreviewSession {
  private mic: LocalAudioTrack | null = null;
  private cam: LocalVideoTrack | null = null;
  private tap: { level(): number; close(): void } | null = null;
  /** The meter's audio context has answered (it may have none to give, where the browser keeps it suspended). */
  private tapAnswered = false;
  private status: Record<PreviewKind, DeviceStatus> = { mic: OFF, camera: OFF };
  /** Each request to start or stop a device takes the next number: a capture that is no longer the latest stops its track instead. */
  private generation: Record<PreviewKind, number> = { mic: 0, camera: 0 };
  private opening = 0;
  private picture = 0;
  private micKey = '';
  private video: VideoRef | null = null;
  private snapshot: PreviewSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly unwatch: () => void;

  constructor(
    private readonly audio: CallAudio,
    private readonly camera: CameraControl,
    private readonly failure: (kind: DeviceKind, error: unknown) => DeviceStatus,
  ) {
    this.snapshot = this.build();
    // The microphone follows the Audio settings: another device or switch restarts the very capture that Join will publish.
    this.micKey = this.keyOf();
    this.unwatch = audio.subscribe(() => {
      const key = this.keyOf();
      if (key === this.micKey) return;
      this.micKey = key;
      const track = this.mic;
      if (track) void this.audio.restartCapture(track);
    });
  }

  private keyOf() {
    const { inputId, prefs } = this.audio.getSnapshot();
    return `${inputId}|${prefs.noiseSuppression}|${prefs.echoCancellation}|${prefs.autoGain}`;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  /** How loud the microphone is now, 0 to 1, for the meter. Reading it changes nothing. */
  level(): number {
    return this.tap?.level() ?? 0;
  }

  /** Opens as the devices were last turned on or off, where the browser already allows them. Asks for nothing. */
  async open(): Promise<void> {
    const run = ++this.opening;
    void this.audio.refreshDevices();
    void this.camera.refreshDevices();
    const remembered = recalledStart();
    const [mic, camera] = await Promise.all([
      remembered.mic ? alreadyAllowed('microphone') : false,
      remembered.camera ? alreadyAllowed('camera') : false,
    ]);
    if (run !== this.opening) return;
    const on = startsOn(remembered, { mic, camera });
    await Promise.all([on.mic ? this.start('mic') : undefined, on.camera ? this.start('camera') : undefined]);
  }

  /** The person turns a device on or off here: what they chose is what the next preview starts with. */
  async setDevice(kind: PreviewKind, on: boolean): Promise<void> {
    if (!on) {
      this.stop(kind, OFF);
      rememberStart(kind, false);
      return;
    }
    await this.start(kind);
    if (this.status[kind].state === 'on') rememberStart(kind, true);
  }

  /** Whether the device is on here, so that Join publishes it. */
  has(kind: PreviewKind): boolean {
    return kind === 'mic' ? !!this.mic : !!this.cam;
  }

  /**
   * Hands the track to the call, which publishes it: the preview no longer stops it. A track that has ended is not handed over, so Join never
   * publishes what the preview did not show.
   */
  take(kind: PreviewKind): LocalTrack | null {
    const track = kind === 'mic' ? this.mic : this.cam;
    if (!track || track.mediaStreamTrack.readyState !== 'live') return null;
    this.generation[kind]++;
    if (kind === 'mic') { this.mic = null; this.closeTap(); } else { this.cam = null; this.video = null; }
    this.status = { ...this.status, [kind]: OFF };
    this.emit();
    return track;
  }

  /** Cancel, or the call is joined: every capture the preview still holds stops. */
  release(): void {
    this.opening++;
    this.stop('mic', OFF);
    this.stop('camera', OFF);
  }

  dispose() {
    this.release();
    this.unwatch();
  }

  // ---- Capture ----

  private async start(kind: PreviewKind): Promise<void> {
    if (this.has(kind)) return;
    const run = ++this.generation[kind];
    this.set(kind, { state: 'starting', note: null });
    try {
      if (kind === 'mic') {
        const track = await this.audio.captureMic();
        if (run !== this.generation.mic) { track.stop(); return; }
        this.mic = track;
        track.mediaStreamTrack.addEventListener('ended', () => {
          if (this.mic === track) this.stop('mic', { state: 'off', note: say('live.note.stopped', { device: 'mic' }) });
        }, { once: true });
        void this.audio.levelOf(track.mediaStreamTrack).then((tap) => {
          if (this.mic !== track) { tap?.close(); return; }
          this.tap = tap;
          this.tapAnswered = true;
          this.emit();
        });
        this.micKey = this.keyOf();
      } else {
        const track = await this.camera.capture();
        if (run !== this.generation.camera) { this.camera.release(track); track.stop(); return; }
        this.cam = track;
        const picture = `preview-${++this.picture}`;
        this.video = {
          key: 'preview:camera', trackSid: picture, userId: '', source: 'camera', local: true, width: null, height: null, paused: false,
          attach: (element) => { track.attach(element); return () => { track.detach(element); }; },
        };
        track.mediaStreamTrack.addEventListener('ended', () => {
          if (this.cam === track) this.stop('camera', { state: 'off', note: say('live.note.stopped', { device: 'camera' }) });
        }, { once: true });
      }
      this.set(kind, { state: 'on', note: null });
    } catch (error) {
      if (run !== this.generation[kind]) return;
      this.set(kind, this.failure(kind, error));
    }
  }

  private stop(kind: PreviewKind, status: DeviceStatus) {
    this.generation[kind]++;
    if (kind === 'mic') {
      this.mic?.stop();
      this.mic = null;
      this.closeTap();
    } else {
      const track = this.cam;
      if (track) { this.camera.release(track); track.stop(); }
      this.cam = null;
      this.video = null;
    }
    this.set(kind, status);
  }

  private closeTap() {
    this.tap?.close();
    this.tap = null;
    this.tapAnswered = false;
  }

  private set(kind: PreviewKind, status: DeviceStatus) {
    this.status = { ...this.status, [kind]: status };
    this.emit();
  }

  private build(): PreviewSnapshot {
    return {
      mic: this.status.mic, camera: this.status.camera, video: this.video,
      meter: !this.mic ? 'off' : this.tap ? 'live' : this.tapAnswered ? 'unavailable' : 'starting',
    };
  }

  private emit() {
    this.snapshot = this.build();
    for (const listener of this.listeners) listener();
  }
}
