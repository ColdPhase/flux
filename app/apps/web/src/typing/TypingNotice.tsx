import { useT } from '../i18n';
import type { TypingView } from './client';
import './typing.css';

/**
 * Static reserved line; only changed text is announced, never an animation loop. While connecting it is empty:
 * "unavailable" is said only after a real failure or timeout, never because the first frame is still on its way.
 */
export function TypingNotice({ availability, people }: TypingView) {
  const t = useT('typing');
  const names = people.map((person) => person.name);
  const text = availability === 'unavailable' ? t('typing.unavailable')
    : names.length ? t('typing.who', { count: names.length, first: names[0]!, second: names[1] ?? '', others: names.length - 1 }) : '';
  return <p className="typing-notice" role="status" aria-live="polite" aria-atomic="true" title={text} data-availability={availability}>{text || '\u00a0'}</p>;
}
