// A task that repeats, and a reminder only its owner sees (C-94; #1698, #1697; founder direction, Hubert, 2026-12-08, mockup boards 2 and 4).
//
// Everything here is plain calendar and clock arithmetic with no dependency, so the API, the worker and the web app compute the same days.

/** `GET`, `PUT` { at } and `DELETE` the signed-in person's own reminder on a task; nobody else can read or set it. */
export const taskReminderPath = (workId: string) => `/api/v1/work/${workId}/reminder`;
/** A reminder is set at least this far ahead, and at most this many days. */
export const REMINDER_LIMITS = { minAheadMs: 60_000, maxDays: 366 } as const;
/** "Remind me later" on an Inbox item: the reminder comes again after this many hours. */
export const REMINDER_LATER_HOURS = 3;
/** The event the worker records, to the person alone, when a reminder is due: the notification generator makes the Inbox item and the push from it. */
export const TASK_REMINDER_DUE_EVENT = 'project.task_reminder_due.v1';

export interface TaskReminder {
  /** When it comes, UTC ISO 8601. */
  at: string;
}
export interface TaskReminderResponse {
  /** The reader's own reminder on the task; null for none. */
  reminder: TaskReminder | null;
}
export interface SetTaskReminderCommand {
  /** A moment ahead of now, ISO 8601 with its offset or `Z`. */
  at: string;
}

export const REPEAT_UNITS = ['day', 'week', 'month'] as const;
export type RepeatUnit = (typeof REPEAT_UNITS)[number];

/**
 * How a task repeats (#1698, C-94): every `every` days, weeks or months. A weekly rule names its weekdays (1 Monday to 7 Sunday, ascending), a monthly
 * one its day of the month (1 to 31; a shorter month's last day stands for it). "Every weekday" is every week on 1 to 5. The rule is whole: it does not
 * follow a due day that is moved, and it never drifts (a monthly rule on the 31st is the 28th in February and the 31st again in March).
 */
export type TaskRepeat =
  | { unit: 'day'; every: number }
  | { unit: 'week'; every: number; weekdays: number[] }
  | { unit: 'month'; every: number; monthDay: number };

export const REPEAT_MAX_EVERY = 99;

const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
export const weekdayName = (weekday: number): string => WEEKDAY_NAMES[weekday - 1] ?? '';

const isInt = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** The rule as stored: a plain object with exactly its own keys, weekdays ascending and distinct; `null` for anything else. */
export function normalizeRepeat(value: unknown): TaskRepeat | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rule = value as Record<string, unknown>;
  const keys = Object.keys(rule).sort().join(',');
  if (!isInt(rule.every, 1, REPEAT_MAX_EVERY)) return null;
  if (rule.unit === 'day') return keys === 'every,unit' ? { unit: 'day', every: rule.every } : null;
  if (rule.unit === 'week') {
    if (keys !== 'every,unit,weekdays' || !Array.isArray(rule.weekdays) || !rule.weekdays.length || rule.weekdays.length > 7 || !rule.weekdays.every((day) => isInt(day, 1, 7))) return null;
    const weekdays = [...new Set(rule.weekdays as number[])].sort((a, b) => a - b);
    return weekdays.length === rule.weekdays.length ? { unit: 'week', every: rule.every, weekdays } : null;
  }
  if (rule.unit === 'month') return keys === 'every,monthDay,unit' && isInt(rule.monthDay, 1, 31) ? { unit: 'month', every: rule.every, monthDay: rule.monthDay } : null;
  return null;
}

export const sameRepeat = (a: TaskRepeat | null, b: TaskRepeat | null): boolean => JSON.stringify(a) === JSON.stringify(b);

// Calendar days as `YYYY-MM-DD` and as a day count since 1970-01-01 (pure arithmetic on the proleptic Gregorian calendar, so no time zone or DST is involved).
const DAY_MS = 86_400_000;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
export function dayNumber(day: string): number {
  const match = DAY.exec(day);
  if (!match) throw new Error(`Not a day: ${day}`);
  return Math.round(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS);
}
export function dayOf(number: number): string {
  const date = new Date(number * DAY_MS);
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}
/** 1 Monday to 7 Sunday. */
export const weekdayOfDay = (number: number): number => (((number + 3) % 7) + 7) % 7 + 1;
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const yearMonth = (number: number) => { const date = new Date(number * DAY_MS); return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 }; };

/**
 * The first day of the rule strictly after `after`, counted from the task's current due day `from`: the rule's own days, so "every 2 weeks" keeps its
 * rhythm. A weekly rule counts its weeks from the Monday of `from`'s week; a monthly one its months from `from`'s month.
 */
export function nextRepeatDay(repeat: TaskRepeat, from: string, after: string): string {
  const start = dayNumber(from);
  const last = Math.max(start, dayNumber(after));
  if (repeat.unit === 'day') {
    const steps = Math.floor((last - start) / repeat.every) + 1;
    return dayOf(start + steps * repeat.every);
  }
  if (repeat.unit === 'week') {
    const week0 = start - (weekdayOfDay(start) - 1);
    for (let week = 0; week < 5000; week += repeat.every) {
      for (const weekday of repeat.weekdays) {
        const day = week0 + week * 7 + weekday - 1;
        if (day > last && day > start) return dayOf(day);
      }
    }
    throw new Error('A weekly rule always has a next day');
  }
  const base = yearMonth(start);
  for (let step = repeat.every; step < 100_000; step += repeat.every) {
    const index = base.year * 12 + (base.month - 1) + step;
    const year = Math.floor(index / 12);
    const month = (index % 12) + 1;
    const day = Math.round(Date.UTC(year, month - 1, Math.min(repeat.monthDay, daysInMonth(year, month))) / DAY_MS);
    if (day > last) return dayOf(day);
  }
  throw new Error('A monthly rule always has a next day');
}

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
const list = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const WEEKDAYS_MON_FRI = '1,2,3,4,5';

/** The rule in words, as the panel, the card and the Inbox say it: "Every day", "Every weekday", "Every 2 weeks on Friday", "Every month on the 4th". */
export function repeatWords(repeat: TaskRepeat): string {
  if (repeat.unit === 'day') return repeat.every === 1 ? 'Every day' : `Every ${repeat.every} days`;
  if (repeat.unit === 'month') return repeat.every === 1 ? `Every month on the ${ordinal(repeat.monthDay)}` : `Every ${repeat.every} months on the ${ordinal(repeat.monthDay)}`;
  if (repeat.every === 1 && repeat.weekdays.join(',') === WEEKDAYS_MON_FRI) return 'Every weekday';
  const on = list(repeat.weekdays.map(weekdayName));
  return repeat.every === 1 ? `Every week on ${on}` : `Every ${repeat.every} weeks on ${on}`;
}

/** The picker's ready choices for a task due on `dueOn` (the first is "Never", `null`); "Custom…" opens the fields of every N days, weeks or months. */
export function repeatChoices(dueOn: string): { rule: TaskRepeat | null; words: string }[] {
  const number = dayNumber(dueOn);
  const weekday = weekdayOfDay(number);
  const day = Number(dueOn.slice(8, 10));
  const rules: (TaskRepeat | null)[] = [null, { unit: 'day', every: 1 }, { unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5] }, { unit: 'week', every: 1, weekdays: [weekday] },
    { unit: 'week', every: 2, weekdays: [weekday] }, { unit: 'month', every: 1, monthDay: day }];
  return rules.map((rule) => ({ rule, words: rule ? repeatWords(rule) : 'Never' }));
}

// Time zones ------------------------------------------------------------------------------------------------------------------------------

function zoneParts(instant: number, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(instant)).map((part) => [part.type, part.value]));
  return { local: Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)),
    day: `${parts.year}-${parts.month}-${parts.day}` };
}
/** The calendar day it is on the clocks of `timeZone` at `instant`. */
export const dayInZone = (instant: Date, timeZone: string): string => zoneParts(instant.getTime(), timeZone).day;
const offsetAt = (instant: number, timeZone: string) => zoneParts(instant, timeZone).local - Math.floor(instant / 1000) * 1000;

/**
 * The instant at which the clocks of `timeZone` read `minutes` past midnight on `day`. A time that happens twice (the clocks go back) is the first; a time
 * the clocks skip (they go forward) is as long after the gap as it is into it: 02:30 on the night 03:00 follows 02:00 is 03:30.
 */
export function instantInZone(day: string, minutes: number, timeZone: string): Date {
  const local = dayNumber(day) * DAY_MS + minutes * 60_000;
  const before = offsetAt(local - DAY_MS, timeZone);
  const after = offsetAt(local + DAY_MS, timeZone);
  const candidates = [local - before, local - after].filter((instant, index, all) => all.indexOf(instant) === index).sort((a, b) => a - b);
  const exact = candidates.filter((instant) => zoneParts(instant, timeZone).local === local);
  return new Date(exact[0] ?? local - before);
}

/** A ready choice of "Remind me": when it comes on the person's own clock. */
export interface ReminderChoice { id: 'later_today' | 'tomorrow' | 'day_before_due' | 'next_monday'; words: string; clock: string; at: string }

/**
 * The choices of the Remind me menu at `now` in the person's `timeZone` (#1697): Later today 18:00 (only while that is ahead), Tomorrow 9:00, The day
 * before it is due 9:00 (only while that is ahead) and Next Monday 9:00. "Pick a date and time…" is the person's own.
 */
export function reminderChoices(now: Date, timeZone: string, dueOn: string | null): ReminderChoice[] {
  const today = dayNumber(dayInZone(now, timeZone));
  const at = (day: number, minutes: number) => instantInZone(dayOf(day), minutes, timeZone);
  const clock = (minutes: number) => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
  const choices: ReminderChoice[] = [];
  const add = (id: ReminderChoice['id'], words: string, day: number, minutes: number) => {
    const moment = at(day, minutes);
    if (moment.getTime() >= now.getTime() + REMINDER_LIMITS.minAheadMs) choices.push({ id, words, clock: clock(minutes), at: moment.toISOString() });
  };
  add('later_today', 'Later today', today, 18 * 60);
  add('tomorrow', 'Tomorrow', today + 1, 9 * 60);
  if (dueOn) add('day_before_due', 'The day before it’s due', dayNumber(dueOn) - 1, 9 * 60);
  add('next_monday', 'Next Monday', today + (8 - weekdayOfDay(today)), 9 * 60);
  return choices;
}
