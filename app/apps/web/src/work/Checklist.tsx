import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { CHECKLIST_LIMITS, checklistCounts, type ChecklistItem, type NamedPrincipal } from '@flux/contracts';
import { Button, Icon, IconButton, useToast } from '../ui';
import { ApiError } from '../api/client';
import { writeNow } from '../ui/focusField';
import { addChecklistItem, changeChecklistItem, removeChecklistItem } from './api';
import './taskFields.css';
import { useT } from '../i18n';

/**
 * A task's checklist (#1692, C-89; the mockup's task panel and phone task): it replaces "Done when". "Checklist", how many are ticked and a thin bar;
 * each item is a box and its words. A tap or Space on the box ticks it, and a ticked item reads in `--t2` with who ticked it at the right (an agent
 * by its name, "Ada's Planner"). The words are edited where they are read: a click opens a one-line field, Enter or leaving it saves, Esc cancels, and
 * the × deletes. "+ Add an item" opens a field where Enter adds the item and the field stays for the next, and Esc closes it. Every change is made on
 * the one item as it is now, with no version to match, so two people ticking at once both land; ticking writes no line in the discussion.
 * The panel shows a change at once and then reads the task again. Deleting an item is the one change that is not as quick to take back as to make: its toast
 * offers Undo (design README principle 6), which puts the item back where it was.
 */
export function Checklist({ taskId, version, items, writable, me, ticker, reload, onFail }: {
  taskId: string;
  /** The task's version as the panel shows it: what is shown here of a change made just now is kept until the task has been read again. */
  version: number;
  items: readonly ChecklistItem[];
  writable: boolean;
  /** Whoever is ticking: their name goes on the item at once, before the server's answer. */
  me: NamedPrincipal;
  /** How a ticker is named: "Ada", "You", "Ada's Planner". */
  ticker: (by: NamedPrincipal) => ReactNode;
  reload: () => void;
  onFail: (cause: unknown) => void;
}) {
  const t = useT('taskpanel');
  // What a change just made looks like, until the task is read again (its version moves past the one it was made on).
  const [mine, setMine] = useState<{ items: ChecklistItem[]; since: number } | null>(null);
  const shown = mine && version <= mine.since ? mine.items : [...items];
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const heading = useId();
  const toast = useToast();
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const { done, total } = checklistCounts(shown);
  const adder = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const show = (next: ChecklistItem[]) => setMine({ items: next, since: version });
  async function run(request: () => Promise<unknown>, next: ChecklistItem[]): Promise<boolean> {
    show(next);
    try { await request(); reload(); return true; }
    catch (cause) { setMine(null); onFail(cause); reload(); return false; }
  }
  const tick = (item: ChecklistItem) => {
    const on = !item.done;
    void run(() => changeChecklistItem(taskId, item.id, { done: on }),
      shown.map((one) => one.id === item.id ? { ...one, done: on, doneBy: on ? me : null, doneAt: on ? new Date().toISOString() : null } : one));
  };
  const rename = async (item: ChecklistItem, text: string): Promise<boolean> => {
    const next = text.trim();
    if (!next || next === item.text) return true;
    show(shown.map((one) => one.id === item.id ? { ...one, text: next } : one));
    try { await changeChecklistItem(taskId, item.id, { text: next }); reload(); return true; }
    catch (cause) { setMine(null); onFail(cause); reload(); return false; }
  };
  const remove = (item: ChecklistItem, at: number) => {
    // Focus goes to the box of the next item (or the previous one, or "+ Add an item"), so the keyboard keeps its place.
    requestAnimationFrame(() => {
      const boxes = list.current?.querySelectorAll<HTMLButtonElement>('.chk__box');
      (boxes?.[Math.min(at, (boxes?.length ?? 1) - 1)] ?? adder.current)?.focus({ preventScroll: true });
    });
    setEditing(null);
    void run(() => removeChecklistItem(taskId, item.id), shown.filter((one) => one.id !== item.id)).then((ok) => {
      if (ok) toast({ message: t('taskpanel.checklist.deleted'), action: { label: t('taskpanel.action.undo'), key: 'Z', onClick: () => void putBack(item, at) } });
    });
  };
  /** Undo of a delete: the item comes back with its id and words in its place; it is ticked again only when the person undoing had ticked it (never as someone else). */
  async function putBack(item: ChecklistItem, at: number) {
    try {
      await addChecklistItem(taskId, { text: item.text, id: item.id, at });
      if (item.done && item.doneBy?.kind === me.kind && item.doneBy.id === me.id) await changeChecklistItem(taskId, item.id, { done: true });
    } catch (cause) {
      toast({ message: cause instanceof ApiError && cause.message ? cause.message : t('taskpanel.checklist.undoFailed'), tone: 'danger' });
    }
    if (alive.current) reload();
  }
  const add = async (text: string, id: string): Promise<boolean> => {
    const next = shown.length < CHECKLIST_LIMITS.items ? text.trim() : '';
    if (!next) return false;
    show([...shown, { id, text: next, done: false, doneBy: null, doneAt: null }]);
    try { await addChecklistItem(taskId, { text: next, id }); reload(); return true; }
    catch (cause) { setMine(null); onFail(cause); reload(); return false; }
  };

  if (!shown.length && !writable) return null;
  const full = shown.length >= CHECKLIST_LIMITS.items;
  return (
    <section className="details__sec chk" aria-labelledby={shown.length ? heading : undefined} aria-label={shown.length ? undefined : t('taskpanel.checklist.heading')} data-checklist="">
      {shown.length ? (
        <h4 id={heading} className="chk__head">{t('taskpanel.checklist.heading')}<span className="chk__n">{t('taskpanel.checklist.count', { done, total })}</span>
          <span className="chk__bar" role="progressbar" aria-label={t('taskpanel.checklist.progress')} aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}><span style={{ width: `${Math.round((done / total) * 100)}%` }} /></span>
        </h4>
      ) : null}
      {shown.length ? (
        <ul className="chk__list" ref={list}>
          {shown.map((item, index) => (
            <li key={item.id} className={`chk__item${item.done ? ' is-done' : ''}${editing === item.id ? ' is-editing' : ''}`} data-item-id={item.id}>
              {writable
                ? <button type="button" role="checkbox" aria-checked={item.done} className="chk__box" aria-label={t('taskpanel.checklist.itemTicked', { ticked: item.done && item.doneBy ? 'yes' : 'no', text: item.text, name: item.doneBy?.name ?? '' })} onClick={() => tick(item)}>{item.done ? <Icon name="check" size={12} /> : null}</button>
                : <span className="chk__box" role="img" aria-label={item.done ? t('taskpanel.checklist.ticked') : t('taskpanel.checklist.notTicked')}>{item.done ? <Icon name="check" size={12} /> : null}</span>}
              {editing === item.id
                ? <ItemField item={item} onSave={(text) => rename(item, text)} onClose={() => setEditing(null)} />
                : writable
                  ? <button type="button" className="chk__text" title={t('taskpanel.checklist.edit')} onClick={() => setEditing(item.id)}>{item.text}</button>
                  : <span className="chk__text chk__text--still">{item.text}</span>}
              {item.done && item.doneBy && editing !== item.id ? <span className="chk__who" aria-hidden="true">{ticker(item.doneBy)}</span> : null}
              {writable ? <IconButton icon="x" size={14} label={t('taskpanel.checklist.delete', { text: item.text })} className="chk__x" onClick={() => remove(item, index)} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {writable ? (adding
        ? <AddItem onAdd={add} onClose={() => { setAdding(false); requestAnimationFrame(() => adder.current?.focus({ preventScroll: true })); }} full={full} />
        : full ? <p className="wd-muted chk__full">{t('taskpanel.checklist.atMost', { count: CHECKLIST_LIMITS.items })}</p>
          : <div className="wd-actions wd-addsub"><Button ref={adder} variant="quiet" icon="plus" onClick={() => setAdding(true)}>{t('taskpanel.checklist.add')}</Button></div>) : null}
    </section>
  );
}

/** An item's words in a one-line field, in the place they were read: Enter saves, Esc puts the old words back, leaving the field saves. */
function ItemField({ item, onSave, onClose }: { item: ChecklistItem; onSave: (text: string) => Promise<boolean>; onClose: () => void }) {
  const t = useT('taskpanel');
  const [text, setText] = useState(item.text);
  const field = useRef<HTMLInputElement>(null);
  const settled = useRef(false);
  useEffect(() => { field.current?.focus({ preventScroll: true }); field.current?.setSelectionRange(item.text.length, item.text.length); }, [item.text.length]);
  const finish = async (save: boolean) => {
    if (settled.current) return;
    settled.current = true;
    if (save) await onSave(text);
    onClose();
  };
  return (
    <input ref={field} className="chk__field" type="text" aria-label={t('taskpanel.checklist.item')} value={text} maxLength={CHECKLIST_LIMITS.text} enterKeyHint="done" autoComplete="off"
      onChange={(event) => setText(event.target.value.replace(/\n/g, ' '))} onBlur={() => void finish(true)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') { event.preventDefault(); void finish(true); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); void finish(false); }
      }} />
  );
}

/** "+ Add an item": a one-line field; Enter adds the item and the field stays for the next one, Esc closes it, as "+ Add a subtask" does. */
function AddItem({ onAdd, onClose, full }: { onAdd: (text: string, id: string) => Promise<boolean>; onClose: () => void; full: boolean }) {
  const t = useT('taskpanel');
  const [text, setText] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  // A retry of the same words after a lost answer adds once: the item's id stays until it is added.
  const id = useRef(crypto.randomUUID());
  const labelId = useId();
  async function submit() {
    const words = text.trim();
    if (!words || inFlight.current) return;
    inFlight.current = true;
    const ok = await onAdd(words, id.current);
    inFlight.current = false;
    if (ok) { id.current = crypto.randomUUID(); setText(''); }
    requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
  }
  return (
    <form className="wd-addsub__form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label className="ui-vh" htmlFor={labelId}>{t('taskpanel.checklist.new')}</label>
      <input ref={field} id={labelId} type="text" className="wd-addsub__field" maxLength={CHECKLIST_LIMITS.text} value={text} autoFocus={writeNow} enterKeyHint="done" autoComplete="off"
        placeholder={full ? t('taskpanel.checklist.full') : t('taskpanel.checklist.hint')} disabled={full && !text}
        onChange={(event) => setText(event.target.value.replace(/\n/g, ' '))}
        onKeyDown={(event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onClose(); } }} />
      <Button variant="quiet" size="sm" onClick={onClose}>{t('taskpanel.action.done')}</Button>
    </form>
  );
}
