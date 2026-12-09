-- The company's languages (C-84, #1586): the owner picks them in Settings › Company › Languages, and search's word forms, OCR's languages and
-- the agents' default language follow. Every database gets Polish and English, which is what search stemmed (F-042) and OCR read (C-70)
-- until now: nothing changes until the owner edits the list. The BM25 index of 0065/0085/0093 already has the Polish and English fields, so
-- it is not rebuilt here; the worker rebuilds it in the background whenever the list (or a later release's index definition) asks for another.
-- v0.2.2 data: one row is added, the files OCR read are marked as read in Polish and English, and OCR's pending index is made again (its
-- predicate changes). No other row changes.
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

-- One row: the list (in order, the first the default), who changed it last, and the state of what follows it.
--   search_languages: the languages with a stemmer that the index searches read has fields for (`search_documents_bm25_idx`);
--   search_next: those of the index the worker is building beside it (`search_documents_bm25_next`), or NULL; while it is built, searches use
--     only the fields both have; search_definition: the release's version of the index definition the live index was built with;
--   ocr_on: whether the worker reads scans and photos (its FLUX_FILE_OCR), as it said when it started;
--   ocr_languages: the chosen languages whose pack OCR had when it last queued earlier pictures to be read again.
CREATE TABLE public.company_languages (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  languages text[] NOT NULL CHECK (cardinality(languages) BETWEEN 1 AND 6),
  changed_by text REFERENCES public.auth_users(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  search_languages text[] NOT NULL,
  search_next text[],
  search_definition integer NOT NULL,
  search_failed text,
  ocr_on boolean NOT NULL DEFAULT false,
  ocr_languages text[] NOT NULL
);
INSERT INTO public.company_languages (languages, search_languages, search_definition, ocr_languages)
VALUES ('{pl,en}', '{pl,en}', 1, '{pl,en}');

-- OCR's packs downloaded to the files volume (C-84 (3)), as the worker last left them: the file is on the volume under its hash once `ready`.
CREATE TABLE public.ocr_language_packs (
  pack text PRIMARY KEY CHECK (pack ~ '^[a-z_]+$'),
  state text NOT NULL CHECK (state IN ('downloading', 'ready', 'failed')),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  done bigint NOT NULL DEFAULT 0 CHECK (done >= 0),
  error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The languages OCR read a file with: NULL while OCR has yet to read it, or to read it again after a language was added (its `ocr_state` and
-- text stay until then). What v0.2.2 read, it read in Polish and English.
ALTER TABLE public.project_files ADD COLUMN ocr_languages text[];
UPDATE public.project_files SET ocr_languages = '{pl,en}' WHERE ocr_state IS NOT NULL;

DROP INDEX public.project_files_ocr_pending_idx;
CREATE INDEX project_files_ocr_pending_idx ON public.project_files (published_at DESC)
  WHERE ocr_languages IS NULL AND published_at IS NOT NULL AND poster_of IS NULL AND (file_ocr_picture(name) OR (no_text AND lower(name) ~ '[.]pdf$'));
