/**
 * The call view's rules as plain functions (C-87, #1707, #1722): which tiles there are and in what order, the Grid's shape, who is the big
 * tile of Speaker, how a person is named on a tile, and the presenter's "Jonas and Maria are following". No React and no media objects, so
 * every rule is tested without a browser.
 */

import { say, type Say } from '../i18n/say.js';

/** A person as far as the view needs them. */
export interface TilePerson {
  userId: string;
  local: boolean;
  speaking: boolean;
  /** Who they follow in this call (a user id), or null. */
  following: string | null;
}

/** Everyone in the call, others in the order they joined (the snapshot's order) and you last: tiles never move when someone speaks. */
export function orderPeople<T extends { local: boolean }>(people: readonly T[]): T[] {
  return [...people.filter((person) => !person.local), ...people.filter((person) => person.local)];
}

/** The most tiles a Grid draws; one more person than this turns the last place into "+N". */
export const GRID_MAX = 16;

export interface GridShape {
  columns: number;
  rows: number;
  /** How many people have a tile of their own. */
  shown: number;
  /** People beyond the tiles, drawn as one "+N" tile in the last place; 0 when everyone has a tile. */
  more: number;
}

/**
 * One or two people take one row; then the grid is as square as it can be: 2 × 2 for three or four, 3 × 3 up to nine, 4 × 4 up to sixteen. More
 * than sixteen people are fifteen tiles and one "+N" (the room holds sixteen, so this is a safety, not a layout anyone meets).
 * `maxColumns` is 2 on a narrow phone, where a third column would be too small to read a face in.
 */
export function gridShape(count: number, maxColumns = 4): GridShape {
  if (count <= 0) return { columns: 1, rows: 1, shown: 0, more: 0 };
  const cells = Math.min(count, GRID_MAX);
  const columns = Math.min(maxColumns, cells <= 2 ? cells : Math.ceil(Math.sqrt(cells)));
  const shown = count > GRID_MAX ? GRID_MAX - 1 : count;
  return { columns, rows: Math.ceil(cells / columns), shown, more: count - shown };
}

/** How long someone else has to keep speaking before Speaker's big tile is theirs: a cough or a word does not move it. */
export const SPEAKER_HOLD_MS = 2000;

/** Who has been speaking, since when: fed with each snapshot, asked for the next big tile. */
export interface SpeakerClock { since: Map<string, number>; current: string | null }

export function newSpeakerClock(): SpeakerClock { return { since: new Map(), current: null }; }

/**
 * Speaker's big person (C-87): the person who spoke for `SPEAKER_HOLD_MS` without a pause, else whoever it was, else the first other person
 * (you when you are alone). Your own voice never takes the big tile from someone else: you know you are speaking. Mutates `clock`.
 */
export function speakerOf(clock: SpeakerClock, people: readonly TilePerson[], now: number): string | null {
  const others = people.filter((person) => !person.local);
  const present = new Set(people.map((person) => person.userId));
  for (const id of [...clock.since.keys()]) if (!present.has(id)) clock.since.delete(id);
  for (const person of others) {
    if (person.speaking) { if (!clock.since.has(person.userId)) clock.since.set(person.userId, now); }
    else clock.since.delete(person.userId);
  }
  if (clock.current && !present.has(clock.current)) clock.current = null;
  const held = others.filter((person) => person.speaking && now - (clock.since.get(person.userId) ?? now) >= SPEAKER_HOLD_MS)
    .sort((a, b) => clock.since.get(a.userId)! - clock.since.get(b.userId)!);
  if (held.length && !(clock.current && held.some((person) => person.userId === clock.current))) clock.current = held[0]!.userId;
  if (clock.current) return clock.current;
  return others[0]?.userId ?? people.find((person) => person.local)?.userId ?? null;
}

/** What Speaker makes big: a pinned tile, else the shared screen, else the speaker. `pinned` is a person's id or a screen's key. */
export type BigChoice = { kind: 'pinned'; key: string } | { kind: 'screen'; key: string } | { kind: 'person'; key: string | null };

export function bigOf(opts: { pinned: string | null; knownKeys: ReadonlySet<string>; screenKey: string | null; speaker: string | null }): BigChoice {
  if (opts.pinned && opts.knownKeys.has(opts.pinned)) return { kind: 'pinned', key: opts.pinned };
  if (opts.screenKey) return { kind: 'screen', key: opts.screenKey };
  return { kind: 'person', key: opts.speaker };
}

/** A person's name on a tile: the first name, or the full name when another person in the call has the same first name. */
export function shortName(userId: string, ids: readonly string[], fullName: (id: string) => string): string {
  const full = fullName(userId);
  const first = full.trim().split(/\s+/)[0] || full;
  const clash = ids.some((id) => id !== userId && (fullName(id).trim().split(/\s+/)[0] || '') === first);
  return clash ? full : first;
}

/** The followers line's names: at most `limit` shown, the rest as "+N". */
export const FOLLOWERS_SHOWN = 2;

/**
 * Who follows the presenter, as the presenter's line says it (C-87, #1722): "Jonas is following", "Jonas and Maria are following",
 * "Jonas, Maria +3 are following" (`live.bar.followers`, said where it is drawn). First names, as in every short summary; two people with one first name are named in full (the README's
 * Naming people). In the order the call lists them: the order they joined. Null when nobody follows.
 */
export function followersLine(followers: readonly string[], opts: { fullName: (id: string) => string }): Say | null {
  if (!followers.length) return null;
  const nameOf = (id: string) => {
    const full = opts.fullName(id);
    const first = full.trim().split(/\s+/)[0] || full;
    return followers.some((other) => other !== id && (opts.fullName(other).trim().split(/\s+/)[0] || '') === first) ? full : first;
  };
  const shown = followers.slice(0, FOLLOWERS_SHOWN).map(nameOf);
  const rest = followers.length - shown.length;
  if (rest > 0) return say('live.bar.followers', { shape: 'more', first: shown[0]!, second: shown[1]!, rest });
  if (shown.length === 2) return say('live.bar.followers', { shape: 'two', first: shown[0]!, second: shown[1]! });
  return say('live.bar.followers', { shape: 'one', first: shown[0]! });
}

/** Zoom steps of a shared screen, as Fit, 1:1 and the steps between (the keys + − 0 1 and the buttons). */
export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;

export function zoomStep(current: number | null, direction: 1 | -1): number {
  const at = current ?? 1;
  const index = ZOOM_STEPS.findIndex((value) => value >= at - 0.001);
  return ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, (index === -1 ? ZOOM_STEPS.length - 1 : index) + direction))]!;
}
