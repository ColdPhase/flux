import { type NamedPrincipal, type PrincipalRef } from '@flux/contracts';
import { Kreska, initials, type AgentHue } from '../ui';
import type { ColouredAgent } from '../agents/hues';
import { named, youLabel } from '../docs/youLabel';
import { firstName } from '../people/api';
import { formatList, t, useT } from '../i18n';

/**
 * A task's owners (#1669, C-76): everyone who is to do it, people and agents, in the order they were added. These helpers name and draw
 * them the same way on the Board's card, a List row, Home, the conversation's card and the task panel (design README "The task panel").
 */

/** The one word for a task nobody owns (v0.2.1 personas round), in the language in use: Create, the Board, the List, the filter, a conversation's card and the panel say it. */
export const noOwnerWord = () => t('work.owner.none');
/** At most this many faces on a card or a row; the rest are one "+N". */
export const OWNER_FACES = 3;

/**
 * An owner among several, as the Owners row and a line name them: a person by their first name ("Ada"), or by their full name where
 * another owner shares that first name; the reader marked "(you)"; an agent by its name.
 */
export function ownerShortName(owner: NamedPrincipal, owners: readonly NamedPrincipal[], meId: string): string {
  if (owner.kind === 'agent') return owner.name;
  const first = firstName(owner.name);
  const shared = owners.some((other) => other !== owner && other.kind === 'human' && firstName(other.name) === first);
  const name = shared ? owner.name : first;
  return youLabel(name, owner.id === meId);
}

/**
 * The owners in one line: one owner by their full name, as every view names a person ("Ada Kowalska (you)"); several by their short
 * names as the Inbox's "waiting for you" line names them (C-89): "Ada (you) and Jonas", "Ada, Jonas and Kai", "Ada, Jonas and 2 more"; nobody is "No owner".
 */
export function ownerNames(owners: readonly NamedPrincipal[], meId: string): string {
  if (!owners.length) return noOwnerWord();
  if (owners.length === 1) return named(owners[0]!, meId);
  return ownerList(owners.map((owner) => ownerShortName(owner, owners, meId)));
}

/**
 * Names in one line where faces do not show (the Inbox's "Ada and Jonas are waiting for you", #1669, C-89): up to three are all named ("Ana", "Ana and
 * Jonas", "Ana, Jonas and Kai"); with more, two are named and the rest counted ("Ana, Jonas and 2 more": never "1 more", which would hide a name the line
 * has room for). `@flux/contracts`' own `ownerList` is the English the server writes; this one is the language in use.
 */
export function ownerList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return formatList(names);
  return t('work.owners.more', { first: names[0]!, second: names[1]!, count: names.length - 2 });
}

/** Whether the person, or one of their agents, is among the owners: the task is theirs (Mine, My tasks, #865). */
export const ownedBy = (owners: readonly NamedPrincipal[], meId: string) =>
  owners.some((owner) => (owner.kind === 'human' && owner.id === meId) || (owner.kind === 'agent' && owner.projectOwner?.id === meId));

/** Whether the person themselves is among the owners. */
export const personOwns = (owners: readonly NamedPrincipal[], meId: string) => owners.some((owner) => owner.kind === 'human' && owner.id === meId);

/** The owners as a change names them. */
export const ownerRefs = (owners: readonly (PrincipalRef & { kind: 'human' | 'agent' })[]): PrincipalRef[] =>
  owners.map((owner) => ({ kind: owner.kind, id: owner.id }));

/** The owners with one more added last; one already among them stays where they are. */
export const withOwner = (owners: readonly NamedPrincipal[], added: PrincipalRef): PrincipalRef[] =>
  owners.some((owner) => owner.kind === added.kind && owner.id === added.id) ? ownerRefs(owners) : [...ownerRefs(owners), added];

/** The owners without one of them. */
export const withoutOwner = (owners: readonly NamedPrincipal[], removed: PrincipalRef): PrincipalRef[] =>
  ownerRefs(owners.filter((owner) => !(owner.kind === removed.kind && owner.id === removed.id)));

/**
 * Several owners' faces side by side, 2 px apart: a person's initials, an agent's Kreska, up to three, then "+2". It is one image for assistive
 * technology, "Owners: Ada Kowalska (you), Jonas Berg", or hidden from it (`decorative`) where their names are said beside it.
 */
export function OwnerFaces({ owners, meId, hue, className, decorative = false }: {
  owners: readonly NamedPrincipal[]; meId: string; hue: (agent: ColouredAgent) => AgentHue | undefined; className?: string; decorative?: boolean;
}) {
  const t = useT('taskpanel');
  const shown = owners.slice(0, OWNER_FACES);
  const more = owners.length - shown.length;
  const said = decorative ? { 'aria-hidden': true as const } : { role: 'img', 'aria-label': t('taskpanel.owners.faces', { names: owners.map((owner) => named(owner, meId)).join(', ') }) };
  return (
    <span className={['ws-faces', className].filter(Boolean).join(' ')} {...said}>
      {shown.map((owner) => owner.kind === 'agent'
        ? <span key={`agent:${owner.id}`} className="ws-faces__one ws-faces__agent"><Kreska size={16} hue={hue(owner)} /></span>
        : <span key={`human:${owner.id}`} className="ws-faces__one ws-av">{initials(owner.name)}</span>)}
      {more > 0 ? <span className="ws-faces__more">+{more}</span> : null}
    </span>
  );
}
