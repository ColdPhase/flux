/**
 * The one way a person is named as the author or owner of something (design §5 "Naming people"): the full name, and "Ada Kowalska (you)"
 * for the reader, never "You" alone or a first name. `mine` says the person is the reader; `named` decides it from a person and the reader's id.
 * A module of its own so the first screen's people and task labels name the reader without loading the rest of `docs/format` (#850 AC-4).
 */
import { t } from '../i18n';

/** "Ada Kowalska (you)" in the language in use ("(Ty)"): the words are the shell's, which is always loaded, so any area can name the reader. */
export const youLabel = (name: string, mine: boolean) => (mine ? t('shell.person.you', { name }) : name);
/** The mark alone, "you", where the name and the mark are drawn apart (`PersonName`). */
export const youMark = () => t('shell.person.youMark');
export const named = (person: { kind?: string; id: string; name: string }, meId: string) =>
  youLabel(person.name, (person.kind ?? 'human') === 'human' && person.id === meId);
