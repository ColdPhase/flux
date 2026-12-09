-- A task can have several owners: everyone who is to do it (C-76, #1669; founder decision, Hubert, 2026-11-22). One rule: `owner`
-- becomes owners, zero or more people or agents of the space in the order they were added, and every owner has the rights and gets the
-- notices one owner had. The task's two owner columns become one row each in `project_work_owners`.
--
-- - A row names exactly one person (`user_id`) or one agent (`agent_id`), with the same foreign keys the two columns had (no action on
--   delete: a person who left keeps their tasks, and a deleted agent's tasks are handed back before it goes). A person or an agent owns a
--   task at most once. `position` is the order they were added; removing an owner leaves a gap, never a renumbering.
-- - The rows go with their task (the foreign key cascades, so a removed task or space takes them). Every change of owners also writes the
--   task row (its version), so the "reverted task is read only" guard still refuses one on a task whose creation was undone.
-- - The creation baseline (#238) no longer holds the owner: changing owners changes the task's version, which Undo of a creation already
--   compares. A plain task's stored baseline loses its two owner keys; a sealed one (an encrypted space) is ciphertext the database cannot
--   open, and the application compares only the keys it writes.
-- - A task's history kept an owner change as `{from, to}`; it becomes `{added: [to], removed: [from]}` (each list empty for nobody), with
--   its automation kept. A sealed line cannot be opened here: its reader reads an earlier line's `from` and `to` the same way.
-- - The events of a task that named one person (`assignedTo`, `resumedFor`) name a list of them, with the same id.
-- - A task proposal still waiting for its owner's OK names `owners` in the call Approve repeats, with its fingerprint computed again.
--
-- v0.2.2 data (and v0.2.1, v0.2.0): every task with an owner keeps it as its only owner (position 0); a task with none has no row.
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.project_work_owners (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    work_id uuid NOT NULL,
    "position" integer NOT NULL,
    user_id text,
    agent_id uuid,
    CONSTRAINT project_work_owners_pkey PRIMARY KEY (work_id, "position"),
    CONSTRAINT project_work_owners_work_fkey FOREIGN KEY (workspace_id, project_id, work_id)
      REFERENCES public.project_work_items(workspace_id, project_id, id) ON DELETE CASCADE,
    CONSTRAINT project_work_owners_user_fkey FOREIGN KEY (user_id) REFERENCES public.auth_users(id),
    CONSTRAINT project_work_owners_agent_fkey FOREIGN KEY (agent_id) REFERENCES public.agents(id),
    CONSTRAINT project_work_owners_one CHECK (num_nonnulls(user_id, agent_id) = 1),
    CONSTRAINT project_work_owners_position_check CHECK ("position" >= 0)
);
CREATE UNIQUE INDEX project_work_owners_user_idx ON public.project_work_owners (work_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX project_work_owners_agent_idx ON public.project_work_owners (work_id, agent_id) WHERE agent_id IS NOT NULL;
-- My tasks and Mine: a person's tasks in a company, and the tasks their agents hold.
CREATE INDEX project_work_owners_person_idx ON public.project_work_owners (workspace_id, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX project_work_owners_held_idx ON public.project_work_owners (agent_id) WHERE agent_id IS NOT NULL;

INSERT INTO public.project_work_owners (workspace_id, project_id, work_id, "position", user_id, agent_id)
  SELECT workspace_id, project_id, id, 0, owner_user_id, owner_agent_id FROM public.project_work_items
  WHERE owner_user_id IS NOT NULL OR owner_agent_id IS NOT NULL;

-- The creation baseline of a plain task, without the owner (an immutable column: its guard is off for this one statement).
ALTER TABLE public.project_work_items DISABLE TRIGGER task_creation_history_guard;
UPDATE public.project_work_items SET creation_baseline = creation_baseline - 'ownerUserId' - 'ownerAgentId'
  WHERE jsonb_typeof(creation_baseline) = 'object' AND NOT creation_baseline ? '$sealed'
    AND (creation_baseline ? 'ownerUserId' OR creation_baseline ? 'ownerAgentId');
ALTER TABLE public.project_work_items ENABLE TRIGGER task_creation_history_guard;

-- A plain history line of an owner change: who it added and who it removed.
UPDATE public.project_task_activity SET detail = jsonb_strip_nulls(jsonb_build_object(
    'added', CASE WHEN detail->'to' IS NULL OR detail->'to' = 'null'::jsonb THEN '[]'::jsonb ELSE jsonb_build_array(detail->'to') END,
    'removed', CASE WHEN detail->'from' IS NULL OR detail->'from' = 'null'::jsonb THEN '[]'::jsonb ELSE jsonb_build_array(detail->'from') END,
    'automation', detail->'automation'))
  WHERE kind = 'owner' AND NOT detail ? '$sealed' AND NOT detail ? 'added';

-- A task's events named the one person it was given to (`assignedTo`) or who could continue it (`resumedFor`); each names a list now, as a
-- change can give it to several. The same user ids, in a list: the guard of a sealed space's event data is off for this one statement, as
-- it would read again every id of an event whose person has since been erased.
ALTER TABLE public.events DISABLE TRIGGER a_sealed_event_data;
UPDATE public.events SET data = data
    || CASE WHEN jsonb_typeof(data->'assignedTo') = 'string' THEN jsonb_build_object('assignedTo', jsonb_build_array(data->'assignedTo')) ELSE '{}'::jsonb END
    || CASE WHEN jsonb_typeof(data->'resumedFor') = 'string' THEN jsonb_build_object('resumedFor', jsonb_build_array(data->'resumedFor')) ELSE '{}'::jsonb END
  WHERE kind IN ('project.work_created.v1', 'project.work_updated.v1')
    AND (jsonb_typeof(data->'assignedTo') = 'string' OR jsonb_typeof(data->'resumedFor') = 'string');
ALTER TABLE public.events ENABLE TRIGGER a_sealed_event_data;

-- A task an agent or a local app proposed and that still waits for its owner's OK holds the call Approve repeats, and v0.2.2 wrote the
-- one person it was for as `args.task.owner` (their id). The call names `owners` now, a one-item list with that id, so Edit and Approve
-- work on it after the upgrade. Approve compares the call's fingerprint (`assistantCallFingerprint`: sha256 of the JSON of its tool and
-- arguments, every object's keys sorted), so that is computed again for the call as it now reads. Decided changes keep the call they made.
-- (assistant_changes is AI data, which an encrypted space never holds, so every call here is plain.)
CREATE FUNCTION public.flux_0121_call_json(doc jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN CASE jsonb_typeof(doc)
    WHEN 'object' THEN '{' || coalesce((SELECT string_agg(to_json(e.key)::text || ':' || public.flux_0121_call_json(e.value), ','
      ORDER BY lower(e.key) COLLATE "C", e.key COLLATE "C") FROM jsonb_each(doc) AS e), '') || '}'
    WHEN 'array' THEN '[' || coalesce((SELECT string_agg(public.flux_0121_call_json(a.value), ',' ORDER BY a.n)
      FROM jsonb_array_elements(doc) WITH ORDINALITY AS a(value, n)), '') || ']'
    ELSE doc::text END;
END $$;
UPDATE public.assistant_changes AS c SET prepared_command = n.command,
    fingerprint = encode(sha256(convert_to(public.flux_0121_call_json(jsonb_build_object('tool', n.command->'tool', 'args', n.command->'args')), 'UTF8')), 'hex')
  FROM (SELECT id, jsonb_set(prepared_command #- '{args,task,owner}', '{args,task,owners}',
          CASE WHEN jsonb_typeof(prepared_command #> '{args,task,owner}') = 'string' THEN jsonb_build_array(prepared_command #> '{args,task,owner}')
            ELSE '[]'::jsonb END) AS command
        FROM public.assistant_changes
        WHERE state = 'waiting' AND tool = 'flux_create_task' AND jsonb_typeof(prepared_command #> '{args,task}') = 'object'
          AND prepared_command #> '{args,task}' ? 'owner') AS n
  WHERE c.id = n.id;
DROP FUNCTION public.flux_0121_call_json(jsonb);

-- The guard of a task whose creation was undone, without the two columns that go.
CREATE OR REPLACE FUNCTION public.flux_guard_task_creation_history() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.creation_baseline_version IS NOT NULL AND
    (NEW.creation_baseline_version IS DISTINCT FROM OLD.creation_baseline_version OR NEW.creation_baseline IS DISTINCT FROM OLD.creation_baseline OR NEW.creation_origin IS DISTINCT FROM OLD.creation_origin) THEN
    RAISE EXCEPTION 'immutable task creation baseline' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.first_persisted_use_at IS NOT NULL AND NEW.first_persisted_use_at IS DISTINCT FROM OLD.first_persisted_use_at THEN
    RAISE EXCEPTION 'immutable first task use' USING ERRCODE = 'check_violation';
  END IF;
  -- Every column this migration knows; a later migration's own new column can still be backfilled. Owners live in their own rows, and a
  -- change of them writes the version here.
  IF OLD.creation_reverted_at IS NOT NULL AND (ROW(NEW.id, NEW.workspace_id, NEW.project_id, NEW.title, NEW.outcome, NEW.status, NEW.blocker,
      NEW.created_by_kind, NEW.created_by_id,
      NEW.client_command_id, NEW.request_fingerprint, NEW.criteria, NEW.version, NEW.created_at, NEW.updated_at,
      NEW.creation_origin, NEW.creation_baseline, NEW.creation_baseline_version, NEW.first_persisted_use_at,
      NEW.creation_reverted_at, NEW.creation_reverted_by_kind, NEW.creation_reverted_by_id, NEW.creation_reversion_notice_id)
    IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.project_id, OLD.title, OLD.outcome, OLD.status, OLD.blocker,
      OLD.created_by_kind, OLD.created_by_id,
      OLD.client_command_id, OLD.request_fingerprint, OLD.criteria, OLD.version, OLD.created_at, OLD.updated_at,
      OLD.creation_origin, OLD.creation_baseline, OLD.creation_baseline_version, OLD.first_persisted_use_at,
      OLD.creation_reverted_at, OLD.creation_reverted_by_kind, OLD.creation_reverted_by_id, OLD.creation_reversion_notice_id)) THEN
    RAISE EXCEPTION 'reverted task is read only' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP INDEX public.project_work_items_owner_idx;
ALTER TABLE public.project_work_items DROP CONSTRAINT project_work_items_check1;
ALTER TABLE public.project_work_items DROP COLUMN owner_user_id, DROP COLUMN owner_agent_id;
