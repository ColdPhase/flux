import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { TASK_PRIORITIES, type TaskPriority, type TaskRepeat, type WorkStatus } from '@flux/contracts';
import { StatusGlyph } from '../ui';
import { Morph } from '../ui/Morph';
import { DateField } from '../ui/DateField';
import { STATUS_LABEL, TASK_STATES, dueLabel, statusPhrase } from './format';
import { PropertyMenu } from './PropertyMenu';
import { PriorityMark, priorityWord } from './taskMarks';
import { useT } from '../i18n';
import { RepeatPicker } from './RepeatPicker';
import { repeatText } from './repeatText';
import { isTyping } from '../ui/keys';
import { useAutoGrow } from '../ui/useAutoGrow';

// The parts of the task panel that are edited where they are read (F-026 S9, S10): the state with
// keys 1-5, and the title. Neither has a Save button; both save when the person is done.

/** The digits `1`-`4` pick a state while the panel is open and nothing is being typed. */
export function useStateKeys(enabled: boolean, choose: (status: WorkStatus) => void) {
  const latest = useRef(choose);
  useEffect(() => { latest.current = choose; });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const status = TASK_STATES[Number(event.key) - 1];
      if (!status || event.key.length !== 1) return;
      const target = event.target as HTMLElement | null;
      if (isTyping(target) || target?.closest('[role="dialog"]:not(#details)')) return;
      // Only while the focus is in the panel or nowhere in particular.
      if (target && target !== document.body && !target.closest('#details')) return;
      event.preventDefault();
      latest.current(status);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [enabled]);
}

/**
 * The task's state: one row whose value opens the four states with their keys, on a computer and on a phone alike (#868).
 * Choosing changes it at once; the panel offers Undo. A dropped task shows as Done with its note.
 */
export function StatusControl({ status, dropped, disabled, onChoose }: { status: WorkStatus; dropped?: boolean; disabled?: boolean; onChoose: (status: WorkStatus) => void }) {
  const t = useT('work');
  const options = TASK_STATES.map((value, index) => ({ value, label: STATUS_LABEL[value], key: String(index + 1), icon: <StatusGlyph status={value} size={16} /> }));
  return (
    <PropertyMenu label={t('work.field.status')} value={status} options={options} disabled={disabled} onChoose={(value) => onChoose(value as WorkStatus)}>
      <StatusGlyph status={status} size={16} /><Morph value={status}>{statusPhrase({ status, dropped })}</Morph>
    </PropertyMenu>
  );
}

/**
 * The task's priority (#1693, C-89): one row whose value opens the four, each with its mark and its key 1 to 4 (Urgent, High, Normal, Low), the chosen one
 * checked, and Normal saying "no mark on the card". It is a mark and a filter; it never sorts a column. Create's chip opens the same menu.
 */
export function PriorityControl({ priority, disabled, onChoose }: { priority: TaskPriority; disabled?: boolean; onChoose: (priority: TaskPriority) => void }) {
  const t = useT('work');
  const options = TASK_PRIORITIES.map((value, index) => ({ value, label: priorityWord(value), key: String(index + 1), icon: <PriorityMark priority={value} dash />, hint: value === 'normal' ? t('work.field.noMark') : undefined }));
  return (
    <PropertyMenu label={t('work.field.priority')} value={priority} options={options} disabled={disabled} checks onChoose={(value) => onChoose(value as TaskPriority)}>
      <PriorityMark priority={priority} dash /><span>{priorityWord(priority)}</span>
    </PropertyMenu>
  );
}

export { dueLabel } from './format';
const todayKey = () => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; };

/**
 * The due day, edited where it is read: "Add a date" or the day; a click opens the date field with its calendar (a popover on a
 * computer, the sheet on a phone), where a day, Today, Tomorrow or Clear saves at once and a typed "14 Nov" saves with Enter.
 * Esc or a press outside leaves it unchanged. Past its day and not finished, the word says so.
 */
export function DueField({ value, editable, finished, disabled, onSave, repeat = null, number, onRepeat }: {
  value: string | null; editable: boolean; finished: boolean; disabled?: boolean; onSave: (day: string | null) => Promise<boolean>;
  /** How the task repeats (#1698): "↻ Every 2 weeks on Friday" after the day, and the picker's Repeat section when `onRepeat` is given. */
  repeat?: TaskRepeat | null; number?: number; onRepeat?: (rule: TaskRepeat | null) => Promise<boolean>;
}) {
  const t = useT('work');
  const [editing, setEditing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  // The editor is left. Focus goes back to the "Due" button only when it was inside the editor or its calendar (a key closed it, or a
  // day was chosen), so nothing is on `body` once they are gone; a press elsewhere (the composer, the Status menu) took focus where
  // the person meant to go, and it stays there.
  const restore = useRef(false);
  const leave = (how: 'close' | 'away' = 'close') => {
    setEditing(false);
    restore.current = how !== 'away';
  };
  // The frame is asked for once the button is back: a day saved after its request answers can render after a frame asked for at once,
  // and that frame found no button to focus (the editor stands in its place until then).
  useLayoutEffect(() => {
    if (editing || !restore.current) return undefined;
    restore.current = false;
    const frame = requestAnimationFrame(() => {
      const now = document.activeElement;
      if (!now || now === document.body) opener.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [editing]);
  const late = !!value && !finished && value < todayKey();
  const text = value ? dueLabel(value) : t('work.due.add');
  const again = repeat ? <span className="wd-muted"> · ↻ {repeatText(repeat)}</span> : null;
  if (!editable) return <span className="wd-value">{value ? <>{text}{late ? <span className="wd-muted">{t('work.due.late')}</span> : null}{again}</> : <span className="wd-muted">{t('work.due.none')}</span>}</span>;
  if (!editing) {
    return (
      <button ref={opener} type="button" className="wd-state wd-due" aria-label={value ? t('work.due.aria', { text, repeat: repeat ? 'yes' : 'no', words: repeat ? repeatText(repeat).toLowerCase() : '' }) : t('work.due.addAria')} aria-disabled={disabled || undefined} onClick={() => { if (!disabled) setEditing(true); }}>
        <span className={value ? undefined : 'wd-muted'}>{text}</span>{late ? <span className="wd-muted">{t('work.due.late')}</span> : null}{again}
      </button>
    );
  }
  return (
    <span className="wd-due-edit" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); leave(); } }}>
      <DateField aria-label={t('work.due.date')} value={value ?? ''} clearable defaultOpen onDismiss={(how) => leave(how)}
        extra={onRepeat && number !== undefined ? <RepeatPicker number={number} dueOn={value} repeat={repeat} disabled={disabled} onChoose={onRepeat} /> : undefined}
        onChange={(next) => void onSave(next || null).then((ok) => { if (ok) leave(); })} />
    </span>
  );
}

/**
 * The title, edited where it is read: it looks like the heading, a click or Enter makes it a field,
 * Enter or leaving it saves, Esc puts the old title back. The field stays open with the person's
 * text until the save is confirmed, so a failed save can be retried without retyping.
 */
export function TitleField({ title, editable, onEdit, onDraftChange, onSave }: { title: string; editable: boolean; onEdit?: () => void; onDraftChange?: () => void; onSave: (title: string) => Promise<boolean> }) {
  const t = useT('work');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [original, setOriginal] = useState(title);
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const labelId = useId();
  const attempted = useRef<string | null>(null);
  const edits = useRef(0);
  useLayoutEffect(() => {
    const el = field.current;
    if (!editing || !el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);
  useAutoGrow(field, draft, editing);

  function leave() {
    setEditing(false);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  }
  async function save(fromBlur: boolean) {
    const next = draft.trim();
    if (saving) return;
    if (!next || next === title) { leave(); return; }
    // Leaving the field after a failed attempt does not send the same text again by itself.
    if (fromBlur && attempted.current === next) return;
    attempted.current = next;
    setSaving(true);
    const edit = edits.current;
    const ok = await onSave(next);
    setSaving(false);
    if (ok) { attempted.current = null; if (edits.current === edit) leave(); }
  }
  function cancel() {
    attempted.current = null;
    setDraft(title);
    leave();
  }
  if (!editable) return <h3 className="details__title">{title}</h3>;
  return (
    <h3 className="details__title wd-title">
      {editing ? (
        <>
          <span className="ui-vh" id={labelId}>{t('work.title.label')}</span>
          <textarea ref={field} aria-labelledby={labelId} rows={1} maxLength={200} value={draft} className="wd-title__field" aria-busy={saving}
            onChange={(event) => { edits.current++; onDraftChange?.(); setDraft(event.target.value.replace(/\n/g, ' ')); }}
            onBlur={() => void save(true)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void save(false); }
              else if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); cancel(); }
            }} />
          {title !== original ? <span className="wd-muted">{t('work.title.now', { title })}</span> : null}
        </>
      ) : (
        <button ref={opener} type="button" className="wd-title__text" title={t('work.title.edit')} onClick={() => { setDraft(title); setOriginal(title); setEditing(true); onEdit?.(); }}>{title}</button>
      )}
    </h3>
  );
}
