import { useMemo } from 'react';
import { currentLanguage, useCurrentLanguage } from './locale';

// Dates, times and numbers in the interface language (#1586, C-95): the one place that makes an `Intl` formatter. A formatter is made once
// per language and set of options (making one is the slow part), so a screenful of times costs one. Nothing outside this file passes
// `undefined` or a literal language to `Intl` or `toLocale…String`; the language in use is the person's choice, not only their browser's.

type Options = Intl.DateTimeFormatOptions;
const made = new Map<string, Intl.DateTimeFormat | Intl.NumberFormat | Intl.ListFormat | Intl.RelativeTimeFormat>();

/** The options of one call as text, made once per options object: the helpers' own constants are looked up, not stringified, on every call. */
const spelled = new WeakMap<object, string>();

function formatter<T extends Intl.DateTimeFormat | Intl.NumberFormat | Intl.ListFormat | Intl.RelativeTimeFormat>(kind: 'date' | 'number' | 'list' | 'relative', options: object, make: (language: string) => T): T {
  const language = currentLanguage();
  let spell = spelled.get(options);
  if (spell === undefined) { spell = JSON.stringify(options); spelled.set(options, spell); }
  const key = `${kind}|${language}|${spell}`;
  let found = made.get(key);
  if (!found) { found = make(language); made.set(key, found); }
  return found as T;
}

const asDate = (value: Date | string | number) => (value instanceof Date ? value : new Date(value));

/** A date and/or time as the language writes it. `options` is `Intl.DateTimeFormat`'s. */
const MEDIUM: Options = { dateStyle: 'medium' };
export const formatDate = (value: Date | string | number, options: Options = MEDIUM) =>
  formatter('date', options, (language) => new Intl.DateTimeFormat(language, options)).format(asDate(value));

/** A natural clock: "11:02", or "4:55 PM" where the language is read with a 12-hour clock, never a zero-padded "04:55 PM". */
const CLOCK: Options = { hour: 'numeric', minute: '2-digit' };
export const formatTime = (value: Date | string | number) => formatDate(value, CLOCK);

/** "10 Dec 2026, 11:02" in the language's order. */
const STAMP: Options = { dateStyle: 'medium', timeStyle: 'short' };
export const formatDateTime = (value: Date | string | number) => formatDate(value, STAMP);

/** A number with the language's separators; `options` is `Intl.NumberFormat`'s. */
const PLAIN: Intl.NumberFormatOptions = {};
export const formatNumber = (value: number, options: Intl.NumberFormatOptions = PLAIN) =>
  formatter('number', options, (language) => new Intl.NumberFormat(language, options)).format(value);

/** "yesterday", "tomorrow", "in 3 days" (a whole number of days from today; 0 is "today"). */
const AUTO = { numeric: 'auto' } as const;
export const formatRelativeDay = (days: number) =>
  formatter('relative', AUTO, (language) => new Intl.RelativeTimeFormat(language, AUTO)).format(days, 'day');

/** "Ada, Bo and Cy" in the language's way of joining names. English is written as the app always wrote it, without a comma before "and" (`en-GB`'s). */
export const formatList = (items: readonly string[], type: 'conjunction' | 'disjunction' = 'conjunction') =>
  formatter('list', { type }, (language) => new Intl.ListFormat(language === 'en' ? 'en-GB' : language, { type, style: 'long' })).format(items);

/** The formatters for a component that shows dates or numbers: it re-renders when the language changes. */
export function useFormat() {
  const language = useCurrentLanguage();
  return useMemo(() => ({ language, date: formatDate, time: formatTime, dateTime: formatDateTime, number: formatNumber, relativeDay: formatRelativeDay, list: formatList }), [language]);
}
