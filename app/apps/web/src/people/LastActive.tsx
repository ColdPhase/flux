import type { LastActiveAt } from '@flux/contracts';
import { formatDate, useT, type T } from '../i18n';
import { lastActiveWords, type LastActiveWhen } from './lastActive';
import './last-active.css';

const DAY: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };
const DAY_AND_YEAR: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' };

/** The visible words of a last-active time, in the language in use. */
function whenText(t: T, when: LastActiveWhen): string {
  switch (when.kind) {
    case 'now': return t('people.last.now');
    case 'minutes': return t('people.last.minutes', { count: when.count });
    case 'hours': return t('people.last.hours', { count: when.count });
    case 'yesterday': return t('people.last.yesterday');
    default: return formatDate(when.date, when.withYear ? DAY_AND_YEAR : DAY);
  }
}

/**
 * The quiet second line of a person's row (#1225, C-58; final design, Last active): the email where the row has one and when they were last active,
 * as one line in `--t3`. Someone active within five minutes has the small mark before "Active now". Nothing is drawn when there is neither.
 * It is read again with the page, never by a timer.
 */
export function PersonLine({ email, lastActiveAt }: { email?: string | null; lastActiveAt?: LastActiveAt }) {
  const t = useT('people');
  const words = lastActiveAt ? lastActiveWords(lastActiveAt) : null;
  if (!email && !words) return null;
  return (
    <span className="lastactive-line">
      {email}
      {/* The dot goes with the words after it, so a line never ends on "·" (round 14, the narrow People and encryption panel). */}
      {email && words ? ' ' : null}
      {words ? (
        <span className="lastactive-tail">
          {email ? <span className="lastactive-sep" aria-hidden="true">·{'\u00a0'}</span> : null}
          <span className="lastactive" data-last-active={words.now ? 'now' : 'earlier'}>
            {words.now ? <span className="lastactive__now" aria-hidden="true" /> : null}
            {words.bare ? <span className="ui-vh">{t('people.last.prefix')}{' '}</span> : null}
            {whenText(t, words.when)}
          </span>
        </span>
      ) : null}
    </span>
  );
}
