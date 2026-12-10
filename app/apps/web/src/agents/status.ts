import type { T } from '../i18n';

/**
 * The words every place uses for an external agent on a task it holds (#763 AG-4): the Agents row, its panel, the sidebar
 * card and Home say the same thing. Working only for a claimed unit on a live session (C-1).
 */

/** A task the agent holds without working on it now: what Flux can prove about why. */
export function holdsLine(t: T, taskNumber: number, why: string): string {
  return t('agents.status.holds', { number: taskNumber, why });
}

export function workingLine(t: T, taskNumber: number, title: string): string {
  return t('agents.status.working', { number: taskNumber, title });
}
