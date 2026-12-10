/**
 * The property rows a task's panel draws under its title, top to bottom: the one list of message keys `WorkDetails` takes its row names from and
 * the panel's skeleton counts its quiet rows by, so a row added here is a row waiting for its reads drew too (#863 rule 6: nothing
 * jumps when the content takes the skeleton's place). It holds no imports, because the skeleton is in the eager bundle. A row only some tasks have
 * ("Part of", a subtask's) is not here: the skeleton draws the rows every task has, and "From" while the task's links are still being read.
 */
export const TASK_ROWS = {
  status: 'task.row.status',
  owners: 'task.row.owners',
  priority: 'task.row.priority',
  labels: 'task.row.labels',
  from: 'task.row.from',
  due: 'task.row.due',
  remind: 'task.row.remind',
} as const;

export const TASK_ROW_KEYS = Object.keys(TASK_ROWS) as (keyof typeof TASK_ROWS)[];
