import type { NamedPrincipal } from './work.js';
import type { TaskDueFilter } from './work-read.js';

// A task's checklist, priority and labels (C-89; #1692, #1693, #1694; founder direction, Hubert, 2026-12-08).

/** `GET` the space's labels with how many tasks carry each; `POST` { name, colour } makes one (anyone who can change tasks in the space, never a guest). */
export const projectLabelsPath = (projectId: string) => `/api/v1/projects/${projectId}/labels`;
/** `PATCH` { name?, colour? } renames or recolours a label and `DELETE` removes it from every task: the space's admins (`project.manage`). */
export const labelPath = (labelId: string) => `/api/v1/labels/${labelId}`;
/** `POST` { text, id? } adds an item at the end of a task's checklist. */
export const taskChecklistPath = (workId: string) => `/api/v1/work/${workId}/checklist`;
/** `PATCH` { text?, done? } changes one item (the text, or ticked or not) and `DELETE` removes it. */
export const taskChecklistItemPath = (workId: string, itemId: string) => `${taskChecklistPath(workId)}/${itemId}`;

/**
 * `POST` places a task within its column, shared by everyone in the space (C-93, #1695): `{ before: <id> }`, `{ after: <id> }` of a task in the same column, or
 * `{ edge: 'top' | 'bottom' }`. It carries no version: two people dragging at once both land, each relative to the card they named.
 */
export const taskPlacePath = (workId: string) => `/api/v1/work/${workId}/place`;
export type PlaceTaskCommand = { before: string } | { after: string } | { edge: 'top' | 'bottom' };

/**
 * The toolbar's filters for a list of tasks (C-93, #1696): Mine, then lists of which a task matches one entry, every list given together. `people` entries are
 * `human:<id>`, `agent:<id>` or `none`; `due` is read against `today` (`YYYY-MM-DD`, the reader's own day). One reader for the Tasks tab and for agents (#1756).
 */
export interface TaskListFilters { mine?: boolean; priorities?: TaskPriority[]; labelIds?: string[]; people?: string[]; due?: TaskDueFilter[]; today?: string }

/** What a checklist, a label and a task's labels are bounded by. */
export const CHECKLIST_LIMITS = { items: 20, text: 1000 } as const;
export const LABEL_LIMITS = { name: 40, perTask: 10, perSpace: 200 } as const;

/**
 * Urgent, High, Normal and Low (#1693, C-89). Normal is what a task has until someone says otherwise and has no mark. It is a mark and a
 * filter: it never sorts a column, whose order is the person's.
 */
export const TASK_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export const DEFAULT_TASK_PRIORITY: TaskPriority = 'normal';
export const PRIORITY_WORDS: Readonly<Record<TaskPriority, string>> = { urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' };
export const isTaskPriority = (value: unknown): value is TaskPriority => typeof value === 'string' && (TASK_PRIORITIES as readonly string[]).includes(value);

/**
 * The colours of a label (#1694): the design's agent colours less Rose (an agent's), and grey for a label that needs none. Shown as a dot and
 * the name on the colour at about a tenth (design README, Agent colours).
 */
export const LABEL_COLOURS = ['teal', 'indigo', 'ochre', 'clay', 'sage', 'plum', 'grey'] as const;
export type LabelColour = (typeof LABEL_COLOURS)[number];
export const LABEL_COLOUR_WORDS: Readonly<Record<LabelColour, string>> = { teal: 'Teal', indigo: 'Indigo', ochre: 'Ochre', clay: 'Clay', sage: 'Sage', plum: 'Plum', grey: 'Grey' };
export const isLabelColour = (value: unknown): value is LabelColour => typeof value === 'string' && (LABEL_COLOURS as readonly string[]).includes(value);

/** A label as a task carries it. */
export interface TaskLabel { id: string; name: string; colour: LabelColour }
/** A label of a space, with how many of its tasks carry it. */
export interface SpaceLabel extends TaskLabel { tasks: number }
export interface SpaceLabels { labels: SpaceLabel[] }
export interface CreateLabelCommand { name: string; colour: LabelColour }
export interface UpdateLabelCommand { name?: string; colour?: LabelColour }

/**
 * A label's name as the space compares it: trimmed, whatever its case. Two labels of a space never have the same one (an encrypted space's
 * names are compared by the application, a plain space's by the database as well).
 */
export const labelKey = (name: string): string => name.trim().toLowerCase();

/** One item of a task's checklist (#1692). */
export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
  /** Who ticked it, as the task names its owner (an agent by its name); null while it is not ticked. */
  doneBy: NamedPrincipal | null;
  /** When it was ticked; null while it is not. */
  doneAt: string | null;
}
/** How far a checklist has come: ticked of all, as the card says "2/5". */
export interface ChecklistCounts { done: number; total: number }
export const checklistCounts = (items: readonly { done: boolean }[]): ChecklistCounts => ({ done: items.filter((item) => item.done).length, total: items.length });

export interface AddChecklistItemCommand {
  text: string;
  /** The item's id, chosen by the caller: a retry of the same add adds once (409 for another text under the same id). */
  id?: string;
  /** Where in the list it goes (0 is first); at the end when left out. The panel's Undo of a deleted item puts it back in its place. */
  at?: number;
}
export interface ChangeChecklistItemCommand {
  text?: string;
  /** `true` ticks the item as the caller, `false` unticks it. Ticking a ticked item changes nothing and keeps its first ticker. */
  done?: boolean;
}
