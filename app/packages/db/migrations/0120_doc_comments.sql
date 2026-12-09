-- Comments on a passage of a Wiki page (C-85, #1648; founder direction, Hubert, 2026-12-08). A thread is stored apart from the page's Markdown:
-- starting, answering, resolving or reopening one never changes the page's text and never makes a version.
--
-- - `doc_comments` is the thread: its page, who started it, the passage's words when it started (`quote`, sealed in an encrypted space like a
--   message's words), the page's version then, and where the passage is in the page's shared text (Yjs). The place is one of:
--   - two Yjs relative positions (`anchor_start`, `anchor_end`, base64; ids and an association, no text) in the generation `anchor_generation`;
--   - two offsets (`anchor_from`, `anchor_to`) into the first text of `anchor_generation`, when a native write (an agent's or the API's whole
--     text, Add to docs) started that generation and the server carried the passage into it; they name the server's first insert of that
--     generation, so they read as relative positions once it is open;
--   - nothing: the passage was not found in the new text (on removed text). A passage whose words are all deleted inside one generation keeps
--     its positions, which then meet: on removed text for every replica, also after an Undo of that deletion (C-85 (17)).
-- - `doc_comment_messages` are its messages, in order: who wrote them (a person; `via` names the local client that posted for them, LC-2), the
--   words (sealed like a message's) and when.
-- - Deleting a page, its space or its company takes its threads (the foreign keys cascade); deleting a person empties `author_id` and
--   `resolved_by`, and the thread names a former member.
-- - Search: each message is a row of kind `comment` (the thread's id as its object, the page as its parent, the space as its audience), so a
--   comment's words find its thread with the space's own rule; an encrypted space's rows are placeholders, as for its messages.
--
-- v0.2.2 data: there are no comments; the two tables are new and empty, and nothing is converted. The search kinds gain `comment`.
-- It waits at most 5 s for a table's lock (C-68 (4)): API and worker are stopped during an upgrade, so a wait means another session holds it.
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.doc_comments (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    doc_id uuid NOT NULL,
    author_id text,
    quote text NOT NULL,
    started_version integer NOT NULL,
    anchor_generation uuid,
    anchor_start text,
    anchor_end text,
    anchor_from integer,
    anchor_to integer,
    resolved_at timestamp with time zone,
    resolved_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT doc_comments_pkey PRIMARY KEY (id),
    CONSTRAINT doc_comments_identity UNIQUE (workspace_id, project_id, doc_id, id),
    CONSTRAINT doc_comments_doc_fkey FOREIGN KEY (workspace_id, project_id, doc_id)
        REFERENCES public.project_materials(workspace_id, project_id, id) ON DELETE CASCADE,
    CONSTRAINT doc_comments_author_fkey FOREIGN KEY (author_id) REFERENCES public.auth_users(id) ON DELETE SET NULL,
    CONSTRAINT doc_comments_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES public.auth_users(id) ON DELETE SET NULL,
    CONSTRAINT doc_comments_anchor CHECK (
        (anchor_generation IS NULL AND anchor_start IS NULL AND anchor_end IS NULL AND anchor_from IS NULL AND anchor_to IS NULL)
        OR (anchor_generation IS NOT NULL AND anchor_start IS NOT NULL AND anchor_end IS NOT NULL AND anchor_from IS NULL AND anchor_to IS NULL)
        OR (anchor_generation IS NOT NULL AND anchor_start IS NULL AND anchor_end IS NULL AND anchor_from IS NOT NULL AND anchor_to IS NOT NULL
            AND anchor_from >= 0 AND anchor_to > anchor_from)),
    CONSTRAINT doc_comments_resolved CHECK (resolved_at IS NOT NULL OR resolved_by IS NULL)
);
CREATE INDEX doc_comments_doc_idx ON public.doc_comments (doc_id, created_at DESC);
CREATE INDEX doc_comments_author_idx ON public.doc_comments (author_id);
CREATE INDEX doc_comments_resolved_by_idx ON public.doc_comments (resolved_by);
CREATE TRIGGER z_sealed_backstop BEFORE INSERT OR UPDATE ON public.doc_comments FOR EACH ROW
    WHEN (public.workspace_sealed(new.workspace_id)) EXECUTE FUNCTION public.flux_sealed_backstop('workspace_id', 'quote');

CREATE TABLE public.doc_comment_messages (
    id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    doc_id uuid NOT NULL,
    comment_id uuid NOT NULL,
    author_id text,
    via text,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT doc_comment_messages_pkey PRIMARY KEY (id),
    CONSTRAINT doc_comment_messages_comment_fkey FOREIGN KEY (workspace_id, project_id, doc_id, comment_id)
        REFERENCES public.doc_comments(workspace_id, project_id, doc_id, id) ON DELETE CASCADE,
    CONSTRAINT doc_comment_messages_author_fkey FOREIGN KEY (author_id) REFERENCES public.auth_users(id) ON DELETE SET NULL
);
CREATE INDEX doc_comment_messages_comment_idx ON public.doc_comment_messages (comment_id, created_at, id);
CREATE INDEX doc_comment_messages_author_idx ON public.doc_comment_messages (author_id);
CREATE TRIGGER z_sealed_backstop BEFORE INSERT OR UPDATE ON public.doc_comment_messages FOR EACH ROW
    WHEN (public.workspace_sealed(new.workspace_id)) EXECUTE FUNCTION public.flux_sealed_backstop('workspace_id', 'body');

-- A thread's events (`project.doc_comment_posted.v1`, `.resolved.v1`) carry the page's, the thread's and the message's ids; in an encrypted space
-- an event's data holds only ids, keys the registry knows and sealed values, so the new key `commentId` is registered here (the others are).
INSERT INTO public.event_data_keys (key) VALUES ('commentId') ON CONFLICT DO NOTHING;

ALTER TABLE public.search_documents DROP CONSTRAINT search_documents_kind_check;
ALTER TABLE public.search_documents ADD CONSTRAINT search_documents_kind_check CHECK (kind = ANY (ARRAY['project'::text, 'message'::text,
  'dm_message'::text, 'doc'::text, 'work'::text, 'decision'::text, 'sketch'::text, 'thought'::text, 'person'::text, 'file'::text,
  'comment'::text]));

-- A comment's message is a search row with the space's audience; it goes with the message (and so with its thread, page and space).
CREATE FUNCTION public.search_index_doc_comment_message() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN DELETE FROM search_documents WHERE doc_key = 'comment:' || OLD.id; RETURN OLD; END IF;
  PERFORM search_put('comment:' || NEW.id, 'comment', NEW.workspace_id, 'project:' || NEW.project_id, NEW.project_id, NEW.comment_id::text,
    NEW.doc_id, NULL, NULL, '', NEW.body, CASE WHEN NEW.author_id IS NULL THEN NULL ELSE 'human' END, NEW.author_id, NEW.created_at);
  RETURN NEW;
END $$;
CREATE TRIGGER search_index AFTER INSERT OR DELETE OR UPDATE ON public.doc_comment_messages FOR EACH ROW
    EXECUTE FUNCTION public.search_index_doc_comment_message();
