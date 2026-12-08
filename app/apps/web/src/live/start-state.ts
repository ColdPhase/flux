/**
 * How the microphone and the camera start in the preview before a call (#1706, C-86): as they were last turned on or off on this browser,
 * but only when the browser already allows the device, so that opening the preview never asks for anything. Pure rules and one small
 * browser question; nothing here is sent to anyone.
 */

export const START_KEY = 'flux.live.start';

export interface StartState { mic: boolean; camera: boolean }
export type StartStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const OFF: StartState = { mic: false, camera: false };

/** A stored value of any shape; the first time, and for anything damaged, both are off. */
export function normalizeStart(raw: unknown): StartState {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return { mic: data.mic === true, camera: data.camera === true };
}

export function readStart(storage: StartStorage | null | undefined): StartState {
  try {
    const stored = storage?.getItem(START_KEY);
    return normalizeStart(stored ? JSON.parse(stored) : null);
  } catch { return { ...OFF }; }
}

/** Keeps what was last chosen. A blocked or full store means the next preview starts with both off. */
export function writeStart(storage: StartStorage | null | undefined, state: StartState): boolean {
  try { storage?.setItem(START_KEY, JSON.stringify(state)); return !!storage; } catch { return false; }
}

function local(): Storage | null {
  try { return localStorage; } catch { return null; }
}

/** A device was turned on or off by the person (in the preview or in the call): the next preview starts so. */
export function rememberStart(kind: keyof StartState, on: boolean): void {
  const storage = local();
  writeStart(storage, { ...readStart(storage), [kind]: on });
}

export function recalledStart(): StartState {
  return readStart(local());
}

/** Whether the browser already allows a device. Anything but `granted`, a browser that cannot say included, is "not yet": it asks nothing. */
export async function alreadyAllowed(name: 'microphone' | 'camera'): Promise<boolean> {
  try {
    const status = await navigator.permissions.query({ name: name as PermissionName });
    return status.state === 'granted';
  } catch { return false; }
}

/** What the preview turns on by itself: the devices last on, if the browser already allows them. */
export function startsOn(remembered: StartState, allowed: StartState): StartState {
  return { mic: remembered.mic && allowed.mic, camera: remembered.camera && allowed.camera };
}
