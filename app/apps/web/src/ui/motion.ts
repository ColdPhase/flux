import { startTransition, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { arrivalShouldAnimate, arrivals, cssTimeToMs, loopShouldRun } from './motion-rules.js';
import { prefersReducedMotion } from './motion-preference.js';

/**
 * Motion helpers. Durations and easings come from the CSS tokens, which are 0ms under
 * prefers-reduced-motion (motion-preference.ts), so script-driven motion switches off together with CSS motion.
 */

// The tokens are read once and kept (#1689): a computed style read in the frame a motion starts makes the browser bring the whole page's
// style up to date first, which on a long conversation took the frame the sheet should have moved in. They change only with the system's
// reduced-motion setting (tokens.css) or the root element's theme (`data-theme`), and are read again then; the attributes and style a tap or
// a measure sets on it (`data-input`, inputMode.ts) leave them.
const tokens = new Map<string, string>();
let watching = false;
function watchTokens() {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  const forget = () => tokens.clear();
  window.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', forget);
  if (typeof MutationObserver !== 'undefined') new MutationObserver(forget).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}
export function token(name: string): string {
  watchTokens();
  const kept = tokens.get(name);
  if (kept !== undefined) return kept;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  // Read before the style sheet has arrived: nothing is kept, so the next read has the value.
  if (value) tokens.set(name, value);
  return value;
}

export type DurationToken = '--dur-1' | '--dur-in' | '--dur-out' | '--dur-highlight';

export function duration(name: DurationToken): number {
  if (prefersReducedMotion()) return 0;
  return cssTimeToMs(token(name));
}

export type Easing = '--ease-out' | '--ease-in';

// Nothing moves on its own while the first screen is put up (#593 AC-6): the shell marks motion ready once it has
// committed and painted. Motion that answers the person's own input is never held back: a press or a panel opened by a
// click in the first moments still moves. A page that is hidden does not move either; what it was showing is its end state.
let ready = false;
let lastInput = -Infinity;
/** How many inputs the person has made, and the one that a motion has answered (see `claimInput`). */
let inputs = 0;
let claimed = 0;
const ANSWERS_INPUT = 1000;
const CLAIM_WINDOW = 2000;
export function markMotionReady() { ready = true; }
/**
 * One motion per action (#863 rule 4, 5): the person's latest input is answered by one motion. The first caller after it, within
 * `CLAIM_WINDOW` (a change that waits on the server may take a while), gets true; every later one (the server's echo of the change, a refetch, a live update) and any change without an input
 * get false and must not animate. A list asks it before it slides, grows or collapses its rows.
 */
export function claimInput(): boolean {
  if (inputs === claimed || performance.now() - lastInput >= CLAIM_WINDOW) return false;
  claimed = inputs;
  return true;
}
/** Whether script-driven motion may run now: after first paint or answering input, with the page visible. */
export function motionAllowed(): boolean {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  return ready || performance.now() - lastInput < ANSWERS_INPUT;
}

/** Every animation the helpers below start carries this id, so they can be told from the page's own CSS. */
export const MOTION_ID = 'flux-motion';
/** The press's own (press.ts). */
export const PRESS_ID = 'flux-press';
const ours = (animation: Animation) => animation.id === MOTION_ID;
// The helpers' own animations by element (#1689): whether one is still in effect is known without `getAnimations()`, which brings the page's
// style up to date first. In effect: running or paused, or finished and still holding its end (`fill: 'forwards'`).
const started = new WeakMap<Element, Set<Animation>>();
/** Counts an animation of ours made with `el.animate` (a row's slide, a size swap) as the helpers' own, so `settle` continues from it. */
export function own(el: Element, animation: Animation) {
  let set = started.get(el);
  if (!set) { set = new Set(); started.set(el, set); }
  set.add(animation);
  const done = () => { if (animation.playState === 'idle' || !holds(animation)) set.delete(animation); };
  animation.finished.then(done, () => set.delete(animation));
}
const holds = (animation: Animation) => { const fill = animation.effect?.getTiming().fill; return fill === 'forwards' || fill === 'both'; };
const inEffect = (animation: Animation) => animation.playState === 'running' || animation.playState === 'paused' || (animation.playState === 'finished' && holds(animation));
function ownInEffect(el: Element): Animation[] {
  const set = started.get(el);
  if (!set) return [];
  const live = [...set].filter(inEffect);
  if (live.length !== set.size) started.set(el, new Set(live));
  return live;
}
/** Ends the helpers' own animations on an element and its descendants (an exit never lingers into a new state). */
export function cancelMotion(el: Element | null, subtree = false) {
  if (!el) return;
  if (subtree) { el.getAnimations({ subtree }).filter(ours).forEach((animation) => animation.cancel()); return; }
  ownInEffect(el).forEach((animation) => animation.cancel());
  started.delete(el);
}

// Transient animations of ours that `document.getAnimations()` may not list: those on elements inside a shadow root (the picture
// of the old sidebar, SizeSwap.tsx) are not in every engine's list, and the hidden-page guard must still land them.
const tracked = new Set<Animation>();
export function track(animation: Animation) {
  tracked.add(animation);
  const done = () => { tracked.delete(animation); };
  animation.finished.then(done, done);
}

// A read that a press starts (a thread's replies) goes out once the motion that answers the press is under way (#1689): the sheet starts to move
// in the frame after the press, not after the request has been made and its first bytes handled.
const motionWaiters = new Set<() => void>();
function noteMotionStart() {
  if (!motionWaiters.size) return;
  const waiting = [...motionWaiters];
  motionWaiters.clear();
  requestAnimationFrame(() => requestAnimationFrame(() => { for (const done of waiting) done(); }));
}
/** Resolves two frames after the next motion of ours starts, or after `ms` when none does; at once when nothing would move. */
export function afterMotionStarts(ms = 150): Promise<void> {
  if (typeof document === 'undefined' || !motionAllowed() || !duration('--dur-in')) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { motionWaiters.delete(done); window.clearTimeout(timer); resolve(); };
    const timer = window.setTimeout(done, ms);
    motionWaiters.add(done);
  });
}

/** Runs a Web Animation and resolves when it ends (or at once when motion is off). */
export function play(el: Element | null, frames: Keyframe[], ms: number, easing: Easing, options: KeyframeAnimationOptions = {}): Promise<Animation | null> {
  if (!el || !ms || !motionAllowed() || typeof el.animate !== 'function') return Promise.resolve(null);
  const animation = el.animate(frames, { duration: ms, easing: token(easing) || 'ease-out', ...options });
  animation.id = MOTION_ID;
  own(el, animation);
  noteMotionStart();
  return animation.finished.then(() => animation, () => null);
}

/** The opacity and transform an element shows now (a running animation included). */
export interface Pose { opacity?: number | string; transform?: string }

function poseNow(el: Element, keys: (keyof Pose)[]): Pose {
  const style = getComputedStyle(el);
  const pose: Pose = {};
  if (keys.includes('opacity')) pose.opacity = style.opacity;
  if (keys.includes('transform')) pose.transform = style.transform === 'none' ? 'none' : style.transform;
  return pose;
}

/**
 * Moves an element to `to` from where it is now (#593 AC-1): an animation of ours that is still running (a
 * panel closed while it opened, reopened while it left) continues from its current opacity and transform
 * instead of snapping to a start or end pose, so the surface always settles on the latest state. Without a
 * running one it starts from `from`. With motion off it cancels ours and leaves the end state at once.
 */
export function settle(el: Element | null, to: Pose, ms: number, easing: Easing, options: { from?: Pose; fill?: FillMode } = {}): Promise<Animation | null> {
  if (!el) return Promise.resolve(null);
  const keys = (['opacity', 'transform'] as const).filter((key) => to[key] !== undefined || options.from?.[key] !== undefined);
  const running = ownInEffect(el).length > 0;
  // The pose it shows now is read only when it is needed: a motion of ours to continue, or a start that names only part of the pose. A read
  // brings the page's style up to date first, in the frame the motion should start in (#1689).
  const now = running || keys.some((key) => options.from?.[key] === undefined) ? poseNow(el, [...keys]) : {};
  cancelMotion(el);
  if (!ms || !motionAllowed() || typeof el.animate !== 'function') return Promise.resolve(null);
  const from = running ? now : { ...now, ...options.from };
  const animation = el.animate([from as Keyframe, to as Keyframe], { duration: ms, easing: token(easing) || 'ease-out', fill: options.fill ?? 'none' });
  animation.id = MOTION_ID;
  own(el, animation);
  noteMotionStart();
  return animation.finished.then(() => animation, () => null);
}

/**
 * False for the first two frames after `active` turns true, then true (#1689): a sheet starts to move in the frame after the press with what is
 * already known (its skeleton), and what it holds mounts once it moves, as a transition that never holds a frame up. False again once inactive.
 */
export function useAfterFirstFrames(active: boolean): boolean {
  const [ready, setReady] = useState(false);
  if (!active && ready) setReady(false);
  useEffect(() => {
    if (!active || ready) return undefined;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => startTransition(() => setReady(true))); });
    return () => cancelAnimationFrame(frame);
  }, [active, ready]);
  return active && ready;
}

/** Whether a modal or an inert ancestor covers this element, so it can be neither seen nor reached. */
export function isObscured(el: Element): boolean {
  if (el.closest('[inert]')) return true;
  // Sheets that leave the live strip usable do not cover it.
  if (el.closest('.lv-bar') && document.getElementById('root')?.getAttribute('data-modal') === 'strip') return false;
  for (const modal of document.querySelectorAll('[aria-modal="true"], dialog[open]')) if (!modal.contains(el)) return true;
  return false;
}

/**
 * A callback ref for a looping mark (an active run, a live session; #155 AC-4): its animation pauses
 * (`data-motion-paused`) while the page is hidden, the mark is off screen or a modal covers it.
 */
export function useLoopPause<T extends HTMLElement>(): (node: T | null) => void {
  const [node, setNode] = useState<T | null>(null);
  useEffect(() => {
    if (!node) return;
    let intersecting = true;
    let frame = 0;
    const update = () => {
      frame = 0;
      const run = loopShouldRun({ hidden: document.visibilityState === 'hidden', intersecting, obscured: isObscured(node) });
      node.toggleAttribute('data-motion-paused', !run);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const seen = new IntersectionObserver((entries) => { intersecting = entries.some((entry) => entry.isIntersecting); update(); });
    seen.observe(node);
    const covers = new MutationObserver(schedule);
    covers.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-modal', 'inert', 'open'] });
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      seen.disconnect(); covers.disconnect(); document.removeEventListener('visibilitychange', update); if (frame) cancelAnimationFrame(frame);
      // A mark that stops moving (Kreska's expression changes) must not keep a stale pause.
      node.removeAttribute('data-motion-paused');
    };
  }, [node]);
  return setNode;
}

/**
 * Gives a feed's genuinely new entries a short arrival (opacity and a 4px rise over --dur-in) when the
 * reader can see them arrive (#155, UI116-5). Restored history, earlier pages and refreshed entries never
 * move. Each arrived element records `data-arrival` ("animated" or "static"); `onArrived` hears the ids, and whether the reader
 * was at the end of the feed (so they follow what arrives there). `animate: false` only reports: a feed that has no arrival
 * motion still needs to know what arrived (the "N new" line, #1246).
 * Call it after the feed's own layout effects, so visibility is measured where the reader now is.
 */
export function useArrivals(feed: RefObject<HTMLElement | null>, ids: readonly string[], elementFor: (id: string) => HTMLElement | null, onArrived?: (ids: string[], following: boolean) => void, options: { animate?: boolean } = {}) {
  const previous = useRef<readonly string[] | null>(null);
  const key = ids.join('\n');
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = key ? key.split('\n') : [];
    const arrived = arrivals(before, previous.current);
    const pane = feed.current;
    if (!arrived.length || !pane) return;
    const animated = options.animate !== false;
    const ms = animated ? duration('--dur-in') : 0;
    const box = pane.getBoundingClientRect();
    // A reader at the end follows it (#170's position owner may scroll after this runs): entries that
    // only extend the feed below that reader arrive where they are looking (#266). Arrivals are always
    // the newest entries, so what they add runs from the bottom of the entry that ended the feed before
    // them to the bottom of the last one, the space between entries included.
    const current = previous.current;
    const lastSeen = current[current.length - arrived.length - 1];
    const end = lastSeen ? elementFor(lastSeen)?.getBoundingClientRect().bottom : undefined;
    const added = end === undefined
      ? arrived.reduce((sum, id) => sum + (elementFor(id)?.getBoundingClientRect().height ?? 0), 0)
      : Math.max(0, ...arrived.map((id) => (elementFor(id)?.getBoundingClientRect().bottom ?? end) - end));
    const following = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= added + 8;
    for (const id of animated ? arrived : []) {
      const el = elementFor(id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      const animate = arrivalShouldAnimate({ reduced: !ms, hidden: document.visibilityState === 'hidden', visible: (rect.bottom > box.top && rect.top < box.bottom) || following, obscured: isObscured(el) });
      el.dataset.arrival = animate ? 'animated' : 'static';
      if (animate) void play(el, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], ms, '--ease-out');
    }
    onArrived?.(arrived, following);
    // Runs on each change of the ids; the element lookup and listener are read when it does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

/**
 * One short traveling highlight within a list (#155, UI116-5 project selector). It goes to the first
 * item found for `selectors`, in order (e.g. the item being opened, then the current one), moving from
 * where it was (transform over --dur-in, 0 with reduced motion; its height is set at once). An interrupted move retargets
 * from where it is, so it settles on the latest choice. It never takes focus or moves scroll, and hides
 * while the list is not shown. The list gets `has-glide` while the highlight stands in for the current
 * item's own background.
 */
export function useTravelingHighlight(list: RefObject<HTMLElement | null>, glide: RefObject<HTMLElement | null>, selectors: readonly string[]): (item: HTMLElement) => void {
  const order = selectors.join('\n');
  const placed = useRef({ value: false });
  // The chosen item, from the click itself: the highlight starts moving in the next frame, before the
  // router renders the pending navigation (which can take longer than one frame on a large view).
  // After every render: the chosen or current item may have changed.
  useLayoutEffect(() => { placeHighlight(list.current, glide.current, order, placed.current, true); });
  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    const state = placed.current;
    // A resize (the drawer opening, rows wrapping, fonts arriving) places it again without motion.
    const again = () => placeHighlight(list.current, glide.current, order, state, false);
    const observer = new ResizeObserver(again);
    observer.observe(box);
    void document.fonts?.ready.then(again);
    return () => observer.disconnect();
  }, [list, glide, order]);
  return (item) => placeHighlight(list.current, glide.current, order, placed.current, true, item);
}

/** Whether a click on a link opens it here (not a new tab or window, and not already handled). */
export function choosesInPlace(event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented: boolean }): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.defaultPrevented;
}

/** Moves `mark` over the first item of `box` matching `order` (newline-separated selectors). */
function placeHighlight(box: HTMLElement | null, mark: HTMLElement | null, order: string, placed: { value: boolean }, animate: boolean, chosen?: HTMLElement) {
  if (!box || !mark) return;
  // While a row is dragged (ui/reorder.ts) the rows are away from their places: the open row draws its own pill and the highlight is
  // put in place when the drop ends.
  if (box.hasAttribute('data-reordering')) return;
  let current: HTMLElement | null = chosen && box.contains(chosen) ? chosen : null;
  if (!current) for (const selector of order.split('\n')) { current = box.querySelector<HTMLElement>(selector); if (current) break; }
  if (!current || !box.offsetParent) {
    mark.style.opacity = '0';
    box.classList.remove('has-glide');
    placed.value = false;
    return;
  }
  const from = box.getBoundingClientRect();
  const to = current.getBoundingClientRect();
  // The highlight travels when the choice changes. Standing on the item it already stands on, it goes with the item's row, at once: rows
  // that change places (a space moved, one added above) do not slide the highlight after them.
  const y = `translateY(${Math.round(to.top - from.top)}px)`;
  const target = current.dataset.glideId ?? '';
  const fresh = !animate || !placed.value || (mark.dataset.target === target && mark.style.transform !== y);
  if (fresh) mark.style.transition = 'none';
  mark.style.opacity = '1';
  mark.style.transform = y;
  mark.style.height = `${Math.round(to.height)}px`;
  mark.dataset.target = target;
  box.classList.add('has-glide');
  if (fresh) { void mark.offsetWidth; mark.style.transition = ''; }
  placed.value = true;
}

/**
 * Motion pauses while the page is hidden (#593 AC-6). A looping animation is paused and resumed when the page is shown again;
 * a transient one of ours and a menu's or popover's CSS entry or exit (`ui-pop-*`) land on their end state at once, so nothing
 * is half-finished on return; a press in flight is let go. Installed once, before the first render.
 */
let guarded = false;
/** The page's own transient CSS motion: a menu's entry or exit (`ui-pop-*`, ui.css). */
const endsWhenHidden = (animation: Animation) => typeof CSSAnimation !== 'undefined' && animation instanceof CSSAnimation && /^ui-pop/.test(animation.animationName);
export function installMotionGuards() {
  if (guarded || typeof document === 'undefined') return;
  guarded = true;
  for (const type of ['pointerdown', 'pointerup', 'keydown', 'touchstart']) window.addEventListener(type, (event) => { if (event.isTrusted) { lastInput = performance.now(); inputs += 1; } }, { capture: true, passive: true });
  const paused = new Set<Animation>();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      for (const animation of new Set([...document.getAnimations(), ...tracked])) {
        // However far along, and whether running or held at a frame.
        if (animation.playState === 'finished' || animation.playState === 'idle') continue;
        if (animation.id === PRESS_ID) { animation.cancel(); continue; }
        if (ours(animation) || endsWhenHidden(animation)) { animation.finish(); continue; }
        if (animation.playState !== 'running') continue;
        if (animation.effect?.getComputedTiming().iterations === Infinity) { animation.pause(); paused.add(animation); }
      }
    } else {
      for (const animation of paused) if (animation.playState === 'paused') animation.play();
      paused.clear();
    }
  });
}

// What a person just changed (a task's state, by id), so the new drawing of it can morph even when its element is new:
// a row that moves to another group is built again there, and a new element has no earlier value of its own to compare.
const changed = new Map<string, number>();
const JUST = 1500;
/** Says that the thing `key` names was just changed by the person; what shows it next morphs (see `useMorph`). */
export function noteChange(key: string) { changed.set(key, performance.now()); }
const justChanged = (key?: string) => !!key && performance.now() - (changed.get(key) ?? -Infinity) < JUST;

/**
 * A value that changes in place morphs (#593 AC-4): the element it is drawn in settles in from `from` (a soft
 * fade, optionally a little smaller) instead of jumping. Nothing runs for the first value, for a value that was not known
 * before (`undefined`: the thing is still loading, #863) or with motion off. With `key` (see `noteChange`), an element built
 * for a value the person has just changed morphs on its first drawing too.
 */
export function useMorph<T extends Element>(value: unknown, from: Pose = { opacity: 0.35 }, key?: string): RefObject<T | null> {
  const ref = useRef<T>(null);
  const previous = useRef<{ value: unknown } | null>(null);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { value };
    // Only a change from a known state morphs: what was unknown a moment ago is not a change, whatever it turns out to be.
    const earlier = before?.value;
    if (earlier !== undefined ? Object.is(earlier, value) : !justChanged(key)) return;
    if (value === undefined) return;
    void settle(ref.current, { opacity: 1, ...(from.transform ? { transform: 'none' } : {}) }, duration('--dur-in'), '--ease-out', { from });
    // `from` and `key` are constants of the call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return ref;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/** Layout breakpoints from direction C. */
export const MEDIA = {
  navDrawer: '(max-width: 680px)',
  panelOverlay: '(max-width: 1000px)',
  /** Tablet (Spokój, layout per screen): the sidebar is the 64 px rail and its expand control opens the drawer. */
  tablet: '(max-width: 900px)',
  phone: '(max-width: 640px)',
  /** A phone held sideways (C-87): wider than tall and under 500 px high. */
  phoneLandscape: '(orientation: landscape) and (max-height: 500px)',
  /** Touch-first devices: Enter adds a line in composers and the send button sends (#189). */
  touch: '(hover: none)',
} as const;

/**
 * Whether Enter sends (or saves) in a composer: on a keyboard-first device Enter sends and
 * Shift+Enter adds a line; on a touch device Enter adds a line and the send button sends.
 */
export function sendsOnEnter(event: { key: string; shiftKey: boolean; nativeEvent: { isComposing: boolean } }, touch: boolean) {
  return event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !touch;
}
