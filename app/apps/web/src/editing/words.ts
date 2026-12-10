import type { T } from '../i18n';

// The editor's words that are not drawn by a React component: a widget's label inside the page's text, a menu row's name that the "/"
// filter reads, a table cell's spoken name. Node tests load these files without Vite, and `../i18n` needs Vite, so they read their words
// through this one function, which `WikiEditor.tsx` points at the app's text function when it loads (docs/development/i18n.md).
let reader: T | null = null;
export function readEditorWordsWith(next: T) { reader = next; }
export const say: T = (key, values) => {
  if (!reader) throw new Error('The editor reads its words after WikiEditor has loaded: call readEditorWordsWith first');
  return reader(key, values);
};
