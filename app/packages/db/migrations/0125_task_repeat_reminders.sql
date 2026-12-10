-- A task can repeat, and a person can set a reminder only they see (C-94; #1698, #1697; founder direction, Hubert, 2026-12-08, accepting the tasks mockup).
--
-- 1. `project_work_items.repeat` is how a task repeats: `{"unit": "day", "every": 1}`, `{"unit": "week", "every": 2, "weekdays": [5]}` or
--    `{"unit": "month", "every": 1, "monthDay": 4}`, or null for a task that does not (every task there is: nothing is converted, v0.2.2, v0.2.1 and v0.2.0
--    tasks repeat nothing). A repeating task has a due day (`project_work_repeat_needs_due`). The rule is structure, not words, so an encrypted space keeps it
--    visible like its due day and priority.
-- 2. `project_work_items.repeats_from` names the task whose Done made this one the next of a repeating task. It is unique, so a Done sent twice or at the
--    same time makes one next task, whatever else happens: the second insert finds the first. A task that was never made so has none.
-- 3. A task's history gains the kind `repeat`.
-- 4. `task_reminders` is new and empty: a person's own reminder on a task (one for each person and task), taken by the worker's tick when it is due.
--    A deleted task or a removed account takes its reminders (the foreign keys cascade). It holds no words, only who, which task and when.
-- 5. The reason `reminder` joins the notification reasons (a fired reminder is an Inbox item and a push), and the Inbox's partial index holds it. An
--    encrypted space's reminder notice is content-free like every notice there: "Maja set a reminder in <company>", linking the task by ids.
--
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

-- 1. The rule ---------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION public.flux_task_repeat_valid(rule jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT CASE
    WHEN jsonb_typeof(rule) <> 'object' THEN false
    WHEN jsonb_typeof(rule -> 'every') IS DISTINCT FROM 'number' OR (rule ->> 'every') !~ '^[1-9][0-9]?$' THEN false
    WHEN rule ->> 'unit' = 'day' THEN (SELECT count(*) FROM jsonb_object_keys(rule)) = 2
    WHEN rule ->> 'unit' = 'month' THEN (SELECT count(*) FROM jsonb_object_keys(rule)) = 3
      AND jsonb_typeof(rule -> 'monthDay') = 'number' AND (rule ->> 'monthDay') ~ '^([1-9]|[12][0-9]|3[01])$'
    WHEN rule ->> 'unit' = 'week' THEN (SELECT count(*) FROM jsonb_object_keys(rule)) = 3
      AND jsonb_typeof(rule -> 'weekdays') = 'array' AND jsonb_array_length(rule -> 'weekdays') BETWEEN 1 AND 7
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(rule -> 'weekdays') AS day WHERE jsonb_typeof(day) <> 'number' OR (day #>> '{}') !~ '^[1-7]$')
      AND (SELECT count(DISTINCT day) FROM jsonb_array_elements(rule -> 'weekdays') AS day) = jsonb_array_length(rule -> 'weekdays')
    ELSE false END
$$;

ALTER TABLE public.project_work_items ADD COLUMN repeat jsonb;
ALTER TABLE public.project_work_items ADD COLUMN repeats_from uuid REFERENCES public.project_work_items(id) ON DELETE SET NULL;
ALTER TABLE public.project_work_items ADD CONSTRAINT project_work_repeat_valid CHECK (repeat IS NULL OR public.flux_task_repeat_valid(repeat));
ALTER TABLE public.project_work_items ADD CONSTRAINT project_work_repeat_needs_due CHECK (repeat IS NULL OR due_on IS NOT NULL);
CREATE UNIQUE INDEX project_work_repeats_from_idx ON public.project_work_items (repeats_from) WHERE repeats_from IS NOT NULL;

-- 3. History ----------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.project_task_activity DROP CONSTRAINT project_task_activity_kind_check;
ALTER TABLE public.project_task_activity ADD CONSTRAINT project_task_activity_kind_check CHECK (kind = ANY (ARRAY['status'::text, 'owner'::text, 'due'::text,
  'title'::text, 'description'::text, 'priority'::text, 'repeat'::text, 'labels'::text, 'checklist'::text, 'parent'::text, 'subtask'::text]));

-- 4. Reminders --------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.task_reminders (
    user_id text NOT NULL REFERENCES public.auth_users(id) ON DELETE CASCADE,
    work_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    remind_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT task_reminders_pkey PRIMARY KEY (user_id, work_id),
    CONSTRAINT task_reminders_work_fkey FOREIGN KEY (workspace_id, project_id, work_id)
        REFERENCES public.project_work_items(workspace_id, project_id, id) ON DELETE CASCADE
);
CREATE INDEX task_reminders_due_idx ON public.task_reminders (remind_at);

-- 5. The reason -------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.notifications DROP CONSTRAINT notifications_reason_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_reason_check CHECK (reason = ANY (ARRAY['mention'::text, 'question'::text, 'reply'::text,
  'dm'::text, 'assigned'::text, 'review'::text, 'invitation'::text, 'security'::text, 'approval'::text, 'call'::text, 'message'::text, 'reminder'::text]));
DROP INDEX public.notifications_needs_idx;
CREATE INDEX notifications_needs_idx ON public.notifications USING btree (user_id, created_at DESC, id DESC)
  WHERE in_inbox AND reason IN ('mention', 'question', 'invitation', 'assigned', 'reminder');

CREATE OR REPLACE FUNCTION public.flux_notification_content_free() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $function$
DECLARE
  ws text;
  sep text;
  who text;
BEGIN
  IF NEW.workspace_id IS NULL OR NOT workspace_sealed(NEW.workspace_id) THEN RETURN NEW; END IF;
  -- A read-state or delivery update keeps the stored text, which was checked when written: a later rename of the
  -- account or the workspace must not make the row impossible to mark read (#712 review P2-1).
  IF TG_OP = 'UPDATE' AND NEW.title IS NOT DISTINCT FROM OLD.title AND NEW.body IS NOT DISTINCT FROM OLD.body
    AND NEW.url IS NOT DISTINCT FROM OLD.url AND NEW.workspace_id = OLD.workspace_id THEN RETURN NEW; END IF;
  -- The link carries ids only: one of the generator's forms with every id replaced (#712 review P3).
  IF NEW.url IS NOT NULL AND regexp_replace(NEW.url, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'ID', 'g')
    NOT IN ('/inbox', '/projects/ID/conversations/ID#message-ID', '/dm/ID#message-ID', '/projects/ID/tasks?open=work:ID',
      '/projects/ID?open=decision:ID', '/projects/ID/live/ID?invitation=ID', '/projects/ID/live/ID') THEN
    RAISE EXCEPTION 'An encrypted workspace''s notification must be content-free' USING ERRCODE = 'FX409', HINT = 'NOTIFICATION_CONTENT_REFUSED';
  END IF;
  SELECT name INTO ws FROM workspaces WHERE id = NEW.workspace_id;
  IF NEW.body = '' THEN
    IF NEW.title = ws || '''s encryption keys were changed outside Flux. It stays locked.' THEN RETURN NEW; END IF;
    IF NEW.title = ws || '''s key change cannot finish yet. Ask your server''s operator.' THEN RETURN NEW; END IF;
    FOREACH sep IN ARRAY ARRAY[' mentioned you in ', ' asked you in ', ' replied in ', ' sent you a message in ', ' assigned you a task in ',
      ' asked for your review in ', ' invited you to a call in ', ' now has an unlock password for ', ' started a call in ', ' wrote in ', ' set a reminder in '] LOOP
      IF length(NEW.title) > length(sep || ws) AND right(NEW.title, length(sep || ws)) = sep || ws THEN
        who := left(NEW.title, length(NEW.title) - length(sep || ws));
        IF who IN ('Someone', 'An agent') OR EXISTS (SELECT 1 FROM auth_users u WHERE u.name = who) THEN RETURN NEW; END IF;
      END IF;
    END LOOP;
  END IF;
  RAISE EXCEPTION 'An encrypted workspace''s notification must be content-free' USING ERRCODE = 'FX409', HINT = 'NOTIFICATION_CONTENT_REFUSED';
END $function$;
