import { StateEffect, StateField, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { currentLanguage, loadArea, t } from '../i18n';

// A commented passage in the Wiki page (C-85, #1648, board 4): a quiet fill with a fine underline, and right after it a small marker with the
// number of messages. They are decorations only: they never change the text, and the caret moves through them as through any word. A click
// on the marker asks the page to open the thread (`COMMENT_OPEN`, a DOM event the editor's host listens for); a click on the passage does too.

export interface CommentPlace { id: string; from: number; to: number; count: number; active: boolean; marker: boolean }
export const placeComments = StateEffect.define<readonly CommentPlace[]>();
/** The DOM event a marker sends, bubbling, with the thread's id. */
export const COMMENT_OPEN = 'flux:comment-open';

const SVG = 'http://www.w3.org/2000/svg';
// A widget is drawn by the editor, outside any component: ask for the comments' messages when the editor loads this file.
void loadArea(currentLanguage(), 'comments');
const openLabel = (count: number) => t('comments.marker.open', { count });

class Marker extends WidgetType {
  constructor(readonly id: string, readonly count: number, readonly active: boolean) { super(); }
  eq(other: Marker) { return other.id === this.id && other.count === this.count && other.active === this.active; }
  toDOM() {
    const marker = document.createElement('span');
    marker.className = `wiki-comment-marker${this.active ? ' is-active' : ''}`;
    marker.setAttribute('role', 'button');
    marker.setAttribute('data-comment', this.id);
    marker.setAttribute('aria-label', openLabel(this.count));
    const icon = document.createElementNS(SVG, 'svg');
    icon.setAttribute('viewBox', '0 0 16 16');
    icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', 'M2.5 3.3h11v7.2H7.2l-2.9 2.4v-2.4H2.5z');
    icon.append(path);
    const count = document.createElement('span');
    count.textContent = String(this.count);
    marker.append(icon, count);
    marker.addEventListener('mousedown', (event) => event.preventDefault());
    marker.addEventListener('click', (event) => {
      event.preventDefault();
      marker.dispatchEvent(new CustomEvent(COMMENT_OPEN, { bubbles: true, detail: this.id }));
    });
    return marker;
  }
  /** The same thread's marker takes its new state in place, so the element a person is pressing is never swapped under their finger. */
  updateDOM(dom: HTMLElement) {
    if (dom.getAttribute('data-comment') !== this.id) return false;
    dom.classList.toggle('is-active', this.active);
    dom.setAttribute('aria-label', openLabel(this.count));
    const count = dom.lastElementChild;
    if (count) count.textContent = String(this.count);
    return true;
  }
  ignoreEvent() { return true; }
}

function build(places: readonly CommentPlace[], length: number): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const place of places) {
    if (place.from >= place.to || place.to > length) continue;
    ranges.push(Decoration.mark({ class: `wiki-comment${place.active ? ' is-active' : ''}`, attributes: { 'data-comment': place.id } }).range(place.from, place.to));
    if (place.marker) ranges.push(Decoration.widget({ widget: new Marker(place.id, place.count, place.active), side: 1 }).range(place.to));
  }
  return Decoration.set(ranges, true);
}

/** The page's commented passages: placed by the page (`placeComments`) and carried through every change until it places them again. */
export const commentMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    value = value.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(placeComments)) value = build(effect.value, transaction.newDoc.length);
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
