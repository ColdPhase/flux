import { useCallback, useEffect, useRef } from 'react';
import { READING_BEAT_MS, READING_GAP_MS, READING_IDLE_MS, READING_SETTLE_MS, type ReadingPlace } from '@flux/contracts';
import { reportReading } from '../api/reading';

/**
 * A tab that shows a conversation says so (#1643, #1650): when the place is on screen in a visible window that the person uses, and again every
 * `READING_BEAT_MS`; and that it left when the window goes to the background, the page is hidden or closed, the place is left, or nobody has used
 * the window for `READING_IDLE_MS` (a computer left showing a space must not keep the person's phone quiet). The server does two things with it.
 * It sends no push for a message in the place the person reads (Safari has no invisible push, so the service worker could not hide one). And a
 * space shown to its end moves its return point, so Home's "New messages" does not list what was read here, also on a phone that never leaves
 * the place (the system puts the app away, or closes it).
 *
 * `atEnd` says whether the newest message is on screen when a report is made. The returned `nudge` is for the moments that change that, a
 * reader reaching the end and a message arriving there. A report waits `READING_SETTLE_MS` for the moment to settle (an opening, a flick, a
 * few messages in a row), and one that says the same as the last waits until `READING_GAP_MS` after it: a tab reports at most a few times a
 * minute however busy the conversation is. A report that fails is not asked again: the next beat says it.
 */
const ACTIVITY = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus'] as const;

/** The "left" of a place left inside the page waits a moment: the next place opened meanwhile replaces it, so a move between places is one report. */
let leaving = 0;

export function useReading(place: ReadingPlace | null, atEnd: () => boolean = () => false) {
  const type = place?.type ?? null;
  const id = place?.id ?? null;
  const end = useRef(atEnd);
  useEffect(() => { end.current = atEnd; });
  const report = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!type || !id) return undefined;
    window.clearTimeout(leaving);
    leaving = 0;
    const here: ReadingPlace = { type, id };
    let beat = 0;
    let next = 0;
    let last = 0;
    // What the last report said: `null` before the first one and after the tab said it left.
    let said: boolean | null = null;
    let used = Date.now();
    const visible = () => document.visibilityState === 'visible';
    const idle = () => Date.now() - used > READING_IDLE_MS;
    const stop = () => { window.clearTimeout(beat); window.clearTimeout(next); beat = 0; next = 0; };
    const leave = (onTheWayOut: boolean) => { said = null; void reportReading(null, false, onTheWayOut).catch(() => undefined); };
    const say = () => {
      stop();
      if (!visible()) return;
      if (idle()) { if (said !== null) leave(false); return; }
      last = Date.now();
      said = end.current();
      beat = window.setTimeout(say, READING_BEAT_MS);
      void reportReading(here, said).catch(() => undefined);
    };
    const soon = () => {
      if (!visible() || next) return;
      const wait = end.current() !== said ? READING_SETTLE_MS : Math.max(READING_SETTLE_MS, last + READING_GAP_MS - Date.now());
      next = window.setTimeout(say, wait);
    };
    const changed = () => {
      if (visible()) { used = Date.now(); soon(); return; }
      stop();
      if (said !== null) leave(true);
    };
    // The person is back after a while away: the place is reported again.
    const use = () => { const away = idle() || said === null; used = Date.now(); if (away) soon(); };
    // A page put away or closed sends no more beats; saying so lets the pushes start at once instead of when the last beat runs out.
    const closing = () => { stop(); if (said !== null) leave(true); };
    report.current = soon;
    if (visible()) soon();
    document.addEventListener('visibilitychange', changed);
    window.addEventListener('pagehide', closing);
    for (const name of ACTIVITY) window.addEventListener(name, use, { capture: true, passive: true });
    document.addEventListener('scroll', use, { capture: true, passive: true });
    return () => {
      stop();
      document.removeEventListener('visibilitychange', changed);
      window.removeEventListener('pagehide', closing);
      for (const name of ACTIVITY) window.removeEventListener(name, use, { capture: true });
      document.removeEventListener('scroll', use, { capture: true });
      report.current = null;
      // The place was left inside the page (another view, another space): in order with the next report, and only if no place follows at once.
      if (said !== null && visible()) leaving = window.setTimeout(() => { leaving = 0; void reportReading(null).catch(() => undefined); }, READING_SETTLE_MS);
    };
  }, [type, id]);
  return useCallback(() => report.current?.(), []);
}
