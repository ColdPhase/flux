import { PRIORITY_WORDS, TASK_PRIORITIES, type WorkRowProjection } from '@flux/contracts';
import { NO_OWNER } from './owners';
import type { GroupBy } from './taskFilter';

/**
 * The List grouped by Person, Due, Label or Priority (C-93, #1696). A task with several owners is under each owner; "No owner" is its own group. A task with
 * several labels is under each label. The groups hold the rows the List has loaded (the page), in the column's order within each group.
 */
export interface TaskGroup { id: string; title: string; items: WorkRowProjection[] }

const day = (value: string) => Date.parse(`${value}T00:00:00Z`);
/** The coming Sunday on or after `today` (a Sunday is its own): the end of "this week". */
function endOfWeek(today: string) {
  const at = new Date(day(today));
  at.setUTCDate(at.getUTCDate() + ((7 - (at.getUTCDay() || 7)) % 7));
  return at.toISOString().slice(0, 10);
}

export function groupTasks(by: Exclude<GroupBy, 'status'>, items: readonly WorkRowProjection[], meId: string, today: string): TaskGroup[] {
  const groups = new Map<string, TaskGroup>();
  const add = (id: string, title: string, item: WorkRowProjection) => {
    const group = groups.get(id) ?? { id, title, items: [] };
    group.items.push(item);
    groups.set(id, group);
  };
  const week = endOfWeek(today);
  for (const item of items) {
    if (by === 'priority') add(item.priority, PRIORITY_WORDS[item.priority], item);
    else if (by === 'due') {
      const due = item.dueOn;
      if (!due) add('9none', 'No date', item);
      else if (due < today) { if (item.status === 'done') add('1earlier', 'Earlier', item); else add('0overdue', 'Overdue', item); }
      else if (due === today) add('2today', 'Today', item);
      else if (due <= week) add('3week', 'This week', item);
      else add('4later', 'Later', item);
    } else if (by === 'person') {
      if (!item.owners.length) add('~none', NO_OWNER, item);
      for (const owner of item.owners) add(`${owner.kind}:${owner.id}`, owner.kind === 'human' && owner.id === meId ? `${owner.name} (you)` : owner.name, item);
    } else if (!item.labels.length) add('~none', 'No label', item);
    else for (const label of item.labels) add(label.id, label.name, item);
  }
  const order = by === 'priority' ? (id: string) => TASK_PRIORITIES.indexOf(id as typeof TASK_PRIORITIES[number]).toString().padStart(2, '0')
    : (id: string, title: string) => id === '~none' ? '~' : id.startsWith(`human:${meId}`) ? '0' : by === 'due' ? id : `1${title.toLowerCase()}`;
  return [...groups.values()].sort((a, b) => order(a.id, a.title).localeCompare(order(b.id, b.title)));
}
