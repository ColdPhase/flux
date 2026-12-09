-- A task has a checklist you tick, a priority and labels of its space (C-89; #1692, #1693, #1694; founder direction, Hubert, 2026-12-08).
--
-- 1. The checklist replaces "Done when". `project_work_items.criteria` held a list of statements Flux never checked off (v0.2.0 to v0.2.2, real data). It
--    keeps its column (a sealed value is bound to the column's name; renaming it would make every sealed value unreadable) and holds items now:
--    `{id, text, done, doneBy, doneAt}`, at most 20, in order. Every statement becomes an unticked item with the same words in the same place, so nothing a
--    person wrote is lost: `'Wire the probe'` becomes `{"id": …, "text": "Wire the probe", "done": false, "doneBy": null, "doneAt": null}`. The id is derived
--    from the task's id and the statement's place (`flux_0122_item_id`, a version 4 shaped UUID of an MD5), and the application derives the same one, so a
--    value this migration cannot open has the same ids once the application reads it.
--    - A value of an encrypted space is sealed, and a migration cannot open it: it stays a list of statements, and the application reads each statement as the unticked
--      item above and writes the list in the new shape at the first change (a reader reads both shapes, as the history of an owner change does, 0121).
--    - The creation baseline of a plain task (#238) holds the same list and is converted with it, so an Undo of a creation still sees a task nobody changed. A sealed one is
--      compared by the application, which reads both shapes.
--    - A waiting proposal of an agent or a local client names `checklist` now in `flux_create_task` (`args.task.criteria`, the same list of words), with its fingerprint
--      computed again as Approve computes it (the call is repeated as it reads). `flux_update_task` no longer replaces the list (the items have their own commands),
--      so its `args.changes.criteria` leaves the call, and a proposal that changed nothing else is skipped. The Undo of a change already made that replaced the list is
--      no longer offered; the other fields of the same change stay undoable.
--    - The check on the column (`project_work_criteria_bounded`) now reads items; the old one read strings.
-- 2. `priority` is one field with four values; every task is Normal, which is what a task without one was.
-- 3. Labels belong to a space (`project_labels`: name, colour) and a task has up to 10 of them (`project_work_labels`, in the order they were added). Both are new and empty;
--    deleting a label takes it off its tasks (the foreign key cascades) and deleting a task or a space takes its rows. A label's name is content: sealed in an encrypted space,
--    where its uniqueness is the application's to check (ciphertext cannot be compared); in a plain space a unique index on the lower-cased name backs it.
-- 4. A task's history gains the kinds `priority`, `labels`, `checklist`, `parent` and `subtask` (a change of "Part of", seen from the subtask and from its parent: ids only).
-- 5. A task's search text holds its checklist's words and its labels' names; a label added, taken off or renamed re-indexes the tasks that have it.
-- 6. The event key `labelId` is known to the events of an encrypted space (a label's events hold ids only).
--
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

-- 2. Priority ---------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.project_work_items ADD COLUMN priority text NOT NULL DEFAULT 'normal';
ALTER TABLE public.project_work_items ADD CONSTRAINT project_work_items_priority_check
  CHECK (priority = ANY (ARRAY['urgent'::text, 'high'::text, 'normal'::text, 'low'::text]));

-- 3. Labels -----------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE public.project_labels (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    name text NOT NULL,
    colour text NOT NULL,
    created_by_kind text NOT NULL,
    created_by_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT project_labels_pkey PRIMARY KEY (id),
    CONSTRAINT project_labels_identity UNIQUE (workspace_id, project_id, id),
    CONSTRAINT project_labels_project_fkey FOREIGN KEY (workspace_id, project_id) REFERENCES public.projects(workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT project_labels_colour_check CHECK (colour = ANY (ARRAY['teal'::text, 'indigo'::text, 'ochre'::text, 'clay'::text, 'sage'::text, 'plum'::text, 'grey'::text])),
    CONSTRAINT project_labels_name_check CHECK (public.flux_is_sealed(name) OR char_length(name) BETWEEN 1 AND 40),
    CONSTRAINT project_labels_created_by_kind_check CHECK (created_by_kind = ANY (ARRAY['human'::text, 'agent'::text]))
);
CREATE UNIQUE INDEX project_labels_name_idx ON public.project_labels (project_id, lower(name));
CREATE INDEX project_labels_project_idx ON public.project_labels (project_id, created_at, id);
CREATE TRIGGER z_sealed_backstop BEFORE INSERT OR UPDATE ON public.project_labels FOR EACH ROW
    WHEN (public.workspace_sealed(new.workspace_id)) EXECUTE FUNCTION public.flux_sealed_backstop('workspace_id', 'name');

CREATE TABLE public.project_work_labels (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    work_id uuid NOT NULL,
    label_id uuid NOT NULL,
    "position" integer NOT NULL,
    CONSTRAINT project_work_labels_pkey PRIMARY KEY (work_id, label_id),
    CONSTRAINT project_work_labels_work_fkey FOREIGN KEY (workspace_id, project_id, work_id)
        REFERENCES public.project_work_items(workspace_id, project_id, id) ON DELETE CASCADE,
    CONSTRAINT project_work_labels_label_fkey FOREIGN KEY (workspace_id, project_id, label_id)
        REFERENCES public.project_labels(workspace_id, project_id, id) ON DELETE CASCADE,
    CONSTRAINT project_work_labels_position_check CHECK ("position" >= 0)
);
-- The tasks that have a label: the filter, the count in the picker and the delete.
CREATE INDEX project_work_labels_label_idx ON public.project_work_labels (label_id, work_id);

-- A task has at most 10 labels (the application says so first).
CREATE FUNCTION public.flux_task_label_bound() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF (SELECT count(*) FROM project_work_labels WHERE work_id = NEW.work_id) >= 10 THEN
    RAISE EXCEPTION 'a task has at most 10 labels' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER task_label_bound BEFORE INSERT ON public.project_work_labels FOR EACH ROW EXECUTE FUNCTION public.flux_task_label_bound();

-- 4. History ----------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.project_task_activity DROP CONSTRAINT project_task_activity_kind_check;
ALTER TABLE public.project_task_activity ADD CONSTRAINT project_task_activity_kind_check CHECK (kind = ANY (ARRAY['status'::text, 'owner'::text, 'due'::text,
  'title'::text, 'description'::text, 'priority'::text, 'labels'::text, 'checklist'::text, 'parent'::text, 'subtask'::text]));

-- 5. Search -----------------------------------------------------------------------------------------------------------------------------------
-- A task's search text: its number, its description, its blocker, then its checklist's words and its labels' names. (An encrypted space's row is a placeholder, as
-- before: `search_put` drops the text there and the in-memory index opens the same columns.)
CREATE FUNCTION public.search_put_work(item public.project_work_items) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  PERFORM search_put('work:' || item.id, 'work', item.workspace_id, 'project:' || item.project_id, item.project_id, item.id::text, NULL, NULL,
    item.status,
    item.title,
    concat_ws(E'\n', '#' || item.number, nullif(item.outcome, ''), item.blocker,
      (SELECT string_agg(entry ->> 'text', E'\n') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(item.criteria) = 'array' THEN item.criteria ELSE '[]'::jsonb END) AS entry),
      (SELECT string_agg(l.name, E'\n' ORDER BY wl."position") FROM project_work_labels wl JOIN project_labels l ON l.id = wl.label_id WHERE wl.work_id = item.id)),
    item.created_by_kind, item.created_by_id, item.updated_at);
END $$;

CREATE OR REPLACE FUNCTION public.search_index_work() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN DELETE FROM search_documents WHERE doc_key = 'work:' || OLD.id; RETURN OLD; END IF;
  PERFORM public.search_put_work(NEW);
  RETURN NEW;
END $$;

-- A label added to a task or taken off it changes what finds the task. (A task that is being deleted is no longer there to index.)
CREATE FUNCTION public.search_index_work_label() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE item public.project_work_items;
BEGIN
  SELECT * INTO item FROM project_work_items WHERE id = COALESCE(NEW.work_id, OLD.work_id);
  IF FOUND THEN PERFORM public.search_put_work(item); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER search_index AFTER INSERT OR DELETE ON public.project_work_labels FOR EACH ROW EXECUTE FUNCTION public.search_index_work_label();

-- A label renamed changes what finds every task that has it.
CREATE FUNCTION public.search_index_label_name() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE item public.project_work_items;
BEGIN
  IF NEW.name IS NOT DISTINCT FROM OLD.name THEN RETURN NULL; END IF;
  FOR item IN SELECT w.* FROM project_work_items w JOIN project_work_labels wl ON wl.work_id = w.id WHERE wl.label_id = NEW.id LOOP
    PERFORM public.search_put_work(item);
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER search_index AFTER UPDATE OF name ON public.project_labels FOR EACH ROW EXECUTE FUNCTION public.search_index_label_name();

-- 6. Events -----------------------------------------------------------------------------------------------------------------------------------
INSERT INTO public.event_data_keys (key) VALUES ('labelId') ON CONFLICT DO NOTHING;

-- 1. The checklist ----------------------------------------------------------------------------------------------------------------------------
-- The id an item gets from the task and its place (0-based): a version 4 shaped UUID, so the tools' schema accepts it. The application derives the same one.
CREATE FUNCTION public.flux_0122_item_id(work uuid, place integer) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$ SELECT overlay(overlay(md5(work::text || ':' || place::text) placing '4' from 13 for 1) placing '8' from 17 for 1)::uuid::text $$;

-- A statement list as items, in the same order.
CREATE FUNCTION public.flux_0122_items(work uuid, statements jsonb) RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    AS $$ SELECT coalesce(jsonb_agg(jsonb_build_object('id', public.flux_0122_item_id(work, (s.place - 1)::integer), 'text', s.statement, 'done', false,
        'doneBy', 'null'::jsonb, 'doneAt', 'null'::jsonb) ORDER BY s.place), '[]'::jsonb)
      FROM jsonb_array_elements_text(statements) WITH ORDINALITY AS s(statement, place) $$;

CREATE FUNCTION public.flux_task_checklist_valid(checklist jsonb) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT CASE WHEN jsonb_typeof(checklist) <> 'array' THEN false ELSE
    jsonb_array_length(checklist) <= 20
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(checklist) AS item
      WHERE jsonb_typeof(item) <> 'object'
        OR jsonb_typeof(item -> 'id') IS DISTINCT FROM 'string'
        OR jsonb_typeof(item -> 'text') IS DISTINCT FROM 'string'
        OR jsonb_typeof(item -> 'done') IS DISTINCT FROM 'boolean'
        OR CASE
          WHEN jsonb_typeof(item -> 'id') <> 'string' OR jsonb_typeof(item -> 'text') <> 'string' OR jsonb_typeof(item -> 'done') <> 'boolean' THEN true
          ELSE (item ->> 'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR length(item ->> 'text') NOT BETWEEN 1 AND 1000
            OR (item ->> 'text') <> btrim(item ->> 'text', E' \t\r\n')
            -- Ticked: who and when. Not ticked: neither.
            OR CASE WHEN (item ->> 'done')::boolean
              THEN jsonb_typeof(item -> 'doneAt') IS DISTINCT FROM 'string'
                OR jsonb_typeof(item -> 'doneBy') IS DISTINCT FROM 'object'
                OR (item -> 'doneBy' ->> 'kind') IS NULL OR (item -> 'doneBy' ->> 'kind') NOT IN ('human', 'agent')
                OR jsonb_typeof(item -> 'doneBy' -> 'id') IS DISTINCT FROM 'string'
              ELSE coalesce(item -> 'doneAt', 'null'::jsonb) <> 'null'::jsonb OR coalesce(item -> 'doneBy', 'null'::jsonb) <> 'null'::jsonb END
          END)
    AND (SELECT count(DISTINCT item ->> 'id') FROM jsonb_array_elements(checklist) AS item) = jsonb_array_length(checklist)
  END
$$;

ALTER TABLE public.project_work_items DROP CONSTRAINT project_work_criteria_bounded;

-- The creation baseline is an immutable column and a reverted task is read only: the guard is off for these two statements, as in 0121.
ALTER TABLE public.project_work_items DISABLE TRIGGER task_creation_history_guard;
UPDATE public.project_work_items SET criteria = public.flux_0122_items(id, criteria)
  WHERE jsonb_typeof(criteria) = 'array' AND jsonb_array_length(criteria) > 0;
UPDATE public.project_work_items SET creation_baseline = jsonb_set(creation_baseline, '{criteria}', public.flux_0122_items(id, creation_baseline -> 'criteria'))
  WHERE jsonb_typeof(creation_baseline) = 'object' AND NOT public.flux_is_sealed(creation_baseline)
    AND jsonb_typeof(creation_baseline -> 'criteria') = 'array' AND jsonb_array_length(creation_baseline -> 'criteria') > 0;
ALTER TABLE public.project_work_items ENABLE TRIGGER task_creation_history_guard;

ALTER TABLE public.project_work_items ADD CONSTRAINT project_work_checklist_bounded
  CHECK (public.flux_is_sealed(criteria) OR public.flux_task_checklist_valid(criteria));
DROP FUNCTION public.flux_task_criteria_valid(jsonb);

-- A proposal waiting for its owner's OK holds the call Approve repeats, and Approve compares the call's fingerprint (`assistantCallFingerprint`: sha256
-- of the JSON of its tool and arguments, every object's keys sorted), so that is computed again for each call changed here. Decided changes keep the
-- call they made. (AI data: an encrypted space never holds it, so every call here is plain.)
--   * flux_create_task: the task's `criteria` are its `checklist` (the words of the items, as a task is made with them now).
--   * flux_update_task: an update no longer replaces the whole list (the items have their own commands, C-89 (1)), so its `criteria` leave the call; a
--     proposal that changed nothing else is skipped, as if its owner had skipped it, and the task keeps the "Done when" it has (now its checklist).
CREATE FUNCTION public.flux_0122_call_json(doc jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN CASE jsonb_typeof(doc)
    WHEN 'object' THEN '{' || coalesce((SELECT string_agg(to_json(e.key)::text || ':' || public.flux_0122_call_json(e.value), ','
      ORDER BY lower(e.key) COLLATE "C", e.key COLLATE "C") FROM jsonb_each(doc) AS e), '') || '}'
    WHEN 'array' THEN '[' || coalesce((SELECT string_agg(public.flux_0122_call_json(a.value), ',' ORDER BY a.n)
      FROM jsonb_array_elements(doc) WITH ORDINALITY AS a(value, n)), '') || ']'
    ELSE doc::text END;
END $$;
UPDATE public.assistant_changes AS c SET prepared_command = n.command,
    fingerprint = encode(sha256(convert_to(public.flux_0122_call_json(jsonb_build_object('tool', n.command -> 'tool', 'args', n.command -> 'args')), 'UTF8')), 'hex'),
    state = CASE WHEN n.dead THEN 'skipped' ELSE c.state END,
    wait_reason = CASE WHEN n.dead THEN NULL ELSE c.wait_reason END
  FROM (SELECT id,
          CASE WHEN tool = 'flux_create_task'
            THEN jsonb_set(prepared_command #- '{args,task,criteria}', '{args,task,checklist}', prepared_command #> '{args,task,criteria}')
            ELSE prepared_command #- '{args,changes,criteria}' END AS command,
          tool = 'flux_update_task' AND (prepared_command #> '{args,changes}') - 'criteria' = '{}'::jsonb AS dead
        FROM public.assistant_changes
        WHERE state = 'waiting'
          AND ((tool = 'flux_create_task' AND jsonb_typeof(prepared_command #> '{args,task}') = 'object' AND prepared_command #> '{args,task}' ? 'criteria')
            OR (tool = 'flux_update_task' AND jsonb_typeof(prepared_command #> '{args,changes}') = 'object' AND prepared_command #> '{args,changes}' ? 'criteria'))) AS n
  WHERE c.id = n.id;
DROP FUNCTION public.flux_0122_call_json(jsonb);

-- The Undo of a change already made that replaced the list of words has nothing to put back any more (the list is ticked item by item): it is no longer
-- offered, and the other fields of the same change stay undoable.
UPDATE public.assistant_changes SET receipt = receipt #- '{undo}'
  WHERE jsonb_typeof(receipt #> '{undo,plan,fields}') = 'object' AND receipt #> '{undo,plan,fields}' ? 'criteria'
    AND (receipt #> '{undo,plan,fields}') - 'criteria' = '{}'::jsonb;
UPDATE public.assistant_changes SET receipt = jsonb_set(receipt, '{undo,plan,fields}', (receipt #> '{undo,plan,fields}') - 'criteria')
  WHERE jsonb_typeof(receipt #> '{undo,plan,fields}') = 'object' AND receipt #> '{undo,plan,fields}' ? 'criteria';

DROP FUNCTION public.flux_0122_items(uuid, jsonb);
DROP FUNCTION public.flux_0122_item_id(uuid, integer);

-- The words of a task's checklist are searched from now on: the tasks that have items are indexed again (the others' text is the same).
SELECT public.search_put_work(w) FROM public.project_work_items w WHERE jsonb_typeof(w.criteria) = 'array' AND jsonb_array_length(w.criteria) > 0;
