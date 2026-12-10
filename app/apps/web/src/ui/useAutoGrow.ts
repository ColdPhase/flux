import { useLayoutEffect, type RefObject } from 'react';

// One way for a text field to grow with its text (#1668). A field that grows says so in its own CSS (`field-sizing: content`, a `min-height`
// and a `max-height`); where the browser has that property it does the work alone. A browser without it keeps the field at its `rows` and scrolls
// inside it, so the first line of a longer text sits half cut above the frame; there this hook measures the text and sets the height, and the CSS
// `max-height` still caps it, after which the field scrolls. The same hook serves every field that grows: the composers, Create's text and
// details, a message being edited, the task's description.
//
// Who has the property (primary source: MDN's browser-compat-data, css/properties/field-sizing.json, read 2026-12-08, and the MDN page of
// 2026-11-10, "Baseline 2026, newly available since June 2026"): Chrome and Edge 123, Firefox 152, Safari 26.2 (and the browsers that mirror
// them). So the hook's path is the one of Firefox before 152, Safari before 26.2, Chrome before 123 and the older mobile web views still in use.
// Whether the browser has it is read from the field's computed style, never from the browser's name.

/** Whether the browser sizes this field to its text by itself: its stylesheet asks for `field-sizing: content` and the browser knows it. */
export function growsNatively(field: HTMLElement): boolean {
  return getComputedStyle(field).getPropertyValue('field-sizing') === 'content';
}

/** Makes the field as tall as its text. The `min-height` and `max-height` of its CSS are its bounds; past the maximum it scrolls. */
export function fitField(field: HTMLTextAreaElement): void {
  // An empty field is its own `rows` and `min-height`, and a field that grows by itself needs no measure: asked first, an empty composer that mounts
  // (every sheet with one, a thread's) brings no style or layout up to date in the commit (#1690). Not shown (a hidden tab, a closed panel) it measures as nothing.
  if (!field.value || growsNatively(field) || field.clientWidth === 0) { if (field.style.height) field.style.height = ''; return; }
  field.style.height = 'auto';
  const style = getComputedStyle(field);
  const edges = style.boxSizing === 'border-box'
    ? field.offsetHeight - field.clientHeight
    : -(parseFloat(style.paddingTop) + parseFloat(style.paddingBottom));
  field.style.height = `${field.scrollHeight + edges}px`;
}

/**
 * The field follows its text: measured when `value` changes, and again when its width changes (the lines wrap elsewhere). `active` is false
 * while the field is not on the page (a field that appears on a click), so it is measured when it appears.
 */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, value: string, active = true): void {
  useLayoutEffect(() => {
    const field = ref.current;
    if (field && active) fitField(field);
  }, [ref, value, active]);
  useLayoutEffect(() => {
    const field = ref.current;
    if (!field || !active || typeof ResizeObserver === 'undefined') return undefined;
    // Not read as the field mounts (that brings the layout up to date in the commit): the observer reports its size once, in the frame.
    let width = -1;
    let frame = 0;
    // Measured in the next frame, never inside the observer's own callback: a field that changes its own height there raises the
    // browser's "ResizeObserver loop" error.
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fitField(field));
    });
    observer.observe(field);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [ref, active]);
}
