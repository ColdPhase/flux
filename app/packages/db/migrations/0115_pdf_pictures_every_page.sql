-- A PDF without text keeps the picture of every page up to page 100, and OCR reads them all (C-69 and C-70 amended, #1658; it was the
-- first 10). The worker reads such a PDF ten pages a job, each batch in a sandboxed child of its own with C-63's bounds: `from_page` is the
-- page a job reads on from, and a job that has not reached the PDF's last page (or page 100) goes on from its next page, behind the files
-- queued meanwhile.
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.file_page_pictures DROP CONSTRAINT file_page_pictures_page_check,
  ADD CONSTRAINT file_page_pictures_page_check CHECK (page BETWEEN 1 AND 100);

ALTER TABLE public.file_text_jobs ADD COLUMN from_page integer NOT NULL DEFAULT 1 CHECK (from_page BETWEEN 1 AND 100);
-- The claim's order: a file's first read goes before the later batches, so the PDFs queued below never hold back the files sent after the upgrade.
DROP INDEX public.file_text_jobs_order_idx;
CREATE INDEX file_text_jobs_order_idx ON public.file_text_jobs ((from_page > 1), queued_at, file_id);

-- The PDFs v0.2.2 read without text that may have more than ten pages are read on from page 11, so they get the pictures (and, where OCR
-- read their first pages, the text) of their later pages; pages 1 to 10 stay as they are. A PDF without text is marked `no_text`, or OCR
-- found its text (C-70; `none` alone is also what a file given up after three failures gets, and such a PDF may have text); one whose upload
-- could not count its pages is read on too, and ends at its last page. They wait behind every file's first read (the claim's order above).
INSERT INTO file_text_jobs (file_id, from_page)
SELECT f.id, 11 FROM project_files f
WHERE lower(f.name) ~ '[.]pdf$' AND (f.no_text OR f.ocr_state = 'text') AND (f.page_count IS NULL OR f.page_count > 10)
  AND f.state = 'ready' AND f.published_at IS NOT NULL AND f.size IS NOT NULL AND f.poster_of IS NULL
  AND (f.message_id IS NOT NULL OR f.dm_message_id IS NOT NULL OR (f.agent_id IS NOT NULL AND f.run_id IS NOT NULL))
  AND NOT workspace_sealed(f.workspace_id)
ON CONFLICT DO NOTHING;
