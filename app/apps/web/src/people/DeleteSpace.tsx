import { useState } from 'react';
import { ApiError } from '../api/client';
import { Button, Icon, MEDIA, Overlay, useMediaQuery } from '../ui';
import { deleteProject } from '../project/api';
import { deleteEncryptedSpace } from '../encryption/api';
import { Rich, useT } from '../i18n';
import './space.css';

/** A space to erase. An encrypted space (F-030) is erased through its internal workspace, whose id `id` then is (C-24). */
export interface DeletableSpace { id: string; name: string; encrypted?: boolean }

/**
 * The confirmation before a space is erased (F-037, #874): it names the space and says what goes. Deleting always waits for an OK
 * (Prostota principle 6). The button keeps the destructive style, a 1 px outline, never the inverted fill.
 */
export function DeleteSpaceDialog({ space, onClose, onDeleted }: { space: DeletableSpace | null; onClose: () => void; onDeleted: (id: string, name: string) => void }) {
  const t = useT('people');
  const phone = useMediaQuery(MEDIA.phone);
  return (
    <Overlay open={space !== null} onClose={onClose} placement={phone ? 'bottom' : 'center'} label={t('people.delete.label')} className="delspace-win">
      {/* On the phone it is a sheet like every other, with the same grabber to pull it down (round 14, as the For later and decision sheets). */}
      {space && phone ? <div className="ui-grabber" aria-hidden="true"><span /></div> : null}
      {space ? <DeleteSpace key={space.id} space={space} onClose={onClose} onDeleted={onDeleted} /> : null}
    </Overlay>
  );
}

function DeleteSpace({ space, onClose, onDeleted }: { space: DeletableSpace; onClose: () => void; onDeleted: (id: string, name: string) => void }) {
  const t = useT('people');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  async function erase() {
    if (busy) return;
    setBusy(true); setProblem('');
    try {
      await (space.encrypted ? deleteEncryptedSpace(space.id) : deleteProject(space.id));
      onDeleted(space.id, space.name);
    } catch (error) {
      // Already gone (someone else deleted it first): the list shows it as it is now.
      if (error instanceof ApiError && error.status === 404) { onDeleted(space.id, space.name); return; }
      setProblem(error instanceof ApiError && error.code === 'EVERYONE_CANNOT_BE_DELETED' ? t('people.delete.everyone')
        : t('people.delete.failed'));
      setBusy(false);
    }
  }
  return (
    <div className="delspace" role="alertdialog" aria-labelledby="delspace-title" aria-describedby="delspace-text">
      {/* The head of every window that asks: its title and × (as New space), so it closes the way the others do (round 14). */}
      <div className="newspace__head">
        <h2 id="delspace-title">{t('people.delete.title', { name: space.name })}</h2>
        <button type="button" className="newspace__x" aria-label={t('people.delete.close')} onClick={onClose}><Icon name="x" size={18} /></button>
      </div>
      <p id="delspace-text"><Rich area="people" k="people.delete.text" values={{ name: space.name, encrypted: space.encrypted ? 'yes' : 'no' }} components={[<b />]} /></p>
      {problem ? <p role="alert" className="newspace__error"><Icon name="alert" size={14} />{problem}</p> : null}
      <div className="newspace__foot">
        <Button variant="secondary" onClick={onClose}>{t('people.delete.cancel')}</Button>
        <Button variant="danger" busy={busy} onClick={() => void erase()}>{t('people.delete.button', { name: space.name })}</Button>
      </div>
    </div>
  );
}
