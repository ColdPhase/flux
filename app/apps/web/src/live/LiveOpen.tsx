import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { originOf } from '../place/origin';
import { NotAvailable } from '../app/NotAvailable';
import { Spinner } from '../ui';
import { useT } from '../i18n';
import { anchorPath } from './anchors';
import { getSession } from './api';

/**
 * `/projects/:projectId/live/:sessionId` — the link of an invitation in the inbox (#116/#62).
 * It opens the work the session is about, with the invitation as one quiet card there.
 * Access is checked again now; an ended or hidden session says so without details.
 */
export function LiveOpen() {
  const t = useT('live');
  const { projectId = '', sessionId = '' } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  // The origin the invitation's link was followed from survives the redirect to the session's anchor (#592).
  const origin = useRef(originOf(useLocation().state));
  const [failed, setFailed] = useState(false);
  const invitationId = search.get('invitation');

  useEffect(() => {
    const controller = new AbortController();
    getSession(sessionId, controller.signal).then((session) => {
      if (session.projectId !== projectId || session.state === 'ended' || session.state === 'ending') { setFailed(true); return; }
      navigate(anchorPath(session), { replace: true, state: invitationId || origin.current ? { ...(invitationId ? { liveInvitation: { sessionId: session.id, invitationId } } : {}), ...(origin.current ? { origin: origin.current } : {}) } : null });
    }, (error: unknown) => {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setFailed(true);
    });
    return () => controller.abort();
  }, [projectId, sessionId, invitationId, navigate]);

  if (!failed) return <div className="lv-opening"><Spinner label={t('live.open.opening')} /></div>;
  return <NotAvailable title={t('live.open.closed')} back={{ to: `/projects/${projectId}`, label: t('live.open.back') }} />;
}
