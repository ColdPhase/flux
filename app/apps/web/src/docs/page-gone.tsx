import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../api/client';
import { useStreamEvents } from '../api/stream';
import { useT } from '../i18n';
import { getProject } from '../project/api';
import { Button, useToast } from '../ui';
import { getDoc } from './api';

/**
 * Whether the page was deleted (#941): the space still answers and the page does not. A person who lost the space gets a 404
 * for the space too, which says nothing about the page, so that stays "access ended".
 */
export async function pageIsDeleted(projectId: string, docId: string, signal?: AbortSignal): Promise<boolean> {
  try { await getProject(projectId, signal); } catch { return false; }
  try { await getDoc(docId, signal); return false; } catch (cause) { return cause instanceof ApiError && cause.status === 404; }
}

/**
 * Tells an open page that it was deleted. A space's `project.doc_deleted.v1` event, or the editor's own sign that the server
 * stopped answering for the page (`suspect`), asks the server; the answer stays. `checking` holds back the "access ended"
 * wording for the moment the question takes.
 */
export function usePageGone(projectId: string, docId: string, userId: string, suspect: boolean) {
  const [gone, setGone] = useState(false);
  const [heard, setHeard] = useState(0);
  const [checking, setChecking] = useState(false);
  useStreamEvents(userId, (event) => { if (event.kind === 'project.doc_deleted.v1' && event.objectId === projectId) setHeard((count) => count + 1); });
  const asking = !gone && (suspect || heard > 0);
  useEffect(() => {
    if (!asking) return;
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setChecking(true);
    void pageIsDeleted(projectId, docId, controller.signal).then((deleted) => {
      if (controller.signal.aborted) return;
      if (deleted) setGone(true);
      setChecking(false);
    });
    return () => { controller.abort(); setChecking(false); };
  }, [asking, heard, projectId, docId]);
  return { gone, checking: checking && !gone };
}

/**
 * What an open page becomes when someone deletes it: one plain line, no editor, and the way back to the Wiki. Text this person
 * typed during the visit is theirs to take, since the page and its versions are gone for everyone.
 */
export function PageGone({ projectName, projectId, title, mine }: { projectName: string; projectId: string; title: string; mine: string | null }) {
  const t = useT('docs');
  const toast = useToast();
  const area = useRef<HTMLTextAreaElement>(null);
  async function copy() {
    try { await navigator.clipboard.writeText(mine ?? ''); toast({ message: t('docs.gone.copied'), tone: 'success' }); }
    catch { area.current?.select(); toast({ message: t('docs.gone.selectIt') }); }
  }
  return (
    <div className="wiki-page wiki-empty" data-page-gone="">
      <div role="alert">
        <h2 className="wiki-empty__t">{t('docs.gone.title')}</h2>
        <p className="doc-muted">{t('docs.gone.body', { title, space: projectName })}</p>
      </div>
      {mine ? (
        <section className="wiki-gone__mine" aria-label={t('docs.gone.mine')}>
          <p>{t('docs.gone.kept')}</p>
          <textarea ref={area} aria-label={t('docs.gone.textLabel')} readOnly value={mine} rows={8} />
          <Button variant="secondary" onClick={() => void copy()}>{t('docs.gone.copy')}</Button>
        </section>
      ) : null}
      <div className="wiki-empty__acts">
        <Link className="ui-btn ui-btn--primary" to={`/projects/${projectId}/docs`}>{t('docs.gone.back')}</Link>
      </div>
    </div>
  );
}
