import * as Y from 'yjs';
import { carryPassage, DOC_COMMENT_LIMITS, textChanges, type DocCommentAnchor } from '@flux/contracts';
import { docCommentRows, type DbExecutor, type StoredCommentAnchor } from '@flux/db';

// Where a comment's passage is in a page's shared text (C-85 (17), (18)). The web anchors a new thread with two Yjs relative positions, the start
// bound to the passage's first character and the end to its last, so it moves with everyone's edits. When a native write replaces the page's
// text (an agent's or the API's whole text, Add to docs), the room starts a new generation: in that write's transaction the server reads each
// passage in the old text, carries it into the new one and keeps it as offsets into the new generation's first text, which the server's
// replica writes as one insert when the generation opens; so those offsets name its characters by id.

const decode = (encoded: string) => Uint8Array.from(Buffer.from(encoded, 'base64'));
const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** Whether `encoded` is one relative position to a character (base64 written canonically, within the limit). */
export function validAnchor(encoded: string): boolean {
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.byteLength || bytes.byteLength > DOC_COMMENT_LIMITS.anchor || bytes.toString('base64') !== encoded) return false;
  try { return Y.decodeRelativePosition(Uint8Array.from(bytes)).item !== null; } catch { return false; }
}

/** `[from, to)` of a generation's first text, which its server replica inserted at once (clock = offset), as two relative positions. */
export function firstTextAnchor(generation: string, replica: number, from: number, to: number): DocCommentAnchor {
  const start = Y.createRelativePositionFromJSON({ item: { client: replica, clock: from }, assoc: 0 });
  const end = Y.createRelativePositionFromJSON({ item: { client: replica, clock: to - 1 }, assoc: -1 });
  return { generation, start: encode(Y.encodeRelativePosition(start)), end: encode(Y.encodeRelativePosition(end)) };
}

/** The relative positions of a stored place in the head's generation, or null (removed, or a generation that has not opened yet). */
export async function presentAnchor(db: DbExecutor, docId: string, place: StoredCommentAnchor, head: { generation: string; initialized: boolean } | null): Promise<DocCommentAnchor | null> {
  if (!place || !head || place.generation !== head.generation) return null;
  if ('start' in place) return place;
  if (!head.initialized) return null;
  const replica = await docCommentRows(db).serverReplica(docId, head.generation);
  return replica === null ? null : firstTextAnchor(head.generation, replica, place.from, place.to);
}

type Room = NonNullable<Awaited<ReturnType<ReturnType<typeof docCommentRows>['room']>>>;

/** The room's text as a Yjs document (its stored state and every update logged after it); null before its generation opened. */
function roomDocument(room: Room): Y.Doc | null {
  if (!room.state) return null;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, decode(room.state.checkpoint));
  for (const update of room.state.updates) Y.applyUpdate(doc, decode(update));
  return doc;
}

/**
 * Where each place is in the room's text: `[from, to)`, or null when its words are all gone (its two positions meet), it names text the room
 * does not hold, or it belongs to another generation.
 */
async function passages(db: DbExecutor, docId: string, room: Room, places: { id: string; anchor: Exclude<StoredCommentAnchor, null> }[]) {
  const doc = roomDocument(room);
  const found = new Map<string, { from: number; to: number } | null>();
  try {
    const text = doc?.getText('body');
    const replica = doc ? await docCommentRows(db).serverReplica(docId, room.generation) : null;
    for (const { id, anchor } of places) {
      if (anchor.generation !== room.generation) { found.set(id, null); continue; }
      if (!doc || !text) {
        // Not opened yet: offsets into its first text, which is the head's text.
        found.set(id, 'from' in anchor && anchor.to <= room.body.length ? { from: anchor.from, to: anchor.to } : null);
        continue;
      }
      const relative = 'start' in anchor ? anchor : replica === null ? null : firstTextAnchor(room.generation, replica, anchor.from, anchor.to);
      const at = (encoded: string) => {
        try {
          // As every replica reads it: none follows words an Undo brought back (C-85 (17), yjs#638).
          const position = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(decode(encoded)), doc, false);
          return position && position.type === text ? position.index : null;
        } catch { return null; }
      };
      const from = relative ? at(relative.start) : null, to = relative ? at(relative.end) : null;
      found.set(id, from !== null && to !== null && to > from ? { from, to } : null);
    }
  } finally { doc?.destroy(); }
  return found;
}

/**
 * C-85 (18): before a native write gives the page `body` as the first text of `generation`, carries every thread that still has a place into it.
 * The write holds the page's row and its head already (the docs use case, then the rebind), so a thread started meanwhile waits for the page's row
 * and then sees the new generation. A page with no thread (almost every page) costs one indexed read: its shared text is not loaded for it.
 */
export async function carryComments(db: DbExecutor, docId: string, body: string, generation: string): Promise<void> {
  const rows = docCommentRows(db);
  const placed = await rows.placed(docId);
  if (!placed.length) return;
  const room = await rows.room(docId, { lock: true });
  if (!room) return;
  const found = await passages(db, docId, room, placed);
  const before = room.body;
  const changes = textChanges(before, body);
  for (const { id } of placed) {
    const passage = found.get(id) ?? null;
    const carried = passage && passage.to <= before.length ? carryPassage(before, body, changes, passage.from, passage.to) : null;
    await rows.place(id, carried ? { generation, from: carried.from, to: carried.to } : null);
  }
}

/** The words each thread's passage has now in the page (what an agent reads), or null when it is on removed text. */
export async function currentPassages(db: DbExecutor, docId: string, threads: { id: string; anchor: StoredCommentAnchor }[]): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>(threads.map((thread) => [thread.id, null]));
  const placed = threads.flatMap((thread) => (thread.anchor ? [{ id: thread.id, anchor: thread.anchor }] : []));
  if (!placed.length) return result;
  const room = await docCommentRows(db).room(docId);
  if (!room) return result;
  const found = await passages(db, docId, room, placed);
  for (const [id, range] of found) if (range && range.to <= room.body.length) result.set(id, room.body.slice(range.from, range.to));
  return result;
}
