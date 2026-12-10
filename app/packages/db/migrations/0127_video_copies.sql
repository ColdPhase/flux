-- A video every supported browser plays (C-96, #1761; founder direction, Hubert, 2026-12-10). The worker converts a sent video of a plain place whose
-- original is not already WebM with VP8/VP9 video and Opus/Vorbis sound into one copy, VP9 and Opus in WebM, in its sandbox (apps/worker/src/video).
-- The original stays as it was, for download; `GET /api/v1/files/:id/video` serves the copy once there is one.
--
-- 1. `video_state`: null for every file that is not a video of a plain place; `preparing` from the moment a video is sent until the worker is done,
--    then `ready` (with a copy, or without one when the original already plays everywhere) or `failed` (the original is served as it is).
-- 2. `video_copy`, `video_copy_size`, `video_copy_sha256`: the copy, an object of the files volume under its own id (the same layout as every object),
--    with its size and SHA-256. All three or none, and only on a ready video.
-- 3. `video_jobs`: the queue, one row per video waiting, claimed with a lease like `file_text_jobs` (0072). A video is queued by the trigger below when
--    its message is sent (a space's message, a direct message or an agent chat: every one sets `published_at`), never in an encrypted space.
-- 4. A deleted row hands its copy to `file_garbage`, the queue that removes objects, whatever deleted it (a message, a space, an account, a cleanup).
-- 5. Existing data (v0.2.0 to v0.2.2): every sent, ready video of a plain place is `preparing` and queued once, as of when it was sent; nothing else
--    changes. The worker takes the most recently queued video first, so a video sent after the upgrade never waits behind that backlog.

ALTER TABLE public.project_files
  ADD COLUMN video_state text CHECK (video_state = ANY (ARRAY['preparing', 'ready', 'failed'])),
  ADD COLUMN video_copy uuid,
  ADD COLUMN video_copy_size integer,
  ADD COLUMN video_copy_sha256 text,
  ADD CONSTRAINT project_files_video_state_check2 CHECK (video_state IS NULL OR video_container IS NOT NULL),
  ADD CONSTRAINT project_files_video_copy_check CHECK (
    (video_copy IS NULL AND video_copy_size IS NULL AND video_copy_sha256 IS NULL)
    OR (video_copy IS NOT NULL AND video_state = 'ready' AND video_copy_size BETWEEN 1 AND 1073741824 AND video_copy_sha256 ~ '^[0-9a-f]{64}$'));

-- The API finds a copy's row by its object id on every range it serves (the object resolver of apps/server/src/app.ts).
CREATE UNIQUE INDEX project_files_video_copy_idx ON public.project_files (video_copy) WHERE video_copy IS NOT NULL;

CREATE TABLE public.video_jobs (
    file_id uuid NOT NULL REFERENCES public.project_files(id) ON DELETE CASCADE,
    queued_at timestamp with time zone DEFAULT now() NOT NULL,
    claimed_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    CONSTRAINT video_jobs_pkey PRIMARY KEY (file_id)
);
CREATE INDEX video_jobs_order_idx ON public.video_jobs (queued_at, file_id);

CREATE FUNCTION public.video_queue() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  IF NEW.poster_of IS NOT NULL OR workspace_sealed(NEW.workspace_id) THEN RETURN NEW; END IF;
  NEW.video_state := 'preparing';
  INSERT INTO video_jobs (file_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  PERFORM pg_notify('flux_video', '');
  RETURN NEW;
END $$;
CREATE TRIGGER video_queue BEFORE UPDATE OF published_at ON public.project_files FOR EACH ROW
  WHEN (OLD.published_at IS NULL AND NEW.published_at IS NOT NULL AND NEW.video_container IS NOT NULL) EXECUTE FUNCTION public.video_queue();

CREATE FUNCTION public.video_copy_garbage() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  INSERT INTO file_garbage (id) VALUES (OLD.video_copy) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER video_copy_garbage AFTER DELETE ON public.project_files FOR EACH ROW
  WHEN (OLD.video_copy IS NOT NULL) EXECUTE FUNCTION public.video_copy_garbage();

UPDATE public.project_files f SET video_state = 'preparing'
WHERE f.published_at IS NOT NULL AND f.state = 'ready' AND f.video_container IS NOT NULL AND f.poster_of IS NULL AND NOT workspace_sealed(f.workspace_id);
INSERT INTO public.video_jobs (file_id, queued_at) SELECT f.id, f.published_at FROM public.project_files f WHERE f.video_state = 'preparing'
ON CONFLICT DO NOTHING;
