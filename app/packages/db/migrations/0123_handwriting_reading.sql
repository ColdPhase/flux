-- Handwriting (C-91, #1580): the company's owner can let a model of one of their own API keys read the pictures that OCR (C-70) could not, so a
-- whiteboard photo, a note or a form filled in by hand is found by a word in it. The setting is one row, off until the owner picks the key; what a
-- picture's reading found is kept on its file; what a request cost counts in the key's daily budget like every other request on it.
-- v0.2.2 data: one row is added with nothing chosen, and no file changes (their OCR state stays as it is): no picture is sent anywhere until the owner
-- chooses a key, and then the pictures OCR read and found nothing in are the ones waiting. It waits at most 5 s for a table's lock (C-68 (4)): API and
-- worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

-- One row for the whole Flux. `connection_id` is the owner's API key whose model reads pictures and whose provider receives them: NULL is off
-- (a key that is removed turns it off). `ocr_on` and `ai_on` are what the worker said at its start (the operator's FLUX_FILE_OCR and API-key AI),
-- for Settings to say what is missing; `problem` is the last thing that stopped the reading, cleared by the next one that is read.
CREATE TABLE public.company_handwriting (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  connection_id uuid REFERENCES public.background_compute_connections(id) ON DELETE SET NULL,
  -- The workspace whose owner chose the key: the key reads only while its person is still an owner of it.
  workspace_id uuid REFERENCES public.workspaces(id) ON DELETE SET NULL,
  changed_by text REFERENCES public.auth_users(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  ocr_on boolean NOT NULL DEFAULT false,
  ai_on boolean NOT NULL DEFAULT false,
  problem text CHECK (problem IN ('key_refused', 'budget', 'rate_limited', 'unavailable', 'price_unknown', 'owner_gone'))
);
INSERT INTO public.company_handwriting DEFAULT VALUES;

-- Where a file stands (C-91 (4)): NULL while nothing was sent; 'text' when the model's transcription is the file's text (`handwriting_model` names the model,
-- for "transcribed by …, may contain errors"); 'none' when it found nothing or the picture could not be sent. A file whose request failed is tried again
-- later (`handwriting_tries` of three, the last at `handwriting_tried_at`) and then counts as 'none'. OCR reading a file again with a new language
-- (C-84) keeps its transcription while OCR still finds nothing, and replaces it when OCR finds text.
ALTER TABLE public.project_files
  ADD COLUMN handwriting_state text CHECK (handwriting_state IN ('text', 'none')),
  ADD COLUMN handwriting_model text,
  ADD COLUMN handwriting_tries smallint NOT NULL DEFAULT 0 CHECK (handwriting_tries BETWEEN 0 AND 3),
  ADD COLUMN handwriting_tried_at timestamptz,
  ADD CONSTRAINT project_files_handwriting_text_names_model CHECK ((handwriting_state IS NOT DISTINCT FROM 'text') = (handwriting_model IS NOT NULL));

-- What each request on the key cost (C-91 (5)): one row per request, written with its whole hold before the request is sent and set to what the
-- provider reported after it, so a lost answer stays charged what it could have cost (the rule of `api_key_checks`, CA-3). `apiKeySpendToday` counts them.
CREATE TABLE public.handwriting_reads (
  id uuid PRIMARY KEY,
  connection_id uuid NOT NULL REFERENCES public.background_compute_connections(id) ON DELETE CASCADE,
  model text NOT NULL CHECK (model ~ '^[A-Za-z0-9/][A-Za-z0-9._:/@+-]{0,199}$'),
  read_at timestamptz NOT NULL DEFAULT now(),
  charged_micros bigint NOT NULL CHECK (charged_micros >= 0)
);
CREATE INDEX handwriting_reads_connection_idx ON public.handwriting_reads (connection_id, read_at);

-- The pictures waiting to be read, newest first: OCR read them and found nothing, in a space (never a direct message or an agent's chat).
CREATE INDEX project_files_handwriting_pending_idx ON public.project_files (published_at DESC)
  WHERE ocr_state = 'none' AND handwriting_state IS NULL AND handwriting_tries < 3 AND project_id IS NOT NULL AND agent_id IS NULL AND dm_id IS NULL
    AND published_at IS NOT NULL AND poster_of IS NULL AND (file_ocr_picture(name) OR lower(name) ~ '[.]pdf$');
