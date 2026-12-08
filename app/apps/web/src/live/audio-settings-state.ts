import { useSyncExternalStore } from 'react';
import type { AudioSnapshot, CallAudio } from './call-audio';
import type { CameraControl, CameraSnapshot } from './camera';

/**
 * Which of the strip's two settings is open: Audio settings (#1244) or the Camera choice (#1708). Two places open each, the device's small arrow in
 * the strip and a row of ⋯, and the strip's device control shows them, so the open state sits here rather than in any of them. One at a time:
 * opening one closes the other, as the strip's other popovers do.
 */
type Which = 'audio' | 'camera' | null;
let open: Which = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function set(next: Which) {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}

export const openAudioSettings = () => set('audio');
export const closeAudioSettings = () => { if (open === 'audio') set(null); };
export const toggleAudioSettings = () => set(open === 'audio' ? null : 'audio');
export const useAudioSettingsOpen = () => useSyncExternalStore(subscribe, () => open === 'audio', () => false);

export const openCameraSettings = () => set('camera');
export const closeCameraSettings = () => { if (open === 'camera') set(null); };
export const toggleCameraSettings = () => set(open === 'camera' ? null : 'camera');
export const useCameraSettingsOpen = () => useSyncExternalStore(subscribe, () => open === 'camera', () => false);

const noSubscription = () => () => undefined;
const nothing = () => null;

/** The sound settings of the call as plain values, or `null` before a call has a connection. */
export function useAudioSnapshot(audio: CallAudio | null): AudioSnapshot | null {
  return useSyncExternalStore(audio?.subscribe ?? noSubscription, audio?.getSnapshot ?? nothing);
}

/** The camera's device and background as plain values, or `null` before there is a connection. */
export function useCameraSnapshot(camera: CameraControl | null): CameraSnapshot | null {
  return useSyncExternalStore(camera?.subscribe ?? noSubscription, camera?.getSnapshot ?? nothing);
}
