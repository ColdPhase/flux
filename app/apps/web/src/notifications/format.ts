import { formatDate, formatTime, type T } from '../i18n';

// How long ago, in words a row can hold (the Inbox's rows). The words are `notifications.when.*`; the clock and the day come from `i18n/format.ts`.
const DAY = { month: 'short', day: 'numeric' } as const;

/** "now", "12 min", the time today, or the day. */
export function when(t: T, iso: string, now = new Date()) {
  const date = new Date(iso);
  const minutes = Math.round((now.getTime() - date.getTime()) / 60_000);
  if (minutes < 1) return t('notifications.when.now');
  if (minutes < 60) return t('notifications.when.minutes', { count: minutes });
  if (date.toDateString() === now.toDateString()) return formatTime(date);
  return formatDate(date, DAY);
}

/** "just now", "12 min", "3 h", "1 day", "4 days". */
export function ago(t: T, iso: string, now = new Date()) {
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return minutes < 1 ? t('notifications.when.justNow') : t('notifications.when.minutes', { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('notifications.when.hours', { count: hours });
  return t('notifications.when.days', { count: Math.round(hours / 24) });
}

/** Tomorrow at 08:00 local time. */
export function tomorrowMorning(now = new Date()) {
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(8, 0, 0, 0);
  return date;
}
