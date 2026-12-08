import { useEffect, useLayoutEffect, useRef } from 'react';
import { Button } from '../ui';

/**
 * Earlier messages load by themselves (founder direction, Hubert, 2026-11-22, #1654): the row at the top of a conversation, a thread or a
 * direct message is one control. Its words and its press stay (a keyboard or a screen reader presses it), and it shows that it is loading;
 * when the reader scrolls up and it comes within about one screen of what they see, the older page is asked for, and `useKeepPlace` (or the stream's own
 * anchoring) leaves the entry the reader was looking at where it was. One page is asked for at a time: the row asks only while it is not busy,
 * and again only once the page that was asked for is in (a short page that leaves the row near still chains to the next).
 */

/** The nearest ancestor that scrolls: the feed the row stands at the top of. */
function scrollerOf(node: HTMLElement): HTMLElement | null {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === 'auto' || overflowY === 'scroll') return parent;
  }
  return null;
}

export function LoadEarlier({ label, busy, onLoad, auto = true }: {
  label: string; busy: boolean; onLoad: () => void;
  /** False while the place is still opening or a read has failed: the row waits for a press then (a failed read is not asked again by itself). */
  auto?: boolean;
}) {
  const row = useRef<HTMLButtonElement>(null);
  const load = useRef(onLoad);
  // The reader has moved up since the place settled: only then does the row ask by itself. A place that opens at its top (a conversation never
  // opened starts at the oldest message read back, #862) keeps its request budget until someone scrolls, and a press always works.
  const armed = useRef(false);
  useEffect(() => { load.current = onLoad; });
  useEffect(() => {
    if (!auto) { armed.current = false; return undefined; }
    const node = row.current;
    if (!node || busy || typeof IntersectionObserver === 'undefined') return undefined;
    const feed = scrollerOf(node);
    if (!feed) return undefined;
    let observer: IntersectionObserver | null = null;
    const watch = () => {
      if (observer) return;
      // A new observer reports where the row is at once, so a page that leaves the row near asks for the next one.
      observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer?.disconnect();
        load.current();
      }, { root: feed, rootMargin: `${feed.clientHeight}px 0px 0px 0px` });
      observer.observe(node);
    };
    if (armed.current) {
      watch();
      return () => observer?.disconnect();
    }
    let last = feed.scrollTop;
    let touchY = 0;
    const arm = () => { armed.current = true; stop(); watch(); };
    const onScroll = () => { if (feed.scrollTop < last) arm(); last = feed.scrollTop; };
    const onWheel = (event: WheelEvent) => { if (event.deltaY < 0) arm(); };
    const onTouchStart = (event: TouchEvent) => { touchY = event.touches[0]?.clientY ?? 0; };
    const onTouchMove = (event: TouchEvent) => { if ((event.touches[0]?.clientY ?? 0) > touchY + 4) arm(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') arm(); };
    const stop = () => {
      feed.removeEventListener('scroll', onScroll);
      feed.removeEventListener('wheel', onWheel);
      feed.removeEventListener('touchstart', onTouchStart);
      feed.removeEventListener('touchmove', onTouchMove);
      feed.removeEventListener('keydown', onKey);
    };
    feed.addEventListener('scroll', onScroll, { passive: true });
    feed.addEventListener('wheel', onWheel, { passive: true });
    feed.addEventListener('touchstart', onTouchStart, { passive: true });
    feed.addEventListener('touchmove', onTouchMove, { passive: true });
    feed.addEventListener('keydown', onKey);
    return () => { stop(); observer?.disconnect(); };
  }, [auto, busy]);
  return <Button ref={row} variant="quiet" busy={busy} onClick={() => onLoad()}>{label}</Button>;
}

/** The first message of the feed that is (partly) in view, and how far below the feed's top it starts. */
function firstInView(feed: HTMLElement): { el: HTMLElement; offset: number } | null {
  const top = feed.getBoundingClientRect().top;
  for (const el of feed.querySelectorAll<HTMLElement>('li[data-message-id]')) {
    const box = el.getBoundingClientRect();
    if (box.bottom > top + 1) return { el, offset: box.top - top };
  }
  return null;
}

/**
 * Earlier messages joining above the reader do not move what they read (#1654): the first message in view keeps its place, to the pixel,
 * when the first entry of the list changes. The place is read as the reader scrolls (a frame behind at most), so a page that arrives
 * while they are still moving is placed by where they are now, not by where they were when it was asked for.
 */
export function useKeepPlace(feed: HTMLElement | null, firstKey: string | null) {
  const place = useRef<{ el: HTMLElement; offset: number } | null>(null);
  const first = useRef(firstKey);
  useEffect(() => {
    if (!feed) return undefined;
    let frame = 0;
    const record = () => { frame = 0; place.current = firstInView(feed); };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(record); };
    record();
    feed.addEventListener('scroll', onScroll, { passive: true });
    return () => { feed.removeEventListener('scroll', onScroll); if (frame) cancelAnimationFrame(frame); };
  }, [feed]);
  useLayoutEffect(() => {
    if (first.current === firstKey) return;
    const was = first.current;
    first.current = firstKey;
    const kept = place.current;
    // Only entries that joined above: the list had a first entry before, and the one the reader was at is still in the page.
    if (!feed || was === null || !kept?.el.isConnected) return;
    const drift = kept.el.getBoundingClientRect().top - feed.getBoundingClientRect().top - kept.offset;
    if (Math.abs(drift) > 0.5) feed.scrollBy({ top: drift, behavior: 'instant' });
    place.current = firstInView(feed);
  }, [feed, firstKey]);
}
