import { useCallback, useEffect, useRef } from 'react';
import { READING_BEAT_MS, type ReadingPlace } from '@flux/contracts';
import { reportReading } from '../api/reading';

/**
 * A tab that shows a conversation says so (#1643, #1650): when the place is on screen in a visible window, now and every `READING_BEAT_MS`,
 * and that it left when the window goes to the background, the page is hidden or closed, or the place is left. The server does two things
 * with it. It sends no push for a message in the place the person reads (Safari has no invisible push, so the service worker could not hide
 * one). And a space shown to its end moves its return point, so Home's "New messages" does not list what was read here, also on a phone that
 * never leaves the place (the system puts the app away, or closes it).
 *
 * `atEnd` says whether the newest message is on screen when a report is made. The returned `nudge` is for the moments that change that, a
 * reader reaching the end and a message arriving there: it reports once the burst is over (the reads of a flick, a few messages in a row).
 * A report that fails is not asked again: the next beat says it.
 */
const NUDGE_MS = 1200;

export function useReading(place: ReadingPlace | null, atEnd: () => boolean = () => false) {
  const type = place?.type ?? null;
  const id = place?.id ?? null;
  const end = useRef(atEnd);
  useEffect(() => { end.current = atEnd; });
  const report = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!type || !id) return undefined;
    const here: ReadingPlace = { type, id };
    let timer = 0;
    let nudged = 0;
    const visible = () => document.visibilityState === 'visible';
    const say = () => { if (visible()) void reportReading(here, end.current()).catch(() => undefined); };
    const leave = (onTheWayOut = true) => { void reportReading(null, false, onTheWayOut).catch(() => undefined); };
    const stop = () => { window.clearInterval(timer); timer = 0; window.clearTimeout(nudged); nudged = 0; };
    const start = () => { stop(); say(); timer = window.setInterval(say, READING_BEAT_MS); };
    const changed = () => { if (visible()) start(); else { stop(); leave(); } };
    report.current = () => {
      if (!visible() || nudged) return;
      nudged = window.setTimeout(() => { nudged = 0; say(); }, NUDGE_MS);
    };
    if (visible()) start();
    document.addEventListener('visibilitychange', changed);
    // A page put away or closed sends no more beats; saying so lets the pushes start at once instead of when the last beat runs out.
    const closing = () => leave();
    window.addEventListener('pagehide', closing);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', changed);
      window.removeEventListener('pagehide', closing);
      report.current = null;
      // The place was left inside the page (another view, another space): in order with the next report, not on the way out.
      if (visible()) leave(false);
    };
  }, [type, id]);
  return useCallback(() => report.current?.(), []);
}
