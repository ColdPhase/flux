import type { DmPerson, DmSummary } from '@flux/contracts';
import { formatList, type T } from '../i18n';

// The shell's lists and header (`app/data.ts`, `AppLayout`) read `dmTitle`, `audienceLine` and `aiOffLine` without `t`, so they stay English
// (`// i18n-skip`) until that batch passes it; this conversation's own screens read the `…With(t, …)` ones below, in the language in use.

/** Human names for a DM's audience (#107, design principle 5: every place shows its audience). */
export function othersIn(dm: Pick<DmSummary, 'participants'>, meId: string): DmPerson[] {
  return dm.participants.filter((person) => person.id !== meId);
}

function firstName(name: string) {
  return name.trim().split(/\s+/)[0] || name;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`; // i18n-skip: read by the shell without t
}

/** The DM's name: a group's title, otherwise the other people ("Kai Tanaka", "Kai, Lee and Mo"). */
export function dmTitle(dm: Pick<DmSummary, 'participants' | 'title' | 'counterpart'>, meId: string): string {
  if (dm.title) return dm.title;
  const others = othersIn(dm, meId);
  // A 1:1 keeps the other person's name after they left; its audience line then says "Only you".
  if (!others.length) return dm.counterpart?.name ?? 'Only you'; // i18n-skip: read by the shell without t
  if (others.length === 1) return others[0]!.name;
  if (others.length > 3) return `${others.slice(0, 2).map((p) => firstName(p.name)).join(', ')} and ${others.length - 2} others`; // i18n-skip: read by the shell without t
  return joinNames(others.map((p) => firstName(p.name)));
}

/** "Only you and Kai", "Only you, Kai and Lee" from the other people's names; a name not known yet is left out, never an empty "and". */
export function audienceOf(names: string[]): string {
  const first = names.map(firstName).filter(Boolean);
  if (!first.length) return 'Only you'; // i18n-skip: read by the shell without t
  return `Only ${joinNames(['you', ...first])}`; // i18n-skip: read by the shell without t
}

/** The audience line shown in the header and composer: "Only you and Kai". */
export function audienceLine(dm: Pick<DmSummary, 'participants'>, meId: string): string {
  return audienceOf(othersIn(dm, meId).map((p) => p.name));
}

/** C-73 (#1591): the header's state while AI is off, "AI off · turned off by Marek" ("by you" for the reader's own); empty while it is on. */
export function aiOffLine(aiOff: readonly DmPerson[], meId: string): string {
  if (!aiOff.length) return '';
  return `AI off · turned off by ${joinNames(aiOff.map((person) => (person.id === meId ? 'you' : firstName(person.name))))}`; // i18n-skip: read by the shell without t
}

/** `dmTitle` in the language in use. */
export function dmTitleWith(t: T, dm: Pick<DmSummary, 'participants' | 'title' | 'counterpart'>, meId: string): string {
  if (dm.title) return dm.title;
  const others = othersIn(dm, meId);
  if (!others.length) return dm.counterpart?.name ?? t('dm.names.onlyYou');
  if (others.length === 1) return others[0]!.name;
  if (others.length > 3) return t('dm.names.andOthers', { names: others.slice(0, 2).map((p) => firstName(p.name)).join(', '), count: others.length - 2 });
  return formatList(others.map((p) => firstName(p.name)));
}

/** `audienceOf` in the language in use: "Only you and Kai". */
export function audienceOfWith(t: T, names: string[]): string {
  const first = names.map(firstName).filter(Boolean);
  if (!first.length) return t('dm.names.onlyYou');
  return t('dm.names.onlyWith', { names: formatList([t('dm.names.you'), ...first]) });
}

/** Who keeps AI off here, in the language in use: "Marek and you". */
export function aiOffNames(t: T, aiOff: readonly DmPerson[], meId: string): string {
  return formatList(aiOff.map((person) => (person.id === meId ? t('dm.names.you') : firstName(person.name))));
}
