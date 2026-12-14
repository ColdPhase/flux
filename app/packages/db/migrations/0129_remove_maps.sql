-- The maps' data and schema go (C-75 (2), replaced by founder direction, Hubert, 2026-12-14; #1841). The map left the product in v0.2.3 (#1688) and v0.2.3 and v0.2.4
-- kept every row; this migration deletes the rows, then the tables, columns, functions and CHECK values that only the map used. Plain SQL: nothing here
-- calls application code. The upgrade's own backup, and a `./flux export` taken before it, still hold the maps.
--
-- 1. What points at a map or a thought goes first (children before parents; the cascading foreign keys carry the rest).
-- 2. The columns and CHECK lists that named a map or a thought are rewritten without them.
-- 3. The tables, then the functions that only they used.
--
-- Not a long migration: every table it deletes from is small or its rows are the map's alone (search rows of two kinds, two event kinds), one statement each.
SET LOCAL lock_timeout = '5s';

-- A file attached only to a thought (a thought's picture, and a poster of such a file) goes the way a deleted file goes: its row is deleted and its object is queued
-- in `file_garbage`, which the cleanup removes; the row's triggers unindex its text and queue its converted copy.
INSERT INTO public.file_garbage (id)
  SELECT id FROM public.project_files
  WHERE thought_id IS NOT NULL OR poster_of IN (SELECT id FROM public.project_files WHERE thought_id IS NOT NULL)
  ON CONFLICT DO NOTHING;
DELETE FROM public.project_files
  WHERE thought_id IS NOT NULL OR poster_of IN (SELECT id FROM public.project_files WHERE thought_id IS NOT NULL);

-- Links of tasks, decisions and pages to a thought or a map. A message's references to thoughts go with their table (below).
DELETE FROM public.project_object_links WHERE to_type IN ('thought', 'sketch');

-- Search rows of maps and thoughts.
DELETE FROM public.search_documents WHERE kind IN ('sketch', 'thought');

-- An assistant's changes on a map, a thought or a link between thoughts (`link` was the map's alone).
DELETE FROM public.assistant_changes WHERE object_type IN ('map', 'thought', 'link') OR operation LIKE 'map.%';

-- A cowork unit that ended in a thought keeps its row (its task, role, checkpoints and history); it loses only the outcome that no longer exists.
UPDATE public.cowork_units SET outcome_ref = NULL WHERE outcome_ref ->> 'type' = 'thought';

-- Live editing: the receipts of a map's intents are immutable by trigger, so the trigger is off for this one statement, in this transaction.
ALTER TABLE public.live_editing_intents DISABLE TRIGGER live_editing_intent_immutable;
DELETE FROM public.live_editing_intents WHERE kind = 'map';
ALTER TABLE public.live_editing_intents ENABLE TRIGGER live_editing_intent_immutable;

-- A call's live session of a map (its admissions, invitations, presentations and webhook events cascade), and a map shown in any other call.
DELETE FROM public.live_sessions WHERE sketch_id IS NOT NULL;
DELETE FROM public.live_presentations WHERE ref_type = 'sketch';

-- Assistant runs asked about a map or a thought (their pictures, cites, files and messages cascade).
DELETE FROM public.personal_runs WHERE target_sketch_id IS NOT NULL OR target_thought_id IS NOT NULL OR kind = 'map_thought';

-- An answer that cited a thought keeps its numbered marks ([1], [2] stand by position): the cited source becomes a removed one, which opens nothing.
UPDATE public.personal_runs SET answer_sources = (
    SELECT jsonb_agg(CASE WHEN e ->> 'type' = 'thought' THEN jsonb_build_object('type', 'removed', 'id', e -> 'id') ELSE e END ORDER BY ord)
    FROM jsonb_array_elements(answer_sources) WITH ORDINALITY AS t(e, ord))
  WHERE CASE WHEN jsonb_typeof(answer_sources) = 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(answer_sources) AS e WHERE e ->> 'type' = 'thought') ELSE false END;

-- The sources a task was made from, on its creation notice: a thought or a map is no longer one of them (a notice lists them with no marks, so they are dropped).
UPDATE public.project_task_notices SET sources = (
    SELECT COALESCE(jsonb_agg(e ORDER BY ord), '[]'::jsonb) FROM jsonb_array_elements(sources) WITH ORDINALITY AS t(e, ord) WHERE e ->> 'type' NOT IN ('thought', 'sketch'))
  WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(sources) AS e WHERE e ->> 'type' IN ('thought', 'sketch'));

-- The map's events (`sketch.created.v1`, `sketch.changed.v1`): their audience, notifications and failures cascade; the outbox's rows are deleted first.
DELETE FROM public.outbox WHERE event_id IN (SELECT id FROM public.events WHERE kind LIKE 'sketch.%');
DELETE FROM public.events WHERE kind LIKE 'sketch.%';
-- The keys and tokens that an encrypted space's events may carry and only the map wrote (`link` and `linkId` stay: a GitHub link names them too).
DELETE FROM public.event_data_keys WHERE key IN ('sketch', 'sketchId', 'thought', 'thoughtId', 'thoughtIds', 'thoughts', 'linkIds');
DELETE FROM public.event_data_tokens WHERE token IN ('link_added', 'link_removed', 'link_updated', 'map', 'sketch', 'thought', 'thought_added', 'thought_removed', 'thought_updated', 'thoughts_moved');

-- Columns and CHECK lists.
ALTER TABLE public.project_files DROP CONSTRAINT project_file_doc_scope;
ALTER TABLE public.project_files DROP CONSTRAINT project_file_publication;
ALTER TABLE public.project_files DROP COLUMN thought_id;
ALTER TABLE public.project_files ADD CONSTRAINT project_file_doc_scope
  CHECK (doc_id IS NULL OR (project_id IS NOT NULL AND message_id IS NULL AND "position" IS NULL AND poster_of IS NULL));
-- A file is published to a message of a space, of a direct message, to a request in a chat or to a Wiki page, never two; a poster follows its video.
ALTER TABLE public.project_files ADD CONSTRAINT project_file_publication
  CHECK ((((message_id IS NULL AND dm_message_id IS NULL AND run_id IS NULL) = ("position" IS NULL))
      OR (poster_of IS NOT NULL AND (message_id IS NOT NULL OR dm_message_id IS NOT NULL OR run_id IS NOT NULL) AND "position" IS NULL))
    AND num_nonnulls(message_id, dm_message_id, run_id, doc_id) <= 1
    AND CASE WHEN doc_id IS NOT NULL THEN (published_at IS NOT NULL) = (state = 'ready')
      ELSE (num_nonnulls(message_id, dm_message_id, run_id) = 1) = (published_at IS NOT NULL) END);

ALTER TABLE public.live_sessions DROP CONSTRAINT live_sessions_check;
ALTER TABLE public.live_sessions DROP COLUMN sketch_id;
ALTER TABLE public.live_sessions ADD CONSTRAINT live_sessions_check CHECK (num_nonnulls(conversation_id, work_id, doc_id) <= 1);

ALTER TABLE public.live_presentations DROP CONSTRAINT live_presentations_check;
ALTER TABLE public.live_presentations DROP CONSTRAINT live_presentations_ref_type_check;
ALTER TABLE public.live_presentations DROP COLUMN selected_thought_ids;
ALTER TABLE public.live_presentations ADD CONSTRAINT live_presentations_ref_type_check CHECK (ref_type = ANY (ARRAY['message'::text, 'material'::text, 'work'::text]));

ALTER TABLE public.personal_runs DROP CONSTRAINT personal_runs_check;
ALTER TABLE public.personal_runs DROP CONSTRAINT personal_runs_anchor_check;
ALTER TABLE public.personal_runs DROP CONSTRAINT personal_runs_kind_check;
ALTER TABLE public.personal_runs DROP COLUMN target_sketch_id;
ALTER TABLE public.personal_runs DROP COLUMN target_thought_id;
ALTER TABLE public.personal_runs ADD CONSTRAINT personal_runs_anchor_check
  CHECK (kind = ANY (ARRAY['ask'::text, 'summarize'::text]) OR conversation_id IS NOT NULL OR (kind = 'scheduled' AND project_id IS NULL AND dm_id IS NULL));
ALTER TABLE public.personal_runs ADD CONSTRAINT personal_runs_kind_check
  CHECK (kind = ANY (ARRAY['ask'::text, 'summarize'::text, 'scheduled'::text, 'task'::text, 'task_answer'::text]));

ALTER TABLE public.assistant_changes DROP CONSTRAINT assistant_changes_object_type_check;
ALTER TABLE public.assistant_changes ADD CONSTRAINT assistant_changes_object_type_check
  CHECK (object_type = ANY (ARRAY['work'::text, 'doc'::text, 'message'::text, 'decision'::text, 'picture'::text, 'file'::text]));

ALTER TABLE public.cowork_units DROP CONSTRAINT cowork_units_outcome_check;
ALTER TABLE public.cowork_units ADD CONSTRAINT cowork_units_outcome_check
  CHECK (outcome_ref IS NULL OR (state = 'completed' AND jsonb_typeof(outcome_ref) = 'object'
    AND (outcome_ref ->> 'type') = ANY (ARRAY['message'::text, 'material'::text, 'doc'::text, 'work'::text])
    AND octet_length(outcome_ref::text) <= 1024));

ALTER TABLE public.live_editing_intents DROP CONSTRAINT live_editing_intent_kind;
ALTER TABLE public.live_editing_intents ADD CONSTRAINT live_editing_intent_kind CHECK (kind = 'wiki');

ALTER TABLE public.project_object_links DROP CONSTRAINT project_object_links_to_type_check;
ALTER TABLE public.project_object_links ADD CONSTRAINT project_object_links_to_type_check
  CHECK (to_type = ANY (ARRAY['message'::text, 'material'::text, 'work'::text, 'decision'::text, 'doc'::text]));

ALTER TABLE public.search_documents DROP CONSTRAINT search_documents_kind_check;
ALTER TABLE public.search_documents ADD CONSTRAINT search_documents_kind_check
  CHECK (kind = ANY (ARRAY['project'::text, 'message'::text, 'dm_message'::text, 'doc'::text, 'work'::text, 'decision'::text, 'person'::text, 'file'::text, 'comment'::text]));

-- The tables. A message's references named only thoughts (every release from v0.2.0 on wrote no other kind), so the table goes whole.
DROP TABLE public.message_references;
DROP TABLE public.map_live_undone, public.map_live_gestures, public.map_live_presence, public.map_live_journal, public.map_live_object_versions, public.map_live_heads;
DROP TABLE public.sketch_links, public.sketch_thoughts, public.sketches;

-- The functions only those tables' triggers called (`immutable_live_editing_record` stays: the Wiki's live history uses it).
DROP FUNCTION public.guard_map_live_identity();
DROP FUNCTION public.search_index_sketch();
DROP FUNCTION public.search_index_thought();
