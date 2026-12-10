import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { LABEL_COLOURS, LABEL_LIMITS, labelKey, type LabelColour, type SpaceLabel, type TaskLabel } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Icon, MEDIA, Overlay, useMediaQuery, usePop } from '../ui';
import { containPointer, useAnchoredLayer } from '../ui/pickerPlace';
import { useBackLayer } from '../ui/backLayer';
import { createSpaceLabel, listSpaceLabels } from './api';
import { ColourDot, colourWord } from './taskMarks';
import './taskFields.css';
import { useT, type T } from '../i18n';

/** The picker's height before it scrolls: 20 lines of the root size, as the property menus do, so it grows with the system's text size. */
const pickerCap = () => 20 * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);

const say = (t: T, cause: unknown) => cause instanceof ApiError && cause.code === 'LABEL_NAME_TAKEN' ? t('taskpanel.labels.taken')
  : cause instanceof ApiError && cause.code === 'LABEL_GUEST_FORBIDDEN' ? t('taskpanel.labels.guest')
  : cause instanceof ApiError && cause.code === 'LABEL_LIMIT' ? t('taskpanel.labels.limit')
  : cause instanceof ApiError && cause.status === 403 ? t('taskpanel.labels.readOnly')
  : t('taskpanel.labels.notMade');

interface BodyProps {
  all: SpaceLabel[] | null;
  failed: boolean;
  chosen: TaskLabel[];
  canCreate: boolean;
  query: string;
  setQuery: (value: string) => void;
  colour: LabelColour;
  setColour: (value: LabelColour) => void;
  active: number;
  setActive: (value: number) => void;
  toggle: (label: TaskLabel) => void;
  create: () => void;
  creating: boolean;
  error: string;
  made: string;
  inputRef: RefObject<HTMLInputElement | null>;
  listId: string;
  autoFocus: boolean;
  rows: SpaceLabel[];
  showCreate: boolean;
  onEscape: () => void;
}

/** The picker's content, the same in the computer's popover and the phone's sheet: search, the space's labels with a box each, and "+ Create label". */
function PickerBody({ all, failed, chosen, canCreate, query, setQuery, colour, setColour, active, setActive, toggle, create, creating, error, made, inputRef, listId, autoFocus, rows, showCreate, onEscape }: BodyProps) {
  const t = useT('taskpanel');
  const full = chosen.length >= LABEL_LIMITS.perTask;
  const options = rows.length + (showCreate ? 1 : 0);
  const optionId = (index: number) => `${listId}-${index}`;
  const key = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); if (options) setActive((active + 1) % options); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); if (options) setActive((active + options - 1) % options); }
    else if (event.key === 'Enter') {
      event.preventDefault(); event.stopPropagation();
      if (active < rows.length && rows[active]) toggle(rows[active]);
      else if (showCreate) create();
    } else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onEscape(); }
  };
  return (
    <>
      <input ref={inputRef} type="search" className="lblp__search" role="combobox" aria-expanded="true" aria-controls={listId} aria-label={t('taskpanel.labels.searchLabel')} aria-activedescendant={options ? optionId(Math.min(active, options - 1)) : undefined}
        placeholder={t('taskpanel.labels.search')} value={query} maxLength={LABEL_LIMITS.name} autoComplete="off" autoCapitalize="off" spellCheck={false} autoFocus={autoFocus} enterKeyHint="done"
        onChange={(event) => { setQuery(event.target.value); setActive(0); }} onKeyDown={key} />
      <div className="lblp__list" id={listId} role="listbox" aria-label={t('taskpanel.labels.list')} aria-multiselectable="true">
        {all === null && !failed ? <p className="lblp__note" role="status">{t('taskpanel.labels.loading')}</p> : null}
        {failed ? <p className="lblp__note" role="alert">{t('taskpanel.labels.loadFailed')}</p> : null}
        {all && !rows.length && !showCreate ? <p className="lblp__note">{query.trim() ? (canCreate ? '' : t('taskpanel.labels.none', { name: query.trim() })) : canCreate ? t('taskpanel.labels.noneYetCreate') : t('taskpanel.labels.noneYet')}</p> : null}
        {rows.map((label, index) => {
          const on = chosen.some((one) => one.id === label.id);
          return (
            <div key={label.id} id={optionId(index)} role="option" aria-selected={on} aria-disabled={!on && full ? true : undefined} data-active={index === active ? '' : undefined}
              className="lblp__row" onMouseMove={() => { if (active !== index) setActive(index); }} onMouseDown={(event) => event.preventDefault()} onClick={() => toggle(label)}>
              <span className="lblp__box" aria-hidden="true">{on ? <Icon name="check" size={12} /> : null}</span>
              <ColourDot colour={label.colour} />
              <span className="lblp__name">{label.name}</span>
              <span className="lblp__n" aria-label={t('taskpanel.labels.tasks', { count: label.tasks })}>{label.tasks}</span>
            </div>
          );
        })}
        {showCreate ? (
          <>
            {rows.length ? <div className="lblp__rule" role="presentation" /> : null}
            <div id={optionId(rows.length)} role="option" aria-selected={false} aria-disabled={creating || full ? true : undefined} data-active={active === rows.length ? '' : undefined}
              className="lblp__row lblp__row--create" onMouseMove={() => { if (active !== rows.length) setActive(rows.length); }} onMouseDown={(event) => event.preventDefault()} onClick={create}>
              <span className="lblp__name">{t('taskpanel.labels.create', { name: query.trim() })}</span>
            </div>
            <div className="lblp__colours" role="radiogroup" aria-label={t('taskpanel.labels.colour')}>
              {LABEL_COLOURS.map((one) => (
                <button key={one} type="button" role="radio" aria-checked={one === colour} aria-label={colourWord(one)} title={colourWord(one)} className={`lblp__sw lbl--${one}`}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => setColour(one)} />
              ))}
            </div>
          </>
        ) : null}
      </div>
      {full ? <p className="lblp__note">{t('taskpanel.labels.atMost', { count: LABEL_LIMITS.perTask })}</p> : null}
      {error ? <p className="lblp__note lblp__note--error" role="alert">{error}</p> : null}
      <span className="ui-vh" role="status">{made}</span>
      <p className="lblp__foot">{canCreate ? t('taskpanel.labels.footCreate') : t('taskpanel.labels.footGuest')}</p>
    </>
  );
}

/**
 * The labels picker (#1694, C-89; the mockup's Pickers board): the trigger is what the caller draws (the panel's 24 px "+", Create's chip); it opens
 * a popover of 280 px under it on a computer and a sheet on a phone, with a search field and the space's labels, each with a box, its colour dot and
 * how many tasks have it. A tick adds the label to the task and unticking takes it off, at once (`onChange` is told the whole list). When the search
 * matches no label, one row, "+ Create label “…”", makes it with the colour chosen below it (Teal first), and the task has it at once. A guest
 * of the company cannot make one. Esc closes the picker, never the panel or the window around it.
 */
export function LabelPicker({ projectId, selected, onChange, canCreate, label, className, children, disabled }: {
  projectId: string;
  /** The task's labels now: the ones the picker shows ticked when it opens. */
  selected: readonly TaskLabel[];
  /** The task's labels after a tick, an untick or a new label: kept ones where they were, a new one last. */
  onChange: (labels: TaskLabel[]) => void;
  canCreate: boolean;
  /** The trigger's accessible name and the sheet's title ("Add a label"). */
  label: string;
  className: string;
  children: ReactNode;
  disabled?: boolean;
}) {
  const t = useT('taskpanel');
  const sheet = useMediaQuery(MEDIA.phone);
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState<SpaceLabel[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [chosen, setChosen] = useState<TaskLabel[]>([...selected]);
  const [query, setQuery] = useState('');
  const [colour, setColour] = useState<LabelColour>('teal');
  const [active, setActive] = useState(0);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const listId = useId();

  const q = labelKey(query);
  const rows = useMemo(() => (all ?? []).filter((one) => !q || labelKey(one.name).includes(q)), [all, q]);
  const showCreate = canCreate && !!q && !!all && !all.some((one) => labelKey(one.name) === q);
  const place = useAnchoredLayer(open, !sheet, button, layer, open && !sheet ? pickerCap() : 0, `${rows.length}:${showCreate}:${all === null}`);
  const pop = usePop(open, { from: place?.side ?? 'below' });
  useBackLayer(open && !sheet, () => setOpen(false));

  const close = () => { setOpen(false); button.current?.focus({ preventScroll: true }); };
  const openPicker = () => {
    setChosen([...selected]); setQuery(''); setActive(0); setError(''); setMade(''); setColour('teal'); setFailed(false);
    setOpen(true);
    const controller = new AbortController();
    void listSpaceLabels(projectId, controller.signal).then((read) => setAll(read.labels), () => { if (!controller.signal.aborted) setFailed(true); });
  };

  // The task's labels as another change left them (a person's own tick goes through `toggle`): what the picker shows follows while it is open.
  const seen = useRef(selected);
  useEffect(() => {
    if (open && seen.current !== selected && selected.map((one) => one.id).join() !== chosen.map((one) => one.id).join()) setChosen([...selected]);
    seen.current = selected;
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || sheet) return undefined;
    const away = (event: PointerEvent) => { if (!button.current?.contains(event.target as Node) && !layer.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open, sheet]);
  // A computer's picker takes the focus once it is in place (it is hidden until then); the phone's sheet takes it through its overlay, without the keyboard.
  const placed = sheet || place !== null;
  useLayoutEffect(() => { if (open && placed && !sheet) input.current?.focus({ preventScroll: true }); }, [open, placed, sheet]);

  function toggle(one: TaskLabel) {
    const on = chosen.some((other) => other.id === one.id);
    if (!on && chosen.length >= LABEL_LIMITS.perTask) return;
    const next = on ? chosen.filter((other) => other.id !== one.id) : [...chosen, { id: one.id, name: one.name, colour: one.colour }];
    setChosen(next);
    setMade(on ? t('taskpanel.labels.tookOff', { name: one.name }) : t('taskpanel.labels.added', { name: one.name }));
    onChange(next);
  }
  async function create() {
    const name = query.trim();
    if (!name || inFlight.current || chosen.length >= LABEL_LIMITS.perTask) return;
    inFlight.current = true; setCreating(true); setError('');
    try {
      const stored = await createSpaceLabel(projectId, { name, colour });
      setAll((now) => [...(now ?? []), stored]);
      const next = [...chosen, { id: stored.id, name: stored.name, colour: stored.colour }];
      setChosen(next); setQuery(''); setActive(0);
      setMade(t('taskpanel.labels.made', { name: stored.name }));
      onChange(next);
      input.current?.focus({ preventScroll: true });
    } catch (cause) { setError(say(t, cause)); }
    finally { inFlight.current = false; setCreating(false); }
  }

  const body = <PickerBody all={all} failed={failed} chosen={chosen} canCreate={canCreate} query={query} setQuery={setQuery} colour={colour} setColour={setColour} active={active} setActive={setActive}
    toggle={toggle} create={() => void create()} creating={creating} error={error} made={made} inputRef={input} listId={listId} autoFocus={false} rows={rows} showCreate={showCreate} onEscape={close} />;
  const style = place ? { top: place.top, left: place.left, maxHeight: place.maxHeight } : { top: 0, left: 0, visibility: 'hidden' as const };
  return (
    <>
      <button ref={button} type="button" className={className ?? 'wd-state'} aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-disabled={disabled || undefined}
        onClick={() => { if (open) setOpen(false); else if (!disabled) openPicker(); }}>{children}</button>
      {sheet ? (
        <Overlay open={open} onClose={() => setOpen(false)} placement="bottom" label={label} className="ui-select-sheet">
          <div className="ui-select-sheet__body lblp lblp--sheet">
            <span className="ui-select-sheet__grab" aria-hidden="true" />
            <h2 className="ui-select-sheet__title" aria-hidden="true">{t('taskpanel.labels.list')}</h2>
            {body}
          </div>
        </Overlay>
      ) : pop.mounted ? createPortal(
        <div {...pop.props} {...containPointer} ref={layer} style={style} data-side={place?.side} className="lblp" role="dialog" aria-label={t('taskpanel.labels.list')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); close(); }
            // The layer is at the end of the page: Tab goes on from the trigger, as if the picker were not there.
            else if (event.key === 'Tab') { button.current?.focus({ preventScroll: true }); setOpen(false); }
          }}>{body}</div>,
        document.body) : null}
    </>
  );
}
