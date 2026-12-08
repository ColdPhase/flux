// A task's owners (#1669) in SQL, for tests that read task rows directly; no pool of its own, so a test with its own database can use it.
/** Columns of a SELECT on `project_work_items`: the ids of the people and of the agents among each task's owners, each in order. */
export const OWNER_ID_COLUMNS = 'ARRAY(SELECT o.user_id FROM project_work_owners o WHERE o.work_id = project_work_items.id AND o.user_id IS NOT NULL ORDER BY o."position") AS owner_user_ids, '
  + 'ARRAY(SELECT o.agent_id::text FROM project_work_owners o WHERE o.work_id = project_work_items.id AND o.agent_id IS NOT NULL ORDER BY o."position") AS owner_agent_ids';
