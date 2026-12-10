import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { WORK_LIMITS } from '@flux/contracts';
import { Button, MEDIA, useMediaQuery } from '../ui';
import { useT } from '../i18n';
import { MarkdownDocument } from '../docs/MarkdownDocument';
import { glue, useReferenceChips, type NamedPerson } from '../app/MessageText';
import { GrowingTextarea } from '../ui/GrowingTextarea';

/**
 * A task's description, as Markdown (#1671, C-81): drawn by the one document renderer (MarkdownDocument, #1663: the Wiki's reading, as a
 * Markdown file is) with its line breaks and a message's chips, and edited where it is read.
 * A click on it, its Edit or "Add a description" (when empty) opens the raw Markdown as a growing field with Save and Cancel; Esc cancels,
 * ⌘/Ctrl+Enter or leaving the field saves, at the version the person saw (the panel's `onSave`). The field stays open with the person's text
 * until the save is confirmed, so a refused or conflicting save can be tried again. On the phone's sheet a long description shows its first
 * lines with "More", so the title and the state stay in view. With no description its words have no place to take, so "+ Add a description" is the
 * quiet line of the other "Add" lines below the rows (`addSlot`): the half sheet of a phone shows every row on opening, and a line above them would push one off.
 */
export function DescriptionField({ value: stored, editable, people, addSlot, onEdit, onDraftChange, onSave }: {
  value: string; editable: boolean; people: readonly NamedPerson[]; addSlot: HTMLElement | null;
  onEdit?: () => void; onDraftChange?: () => void; onSave: (text: string) => Promise<boolean>;
}) {
  // What was just saved shows at once; the stored value takes over when the panel has read it back.
  const t = useT('taskpanel');
  const [saved, setSaved] = useState<{ from: string; text: string } | null>(null);
  const value = saved && saved.from === stored ? saved.text : stored;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [original, setOriginal] = useState(value);
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const attempted = useRef<string | null>(null);
  const edits = useRef(0);
  const labelId = useId();
  const phone = useMediaQuery(MEDIA.phone);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const text = useRef<HTMLDivElement>(null);
  const clamped = phone && !expanded;
  const chips = useReferenceChips({ people });
  // A chip keeps the punctuation it touches on its line, as in a message.
  const words = (run: string, key: string) => glue(chips(run, key), key);
  // Whether the first lines hide more: measured with the clamp on, and again when the words or the window change.
  useLayoutEffect(() => {
    const node = text.current;
    if (!node || !phone) { setOverflows(false); return undefined; }
    const measure = () => setOverflows(node.scrollHeight > node.clientHeight + 1 || expanded);
    measure();
    const observer = new ResizeObserver(() => requestAnimationFrame(measure));
    observer.observe(node);
    return () => observer.disconnect();
  }, [value, phone, expanded, editing]);
  useLayoutEffect(() => {
    const node = field.current;
    if (!editing || !node) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);
  }, [editing]);

  const open = () => { setDraft(value); setOriginal(value); setEditing(true); attempted.current = null; onEdit?.(); };
  function leave() {
    setEditing(false);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  }
  async function save(fromBlur: boolean) {
    if (saving) return;
    const next = draft.trim();
    if (next === value.trim()) { leave(); return; }
    // Leaving the field after a failed attempt does not send the same text again by itself.
    if (fromBlur && attempted.current === next) return;
    attempted.current = next;
    setSaving(true);
    const edit = edits.current;
    const ok = await onSave(next);
    setSaving(false);
    if (ok) { attempted.current = null; setSaved({ from: stored, text: next }); if (edits.current === edit) leave(); }
  }
  function cancel() {
    attempted.current = null;
    setDraft(value);
    leave();
  }
  // A press on the words opens the field, but one on a link or a chip in them does what it says.
  const press = (event: MouseEvent<HTMLDivElement>) => {
    if (!editable || (event.target as Element).closest('a, button, [data-ref]') || window.getSelection()?.toString()) return;
    open();
  };

  if (editing) {
    return (
      <div className="wd-desc wd-desc--editing" ref={frame}
        onBlur={(event) => { if (!(event.relatedTarget instanceof Node && frame.current?.contains(event.relatedTarget))) void save(true); }}>
        <span className="ui-vh" id={labelId}>{t('taskpanel.desc.srLabel')}</span>
        <GrowingTextarea ref={field} aria-labelledby={labelId} className="wd-desc__field" rows={3} maxLength={WORK_LIMITS.outcome} value={draft} aria-busy={saving}
          placeholder={t('taskpanel.desc.placeholder')}
          onChange={(event) => { edits.current++; onDraftChange?.(); setDraft(event.target.value); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save(false); }
            else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); }
          }} />
        {value !== original ? <p className="wd-muted">{t('taskpanel.desc.changed')}</p> : null}
        <div className="wd-desc__acts">
          <Button variant="secondary" size="sm" onMouseDown={(event) => event.preventDefault()} onClick={cancel}>{t('taskpanel.action.cancel')}</Button>
          <Button variant="primary" size="sm" busy={saving} onMouseDown={(event) => event.preventDefault()} onClick={() => void save(false)}>{t('taskpanel.action.save')}</Button>
          <span className="wd-desc__hint">{phone ? '' : t('taskpanel.desc.hint')}</span>
        </div>
      </div>
    );
  }
  if (!value) {
    return editable && addSlot ? createPortal(<div className="wd-actions wd-adddesc"><Button ref={opener} variant="quiet" icon="plus" onClick={open}>{t('taskpanel.desc.add')}</Button></div>, addSlot) : null;
  }
  return (
    <div className="wd-desc" data-clamped={clamped && overflows ? '' : undefined}>
      {/* The words are the target of a click that edits; the keyboard reaches the same through Edit below. */}
      <div ref={text} className={`wd-desc__text${clamped ? ' wd-desc__text--clamped' : ''}${editable ? ' wd-desc__text--editable' : ''}`} onClick={press}>
        <div className="doc-prose wd-desc__doc"><MarkdownDocument text={value} words={words} headingLevel={4} /></div>
      </div>
      {(phone && (overflows || expanded)) || editable ? (
        <div className="wd-desc__acts">
          {phone && (overflows || expanded) ? <Button variant="quiet" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? t('taskpanel.desc.less') : t('taskpanel.desc.more')}</Button> : null}
          {editable ? <Button ref={opener} variant="quiet" size="sm" className="wd-desc__edit" onClick={open}>{t('taskpanel.desc.edit')}</Button> : null}
        </div>
      ) : null}
    </div>
  );
}
