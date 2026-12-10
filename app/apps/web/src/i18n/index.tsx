import { cloneElement, Fragment, isValidElement, use, type ReactElement, type ReactNode } from 'react';
import { i18n, loadArea, useCurrentLanguage } from './locale';

// Interface text (#1586, C-95). Read docs/development/i18n.md before converting a component. In short: `const t = useT('tasks')`, then
// `t('tasks.list.empty')` or `t('tasks.count', { count })`. The English message lives in `locales/en/tasks.json` and its translations in
// `locales/<language>/tasks.json`; a message with a number, a name or a choice is ONE ICU message (plural, select), never pieces joined here.

export type Values = Record<string, string | number | Date>;
export type T = (key: string, values?: Values) => string;

/** One text function per language, so a component that depends on `t` runs again when the language changes. */
const translators = new Map<string, T>();
const translatorOf = (language: string): T => {
  let found = translators.get(language);
  if (!found) { found = (key, values) => i18n._(key, values); translators.set(language, found); }
  return found;
};

/** The text function of an area, once the area's messages are loaded (the first use of an area waits for them). */
export function useT(area: string): T {
  const language = useCurrentLanguage();
  use(loadArea(language, area) as Promise<void>);
  return translatorOf(language);
}

/** The same outside a component (a toast, a thrown error's words). The area must have been loaded by a component that uses it. */
export const t: T = (key, values) => i18n._(key, values);

const TAG = /<(\d+)>([\s\S]*?)<\/\1>|<(\d+)\/>/g;

/** Splits a message's `<0>words</0>` and `<1/>` markers into the given elements (Lingui's own convention for a link or emphasis inside a sentence). */
function weave(text: string, components: readonly ReactElement[]): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(TAG)) {
    if (match.index > at) out.push(text.slice(at, match.index));
    const element = components[Number(match[1] ?? match[3])];
    if (isValidElement(element)) out.push(match[2] === undefined ? cloneElement(element, { key: out.length }) : cloneElement(element, { key: out.length }, ...weave(match[2], components)));
    else out.push(match[2] ?? '');
    at = match.index + match[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/**
 * A sentence with elements inside it: the message is `Open <0>Settings</0> to change it`, and `components` are the elements by number
 * (`<Rich area="shell" k="shell.hint" components={[<a href="/settings" />]} />`). Words inside a marker are the translator's, so each
 * language orders them as it needs.
 */
export function Rich({ area, k, values, components }: { area: string; k: string; values?: Values; components: readonly ReactElement[] }) {
  const text = useT(area)(k, values);
  return <Fragment>{weave(text, components)}</Fragment>;
}

export { useCurrentLanguage };
export { formatDate, formatNumber, formatTime, formatDateTime, formatRelativeDay, formatList, useFormat } from './format';
export { browserLanguage, initialLanguage, setLanguage, currentLanguage, loadArea } from './locale';
