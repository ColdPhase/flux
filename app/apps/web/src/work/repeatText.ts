import { repeatChoices, type TaskRepeat } from '@flux/contracts';
import { formatList, t } from '../i18n';

// A task's repeat rule in the language in use (C-94, #1586). `@flux/contracts` keeps its English `repeatWords`, `repeatChoices` and `weekdayName` for the
// server (the assistant's undo line, the Inbox's text); the web says the rule here, one message per kind of rule, so its words, its plurals and the weekday
// forms ("on Friday", "w piątek") are the language's own. The `work` area is loaded at the app's root, so these read the global `t`.

const WEEKDAY_NAME = ['work.weekday.name.1', 'work.weekday.name.2', 'work.weekday.name.3', 'work.weekday.name.4', 'work.weekday.name.5', 'work.weekday.name.6', 'work.weekday.name.7'] as const;
const WEEKDAY_SHORT = ['work.weekday.short.1', 'work.weekday.short.2', 'work.weekday.short.3', 'work.weekday.short.4', 'work.weekday.short.5', 'work.weekday.short.6', 'work.weekday.short.7'] as const;
// The weekday as a rule says it after "Every week": "Friday" after English's "on", "w piątek" (the preposition is part of the word) in Polish.
const WEEKDAY_ON = ['work.weekday.on.1', 'work.weekday.on.2', 'work.weekday.on.3', 'work.weekday.on.4', 'work.weekday.on.5', 'work.weekday.on.6', 'work.weekday.on.7'] as const;
const MON_FRI = '1,2,3,4,5';

/** A weekday's name, 1 Monday to 7 Sunday: "Friday" ("Piątek"). */
export const weekdayWord = (weekday: number) => t(WEEKDAY_NAME[weekday - 1] ?? WEEKDAY_NAME[0]);
/** The two letters on a weekday's button: "Fr" ("Pt"). */
export const weekdayShort = (weekday: number) => t(WEEKDAY_SHORT[weekday - 1] ?? WEEKDAY_SHORT[0]);

/** The rule in words, as the panel, the card and the picker say it: "Every day", "Every weekday", "Every 2 weeks on Friday", "Every month on the 4th". */
export function repeatText(repeat: TaskRepeat): string {
  if (repeat.unit === 'day') return t('work.repeat.day', { every: repeat.every });
  if (repeat.unit === 'month') return t('work.repeat.month', { every: repeat.every, day: repeat.monthDay });
  if (repeat.every === 1 && repeat.weekdays.join(',') === MON_FRI) return t('work.repeat.weekdays');
  return t('work.repeat.week', { every: repeat.every, days: formatList(repeat.weekdays.map((weekday) => t(WEEKDAY_ON[weekday - 1] ?? WEEKDAY_ON[0]))) });
}

/** The picker's ready choices for a task due on `dueOn` (the first is "Never", `null`), their words in the language in use. */
export const repeatChoiceTexts = (dueOn: string): { rule: TaskRepeat | null; words: string }[] =>
  repeatChoices(dueOn).map(({ rule }) => ({ rule, words: rule ? repeatText(rule) : t('work.repeat.never') }));

/** The rule for a sentence's middle, "every 3 days" ("co 3 dni"): the rule's words with the first letter lower. */
export const repeatTextInline = (repeat: TaskRepeat) => {
  const words = repeatText(repeat);
  return words.charAt(0).toLowerCase() + words.slice(1);
};
