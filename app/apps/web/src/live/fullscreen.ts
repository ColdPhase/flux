import { useSyncExternalStore } from 'react';

/**
 * Full screen of the call (C-87, #1707). The element that goes full screen holds the strip and the call view (`.app__main`), so the sidebar and
 * the header go and the microphone, camera and Leave stay where they are. iPad and Android take an element; iPhone Safari has no element full
 * screen, so a shared screen's own video plays in the system player (`webkitEnterFullscreen`) and Flux's controls are back after Done.
 */
type WebkitDocument = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };
type WebkitElement = HTMLElement & { webkitRequestFullscreen?: () => void };
type WebkitVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void; webkitExitFullscreen?: () => void; webkitDisplayingFullscreen?: boolean };

const target = () => document.querySelector<HTMLElement>('.app__main');

/** The element that is full screen now, by either name. */
function current(): Element | null {
  return document.fullscreenElement ?? (document as WebkitDocument).webkitFullscreenElement ?? null;
}

export function isCallFullscreen(): boolean {
  const element = current();
  if (element) return element === target();
  const video = document.querySelector<WebkitVideo>('.lv-screen video');
  return !!video?.webkitDisplayingFullscreen;
}

/** Whether this browser has any full screen for the call: an element's, or a video's own (iPhone). */
export function canFullscreenCall(): boolean {
  const element = target() as WebkitElement | null;
  if (element && (typeof element.requestFullscreen === 'function' || typeof element.webkitRequestFullscreen === 'function') && document.fullscreenEnabled !== false) return true;
  return typeof (document.createElement('video') as WebkitVideo).webkitEnterFullscreen === 'function';
}

/** Full screen on, or off when it is on. Never throws: a browser that refuses leaves the call as it is. */
export async function toggleCallFullscreen(): Promise<void> {
  try {
    if (isCallFullscreen()) {
      const video = document.querySelector<WebkitVideo>('.lv-screen video');
      if (current()) { if (typeof document.exitFullscreen === 'function') await document.exitFullscreen(); else (document as WebkitDocument).webkitExitFullscreen?.(); }
      else video?.webkitExitFullscreen?.();
      return;
    }
    const element = target() as WebkitElement | null;
    if (typeof element?.requestFullscreen === 'function') { await element.requestFullscreen({ navigationUI: 'hide' }); return; }
    if (element?.webkitRequestFullscreen) { element.webkitRequestFullscreen(); return; }
    // iPhone: the shared screen's own video, in the system player.
    document.querySelector<WebkitVideo>('.lv-screen video')?.webkitEnterFullscreen?.();
  } catch { /* the browser refused (a gesture is needed, or the page may not): nothing changes */ }
}

function subscribe(listener: () => void) {
  const names = ['fullscreenchange', 'webkitfullscreenchange'];
  for (const name of names) document.addEventListener(name, listener);
  // The system player's end on iPhone is a video event, which bubbles in the capture phase only.
  document.addEventListener('webkitendfullscreen', listener, true);
  document.addEventListener('webkitbeginfullscreen', listener, true);
  return () => {
    for (const name of names) document.removeEventListener(name, listener);
    document.removeEventListener('webkitendfullscreen', listener, true);
    document.removeEventListener('webkitbeginfullscreen', listener, true);
  };
}

/** Whether the call is full screen now. */
export function useCallFullscreen(): boolean {
  return useSyncExternalStore(subscribe, isCallFullscreen, () => false);
}

/** Leaves full screen at once, for what cannot show inside it (a sheet is drawn on the page, outside the full-screen element). */
export function leaveCallFullscreen(): void {
  if (isCallFullscreen()) void toggleCallFullscreen();
}
