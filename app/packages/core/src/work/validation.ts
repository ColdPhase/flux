import { normalizeRepeat, type TaskRepeat, CHECKLIST_LIMITS, isLabelColour, isTaskPriority, LABEL_COLOURS, LABEL_LIMITS, TASK_PRIORITIES, WORK_LIMITS, WORK_STATUSES, type LabelColour, type ObjectRef, type PageQuery, type PrincipalRef, type TaskPlanIntent, type TaskPriority, type WorkObjectType, type WorkStatus } from '@flux/contracts';
import { InvalidInputError, PreconditionRequiredError } from '../access/errors.js';
import type { PageWindow } from './ports.js';

// Input rules shared by every entry point of the work use cases (#101). Pure functions.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_TYPES: readonly WorkObjectType[] = ['work', 'decision'];
export const SOURCE_TYPES: readonly ObjectRef['type'][] = ['message', 'material'];
/** Anything in the project a new link can reach: sources, work objects and docs (#112). Thoughts and maps were removed with C-75. */
export const ANY_TYPES: readonly ObjectRef['type'][] = [...SOURCE_TYPES, ...OBJECT_TYPES, 'doc'];

export function isId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function id(value: unknown, label: string): string {
  if (!isId(value)) throw new InvalidInputError(`${label} must be a UUID`);
  return value.toLowerCase();
}

export function title(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > WORK_LIMITS.title) throw new InvalidInputError(`title must be 1–${WORK_LIMITS.title} characters`);
  return trimmed;
}

export function text(value: unknown, label: string, maximum: number): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > maximum) throw new InvalidInputError(`${label} must be at most ${maximum} characters`);
  return value.trim();
}

/** The one optional line at Done (#868): one line, at most `WORK_LIMITS.cameOfIt` characters; empty or null is none. */
export function cameOfIt(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw new InvalidInputError('cameOfIt must be text or null');
  // Split on line breaks and trim each part: no pattern that backtracks over runs of spaces.
  const line = value.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).join(' ');
  if (line.length > WORK_LIMITS.cameOfIt) throw new InvalidInputError(`cameOfIt must be at most ${WORK_LIMITS.cameOfIt} characters`);
  return line || null;
}

/** A decision or a task a blocked task waits for (#868); null clears it. */
export function waitingOn(value: unknown): { kind: 'decision' | 'task'; id: string } | null {
  if (value === null) return null;
  const given = value as { kind?: unknown; id?: unknown } | undefined;
  if (!given || typeof given !== 'object' || (given.kind !== 'decision' && given.kind !== 'task')) throw new InvalidInputError('waitingOn must be a decision or a task: { kind, id }');
  return { kind: given.kind, id: id(given.id, 'waitingOn.id') };
}

export function status(value: unknown): WorkStatus {
  if (typeof value !== 'string' || !(WORK_STATUSES as readonly string[]).includes(value))
    throw new InvalidInputError(`status must be one of ${WORK_STATUSES.join(', ')}`);
  return value as WorkStatus;
}

/** A person or an agent named by a command (`field`: what the error calls it), or null for nobody. */
export function principal(value: unknown, field: string): PrincipalRef | null {
  if (value === null) return null;
  const ref = value as { kind?: unknown; id?: unknown } | undefined;
  if (!ref || typeof ref !== 'object' || (ref.kind !== 'human' && ref.kind !== 'agent') || typeof ref.id !== 'string' || !ref.id)
    throw new InvalidInputError(`${field} must be null or { kind: "human" | "agent", id }`);
  if (ref.kind === 'agent' && !isId(ref.id)) throw new InvalidInputError(`${field}.id must be an agent id`);
  return { kind: ref.kind, id: ref.kind === 'agent' ? ref.id.toLowerCase() : ref.id };
}

/** A task's owners (#1669): at most `WORK_LIMITS.owners` distinct people and agents, in the order given. */
export function owners(value: unknown): PrincipalRef[] {
  if (!Array.isArray(value) || value.length > WORK_LIMITS.owners)
    throw new InvalidInputError(`owners must be a list of at most ${WORK_LIMITS.owners} people and agents`);
  const list = value.map((item, index) => {
    const ref = principal(item, `owners[${index}]`);
    if (!ref) throw new InvalidInputError(`owners[${index}] must be { kind: "human" | "agent", id }`);
    return ref;
  });
  if (new Set(list.map((ref) => `${ref.kind}:${ref.id}`)).size !== list.length) throw new InvalidInputError('owners must name each person or agent once');
  return list;
}

/**
 * A due date (#488): a real calendar day as `YYYY-MM-DD` in the years 1970-9999, with no time zone and no time, or null
 * for none. "2026-02-31", "2026-2-3", a timestamp or an empty string is refused rather than adjusted.
 */
export function dueOn(value: unknown): string | null {
  if (value === null) return null;
  const refused = () => new InvalidInputError('dueOn must be a calendar date as YYYY-MM-DD from 1970 to 9999, or null');
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw refused();
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10));
  if (year < 1970 || year > 9999) throw refused();
  // Date.UTC rolls an impossible day into the next month; a real date comes back unchanged.
  const real = new Date(Date.UTC(year, month - 1, day));
  if (real.getUTCFullYear() !== year || real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day) throw refused();
  return value;
}

export function ref(value: unknown, allowed: readonly ObjectRef['type'][], label: string): ObjectRef {
  const raw = value as { type?: unknown; id?: unknown; version?: unknown } | undefined;
  if (!raw || typeof raw !== 'object' || typeof raw.type !== 'string' || !allowed.includes(raw.type as ObjectRef['type']))
    throw new InvalidInputError(`${label} must reference one of ${allowed.join(', ')}`);
  const refId = id(raw.id, `${label}.id`);
  if (raw.type === 'material') {
    if (typeof raw.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 1)
      throw new InvalidInputError(`${label}.version must pin a material version`);
    return { type: 'material', id: refId, version: raw.version };
  }
  if (raw.version !== undefined) throw new InvalidInputError(`${label}.version applies to materials only`);
  return { type: raw.type as Exclude<ObjectRef['type'], 'material'>, id: refId };
}

export function refKey(value: ObjectRef): string {
  return value.type === 'material' ? `material:${value.id}:${value.version}` : `${value.type}:${value.id}`;
}

export function refs(value: unknown, allowed: readonly ObjectRef['type'][], label: string): ObjectRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > WORK_LIMITS.links) throw new InvalidInputError(`${label} must be a list of at most ${WORK_LIMITS.links} references`);
  const unique = new Map<string, ObjectRef>();
  value.forEach((item, index) => { const parsed = ref(item, allowed, `${label}[${index}]`); unique.set(refKey(parsed), parsed); });
  return [...unique.values()];
}

export function ids(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > WORK_LIMITS.links) throw new InvalidInputError(`${label} must be a list of at most ${WORK_LIMITS.links} ids`);
  return [...new Set(value.map((item, index) => id(item, `${label}[${index}]`)))];
}

/**
 * The words of a new task's checklist (#1692, C-89): at most 20 items, each trimmed to 1-1,000 characters, in the order given. Items need not
 * be distinct. More than 20 is refused, never truncated.
 */
export function checklist(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > CHECKLIST_LIMITS.items) throw new InvalidInputError(`checklist must be a list of at most ${CHECKLIST_LIMITS.items} items`);
  return value.map((item, index) => checklistText(item, `checklist[${index}]`));
}

/** One checklist item's words: trimmed, 1-1,000 characters. */
export function checklistText(value: unknown, label = 'text'): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > CHECKLIST_LIMITS.text) throw new InvalidInputError(`${label} must be 1–${CHECKLIST_LIMITS.text} characters`);
  return text;
}

/** How a task repeats (#1698, C-94): `null` for never, else a rule of a day, week (with its weekdays) or month (with its day of the month) count of 1 to 99. */
export function repeatRule(value: unknown): TaskRepeat | null {
  if (value === null) return null;
  const rule = normalizeRepeat(value);
  if (!rule) throw new InvalidInputError('repeat must be null or { unit: "day" | "week" | "month", every: 1-99, weekdays: [1-7] for a week, monthDay: 1-31 for a month }', 'INVALID_REPEAT');
  return rule;
}

/** A task's priority (#1693, C-89). */
export function priority(value: unknown): TaskPriority {
  if (!isTaskPriority(value)) throw new InvalidInputError(`priority must be one of ${TASK_PRIORITIES.join(', ')}`);
  return value;
}

/** The labels of a task (#1694, C-89): at most 10 distinct ids of the space's labels, in the order given. */
export function labelIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > LABEL_LIMITS.perTask) throw new InvalidInputError(`labelIds must be a list of at most ${LABEL_LIMITS.perTask} label ids`);
  return [...new Set(value.map((item, index) => id(item, `labelIds[${index}]`)))];
}

/** A label's name (#1694): trimmed, 1-40 characters on one line. */
export function labelName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > LABEL_LIMITS.name || /[\r\n]/.test(name)) throw new InvalidInputError(`name must be 1–${LABEL_LIMITS.name} characters on one line`);
  return name;
}

/** A label's colour (#1694): one of the seven. */
export function labelColour(value: unknown): LabelColour {
  if (!isLabelColour(value)) throw new InvalidInputError(`colour must be one of ${LABEL_COLOURS.join(', ')}`);
  return value;
}

/** Prerequisite task ids (#152): at most 50 distinct UUIDs, lowercase and ascending. */
export function dependencyIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > WORK_LIMITS.dependencies) throw new InvalidInputError(`dependencyIds must be a list of at most ${WORK_LIMITS.dependencies} task ids`);
  return [...new Set(value.map((item, index) => id(item, `dependencyIds[${index}]`)))].sort();
}

/** The plan revision a task is created for (#152): a material, its exact version and a trimmed key. */
export function planIntent(value: unknown): TaskPlanIntent | null {
  if (value === undefined || value === null) return null;
  const raw = value as { materialId?: unknown; version?: unknown; intentKey?: unknown };
  const keys = typeof value === 'object' ? Object.keys(value) : [];
  if (typeof value !== 'object' || Array.isArray(value) || keys.some((key) => !['materialId', 'version', 'intentKey'].includes(key)))
    throw new InvalidInputError('planIntent must be null or { materialId, version, intentKey }');
  const materialId = id(raw.materialId, 'planIntent.materialId');
  if (typeof raw.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 1)
    throw new InvalidInputError('planIntent.version must be a positive integer');
  const intentKey = typeof raw.intentKey === 'string' ? raw.intentKey.trim() : '';
  if (!intentKey || intentKey.length > WORK_LIMITS.intentKey) throw new InvalidInputError(`planIntent.intentKey must be 1–${WORK_LIMITS.intentKey} characters`);
  return { materialId, version: raw.version, intentKey };
}

/** The version the caller last saw, from If-Match or `expectedVersion`; required for changes. */
export function expectedVersion(value: unknown): number {
  if (value === undefined || value === null) throw new PreconditionRequiredError();
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new InvalidInputError('expectedVersion must be a positive integer');
  return value;
}

export function page(query: PageQuery = {}): PageWindow {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  const offset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new InvalidInputError('limit must be an integer from 1 to 100');
  if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) throw new InvalidInputError('offset must be an integer from 0 to 10000');
  return { limit, offset };
}

/** A placement (C-93): above or below a task of the column, or at its top or bottom. */
export function placement(value: unknown): { before: string } | { after: string } | { edge: 'top' | 'bottom' } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InvalidInputError('A place is required');
  const given = Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined);
  if (given.length !== 1) throw new InvalidInputError('Name one place: before, after or edge');
  const [[key, entry]] = given as [[string, unknown]];
  if (key === 'edge' && (entry === 'top' || entry === 'bottom')) return { edge: entry };
  if ((key === 'before' || key === 'after') && isId(entry)) return key === 'before' ? { before: entry.toLowerCase() } : { after: entry.toLowerCase() };
  throw new InvalidInputError('Name one place: before, after or edge');
}
