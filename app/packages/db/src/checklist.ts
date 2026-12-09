import { createHash } from 'node:crypto';

/**
 * A task's checklist as it is stored (C-89, migration 0122) in the column that was "Done when" (`project_work_items.criteria`): items with the
 * id they keep, their words, and, once ticked, who ticked them (a person or an agent, by id) and when (ISO 8601).
 */
export interface StoredChecklistItem {
  id: string;
  text: string;
  done: boolean;
  doneBy: { kind: 'human' | 'agent'; id: string } | null;
  doneAt: string | null;
}

/**
 * The id migration 0122 gives the statement at `place` (0-based) of a task's "Done when": a version 4 shaped UUID of an MD5 of the task's id and
 * the place, the same expression the migration uses (`overlay(overlay(md5(work || ':' || place) placing '4' from 13) placing '8' from 17)`).
 */
export function legacyChecklistItemId(workId: string, place: number): string {
  const hex = createHash('md5').update(`${workId}:${place}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * A task's stored checklist as items. A plain space's was converted by migration 0122; an encrypted space's was sealed, which a migration cannot
 * open, and may still be a list of statements: each is read as an unticked item with the id the migration would have given it, and the next
 * change writes the list in the new shape (C-89 (7)).
 */
export function readChecklist(workId: string, stored: unknown): StoredChecklistItem[] {
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((entry, place): StoredChecklistItem[] => {
    if (typeof entry === 'string') return [{ id: legacyChecklistItemId(workId, place), text: entry, done: false, doneBy: null, doneAt: null }];
    if (entry && typeof entry === 'object' && typeof (entry as StoredChecklistItem).id === 'string') {
      const item = entry as StoredChecklistItem;
      return [{ id: item.id, text: item.text, done: item.done === true, doneBy: item.doneBy ?? null, doneAt: item.doneAt ?? null }];
    }
    return [];
  });
}
