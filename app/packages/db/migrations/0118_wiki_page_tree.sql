-- The Wiki's page tree (C-83, #1649; founder decisions, Hubert, 2026-11-21 and 2026-12-08). A page can have pages under it: each page has
-- at most one parent page of its own space (`parent_id`) and a place among its siblings (`position`). Both are stored beside the page, never
-- in its Markdown or its versions, so a move changes no text and makes no version.
--
-- - The parent is a page of the same space: the key names (workspace, space, page), and a page is never its own parent. A page under one of
--   its own pages is refused by the move (`PAGE_UNDER_ITSELF`), which takes the space's tree lock (`docRows.lockTree`) as every tree change does.
-- - Siblings read in `position` order, then by title (one fixed collation, `compareWikiPages`), then by id: equal places are ordered by name.
--   A new page takes the place after its last sibling; a move numbers its new siblings again from 0.
-- - Deleting a page moves its pages up one level, into its place (`docRows.remove`, the same transaction). The key's `SET NULL (parent_id)` is
--   only the backstop of a row removed some other way: its pages become top-level pages, never removed with it.
--
-- v0.2.0 to v0.2.2 data: every page becomes a top-level page at place 0, so the tree lists them by title, the order the page switcher listed
-- them in; no row, version or text changes. Adding the columns with constant defaults rewrites no row.
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.project_materials
  ADD COLUMN parent_id uuid,
  ADD COLUMN position integer DEFAULT 0 NOT NULL,
  ADD CONSTRAINT project_materials_parent_fkey FOREIGN KEY (workspace_id, project_id, parent_id)
    REFERENCES public.project_materials (workspace_id, project_id, id) ON DELETE SET NULL (parent_id),
  ADD CONSTRAINT project_materials_parent_not_self CHECK (parent_id IS DISTINCT FROM id),
  ADD CONSTRAINT project_materials_position_check CHECK (position >= 0);

-- A space's pages under one parent, in their order: the tree's read and the move's renumbering.
CREATE INDEX project_materials_tree_idx ON public.project_materials USING btree (project_id, parent_id, position);
