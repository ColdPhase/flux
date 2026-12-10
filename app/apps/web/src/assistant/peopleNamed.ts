import { t } from '../i18n';

/** "Jonas", "Jonas and Maja", "Jonas, Maja and Lea": the people a waiting change would notify (#1102). The names are the people's own; "and" is the language's. */
export function peopleNamed(people: readonly { name: string }[]): string {
  const names = people.map((person) => person.name);
  return t('assistant.people.list', { kind: names.length > 1 ? 'many' : 'one', init: names.slice(0, -1).join(', ') || names.join(''), last: names.at(-1) ?? '' });
}
