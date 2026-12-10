import { NEEDS_YOU_REASONS, type NotificationLevel, type NotificationReason } from '@flux/contracts';
import { formatList, type T } from '../i18n';
import { LEVEL_REASONS, REASON_KEY } from './levels';

// The level choices of Notifications settings in the language in use. Which reasons a level covers is `levels.ts` (pinned against the server
// by `notification-level-words.test.ts`); the words here are the messages, joined as the language joins a list.
const needsYou = new Set<NotificationReason>(NEEDS_YOU_REASONS);
const list = (t: T, reasons: readonly NotificationReason[]) => formatList(reasons.map((reason) => t(REASON_KEY[reason])));
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const LABEL: Record<NotificationLevel, string> = { needsYou: 'notifications.level.needsYou', everything: 'notifications.level.everything', nothing: 'notifications.level.nothing' };

export const levelLabel = (t: T, level: NotificationLevel) => t(LABEL[level]);

/** The line under a level: exactly the reasons that reach the person by push and email at that level. */
export function levelDetail(t: T, level: NotificationLevel): string {
  if (level === 'needsYou') return sentence(list(t, LEVEL_REASONS.needsYou));
  if (level === 'everything') return t('notifications.level.also', { list: list(t, LEVEL_REASONS.everything.filter((reason) => !needsYou.has(reason))) });
  return t('notifications.level.nothingLine');
}

export const levelOptions = (t: T): { id: NotificationLevel; label: string; detail: string }[] =>
  (['needsYou', 'everything', 'nothing'] as const).map((id) => ({ id, label: levelLabel(t, id), detail: levelDetail(t, id) }));

const clock = (value: string) => value.replace(/^0(\d)/, '$1');

/**
 * The line under Notifications in Settings' list on the phone: what the person hears about and, only while quiet hours are on, when it is
 * quiet. A line that names quiet hours while they are off would say something that is not so (#1424).
 */
export function notificationSummary(t: T, prefs: { level: NotificationLevel; quietHours: { enabled: boolean; start: string; end: string } }): string {
  const level = levelLabel(t, prefs.level);
  return prefs.quietHours.enabled ? t('notifications.level.summaryQuiet', { level, start: clock(prefs.quietHours.start), end: clock(prefs.quietHours.end) }) : level;
}
