import { formatDate } from '../i18n';

// When something happened to an encrypted space, in the language in use (#1586): the arguments of the messages that say "at 22:10" today and
// "on Oct 21 at 22:10" on another day. The clock stays the 24-hour one these lines have always shown.

const CLOCK: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
const DAY: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };

/** "22:10". */
export const clock = (value: Date | string | number) => formatDate(value, CLOCK);
/** "Oct 21" (English), "21 paź" (Polish). */
export const dayOf = (value: Date | string | number) => formatDate(value, DAY);

/** `none` when the time cannot be read; else which of the message's branches to use, with the day and the clock. */
export function whenOf(iso: string): { when: 'none' | 'today' | 'other'; date: string; time: string } {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return { when: 'none', date: '', time: '' };
  return { when: at.toDateString() === new Date().toDateString() ? 'today' : 'other', date: dayOf(at), time: clock(at) };
}
