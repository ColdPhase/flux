import { READING_PATH, type ReadingPlace } from '@flux/contracts';
import { request } from './client';

/** One id for this page, made when it opens: the server tells two tabs of one person apart, and one leaving does not end the other. */
const CLIENT = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `tab-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

/** Reports go in the order they were made, so "left the space" never lands after "reading the next one". */
let previous: Promise<unknown> = Promise.resolve();

/**
 * Tells the server what this tab shows (`null`: nothing any more), and whether it shows the end of the conversation (#1643, #1650).
 * `onTheWayOut`: the page is hidden or closing, so the report is sent at once and may outlive the page.
 */
export function reportReading(place: ReadingPlace | null, atEnd = false, onTheWayOut = false): Promise<unknown> {
  const send = () => request<null>(READING_PATH, { method: 'PUT', body: { client: CLIENT, place, ...(place && atEnd ? { atEnd: true } : {}) }, leavesReads: true, keepalive: onTheWayOut });
  if (onTheWayOut) return send();
  const sent = previous.then(send, send);
  previous = sent.catch(() => undefined);
  return sent;
}
