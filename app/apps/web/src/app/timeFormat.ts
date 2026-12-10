import { formatDate, formatDateTime, formatTime, t } from '../i18n';

// One formatter for every message's hover title: `toLocaleString` with options builds a new ICU formatter on each call, which
// at a screenful of messages was the largest single cost of opening a conversation on a phone (#716).
// The formatters follow the interface language (C-95) and are made once per language (`i18n/format.ts`).
const DAY = { month: 'short', day: 'numeric' } as const;
export function when(iso: string) { return formatDateTime(iso); }
// A natural clock as drawn ("11:02"): the interface language writes it, not the browser's region, so an en-US browser reads "14:34" too (C-95).
export function clock(iso: string) { return formatTime(iso); }
export const isToday = (iso: string) => new Date().toDateString() === new Date(iso).toDateString();
export function day(iso: string) {
  return isToday(iso) ? t('shell.time.today') : formatDate(iso, DAY);
}
/** When a conversation in a list last spoke: the time today ("11:02"), the day before that ("15 Nov"), as the Inbox says it. */
export function lastSaid(iso: string) {
  return isToday(iso) ? formatTime(iso) : formatDate(iso, DAY);
}
