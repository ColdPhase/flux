import { useCallback, useEffect, useRef, useState } from 'react';
import { DOC_COMMENT_EVENTS, type DocComment } from '@flux/contracts';
import { useStreamEvents } from '../api/stream';
import { listComments } from './api';

/**
 * A Wiki page's comment threads (C-85, #1648), read with the page and again when one is posted or resolved in its space (the stream's event
 * names the space only) and when the page's shared text starts a new generation (the server carried the passages into it). Null until read,
 * and while the page has no shared text (live editing off): then the page has no comments.
 */
export function useDocComments(projectId: string, docId: string, userId: string, enabled: boolean, generation: string | null) {
  const [threads, setThreads] = useState<DocComment[] | null>(null);
  const reading = useRef<AbortController | null>(null);
  const read = useCallback(() => {
    if (!enabled) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    listComments(docId, controller.signal).then((items) => { if (!controller.signal.aborted) setThreads(items); }, () => undefined);
  }, [docId, enabled]);
  useEffect(() => {
    if (!enabled) return undefined;
    read();
    return () => reading.current?.abort();
  }, [enabled, read]);
  // A new generation carried the passages into it, so they are read again. The room starting (no generation, then its first) did not: the read
  // made as the page opened already has what the server holds, and a second one made the page ask for its comments twice (#1690).
  const lastGeneration = useRef({ docId, generation });
  useEffect(() => {
    const before = lastGeneration.current;
    lastGeneration.current = { docId, generation };
    if (enabled && before.docId === docId && before.generation !== null && before.generation !== generation) read();
  }, [docId, generation, enabled, read]);
  useStreamEvents(userId, (event) => {
    if (event.objectId === projectId && (event.kind === DOC_COMMENT_EVENTS.posted || event.kind === DOC_COMMENT_EVENTS.resolved)) read();
  }, read);
  /** A thread as a change answered it, in its place (a new one first). */
  const put = useCallback((thread: DocComment) => {
    setThreads((list) => {
      const rest = (list ?? []).filter((item) => item.id !== thread.id);
      return list?.some((item) => item.id === thread.id) ? (list ?? []).map((item) => (item.id === thread.id ? thread : item)) : [thread, ...rest];
    });
  }, []);
  return { threads: enabled ? threads : null, read, put };
}
