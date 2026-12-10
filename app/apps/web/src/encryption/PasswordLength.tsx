import { t, useT, type T } from '../i18n';
import { MIN_DISTINCT_CHARACTERS, MIN_PASSWORD_LENGTH, lengthOf, type PasswordCheck } from './passphrase';

/** What to say about a password the person types, before anything is sent: the rule the server enforces, in words. */
export function passwordAdvice(t: T, check: PasswordCheck): string {
  if (!check.length) return t('encryption.password.empty', { count: MIN_PASSWORD_LENGTH });
  if (check.problem === 'short') return t('encryption.password.short', { length: check.length, min: MIN_PASSWORD_LENGTH });
  if (check.problem === 'few-different') return t('encryption.password.fewDifferent', { count: MIN_DISTINCT_CHARACTERS });
  if (check.problem === 'patterned') return t('encryption.password.patterned', { count: check.length });
  const level = lengthOf(check);
  return level === 'very-long' ? t('encryption.password.veryLong', { count: check.length }) : level === 'long' ? t('encryption.password.long', { count: check.length }) : t('encryption.password.longEnough', { count: check.length });
}

/** The refusal a form shows in place when the person submits a password that does not meet the rule. */
export function passwordRefusal(check: PasswordCheck): string {
  if (check.problem === 'short') return t('encryption.password.refuseShort', { min: MIN_PASSWORD_LENGTH, length: check.length });
  if (check.problem === 'few-different') return t('encryption.password.refuseFew', { min: MIN_DISTINCT_CHARACTERS, distinct: check.distinct });
  return t('encryption.password.refusePattern');
}

/** How long the typed password is, in words and a small bar: it measures length, which is all a form can honestly say. */
export function PasswordLength({ id, check }: { id: string; check: PasswordCheck }) {
  const t = useT('encryption');
  const level = lengthOf(check);
  const filled = level === 'short' ? 0 : level === 'long-enough' ? 1 : level === 'long' ? 2 : 3;
  return (
    <div className="newspace__length" id={id} data-length={level}>
      <span className="newspace__meter" aria-hidden="true">{[1, 2, 3].map((n) => <i key={n} className={n <= filled ? 'is-on' : undefined} />)}</span>
      <span>{passwordAdvice(t, check)}</span>
    </div>
  );
}
