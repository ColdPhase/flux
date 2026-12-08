/**
 * What a person is reading right now (#1643, #1650): a tab that shows a space's conversation or a direct message, in a visible window,
 * tells the server so, and says again every `READING_BEAT_MS` while it stays. The server uses it twice: a message the person is looking at
 * sends no push to their phone (iOS has no invisible push, so the server must not send it), and a space read to its end moves its return
 * point, so Home's "New messages" no longer lists what was read on a phone that never left the place.
 */
export const READING_PATH = '/api/v1/reading';

/** How often a tab that stays on its place says so. */
export const READING_BEAT_MS = 20_000;
/** How long the server believes a tab that has not said so again (a closed tab, a phone that lost the network). */
export const READING_TTL_MS = 45_000;
/** A report waits this long for the moment to settle (an opening, a flick, a few messages in a row): a quick pass through a place says nothing. */
export const READING_SETTLE_MS = 1_200;
/** Two reports that say the same are at least this far apart, however busy the conversation: a tab reports at most a few times a minute. */
export const READING_GAP_MS = 10_000;
/** A window nobody has used (pointer, keys, touch, scroll) for this long is not being read: a computer left showing a space does not keep the phone quiet. */
export const READING_IDLE_MS = 5 * 60_000;

export type ReadingPlace = { type: 'project' | 'dm'; id: string };

/** `PUT /api/v1/reading`. `place: null` says the tab left the place or went to the background. */
export interface ReadingCommand {
  /** One id per tab, made when the page opens: two tabs of one person are told apart, and one leaving does not end the other. */
  client: string;
  place: ReadingPlace | null;
  /** The tab shows the end of the conversation: the newest message is on screen. Only a space's conversation moves its return point. */
  atEnd?: boolean;
}
