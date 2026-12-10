-- A task has a place in its column, shared by everyone in the space (C-93; #1695; founder direction, Hubert, 2026-12-08).
--
-- `order_key` is a lexicographic key (letters and digits, compared byte by byte: COLLATE "C") with the Board's order: ascending is top to bottom, within
-- the tasks of one space that share a status. A key is made between two others without touching any other row (`flux_order_key_between`), so a drag
-- writes ONE row and two people dragging at once never renumber a column. Two rows may meet on the same key (two tasks made at once, both on top);
-- the read breaks that tie by the task's id, so the order is always a total order.
--
-- 1. Every task is ranked by the order the server showed it in until now (v0.2.0 to v0.2.2 real data): within a space and a state, the newest first (`created_at`
--    DESC, `id` DESC), so the Board and the List show the same tasks in the same order after the upgrade. The keys are even ones (`0000001V`, `0000002V`, ...);
--    nothing is deleted and no other column changes.
-- 2. A task made, and a task whose status changes, goes to the TOP of its column: a trigger takes the key from the column's first one. Every path that makes or
--    changes a task (a person, an agent, a GitHub rule, an Undo) gets it without knowing about the order; a change that names its own key (a drag) keeps it.
-- 3. `flux_compact_order_keys` renumbers one column evenly in its present order. The application and the top trigger call it when a key has grown long (a gap that was halved many
--    times) or two neighbours have the same key; it takes the same advisory lock as a drag.
--
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

-- The key between two others: strictly after `a` and strictly before `b` (either end open: NULL). The digits are 0-9, A-Z, a-z; no key ends in 0, so a
-- key before any other always exists.
CREATE FUNCTION public.flux_order_key_midpoint(a text, b text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    AS $$
DECLARE
  digits constant text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  n integer := 0;
  da integer;
  db integer;
BEGIN
  IF b IS NOT NULL THEN
    WHILE n < length(b) AND coalesce(nullif(substr(a, n + 1, 1), ''), '0') = substr(b, n + 1, 1) LOOP
      n := n + 1;
    END LOOP;
    IF n > 0 THEN
      RETURN substr(b, 1, n) || public.flux_order_key_midpoint(substr(a, n + 1), substr(b, n + 1));
    END IF;
  END IF;
  da := CASE WHEN a = '' THEN 0 ELSE strpos(digits, substr(a, 1, 1)) - 1 END;
  db := CASE WHEN b IS NULL THEN 62 ELSE strpos(digits, substr(b, 1, 1)) - 1 END;
  IF db - da > 1 THEN
    RETURN substr(digits, ((da + db + 1) / 2) + 1, 1);
  END IF;
  IF b IS NOT NULL AND length(b) > 1 THEN
    RETURN substr(b, 1, 1);
  END IF;
  RETURN substr(digits, da + 1, 1) || public.flux_order_key_midpoint(substr(a, 2), NULL);
END;
$$;

CREATE FUNCTION public.flux_order_key_between(a text, b text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
  IF a IS NOT NULL AND b IS NOT NULL AND a COLLATE "C" >= b COLLATE "C" THEN
    RAISE EXCEPTION 'order keys must be given in order' USING ERRCODE = 'check_violation';
  END IF;
  RETURN public.flux_order_key_midpoint(coalesce(a, ''), b);
END;
$$;

ALTER TABLE public.project_work_items ADD COLUMN order_key text COLLATE "C";
UPDATE public.project_work_items AS t SET order_key = lpad(ranked.n::text, 7, '0') || 'V'
  FROM (SELECT id, row_number() OVER (PARTITION BY project_id, status ORDER BY created_at DESC, id DESC) AS n FROM public.project_work_items) AS ranked
  WHERE ranked.id = t.id;
ALTER TABLE public.project_work_items ALTER COLUMN order_key SET NOT NULL;
ALTER TABLE public.project_work_items ADD CONSTRAINT project_work_items_order_key_check CHECK (order_key ~ '^[0-9A-Za-z]{1,64}$' AND order_key !~ '0$');
CREATE INDEX project_work_items_order_idx ON public.project_work_items (project_id, status, order_key, id);

CREATE FUNCTION public.flux_task_order_top() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  top text;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.status = OLD.status OR NEW.order_key IS DISTINCT FROM OLD.order_key) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.order_key IS NOT NULL THEN
    RETURN NEW;
  END IF;
  top := public.flux_order_key_between(NULL, (SELECT min(order_key COLLATE "C") FROM public.project_work_items
    WHERE project_id = NEW.project_id AND status = NEW.status AND id <> NEW.id));
  -- A key before the first one is a character longer every ~6 tasks put on top (a column of finished tasks gets one on every completion): at 24 characters the
  -- column is renumbered under the space's order lock (the same as a drag takes, `task-order.ts`), so a key never reaches the 64 of the check.
  IF length(top) > 24 THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('flux.task-order:' || NEW.project_id::text, 0));
    PERFORM public.flux_compact_order_keys(NEW.project_id, NEW.status);
    top := public.flux_order_key_between(NULL, (SELECT min(order_key COLLATE "C") FROM public.project_work_items
      WHERE project_id = NEW.project_id AND status = NEW.status AND id <> NEW.id));
  END IF;
  NEW.order_key := top;
  RETURN NEW;
END;
$$;
CREATE TRIGGER a_order_top BEFORE INSERT OR UPDATE OF status ON public.project_work_items FOR EACH ROW EXECUTE FUNCTION public.flux_task_order_top();

CREATE FUNCTION public.flux_compact_order_keys(p_project uuid, p_status text) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  changed integer;
BEGIN
  UPDATE public.project_work_items AS t SET order_key = lpad(ranked.n::text, 7, '0') || 'V'
    FROM (SELECT id, row_number() OVER (ORDER BY order_key COLLATE "C", id) AS n FROM public.project_work_items WHERE project_id = p_project AND status = p_status) AS ranked
    WHERE ranked.id = t.id AND t.order_key IS DISTINCT FROM lpad(ranked.n::text, 7, '0') || 'V';
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed;
END;
$$;
