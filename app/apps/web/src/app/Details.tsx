import { useState } from 'react';
import { youLabel } from '../docs/format';
import { useNavigate, useRevalidator } from 'react-router';
import { leaveDm, setDmAiOff } from '../api/direct-messages';
import { Rich, formatList, useT } from '../i18n';
import { useShellData } from './data';
import { Avatar, Button } from '../ui';
import { WorkDetails } from '../work/WorkDetails';
import { AddToDoc } from '../docs/AddToDoc';
import { ProjectOverview } from '../project/ProjectOverview';
import { WorkspacePeople } from '../people/WorkspacePeople';
import type { DetailsView, OwnedView } from './shellContext';
import { PinnedPanel } from '../pins/PinnedPanel';

/**
 * Details: a direct message's people (its own panel, #107), a message's linked objects, or a task, a decision and the other objects the panel
 * shows. A space has no panel of its own (#1419): its people, AI and GitHub are in its settings.
 */
export function Details({ view, dm = null, onBack }: {
  view: Exclude<DetailsView, OwnedView>;
  /** The open direct message (#107): its other people and audience line. */
  dm?: { id: string; kind: 'pair' | 'group'; title: string; me: string; meId: string; people: string[]; peopleIds: string[]; audience: string;
    /** C-73: who turned AI off here; empty while it is on. */
    aiOff: { id: string; name: string }[]; workspaceId: string } | null;
  onBack: () => void;
}) {
  const t = useT('app');
  if (typeof view === 'object' && view.kind === 'add-to-doc') return <AddToDoc key={`${view.from.type}:${view.from.id}`} view={view} />;
  if (typeof view === 'object' && view.kind === 'overview') return <ProjectOverview key={view.messageId} messageId={view.messageId} selection={view.selection} />;
  if (typeof view === 'object' && view.kind === 'people') return <WorkspacePeople key={view.workspaceId} workspaceId={view.workspaceId} onBack={onBack} />;
  if (typeof view === 'object' && view.kind === 'pins') return <PinnedPanel />;
  if (typeof view === 'object') return <WorkDetails view={view} />;
  if (dm) {
    return (
      <div className="details">
        <p className="details__eyebrow">{t('app.details.direct')}</p>
        <h3 className="details__title">{dm.title}</h3>
        {/* Two short sentences say who reads it (#1424); what leaving does is said by Leave itself, when it is pressed. */}
        <p className="details__lead"><Rich area="app" k="app.details.lead" values={{ audience: dm.audience }} components={[<b />]} /></p>
        <section className="details__sec" aria-labelledby="details-dm-people">
          <h4 id="details-dm-people">{t('app.details.people')}</h4>
          <ul className="details__rows">
            <li className="details__person"><Avatar name={dm.me} id={dm.meId} size="md" tone="me" /><b>{youLabel(dm.me, true)}</b></li>
            {dm.people.map((name, index) => <li key={`${name}-${index}`} className="details__person"><Avatar name={name} id={dm.peopleIds[index]} size="md" /><b>{name}</b></li>)}
          </ul>
        </section>
        <DmAi id={dm.id} meId={dm.meId} aiOff={dm.aiOff} workspaceId={dm.workspaceId} />
        <LeaveDm id={dm.id} kind={dm.kind} />
      </div>
    );
  }
  // Only a direct message has a panel of its own; every other place has no Details (#871, #1419).
  return null;
}

/** Who turned AI off, by first name, in the language's way of listing ("Ada, Bo and Cy"); a removed person keeps their whole label. */
const firstNames = (by: readonly { name: string }[]) =>
  formatList(by.map((person) => /\(removed\)$/.test(person.name) ? person.name : person.name.trim().split(/\s+/)[0] || person.name));

/**
 * "AI off" in this conversation (C-73, #1591): anyone in it can turn it off, and each takes back only their own, so AI stays off while
 * anyone keeps it. An encrypted company has AI always off and no switch.
 */
function DmAi({ id, meId, aiOff, workspaceId }: { id: string; meId: string; aiOff: { id: string; name: string }[]; workspaceId: string }) {
  const t = useT('app');
  const revalidator = useRevalidator();
  const { workspaces } = useShellData();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (workspaces.find((space) => space.id === workspaceId)?.encryption) return null;
  const mine = aiOff.some((person) => person.id === meId);
  const others = aiOff.filter((person) => person.id !== meId);
  async function change(off: boolean) {
    setBusy(true); setError('');
    try { await setDmAiOff(id, off); revalidator.revalidate(); }
    catch { setError(off ? t('app.details.aiOffFailed') : t('app.details.aiOnFailed')); }
    finally { setBusy(false); }
  }
  return (
    <section className="details__sec" aria-labelledby="details-dm-ai">
      <h4 id="details-dm-ai">{t('app.details.ai')}</h4>
      <p className="details__ai">
        {!aiOff.length ? t('app.details.aiAnyone')
          : mine && !others.length ? t('app.details.aiYouOff')
          : mine ? t('app.details.aiYouAndOff', { names: firstNames(others) })
          : t('app.details.aiOthersOff', { names: firstNames(others), single: others.length === 1 ? 'yes' : 'no' })}
      </p>
      <Button variant="secondary" busy={busy} onClick={() => void change(!mine)}>{mine ? t('app.details.aiBackOn') : t('app.details.aiTurnOff')}</Button>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}

/** Leaving a DM (#107) ends access at once, so it asks first and says what happens. */
function LeaveDm({ id, kind }: { id: string; kind: 'pair' | 'group' }) {
  const t = useT('app');
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function leave() {
    setBusy(true); setError('');
    try {
      await leaveDm(id);
      navigate('/dm', { replace: true });
      revalidator.revalidate();
    } catch { setError(t('app.details.leaveFailed')); setBusy(false); }
  }
  return (
    <section className="details__sec" aria-label={t('app.details.leave')}>
      {confirm ? (
        <div role="group" aria-label={t('app.details.leaveThis')} className="details__confirm">
          <p>{kind === 'pair' ? t('app.details.leavePair') : t('app.details.leaveGroup')}</p>
          <div className="details__actions">
            <Button variant="danger" busy={busy} onClick={() => void leave()}>{t('app.details.leave')}</Button>
            <Button variant="secondary" onClick={() => setConfirm(false)}>{t('app.details.cancel')}</Button>
          </div>
          {error ? <p role="alert">{error}</p> : null}
        </div>
      ) : <Button variant="quiet" className="details__leave" onClick={() => setConfirm(true)}>{t('app.details.leaveConversation')}</Button>}
    </section>
  );
}
