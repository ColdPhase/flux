import { useEffect, useRef, useState } from 'react';
import { LABEL_COLOURS, LABEL_LIMITS, type LabelColour, type SpaceLabel } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Button } from '../ui';
import { useStreamEvents } from '../api/stream';
import { useShellData } from '../app/data';
import { deleteSpaceLabel, listSpaceLabels, updateSpaceLabel } from '../work/api';
import { colourWord } from '../work/taskMarks';
import { useT, type T } from '../i18n';
import '../work/taskFields.css';

const problem = (t: T, cause: unknown) => cause instanceof ApiError && cause.code === 'LABEL_NAME_TAKEN' ? t('people.labels.nameTaken')
  : cause instanceof ApiError && cause.status === 404 ? t('people.labels.gone')
  : cause instanceof ApiError && cause.status === 403 ? t('people.labels.adminsOnly')
  : t('people.labels.saveFailed');

/**
 * Space settings › Labels, for the space's admins (#1694, C-89): each label of the space as a row with its colour dot (a button that opens the seven
 * colours), its name edited where it is read (Enter saves, Esc cancels) and a Delete asked once in place ("Delete Hardware? It comes off 6 tasks.").
 * Deleting takes the label off every task and nothing else; a rename or a colour changes every pill at once. Anyone in the space makes labels from a
 * task's picker, so there is no "new label" here.
 */
export function SpaceLabelsCard({ projectId, onChanged }: { projectId: string; onChanged: (message: string) => void }) {
  const t = useT('people');
  const { me } = useShellData();
  const [labels, setLabels] = useState<SpaceLabel[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void listSpaceLabels(projectId, controller.signal).then((read) => { setLabels(read.labels); setFailed(false); }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [projectId, tick]);
  // A label made from a task's picker, or a count that moved, by anyone in the space.
  useStreamEvents(me.user.id, (event) => {
    if (event.objectType === 'project' && event.objectId === projectId && /^project\.work_/.test(event.kind)) setTick((value) => value + 1);
  }, () => setTick((value) => value + 1));
  const [colouring, setColouring] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  async function change(label: SpaceLabel, command: { name?: string; colour?: LabelColour }, said: string): Promise<boolean> {
    setError('');
    try {
      const stored = await updateSpaceLabel(label.id, command);
      setLabels((now) => (now ?? []).map((one) => one.id === label.id ? { ...one, name: stored.name, colour: stored.colour } : one));
      onChanged(said);
      return true;
    } catch (cause) { setError(problem(t, cause)); if (cause instanceof ApiError && cause.status === 404) setTick((value) => value + 1); return false; }
  }
  async function remove(label: SpaceLabel) {
    setError('');
    try {
      await deleteSpaceLabel(label.id);
      setLabels((now) => (now ?? []).filter((one) => one.id !== label.id));
      setDeleting(null);
      onChanged(t('people.labels.deleted', { name: label.name }));
    } catch (cause) { setError(problem(t, cause)); if (cause instanceof ApiError && cause.status === 404) { setDeleting(null); setTick((value) => value + 1); } }
  }

  return (
    <>
      <h3 className="sset-sec" id="space-labels">{t('people.labels.title')}{labels?.length ? <> <span className="spset__count">{labels.length}</span></> : null}</h3>
      {failed ? <p className="people__notice" role="alert">{t('people.labels.loadFailed')} <Button variant="link" onClick={() => setTick((value) => value + 1)}>{t('people.space.tryAgain')}</Button></p> : null}
      {labels && !labels.length ? <p className="sset-note">{t('people.labels.none')}</p> : null}
      {labels?.length ? (
        <ul className="sset-card splb" aria-label={t('people.labels.listLabel')}>
          {labels.map((label) => (
            <li key={label.id} className="splb__item">
              <div className="splb__row">
                <button type="button" className={`splb__dot lbl--${label.colour}`} aria-label={t('people.labels.colourOf', { name: label.name, colour: colourWord(label.colour) })} aria-haspopup="true" aria-expanded={colouring === label.id}
                  onClick={() => setColouring(colouring === label.id ? null : label.id)} />
                {editing === label.id
                  ? <NameField label={label} onSave={(name) => change(label, { name }, t('people.labels.renamed', { name }))} onClose={() => setEditing(null)} />
                  : <button type="button" className="splb__name" title={t('people.labels.rename')} onClick={() => { setDeleting(null); setEditing(label.id); }}>{label.name}</button>}
                {deleting === label.id ? (
                  <div className="splb__ask" role="group" aria-label={t('people.labels.deleteGroup', { name: label.name })} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setDeleting(null); } }}>
                    <span>{t('people.labels.deleteAsk', { name: label.name, count: label.tasks })}</span>
                    <Button variant="danger" size="sm" autoFocus onClick={() => void remove(label)}>{t('people.labels.delete')}</Button>
                    <Button variant="secondary" size="sm" onClick={() => setDeleting(null)}>{t('people.space.cancel')}</Button>
                  </div>
                ) : <>
                  <span className="splb__n">{t('people.labels.tasks', { count: label.tasks })}</span>
                  <Button variant="quiet" size="sm" aria-label={t('people.labels.deleteAria', { name: label.name })} onClick={() => { setEditing(null); setColouring(null); setDeleting(label.id); }}>{t('people.labels.delete')}</Button>
                </>}
              </div>
              {colouring === label.id ? (
                <div className="splb__colours" role="radiogroup" aria-label={t('people.labels.colourGroup', { name: label.name })} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setColouring(null); } }}>
                  {LABEL_COLOURS.map((colour) => (
                    <button key={colour} type="button" role="radio" aria-checked={colour === label.colour} aria-label={colourWord(colour)} title={colourWord(colour)} className={`lblp__sw lbl--${colour}`}
                      onClick={() => { setColouring(null); if (colour !== label.colour) void change(label, { colour }, t('people.labels.colourChanged', { name: label.name, colour: colourWord(colour) })); }} />
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {error ? <p className="people__notice" role="alert">{error}</p> : null}
    </>
  );
}

/** A label's name where it is read: Enter saves, Esc puts the old name back, leaving the field saves. */
function NameField({ label, onSave, onClose }: { label: SpaceLabel; onSave: (name: string) => Promise<boolean>; onClose: () => void }) {
  const t = useT('people');
  const [text, setText] = useState(label.name);
  const field = useRef<HTMLInputElement>(null);
  const settled = useRef(false);
  useEffect(() => { field.current?.focus({ preventScroll: true }); field.current?.select(); }, []);
  const finish = async (save: boolean) => {
    if (settled.current) return;
    const next = text.trim();
    if (save && next && next !== label.name) {
      settled.current = true;
      if (!await onSave(next)) { settled.current = false; field.current?.focus({ preventScroll: true }); return; }
    } else settled.current = true;
    onClose();
  };
  return (
    <input ref={field} className="splb__field" type="text" aria-label={t('people.labels.nameOf', { name: label.name })} value={text} maxLength={LABEL_LIMITS.name} enterKeyHint="done" autoComplete="off"
      onChange={(event) => setText(event.target.value)} onBlur={() => void finish(true)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') { event.preventDefault(); void finish(true); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); void finish(false); }
      }} />
  );
}
