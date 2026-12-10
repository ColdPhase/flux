/**
 * Publishes how far a floating control's top edge stands above the bottom of the window, as a CSS length for the
 * elements that read it (`READERS`). Body portals (the toast) take their place from the control that is really there, so a safe area, a larger
 * text size, a wrapped label or the engine's layout rounding can never leave them overlapping it or guessing its size.
 * When the control is not in the visible viewport (hidden while typing, or an on-screen keyboard), the bottom of the
 * visible viewport is published instead. Returns the cleanup: it stops measuring and removes the property.
 *
 * `also` are elements whose size moves the control without resizing it, such as the dock it hangs from. A hidden probe as
 * tall as the bottom safe area is observed too: that inset can change (a phone turning, the home indicator) without the
 * control, its dock or the window resizing at that moment, and the control then stands somewhere else.
 */
export function publishTopEdge(node: HTMLElement, property: string, also: readonly Element[] = []): () => void {
  const viewport = window.visualViewport;
  const update = () => {
    const bottom = Math.min(window.innerHeight, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight));
    const rect = node.getBoundingClientRect();
    const edge = rect.width && rect.height && rect.top < bottom && rect.bottom > 0 ? rect.top : bottom;
    setRootLength(property, `${Math.max(0, window.innerHeight - edge)}px`);
  };
  const safeArea = document.createElement('div');
  safeArea.setAttribute('aria-hidden', 'true');
  safeArea.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:env(safe-area-inset-bottom,0px);visibility:hidden;pointer-events:none';
  document.body.append(safeArea);
  const observer = new ResizeObserver(update);
  observer.observe(node, { box: 'border-box' });
  observer.observe(safeArea);
  for (const element of also) observer.observe(element);
  window.addEventListener('resize', update);
  viewport?.addEventListener('resize', update);
  viewport?.addEventListener('scroll', update);
  // Measured in the next frame, not in the commit that mounts the control (#1690). The dock comes back in the commit that closes a sheet, and a
  // measure there brought the style and layout of the whole page up to date in that press, a second time after the commit's own changes.
  const first = requestAnimationFrame(update);
  return () => {
    cancelAnimationFrame(first);
    observer.disconnect();
    safeArea.remove();
    window.removeEventListener('resize', update);
    viewport?.removeEventListener('resize', update);
    viewport?.removeEventListener('scroll', update);
    setRootLength(property, null);
  };
}

/**
 * The lengths go to the elements that read them (the toasts and the route's progress line), in a style sheet of their own, and only when a
 * length changes (#1689). Set on the root, a changed property was inherited by every element of the page, whose style was all worked out
 * again: on a long conversation that took the frames a sheet was moving in.
 */
const READERS = '.ui-toasts, .route-progress';
const written = new Map<string, string>();
let sheet: HTMLStyleElement | null = null;
function setRootLength(property: string, value: string | null) {
  if ((written.get(property) ?? null) === value) return;
  if (value === null) written.delete(property); else written.set(property, value);
  if (!sheet) { sheet = document.createElement('style'); sheet.dataset.edgeInsets = ''; document.head.append(sheet); }
  sheet.textContent = written.size ? `${READERS} { ${[...written].map(([name, length]) => `${name}: ${length};`).join(' ')} }` : '';
}

const shared = new Map<string, { nodes: Set<Element>; observer: ResizeObserver; update: () => void; later: () => void; stop: () => void }>();

/**
 * Like `publishTopEdge` for a control there can be several of at once (the composers of a conversation and its thread): the property is the
 * highest top edge of those drawn inside the visible viewport, and is absent while none is. A toast lifts above it (#1424), so it never
 * stands on a composer's hint. Returns the cleanup for this node; the last one out stops measuring.
 */
export function publishHighestTopEdge(node: Element, property: string): () => void {
  let group = shared.get(property);
  if (!group) {
    const viewport = window.visualViewport;
    const nodes = new Set<Element>();
    const update = () => {
      const bottom = Math.min(window.innerHeight, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight));
      let edge = Infinity;
      for (const item of nodes) {
        const rect = item.getBoundingClientRect();
        if (rect.width && rect.height && rect.top < bottom && rect.bottom > 0) edge = Math.min(edge, rect.top);
      }
      setRootLength(property, Number.isFinite(edge) ? `${Math.max(0, window.innerHeight - edge)}px` : null);
    };
    const observer = new ResizeObserver(update);
    // A view that slides or fades in settles after it is measured: measure again when any motion ends, once per frame.
    let frame = 0;
    const settled = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(update); };
    // A control that comes or goes is measured in the next frame, not in the commit that mounts it: a measure there brings the page's layout
    // up to date in the frame a sheet starts in (#1689). The observer reports a new control's size by itself.
    const later = settled;
    window.addEventListener('resize', update);
    window.addEventListener('animationend', settled, true);
    window.addEventListener('transitionend', settled, true);
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    const stop = () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('animationend', settled, true);
      window.removeEventListener('transitionend', settled, true);
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      setRootLength(property, null);
      shared.delete(property);
    };
    group = { nodes, observer, update, later, stop };
    shared.set(property, group);
  }
  group.nodes.add(node);
  group.observer.observe(node, { box: 'border-box' });
  const mine = group;
  return () => {
    mine.nodes.delete(node);
    mine.observer.unobserve(node);
    if (mine.nodes.size) mine.later(); else mine.stop();
  };
}
