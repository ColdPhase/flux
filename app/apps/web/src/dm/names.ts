import type { DmPerson, DmSummary } from '@flux/contracts';
import { formatList, t } from '../i18n';

// The shell's lists and header (`app/data.ts`, `AppLayout`) read these without a `t` of their own, so they use the global `t` and the `shell`
// catalogue, which is always loaded (docs/development/i18n.md, "Words read outside components").

/** Human names for a DM's audience (#107, design principle 5: every place shows its audience). */
export function othersIn(dm: Pick<DmSummary, 'participants'>, meId: string): DmPerson[] {
  return dm.participants.filter((person) => person.id !== meId);
}

function firstName(name: string) {
  return name.trim().split(/\s+/)[0] || name;
}

/** The DM's name: a group's title, otherwise the other people ("Kai Tanaka", "Kai, Lee and Mo"). */
export function dmTitle(dm: Pick<DmSummary, 'participants' | 'title' | 'counterpart'>, meId: string): string {
  if (dm.title) return dm.title;
  const others = othersIn(dm, meId);
  // A 1:1 keeps the other person's name after they left; its audience line then says "Only you".
  if (!others.length) return dm.counterpart?.name ?? t('shell.dm.names.onlyYou');
  if (others.length === 1) return others[0]!.name;
  if (others.length > 3) return t('shell.dm.names.andOthers', { names: others.slice(0, 2).map((p) => firstName(p.name)).join(', '), count: others.length - 2 });
  return formatList(others.map((p) => firstName(p.name)));
}

/** "Only you and Kai", "Only you, Kai and Lee" from the other people's names; a name not known yet is left out, never an empty "and". */
export function audienceOf(names: string[]): string {
  const first = names.map(firstName).filter(Boolean);
  if (!first.length) return t('shell.dm.names.onlyYou');
  return t('shell.dm.names.onlyWith', { names: formatList([t('shell.dm.names.you'), ...first]) });
}

/** The audience line shown in the header and composer: "Only you and Kai". */
export function audienceLine(dm: Pick<DmSummary, 'participants'>, meId: string): string {
  return audienceOf(othersIn(dm, meId).map((p) => p.name));
}

/** Who keeps AI off here: "Marek and you". */
export function aiOffNames(aiOff: readonly DmPerson[], meId: string): string {
  return formatList(aiOff.map((person) => (person.id === meId ? t('shell.dm.names.you') : firstName(person.name))));
}

/** C-73 (#1591): the header's state while AI is off, "AI off · turned off by Marek" ("by you" for the reader's own); empty while it is on. */
export function aiOffLine(aiOff: readonly DmPerson[], meId: string): string {
  return aiOff.length ? t('shell.dm.aiOffLine', { names: aiOffNames(aiOff, meId) }) : '';
}
