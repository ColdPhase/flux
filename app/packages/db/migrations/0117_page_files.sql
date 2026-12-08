-- Pictures and files in a Wiki page (C-85, #1711, founder direction, Hubert, 2026-12-08). A page's file is a row of `project_files` in the page's
-- space that belongs to the page (`doc_id`): uploaded by someone who can edit the page, through the same path, limits and checks as a space's file
-- (C-59, C-61, #1343, #1549), and published the moment its bytes are stored. It is never staged, so the 7-day expiry of unsent files never reaches
-- it; only an upload still arriving has the 15 minutes of any reservation. Anyone who can read the page's space reads it (checked where the bytes
-- are read). It stays while its page exists, even when the page's text no longer refers to it, so History can show an old version with it; it
-- goes with the page (the foreign key below) or with the space, its bytes queued for deletion by the trigger below.
--
-- Its name, and the text of the kinds C-63 reads (with OCR when it is on, C-70), are search rows of kind `file` with the space's audience and the
-- page as their place (`parent_id`), as a space's file has its conversation. An encrypted space's file follows F-030 like every file there.
-- The page's own search text keeps a reference's caption or name, never the `flux:file/<id>` address.
--
-- Works on the data of v0.2.0 to v0.2.2: there are no page files yet, so one nullable column, a foreign key, checks that only widen what a row may
-- hold, an index and three triggers are added, the publication check is written again with the new column, and no row is converted.
-- Adding a check reads `project_files` once under its lock (one row per file). It waits at most 5 s for a table's lock (C-68 (4)): API and worker
-- are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.project_files
  ADD COLUMN doc_id uuid,
  -- The page is a page of the file's own space: a page is resolved only within its space.
  ADD CONSTRAINT project_files_doc_fkey FOREIGN KEY (workspace_id, project_id, doc_id)
    REFERENCES public.project_materials(workspace_id, project_id, id) ON DELETE CASCADE,
  -- A page's file is no message's, no thought's and no video's poster, and always has its space.
  ADD CONSTRAINT project_file_doc_scope CHECK (doc_id IS NULL
    OR (project_id IS NOT NULL AND message_id IS NULL AND thought_id IS NULL AND "position" IS NULL AND poster_of IS NULL));

-- The files of one page, for its reads, its export and the cascade when it goes.
CREATE INDEX project_files_doc_idx ON public.project_files (doc_id) WHERE doc_id IS NOT NULL;

-- A file is published to a message of a space, of a direct message, to a request in a chat, to a map thought, or to a Wiki page, never two; a
-- poster follows its video. A page's file is published exactly when its bytes are ready: it is never staged.
ALTER TABLE public.project_files DROP CONSTRAINT project_file_publication;
ALTER TABLE public.project_files ADD CONSTRAINT project_file_publication CHECK (
  (((message_id IS NULL AND dm_message_id IS NULL AND run_id IS NULL) = ("position" IS NULL))
    OR (poster_of IS NOT NULL AND (message_id IS NOT NULL OR dm_message_id IS NOT NULL OR run_id IS NOT NULL) AND "position" IS NULL))
  AND (num_nonnulls(message_id, dm_message_id, run_id, thought_id, doc_id) <= 1)
  AND (CASE WHEN doc_id IS NOT NULL THEN (published_at IS NOT NULL) = (state = 'ready')
    ELSE (num_nonnulls(message_id, dm_message_id, run_id, thought_id) = 1) = (published_at IS NOT NULL) END));

-- A page's file that goes (with its page, or an abandoned upload) leaves its bytes to the deletion queue, as a deleted message's do.
CREATE FUNCTION public.page_file_gone() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  INSERT INTO file_garbage (id) VALUES (OLD.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER page_file_gone AFTER DELETE ON public.project_files FOR EACH ROW WHEN (OLD.doc_id IS NOT NULL)
  EXECUTE FUNCTION public.page_file_gone();

-- A page's file is published when it is stored: its name becomes a search row with the page as its place, and the readable kinds are queued for
-- the worker (a picture wakes it for OCR, which it queues only when OCR is on), as a space's file is with its message (0104).
CREATE FUNCTION public.search_index_page_file() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  PERFORM search_put('file:' || NEW.id || ':0', 'file', NEW.workspace_id, 'project:' || NEW.project_id, NEW.project_id, NEW.id::text, NEW.doc_id, 0,
    NULL, NEW.name, '', CASE WHEN NEW.uploader_id IS NOT NULL THEN 'human' ELSE 'agent' END, coalesce(NEW.uploader_id, NEW.uploader_agent_id::text),
    NEW.published_at);
  IF workspace_sealed(NEW.workspace_id) THEN RETURN NULL; END IF;
  IF file_ocr_picture(NEW.name) THEN PERFORM pg_notify('flux_file_text', ''); RETURN NULL; END IF;
  IF NOT file_text_extractable(NEW.name) THEN RETURN NULL; END IF;
  INSERT INTO file_text_jobs (file_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  PERFORM pg_notify('flux_file_text', '');
  RETURN NULL;
END $$;
CREATE TRIGGER search_index_page_file AFTER UPDATE OF published_at ON public.project_files FOR EACH ROW
  WHEN (OLD.published_at IS NULL AND NEW.published_at IS NOT NULL AND NEW.doc_id IS NOT NULL) EXECUTE FUNCTION public.search_index_page_file();

-- A page's search text holds a file reference's caption or name, never its address (`![The shelf](flux:file/<id>)` is found as "The shelf").
-- Pages saved before this migration hold no such reference, so their rows stay as they are.
CREATE OR REPLACE FUNCTION public.search_index_material_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN DELETE FROM search_documents WHERE doc_key = 'material:' || OLD.material_id || ':' || OLD.version; RETURN OLD; END IF;
  PERFORM search_put('material:' || NEW.material_id || ':' || NEW.version, 'doc', NEW.workspace_id, 'project:' || NEW.project_id,
    NEW.project_id, NEW.material_id::text, NULL, NEW.version, NULL, NEW.title,
    concat_ws(E'\n', regexp_replace(NEW.body, '!?\[((?:[^\]\\]|\\.)*)\]\(\s*flux:file/[0-9A-Fa-f-]{36}\s*\)', '\1', 'g'), NEW.url),
    CASE WHEN NEW.author_id IS NOT NULL THEN 'human' ELSE 'agent' END, coalesce(NEW.author_id, NEW.author_agent_id::text), NEW.created_at);
  RETURN NEW;
END $$;
