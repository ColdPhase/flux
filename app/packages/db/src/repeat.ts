import { normalizeRepeat, type TaskRepeat } from '@flux/contracts';

/**
 * A task's repeat rule as stored (C-94, migration 0125): `project_work_items.repeat`, a small jsonb object the database checks (`flux_task_repeat_valid`).
 * A value that is not a rule reads as none, so a damaged row never stops a task from being read.
 */
export function readRepeat(value: unknown): TaskRepeat | null {
  return normalizeRepeat(value);
}
