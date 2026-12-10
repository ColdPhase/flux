import {
  AudioPresets, ConnectionQuality, DisconnectReason, LocalAudioTrack, createLocalScreenTracks, type LocalTrack, LocalVideoTrack, RemoteAudioTrack, RemoteVideoTrack, Room, RoomEvent, Track, TrackEvent, VideoQuality,
  type LocalTrackPublication, type Participant, type RemoteParticipant, type ScreenShareCaptureOptions, type TrackPublishOptions, VideoPreset, type VideoResolution, type RemoteTrack, RemoteTrackPublication, type TrackPublication,
} from 'livekit-client';
import { LIVE_FOLLOWING_ATTRIBUTE, LIVE_LINK_ATTRIBUTE, LIVE_LINK_WEAK } from '@flux/contracts';
import { canPublishScreen } from './capture.js';
import { installIceServerNormalizer } from './ice-servers.js';
import { CallAudio } from './call-audio.js';
import { CAMERA_CAPTURE, CameraControl } from './camera.js';
import { PreviewSession } from './preview.js';
import { measurement as fmt, receiverReport, TrackDiagnostics } from './diagnostics.js';
import { LINK_TICK_MS, LinkMeter, readLinkReport, type LinkReading } from './link-quality.js';

/**
 * The browser side of the self-hosted media connection (#59 §6). This is the only module
 * that touches the LiveKit SDK: views read a plain snapshot and call a few verbs, so no SDK
 * object leaks into React state. A connection starts with every device off and never turns
 * one on by itself; each device changes only through `setDevice` from a person's own action, or by Join publishing what the preview showed (#1706).
 */

export type DeviceKind = 'mic' | 'camera' | 'screen';
/**
 * How a screen is sent (#63). `text` keeps every pixel of code and documents sharp at up to
 * 2560×1440 and 15 fps, in three layers so a slow viewer gets a smaller one (C-88). `motion` is for a moving demo or video: up to
 * 1920×1080 at 60 fps, and under a weak uplink the encoder lowers the resolution before the frame rate; it is one layer.
 */
export type ScreenMode = 'text' | 'motion';

/** Capture and publication of each screen mode. */
/** How each screen mode is captured and sent; also what the screen check (`screen-check/`, #1665) sends over its loopback. */
export const SCREEN_MODES: Record<ScreenMode, { resolution: VideoResolution; contentHint: 'detail' | 'motion'; publish: TrackPublishOptions }> = {
  text: {
    resolution: { width: 2560, height: 1440, frameRate: 15 },
    contentHint: 'detail',
    // Three layers (C-88, #1700): a viewer on a weak link is served a smaller one instead of a frozen picture or none. The top layer is the
    // whole capture at up to 3.5 Mbit/s; the middle one is 960×540 at up to 15 fps, the lowest 320×180 at up to 10 fps. Each keeps its
    // resolution and gives up frame rate first. The media server serves a viewer the lowest layer that is as tall as the picture it shows,
    // so the middle one must be shorter than any big screen tile: a viewer on a good link who has the screen big (a tile, full screen, 1:1
    // or zoomed) is served the whole capture, as before the layers existed; one on a weak link, or with a small tile, the middle or lowest.
    // Only the layers someone watches are sent (dynacast).
    publish: {
      degradationPreference: 'maintain-resolution', simulcast: true,
      screenShareSimulcastLayers: [new VideoPreset(320, 180, 150_000, 10), new VideoPreset(960, 540, 600_000, 15)],
      screenShareEncoding: { maxBitrate: 3_500_000, maxFramerate: 15 },
    },
  },
  motion: {
    resolution: { width: 1920, height: 1080, frameRate: 60 },
    contentHint: 'motion',
    // One layer, frame rate kept over resolution. With simulcast (one or two smaller layers) the 1080p layer fell
    // from 60 to about 12 fps in the simulation, where one layer kept 59 fps; at 6 Mbit/s a whole moving 1080p frame
    // fell back to 720p, so the cap is 10 Mbit/s (#63, 2026-10-31).
    publish: { degradationPreference: 'maintain-framerate', simulcast: false, screenShareEncoding: { maxBitrate: 10_000_000, maxFramerate: 60 } },
  },
};

/**
 * The sound of a shared screen (C-79, #1665; founder direction 2026-11-22, "trzeba poprawić"): the browser offers the shared tab's sound
 * and, where it can, the system's (`systemAudio: 'include'`). It is sent as heard: no voice processing, which is for a microphone, and
 * without the sharer's own tab (`restrictOwnAudio`, where the browser knows it), so the call's voices played on the sharer's speakers do
 * not go back into the call. The sharer never plays it back (`onSubscribed`).
 */
export const SCREEN_AUDIO = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true } as const;

/** While your own link stays weak, the call tells the room again this often (the media server keeps the signal until it is told otherwise or you leave). */
const LINK_REPORT_AGAIN_MS = 15_000;
/** While your own link is weak, a shared screen waits this long for a lost packet to be sent again, instead of dropping the frame and freezing. */
const SCREEN_PATIENCE_S = 0.8;

const SCREEN_MODE_KEY = 'flux.live.screenMode';
function storedScreenMode(): ScreenMode {
  try { return localStorage.getItem(SCREEN_MODE_KEY) === 'motion' ? 'motion' : 'text'; } catch { return 'text'; }
}
/** What a device is really doing. Only `on` means it is captured and published. */
export type DeviceState = 'off' | 'starting' | 'on' | 'denied' | 'missing' | 'busy' | 'failed' | 'unsupported';

export interface DeviceStatus {
  state: DeviceState;
  /** One calm sentence about the last change, e.g. why it stopped. */
  note: string | null;
}

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
export type EndReason = 'left' | 'removed' | 'room-ended' | 'elsewhere' | 'lost';
export type Quality = 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';

export interface VideoRef {
  /** Stable for one person's camera or screen, also when its track is published again. */
  key: string;
  /** The published track; a new one replaces the video in the same place. */
  trackSid: string;
  userId: string;
  source: 'camera' | 'screen';
  local: boolean;
  /** Attaches the video to an element; returns the detach function. */
  attach(element: HTMLVideoElement): () => void;
  width: number | null;
  height: number | null;
  /**
   * The media server pauses a video a viewer's link cannot carry (`TrackStreamStateChanged`: paused). A paused video is drawn as the
   * person's face, like a camera that is off (C-88): missing video is always the face.
   */
  paused: boolean;
}

export interface MediaPerson {
  userId: string;
  local: boolean;
  speaking: boolean;
  quality: Quality;
  /** Their connection is poor or lost (C-88): the signal bars show on their face and tile, and the person is told in a line of their own. */
  weak: boolean;
  /** Publishing an unmuted microphone right now. */
  mic: boolean;
  camera: VideoRef | null;
  screen: VideoRef | null;
  /** Their shared screen's sound is playing here (#1665): its own volume sits beside their voice's. */
  screenSound: boolean;
  joinedAt: number;
  /**
   * Who this person follows in the call (a user id), from the participant attribute Flux's server writes for them (C-87, #1722); null when
   * nobody. It goes with the participant when they leave the call.
   */
  following: string | null;
}

export interface MediaSnapshot {
  connection: ConnectionState;
  endReason: EndReason | null;
  /** One entry per person, however many sessions (tabs, devices) they have in the room. */
  people: MediaPerson[];
  /**
   * Every published screen and camera, one per track: two devices of one person sharing
   * two screens are two choices. Remote screens only; cameras include your own.
   */
  screens: VideoRef[];
  cameras: VideoRef[];
  devices: Record<DeviceKind, DeviceStatus>;
  /** The browser allows audio to play; false until a gesture unlocks it. */
  canPlayAudio: boolean;
  /** Incoming audio is on (quiet turns it off). */
  hearing: boolean;
  /** How your screen is (or will next be) sent. */
  screenMode: ScreenMode;
  /** While you share a screen: whether its sound goes with it (the browser or the person may give none). Null while you share nothing. */
  screenSound: boolean | null;
  /** While you share: what the browser says you picked (`displaySurface`: monitor, window, browser); null when it does not say. */
  screenSurface: string | null;
}

export interface DiagnosticRow {
  who: string;
  what: string;
  values: string[];
  warning: string | null;
}

const IDLE_DEVICES: Record<DeviceKind, DeviceStatus> = {
  mic: { state: 'off', note: null },
  camera: { state: 'off', note: null },
  screen: { state: 'off', note: null },
};

/**
 * Flux signs one identity per media admission, `u_<base64url(userId)>.<admissionId>` (#128);
 * any other identity is not a Flux person. One person may be several participants.
 */
/** When a participant joined, in milliseconds (the media server sends them; the SDK's own `joinedAt` is whole seconds, so two people who join in one second would swap places between windows). */
function joinedAtOf(participant: Participant): number {
  const info = (participant as unknown as { participantInfo?: { joinedAtMs?: bigint | number } }).participantInfo;
  const ms = Number(info?.joinedAtMs ?? 0);
  return ms > 0 ? ms : participant.joinedAt?.getTime() ?? 0;
}

export function userIdOf(identity: string): string | null {
  const match = /^u_([A-Za-z0-9_-]{1,126})\.[A-Za-z0-9_-]{22}$/.exec(identity);
  if (!match) return null;
  try {
    const base64 = match[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4)), (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { return null; }
}


function quality(value: ConnectionQuality): Quality {
  switch (value) {
    case ConnectionQuality.Excellent: return 'excellent';
    case ConnectionQuality.Good: return 'good';
    case ConnectionQuality.Poor: return 'poor';
    case ConnectionQuality.Lost: return 'lost';
    default: return 'unknown';
  }
}

/**
 * A shared screen is asked for by the pixels it fills on this display, not by CSS pixels as LiveKit asks for everything but a phone: on a
 * display of two device pixels to one, 1:1 is 960×540 CSS pixels for a screen of 1920×1080, and 540 rows would be the middle layer's whole
 * height, half of what that display can show (C-88, #1739). Cameras are left as they are: a tile of faces is not read pixel by pixel, and
 * each one at twice the size would double the rate of every camera on every retina display. The adaptive stream keeps asking for the size
 * of the tile it shows; only the factor changes, and only where the library has the method the factor comes from.
 */
function askByDevicePixels(track: RemoteVideoTrack) {
  const adaptive = track as unknown as { getPixelDensity?: () => number };
  if (typeof adaptive.getPixelDensity === 'function') adaptive.getPixelDensity = () => window.devicePixelRatio || 1;
}

/** A Mac, by what the browser says of its system (#1665). */
function onMac(): boolean {
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? '';
  return /mac/i.test(platform);
}

/**
 * The words for a screen the system would not let the browser record (#1665): Chrome rejects with `NotAllowedError` "Permission denied by
 * system" when macOS's Screen & System Audio Recording has no switch for it. It is told by the error's own words, not guessed; a cancelled
 * picker says "Permission denied" (or the user agent's own words) and stays a calm "nothing is shared".
 */
export const SCREEN_DENIED_BY_MAC = 'macOS does not let this browser record the screen. Turn the browser on in System Settings › Privacy & Security › Screen & System Audio Recording, then quit and reopen it.';
export const SCREEN_DENIED_BY_SYSTEM = 'The system does not let this browser record the screen. Allow screen recording for it in the system’s privacy settings, then reopen it.';

/** The exact capture Flux asks the browser for, per mode: also what the macOS check (`.github/workflows/macos-screen-check.yml`) drives. */
export function screenCapture(mode: ScreenMode): ScreenShareCaptureOptions {
  const settings = SCREEN_MODES[mode];
  return {
    audio: { ...SCREEN_AUDIO } as ScreenShareCaptureOptions['audio'],
    systemAudio: 'include',
    contentHint: settings.contentHint,
    resolution: settings.resolution,
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
  };
}

/**
 * Captures the screen as Flux shares it, with its sound when the browser and the system can give it. When the sound cannot start
 * (Chrome rejects the whole capture with NotReadableError "Could not start audio source" where the system has no sound to record, as in
 * a container, seen by the screen check of #1665 on 2026-12-08), the screen is captured again without it: the share goes on, and the
 * sharer's line says it has no sound.
 */
export async function captureScreen(mode: ScreenMode): Promise<LocalTrack[]> {
  try {
    return await createLocalScreenTracks(screenCapture(mode));
  } catch (error) {
    if (!(error instanceof Error || error instanceof DOMException) || error.name !== 'NotReadableError' || !/audio/i.test(error.message)) throw error;
    return createLocalScreenTracks({ ...screenCapture(mode), audio: false, systemAudio: 'exclude' });
  }
}

export function failure(kind: DeviceKind, error: unknown): DeviceStatus {
  const name = error instanceof DOMException || error instanceof Error ? error.name : '';
  const device = kind === 'mic' ? 'microphone' : kind === 'camera' ? 'camera' : 'screen';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    if (kind !== 'screen') return { state: 'denied', note: `The browser blocked the ${device}. Allow it in the site settings, then try again.` };
    const message = error instanceof Error ? error.message : '';
    if (/denied by (the )?system/i.test(message)) return { state: 'denied', note: onMac() ? SCREEN_DENIED_BY_MAC : SCREEN_DENIED_BY_SYSTEM };
    return { state: 'off', note: 'Screen sharing was cancelled or blocked by the browser. Nothing is shared.' };
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError')
    return { state: 'missing', note: `No ${device} was found on this device.` };
  if (name === 'NotReadableError' || name === 'AbortError' || name === 'TrackStartError')
    return { state: 'busy', note: `The ${device} is in use by another app or could not start.` };
  if (name === 'TypeError' || name === 'NotSupportedError')
    return { state: 'unsupported', note: `This browser cannot share a ${device} here.` };
  return { state: 'failed', note: `The ${device} could not start. Nothing is being sent.` };
}

async function hasInput(kind: 'audioinput' | 'videoinput'): Promise<boolean | null> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.some((device) => device.kind === kind);
  } catch { return null; }
}

export class LiveMediaConnection {
  private readonly room: Room;
  private snapshot: MediaSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly audioHost: HTMLElement;
  private hearing = true;
  private devices: Record<DeviceKind, DeviceStatus> = { ...IDLE_DEVICES };
  /**
   * Each on/off request of a device takes the next number. Capture can take seconds (a permission
   * prompt, a screen picker); a request that is no longer the latest when capture or publication
   * finishes stops its tracks instead of sending them. Quiet, off and leave all take a number.
   */
  private generation: Record<DeviceKind, number> = { mic: 0, camera: 0, screen: 0 };
  /** Tracks captured but not yet confirmed as published: Quiet, off and leave stop them at once. */
  private pending: Record<DeviceKind, Set<LocalTrack>> = { mic: new Set(), camera: new Set(), screen: new Set() };
  private connection: ConnectionState = 'idle';
  private endReason: EndReason | null = null;
  private leaving = false;
  private trackDiagnostics = new TrackDiagnostics();
  private screenMode: ScreenMode = storedScreenMode();
  /** Screens being published again in another mode (how many are waiting or running): their unpublication is not a stop. */
  private republishing = 0;
  /** The mode the shared screen is being sent in now. */
  private screenSent: ScreenMode | null = null;
  /** Whether the shared screen's sound is sent with it; null while no screen is shared. */
  private screenSound: boolean | null = null;
  /** What was picked to share (the track's `displaySurface`), for the sharer's line. */
  private screenSurface: string | null = null;
  /**
   * What this connection publishes changes one step at a time. Each publication and each unpublication is negotiated with the media
   * server, and three of them overlapping (a screen published again in another mode, Stop sharing, the camera turned on) left the
   * server with a screen nobody sent and without the camera (#1339): the others kept seeing a screen that had stopped. A step waits
   * for the one before it; capture is not part of it, since a permission prompt can take as long as a person likes.
   */
  private publications: Promise<unknown> = Promise.resolve();
  private readonly stopDeviceWatch: () => void;
  /**
   * Whether your own link is weak (C-88): Flux's measure of loss and round trip from your browser's WebRTC statistics (`link-quality.ts`), the one
   * rule behind the notice, the signal bars the others see (`reportLink` tells the room), the camera held back and the screens read with patience.
   */
  private linkWeak = false;
  private readonly link = new LinkMeter();
  private linkTimer: ReturnType<typeof setInterval> | undefined;
  private linkReading = false;
  private linkReported = false;
  private linkReportedAt = 0;
  private linkReporting = false;
  /** Tells the room your link is weak, or no longer (set by the provider that knows the call). */
  reportLink: ((weak: boolean) => Promise<void>) | undefined;
  /** The camera's upstream is held back while the link is weak: the voice has the link, the others see the face, and the person sees the notice. */
  private cameraHeld = false;
  /** Whether the shared screens you watch are read with `SCREEN_PATIENCE_S` (while your own link is weak). */
  private screenPatient = false;
  /** Sound settings of the call: devices, volumes, the meter (#1244). The interface reads it through its own snapshot. */
  readonly audio: CallAudio;
  /** The camera's device and background, one choice for the preview and the call (#1708). */
  readonly camera = new CameraControl();
  /** The preview before a call (#1706): its tracks are the ones Join publishes. */
  readonly preview: PreviewSession;

  constructor() {
    installIceServerNormalizer();
    this.room = new Room({
      // Automatic quality: receivers request the size they show; hidden video is paused.
      adaptiveStream: true,
      dynacast: true,
      stopLocalTrackOnUnpublish: true,
      disconnectOnPageLeave: true,
      audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      // Voice is sent as speech (24 kbit/s, doubled by the redundant copy), not as music (48): on a weak link every kbit/s counts, and the voice
      // keeps the high network priority LiveKit gives audio (C-88, #1700).
      publishDefaults: { audioPreset: AudioPresets.speech, dtx: true, red: true, screenShareEncoding: SCREEN_MODES.text.publish.screenShareEncoding },
    });
    this.audioHost = document.createElement('div');
    this.audioHost.hidden = true;
    this.audioHost.dataset.liveAudio = '';
    document.body.append(this.audioHost);
    this.audio = new CallAudio(this.room, () => this.hearing);
    this.preview = new PreviewSession(this.audio, this.camera, failure);
    this.snapshot = this.build();

    const update = () => this.emit();
    const room = this.room;
    room
      .on(RoomEvent.Connected, () => { this.connection = 'connected'; update(); })
      // A capture still waiting to publish is stopped when the connection drops; its request then
      // reports that nothing was sent (see `setDevice`).
      .on(RoomEvent.Reconnecting, () => { this.connection = 'reconnecting'; this.interruptRequests(); update(); })
      .on(RoomEvent.SignalReconnecting, () => { this.connection = 'reconnecting'; this.interruptRequests(); update(); })
      .on(RoomEvent.Reconnected, () => { this.connection = 'connected'; this.link.reset(); if (this.cameraHeld) void this.holdCamera(true); update(); })
      .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => this.onDisconnected(reason))
      .on(RoomEvent.ParticipantConnected, update)
      .on(RoomEvent.ParticipantAttributesChanged, update)
      .on(RoomEvent.ParticipantDisconnected, update)
      .on(RoomEvent.TrackPublished, update)
      .on(RoomEvent.TrackUnpublished, update)
      .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) => this.onSubscribed(track, publication, participant))
      .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack, publication: RemoteTrackPublication) => {
        this.trackDiagnostics.forget(publication.trackSid);
        track.detach().forEach((element) => { this.audio.playback.detach(element); element.remove(); });
        // LiveKit detaches a track's elements itself when it unpublishes it: what it leaves behind has no stream and no voice.
        for (const element of this.audioHost.querySelectorAll('audio')) {
          if (!element.srcObject) { this.audio.playback.detach(element); element.remove(); }
        }
        update();
      })
      .on(RoomEvent.TrackMuted, update)
      .on(RoomEvent.TrackUnmuted, update)
      .on(RoomEvent.ActiveSpeakersChanged, update)
      .on(RoomEvent.ConnectionQualityChanged, update)
      .on(RoomEvent.TrackStreamStateChanged, update)
      .on(RoomEvent.AudioPlaybackStatusChanged, update)
      // A full reconnect publishes the screen again with the browser's default layers: the lowest one is made whole again (#1759).
      .on(RoomEvent.LocalTrackPublished, (publication: LocalTrackPublication) => {
        if (publication.source === Track.Source.ScreenShare && publication.track instanceof LocalVideoTrack) void this.flattenLowestScreenLayer(publication.track);
        update();
      })
      .on(RoomEvent.LocalTrackUnpublished, (publication: LocalTrackPublication) => this.onLocalUnpublished(publication))
      .on(RoomEvent.MediaDevicesChanged, () => { void this.checkDevicesStillThere(); void this.audio.refreshDevices(); });

    // A device permission revoked in site settings stops capture; say so instead of pretending.
    const watchers: (() => void)[] = [];
    for (const [name, kind] of [['microphone', 'mic'], ['camera', 'camera']] as const) {
      void navigator.permissions?.query({ name: name as PermissionName }).then((status) => {
        const onChange = () => {
          if (status.state === 'denied' && this.devices[kind].state === 'on') void this.stopDevice(kind, { state: 'denied', note: `Permission for the ${name} was withdrawn. It is off.` });
        };
        status.addEventListener('change', onChange);
        watchers.push(() => status.removeEventListener('change', onChange));
      }).catch(() => undefined);
    }
    this.stopDeviceWatch = () => watchers.forEach((stop) => stop());
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  async connect(url: string, token: string): Promise<void> {
    this.connection = 'connecting';
    this.endReason = null;
    this.leaving = false;
    this.emit();
    try {
      await this.room.connect(url, token, { autoSubscribe: true, maxRetries: 1 });
      this.connection = 'connected';
      void this.audio.joined();
      this.startLinkWatch();
    } catch (error) {
      this.connection = 'disconnected';
      this.endReason = 'lost';
      this.emit();
      throw error;
    }
    this.emit();
  }

  /** Turns one device on or off. Only a person's direct action calls this. */
  async setDevice(kind: DeviceKind, on: boolean): Promise<DeviceStatus> {
    if (!on) return this.stopDevice(kind, { state: 'off', note: null });
    const request = ++this.generation[kind];
    const device = kind === 'mic' ? 'microphone' : kind === 'camera' ? 'camera' : 'screen';
    /** Why this request may no longer send: a newer request (Quiet, off, leave) or a lost connection. */
    const stale = () => request !== this.generation[kind] ? 'superseded' : this.leaving || this.connection !== 'connected' ? 'offline' : null;
    const drop = (reason: 'superseded' | 'offline') => reason === 'superseded' || this.leaving ? this.devices[kind]
      : this.set(kind, { state: 'off', note: `The connection dropped before the ${device} started, so nothing was sent. It is off.` });
    if (this.connection !== 'connected') return this.devices[kind];
    if (kind === 'screen' && !canPublishScreen()) return this.set(kind, { state: 'unsupported', note: 'This browser cannot share a screen. You can still see screens others share.' });
    if (kind !== 'screen' && (await hasInput(kind === 'mic' ? 'audioinput' : 'videoinput')) === false)
      return stale() ? drop(stale()!) : this.set(kind, { state: 'missing', note: `No ${device} was found on this device.` });
    if (stale()) return drop(stale()!);
    this.set(kind, { state: 'starting', note: null });
    let captured: LocalTrack[] = [];
    try {
      const local = this.room.localParticipant;
      // Capture first, publish only if this request is still the latest: a late permission
      // answer after Quiet, off or leave must never reach anyone.
      // The device and the three browser switches are the person's (Audio settings, #1244); on by default.
      // The preview's own capture is what Join publishes (#1706): the same track, no second prompt. The camera comes with its background made (#1708).
      if (kind === 'mic') captured = [this.preview.take('mic') ?? await this.audio.captureMic()];
      else if (kind === 'camera') captured = [this.preview.take('camera') ?? await this.camera.capture(CAMERA_CAPTURE)];
      else captured = await captureScreen(this.screenMode);
      captured.forEach((track) => this.pending[kind].add(track));
      if (stale()) { captured.forEach((track) => track.stop()); return drop(stale()!); }
      const track = captured.find((item) => kind === 'mic' || item.kind === Track.Kind.Video);
      // The shared screen's sound, when the browser gave one (#1665): it goes and stops with the screen.
      const sound = kind === 'screen' ? captured.find((item) => item.kind === Track.Kind.Audio) ?? null : null;
      if (!track) {
        captured.forEach((item) => { item.stop(); this.pending[kind].delete(item); });
        return this.set(kind, { state: 'off', note: kind === 'screen' ? 'Nothing was chosen, so nothing is shared.' : null });
      }
      const sentAs = this.screenMode;
      const result = await this.inOrder(async () => {
        // Asked to stop (or the connection dropped) while this waited its turn: nothing is sent, and the capture stops (a lost
        // connection does not stop captures on its own).
        if (stale()) { captured.forEach((item) => { item.stop(); this.pending[kind].delete(item); }); return drop(stale()!); }
        // A camera keeps moving when the encoder is short of CPU or bandwidth (LiveKit would keep a 1080p camera's resolution).
        await local.publishTrack(track, kind === 'screen' ? { ...SCREEN_MODES[sentAs].publish } : kind === 'camera' ? { degradationPreference: 'balanced' } : {});
        // Music and film, not speech: no gaps for silence, a music bitrate.
        if (sound && !stale()) await local.publishTrack(sound, { source: Track.Source.ScreenShareAudio, audioPreset: AudioPresets.music, dtx: false, red: false });
        // Superseded while publishing: the track was already stopped; take the publication back too.
        if (stale()) { await this.unpublishNow(track); if (sound) await this.unpublishNow(sound); return drop(stale()!); }
        this.pending[kind].clear();
        const publication = local.getTrackPublication(kind === 'mic' ? Track.Source.Microphone : kind === 'camera' ? Track.Source.Camera : Track.Source.ScreenShare);
        if (!publication?.track) return this.set(kind, { state: 'off', note: kind === 'screen' ? 'Nothing was chosen, so nothing is shared.' : null });
        const onEnded = () => {
          const note = kind === 'screen' ? 'Screen sharing stopped from the browser.' : `The ${kind === 'mic' ? 'microphone' : 'camera'} stopped (unplugged or taken by another app).`;
          void this.stopDevice(kind, { state: 'off', note });
        };
        if (kind === 'mic') {
          // The microphone's capture is replaced when another device or switch is chosen; the track's own event follows each one.
          publication.track.on(TrackEvent.Ended, onEnded);
          if (publication.track instanceof LocalAudioTrack) await this.audio.attachMic(publication.track);
        } else publication.track.mediaStreamTrack.addEventListener('ended', onEnded, { once: true });
        if (kind === 'camera' && publication.track instanceof LocalVideoTrack) this.camera.sendingNow(publication.track, true);
        if (kind === 'screen') {
          if (publication.track instanceof LocalVideoTrack) await this.flattenLowestScreenLayer(publication.track);
          this.screenSent = sentAs;
          this.screenSound = !!sound;
          this.screenSurface = (publication.track.mediaStreamTrack.getSettings() as { displaySurface?: string }).displaySurface ?? null;
        }
        if (kind === 'camera' && this.linkWeak) await this.holdCamera(true);
        return this.set(kind, { state: 'on', note: null });
      });
      // The mode was chosen again while the screen was being captured or published: it is sent in the one chosen last.
      if (kind === 'screen' && result.state === 'on' && this.screenSent !== this.screenMode) void this.applyScreenMode();
      return result;
    } catch (error) {
      captured.forEach((track) => this.pending[kind].delete(track));
      await Promise.all(captured.map((track) => this.unpublish(track)));
      if (stale()) return drop(stale()!);
      await this.release(kind);
      return this.set(kind, failure(kind, error));
    }
  }

  /**
   * The lowest layer of a shared screen is sent whole, in one temporal layer (L1T1), not in the three the browser makes by default (C-88, #1700).
   * It is the layer for a viewer on a weak link, and the media server, finding the link's capacity (which loss makes look small) below
   * the layer's rate, drops its temporal layers one by one: a viewer who needed 7 frames a second got 3 or 2 (a quarter of them), and
   * nothing the viewer did could ask for the rest. Whole, it is the smallest picture there is and it is not thinned; a layer that cannot
   * be sent whole is not sent smaller (the media server never pauses a viewer's screen, so that is the least it can do).
   */
  private async flattenLowestScreenLayer(track: LocalVideoTrack) {
    const sender = track.sender;
    if (!sender) return;
    try {
      const parameters = sender.getParameters();
      let changed = false;
      for (const encoding of parameters.encodings ?? []) {
        const layer = encoding as RTCRtpEncodingParameters & { scalabilityMode?: string };
        if (encoding.rid !== 'q' || layer.scalabilityMode === 'L1T1') continue;
        layer.scalabilityMode = 'L1T1';
        changed = true;
      }
      if (changed) await sender.setParameters(parameters);
    } catch { /* the browser keeps the layer as it was made */ }
  }

  /**
   * Chooses how your screen is sent; remembered for your next share on this browser. A screen
   * being shared changes at once: the same capture is published again in the new mode, so
   * nothing new is captured and nobody is asked to pick a screen again.
   */
  async setScreenMode(mode: ScreenMode): Promise<void> {
    if (mode === this.screenMode) return;
    this.screenMode = mode;
    try { localStorage.setItem(SCREEN_MODE_KEY, mode); } catch { /* remembered for this session only */ }
    this.emit();
    if (this.devices.screen.state === 'on') await this.applyScreenMode();
  }

  private async applyScreenMode() {
    const request = this.generation.screen;
    this.republishing += 1;
    try { await this.inOrder(() => this.republishScreen(request)); } finally { this.republishing -= 1; this.emit(); }
  }

  /** Sends the shared screen in the mode chosen now (the latest choice, whatever was asked when this was queued). `request` is the share it was asked for. */
  private async republishScreen(request: number) {
    const local = this.room.localParticipant;
    const track = local.getTrackPublication(Track.Source.ScreenShare)?.track;
    const mode = this.screenMode;
    // Stopped (or shared anew) while this waited its turn: nothing is published again.
    if (request !== this.generation.screen || !(track instanceof LocalVideoTrack) || this.devices.screen.state !== 'on' || this.screenSent === mode) return;
    const settings = SCREEN_MODES[mode];
    try {
      track.mediaStreamTrack.contentHint = settings.contentHint;
      const { width, height, frameRate } = settings.resolution;
      await track.mediaStreamTrack.applyConstraints({ width: { max: width }, height: { max: height }, frameRate: { max: frameRate } }).catch(() => undefined);
      await local.unpublishTrack(track, false);
      // Stopped (Stop sharing, Quiet, leave) while switching: nothing is published again.
      if (request !== this.generation.screen || this.connection !== 'connected') {
        track.stop();
        // The connection dropped mid-switch (not a stop): the screen no longer goes out, and the button says so.
        if (request === this.generation.screen) this.set('screen', { state: 'off', note: 'The screen could not switch and stopped. Nothing is shared.' });
        return;
      }
      await local.publishTrack(track, { ...settings.publish });
      this.screenSent = mode;
      if (request !== this.generation.screen) await this.unpublishNow(track);
    } catch {
      track.stop();
      await this.unpublishNow(track).catch(() => undefined);
      // Stopped meanwhile (Stop sharing, Quiet, leave): that stop already says what happened.
      if (request === this.generation.screen) this.set('screen', { state: 'off', note: 'The screen could not switch and stopped. Nothing is shared.' });
    }
  }

  /** Quiet stops incoming audio; returning resumes listening only. Devices stay as they are. */
  setHearing(on: boolean) {
    this.hearing = on;
    for (const participant of this.room.remoteParticipants.values()) {
      for (const publication of participant.audioTrackPublications.values()) publication.setEnabled(on);
    }
    this.audio.setHearing();
    this.emit();
  }

  /** Needs a click or tap: browsers block sound until then. */
  async startAudio() {
    try { await this.room.startAudio(); } catch { /* still blocked: the button stays */ }
    this.emit();
  }

  async disconnect(): Promise<void> {
    this.leaving = true;
    this.stopLinkWatch();
    this.cameraHeld = false;
    this.screenPatient = false;
    this.trackDiagnostics.clear();
    for (const kind of ['mic', 'camera', 'screen'] as const) { this.generation[kind]++; this.stopPending(kind); }
    // Leaving does not wait behind a publication in progress: every capture stops now and the room's disconnect takes the publications with it.
    this.audio.detachMic();
    for (const publication of this.room.localParticipant.trackPublications.values()) publication.track?.stop();
    this.devices = { ...IDLE_DEVICES };
    await this.room.disconnect(true);
    this.connection = 'disconnected';
    this.endReason = 'left';
    this.emit();
  }

  dispose() {
    this.stopDeviceWatch();
    this.preview.dispose();
    this.audio.dispose();
    void this.disconnect().finally(() => this.audioHost.remove());
  }

  /** Measured values from the WebRTC statistics of each track, on request. */
  async diagnostics(names: (userId: string) => string): Promise<DiagnosticRow[]> {
    const rows: DiagnosticRow[] = [];
    const now = performance.now();
    const version = this.trackDiagnostics.version;
    const keys = new Set<string>();
    rows.push({ who: 'Connection', what: this.connection === 'connected' ? 'Connected' : this.connection, values: [`${this.snapshot.people.length || 1} ${this.snapshot.people.length === 1 ? 'person' : 'people'} in the room`], warning: this.connection === 'reconnecting' ? 'Reconnecting to the call' : null });
    const local = this.room.localParticipant;
    for (const publication of local.trackPublications.values()) {
      keys.add(`out:${publication.trackSid}`);
      const track = publication.track;
      if (track instanceof LocalVideoTrack) {
        const [stats] = await track.getSenderStats().catch(() => []);
        if (version !== this.trackDiagnostics.version) return [];
        const key = `out:${publication.trackSid}`;
        const kbps = this.trackDiagnostics.sender(key, stats?.bytesSent, now);
        rows.push({
          who: 'You', what: publication.source === Track.Source.ScreenShare ? 'Sending screen' : 'Sending camera',
          values: [stats ? `${stats.frameWidth}×${stats.frameHeight}` : '– ×–', fmt(stats?.framesPerSecond, 'fps'), fmt(kbps, 'kbit/s'), fmt(stats?.roundTripTime !== undefined ? stats.roundTripTime * 1000 : null, 'ms RTT')],
          warning: stats?.qualityLimitationReason && stats.qualityLimitationReason !== 'none' ? `Limited by ${stats.qualityLimitationReason}` : null,
        });
      } else if (track instanceof LocalAudioTrack) {
        const stats = await track.getSenderStats().catch(() => undefined);
        if (version !== this.trackDiagnostics.version) return [];
        const kbps = this.trackDiagnostics.sender(`out:${publication.trackSid}`, stats?.bytesSent, now);
        rows.push({ who: 'You', what: publication.isMuted ? 'Microphone muted' : 'Sending voice', values: [fmt(kbps, 'kbit/s'), fmt(stats?.roundTripTime !== undefined ? stats.roundTripTime * 1000 : null, 'ms RTT'), fmt(stats?.packetsLost, 'lost total')], warning: null });
      }
    }
    const background = this.camera.diagnostics();
    if (background) rows.push({ who: 'You', what: `Background: ${background.background}`, values: [`${fmt(background.median, 'ms a frame')} · ${fmt(background.p95, 'ms slowest 5 %')}`], warning: this.camera.getSnapshot().slow ? 'Too slow for 15 frames a second' : null });
    for (const participant of this.room.remoteParticipants.values()) {
      const userId = userIdOf(participant.identity);
      // Your own other tab or device is you, not an unknown participant.
      const who = !userId ? 'Unknown participant' : userId === userIdOf(local.identity) ? 'You (another device)' : names(userId);
      for (const publication of participant.trackPublications.values()) {
        keys.add(`in:${publication.trackSid}`);
        const track = publication.track;
        if (track instanceof RemoteVideoTrack) {
          const raw = await track.getRTCStatsReport().catch(() => undefined);
          if (version !== this.trackDiagnostics.version) return [];
          const stats = receiverReport(raw, 'video', track.mediaStreamTrack.id);
          const measured = this.trackDiagnostics.receiver(`in:${publication.trackSid}`, 'video', stats?.record, now,
            !publication.isMuted && track.streamState !== 'paused', stats?.codec);
          rows.push({ who, what: publication.source === Track.Source.ScreenShare ? 'Screen' : 'Camera',
            values: measured.values, warning: measured.warning });
        } else if (track instanceof RemoteAudioTrack) {
          const raw = await track.getRTCStatsReport().catch(() => undefined);
          if (version !== this.trackDiagnostics.version) return [];
          const stats = receiverReport(raw, 'audio', track.mediaStreamTrack.id);
          const measured = this.trackDiagnostics.receiver(`in:${publication.trackSid}`, 'audio', stats?.record, now,
            this.hearing && !publication.isMuted, undefined, stats?.concealmentEvents);
          const what = publication.source === Track.Source.ScreenShareAudio ? 'Screen sound' : 'Voice';
          rows.push({ who, what: this.hearing ? what : `${what} (paused while quiet)`,
            values: measured.values, warning: measured.warning });
        }
      }
      rows.push({ who, what: 'Link quality', values: [quality(participant.connectionQuality)], warning: this.isWeak(participant) ? 'Weak connection' : null });
    }
    this.trackDiagnostics.retain(keys);
    return rows;
  }

  /** Whether a participant's link is weak: yours by your own measure, anyone else's by what the server was told of theirs (the one rule, C-88). */
  private isWeak(participant: Participant): boolean {
    if (participant === this.room.localParticipant) return this.linkWeak;
    return participant.attributes?.[LIVE_LINK_ATTRIBUTE] === LIVE_LINK_WEAK;
  }

  private startLinkWatch() {
    this.stopLinkWatch();
    this.link.reset();
    this.linkTimer = setInterval(() => { void this.readLink(); }, LINK_TICK_MS);
  }

  private stopLinkWatch() {
    clearInterval(this.linkTimer);
    this.linkTimer = undefined;
    this.link.reset();
    this.linkReported = false;
    this.linkReportedAt = 0;
    if (this.linkWeak) { this.linkWeak = false; this.screenPatience(false); }
  }

  /** One reading of your link: the packet counters of your sent streams and of up to four voices you hear, and the round trip. */
  private async readLink() {
    if (this.linkReading || this.connection !== 'connected') return;
    this.linkReading = true;
    try {
      const readings: LinkReading[] = [];
      for (const publication of this.room.localParticipant.trackPublications.values()) {
        const track = publication.track;
        if (track instanceof LocalAudioTrack || track instanceof LocalVideoTrack) readings.push(...readLinkReport(await track.getRTCStatsReport().catch(() => undefined), 'up', publication.trackSid));
      }
      let voices = 0;
      for (const participant of this.room.remoteParticipants.values()) {
        for (const publication of participant.trackPublications.values()) {
          if (voices >= 4 || !(publication.track instanceof RemoteAudioTrack)) continue;
          voices += 1;
          readings.push(...readLinkReport(await publication.track.getRTCStatsReport().catch(() => undefined), 'down', publication.trackSid));
        }
      }
      if (this.connection !== 'connected') return;
      this.setLinkWeak(this.link.add(Date.now(), { readings }));
      this.syncLinkReport();
    } finally { this.linkReading = false; }
  }

  /** Your link turned weak or good: the camera is held back or sent again, the screens you watch wait or not, the interface says so. */
  private setLinkWeak(weakNow: boolean) {
    if (weakNow === this.linkWeak) return;
    this.linkWeak = weakNow;
    this.screenPatience(weakNow);
    void this.holdCamera(weakNow);
    this.emit();
  }

  /** The room is told when your link turns weak or good, and again while it stays weak, so a missed message is made up for. */
  private syncLinkReport() {
    const report = this.reportLink;
    if (!report || this.linkReporting) return;
    const due = this.linkWeak !== this.linkReported || (this.linkWeak && Date.now() - this.linkReportedAt >= LINK_REPORT_AGAIN_MS);
    if (!due) return;
    const told = this.linkWeak;
    this.linkReporting = true;
    report(told).then(() => { this.linkReported = told; this.linkReportedAt = Date.now(); }, () => undefined).finally(() => { this.linkReporting = false; });
  }

  /**
   * While your own link is weak, the screens you watch are the smallest layer, and wait for a lost packet to come again (0.8 s later on
   * screen) instead of freezing on a dropped frame. Left to itself the media server tries the larger layers again and again on a link
   * that cannot carry them (each try asks the sharer for a key frame of every layer, which costs everyone watching), and the picture is
   * lost for seconds at a time (#1700); asked for the smallest, it does not try. When the link is good again the size is the tile's.
   */
  private screenPatience(patient: boolean) {
    this.screenPatient = patient;
    for (const participant of this.room.remoteParticipants.values()) this.patientScreen(participant.getTrackPublication(Track.Source.ScreenShare), patient);
  }

  private patientScreen(publication: TrackPublication | undefined, patient: boolean) {
    if (!(publication instanceof RemoteTrackPublication)) return;
    publication.setVideoQuality(patient ? VideoQuality.LOW : VideoQuality.HIGH);
    if (publication.track instanceof RemoteVideoTrack) publication.track.setPlayoutDelay(patient ? SCREEN_PATIENCE_S : 0);
  }

  /**
   * Pauses or resumes sending the camera, keeping it captured (the device stays on and your own picture stays): the media server tells
   * everyone it is paused, and they see your face. Sound is never held back.
   */
  private async holdCamera(hold: boolean) {
    this.cameraHeld = hold;
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    if (!(track instanceof LocalVideoTrack)) { this.cameraHeld = false; return; }
    try { await (hold ? track.pauseUpstream() : track.resumeUpstream()); } catch { /* the track went away meanwhile */ }
  }

  private set(kind: DeviceKind, status: DeviceStatus): DeviceStatus {
    this.devices = { ...this.devices, [kind]: status };
    this.emit();
    return status;
  }

  /** Takes a device's publication back, after the steps already waiting. */
  private release(kind: DeviceKind): Promise<void> {
    return this.inOrder(() => this.releaseNow(kind));
  }

  /** Runs one publication step once the earlier ones are over; a step that fails does not stop the ones after it. */
  private inOrder<T>(step: () => Promise<T>): Promise<T> {
    const run = this.publications.then(step, step);
    this.publications = run.catch(() => undefined);
    return run;
  }

  private async releaseNow(kind: DeviceKind) {
    const source = kind === 'mic' ? Track.Source.Microphone : kind === 'camera' ? Track.Source.Camera : Track.Source.ScreenShare;
    const publication = this.room.localParticipant.getTrackPublication(source);
    const track = publication?.track;
    if (kind === 'mic') this.audio.detachMic();
    if (kind === 'screen') {
      // The screen's sound goes with the screen.
      this.screenSound = null;
      this.screenSurface = null;
      const sound = this.room.localParticipant.getTrackPublication(Track.Source.ScreenShareAudio)?.track;
      if (sound) { try { await this.room.localParticipant.unpublishTrack(sound, true); } catch { sound.stop(); } }
    }
    if (!track) return;
    // Unpublish and stop: a muted-but-captured device would keep the browser's recording light on.
    try { await this.room.localParticipant.unpublishTrack(track, true); } catch { track.stop(); }
    // A camera turned off takes its background with it: frame times of a stopped capture say nothing about this device (#1708).
    if (kind === 'camera' && track instanceof LocalVideoTrack) this.camera.release(track);
  }

  /** Stops a captured track and takes back its publication, if it has one: after the steps already waiting. */
  private unpublish(track: LocalTrack): Promise<void> {
    return this.inOrder(() => this.unpublishNow(track));
  }

  private async unpublishNow(track: LocalTrack) {
    const published = [...this.room.localParticipant.trackPublications.values()].some((publication) => publication.track === track);
    if (published) { try { await this.room.localParticipant.unpublishTrack(track, true); } catch { /* stopped below */ } }
    track.stop();
  }

  /** Stops every capture of a device that has not finished publishing; its request is already superseded. */
  private stopPending(kind: DeviceKind) {
    for (const track of this.pending[kind]) track.stop();
    this.pending[kind].clear();
  }

  /**
   * A dropped connection supersedes every device request still in progress, including a capture
   * that has not returned yet (a permission prompt): its late track is stopped instead of
   * published after the reconnect, and turning the device on again needs a new action.
   */
  private interruptRequests() {
    for (const kind of ['mic', 'camera', 'screen'] as const) {
      this.stopPending(kind);
      if (this.devices[kind].state !== 'starting') continue;
      this.generation[kind]++;
      const device = kind === 'mic' ? 'microphone' : kind === 'camera' ? 'camera' : 'screen';
      this.devices = { ...this.devices, [kind]: { state: 'off', note: `The connection dropped before the ${device} started, so nothing was sent. It is off.` } };
    }
  }

  private async stopDevice(kind: DeviceKind, status: DeviceStatus): Promise<DeviceStatus> {
    this.generation[kind]++;
    this.stopPending(kind);
    // Its capture stops at once, so nothing more is sent even while a step ahead of it is still with the media server, and the device
    // shows as off; its publication is taken back when the steps ahead of it are over.
    this.room.localParticipant.getTrackPublication(kind === 'mic' ? Track.Source.Microphone : kind === 'camera' ? Track.Source.Camera : Track.Source.ScreenShare)?.track?.stop();
    if (kind === 'screen') this.room.localParticipant.getTrackPublication(Track.Source.ScreenShareAudio)?.track?.stop();
    const stopped = this.set(kind, status);
    await this.release(kind);
    return stopped;
  }

  private async checkDevicesStillThere() {
    for (const [kind, input] of [['mic', 'audioinput'], ['camera', 'videoinput']] as const) {
      if (this.devices[kind].state === 'on' && (await hasInput(input)) === false)
        await this.stopDevice(kind, { state: 'missing', note: `The ${kind === 'mic' ? 'microphone' : 'camera'} was disconnected. It is off.` });
    }
    this.emit();
  }

  private onLocalUnpublished(publication: LocalTrackPublication) {
    this.trackDiagnostics.forget(publication.trackSid);
    const kind: DeviceKind | null = publication.source === Track.Source.Microphone ? 'mic'
      : publication.source === Track.Source.Camera ? 'camera' : publication.source === Track.Source.ScreenShare ? 'screen' : null;
    if (kind === 'mic') this.audio.detachMic();
    if (kind === 'camera') this.cameraHeld = false;
    if (kind && this.devices[kind].state === 'on' && !(kind === 'screen' && this.republishing > 0))
      this.devices = { ...this.devices, [kind]: { state: 'off', note: kind === 'screen' ? 'Screen sharing stopped.' : null } };
    this.emit();
  }

  private onSubscribed(track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) {
    // A screen's sound shared from your own other tab or device is never played back to you: it would come back into the call (#1665).
    if (publication.source === Track.Source.ScreenShareAudio && userIdOf(participant.identity) === userIdOf(this.room.localParticipant.identity)) {
      publication.setSubscribed(false);
      this.emit();
      return;
    }
    if (track instanceof RemoteVideoTrack && publication.source === Track.Source.ScreenShare) {
      askByDevicePixels(track);
      if (this.screenPatient) this.patientScreen(publication, true);
    }
    if (track.kind === Track.Kind.Audio) {
      const element = track.attach() as HTMLAudioElement;
      // This voice's volume and Mute for me, and Quiet (#1244): how it plays is this person's own setting. Their screen's sound has a
      // volume of its own (#1665).
      this.audio.playback.attach(element, userIdOf(participant.identity) ?? '', publication.source === Track.Source.ScreenShareAudio);
      this.audioHost.append(element);
      if (!this.hearing) publication.setEnabled(false);
    }
    this.emit();
  }

  private onDisconnected(reason?: DisconnectReason) {
    this.stopLinkWatch();
    this.trackDiagnostics.clear();
    this.connection = 'disconnected';
    if (this.leaving) this.endReason = 'left';
    else if (reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.ROOM_CLOSED) this.endReason = 'room-ended';
    else if (reason === DisconnectReason.PARTICIPANT_REMOVED) this.endReason = 'removed';
    else if (reason === DisconnectReason.DUPLICATE_IDENTITY) this.endReason = 'elsewhere';
    else if (reason === DisconnectReason.CLIENT_INITIATED) this.endReason = 'left';
    else this.endReason = 'lost';
    this.devices = { mic: { state: 'off', note: null }, camera: { state: 'off', note: null }, screen: { state: 'off', note: null } };
    this.audio.reset();
    for (const element of this.audioHost.querySelectorAll('audio')) element.remove();
    this.emit();
  }

  private video(participant: Participant, publication: TrackPublication | undefined, source: 'camera' | 'screen', local: boolean): VideoRef | null {
    const track = publication?.track;
    if (!publication || !track || publication.isMuted) return null;
    const userId = userIdOf(participant.identity) ?? participant.identity;
    const dims = publication.dimensions;
    return {
      key: `${participant.identity}:${source}`,
      trackSid: publication.trackSid,
      userId, source, local,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      paused: track instanceof RemoteVideoTrack && track.streamState === Track.StreamState.Paused,
      attach: (element) => { track.attach(element); return () => { track.detach(element); }; },
    };
  }

  private person(participant: Participant, local: boolean): MediaPerson | null {
    const userId = userIdOf(participant.identity);
    if (!userId) return null;
    const mic = participant.getTrackPublication(Track.Source.Microphone);
    const sound = participant.getTrackPublication(Track.Source.ScreenShareAudio);
    return {
      userId, local,
      speaking: participant.isSpeaking,
      quality: quality(participant.connectionQuality),
      weak: this.isWeak(participant),
      mic: !!mic?.track && !mic.isMuted,
      camera: this.video(participant, participant.getTrackPublication(Track.Source.Camera), 'camera', local),
      screen: this.video(participant, participant.getTrackPublication(Track.Source.ScreenShare), 'screen', local),
      screenSound: !local && !!sound?.track && !sound.isMuted,
      joinedAt: joinedAtOf(participant),
      following: participant.attributes?.[LIVE_FOLLOWING_ATTRIBUTE] || null,
    };
  }

  private build(): MediaSnapshot {
    const people: MediaPerson[] = [];
    const screens: VideoRef[] = [];
    const cameras: VideoRef[] = [];
    if (this.connection === 'connected' || this.connection === 'reconnecting') {
      const local = this.room.localParticipant;
      for (const participant of [local, ...this.room.remoteParticipants.values()]) {
        if (!userIdOf(participant.identity)) continue;
        const mine = participant === local;
        const camera = this.video(participant, participant.getTrackPublication(Track.Source.Camera), 'camera', mine);
        if (camera) cameras.push(camera);
        const screen = mine ? null : this.video(participant, participant.getTrackPublication(Track.Source.ScreenShare), 'screen', false);
        if (screen) screens.push(screen);
      }
      const me = this.person(this.room.localParticipant, true);
      if (me) people.push(me);
      // Stable order: by join time, so tiles and faces never reshuffle while someone speaks.
      const remote = [...this.room.remoteParticipants.values()].map((participant) => this.person(participant, false))
        .filter((person): person is MediaPerson => !!person).sort((a, b) => a.joinedAt - b.joinedAt || a.userId.localeCompare(b.userId));
      // One person with two tabs or devices is several participants but one face (#128).
      for (const person of remote) {
        // Your own other device is still you: your entry shows only this device's state.
        const same = people.find((known) => known.userId === person.userId);
        if (!same) { people.push(person); continue; }
        if (same.local) continue;
        same.speaking ||= person.speaking;
        same.weak ||= person.weak;
        same.mic ||= person.mic;
        same.camera ??= person.camera;
        same.screen ??= person.screen;
        same.screenSound ||= person.screenSound;
        same.following ??= person.following;
      }
    }
    return {
      connection: this.connection,
      endReason: this.endReason,
      people,
      screens,
      cameras,
      devices: this.devices,
      canPlayAudio: this.room.canPlaybackAudio,
      hearing: this.hearing,
      screenMode: this.screenMode,
      screenSound: this.devices.screen.state === 'on' ? this.screenSound : null,
      screenSurface: this.devices.screen.state === 'on' ? this.screenSurface : null,
    };
  }

  private emit() {
    this.snapshot = this.build();
    for (const listener of this.listeners) listener();
  }
}
