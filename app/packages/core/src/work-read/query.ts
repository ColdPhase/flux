import { isTaskPriority, NO_OWNER_FILTER, TASK_DUE_FILTERS, WORK_GROUPS, WORK_READ_LIMITS, type LinkRole, type TaskDueFilter, type TaskPriority, type WorkGroup, type WorkObjectType } from '@flux/contracts';
import { InvalidInputError } from '../access/errors.js';

/** Normalized read selectors owned by core; transport CSV/query strings never reach SQL. */
export type WorkViewSelection =
  | { purpose: 'tasks'; group: 'all' | WorkGroup; mine: boolean; workOnly?: boolean } & WorkFilters
  | { purpose: 'choices'; choice: 'accepted_decisions'; q: string }
  | { purpose: 'choices'; choice: 'open_work'; q: string; selected?: string }
  | { purpose: 'choices'; choice: 'doc_refs'; q: string; kind: WorkObjectType };
/** The tasks a filter keeps (C-89, C-93): a task matches one entry of each list given. `people` entries are `human:<id>`, `agent:<id>` or `none`. */
export interface WorkFilters { priorities?: TaskPriority[]; labelIds?: string[]; people?: string[]; due?: TaskDueFilter[]; today?: string }
export interface WorkReadWindow { limit: number; cursor?: string }
export interface WorkViewRead extends WorkReadWindow { selection: WorkViewSelection }
export type WorkAssociationSelection = { relation: 'source' | 'any' } & ({ messageIds: string[] } | { conversationId: string });
export interface WorkAssociationRead extends WorkReadWindow { selection: WorkAssociationSelection; edgeCursor?: string; sourceCursor?: string }
export interface WorkReadObject { kind: WorkObjectType; id: string }
export interface WorkRelationRead extends WorkReadWindow { selection: { objects: WorkReadObject[]; role?: LinkRole } }

export const workReadInvalid = (message: string): never => { throw new InvalidInputError(message, 'INVALID_WORK_READ'); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS: readonly WorkObjectType[] = ['work', 'decision'];
const ROLES: readonly LinkRole[] = ['source', 'affects', 'related', 'mentions', 'part_of'];

export function workReadId(value: string | null | undefined): string {
  if (!value || !UUID.test(value)) return workReadInvalid('A native UUID is required');
  return value.toLowerCase();
}
export function workReadKind(value: string | null | undefined): WorkObjectType {
  if (!KINDS.includes(value as WorkObjectType)) return workReadInvalid('A native work or decision kind is required');
  return value as WorkObjectType;
}

function closed(query: URLSearchParams, allowed: readonly string[]) {
  for (const key of query.keys()) {
    if (!allowed.includes(key)) workReadInvalid(`Unsupported read field: ${key}`);
    if (query.getAll(key).length !== 1) workReadInvalid(`Read field must appear once: ${key}`);
  }
}
const optionalId = (query: URLSearchParams, key: string) => query.has(key) ? workReadId(query.get(key)) : undefined;
function cursor(query: URLSearchParams, key = 'cursor'): string | undefined {
  if (!query.has(key)) return undefined;
  const value = query.get(key)!;
  if (!value || value.length > WORK_READ_LIMITS.cursor || !/^[A-Za-z0-9_-]+$/.test(value)) return workReadInvalid('Invalid read continuation');
  return value;
}
function window(query: URLSearchParams): WorkReadWindow {
  const raw = query.get('limit');
  const limit = raw === null ? WORK_READ_LIMITS.defaultPage : /^[1-9][0-9]{0,2}$/.test(raw) ? Number(raw) : 0;
  if (limit < 1 || limit > WORK_READ_LIMITS.page) return workReadInvalid('Read limit must be 1–100');
  return { limit, ...(query.has('cursor') ? { cursor: cursor(query) } : {}) };
}
function search(query: URLSearchParams) {
  const value = (query.get('q') ?? '').trim();
  if (value.length > WORK_READ_LIMITS.query || value.includes('\0')) return workReadInvalid('Title search must be at most 200 characters without NUL');
  return value;
}
function list(query: URLSearchParams, key: string, maximum: number) {
  const raw = query.get(key);
  if (!raw) return workReadInvalid(`A nonempty ${key} selector is required`);
  const values = raw.split(',');
  if (values.length > maximum) return workReadInvalid(`Too many ${key} entries`);
  return values.map((value) => value.trim());
}

/** A list filter: absent is no filter; present it is 1..max distinct known entries. */
function filterList<T extends string>(query: URLSearchParams, key: string, maximum: number, known: (value: string) => value is T): T[] | undefined {
  if (!query.has(key)) return undefined;
  const values = [...new Set(list(query, key, maximum))].sort();
  if (!values.every(known)) return workReadInvalid(`Unknown ${key} entry`);
  return values;
}
function isDay(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
}

export function assertEmptyWorkReadQuery(query: URLSearchParams) { closed(query, []); }

export function parseWorkViewRead(query: URLSearchParams): WorkViewRead {
  const purpose = query.get('purpose') ?? 'tasks';
  if (purpose === 'tasks') {
    closed(query, ['purpose', 'group', 'mine', 'kinds', 'priority', 'labelIds', 'people', 'due', 'today', 'limit', 'cursor']);
    const group = query.get('group') ?? 'all';
    if (group !== 'all' && !WORK_GROUPS.includes(group as WorkGroup)) return workReadInvalid('Unknown Tasks group');
    const mine = query.get('mine') ?? 'false';
    if (mine !== 'true' && mine !== 'false') return workReadInvalid('mine must be true or false');
    const kinds = query.get('kinds');
    if (kinds !== null && kinds !== 'work') return workReadInvalid('kinds must be work');
    // C-89, C-93: the tasks a filter keeps (#1693, #1694, #1696). Decisions have none of these, so a filter lists tasks only.
    const priorities = filterList(query, 'priority', 4, (value): value is TaskPriority => isTaskPriority(value));
    const labelIds = filterList(query, 'labelIds', 10, (value): value is string => UUID.test(value));
    const people = filterList(query, 'people', 20, (value): value is string => value === NO_OWNER_FILTER || /^(human|agent):[A-Za-z0-9_-]{1,64}$/.test(value));
    const due = filterList(query, 'due', TASK_DUE_FILTERS.length, (value): value is TaskDueFilter => (TASK_DUE_FILTERS as readonly string[]).includes(value));
    const today = query.get('today');
    if (due && (today === null || !isDay(today))) return workReadInvalid('due needs today as YYYY-MM-DD');
    if (!due && today !== null) return workReadInvalid('today is read only with due');
    const filters: WorkFilters = { ...(priorities ? { priorities } : {}), ...(labelIds ? { labelIds: labelIds.map((id) => id.toLowerCase()) } : {}),
      ...(people ? { people } : {}), ...(due ? { due, today: today! } : {}) };
    return { ...window(query), selection: { purpose, group: group as 'all' | WorkGroup, mine: mine === 'true', ...(kinds === 'work' || Object.keys(filters).length ? { workOnly: true } : {}), ...filters } };
  }
  if (purpose !== 'choices') return workReadInvalid('Unknown read purpose');
  const choice = query.get('choice');
  const base = ['purpose', 'choice', 'q', 'limit', 'cursor'];
  if (choice === 'accepted_decisions') {
    closed(query, base);
    return { ...window(query), selection: { purpose, choice, q: search(query) } };
  }
  if (choice === 'open_work') {
    closed(query, [...base, 'selected']);
    return { ...window(query), selection: { purpose, choice, q: search(query), ...(query.has('selected') ? { selected: optionalId(query, 'selected') } : {}) } };
  }
  if (choice === 'doc_refs') {
    closed(query, [...base, 'kind']);
    return { ...window(query), selection: { purpose, choice, q: search(query), kind: workReadKind(query.get('kind')) } };
  }
  return workReadInvalid('Unknown choice selector');
}

export function parseWorkAssociationRead(query: URLSearchParams): WorkAssociationRead {
  const messages = query.has('messageIds');
  const conversation = query.has('conversationId');
  if (messages === conversation) return workReadInvalid('Choose exactly one message or conversation selector');
  closed(query, ['limit', 'cursor', 'edgeCursor', 'relation', ...(messages ? ['messageIds'] : ['conversationId', 'sourceCursor'])]);
  const relation = query.get('relation') ?? 'source';
  if (relation !== 'source' && relation !== 'any') return workReadInvalid('Unknown association meaning');
  const selection: WorkAssociationSelection = messages
    ? { relation, messageIds: [...new Set(list(query, 'messageIds', WORK_READ_LIMITS.sourceIds).map(workReadId))].sort() }
    : { relation, conversationId: workReadId(query.get('conversationId')) };
  return { ...window(query), selection, ...(query.has('edgeCursor') ? { edgeCursor: cursor(query, 'edgeCursor') } : {}),
    ...(query.has('sourceCursor') ? { sourceCursor: cursor(query, 'sourceCursor') } : {}) };
}

export function parseWorkRelationRead(query: URLSearchParams): WorkRelationRead {
  closed(query, ['limit', 'cursor', 'objects', 'role']);
  const objects = selectedObjects(query);
  const role = query.has('role') ? query.get('role') as LinkRole : undefined;
  if (role !== undefined && !ROLES.includes(role)) return workReadInvalid('Unknown native relation role');
  return { ...window(query), selection: { objects, ...(role ? { role } : {}) } };
}

function selectedObjects(query: URLSearchParams): WorkReadObject[] {
  const unique = new Map<string, WorkReadObject>();
  for (const value of list(query, 'objects', WORK_READ_LIMITS.relationObjects)) {
    const parts = value.split(':');
    if (parts.length !== 2) return workReadInvalid('Expected kind:UUID object reference');
    const ref = { kind: workReadKind(parts[0]), id: workReadId(parts[1]) };
    unique.set(`${ref.kind}:${ref.id}`, ref);
  }
  return [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, ref]) => ref);
}

export function parseWorkReferenceRead(query: URLSearchParams): WorkReadObject[] {
  closed(query, ['objects']);
  return selectedObjects(query);
}
