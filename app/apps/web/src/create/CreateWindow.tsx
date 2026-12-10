import { Suspense, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode, type Ref, type TextareaHTMLAttributes } from 'react';
import { youLabel } from '../docs/format';
import { useSpaceAi } from '../ai/spaceAi';
import { useLocation, useNavigate, useRevalidator } from 'react-router';
import { CHECKLIST_LIMITS, LABEL_LIMITS, PRIORITY_WORDS, TASK_PRIORITIES, WORK_LIMITS, type CreateWorkCommand, type LinkableRef, type Project, type ProjectPerson, type TaskLabel, type TaskPriority } from '@flux/contracts';
import { ApiError } from '../api/client';
import { useIntentKeys } from '../api/intent-keys';
import { getProject } from '../project/api';
import { listProjectPeople } from '../project/data';
import { useShellData } from '../app/data';
import { firstName, personLabel, startsSpaces } from '../people/api';
import { readDraft, useDraft, writeDraft } from '../drafts/store';
import { NewSpaceForm } from '../project/NewSpace';
import { awaitField, isTyping } from '../ui/keys';
import '../app/settings.css';
import '../people/space.css';
import { lastSpace } from '../app/lastSpace';
import { useShellActions, type CreateRequest } from '../app/shellContext';
import { searchFlux } from '../search/api';
import { Avatar, Button, Icon, Kreska, MEDIA, Overlay, SearchField, Spinner, Tabs, useMediaQuery, useToast } from '../ui';
import { Select, Option, OptionGroup } from '../ui/Select';
import { DateField } from '../ui/DateField';
import { dueLabel } from '../work/format';
import { createDoc, docUrl } from '../docs/api';
import { holdTyping } from '../docs/typeAhead';
import { useCloseBelow } from './closeBeside';
import { createWork, proposeDecision, withdrawDecision } from '../work/api';
import { holdProposal } from '../work/heldProposals';
import { useWorkChoices } from '../work/useDetailReads';
import { PropertyMenu } from '../work/PropertyMenu';
import { LabelPicker } from '../work/LabelPicker';
import { LabelPill, PriorityMark } from '../work/taskMarks';
import { WorkPagination } from '../work/WorkPagination';
import { useCreatedToast, WORK_CREATION_UNDONE_EVENT } from '../work/taskState';
import { SpaceFace } from '../ui/SpaceFace';
import { leaveFocusToDestination } from '../ui/Overlay';
import { returnFocusToObject } from '../ui/SidePanel';
import './create.css';
import { touchFirst, writeNow } from '../ui/focusField';
import { GrowingTextarea } from '../ui/GrowingTextarea';
import { useAutoGrow } from '../ui/useAutoGrow';
import { currentLanguage, loadArea, useT } from '../i18n';

// The one Create window (F-026 S3, #345, #521): the computer's centred window and the phone's bottom sheet hold the
// same tabs and fields, whether it opens from New / C, Tasks, a message's menu or the phone's "+". Task is the default;
// Decision and Page are tabs in the same window, and the typed text goes with the person between them. The fourth type, Space, is
// the last tab and opens its own window (Name, People, AI, Encrypted), since it is made in the company and needs no space chosen.
// The same four on every device (#867, C-75): Task, Decision, Page and Space. A message is written in the composer, so it is not one.

// The words are asked for as this code arrives, so the window finds them ready when it first opens (the area's own file is a chunk).
void loadArea(currentLanguage(), 'create');

const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A one-line field shows a carried text on one line (its words, not its line breaks) and leaves the text itself as it is. */
const flat = (text: string) => text.replace(/\s*\n\s*/g, ' ');
const oneLine = (text: string) => flat(text).trim();

type Kind = 'task' | 'decision' | 'page';
/** The New space window is not one of the four panels: it has its own title, Name and Cancel (F-037, S20). */
type Shown = Kind | 'space';
const KINDS: { id: Shown; labelKey: string; nameKey: string; manual?: boolean }[] = [
  { id: 'task', labelKey: 'create.kind.task', nameKey: 'create.name.task' },
  { id: 'decision', labelKey: 'create.kind.decision', nameKey: 'create.name.decision' },
  { id: 'page', labelKey: 'create.kind.page', nameKey: 'create.name.page' },
  // Space leaves the panels for a window of its own, so the arrow keys only move focus to it; Enter, Space or a click opens it.
  { id: 'space', labelKey: 'create.kind.space', nameKey: 'create.name.space', manual: true },
];

interface CreateHostProps { request: CreateRequest | null; onClose: () => void; onTask?: (projectId: string) => void }

/** Mounted once by the shell; `request` is what the person asked to create, or null while closed. Its words come with it: until they are here it shows nothing. */
export function CreateHost(props: CreateHostProps) {
  return <Suspense fallback={null}><Host {...props} /></Suspense>;
}

function Host({ request, onClose, onTask }: CreateHostProps) {
  const t = useT('create');
  const phone = useMediaQuery(MEDIA.phone);
  // The new space opens with the cursor in its composer on a computer (`focusComposerOnArrival`); what is typed on the way is kept for it.
  const touch = useMediaQuery(MEDIA.touch);
  // Each opening starts on Task (F-026 S3), or on Space while the person has none, since a task needs one (#763 FR-2);
  // the window is named after the tab it shows, so no heading repeats the tab.
  const { projects, workspace } = useShellData();
  // A guest cannot start spaces, so with none of their own they open on Task like anyone else, and Space is not one of their tabs (#1424).
  // A guest with no space yet is offered no New at all (C-75): a task, a decision and a page each need a space they cannot make.
  const opening: Shown = startsSpaces(workspace) && (request?.kind === 'space' || !projects.length) ? 'space'
    : request?.kind === 'decision' ? 'decision' : request?.kind === 'page' ? 'page' : 'task';
  const [chosen, setChosen] = useState<{ request: CreateRequest | null; kind: Shown; name?: string }>({ request: null, kind: 'task' });
  const kind = chosen.request === request ? chosen.kind : opening;
  const navigate = useNavigate();
  return (
    <Overlay open={request !== null} onClose={onClose} placement={phone ? 'bottom' : 'center'} label={t(KINDS.find((item) => item.id === kind)!.nameKey)}
      className={kind === 'space' ? 'newspace-win' : 'create'}>
      {request ? (kind === 'space'
        ? <NewSpaceForm initialName={chosen.request === request && chosen.name !== undefined ? chosen.name : oneLine(request.title ?? '').slice(0, WORK_LIMITS.title)} onCancel={onClose} onCreated={(project) => { if (!touch) awaitField(); onClose(); void navigate(`/projects/${project.id}`); }} />
        : <CreateBody request={request} phone={phone} kind={kind} onKind={(next) => setChosen({ request, kind: next })} onSpace={(name) => setChosen({ request, kind: 'space', name })} onClose={onClose} onTask={onTask} />) : null}
    </Overlay>
  );
}

/** The text the window carries between its tabs, and how a panel says it was used. */
interface Carried {
  text: string;
  set(text: string): void;
  /** Read when a create starts; after it succeeds, `made` clears the kept draft only if it still reads the same. */
  begin(): { text: string; revision: number };
  made(snapshot: { text: string; revision: number }): void;
}

/** A panel's ids and whether its tab is the selected one. */
interface PanelIds { id: string; tab: string; field: string; active: boolean }

function CreateBody({ request, phone, kind, onKind, onSpace, onClose, onTask }: { request: CreateRequest; phone: boolean; kind: Kind; onKind: (kind: Kind) => void; onSpace: (name: string) => void; onClose: () => void; onTask?: (projectId: string) => void }) {
  const t = useT('create');
  const { me, projects, workspace } = useShellData();
  // What can be made here and nothing else (#1424): a guest starts no space.
  const startsOne = startsSpaces(workspace);
  const kinds = useMemo(() => (startsOne ? KINDS : KINDS.filter((item) => item.id !== 'space')).map((item) => ({ id: item.id, label: t(item.labelKey), manual: item.manual })), [startsOne, t]);
  const location = useLocation();
  const here = location.pathname.match(/^\/projects\/([^/]+)/)?.[1];
  const known = (id: string | undefined) => (id && projects.some((project) => project.id === id) ? id : undefined);
  // The space asked for, the one you are in, else the one you last worked in, else the first of the list (#1438 point 6).
  const [projectId, setProjectId] = useState(() => known(request.projectId) ?? known(here) ?? known(lastSpace(me.user.id) ?? undefined) ?? projects[0]?.id ?? '');
  const prefix = useId();
  // One text for every tab: a task's title, a message, a decision, a project's name (#521). A blank window keeps
  // it as this project's draft on this device, so closing the window or switching tabs never loses it; a window opened
  // with text (a message, ⌘K) holds it for this opening.
  const prefilled = request.title !== undefined || !!request.sources?.length;
  const draft = useDraft(me.user.id, `project-work:${projectId || 'none'}`);
  const [own, setOwn] = useState(request.title || '');
  const carried: Carried = {
    text: prefilled ? own : draft.text,
    set: (text) => { if (prefilled) setOwn(text); else draft.setText(text); },
    begin: () => ({ text: draft.text, revision: draft.revision }),
    made: (snapshot) => { if (!prefilled) draft.clearIfMatches(snapshot.text, snapshot.revision); },
  };
  // The typed text goes with the person to the project the picker shows; that project's own kept draft is never overwritten.
  const changeProject = (id: string) => {
    if (id === projectId) return;
    if (!prefilled && draft.text && !readDraft(me.user.id, `project-work:${id}`).trim()) {
      writeDraft(me.user.id, `project-work:${id}`, draft.text);
      draft.clear();
    }
    setProjectId(id);
  };
  const ids = (id: Kind): PanelIds => ({ id: `${prefix}-${id}`, tab: `${prefix}-tab-${id}`, field: `${prefix}-${id}-field`, active: kind === id });
  // A pointer on a tab goes on to its text, so typing continues there; the arrow keys keep focus on the tabs.
  const pointerOnTab = (event: MouseEvent) => {
    const tab = event.detail > 0 ? (event.target as HTMLElement).closest<HTMLElement>('[role="tab"]')?.dataset.tab : undefined;
    // What is typed on the way is kept for the field (F-026 §4): "Paint the shed" typed at once lost "Paint " on the tab.
    // On a touch screen a tab shows its fields and focuses none: the keyboard comes when a field is tapped (#1546).
    if (tab && !touchFirst()) { awaitField(); requestAnimationFrame(() => document.getElementById(`${prefix}-${tab}-field`)?.focus()); }
  };
  const shared = { phone, carried, projectId, onProject: changeProject, onClose };
  const head = useRef<HTMLDivElement>(null);
  const closeBelow = useCloseBelow(head);
  return (
    <div className={closeBelow ? 'create__in create__in--close-below' : 'create__in'}>
      <div className="create__head ui-panel__head" ref={head}>
        <div className="create__kinds" onClick={pointerOnTab}>
          <Tabs variant="segmented" className="create__tabs" label={t('create.tabs')} items={kinds} value={kind} panelIdPrefix={prefix}
            onChange={(id) => { if (id === 'space') onSpace(oneLine(carried.text).slice(0, WORK_LIMITS.title)); else onKind(id as Kind); }} />
        </div>
        <button type="button" className="create__x" aria-label={t('create.close')} onClick={onClose}><Icon name="x" size={18} /></button>
      </div>
      <TaskForm {...shared} ids={ids('task')} request={request} prefilled={prefilled} onTask={onTask} />
      <DecisionForm {...shared} ids={ids('decision')} request={request} />
      <PageForm {...shared} ids={ids('page')} />
    </div>
  );
}

/**
 * The title of a task or a decision: one field whose words wrap onto the next line instead of running out of sight (round 15 look-2 P2-6:
 * on a phone a title made from a long message showed only its middle). It is a textarea that grows with its words; Enter does what Enter in
 * a one-line field does (the form's own button), Shift+Enter is not a new line either, since a title has none.
 */
function TitleField({ fieldRef, className, value, onChange, ...rest }: { fieldRef: Ref<HTMLTextAreaElement>; className: string; value: string; onChange: (value: string) => void }
  & Pick<TextareaHTMLAttributes<HTMLTextAreaElement>, 'id' | 'aria-label' | 'aria-describedby' | 'maxLength' | 'disabled' | 'placeholder'>) { // i18n-skip: a type, not words
  const own = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(fieldRef, () => own.current as HTMLTextAreaElement);
  // Its height follows its words, measured again whenever they or the window's width change (#1668).
  useAutoGrow(own, value);
  return <textarea ref={own} rows={1} className={className} value={value} {...rest}
    onChange={(event) => onChange(event.target.value.replace(/\r?\n/g, ' '))}
    onKeyDown={(event) => {
      if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      const form = event.currentTarget.form;
      const go = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (go) { if (!go.disabled) go.click(); } else form?.requestSubmit();
    }} />;
}

/**
 * One tab's panel: where it goes (the same row in every tab), its text and properties, and its foot. ⌘↵ / Ctrl+↵ makes
 * it from anywhere in the panel. A panel stays mounted while another tab shows, so its own fields wait for the person.
 */
function Panel({ ids, where, foot, onSubmit, children }: { ids: PanelIds; where: ReactNode; foot: ReactNode; onSubmit: () => void; children: ReactNode }) {
  return (
    <form className="create__panel" id={ids.id} role="tabpanel" aria-labelledby={ids.tab} hidden={!ids.active}
      onSubmit={(event: FormEvent) => { event.preventDefault(); onSubmit(); }}
      onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); onSubmit(); } }}>
      <div className="create__where">{where}</div>
      <div className="create__scroll">{children}</div>
      <div className="create__foot">{foot}</div>
    </form>
  );
}

/** The panel's one primary action, in the same place in every tab. */
function Go({ label, busy, ready, phone }: { label: string; busy: boolean; ready: boolean; phone: boolean }) {
  return <Button type="submit" variant="primary" size="lg" busy={busy} disabled={!ready} className="create__go">{label}{phone ? null : <kbd aria-hidden="true">{mac ? '⌘↵' : 'Ctrl ↵'}</kbd>}</Button>;
}

/** A field that holds one line: a carried text longer than it allows says so instead of being cut. */
function TooLong({ text, limit }: { text: string; limit: number }) {
  const t = useT('create');
  return text.length > limit ? <p className="create__error" role="alert">{t('create.tooLong', { length: text.length, limit })}</p> : null;
}

/** The project's tile and name; a native select over it, so touch and keyboard get the platform's picker. */
function PlacePicker({ projectId, onChange, compact = false, plain = false }: { projectId: string; onChange: (id: string) => void; compact?: boolean; plain?: boolean }) {
  const t = useT('create');
  const { projects } = useShellData();
  const current = projects.find((project) => project.id === projectId);
  const label = current ? current.name : t('create.place.choose');
  return (
    <label className={`create__place${plain ? ' create__place--plain' : ''}`}>
      <span className="create__tile" aria-hidden="true"><SpaceFace name={current?.name ?? '?'} icon={current?.icon} /></span>
      <span className="create__place-name">{label}</span>
      {compact ? <Icon name="chevron-down" size={12} /> : null}
      <Select aria-label={t('create.place.label')} value={projectId} onChange={(next) => onChange(next)}>
        {current ? null : <Option value="">{t('create.place.choose')}</Option>}
        {/* Each space with its tile, as the chip shows the chosen one (visual review 2026-11-17). */}
        {projects.map((project) => <Option key={project.id} value={project.id}><span className="create__opt"><span className="create__tile" aria-hidden="true"><SpaceFace name={project.name} icon={project.icon} /></span>{project.name}</span></Option>)}
      </Select>
    </label>
  );
}

/** Where a task, a message or a decision goes: the project picker, shown only in the selected tab, so there is one. */
function ProjectWhere({ ids, projectId, onProject, phone }: { ids: PanelIds; projectId: string; onProject: (id: string) => void; phone: boolean }) {
  const t = useT('create');
  const { projects } = useShellData();
  if (!projects.length) return <span>{t('create.place.none')}</span>;
  return ids.active ? <PlacePicker projectId={projectId} onChange={onProject} compact plain={phone} /> : null;
}

/**
 * The task's due day (#1519, README Create): the chip reads "Add a date" or the day, and a click opens the date field with its calendar, as the task
 * panel's Due does; a day, Today, Tomorrow or Clear saves at once, Esc leaves it unchanged (and keeps the window open).
 */
function DueChip({ value, onChange, disabled }: { value: string; onChange: (day: string) => void; disabled: boolean }) {
  const t = useT('create');
  const [editing, setEditing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const text = value ? dueLabel(value) : t('create.due.add');
  // Back from the picker, focus returns to the chip a key or a choice closed it from; a press elsewhere keeps its own.
  const leave = (how: 'close' | 'away' = 'close') => { setEditing(false); if (how !== 'away') requestAnimationFrame(() => opener.current?.focus({ preventScroll: true })); };
  return (
    <div className="create__prop">
      <span className="create__lab" aria-hidden="true">{t('create.due.label')}</span>
      {editing ? (
        <span className="create__date" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); leave(); } }}>
          <DateField aria-label={t('create.due.date')} value={value} clearable defaultOpen onDismiss={leave} onChange={(day) => { onChange(day); leave(); }} />
        </span>
      ) : (
        <button ref={opener} type="button" className="create__chip" aria-label={value ? t('create.due.chip', { date: text }) : t('create.due.chipAdd')} disabled={disabled} onClick={() => setEditing(true)}>
          <Icon name="clock" size={14} /><span>{text}</span>
        </button>
      )}
    </div>
  );
}

interface PanelProps { ids: PanelIds; phone: boolean; carried: Carried; projectId: string; onProject: (id: string) => void; onClose: () => void }

interface SavedForm { title: string; outcome: string; owners: string[]; due?: string; priority?: TaskPriority; labels?: TaskLabel[]; checklist?: string[]; parent?: { id: string; label: string }; sources: { ref: LinkableRef; label: string }[] }
const sameRefs = (a: LinkableRef[], b: LinkableRef[]) => a.length === b.length && a.every((ref, i) => ref.type === b[i]!.type && ref.id === b[i]!.id);

/**
 * An unresolved command: sent, its response lost, not yet known to have succeeded. Its key is reused by a retry of the same
 * payload, whichever entry point it comes from. A project keeps one list of them, so a create that completes never removes
 * another command's record.
 */
interface Unresolved { payload: string; key: string; form: SavedForm }
const UNRESOLVED_LIMIT = 20;

function isUnresolved(value: unknown): value is Unresolved {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<Unresolved>;
  return typeof record.payload === 'string' && typeof record.key === 'string' && UUID.test(record.key)
    && !!record.form && typeof record.form.title === 'string' && Array.isArray(record.form.sources);
}

/** The project's unresolved commands, oldest first. */
function unresolvedOf(text: string): Unresolved[] {
  try {
    const list: unknown = JSON.parse(text);
    return Array.isArray(list) ? list.filter(isUnresolved) : [];
  } catch { return []; }
}

/** The form of the most recent unresolved command this opening would send (same title; for a message, the same source). */
function savedForm(records: Unresolved[], title: string, sources: LinkableRef[] | null): SavedForm | null {
  const match = [...records].reverse().find(({ form }) => form.title === title && (!sources || sameRefs(form.sources.map((s) => s.ref), sources)));
  return match?.form ?? null;
}

interface Context { project: Project; members: { userId: string; name: string }[] }

/**
 * The new task's checklist (#1692, C-89), under Details: "+ Add an item" opens a one-line field, Enter adds the item and the field stays for the next,
 * Esc closes it (and keeps the window); each item is shown unticked with a × and becomes a checklist item of the task made.
 */
function CreateItems({ items, onChange, disabled }: { items: string[]; onChange: (items: string[]) => void; disabled: boolean }) {
  const t = useT('create');
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const id = useId();
  const add = () => {
    const words = text.trim();
    if (!words || items.length >= CHECKLIST_LIMITS.items) return;
    onChange([...items, words]);
    setText('');
  };
  const close = () => { setAdding(false); setText(''); requestAnimationFrame(() => opener.current?.focus({ preventScroll: true })); };
  if (!items.length && !adding) return <div className="create__items"><Button ref={opener} variant="quiet" size="sm" icon="plus" disabled={disabled} onClick={() => setAdding(true)}>{t('create.items.add')}</Button></div>;
  return (
    <div className="create__items">
      {items.length ? (
        <ul className="create__itemlist" aria-label={t('create.items.list')}>
          {items.map((item, index) => (
            <li key={`${index}:${item}`}><span className="chk__box" aria-hidden="true" /><span className="create__item">{item}</span>
              <button type="button" className="create__chip-x" aria-label={t('create.items.remove', { item })} disabled={disabled} onClick={() => onChange(items.filter((_, at) => at !== index))}><Icon name="x" size={12} /></button></li>
          ))}
        </ul>
      ) : null}
      {adding ? (
        <>
          <label className="ui-vh" htmlFor={id}>{t('create.items.new')}</label>
          <input ref={field} id={id} type="text" className="create__itemfield" maxLength={CHECKLIST_LIMITS.text} value={text} autoFocus={writeNow} enterKeyHint="done" autoComplete="off" disabled={disabled}
            placeholder={items.length >= CHECKLIST_LIMITS.items ? t('create.items.full') : t('create.items.placeholder')} onChange={(event) => setText(event.target.value.replace(/\n/g, ' '))}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              // Enter adds the item, never the task; Esc closes the field, never the window.
              if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); add(); }
              else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
            }} />
        </>
      ) : items.length < CHECKLIST_LIMITS.items ? <Button ref={opener} variant="quiet" size="sm" icon="plus" disabled={disabled} onClick={() => setAdding(true)}>{t('create.items.add')}</Button> : null}
    </div>
  );
}

function TaskForm({ ids, request, prefilled, phone, carried, projectId, onProject, onClose, onTask }: PanelProps & { request: CreateRequest; prefilled: boolean; onTask?: (projectId: string) => void }) {
  const t = useT('create');
  // The Owner choice offers your own agents and nobody else's (#904, AG-5): another person's agent is reached through that person.
  const { me, projects, workspace, agents: ownAgents } = useShellData();
  const { openDetails, openCreate } = useShellActions();
  const revalidator = useRevalidator();
  const created = useCreatedToast(() => revalidator.revalidate());
  const noteId = useId();
  const titleRef = useRef<HTMLTextAreaElement>(null);
  // A task made from a message or a typed title starts from that; a blank one keeps its private draft.
  const draft = useDraft(me.user.id, `project-work:${projectId || 'none'}`);
  // An uncertain response can be retried after a reload with the same key.
  const pendingContext = `project-work:${projectId || 'none'}:pending`;
  const pending = useDraft(me.user.id, pendingContext);
  const title = carried.text;
  // Editing the text never drops an unresolved command: only its own successful create resolves it.
  const setTitle = (text: string) => { carried.set(text); setError(''); };
  // An unresolved command (its response was lost) comes back whole: every field it sent, not just the title.
  const [saved] = useState(() => savedForm(unresolvedOf(readDraft(me.user.id, pendingContext)), prefilled ? (request.title || '') : draft.text.trim(), prefilled ? (request.sources ?? []).map((s) => s.ref) : null));
  const [outcome, setOutcome] = useState(saved?.outcome ?? '');
  // A task from your own message, your own `/task` words or made on My tasks starts as yours (#1424 M, round 15); any other starts with no owner.
  const mine = useMemo(() => (request.ownerMe ? [`human:${me.user.id}`] : []), [request.ownerMe, me.user.id]);
  // A task has several owners (#1669): the chosen ones in the order they were added, each `human:<id>` or `agent:<id>`.
  const [ownerPick, setOwnerPick] = useState({ projectId, value: Array.isArray(saved?.owners) ? saved.owners : mine });
  // Owners belong to one project's people: another project starts with none, or with you where the task starts as yours.
  const chosen = ownerPick.projectId === projectId ? ownerPick.value : mine;
  const setChosen = (value: string[]) => setOwnerPick({ projectId, value });
  // The day it is due, if one is set here (#1519): kept with the other fields of an unresolved command, and the same in every space.
  const [due, setDue] = useState(saved?.due ?? '');
  // Priority, labels and checklist items (C-89): the same in every space but the labels, which belong to one space (another space starts with none).
  const [priority, setPriority] = useState<TaskPriority>(saved?.priority ?? 'normal');
  const [labelPick, setLabelPick] = useState({ projectId, labels: saved?.labels ?? [] as TaskLabel[] });
  const labels = labelPick.projectId === projectId ? labelPick.labels : [];
  const setLabels = (next: TaskLabel[]) => setLabelPick({ projectId, labels: next });
  const [items, setItems] = useState<string[]>(saved?.checklist ?? []);
  // Sources belong to the project they were picked in: another project (from any tab's picker) starts with none, rather
  // than failing on submit.
  const [sourcesFor, setSourcesFor] = useState(() => ({ projectId, list: saved?.sources ?? request.sources ?? [] }));
  const sources = sourcesFor.projectId === projectId ? sourcesFor.list : [];
  const setSources = (list: { ref: LinkableRef; label: string }[]) => setSourcesFor({ projectId, list });
  const [linkingIn, setLinkingIn] = useState<string | null>(null);
  const linking = linkingIn === projectId;
  const setLinking = (open: boolean) => setLinkingIn(open ? projectId : null);
  // The task this one is part of (C-81): one, in the space it is made in; another space starts with none.
  const [parentFor, setParentFor] = useState(() => ({ projectId, task: saved?.parent ?? null as { id: string; label: string } | null }));
  const parent = parentFor.projectId === projectId ? parentFor.task : null;
  const [choosingParentIn, setChoosingParentIn] = useState<string | null>(null);
  const choosingParent = choosingParentIn === projectId;
  const [busy, setBusy] = useState(false);
  // Set synchronously before the first await, so a second submit in the same tick never sends another command.
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const [context, setContext] = useState<{ projectId: string; value: Context | null } | null>(null);
  const attempt = useRef<{ payload: string; key: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // A title made from a message is its first clause, selected, so typing replaces it (#763 B5). Once, on open.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (touchFirst()) return; titleRef.current?.focus(); if (request.sources?.some((source) => source.ref.type === 'message')) titleRef.current?.select(); }, []);

  useEffect(() => {
    if (!projectId) return undefined;
    const controller = new AbortController();
    void getProject(projectId, controller.signal).then(async (project) => {
      // The Owner choice offers the people in the space and nobody else (F-037), so nobody is given a task unannounced.
      const audience = await listProjectPeople(projectId, controller.signal).catch(() => [] as ProjectPerson[]);
      const members = audience.filter((person) => person.kind === 'human').map((person) => ({ userId: person.id, name: person.name, guest: !!person.guest }));
      setContext({ projectId, value: { project, members } });
    }).catch(() => { if (!controller.signal.aborted) setContext({ projectId, value: null }); });
    return () => controller.abort();
  }, [projectId]);
  const loaded = context?.projectId === projectId ? context.value : null;

  const people = useMemo(() => (loaded?.members.length ? loaded.members.map((m) => ({ value: `human:${m.userId}`, label: personLabel(m, me.user.id), id: m.userId, name: m.name }))
    : [{ value: `human:${me.user.id}`, label: youLabel(me.user.name, true), id: me.user.id, name: me.user.name }]), [loaded, me.user.id, me.user.name]);
  // F-029 (#614): no agent owners while the workspace's AI is off.
  const aiOff = useSpaceAi(loaded?.project.id).blocked;
  const agents = (aiOff || !loaded ? [] : ownAgents).map((agent) => ({ value: `agent:${agent.id}`, name: agent.name, label: t('create.owners.agentName', { name: agent.name }), colour: agent.colour }));
  // An owner's chip names them by first name, "Ada (you)", and an agent by its name, as the task panel's Owners do (#1669).
  const shortOf = (value: string) => {
    const agent = agents.find((one) => one.value === value);
    if (agent) return agent.name;
    const person = people.find((one) => one.value === value);
    if (!person) return t('create.owners.someone');
    const first = firstName(person.name);
    const shared = chosen.some((other) => other !== value && firstName(people.find((one) => one.value === other)?.name ?? '') === first);
    return youLabel(shared ? person.name : first, person.id === me.user.id);
  };
  // An agent chosen while AI was on is not sent once it is off (F-029).
  const owners = chosen.filter((value) => people.some((one) => one.value === value) || agents.some((one) => one.value === value) || (!loaded && value.startsWith('human:')));

  const text = oneLine(title);
  const ready = !!text && text.length <= WORK_LIMITS.title && !!projectId;
  const noPlace = !projects.length;

  async function submit() {
    if (!ready || busy || inFlight.current) return;
    inFlight.current = true;
    const command: CreateWorkCommand = {
      title: text,
      ...(outcome.trim() ? { outcome: outcome.trim() } : {}),
      // Always said, `[]` for No owner: the server makes a task from your own message yours only when no owners are named (#1424 M).
      owners: owners.map((value) => ({ kind: value.startsWith('agent:') ? 'agent' as const : 'human' as const, id: value.slice(value.indexOf(':') + 1) })),
      ...(due ? { dueOn: due } : {}),
      ...(priority !== 'normal' ? { priority } : {}),
      ...(labels.length ? { labelIds: labels.map((label) => label.id) } : {}),
      ...(items.length ? { checklist: items } : {}),
      ...(sources.length ? { sources: sources.map((s) => s.ref) } : {}),
      ...(parent ? { parentId: parent.id } : {}),
    };
    const payload = JSON.stringify([projectId, command]);
    const original = draft.text; const revision = draft.revision;
    // Every way in keeps its unresolved command: a lost response is retried with the same identity, whatever the entry point.
    const records = unresolvedOf(readDraft(me.user.id, pendingContext));
    let key = records.find((record) => record.payload === payload)?.key ?? crypto.randomUUID() as string;
    if (attempt.current?.payload === payload) key = attempt.current.key;
    attempt.current = { payload, key };
    const form: SavedForm = { title: text, outcome, owners, ...(due ? { due } : {}), ...(priority !== 'normal' ? { priority } : {}), ...(labels.length ? { labels } : {}), ...(items.length ? { checklist: items } : {}), ...(parent ? { parent } : {}), sources };
    const next = [...records.filter((record) => record.payload !== payload), { payload, key, form }].slice(-UNRESOLVED_LIMIT);
    pending.setText(JSON.stringify(next));
    setBusy(true); setError('');
    try {
      const item = await createWork(projectId, command, key);
      attempt.current = null;
      // This command is resolved once its draft is gone from this device; a refused removal keeps its record for a retry.
      // Other unresolved commands of the project stay.
      if (prefilled || draft.clearIfMatches(original, revision) === 'device') {
        const rest = unresolvedOf(readDraft(me.user.id, pendingContext)).filter((record) => record.payload !== payload);
        pending.setText(rest.length ? JSON.stringify(rest) : '');
      }
      request.onCreated?.();
      // Every way of creating a task says so and offers Undo (Z), with the panel still opening on it (#763 B1). "Another task" opens
      // this window again on the same space (#1235); there is no switch that keeps it open.
      onTask?.(projectId);
      created(item, () => openCreate({ kind: 'task', projectId }));
      if (!mounted.current) { revalidator.revalidate(); return; }
      // The window closes to go to the new task's panel: focus is not handed back to what opened the window, so closing the panel gives
      // it to the task's own card, what stands for it, never to a message the window was opened over (F-026 §4, personas-36).
      leaveFocusToDestination();
      returnFocusToObject();
      onClose();
      openDetails({ kind: 'work', id: item.id, projectId });
      // After the panel's own step (its `?open=` address), so that step does not drop the read that brings the new task's card.
      revalidator.revalidate();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof ApiError && cause.status === 403 ? t('create.task.forbidden') : cause instanceof Error ? cause.message : t('create.task.failed'));
    } finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  }
  const where = <ProjectWhere ids={ids} projectId={projectId} onProject={onProject} phone={phone} />;

  if (noPlace) return (
    <Panel ids={ids} where={where} onSubmit={() => undefined} foot={<><p className="create__note">{t('create.task.needsSpace')}</p><Go label={t('create.go.task')} busy={false} ready={false} phone={phone} /></>}>
      <p className="create__note">{startsSpaces(workspace) ? t('create.task.noSpace') : t('create.task.notInSpace')}</p>
    </Panel>
  );
  return (
    <Panel ids={ids} where={where} onSubmit={() => void submit()} foot={<>
      <p className="create__note">{t('create.task.foot')}</p>
      <Go label={t('create.go.task')} busy={busy} ready={ready} phone={phone} />
    </>}>
      <label className="ui-vh" htmlFor={ids.field}>{t('create.task.title')}</label>
      <TitleField fieldRef={titleRef} id={ids.field} className="create__title" value={flat(title)} maxLength={WORK_LIMITS.title} disabled={busy} placeholder={t('create.task.titlePlaceholder')}
        aria-describedby={!prefilled && (draft.text || draft.storage === 'visit') ? noteId : undefined}
        onChange={setTitle} />
      <GrowingTextarea className="create__details" aria-label={t('create.task.details')} rows={2} value={outcome} maxLength={WORK_LIMITS.outcome} disabled={busy}
        placeholder={t('create.task.detailsPlaceholder')} onChange={(event) => setOutcome(event.target.value)} />
      <CreateItems items={items} onChange={setItems} disabled={busy} />
      <div className="create__props">
        {/* Owners (#1669): each chosen owner a chip with its face and ×, then the chip that adds one, "No owner" while there is none. */}
        <div className="create__prop">
          <span className="create__lab" aria-hidden="true">{t('create.owners.label')}</span>
          <div className="create__links">
            {owners.map((value) => {
              const agent = agents.find((one) => one.value === value);
              const person = people.find((one) => one.value === value);
              return (
                <span key={value} className="create__chip create__chip--owner">
                  {agent ? <Kreska size={16} hue={agent.colour} /> : <Avatar name={person?.name ?? ''} id={value.slice('human:'.length)} size="xs" />}
                  <span tabIndex={-1}>{shortOf(value)}</span>
                  <button type="button" className="create__chip-x" aria-label={t('create.owners.remove', { name: agent ? agent.name : person?.label ?? t('create.owners.thisOwner') })}
                    onClick={() => setChosen(owners.filter((other) => other !== value))}><Icon name="x" size={12} /></button>
                </span>
              );
            })}
            {people.some((p) => !owners.includes(p.value)) || agents.some((a) => !owners.includes(a.value)) ? (
              <label className="create__chip create__chip--add create__chip--owner-add">{owners.length ? <Icon name="plus" size={14} /> : <Icon name="person" size={14} />}<span>{owners.length ? t('create.owners.add') : t('create.owners.none')}</span>
                <Select aria-label={t('create.owners.addLabel')} value="" onChange={(next) => { if (next && !owners.includes(next)) setChosen([...owners, next]); }}>
                  {/* A face on every row, as in the mention and New message lists (visual review 2026-11-17). */}
                  <OptionGroup label={t('create.owners.people')}>{people.filter((p) => !owners.includes(p.value)).map((p) => <Option key={p.value} value={p.value}><span className="create__opt"><Avatar name={p.name} id={p.id} size="sm" />{p.label}</span></Option>)}</OptionGroup>
                  {agents.some((a) => !owners.includes(a.value)) ? <OptionGroup label={t('create.owners.agents')} data-ai-surface="create-agent-owners">{agents.filter((a) => !owners.includes(a.value)).map((a) => <Option key={a.value} value={a.value}><span className="create__opt"><Kreska size={20} hue={a.colour} />{a.label}</span></Option>)}</OptionGroup> : null}
                </Select>
              </label>
            ) : null}
          </div>
        </div>
        {/* Priority and Labels (C-89): the panel's menu and picker, as chips here (rows in the phone's card), between Owners and Due. */}
        <div className="create__prop">
          <span className="create__lab" aria-hidden="true">{t('create.priority.label')}</span>
          <PropertyMenu label={t('create.priority.label')} value={priority} disabled={busy} checks triggerClass="create__chip create__chip--priority" onChoose={(value) => setPriority(value as TaskPriority)}
            options={TASK_PRIORITIES.map((value, index) => ({ value, label: PRIORITY_WORDS[value], key: String(index + 1), icon: <PriorityMark priority={value} dash />, hint: value === 'normal' ? t('create.priority.normalHint') : undefined }))}>
            {priority === 'normal' ? <span>{t('create.priority.label')}</span> : <><PriorityMark priority={priority} /><span>{PRIORITY_WORDS[priority]}</span></>}
          </PropertyMenu>
        </div>
        <div className="create__prop">
          <span className="create__lab" aria-hidden="true">{t('create.labels.label')}</span>
          <div className="create__links">
            {labels.map((label) => (
              <span key={label.id} className="create__chip create__chip--label">
                <LabelPill label={label} />
                <button type="button" className="create__chip-x" aria-label={t('create.labels.remove', { name: label.name })} onClick={() => setLabels(labels.filter((one) => one.id !== label.id))}><Icon name="x" size={12} /></button>
              </span>
            ))}
            {labels.length < LABEL_LIMITS.perTask && projectId ? (
              <LabelPicker projectId={projectId} selected={labels} onChange={setLabels} canCreate={workspace?.role !== 'guest'} label={labels.length ? t('create.labels.addLabel') : t('create.labels.label')} className="create__chip create__chip--add" disabled={busy}>
                {labels.length ? <Icon name="plus" size={14} /> : null}<span>{labels.length ? t('create.labels.add') : t('create.labels.label')}</span>
              </LabelPicker>
            ) : null}
          </div>
        </div>
        <DueChip value={due} onChange={setDue} disabled={busy} />
        <div className="create__prop">
          <span className="create__lab" aria-hidden="true">{t('create.link.label')}</span>
          <div className="create__links">
            {sources.map((source) => (
              <span key={`${source.ref.type}:${source.ref.id}`} className="create__chip create__chip--link">
                <Icon name="chat" size={13} />{/* Focusable (not in the tab order): a tap on the label is not adjusted onto the nearby Remove target. */}
                <span tabIndex={-1}>{source.label}</span>
                <button type="button" className="create__chip-x" aria-label={t('create.link.remove', { label: source.label })} onClick={() => setSources(sources.filter((s) => s !== source))}><Icon name="x" size={12} /></button>
              </span>
            ))}
            <button type="button" className="create__chip create__chip--add" aria-expanded={linking} onClick={() => { setChoosingParentIn(null); setLinking(!linking); }}>{t('create.link.fromMessage')}</button>
          </div>
        </div>
        <div className="create__prop">
          <span className="create__lab" aria-hidden="true">{t('create.parent.label')}</span>
          <div className="create__links">
            {parent ? (
              <span className="create__chip create__chip--link">
                <Icon name="check" size={13} />
                <span tabIndex={-1}>{parent.label}</span>
                <button type="button" className="create__chip-x" aria-label={t('create.parent.remove', { label: parent.label })} onClick={() => setParentFor({ projectId, task: null })}><Icon name="x" size={12} /></button>
              </span>
            ) : <button type="button" className="create__chip create__chip--add" aria-expanded={choosingParent} onClick={() => { setLinking(false); setChoosingParentIn(choosingParent ? null : projectId); }}>{t('create.parent.add')}</button>}
          </div>
        </div>
      </div>
      {linking && projectId ? <LinkPicker projectId={projectId} taken={sources.map((s) => s.ref)} onPick={(ref, label) => { setSources([...sources, { ref, label }]); setLinking(false); }} onDone={() => setLinking(false)} /> : null}
      {choosingParent && projectId ? <LinkPicker kind="task" projectId={projectId} taken={[]} onPick={(ref, label) => { setParentFor({ projectId, task: { id: ref.id, label } }); setChoosingParentIn(null); }} onDone={() => setChoosingParentIn(null)} /> : null}
      <TooLong text={text} limit={WORK_LIMITS.title} />
      {error ? <p className="create__error" role="alert">{error}</p> : null}
      {!prefilled && (draft.text || draft.storage === 'visit') ? <p id={noteId} className="create__draft" role="status">
        {draft.storage === 'visit' || (pending.text && pending.storage === 'visit')
          ? draft.text ? t('create.draft.visit') : t('create.draft.visitChanges')
          : t('create.draft.device')}</p> : null}
    </Panel>
  );
}

/**
 * Page: a new page in the Wiki of the chosen space (#867, #869). The typed text is its title; it opens on the new page, ready to
 * write, as "+ New page" in the Wiki's switcher does.
 */
function PageForm({ ids, phone, carried, projectId, onProject, onClose }: PanelProps) {
  const t = useT('create');
  const { projects } = useShellData();
  const navigate = useNavigate();
  const intents = useIntentKeys();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const title = oneLine(carried.text);
  const project = projects.find((item) => item.id === projectId);
  const ready = !!title && title.length <= WORK_LIMITS.title && !!project && !busy;
  async function submit() {
    if (!ready || !project || inFlight.current) return;
    inFlight.current = true;
    // What is typed from now on is the new page's first text, kept until its editor is there (#1171).
    const release = holdTyping();
    setBusy(true); setError('');
    const snapshot = carried.begin();
    // One key per title and space: a retry after a lost answer returns the same page.
    const intent = JSON.stringify(['new-page', project.id, title]);
    try {
      const doc = await createDoc(project.id, { title }, intents.keyFor(intent));
      intents.settle(intent);
      carried.made(snapshot);
      onClose();
      navigate(docUrl(project.id, doc.id), { state: { writeAt: 'start' } });
    } catch (cause) {
      release();
      setError(cause instanceof ApiError && cause.status === 403 ? t('create.page.forbidden') : t('create.page.failed'));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return (
    <Panel ids={ids} where={<ProjectWhere ids={ids} projectId={projectId} onProject={onProject} phone={phone} />} onSubmit={() => void submit()}
      foot={<><p className="create__note">{project ? t('create.page.foot') : t('create.page.needsSpace')}</p><Go label={t('create.go.page')} busy={busy} ready={ready} phone={phone} /></>}>
      <label className="ui-vh" htmlFor={ids.field}>{t('create.page.titleLabel')}</label>
      <input id={ids.field} className="create__name" value={flat(carried.text)} maxLength={WORK_LIMITS.title} disabled={busy || !project} placeholder={t('create.page.titlePlaceholder')}
        onChange={(event) => { carried.set(event.target.value); setError(''); }} />
      {error ? <p className="create__error" role="alert">{error}</p> : null}
    </Panel>
  );
}

/**
 * Decision: a proposal in the chosen project, the one form for New › Decision and for the composer's `/decide` (#1419). One made from a
 * message or a thread starts from its words with the message quoted as its source (#763 WF-3). The proposal is sent at once and reaches
 * everyone at once; "Decision proposed · Undo" follows, and its Undo withdraws it for everyone (founder decision L, #1424, 2026-11-15).
 */
function DecisionForm({ ids, phone, carried, projectId, onProject, onClose, request }: PanelProps & { request: CreateRequest }) {
  const t = useT('create');
  const { projects, me, workspace } = useShellData();
  const revalidator = useRevalidator();
  const toast = useToast();
  const [why, setWhy] = useState('');
  // "This replaces an older decision…" shows its choice here, in the same window; the choice is of the space it was made in.
  const [replacing, setReplacing] = useState(false);
  const [replaces, setReplaces] = useState<{ projectId: string; id: string; title: string } | null>(null);
  const supersedes = replacing && replaces?.projectId === projectId ? replaces : null;
  // The window closes at once on Propose and its card shows while the request is on its way, so the form never waits on the server.
  const busy = false;
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const whyRef = useRef<HTMLTextAreaElement>(null);
  const project = projects.find((item) => item.id === projectId);
  // Whether anyone else is in the space (persona round 8): the footer says the true thing, also to its only member.
  const [alone, setAlone] = useState<{ projectId: string; alone: boolean } | null>(null);
  useEffect(() => {
    if (!projectId) return undefined;
    const controller = new AbortController();
    void listProjectPeople(projectId, controller.signal)
      .then((people) => setAlone({ projectId, alone: !people.some((person) => person.kind === 'human' && person.id !== me.user.id) }))
      .catch(() => undefined);
    return () => controller.abort();
  }, [projectId, me.user.id]);
  const onlyMe = alone?.projectId === projectId && alone.alone;
  // A message source belongs to the project it was said in.
  const source = request.projectId === projectId ? request.sources?.find((item) => item.ref.type === 'message') ?? null : null;
  const title = oneLine(carried.text);
  const ready = !!title && title.length <= WORK_LIMITS.title && !!project && !busy;
  useEffect(() => {
    if (!ids.active || request.kind !== 'decision' || touchFirst()) return;
    // A `/decide` with its words goes on in Why (F-026 §4, personas-36); a decision from a message starts on its title, selected.
    if (request.afterTitle && oneLine(carried.text)) { whyRef.current?.focus(); return; }
    titleRef.current?.focus();
    if (source) titleRef.current?.select();
    // Once, on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function submit() {
    if (!ready || !project || inFlight.current) return;
    inFlight.current = true;
    const snapshot = carried.begin();
    const command = { title, ...(why.trim() ? { rationale: why.trim() } : {}), ...(supersedes ? { supersedes: supersedes.id } : {}), ...(source ? { sources: [{ type: 'message' as const, id: source.ref.id }] } : {}) };
    const target = project.id;
    // Sent now (#1424 L): it reaches the people who can accept it at once. Its card shows in the conversation while the request is on its way.
    const sent = proposeDecision(target, command, crypto.randomUUID());
    const made = sent.then((decision) => decision.id, () => null);
    const card = holdProposal({ projectId: target, workspaceId: project.workspaceId ?? '', title, by: { kind: 'human', id: me.user.id, name: me.user.name },
      sources: source ? [source.ref] : [], conversationId: source?.conversationId ?? null }, made);
    let undone = false;
    sent.then((decision) => {
      card.proposed(decision.id);
      revalidator.revalidate();
    }, () => {
      card.drop();
      revalidator.revalidate();
      if (!undone) toast({ tone: 'danger', message: t('create.decision.notProposed', { title }) });
    });
    // Undo withdraws it for everyone (#1424 L); pressed before the proposal was made, it is withdrawn as soon as it exists.
    async function withdraw() {
      let decision: { id: string; version: number };
      try { decision = await sent; } catch { return; }
      try {
        await withdrawDecision(decision);
        card.drop();
        // The panel showing it closes, as an undone task's does.
        window.dispatchEvent(new CustomEvent(WORK_CREATION_UNDONE_EVENT, { detail: { decisionId: decision.id } }));
        toast({ message: t('create.decision.undone') });
      } catch (cause) {
        // Gone already is what Undo wanted; anything else keeps it: accepted or used meanwhile, it stays.
        if (cause instanceof ApiError && cause.status === 404) { card.drop(); toast({ message: t('create.decision.undone') }); }
        else toast({ message: cause instanceof ApiError && cause.status === 409 ? t('create.decision.stays') : t('create.decision.notTakenBack'), tone: 'danger' });
      } finally { revalidator.revalidate(); }
    }
    carried.made(snapshot);
    // A `/decide` keeps its words in the composer until Propose, as `/task` does until Create: closing the window loses nothing.
    request.onCreated?.();
    // Stays set: the window closes, and a second submit in the same tick must not send a second proposal.
    onClose();
    // F-026 §4 (persona round 30 P2 5): a `/decide` from the composer leaves the cursor in the composer, as `/task` does, so the next words
    // are written there. Proposed through New, focus goes to the proposal's card once it is in the conversation (it is drawn a moment later;
    // focusing too early took the card before it), unless the person has moved on meanwhile.
    if (!request.onCreated) {
      const until = performance.now() + 5000;
      // The card that stays: the decision's own, once the proposal is made (the held one is replaced then, and a focus on it would be lost).
      let madeId: string | null = null;
      void made.then((id) => { madeId = id; });
      const toCard = () => {
        const active = document.activeElement;
        // Moved on: typing somewhere, or in a panel.
        if (active && (isTyping(active) || active.closest('#details'))) return;
        const element = madeId ? document.querySelector<HTMLElement>(`#content [data-decision-card="${CSS.escape(madeId)}"]`) : null;
        if (element) { element.focus(); return; }
        if (performance.now() < until) requestAnimationFrame(toCard);
      };
      requestAnimationFrame(toCard);
    }
    toast({ message: t('create.decision.proposed'), tone: 'neutral', action: { label: t('create.decision.undo'), key: 'Z', onClick: () => {
      if (undone) return;
      undone = true;
      void withdraw();
    } } });
  }
  return (
    <Panel ids={ids} where={<ProjectWhere ids={ids} projectId={projectId} onProject={onProject} phone={phone} />} onSubmit={submit}
      foot={<><p className="create__note">{!project ? t('create.decision.footNone') : onlyMe ? t('create.decision.footAlone') : t('create.decision.footAll')}</p><Go label={t('create.go.decision')} busy={busy} ready={ready} phone={phone} /></>}>
      {project ? <>
        <TitleField fieldRef={titleRef} id={ids.field} className="create__name" aria-label={t('create.decision.titleLabel')} value={flat(carried.text)} maxLength={WORK_LIMITS.title} disabled={busy} placeholder={t('create.decision.titlePlaceholder')}
          onChange={(value) => { carried.set(value); setError(''); }} />
        {source ? <blockquote className="create__source"><span>{t('create.decision.fromMessage')}</span>{source.label}</blockquote> : null}
        <GrowingTextarea ref={whyRef} className="create__details" aria-label={t('create.decision.why')} rows={2} value={why} maxLength={WORK_LIMITS.rationale} disabled={busy} placeholder={t('create.decision.whyPlaceholder')}
          onChange={(event) => { setWhy(event.target.value); setError(''); }} />
        <TooLong text={title} limit={WORK_LIMITS.title} />
        {error ? <p className="create__error" role="alert">{error}</p> : null}
        {replacing ? <ReplaceChoice key={project.id} projectId={project.id} value={supersedes?.id ?? ''} onChange={(next) => setReplaces(next ? { projectId: project.id, ...next } : null)} />
          : <button type="button" className="create__more" onClick={() => setReplacing(true)}>{t('create.decision.replaces')}</button>}
      </> : <p className="create__note">{startsSpaces(workspace) ? t('create.decision.noSpace') : t('create.decision.notInSpace')}</p>}
    </Panel>
  );
}

/** The accepted decisions a new one can replace: a choice in the decision form, read only when asked for, with Next and Previous past 50 (#1419). */
function ReplaceChoice({ projectId, value, onChange }: { projectId: string; value: string; onChange: (next: { id: string; title: string } | null) => void }) {
  const t = useT('create');
  const { me } = useShellData();
  const choices = useWorkChoices(me.user.id, projectId, { purpose: 'choices', choice: 'accepted_decisions' });
  const id = useId();
  const items = choices.page?.items.filter((item) => item.kind === 'decision') ?? [];
  const page = choices.page;
  const paged = !!page && (!!page.previousCursor || !!page.nextCursor || page.before > 0);
  const [kept, setKept] = useState<{ id: string; title: string } | null>(null);
  // "This replaces an older decision…" gave way to this choice: the keyboard goes on to it once its decisions are read.
  const field = useRef<HTMLButtonElement>(null);
  const ready = !!page;
  useEffect(() => { if (ready) field.current?.focus(); }, [ready]);
  return (
    <div className="create__replace">
      <label htmlFor={id}>{t('create.replace.question')}</label>
      <Select ref={field} id={id} value={value} disabled={!page} onChange={(next) => { const found = items.find((item) => item.id === next); const chosen = next ? { id: next, title: found?.title ?? kept?.title ?? '' } : null; setKept(chosen); onChange(chosen); }}>
        <Option value="">{t('create.replace.no')}</Option>
        {value && !items.some((item) => item.id === value) ? <Option value={value}>{kept?.title || t('create.replace.chosen')}</Option> : null}
        {items.map((item) => <Option key={item.id} value={item.id}>{item.title}</Option>)}
      </Select>
      {paged ? <WorkPagination {...choices} label={t('create.replace.pages')} noun="decisions" stepsWhenPaged /> : null}
      {choices.read.phase === 'unavailable' ? <p className="create__error" role="alert">{t('create.replace.failed')} <button type="button" className="create__more" onClick={choices.onRefresh}>{t('create.replace.retry')}</button></p> : null}
    </div>
  );
}

/**
 * Finds a message of this project with the same search as ⌘K, and links it as the task's source; or, with `kind="task"`, a task of this
 * project, which the new one becomes a part of (C-81).
 */
function LinkPicker({ projectId, taken, kind = 'source', onPick, onDone }: { projectId: string; taken: LinkableRef[]; kind?: 'source' | 'task'; onPick: (ref: LinkableRef, label: string) => void; onDone: () => void }) {
  const t = useT('create');
  const [query, setQuery] = useState('');
  /** `kind` is a task's number; a message has none, and its word is said where it is drawn. */
  type Found = { ref: LinkableRef; label: string; kind: string | null };
  const [answer, setAnswer] = useState<{ key: string; items: Found[] | null } | null>(null);
  const listId = useId();
  const text = query.trim();
  const key = `${kind}:${projectId}:${text}`;
  useEffect(() => {
    if (!text) return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      searchFlux({ q: text, place: `project:${projectId}`, limit: 12, type: kind === 'task' ? 'work' as const : 'message' as const }, controller.signal).then((response) => {
        const found: Found[] = [];
        for (const result of response.items) {
          const label = result.title.map((part) => part.text).join('');
          if (kind === 'task') { if (result.target.type === 'work' && result.task) found.push({ ref: { type: 'work', id: result.target.id }, label: `#${result.task.number} ${label}`, kind: `#${result.task.number}` }); }
          else if (result.target.type === 'message') found.push({ ref: { type: 'message', id: result.target.messageId }, label, kind: null });
        }
        setAnswer({ key, items: found });
      }).catch(() => { if (!controller.signal.aborted) setAnswer({ key, items: null }); });
    }, 140);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [text, projectId, key, kind]);
  const current = text && answer?.key === key ? answer : null;
  const state = !text ? 'idle' : !current ? 'loading' : current.items ? 'ready' : 'failed';
  // A link that was just taken no longer needs offering.
  const items = (current?.items ?? []).filter((f) => !taken.some((t) => t.type === f.ref.type && t.id === f.ref.id));
  // The window grows for the search (create.css) and the search and its results scroll into view, never cut under the footer (visual review 2026-11-17).
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollIntoView({ block: 'nearest' }); }, [state, items.length]);
  return (
    // The window grows for results only once something is typed: an empty search keeps its height, with one line that says what to type
    // (round 15 look-2 P2-5: 170 px of empty window under the field).
    <div ref={box} className={`create__picker${text ? ' create__picker--searching' : ''}`}>
      <SearchField className="ui-input" phoneIcon autoFocus={writeNow} aria-label={kind === 'task' ? t('create.picker.searchTasks') : t('create.picker.searchMessages')} aria-controls={listId} placeholder={kind === 'task' ? t('create.picker.searchTasks') : t('create.picker.searchMessages')} value={query}
        onValue={setQuery}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.stopPropagation(); onDone(); }
          else if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); const first = items[0]; if (first) onPick(first.ref, first.label); }
        }} />
      {state === 'loading' ? <Spinner /> : null}
      <ul id={listId} className="create__results" aria-label={kind === 'task' ? t('create.picker.tasks') : t('create.picker.messages')}>
        {text && state !== 'loading' ? items.map((item) => (
          <li key={`${item.ref.type}:${item.ref.id}`}><button type="button" className="create__result" onClick={() => onPick(item.ref, item.label)}><small>{item.kind ?? t('create.picker.message')}</small><span>{item.label}</span></button></li>
        )) : null}
      </ul>
      {!text ? <p className="create__note">{kind === 'task' ? t('create.picker.hintTask') : t('create.picker.hintMessage')}</p> : null}
      {text && state === 'ready' && !items.length ? <p className="create__note" role="status">{kind === 'task' ? t('create.picker.noTask') : t('create.picker.noMessage')}</p> : null}
      {state === 'failed' ? <p className="create__error" role="alert">{t('create.picker.unavailable')}</p> : null}
    </div>
  );
}
