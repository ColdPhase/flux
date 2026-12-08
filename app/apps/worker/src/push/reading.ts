import { READING_TTL_MS } from '@flux/contracts';
import { listen, READING_CHANNEL, type ReadingNotice } from '@flux/db';
import type { NotificationSourceRef } from '@flux/core';

/**
 * Who is looking at what (#1643): the API tells the worker, on a NOTIFY, which place each open tab shows. Kept in memory only, for
 * `READING_TTL_MS` after the tab's last report: a closed tab or a phone that lost the network stops counting by itself, and a worker that
 * starts hears the next report within a beat. Nothing here is stored or asked for from a database.
 */
export interface ReadingBoard {
  /** Reads one notice of `READING_CHANNEL`; anything that is not exactly its shape is ignored. */
  hear(payload: string): void;
  /** Whether a tab of the person shows this place now. */
  reading(userId: string, source: NotificationSourceRef): boolean;
  /** Forgets the tabs whose time has passed. */
  sweep(): void;
}

const PLACE = /^(project|dm):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createReadingBoard(now: () => number = Date.now): ReadingBoard {
  const people = new Map<string, Map<string, { place: string; until: number }>>();
  return {
    hear(payload) {
      let notice: Partial<ReadingNotice>;
      try { notice = JSON.parse(payload) as Partial<ReadingNotice>; } catch { return; }
      const { userId, client, place } = notice;
      if (typeof userId !== 'string' || !userId || typeof client !== 'string' || !client || client.length > 64) return;
      if (place !== null && (typeof place !== 'string' || !PLACE.test(place))) return;
      const tabs = people.get(userId) ?? new Map<string, { place: string; until: number }>();
      if (place === null) tabs.delete(client);
      else tabs.set(client, { place, until: now() + READING_TTL_MS });
      if (tabs.size) people.set(userId, tabs); else people.delete(userId);
    },
    reading(userId, source) {
      if (source.type !== 'project' && source.type !== 'dm') return false;
      const place = `${source.type}:${source.id}`;
      const at = now();
      return [...(people.get(userId)?.values() ?? [])].some((tab) => tab.place === place && tab.until > at);
    },
    sweep() {
      const at = now();
      for (const [userId, tabs] of people) {
        for (const [client, tab] of tabs) if (tab.until <= at) tabs.delete(client);
        if (!tabs.size) people.delete(userId);
      }
    },
  };
}

/** The board kept up to date from the API's notices, swept every minute. */
export function startReadingBoard(connectionString: string, log: (message: string, details?: Record<string, unknown>) => void = (message, details) => console.warn(message, details ?? {})) {
  const board = createReadingBoard();
  const listener = listen(connectionString, READING_CHANNEL, (payload) => board.hear(payload), () => undefined, (error) => log('Reading listener interrupted', { error: error.message }));
  const timer = setInterval(() => board.sweep(), 60_000);
  timer.unref();
  return { board, async stop() { clearInterval(timer); await listener.close(); } };
}
