import { and, desc, eq } from 'drizzle-orm';
import { schema, type Database } from '@flux/db';
import { parseIdentity, type LiveMediaAdapter } from './media.js';

/**
 * Ends the Show of `userId` when it is the session's current one (C-87): the media server says their last participant left, so no Leave of
 * theirs will run. The same removal as Stop showing, without a caller to authorize: nobody asks, the call itself lost its presenter.
 */
export async function endShowOf(db: Database, sessionId: string, userId: string): Promise<void> {
  const sessions = schema.liveSessions;
  const presentations = schema.livePresentations;
  await db.transaction(async (tx) => {
    // The session row orders this with any Show being written now: one of them is the latest when the other reads.
    const [row] = await tx.select().from(sessions).where(eq(sessions.id, sessionId)).for('update');
    if (!row || row.state !== 'available') return;
    const [latest] = await tx.select().from(presentations)
      .where(and(eq(presentations.sessionId, sessionId), eq(presentations.generation, row.generation)))
      .orderBy(desc(presentations.createdAt), desc(presentations.id)).limit(1);
    if (!latest || latest.createdBy !== userId) return;
    await tx.delete(presentations).where(and(eq(presentations.sessionId, sessionId), eq(presentations.generation, row.generation)));
  });
}

/**
 * The media server's `participant_left` for `identity`: a closed tab or a lost connection runs no Leave, so the person's Show ends with
 * their last participant (C-87, the #1720 review). Another window of theirs still in the call keeps it. The media server delivers the
 * event again when this throws.
 */
export function endShowWhenLeft(db: Database, media: Pick<LiveMediaAdapter, 'participants'>) {
  return async (sessionId: string, roomId: string, identity: string): Promise<void> => {
    const left = parseIdentity(identity);
    if (!left) return;
    if ((await media.participants(roomId)).some((person) => person.userId === left.userId)) return;
    await endShowOf(db, sessionId, left.userId);
  };
}
