-- A Wiki page is shown live, at a heading (C-79, #1662; founder decision, Hubert, 2026-11-22: "Tak", Follow moves with the presenter).
-- A Show of a Wiki page names the live page and the heading its presenter has in view, by its number (`section-N` of the page's Contents,
-- 0 for the top of the page): `ref_section`. It is a number, never the heading's words, so the trace stays identifiers only. A row
-- without it is a saved version of the page (shown from History), as every Show was before.
--
-- v0.2.2 data: earlier rows keep NULL and read as before (that version of the page). Calls are short-lived; nothing is backfilled.
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.live_presentations ADD COLUMN ref_section smallint;
ALTER TABLE public.live_presentations ADD CONSTRAINT live_presentations_ref_section_check
  CHECK (ref_section IS NULL OR (ref_type = 'material' AND ref_section BETWEEN 0 AND 999));
