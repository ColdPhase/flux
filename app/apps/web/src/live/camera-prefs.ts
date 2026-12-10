/**
 * What a person chose for the camera in a call (#1708, C-86): the device and the background, kept on this browser only. Pure: no browser
 * objects (but for the one WebAssembly question), so the rules are tested without a browser. Nothing here is sent to anyone.
 */
import { say, type Say } from '../i18n/say.js';

export const CAMERA_KEY = 'flux.live.camera';

/** None, Blur and two calm pictures made for Flux. */
export type Background = 'none' | 'blur' | 'sand' | 'slate';
export const BACKGROUNDS: readonly { id: Background; word: string; key: string }[] = [
  { id: 'none', word: 'None', key: 'call.camera.bgNone' }, // i18n-skip: `word` is the name in the console's log; `key` is what people read
  { id: 'blur', word: 'Blur', key: 'call.camera.bgBlur' }, // i18n-skip: the log's word
  { id: 'sand', word: 'Sand', key: 'call.camera.bgSand' }, // i18n-skip: the log's word
  { id: 'slate', word: 'Slate', key: 'call.camera.bgSlate' }, // i18n-skip: the log's word
];

/** The background's name in a log line (English, for developers). People read `t(backgroundKey(id))`. */
export const backgroundWord = (background: Background) => BACKGROUNDS.find((item) => item.id === background)!.word;
export const backgroundKey = (background: Background) => BACKGROUNDS.find((item) => item.id === background)!.key;

export interface CameraPrefs {
  /** The camera chosen, `null` for the browser's default. The label is kept to say what went missing. */
  id: string | null;
  label: string | null;
  background: Background;
}

export const DEFAULT_CAMERA: CameraPrefs = { id: null, label: null, background: 'none' };

export type CameraStorage = Pick<Storage, 'getItem' | 'setItem'>;

const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 && value.length <= 300 ? value : null);

export function normalizeCamera(raw: unknown): CameraPrefs {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const background = BACKGROUNDS.find((item) => item.id === data.background)?.id ?? 'none';
  return { id: text(data.id), label: text(data.label), background };
}

/** A blocked, empty or damaged store gives the defaults; it never throws. */
export function readCamera(storage: CameraStorage | null | undefined): CameraPrefs {
  try {
    const stored = storage?.getItem(CAMERA_KEY);
    return normalizeCamera(stored ? JSON.parse(stored) : null);
  } catch { return { ...DEFAULT_CAMERA }; }
}

/** A blocked or full store means the choice lasts only for this tab. */
export function writeCamera(storage: CameraStorage | null | undefined, prefs: CameraPrefs): boolean {
  try { storage?.setItem(CAMERA_KEY, JSON.stringify(prefs)); return !!storage; } catch { return false; }
}

/** The words for a camera that went missing, once. */
export function missingCameraNote(label: string | null): Say {
  return label ? say('call.camera.goneNamed', { label }) : say('call.camera.gone');
}

// ---- A device that is too slow for a background ----

/** While a background is on, the 95th percentile of a frame's time above this (under 15 frames a second) is a device too slow for it. */
export const SLOW_FRAME_MS = 66;
/** The window the rule reads: the last 60 frames, after the first 15 (a processor's first frames compile its shaders). */
export const SLOW_WINDOW = 60;
export const SLOW_WARMUP = 15;

/** The 95th percentile of the last 60 frame times (milliseconds), or `null` before there are enough frames to say. */
export function slowPercentile(times: readonly number[]): number | null {
  const frames = times.slice(-SLOW_WINDOW);
  if (frames.length < SLOW_WINDOW / 2) return null;
  const sorted = [...frames].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1]!;
}

/** The device cannot keep a background at 15 frames a second: more than one frame in twenty took longer than the limit. */
export function tooSlow(times: readonly number[]): boolean {
  const value = slowPercentile(times);
  return value !== null && value > SLOW_FRAME_MS;
}

/** Median of the same window, for the diagnostics line. */
export function median(times: readonly number[]): number | null {
  const frames = times.slice(-SLOW_WINDOW);
  if (!frames.length) return null;
  const sorted = [...frames].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

// ---- What this browser can do ----

/** A module with one SIMD instruction: MediaPipe's WebAssembly served by Flux is the SIMD build only. */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);

export function simdSupported(): boolean {
  try { return typeof WebAssembly === 'object' && WebAssembly.validate(SIMD_PROBE); } catch { return false; }
}
