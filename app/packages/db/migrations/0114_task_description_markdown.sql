-- A task's description is Markdown of up to 20,000 characters, and its edits are part of the task's history (C-81; #1671).
-- No row changes: both rules only get wider, so every earlier install (v0.2.0 to v0.2.2) upgrades as it is.
--
-- - `project_work_items_outcome_check` allowed 4,000 characters while the application allowed 2,000. Now the application's limit
--   (`WORK_LIMITS.outcome`) is 20,000 and the database agrees. A sealed value (an encrypted space stores ciphertext) is still not measured.
-- - `project_task_activity.kind` gets `description`: "Kai changed the description". The entry keeps who and when, never the text, so the
--   history stays small and an encrypted space stores nothing more than before.
--
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.project_work_items DROP CONSTRAINT project_work_items_outcome_check;
ALTER TABLE public.project_work_items ADD CONSTRAINT project_work_items_outcome_check CHECK (public.flux_is_sealed(outcome) OR length(outcome) <= 20000);

ALTER TABLE public.project_task_activity DROP CONSTRAINT project_task_activity_kind_check;
ALTER TABLE public.project_task_activity ADD CONSTRAINT project_task_activity_kind_check CHECK (kind = ANY (ARRAY['status'::text, 'owner'::text, 'due'::text, 'title'::text, 'description'::text]));
