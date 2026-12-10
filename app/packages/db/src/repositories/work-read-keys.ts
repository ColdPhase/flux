import { sql, type SQL } from 'drizzle-orm';
import { type PrincipalRef, type TaskPriority, type WorkGroup, type WorkObjectType, type WorkReadCursor } from '@flux/contracts';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';
import { sealedSearchRows } from '../sealed-search.js';
import { executePrepared } from '../prepared.js';

/** Structural counterpart of core's normalized selector; DB never imports the core layer. */
export type NativeWorkViewSelector =
  | { purpose: 'tasks'; group: 'all' | WorkGroup; mine: boolean; workOnly?: boolean; priority?: TaskPriority; labelId?: string }
  | { purpose: 'choices'; choice: 'accepted_decisions'; q: string }
  | { purpose: 'choices'; choice: 'open_work'; q: string; selected?: string }
  | { purpose: 'choices'; choice: 'doc_refs'; q: string; kind: WorkObjectType };
export type NativeWorkReadKey = { kind: WorkObjectType; id: string; rank: number; createdAt: string };
export interface NativeWorkKeyPage { items: NativeWorkReadKey[]; total: number; before: number; hasBefore: boolean; hasAfter: boolean; searchUnavailable?: true }

const w = schema.projectWorkItems, d = schema.projectDecisions;
const unfinished = sql`${w.status} IN ('open', 'in_progress', 'blocked')`;
/** A task whose creation was undone (#238) is history: never in a task group, count or chooser. */
const active = sql`${w.creationRevertedAt} IS NULL`;
/**
 * The List's order is the Board's columns: To do, Doing, Blocked, Done (#1581). The rank of a key is its band, so the order of pages and the
 * group of a count are the same list: `workGroupByRank[rank]` (0 is a proposed decision, 5 and 6 accepted and superseded ones).
 */
export const workGroupByRank = ['needs', 'open', 'in_progress', 'blocked', 'finished', 'rules', 'rules'] as const;
const workRank = sql`CASE WHEN ${w.status} = 'open' THEN 1 WHEN ${w.status} = 'in_progress' THEN 2 WHEN ${w.status} = 'blocked' THEN 3 ELSE 4 END`;
const decisionRank = sql`CASE ${d.status} WHEN 'proposed' THEN 0 WHEN 'accepted' THEN 5 ELSE 6 END`;

/**
 * The chooser's title filter. In a sealed workspace (F-030) titles are envelopes, so SQL never filters them: the caller
 * opens the project's titles in the application and passes the matching ids (`matching`), which replace the ILIKE.
 */
function literalTitle(column: SQL, q: string, idColumn: SQL, matching?: readonly string[]) {
  // One array parameter, however many ids (a bind parameter per id would meet PostgreSQL's 65,535 limit).
  if (matching) return matching.length ? sql`${idColumn} = ANY(${`{${matching.join(',')}}`}::uuid[])` : sql`false`;
  return q ? sql`${column} ILIKE ${'%'+q.replace(/[\\%_]/g, '\\$&')+'%'} ESCAPE ${'\\'}` : sql`true`;
}
export function nativeWorkViewKeySource(projectId: string, actor: PrincipalRef, selection: NativeWorkViewSelector, matching?: readonly string[]): SQL {
  const parts: SQL[] = [];
  if (selection.purpose === 'tasks') {
    const group = selection.group;
    if (group === 'all' || ['in_progress', 'blocked', 'open', 'finished'].includes(group)) {
      const predicate = group === 'all' ? sql`true` : group === 'finished' ? sql`${w.status} = 'done'` : sql`${w.status} = ${group}`;
      // "Mine" is a task one of whose owners is the person or one of their own agents (#865, #1669): an agent works for its owner.
      const o = schema.projectWorkOwners;
      const owner = !selection.mine ? sql`true` : actor.kind === 'human'
        ? sql`EXISTS (SELECT 1 FROM ${o} WHERE ${o.workId} = ${w.id} AND (${o.userId} = ${actor.id}
          OR ${o.agentId} IN (SELECT ${schema.agents.id} FROM ${schema.agents} WHERE ${schema.agents.ownerUserId} = ${actor.id})))`
        : sql`EXISTS (SELECT 1 FROM ${o} WHERE ${o.workId} = ${w.id} AND ${o.agentId} = ${actor.id}::uuid)`;
      // C-89: a task of one priority, and one that carries one label of the space.
      const priority = selection.priority ? sql`${w.priority} = ${selection.priority}` : sql`true`;
      const label = selection.labelId ? sql`EXISTS (SELECT 1 FROM ${schema.projectWorkLabels} wl WHERE wl.work_id = ${w.id} AND wl.label_id = ${selection.labelId}::uuid)` : sql`true`;
      parts.push(sql`SELECT 'work'::text AS kind, ${w.id} AS id, ${w.createdAt} AS created_at, ${workRank} AS rank FROM ${w} WHERE ${w.projectId} = ${projectId}::uuid AND ${active} AND (${predicate}) AND (${owner}) AND (${priority}) AND (${label})`);
    }
    // `workOnly`: the Tasks tab lists tasks; decisions wait in the Inbox (#342).
    if (!selection.workOnly && (group === 'all' || group === 'needs' || group === 'rules')) {
      const predicate = group === 'needs' ? sql`${d.status} = 'proposed'` : group === 'rules' ? sql`${d.status} IN ('accepted', 'superseded')` : sql`true`;
      const mine = selection.mine ? sql`${d.status} = 'proposed'` : sql`true`;
      parts.push(sql`SELECT 'decision'::text AS kind, ${d.id} AS id, ${d.createdAt} AS created_at, ${decisionRank} AS rank FROM ${d} WHERE ${d.projectId} = ${projectId}::uuid AND (${predicate}) AND (${mine})`);
    }
  } else if (selection.choice === 'accepted_decisions' || (selection.choice === 'doc_refs' && selection.kind === 'decision')) {
    const predicate = selection.choice === 'accepted_decisions' ? sql`${d.status} = 'accepted'` : sql`true`;
    parts.push(sql`SELECT 'decision'::text AS kind, ${d.id} AS id, ${d.createdAt} AS created_at, 0 AS rank FROM ${d} WHERE ${d.projectId} = ${projectId}::uuid AND (${predicate}) AND (${literalTitle(sql`${d.title}`, selection.q, sql`${d.id}`, matching)})`);
  } else {
    const predicate = selection.choice === 'doc_refs' ? sql`true` : unfinished;
    parts.push(sql`SELECT 'work'::text AS kind, ${w.id} AS id, ${w.createdAt} AS created_at, 0 AS rank FROM ${w} WHERE ${w.projectId} = ${projectId}::uuid AND ${active} AND (${predicate}) AND (${literalTitle(sql`${w.title}`, selection.q, sql`${w.id}`, matching)})`);
  }
  return sql.join(parts, sql` UNION ALL `);
}

/** Mixed native order: rank ASC, raw timestamp DESC, UUID DESC. Never derive a key from Date. */
function preceding(key: WorkReadCursor['boundary']) {
  return sql`rank < ${key.rank} OR (rank = ${key.rank} AND (created_at, id) > (${key.createdAt}::timestamptz, ${key.id}::uuid))`;
}
function following(key: WorkReadCursor['boundary']) {
  return sql`rank > ${key.rank} OR (rank = ${key.rank} AND (created_at, id) < (${key.createdAt}::timestamptz, ${key.id}::uuid))`;
}
function safeCount(value: string) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('Native work count exceeds the public range');
  return result;
}

/** Private key markers include edge/message; public work rows retain native kinds only. */
export interface NativeReadKeyPage<Kind extends string> {
  items: { kind: Kind; id: string; rank: number; createdAt: string }[];
  total: number; before: number; hasBefore: boolean; hasAfter: boolean;
}
/**
 * One observation, one statement (#1429; the page and its counts were two): the page's keys, then the total and how many keys come
 * before and after the page's first key (or the cursor's, for an empty page), all from the same `selected` rows. Hydrate <= limit keys.
 * `prepared`: run it as a prepared statement (#1178), for a `selected` whose text has a fixed shape (arrays as one parameter).
 */
export async function nativeReadKeyWindow<Kind extends string>(db: DbExecutor, selected: SQL, limit: number, cursor?: WorkReadCursor, ascending = false,
  prepared = false): Promise<NativeReadKeyPage<Kind>> {
  const run = <T extends Record<string, unknown>>(query: SQL) => prepared ? executePrepared<T>(db, query) : db.execute<T>(query);
  const precedingKey = ascending ? (key: WorkReadCursor['boundary']) => sql`(created_at, id) < (${key.createdAt}::timestamptz, ${key.id}::uuid)` : preceding;
  const followingKey = ascending ? (key: WorkReadCursor['boundary']) => sql`(created_at, id) > (${key.createdAt}::timestamptz, ${key.id}::uuid)` : following;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid bounded native key limit');
  // Every query/count in this observation owns the same continuation across awaits.
  const ownedCursor = cursor ? { direction: cursor.direction, boundary: { ...cursor.boundary } } : undefined;
  const forward = ownedCursor?.direction !== 'previous';
  const continuation = ownedCursor ? forward ? followingKey(ownedCursor.boundary) : precedingKey(ownedCursor.boundary) : sql`true`;
  const shown = ascending ? sql`created_at ASC, id ASC` : sql`rank ASC, created_at DESC, id DESC`;
  const order = forward ? shown : ascending ? sql`created_at DESC, id DESC` : sql`rank DESC, created_at ASC, id ASC`;
  // The key the counts are taken around: the page's first in the order it is shown (a page read backwards is shown reversed), or the
  // cursor's for an empty page, or none. Before and after it as `precedingKey` and `followingKey` say, with the key's own columns.
  const cursorKey = ownedCursor ? sql`UNION ALL SELECT ${ownedCursor.boundary.rank}::int, ${ownedCursor.boundary.createdAt}::timestamptz, ${ownedCursor.boundary.id}::uuid
      WHERE NOT EXISTS (SELECT 1 FROM page)` : sql``;
  const prior = ascending ? sql`(s.created_at, s.id) < (k.created_at, k.id)` : sql`s.rank < k.rank OR (s.rank = k.rank AND (s.created_at, s.id) > (k.created_at, k.id))`;
  const later = ascending ? sql`(s.created_at, s.id) > (k.created_at, k.id)` : sql`s.rank > k.rank OR (s.rank = k.rank AND (s.created_at, s.id) < (k.created_at, k.id))`;
  const found = await run<{ total: string; prior: string; later: string; kind: Kind | null; id: string | null; rank: number | null; createdAt: string | null }>(sql`WITH selected AS (${selected}),
    page AS (SELECT kind, id, rank, created_at, row_number() OVER (ORDER BY ${order}) AS n FROM selected WHERE (${continuation}) ORDER BY ${order} LIMIT ${limit}),
    k AS ((SELECT rank, created_at, id FROM page ORDER BY ${shown} LIMIT 1) ${cursorKey}),
    counted AS (SELECT count(*)::text AS total, count(*) FILTER (WHERE ${prior})::text AS prior, count(*) FILTER (WHERE ${later})::text AS later
      FROM selected s LEFT JOIN k ON true)
    SELECT c.total, c.prior, c.later, p.kind, p.id, p.rank, to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
    FROM counted c LEFT JOIN page p ON true ORDER BY p.n`);
  const facts = found.rows[0];
  if (!facts) throw new Error('Missing native work count observation');
  const items = found.rows.flatMap((row) => row.id === null ? [] : [{ kind: row.kind!, id: row.id, rank: Number(row.rank), createdAt: row.createdAt! }]);
  if (!forward) items.reverse();
  const total = safeCount(facts.total), priorCount = safeCount(facts.prior), laterCount = safeCount(facts.later);
  if (!ownedCursor && !items.length && total !== 0) throw new Error('Native work key/count observations differ');
  const before = items.length ? priorCount : ownedCursor?.direction === 'next' ? total : 0;
  if (before + items.length > total) throw new Error('Native work key/count observations differ');
  return { items, total, before,
    hasBefore: items.length ? before > 0 : ownedCursor?.direction === 'next' && priorCount > 0,
    hasAfter: items.length ? before + items.length < total : ownedCursor?.direction === 'previous' && laterCount > 0 };
}


/**
 * For a chooser with text in a sealed workspace: the ids whose opened title contains it (case-insensitive), from the workspace's
 * in-memory search index (F-030 S2b), else undefined. `unavailable` when the workspace is too large for the index.
 */
async function sealedMatches(db: DbExecutor, projectId: string, selection: NativeWorkViewSelector): Promise<{ ids: string[] } | { unavailable: true } | undefined> {
  if (selection.purpose !== 'choices' || !selection.q) return undefined;
  const [project] = (await db.execute<{ workspace_id: string }>(sql`SELECT workspace_id FROM projects WHERE id = ${projectId}::uuid`)).rows;
  if (!project) return undefined;
  const kind = selection.choice === 'accepted_decisions' || (selection.choice === 'doc_refs' && selection.kind === 'decision') ? 'decision' : 'work';
  return (await sealedSearchRows(db).titleMatches(project.workspace_id, projectId, kind, selection.q)) ?? undefined;
}

/** Caller supplies its read-only REPEATABLE READ executor AFTER central access/selector validation. */
export function nativeWorkReadKeys(db: DbExecutor) {
  return {
    view: async (projectId: string, actor: PrincipalRef, selection: NativeWorkViewSelector, limit: number, cursor?: WorkReadCursor): Promise<NativeWorkKeyPage> => {
      // Snapshot every input before the first await, as nativeReadKeyWindow does: a caller may mutate them meanwhile.
      const owned = { actor: { ...actor }, selection: { ...selection }, cursor: cursor ? { ...cursor, boundary: { ...cursor.boundary } } : undefined };
      const matching = await sealedMatches(db, projectId, owned.selection);
      const unavailable = !!matching && 'unavailable' in matching;
      const page = await nativeReadKeyWindow<WorkObjectType>(db, nativeWorkViewKeySource(projectId, owned.actor, owned.selection, matching ? ('ids' in matching ? matching.ids : []) : undefined), limit, owned.cursor);
      return unavailable ? { ...page, searchUnavailable: true as const } : page;
    },
  };
}
