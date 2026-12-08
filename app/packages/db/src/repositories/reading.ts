import { sql } from 'drizzle-orm';
import type { DbExecutor } from './push.js';

/** PostgreSQL channel of who is reading what (#1643): one notification per report, never stored. */
export const READING_CHANNEL = 'flux_reading';

/** What one notification of `READING_CHANNEL` carries: the person, their tab and the place it shows (`project:<id>` or `dm:<id>`), or null once it left. */
export interface ReadingNotice { userId: string; client: string; place: string | null }

/**
 * The API's side of the push rule "no push for what you are looking at" (#1643): a NOTIFY, no row, no event. The worker keeps what it hears
 * in memory for a few seconds at a time (`READING_TTL_MS`); a worker that was down simply hears the next report, at most one beat later.
 */
export function readingNotices(db: Pick<DbExecutor, 'execute'>): { send(notice: ReadingNotice): Promise<void> } {
  return {
    async send(notice: ReadingNotice) {
      await db.execute(sql`SELECT pg_notify(${READING_CHANNEL}, ${JSON.stringify(notice)})`);
    },
  };
}
