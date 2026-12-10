import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { NO_OWNER_FILTER, TASK_PRIORITIES, type ProjectPerson, type SpaceLabel, type TaskDueFilter, type TaskPriority } from '@flux/contracts';
import { Button, Icon, MEDIA, Overlay, SearchField, useMediaQuery, usePop } from '../ui';
import { containPointer, useAnchoredLayer } from '../ui/pickerPlace';
import { useBackLayer } from '../ui/backLayer';
import { listProjectPeople } from '../project/data';
import { listSpaceLabels } from './api';
import { noOwnerWord } from './format';
import { ColourDot, PriorityMark, priorityWord } from './taskMarks';
import { t as say, useT } from '../i18n';
import { GROUP_BYS, GROUP_BY_WORDS, NO_FILTER, filterCount, isFiltered, toggled, type GroupBy, type TaskFilter } from './taskFilter';
import type { TaskMode } from './taskMode';
import './taskToolbar.css';

/**
 * The Tasks toolbar (C-93, #1696): on the computer one row, `[Search] [Mine] [This week] [Urgent] [active choices ×] … [Filter (n)] [View ▾] [+ Task]`; on the phone the
 * search, a 44 px Filter and a 44 px View, then the chips in one row that scrolls sideways. Mine, This week and Urgent are toggles (pressed is ink); Filter opens People,
 * Labels, Due and Priority (a popover; a sheet on the phone); View chooses Board or List and what the List is grouped by. The same controls are in the same
 * places in both views (founder rule); the filters are in the address, so Back, Forward and a shared link restore them.
 */
const DUE_KEYS: Record<TaskDueFilter, string> = { overdue: 'work.group.overdue', today: 'work.group.today', week: 'work.group.thisWeek', none: 'work.group.noDate' };
const dueWord = (due: TaskDueFilter) => say(DUE_KEYS[due]);
const DUE_ORDER: TaskDueFilter[] = ['overdue', 'today', 'week', 'none'];
const pickerCap = () => 24 * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);

const LayerContext = createContext<{ close: () => void; sheet: boolean }>({ close: () => undefined, sheet: false });

/** A button that opens a layer: a popover next to it on the computer, a bottom sheet on the phone. */
function Layer({ label, buttonLabel, className, trigger, badge, children, onOpen }: { label: string; buttonLabel: string; className: string; trigger: ReactNode; badge?: number; onOpen?: () => void;
  children: ReactNode }) {
  const sheet = useMediaQuery(MEDIA.phone);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const place = useAnchoredLayer(open, !sheet, button, layer, open && !sheet ? pickerCap() : 0, open);
  const pop = usePop(open, { from: place?.side ?? 'below' });
  useBackLayer(open && !sheet, () => setOpen(false));
  const close = () => { setOpen(false); button.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!open || sheet) return undefined;
    const away = (event: PointerEvent) => { if (!button.current?.contains(event.target as Node) && !layer.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open, sheet]);
  // The layer takes focus in the same commit as it is shown, on its first control or, failing that, itself (as live/Popover does).
  useLayoutEffect(() => { if (open && !sheet && place) (layer.current?.querySelector<HTMLElement>('input, [role="radio"][tabindex="0"], button') ?? layer.current)?.focus({ preventScroll: true }); }, [open, sheet, place === null]); // eslint-disable-line react-hooks/exhaustive-deps
  // Escape closes it wherever the focus is that opened it: WebKit does not focus a clicked button, and can drop the focus the layer took to the page.
  useEffect(() => {
    if (!open || sheet) return undefined;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const at = document.activeElement;
      if (at && at !== document.body && !layer.current?.contains(at) && at !== button.current) return;
      event.preventDefault();
      setOpen(false);
      button.current?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, sheet]);
  const style = place ? { top: place.top, left: place.left, maxHeight: place.maxHeight } : { top: 0, left: 0, visibility: 'hidden' as const };
  return (
    <>
      <Button ref={button} variant="outline" size="sm" className={className} aria-label={buttonLabel} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => { if (open) setOpen(false); else { onOpen?.(); setOpen(true); } }}>
        {trigger}{badge ? <span className="tb-badge" aria-hidden="true">{badge}</span> : null}
      </Button>
      {sheet ? (
        <Overlay open={open} onClose={() => setOpen(false)} placement="bottom" label={label} className="ui-select-sheet">
          <div className="ui-select-sheet__body tbl tbl--sheet">
            <span className="ui-select-sheet__grab" aria-hidden="true" />
            <h2 className="ui-select-sheet__title" aria-hidden="true">{label}</h2>
            <LayerContext.Provider value={{ close, sheet: true }}>{children}</LayerContext.Provider>
          </div>
        </Overlay>
      ) : pop.mounted ? createPortal(
        <div {...pop.props} {...containPointer} ref={layer} style={style} data-side={place?.side} className="tbl" role="dialog" aria-label={label} tabIndex={-1}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); close(); }
            else if (event.key === 'Tab') { button.current?.focus({ preventScroll: true }); setOpen(false); }
          }}><LayerContext.Provider value={{ close, sheet: false }}>{children}</LayerContext.Provider></div>,
        document.body) : null}
    </>
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: () => void; children: ReactNode }) {
  return <label className="tbl__row"><input type="checkbox" checked={checked} onChange={onChange} />{children}</label>;
}

function FilterBody({ projectId, filter: current, onFilter, shown, all }: { projectId: string; filter: TaskFilter; onFilter: (next: TaskFilter) => void;
  shown: number | null; all: number | null }) {
  const t = useT('work');
  const { close, sheet } = useContext(LayerContext);
  const [people, setPeople] = useState<ProjectPerson[] | null>(null);
  const [labels, setLabels] = useState<SpaceLabel[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void listProjectPeople(projectId, controller.signal).then(setPeople, () => setPeople([]));
    void listSpaceLabels(projectId, controller.signal).then((read) => setLabels(read.labels), () => setLabels([]));
    return () => controller.abort();
  }, [projectId]);
  // A box ticks at once, in every browser: the filter shown is what the person chose last until the address (the filter's home) lands it. Each choice
  // builds on the one before it, not on an earlier address that lands late; an address that none of the choices made (Back, a link) is followed at once.
  // (useOptimistic gave the old value back as soon as its own transition ended, before the router's navigation had landed.)
  const [chosen, setChosen] = useState<{ filter: TaskFilter; sent: string[] } | null>(null);
  const [landed, setLanded] = useState(current);
  if (current !== landed) {
    setLanded(current);
    if (chosen) {
      const at = chosen.sent.indexOf(JSON.stringify(current));
      setChosen(at >= 0 && at < chosen.sent.length - 1 ? { filter: chosen.filter, sent: chosen.sent.slice(at + 1) } : null);
    }
  }
  const filter = chosen?.filter ?? current;
  const apply = (next: TaskFilter) => { setChosen((now) => ({ filter: next, sent: [...(now?.sent ?? []), JSON.stringify(next)] })); onFilter(next); };
  const set = (change: Partial<TaskFilter>) => apply({ ...filter, ...change });
  const personKey = (person: Pick<ProjectPerson, 'kind' | 'id'>) => `${person.kind}:${person.id}`;
  return (
    <div className="tbf">
      <section aria-labelledby="tbf-people"><h3 id="tbf-people" className="tbl__h">{t('work.toolbar.people')}</h3>
        {(people ?? []).map((person) => <Check key={personKey(person)} checked={filter.people.includes(personKey(person))} onChange={() => set({ people: toggled(filter.people, personKey(person)) })}>{person.name}{person.kind === 'agent' ? <span className="tbl__n">{t('work.toolbar.agentTag')}</span> : null}</Check>)}
        <Check checked={filter.people.includes(NO_OWNER_FILTER)} onChange={() => set({ people: toggled(filter.people, NO_OWNER_FILTER) })}>{noOwnerWord()}</Check>
      </section>
      {labels && labels.length ? <section aria-labelledby="tbf-labels"><h3 id="tbf-labels" className="tbl__h">{t('work.mark.labels')}</h3>
        {labels.map((label) => <Check key={label.id} checked={filter.labels.includes(label.id)} onChange={() => set({ labels: toggled(filter.labels, label.id) })}><ColourDot colour={label.colour} />{label.name}<span className="tbl__n">{label.tasks}</span></Check>)}
      </section> : null}
      <section aria-labelledby="tbf-due"><h3 id="tbf-due" className="tbl__h">{t('work.groupBy.due')}</h3>
        {DUE_ORDER.map((due) => <Check key={due} checked={filter.due.includes(due)} onChange={() => set({ due: toggled(filter.due, due) })}>{dueWord(due)}</Check>)}
      </section>
      <section aria-labelledby="tbf-priority"><h3 id="tbf-priority" className="tbl__h">{t('work.field.priority')}</h3>
        {TASK_PRIORITIES.map((priority) => <Check key={priority} checked={filter.priority.includes(priority)} onChange={() => set({ priority: toggled(filter.priority, priority) })}>
          <PriorityMark priority={priority} dash={priority === 'normal'} />{priorityWord(priority)}</Check>)}
      </section>
      <div className="tbl__foot">
        <Button variant="link" size="sm" disabled={!isFiltered(filter)} onClick={() => apply(NO_FILTER)}>{t('work.toolbar.clear')}</Button>
        <span className="tbl__n" role="status">{shown !== null && all !== null && isFiltered(filter) ? t('work.toolbar.shownOf', { shown, all }) : all !== null ? t('work.toolbar.total', { all }) : ''}</span>
        {sheet ? <Button variant="primary" size="sm" onClick={close}>{t('work.toolbar.finish')}</Button> : null}
      </div>
    </div>
  );
}

function ViewBody({ mode, onMode, group, onGroup }: { mode: TaskMode; onMode: (mode: TaskMode) => void; group: GroupBy; onGroup: (group: GroupBy) => void }) {
  const t = useT('work');
  const { close } = useContext(LayerContext);
  const radios = useRef<HTMLDivElement>(null);
  const onRadioKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const next: TaskMode = mode === 'board' ? 'list' : 'board';
    onMode(next);
    requestAnimationFrame(() => radios.current?.querySelector<HTMLElement>(`[data-mode="${next}"]`)?.focus());
  };
  const bys = useId();
  return (
    <div className="tbv">
      <h3 className="tbl__h">{t('work.toolbar.showAs')}</h3>
      <div className="seg tb-mode" role="radiogroup" aria-label={t('work.toolbar.showAs')} ref={radios} onKeyDown={onRadioKey}>
        {(['board', 'list'] as const).map((value) => (
          <button key={value} type="button" role="radio" className="seg__b" data-mode={value} aria-checked={mode === value} tabIndex={mode === value ? 0 : -1}
            onClick={() => { onMode(value); close(); }}>{value === 'board' ? t('work.toolbar.board') : t('work.toolbar.list')}</button>
        ))}
      </div>
      <h3 className="tbl__h" id={bys}>{t('work.toolbar.groupBy')}</h3>
      <div role="radiogroup" aria-labelledby={bys} className="tbv__groups">
        {GROUP_BYS.map((by) => (
          <Button key={by} variant="quiet" size="sm" role="radio" aria-checked={group === by} className="tbv__by" onClick={() => { onGroup(by); onMode('list'); close(); }}>
            <span className="tbv__mark" aria-hidden="true">{group === by ? <Icon name="check" size={14} /> : null}</span>{GROUP_BY_WORDS[by]}
          </Button>
        ))}
      </div>
    </div>
  );
}

export interface TaskToolbarProps {
  projectId: string; mode: TaskMode; onMode: (mode: TaskMode) => void; group: GroupBy; onGroup: (group: GroupBy) => void;
  query: string; onQuery: (query: string) => void; mine: boolean; onMine: (mine: boolean) => void;
  filter: TaskFilter; onFilter: (next: TaskFilter) => void; labelNames: ReadonlyMap<string, string>; personNames: ReadonlyMap<string, string>;
  shown: number | null; all: number | null; onNew: () => void; phone: boolean;
}

export function TaskToolbar({ projectId, mode, onMode, group, onGroup, query, onQuery, mine, onMine, filter, onFilter, labelNames, personNames, shown, all, onNew, phone }: TaskToolbarProps) {
  const t = useT('work');
  const week = filter.due.includes('week'), urgent = filter.priority.includes('urgent');
  const n = filterCount(filter);
  // The active choices the quick chips do not show, each with its × (the chips themselves are pressed).
  const active: { key: string; text: string; remove: () => void }[] = [
    ...filter.people.map((entry) => ({ key: `p:${entry}`, text: entry === NO_OWNER_FILTER ? noOwnerWord() : personNames.get(entry) ?? t('work.toolbar.someone'), remove: () => onFilter({ ...filter, people: toggled(filter.people, entry) }) })),
    ...filter.labels.map((entry) => ({ key: `l:${entry}`, text: labelNames.get(entry) ?? t('work.toolbar.labelFallback'), remove: () => onFilter({ ...filter, labels: toggled(filter.labels, entry) }) })),
    ...filter.due.filter((entry) => entry !== 'week').map((entry) => ({ key: `d:${entry}`, text: dueWord(entry), remove: () => onFilter({ ...filter, due: toggled(filter.due, entry) }) })),
    ...filter.priority.filter((entry): entry is TaskPriority => entry !== 'urgent').map((entry) => ({ key: `r:${entry}`, text: priorityWord(entry), remove: () => onFilter({ ...filter, priority: toggled(filter.priority, entry) }) })),
  ];
  const viewWord = mode === 'board' ? t('work.toolbar.board') : group === 'status' ? t('work.toolbar.list') : t('work.toolbar.listBy', { group: GROUP_BY_WORDS[group] });
  const anything = n > 0 || mine;
  return (
    <div className="tb-bar tb-bar--filters">
      <SearchField className="tb-search" iconSize={14} aria-label={t('work.toolbar.search')} placeholder={phone ? t('work.toolbar.searchShort') : t('work.toolbar.search')} autoComplete="off" maxLength={200}
        value={query} onValue={onQuery}
        onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.preventDefault(); event.stopPropagation(); onQuery(''); } }} />
      <div className="tb-chips" role="group" aria-label={t('work.toolbar.quick')}>
        <Button variant="outline" size="sm" icon="person" className="tb-chip tb-mine" aria-pressed={mine} onClick={() => onMine(!mine)}>{t('work.toolbar.mine')}</Button>
        <Button variant="outline" size="sm" className="tb-chip" aria-pressed={week} onClick={() => onFilter({ ...filter, due: toggled(filter.due, 'week') })}>{dueWord('week')}</Button>
        <Button variant="outline" size="sm" className="tb-chip" aria-pressed={urgent} onClick={() => onFilter({ ...filter, priority: toggled(filter.priority, 'urgent') })}>{priorityWord('urgent')}</Button>
        {active.map((chip) => (
          <span key={chip.key} className="tb-active">{chip.text}<Button variant="quiet" size="sm" className="tb-active__x" aria-label={t('work.toolbar.remove', { text: chip.text })} onClick={chip.remove}><Icon name="x" size={12} /></Button></span>
        ))}
        {anything ? <Button variant="link" size="sm" className="tb-clear" onClick={() => { onFilter(NO_FILTER); onMine(false); }}>{t('work.toolbar.clear')}</Button> : null}
        {anything && shown !== null && all !== null ? <span className="tb-count" role="status">{t('work.toolbar.shownOf', { shown, all })}</span> : null}
      </div>
      <Layer label={t('work.toolbar.filter')} buttonLabel={n ? t('work.toolbar.filterChosen', { n }) : t('work.toolbar.filter')} className="tb-btn tb-filter" badge={n} trigger={<><Icon name="sliders" size={14} /><span className="tb-btn__t">{t('work.toolbar.filter')}</span></>}>
        <FilterBody projectId={projectId} filter={filter} onFilter={onFilter} shown={shown} all={all} />
      </Layer>
      <Layer label={t('work.toolbar.view')} buttonLabel={t('work.toolbar.viewIs', { word: viewWord })} className="tb-btn tb-view" trigger={<><Icon name={mode === 'board' ? 'grid' : 'list'} size={14} /><span className="tb-btn__t tb-btn__t--view"><span className="tb-btn__sizer" aria-hidden="true">{t('work.toolbar.board')} ▾</span><span>{viewWord} <span aria-hidden="true">▾</span></span></span></>}>
        <ViewBody mode={mode} onMode={onMode} group={group} onGroup={onGroup} />
      </Layer>
      {/* "+ Task" is the right end of this row on every computer and tablet, in both views and every orientation (§7 Tasks, rule 7, #1366);
          the phone's floating "+" is its one Create, so the row hides it there. */}
      <Button variant="secondary" icon="plus" className="tb-add" onClick={onNew}><span aria-hidden="true">{t('work.toolbar.task')}</span><span className="ui-vh">{t('work.toolbar.newTask')}</span></Button>
    </div>
  );
}
