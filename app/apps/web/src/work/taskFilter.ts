import { t } from '../i18n';
import { NO_OWNER_FILTER, TASK_DUE_FILTERS, TASK_PRIORITIES, type ProjectWorkViewQuery, type TaskDueFilter, type TaskPriority } from '@flux/contracts';

/**
 * The Tasks tab's filters (C-93, #1696) and how the List is grouped. They live in the address: `people` (`human:<id>`, `agent:<id>` or `none`), `labels`,
 * `due` (overdue, today, week, none), `priority` and `group` (person, due, label, priority; absent is Status), each a comma-separated list. A task matches one
 * entry of each list that is given. Board and List read the same filters, on the server.
 */
export interface TaskFilter { people: string[]; labels: string[]; due: TaskDueFilter[]; priority: TaskPriority[] }
export const NO_FILTER: TaskFilter = { people: [], labels: [], due: [], priority: [] };
export const GROUP_BYS = ['status', 'person', 'due', 'label', 'priority'] as const;
export type GroupBy = (typeof GROUP_BYS)[number];
/** The words of the "Group by" choices, read where they are drawn (getters, in the language in use). */
export const GROUP_BY_WORDS: Record<GroupBy, string> = {
  get status() { return t('work.groupBy.status'); }, get person() { return t('work.groupBy.person'); }, get due() { return t('work.groupBy.due'); },
  get label() { return t('work.groupBy.label'); }, get priority() { return t('work.groupBy.priority'); },
};
export const FILTER_KEYS = ['people', 'labels', 'due', 'priority', 'group', 'q'] as const;

const list = (search: URLSearchParams, key: string) => [...new Set((search.get(key) ?? '').split(',').map((entry) => entry.trim()).filter(Boolean))];
const known = <T extends string>(entries: string[], allowed: readonly T[]) => entries.filter((entry): entry is T => (allowed as readonly string[]).includes(entry));

export function readFilter(search: URLSearchParams): TaskFilter {
  return {
    people: list(search, 'people').filter((entry) => entry === NO_OWNER_FILTER || /^(human|agent):[A-Za-z0-9_-]{1,64}$/.test(entry)).slice(0, 20),
    labels: list(search, 'labels').filter((entry) => /^[0-9a-f-]{36}$/i.test(entry)).slice(0, 10),
    due: known(list(search, 'due'), TASK_DUE_FILTERS), priority: known(list(search, 'priority'), TASK_PRIORITIES),
  };
}
export const readGroup = (search: URLSearchParams): GroupBy => known([search.get('group') ?? ''], GROUP_BYS)[0] ?? 'status';

/** Writes the filters into `params` (the address), leaving every other parameter. An empty list is no parameter. */
export function writeFilter(params: URLSearchParams, filter: TaskFilter, group: GroupBy) {
  for (const [key, value] of [['people', filter.people], ['labels', filter.labels], ['due', filter.due], ['priority', filter.priority]] as const) {
    if (value.length) params.set(key, value.join(',')); else params.delete(key);
  }
  if (group !== 'status') params.set('group', group); else params.delete('group');
}

export const filterCount = (filter: TaskFilter) => filter.people.length + filter.labels.length + filter.due.length + filter.priority.length;
export const isFiltered = (filter: TaskFilter) => filterCount(filter) > 0;
export const sameFilter = (a: TaskFilter, b: TaskFilter) => JSON.stringify(a) === JSON.stringify(b);

/** The reader's own calendar day, which "Overdue", "Today" and "This week" are read against. */
export function localDay(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** The read's address fields for a filter (`due` also carries the reader's day). */
export function filterQuery(filter: TaskFilter): Pick<ProjectWorkViewQuery & { purpose?: 'tasks' }, 'people' | 'labelIds' | 'due' | 'today' | 'priority'> {
  return {
    ...(filter.people.length ? { people: filter.people.join(',') } : {}), ...(filter.labels.length ? { labelIds: filter.labels.join(',') } : {}),
    ...(filter.due.length ? { due: filter.due.join(','), today: localDay() } : {}), ...(filter.priority.length ? { priority: filter.priority.join(',') } : {}),
  };
}

/** One entry on or off in a list, keeping the others. */
export const toggled = <T extends string>(entries: readonly T[], entry: T): T[] => entries.includes(entry) ? entries.filter((one) => one !== entry) : [...entries, entry];
