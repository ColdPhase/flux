import { type Decision, type ObjectLink, type WaitingOn, type WorkItem, type WorkStatus } from '@flux/contracts';
import { named } from '../docs/youLabel';
import { ownerNames } from './owners';
import { formatDate, t } from '../i18n';

/**
 * A task has four states (#868): To do, Doing, Blocked and Done. A task that was dropped is Done with a "dropped" note
 * (`work.state.droppedNote`), never a fifth state.
 */
export const STATUS_LABEL: Record<WorkStatus, string> = {
  // Getters: read where it is drawn, in the language in use (other areas index this object without `t`; the `work` area is loaded at the app's root).
  get open() { return t('work.state.open'); },
  get in_progress() { return t('work.state.doing'); },
  get blocked() { return t('work.state.blocked'); },
  get done() { return t('work.state.done'); },
};
/** The four states people choose from, in order (keys 1–4). */
export const TASK_STATES = ['open', 'in_progress', 'blocked', 'done'] as const satisfies readonly WorkStatus[];
/** The state as one phrase: "Done · dropped" for a dropped task, else its word. */
export const statusPhrase = (item: { status: WorkStatus; dropped?: boolean }) => item.status === 'done' && item.dropped ? t('work.state.dropped') : STATUS_LABEL[item.status];

/** The name a task goes by on every surface (#276): its number in its project, "#12". */
const WITH_YEAR: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' };
const WITH_WEEKDAY: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' };
const MONTH_DAY: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
/** A calendar day (`YYYY-MM-DD`) at local midnight: no time zone shift. */
const atDay = (day: string) => new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
/** A calendar day (`YYYY-MM-DD`) as people read it, with no time zone shift. */
export const dueLabel = (day: string) => formatDate(atDay(day), WITH_YEAR);
/** A day with its weekday, "Fri 18 Dec" (in the reader's language): where a reminder and a repeat name a day. */
export const dayWords = (day: string) => formatDate(atDay(day), WITH_WEEKDAY);
export const taskNumber = (item: { number: number }) => `#${item.number}`;
/** "No owner", in the language in use: Create, the Board, the List, the filter, a conversation's card and the panel say it (the panel's own is `NO_OWNER`). */
export const noOwnerWord = () => t('work.owner.none');

/** A day as a task or a decision says it: "today" for today (never today's date, personas-27), else "14 Nov". */
export const shortDate = (iso: string) => {
  const date = new Date(iso);
  return date.toDateString() === new Date().toDateString() ? t('work.date.today') : formatDate(date, MONTH_DAY);
};

export function isFinished(item: Pick<WorkItem, 'status'>) {
  return item.status === 'done';
}

/**
 * A reference card's state as parts that read as the one line (`decisionLine`, or a work item's
 * status and owner). A part marked `extra` only adds a name or a clause; the narrow one-row card hides it (#665) and keeps
 * the state itself: "In progress", "accepted Oct 23", "Negative result".
 */
export type StatePiece = { text: string; extra?: boolean };
export const stateText = (pieces: StatePiece[]) => pieces.map((piece) => piece.text).join('');

export function workPieces(item: Pick<WorkItem, 'status' | 'owners' | 'lifecycle'> & { dropped?: boolean }, meId: string): StatePiece[] {
  if (item.lifecycle?.state === 'creation_reverted') return [{ text: t('work.piece.undone') }];
  return [{ text: statusPhrase(item) }, ...(item.owners.length ? [{ text: ` · ${ownerNames(item.owners, meId)}`, extra: true }] : [])];
}

/** The state of a decision without its kind: "Proposed", "Accepted 14 Nov", "Replaced 3 Dec", and the clause that a proposal replaces an earlier one. */
function decisionStatePieces(decision: Pick<Decision, 'status' | 'supersedes' | 'decidedAt' | 'supersededAt'>): StatePiece[] {
  // One state, one word (#1424, L1061): "Proposed", as the conversation's card and Search say it; the kind is the flag and "Decision".
  if (decision.status === 'proposed') return [{ text: t('work.decision.proposed') }, ...(decision.supersedes ? [{ text: t('work.decision.replaces'), extra: true }] : [])];
  if (decision.status === 'accepted') return [{ text: t('work.decision.accepted', { date: shortDate(decision.decidedAt!) }) }];
  return [{ text: t('work.decision.replaced', { date: shortDate(decision.supersededAt!) }) }];
}

export function decisionPieces(decision: Pick<Decision, 'status' | 'supersedes' | 'decidedAt' | 'supersededAt'>): StatePiece[] {
  return [{ text: t('work.decision.kind'), extra: true }, ...decisionStatePieces(decision)];
}

export const decisionLine = (decision: Pick<Decision, 'status' | 'supersedes' | 'decidedAt' | 'supersededAt'>) => stateText(decisionPieces(decision));

/**
 * The state alone, where the kind is already said (the panel's head says "Decision", #1424 P3-17): "Proposed", "Accepted 14 Nov",
 * "Replaced 3 Dec", and "· replaces an earlier decision" while a proposal names none below.
 */
export function decisionState(decision: Pick<Decision, 'status' | 'supersedes' | 'decidedAt' | 'supersededAt'>): string {
  return stateText(decisionStatePieces(decision));
}

/** What a task waits for besides a person, as the phrase after "Waiting for": "the decision Use LoRa for the far beds" or "#7" (#868), in the language in use. */
export const waitingPhrase = (on: WaitingOn) => on.kind === 'decision' ? t('work.blocked.onDecision', { title: on.title }) : taskNumber(on);

/**
 * What a blocked task waits for, said one way on the board, the panel, the List, Home and the Inbox (personas-28): "Waiting for Jonas", "Waiting for the
 * decision Use LoRa for the far beds", "Waiting for #7", each with the reason after " · " when one was written too. A reason alone reads as written
 * when it is a sentence ("Needs the gateway first.") and after "Waiting for" when it is the thing waited for ("the sensor delivery"); never "Waiting
 * for Needs …". Nothing written is "No reason was recorded." The person waited for is named as every list names people (round 14 look-a A4): "Waiting
 * for Ada Kowalska (you)" to Ada herself. (`blockedWords` in `@flux/contracts` is the English the server writes; this is the language in use.)
 */
export function blockedLine(item: { blocker: string | null; waitingFor?: { kind?: string; id: string; name: string } | null; waitingOn?: WaitingOn | null }, meId: string): string {
  const reason = item.blocker?.trim() || null;
  const what = item.waitingFor ? named(item.waitingFor, meId) : item.waitingOn ? waitingPhrase(item.waitingOn) : null;
  if (what) return reason ? t('work.blocked.waitingForReason', { what, reason }) : t('work.blocked.waitingFor', { what });
  if (!reason) return t('work.blocked.noReason');
  // A reason that already says "waiting for …" is not said twice: it starts with the same words, in the language in use.
  const words = t('work.blocked.waitingFor', { what: '' }).replace(/[:\s]+$/, '');
  if (reason.toLocaleLowerCase().startsWith(words.toLocaleLowerCase()) && !/^[\p{L}\p{N}_]/u.test(reason.slice(words.length))) return reason.charAt(0).toLocaleUpperCase() + reason.slice(1);
  return /^\p{Ll}/u.test(reason) ? t('work.blocked.waitingFor', { what: reason }) : reason;
}

/**
 * A due day on a card, in the panel's words for the day (round 14 look-b P10: the panel said "21 Nov 2026", the card "Due Sat"): "Due 21 Nov",
 * with the year only when it is not this year ("Due 14 Nov 2027"); "Due today" and "Overdue · 12 Nov" say so.
 */
export function dueShort(day: string) {
  const date = atDay(day);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((date.getTime() - today.getTime()) / 86_400_000);
  const words = date.getFullYear() === today.getFullYear() ? formatDate(date, MONTH_DAY) : dueLabel(day);
  if (days < 0) return t('work.due.overdue', { date: words });
  if (days === 0) return t('work.due.today');
  return t('work.due.on', { date: words });
}

/** The first line of a message, for prefilled titles. */
export function firstLine(text: string, max = 200) {
  const line = text.trim().split('\n', 1)[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * A task title made from a message (#763 B5): its first clause, at most `max` characters and cut at a word, so the
 * title names the task and the message stays its quoted source. A clause shorter than 12 characters ("Hi,") reads on.
 */
export function firstClause(text: string, max = 60) {
  const line = text.trim().split('\n', 1)[0]?.trim() ?? '';
  let clause = line;
  for (const stop of line.matchAll(/[.!?;:,\u2013\u2014](?=\s|$)/g)) {
    const head = line.slice(0, stop.index).trim();
    if (head.length >= 12) { clause = head; break; }
  }
  if (clause.length <= max) return clause;
  const cut = clause.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  return (space > 20 ? cut.slice(0, space) : clause.slice(0, max)).replace(/[\s,;:\u2013\u2014-]+$/, '');
}

/** Links of `id` whose other end is of `type`, with the other end's id and title. */
export function linked(links: ObjectLink[], id: string, type: string, roles?: ObjectLink['role'][]) {
  return links.flatMap((link) => {
    if (roles && !roles.includes(link.role)) return [];
    if (link.from.id === id && link.to.type === type) return [{ id: link.to.id, title: link.toTitle, link }];
    if (link.to.id === id && link.from.type === type) return [{ id: link.from.id, title: link.fromTitle, link }];
    return [];
  });
}
