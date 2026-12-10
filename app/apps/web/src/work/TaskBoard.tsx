import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useRevalidator } from 'react-router';
import type { PlaceTaskCommand, Project, ProjectWorkView, WorkGroup, WorkItem, WorkRowProjection, WorkStatus } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';
import { AgentIdentity, Button, Icon, MEDIA, StatusGlyph, Tabs, initials, useMediaQuery } from '../ui';
import { PersonName } from '../ui/PersonName';
import { youMark } from '../docs/youLabel';
import { useRowMotion } from '../ui/rowMotion';
import { placeWork, updateWork } from './api';
import { useReorder } from '../ui/reorder';
import { filterQuery, isFiltered, type TaskFilter } from './taskFilter';
import { STATUS_LABEL, blockedLine, dueShort, noOwnerWord, taskNumber } from './format';
import { Rich, useT, type T } from '../i18n';
import { STATE_KEYS, useStateChanges } from './taskState';
import { getProjectWorkView, workViewReadUrl } from './read-api';
import type { ReadState } from './read-state';
import { useWorkRead } from './useWorkRead';
import { agentAuthorOwner, useAgentOwners } from '../agents/owners';
import { useAgentHue } from '../agents/hues';
import { useShellPanel } from '../app/shellContext';
import { OwnerFaces, ownedBy } from './owners';
import { ChecklistCount, LabelPills, MessageCount, PriorityMark, RepeatMark, SubtaskCount } from './taskMarks';
import './board.css';

// The Tasks board (#136, UI116-4, #868): four columns, the four states. A card has a place in its column, shared by the space (C-93, #1695): a drag with a mouse
// or pen puts it above or below another card of any column (a 2 px ink line shows where), Alt+Up and Alt+Down move the focused card, and on the phone a long press
// and a drag move it within the shown status. A move to another column is the existing versioned status command, then its place.
//
// On the phone (up to 640 px) the board shows ONE status at a time under a row of the four statuses with their counts (#1560): a tap on a status or a
// swipe sideways moves to it, and nothing scrolls sideways. The other widths keep the four columns.
//
// Cards are bounded native rows (#155), never a full project work collection: each column is the
// first page (at most 50, newest first) of its native Tasks group, read for this account and
// project, and a column that holds more says so and opens that group in the List, which pages
// through all of it. Where a card came from is one bounded source-relation read for the loaded
// cards. See docs/development/performance/2026-10-04-native-task-board-integration.md.

export type ColumnId = 'open' | 'in_progress' | 'blocked' | 'done';

interface Column { id: ColumnId; label: string; status: WorkStatus; group: WorkGroup }

/** The four columns are the four states (#868): To do, Doing, Blocked and Done. */
export const COLUMNS: Column[] = [
  // Getters: a column's name is read where it is drawn, in the language in use (never fixed when this file loads).
  { id: 'open', get label() { return STATUS_LABEL.open; }, status: 'open', group: 'open' },
  { id: 'in_progress', get label() { return STATUS_LABEL.in_progress; }, status: 'in_progress', group: 'in_progress' },
  { id: 'blocked', get label() { return STATUS_LABEL.blocked; }, status: 'blocked', group: 'blocked' },
  { id: 'done', get label() { return STATUS_LABEL.done; }, status: 'done', group: 'finished' },
];
const LABEL: Record<ColumnId, string> = STATUS_LABEL;

/** A dropped task is Done with a "dropped" note, in the Done column. */
export const columnOf = (status: WorkStatus): ColumnId =>
  status === 'open' ? 'open' : status === 'in_progress' ? 'in_progress' : status === 'blocked' ? 'blocked' : 'done';

/** A short, stable label of the task's own id; the full id is its title and in Details. */
export const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8).toUpperCase();

/** One card: a bounded native task row, not a full WorkItem. */
type BoardTask = WorkRowProjection;

/** The board's search over its loaded cards: the title, its owners, what it waits for, its labels, its number ("#12") or its id. */
export function matchesTask(item: Pick<BoardTask, 'id' | 'number' | 'title' | 'owners' | 'blocker'> & Partial<Pick<BoardTask, 'labels'>>, query: string) { // i18n-skip: a type or a handler, not text
  if (!query) return true;
  const q = query.toLowerCase().trim();
  if (/^#\d+$/.test(q)) return taskNumber(item) === q;
  return [item.title, ...item.owners.map((owner) => owner.name), ...(item.labels ?? []).map((label) => label.name), item.blocker ?? '', shortId(item.id), item.id].some((text) => text.toLowerCase().includes(q));
}

/** A calm sentence for a refused or failed move; the board then shows the stored state. */
function moveError(t: T, error: unknown, title: string) {
  if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') return t('work.board.conflict', { title });
  if (error instanceof ApiError && error.code === 'TASK_PREREQUISITES_UNMET') return t('work.board.prerequisites', { title });
  if (error instanceof ApiError && error.status === 404) return t('work.board.gone', { title });
  if (error instanceof ApiError && error.status === 403) return t('work.change.readOnly');
  if (error instanceof NetworkError) return t('work.board.offline', { title });
  return t('work.board.failed', { title });
}

/** A keyboard or menu move keeps focus on its card for this long while the card is redrawn. */
const focusDeadline = () => performance.now() + 5000;

const without = <T,>(record: Record<string, T>, key: string) => { // i18n-skip: a type or a handler, not text
  const next = { ...record };
  delete next[key];
  return next;
};

interface Drag {
  id: string; number: number; title: string; from: ColumnId; pointerId: number;
  x0: number; y0: number; dx: number; dy: number; width: number;
  started: boolean; cancelled: boolean; over: ColumnId | null; slot: Slot | null;
}
/** Where a dragged card will land: in this column, above the card `beforeId` (null: after the last one loaded). */
interface Slot { column: ColumnId; beforeId: string | null }


interface CardProps {
  agentOwner?: string;
  item: BoardTask; meId: string; writable: boolean; hintId: string;
  saving: boolean; dragged: boolean; lifted: boolean; slot?: 'before' | 'after';
  onPointerDown: (event: ReactPointerEvent<HTMLLIElement>) => void;
  onClickCapture: (event: ReactMouseEvent) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onKeyUp: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onBlur: () => void;
  onOpen: () => void;
}

/**
 * One card as drawn (#868): its title, its labels as pills (#1694), then one line: its priority's mark when it is not Normal (#1693), its number, a due
 * day when it has one and ↻ when it repeats (#1698), `☑ 2/5` when it has a checklist (#1692), `↳ 1/3` when it has subtasks and a bubble with the number
 * of messages in its discussion (#1696), each only when it is not zero, and its owner's face, an agent tag or "No owner"; several
 * owners are their faces, up to three, then "+2" (#1669).
 * A blocked card says what it waits for in one line. There is no ⋯: a card opens its task, whose panel holds the actions; a
 * mouse or pen drags it, and the keyboard moves it (Space, arrows, Space) or sets its state (1–4).
 */
function Card({ item, agentOwner, meId, writable, hintId, saving, dragged, lifted, slot, onPointerDown, onClickCapture, onKeyDown, onKeyUp, onBlur, onOpen }: CardProps) {
  const t = useT('work');
  const hue = useAgentHue();
  // The task the one panel shows: its card is the open one (#763 IN-3), a soft fill (board.css). Each card reads it for itself, so a panel
  // opened or closed draws only the card it marks, not the whole board in the press that moves the sheet (#1689).
  const open = useShellPanel((shown) => shown.shownObject?.kind === 'work' && shown.shownObject.id === item.id);
  const blocked = item.status === 'blocked';
  const owner = item.owners.length === 1 ? item.owners[0]! : null;
  const dropped = item.status === 'done' && item.dropped;
  const note = saving ? t('work.board.saving') : dropped ? t('work.state.droppedNote') : null;
  const classes = ['tb-card', blocked && 'tb-card--blocked', dropped && 'tb-card--set-aside',
    dragged && 'is-dragging', lifted && 'is-lifted', saving && 'is-saving', slot === 'before' && 'is-slot-before', slot === 'after' && 'is-slot-after'].filter(Boolean).join(' ');
  return (
    <li className={classes} data-card-id={item.id} aria-busy={saving || undefined}
      onPointerDown={onPointerDown} onClickCapture={onClickCapture} onDragStart={(event) => event.preventDefault()}>
      <h3 className="tb-card__t">
        <button type="button" className="tb-card__open" onClick={onOpen} onKeyDown={onKeyDown} onKeyUp={onKeyUp} onBlur={onBlur}
          aria-describedby={writable ? hintId : undefined} aria-current={open ? 'true' : undefined}><span className="tb-card__title">{item.title}</span></button>
      </h3>
      {blocked ? <p className="tb-card__blocker">{blockedLine(item, meId)}</p> : null}
      <LabelPills labels={item.labels} className="tb-card__labels" />
      <div className="tb-card__foot">
        <PriorityMark priority={item.priority} />
        <span className="tb-card__id" title={t('work.board.cardTitle', { number: taskNumber(item), id: item.id })}><span className="ui-vh">{t('work.board.taskWord')}</span><span className="ui-task-number">{taskNumber(item)}</span></span>
        {item.dueOn ? <span className="tb-card__due">{dueShort(item.dueOn)}<RepeatMark repeat={item.repeat} /></span> : null}
        <ChecklistCount counts={item.checklistCounts} />
        <SubtaskCount counts={item.subtaskCounts} />
        <MessageCount count={item.messageCount} />
        {note ? <span className="tb-card__state">{note}</span> : null}
        {item.owners.length > 1 ? <span className="tb-card__owner"><OwnerFaces owners={item.owners} meId={meId} hue={hue} /></span> : owner ? (
          // A person is a face and a name; an agent is Kreska and its one label, "Planner · Ada's agent", on one line (#1364).
          owner.kind === 'agent'
            ? <span className="tb-card__owner tb-card__owner--agent"><AgentIdentity name={owner.name} owner={agentOwner} icon={20} hue={hue(owner)} /></span>
            : <span className="tb-card__owner">
              <span className="tb-av" aria-hidden="true">{initials(owner.name)}</span>
              {/* "(you)" stays whole where the column is narrow (beside the open panel), and the name gives way (round 14 daily P2-3). */}
              <PersonName className="tb-card__name" name={owner.name} mark={owner.id === meId ? youMark() : null} />
            </span>
        ) : <span className="tb-card__owner tb-card__owner--none">{noOwnerWord()}</span>}
      </div>
    </li>
  );
}

export interface TaskBoardProps {
  project: Project;
  /** The Tasks tab's bounded read of the open group (it also carries the shared project summary). */
  openRead: ReadState<ProjectWorkView>;
  meId: string;
  mine: boolean;
  /** The Filter's choices (C-93, #1696): every column reads with them, on the server. */
  filter: TaskFilter;
  /** Lowercased search text; empty shows everything loaded. */
  query: string;
  writable: boolean;
  /** Changes when the Tasks tab asks every board read to refresh. */
  revision: number;
  openWork: (id: string, title: string) => void;
  refresh: () => void;
  /** Opens one native group in the List, which pages through all of it. */
  showInList: (group: WorkGroup) => void;
  clearFilters: () => void;
}

/** The first bounded page (newest 50) of one native Tasks group, for this account and project. */
function useGroupRead(accountId: string, projectId: string, group: WorkGroup, mine: boolean, filter: TaskFilter, revision: number, idle: boolean) {
  const fields = useMemo(() => filterQuery(filter), [filter]);
  const query = useMemo(() => ({ purpose: 'tasks' as const, group, mine, ...fields }), [group, mine, fields]);
  const selector = workViewReadUrl(projectId, query);
  const scope = useMemo(() => ({ accountId, projectId, selector }), [accountId, projectId, selector]);
  const load = useCallback((signal: AbortSignal) => getProjectWorkView(projectId, query, signal), [projectId, query]);
  return useWorkRead(scope, load, revision, idle);
}

const loaded = (read: ReadState<ProjectWorkView>) => read.phase === 'ready' || read.phase === 'refreshing' ? read.value : null;
const rowsOf = (page: ProjectWorkView | null) => page?.items.filter((item): item is BoardTask => item.kind === 'work') ?? [];
/** Tasks of this group that the bounded first page does not show. */
const beyond = (page: ProjectWorkView | null) => page ? Math.max(0, page.total - page.items.length) : 0;
interface ConfirmedTask {
  item: WorkItem;
  row: BoardTask | null;
  scope: string;
  generations: readonly number[];
}
const withStoredState = (row: BoardTask, saved: WorkItem): BoardTask => ({
  ...row, status: saved.status, version: saved.version, owners: saved.owners, blocker: saved.blocker, updatedAt: saved.updatedAt,
});

/** The phone's shown status: a long press, then a drag, moves a card within it (the app's own reorder, as the spaces list has). */
function ReorderColumn({ list, enabled, onMove }: { list: RefObject<HTMLOListElement | null>; enabled: boolean; onMove: (id: string, to: number) => void }) {
  useReorder(list, { rows: '.tb-card', idOf: (row) => row.dataset.cardId ?? '', fixed: 0, onMove, enabled });
  return null;
}

/** A `memo`: a sheet that opens over the board changes the address, not what the board shows, and its cards are not drawn again for it (#1689). */
export const TaskBoard = memo(function TaskBoard({ project, openRead, meId, mine, filter, query, writable, revision, openWork, refresh, showInList, clearFilters }: TaskBoardProps) {
  const t = useT('work');
  const owners = useAgentOwners(project);
  const hintId = useId();
  const boardRef = useRef<HTMLDivElement>(null);
  // The phone's one status at a time (#1560): it opens on To do; a tap on the status row or a sideways swipe on the column moves it.
  const phone = useMediaQuery(MEDIA.phone);
  const [shownColumn, setShownColumn] = useState<ColumnId>('open');
  const ghostRef = useRef<HTMLDivElement>(null);
  // Moves in flight (shown in their target column) and the stored result of each finished move
  // until the board's own reads catch up with that version.
  const [pending, setPending] = useState<Record<string, ColumnId>>({});
  const [confirmed, setConfirmed] = useState<Record<string, ConfirmedTask>>({});
  const [spoken, setSpoken] = useState('');
  const [dragging, setDragging] = useState<{ id: string; number: number; title: string; width: number; x: number; y: number } | null>(null);
  const [over, setOver] = useState<ColumnId | null>(null);
  // Where a dragged card will land (the ink line), and the places of cards just placed: shown until every column read has caught up with them.
  const [slot, setSlot] = useState<Slot | null>(null);
  const [placed, setPlaced] = useState<Record<string, { to: ColumnId; beforeId: string | null; generations: readonly number[] }>>({});
  const lists = { open: useRef<HTMLOListElement>(null), in_progress: useRef<HTMLOListElement>(null), blocked: useRef<HTMLOListElement>(null), done: useRef<HTMLOListElement>(null) };
  const [lifted, setLifted] = useState<{ id: string; from: ColumnId; to: ColumnId } | null>(null);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const spaceLift = useRef(false);
  const focusCard = useRef<{ id: string; until: number } | null>(null);
  const attempts = useRef(new Map<string, string>());
  const latest = useRef<BoardTask[]>([]);
  // The Open column is the Tasks tab's own read; the other groups are read here, each a bounded
  // first page that re-reads with the tab's refreshes and the router's revalidation.
  const idle = useRevalidator().state === 'idle';
  const progressRead = useGroupRead(meId, project.id, 'in_progress', mine, filter, revision, idle);
  const blockedRead = useGroupRead(meId, project.id, 'blocked', mine, filter, revision, idle);
  const finishedRead = useGroupRead(meId, project.id, 'finished', mine, filter, revision, idle);
  const reads = [openRead, progressRead, blockedRead, finishedRead];
  const openPage = loaded(openRead);
  const progressPage = loaded(progressRead);
  const blockedPage = loaded(blockedRead);
  const finishedPage = loaded(finishedRead);
  const unavailable = reads.some((read) => read.phase === 'unavailable');
  // A column whose read failed says so; it never says "Loading" next to the error above the board (visual review 2026-11-17, core 8).
  const failedRead: Record<ColumnId, boolean> = {
    open: openRead.phase === 'unavailable', in_progress: progressRead.phase === 'unavailable',
    blocked: blockedRead.phase === 'unavailable', done: finishedRead.phase === 'unavailable',
  };
  const allFailed = reads.every((read) => read.phase === 'unavailable');
  const waitingFor: Record<ColumnId, boolean> = { open: !openPage, in_progress: !progressPage, blocked: !blockedPage, done: !finishedPage };
  // A card that moves to another column slides there, a new one grows in and one that left collapses (#593 AC-4); the first
  // read of each column only replaces what the board showed.
  useRowMotion(boardRef, '.tb-card[data-card-id]', (el) => el.dataset.cardId, [meId, project.id, mine, query, Object.values(waitingFor).join()].join('|'));

  const confirmationScope = JSON.stringify([meId, project.id, mine, filter, query.trim().toLowerCase()]);
  const readGenerations = useRef<readonly number[]>([]);
  useLayoutEffect(() => { readGenerations.current = reads.map((read) => read.generation); });
  const rememberSaved = useCallback((saved: WorkItem, before: BoardTask | undefined) => {
    const generations = readGenerations.current;
    setConfirmed((now) => ({ ...now, [saved.id]: {
      item: saved, row: before ? withStoredState(before, saved) : null, scope: confirmationScope, generations,
    } }));
  }, [confirmationScope]);
  const shownSaved = useCallback((saved: WorkItem) => {
    rememberSaved(saved, latest.current.find((row) => row.id === saved.id));
  }, [rememberSaved]);
  const { change: changeState, offer: offerUndo } = useStateChanges(shownSaved, refresh);
  const [refusal, setRefusal] = useState<string | null>(null);

  // A server acknowledgment outlives staggered group snapshots, but not its read scope or a
  // newer authoritative observation. Once every group has completed a later read, absence is
  // authoritative too (for example deletion/access changes), so a later refresh cannot revive it.
  const observedRows = reads.flatMap((read) => rowsOf(loaded(read)));
  let retained = confirmed;
  for (const [id, saved] of Object.entries(confirmed)) {
    const retired = saved.scope !== confirmationScope || unavailable
      || observedRows.some((row) => row.id === id && row.version >= saved.item.version)
      || reads.every((read, index) => read.phase === 'ready' && read.generation > (saved.generations[index] ?? -1));
    if (retired) { if (retained === confirmed) retained = { ...confirmed }; delete retained[id]; }
  }
  if (retained !== confirmed) setConfirmed(retained);

  // One row per task across the column reads (each its own observation); the newest version wins.
  const rows = new Map<string, BoardTask>();
  for (const row of [...rowsOf(openPage), ...rowsOf(progressPage), ...rowsOf(blockedPage), ...rowsOf(finishedPage)]) {
    const seen = rows.get(row.id);
    if (!seen || row.version > seen.version) rows.set(row.id, row);
  }
  // Keep the actual acknowledged row through the gap between its old and new groups. Without
  // it the focused button is removed, and the next real keyboard event lands on document.body.
  if (!unavailable && reads.every((read) => read.phase === 'ready' || read.phase === 'refreshing')) {
    for (const [id, saved] of Object.entries(retained)) {
      if (saved.scope === confirmationScope && saved.row && !rows.has(id)) rows.set(id, saved.row);
    }
  }
  const items = [...rows.values()]
    .map((item) => {
      const saved = retained[item.id];
      return saved?.scope === confirmationScope && saved.item.version > item.version ? withStoredState(item, saved.item) : item;
    });

  // After a keyboard or menu move the card is drawn in another column (and again if the move is
  // refused): keep focus on it for a moment, unless the person has moved on to something else.
  useLayoutEffect(() => {
    const wanted = focusCard.current;
    if (!wanted) return;
    const active = document.activeElement;
    if (performance.now() > wanted.until || (active && active !== document.body && !active.closest(`[data-card-id="${wanted.id}"]`))) {
      focusCard.current = null;
      return;
    }
    const button = boardRef.current?.querySelector<HTMLButtonElement>(`[data-card-id="${wanted.id}"] .tb-card__open`);
    if (button && active !== button) button.focus();
  });

  const cardIds = useRef<Record<ColumnId, string[]>>({ open: [], in_progress: [], blocked: [], done: [] });
  useEffect(() => { latest.current = items; });
  // "Mine" is the tasks the person or one of their own agents is among the owners of (#865, #1669); the server reads it the same way, this only
  // keeps a saved edit in step.
  const isMine = (item: BoardTask) => ownedBy(item.owners, meId);
  const shown = items.filter((item) => (!mine || isMine(item)) && matchesTask(item, query));
  const columnFor = (item: BoardTask) => pending[item.id] ?? columnOf(item.status);
  const cards: Record<ColumnId, BoardTask[]> = { open: [], in_progress: [], blocked: [], done: [] };
  for (const item of shown) cards[columnFor(item)].push(item);
  // A card just placed stands in its new place until the columns are read again (C-93); a place the reads have passed is dropped.
  const stillPlaced = Object.entries(placed).filter(([, one]) => !reads.every((read, index) => read.phase === 'ready' && read.generation > (one.generations[index] ?? -1)) && !unavailable);
  if (stillPlaced.length !== Object.keys(placed).length) setPlaced(Object.fromEntries(stillPlaced));
  for (const [id, one] of stillPlaced) {
    const card = shown.find((item) => item.id === id);
    if (!card) continue;
    for (const column of COLUMNS) cards[column.id] = cards[column.id].filter((item) => item.id !== id);
    const at = one.beforeId === null ? -1 : cards[one.to].findIndex((item) => item.id === one.beforeId);
    cards[one.to].splice(at < 0 ? cards[one.to].length : at, 0, card);
  }
  // Tasks of each column beyond its bounded first page; the List shows them.
  const hidden: Record<ColumnId, number> = { open: beyond(openPage), in_progress: beyond(progressPage), blocked: beyond(blockedPage), done: beyond(finishedPage) };
  useEffect(() => { cardIds.current = { open: cards.open.map((item) => item.id), in_progress: cards.in_progress.map((item) => item.id), blocked: cards.blocked.map((item) => item.id), done: cards.done.map((item) => item.id) }; });
  const highlight = dragging ? over : lifted && lifted.to !== lifted.from ? lifted.to : null;
  const filtered = !!query || mine || isFiltered(filter);

  const say = (text: string) => setSpoken(text);

  /** The card's place among the cards of `column` (without the card itself): above `beforeId`, or after the last one loaded. */
  const placementAmong = (column: ColumnId, id: string, beforeId: string | null): PlaceTaskCommand | null => {
    const others = cards[column].filter((item) => item.id !== id);
    if (!others.length) return null;
    return beforeId ? { before: beforeId } : { after: others[others.length - 1]!.id };
  };
  /** A read that began before the place (and before it was stored) may still land with the old order, so the card stays where it was put until the second read after each. */
  const placeStored = (id: string) => setPlaced((now) => now[id] ? { ...now, [id]: { ...now[id], generations: readGenerations.current.map((generation) => generation + 1) } } : now);
  const rememberPlace = (id: string, to: ColumnId, beforeId: string | null) => setPlaced((now) => ({ ...now, [id]: { to, beforeId, generations: readGenerations.current.map((generation) => generation + 1) } }));

  /** A card put somewhere in its own column: its place is written at once, with no version (the order is the space's, C-93). */
  async function reorder(item: BoardTask, column: ColumnId, beforeId: string | null, keepFocus: boolean): Promise<boolean> {
    const placement = placementAmong(column, item.id, beforeId);
    if (!placement || item.id in pending) return false;
    if (keepFocus) focusCard.current = { id: item.id, until: focusDeadline() };
    rememberPlace(item.id, column, beforeId);
    setPending((now) => ({ ...now, [item.id]: column }));
    setRefusal(null);
    try {
      await placeWork(item.id, placement);
      placeStored(item.id);
      say(t('work.board.movedIn', { title: item.title, column: LABEL[column] }));
      return true;
    } catch (cause) {
      setPlaced((now) => without(now, item.id));
      setRefusal(cause instanceof ApiError && cause.code === 'TASK_ORDER_TARGET_MOVED' ? t('work.board.targetMoved', { title: item.title })
        : cause instanceof NetworkError ? t('work.board.offline', { title: item.title }) : t('work.board.failedPlace', { title: item.title }));
      return false;
    } finally {
      setPending((now) => without(now, item.id));
      refresh();
    }
  }

  async function move(item: BoardTask, to: ColumnId, keepFocus: boolean, beforeId: string | null = null, atPlace = false) {
    const from = columnOf(item.status);
    if (from === to || item.id in pending) return;
    const status = COLUMNS.find((column) => column.id === to)!.status;
    // A retry of the same change of the same version reuses its command id (#154); another change gets a new one.
    const key = JSON.stringify([item.id, item.version, status]);
    const commandId = attempts.current.get(key) ?? crypto.randomUUID();
    attempts.current.set(key, commandId);
    // Focus follows the card to its new column; a narrow board scrolls to it with the focus.
    if (keepFocus) focusCard.current = { id: item.id, until: focusDeadline() };
    setPending((now) => ({ ...now, [item.id]: to }));
    if (atPlace) rememberPlace(item.id, to, beforeId);
    setRefusal(null);
    try {
      const saved = await updateWork(item, { status }, commandId);
      attempts.current.delete(key);
      rememberSaved(saved, item);
      // The status change puts the card on top of its new column; a drop elsewhere in it is the card's place, written next (C-93). A drop above the first card
      // is the top already.
      if (atPlace) {
        const target = placementAmong(to, item.id, beforeId);
        if (target && !(beforeId !== null && beforeId === cards[to].find((card) => card.id !== item.id)?.id))
          await placeWork(item.id, target).then(() => placeStored(item.id), () => setPlaced((now) => without(now, item.id)));
      }
      // A drag or "Move to…" is confirmed like a key or a tap: the bottom toast with Undo (Z), so the board never shifts (#763 C3).
      offerUndo(item, saved, status);
    } catch (cause) {
      // A refusal is final for this version; a lost response keeps its id so a retry cannot apply twice.
      if (cause instanceof ApiError) attempts.current.delete(key);
      // A refusal says why where it happened, until dismissed (the card is back where it was).
      setRefusal(moveError(t, cause, item.title));
    } finally {
      setPending((now) => without(now, item.id));
      refresh();
    }
  }

  // ---------------------------------------------------------------- pointer dragging (mouse and pen)

  /**
   * The lane a dragged task is over (#1673, C-81): picked by the pointer's x at any height of the board, so the whole lane takes the drop, not
   * only the space its cards fill. A gap between two lanes gives the nearer one. Outside the board (above it, below it, beside the four lanes,
   * or over another layer such as the panel) it is no lane and the drop cancels.
   */
  const columnAt = (x: number, y: number): ColumnId | null => {
    const board = boardRef.current;
    if (!board) return null;
    const frame = board.getBoundingClientRect();
    // Another layer over the board (the task's panel as a sheet, a menu) is not the board.
    const hit = document.elementFromPoint(x, y);
    if (!(hit instanceof Element) || !(board.parentElement ?? board).contains(hit)) return null;
    const lanes = [...board.querySelectorAll<HTMLElement>(':scope > .tb-col')].flatMap((lane) => {
      const box = lane.getBoundingClientRect();
      return box.width > 0 ? [{ id: lane.dataset.column as ColumnId, left: box.left, right: box.right }] : [];
    });
    if (!lanes.length || y < frame.top || y > frame.bottom) return null;
    // The lit area reaches a few pixels past its lane (its own padding): the board's edge belongs to the lane beside it.
    const reach = 6;
    if (x < Math.min(...lanes.map((lane) => lane.left)) - reach || x > Math.max(...lanes.map((lane) => lane.right)) + reach) return null;
    const distance = (lane: { left: number; right: number }) => (x < lane.left ? lane.left - x : x > lane.right ? x - lane.right : 0);
    return lanes.reduce((nearest, lane) => (distance(lane) < distance(nearest) ? lane : nearest)).id;
  };

  /** The slot a pointer at height `y` over `column` means: above the first card (not the dragged one) whose middle is below it, else after the last. */
  const slotAt = (column: ColumnId, y: number, draggedId: string): Slot => {
    const els = [...(boardRef.current?.querySelectorAll<HTMLElement>(`:scope > .tb-col[data-column="${column}"] .tb-card[data-card-id]`) ?? [])].filter((el) => el.dataset.cardId !== draggedId);
    for (const el of els) {
      const box = el.getBoundingClientRect();
      if (y < box.top + box.height / 2) return { column, beforeId: el.dataset.cardId! };
    }
    return { column, beforeId: null };
  };
  /** Whether putting the card at `landing` of its own column changes its place. */
  const changesPlace = (id: string, landing: Slot) => {
    const ids = cardIds.current[landing.column];
    const others = ids.filter((one) => one !== id);
    return (landing.beforeId ? others.indexOf(landing.beforeId) : others.length) !== ids.indexOf(id);
  };

  const startDrag = (event: ReactPointerEvent<HTMLLIElement>, item: BoardTask, from: ColumnId) => {
    // Touch scrolls the board; on touch a task's state changes in its panel (Status).
    // The phone's shown status reorders with the app's own reorder (a long press, then a drag; a mouse too): see useReorder below.
    if (!writable || phone || event.button !== 0 || event.pointerType === 'touch' || item.id in pending || drag.current) return;
    if ((event.target as Element).closest('a')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const state: Drag = { id: item.id, number: item.number, title: item.title, from, pointerId: event.pointerId, x0: event.clientX, y0: event.clientY,
      dx: event.clientX - rect.left, dy: event.clientY - rect.top, width: rect.width, started: false, cancelled: false, over: null, slot: null };
    drag.current = state;
    const scroller = boardRef.current?.closest<HTMLElement>('.pane-scroll') ?? null;
    const clear = () => {
      document.documentElement.classList.remove('tb-is-dragging');
      setDragging(null);
      setOver(null);
      setSlot(null);
    };
    const cancel = () => {
      if (!state.started || state.cancelled) return;
      state.cancelled = true;
      state.over = null;
      state.slot = null;
      clear();
      say(t('work.board.cancelled', { title: state.title, column: LABEL[state.from] }));
    };
    const onMove = (pointer: PointerEvent) => {
      if (pointer.pointerId !== state.pointerId || state.cancelled) return;
      if (!state.started) {
        if (Math.hypot(pointer.clientX - state.x0, pointer.clientY - state.y0) < 6) return;
        state.started = true;
        window.getSelection()?.removeAllRanges();
        document.documentElement.classList.add('tb-is-dragging');
        setLifted(null);
        setDragging({ id: state.id, number: state.number, title: state.title, width: state.width, x: pointer.clientX - state.dx, y: pointer.clientY - state.dy });
      }
      pointer.preventDefault();
      if (ghostRef.current) ghostRef.current.style.transform = `translate(${pointer.clientX - state.dx}px, ${pointer.clientY - state.dy}px)`;
      const target = columnAt(pointer.clientX, pointer.clientY);
      const next = target && target !== state.from ? target : null;
      if (next !== state.over) { state.over = next; setOver(next); }
      // Where it will land: above the card whose middle the pointer has not passed, or after the last one (the 2 px ink line).
      const slotNow = target ? slotAt(target, pointer.clientY, state.id) : null;
      if (slotNow?.column !== state.slot?.column || slotNow?.beforeId !== state.slot?.beforeId) { state.slot = slotNow; setSlot(slotNow); }
      // Near the top or bottom edge, the board scrolls so a long column stays reachable.
      if (scroller) {
        const box = scroller.getBoundingClientRect();
        if (pointer.clientY < box.top + 40) scroller.scrollTop -= 14;
        else if (pointer.clientY > box.bottom - 40) scroller.scrollTop += 14;
      }
    };
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== 'Escape' || !state.started || state.cancelled) return;
      key.preventDefault();
      key.stopPropagation();
      cancel();
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onCancel);
      drag.current = null;
    };
    const onCancel = () => { cancel(); finish(); };
    const onUp = (pointer: PointerEvent) => {
      if (pointer.pointerId !== state.pointerId) return;
      finish();
      if (!state.started) return;
      // The click that ends a drag must not also open the card.
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 0);
      if (state.cancelled) return;
      const landing = state.slot;
      clear();
      const now = latest.current.find((candidate) => candidate.id === state.id);
      // Dropped outside a column, or where it already is: nothing changes.
      if (landing && now && landing.column !== state.from) void move(now, landing.column, false, landing.beforeId, true);
      else if (landing && now && changesPlace(state.id, landing)) void reorder(now, landing.column, landing.beforeId, false);
      else say(t('work.board.stays', { title: state.title, column: LABEL[state.from] }));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onCancel);
  };

  // Position the ghost where the drag started; later pointer moves place it directly.
  useLayoutEffect(() => {
    if (dragging && ghostRef.current) ghostRef.current.style.transform = `translate(${dragging.x}px, ${dragging.y}px)`;
  }, [dragging]);

  // ---------------------------------------------------------------- keyboard: Space, arrows, Space

  const onCardKey = (event: ReactKeyboardEvent<HTMLButtonElement>, item: BoardTask, from: ColumnId) => {
    if (!writable) return;
    if (!lifted || lifted.id !== item.id) {
      // Alt+Up and Alt+Down put the card one place up or down in its column (C-93, #1695): the keyboard's way to the order.
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        if (item.id in pending) return;
        const column = cards[from];
        const at = column.findIndex((one) => one.id === item.id);
        const up = event.key === 'ArrowUp';
        if (up ? at <= 0 : at >= column.length - 1) {
          // The last card loaded is not the last of the column while the List holds more of it.
          const more = up || query ? 0 : hidden[from];
          say(more ? t('work.board.lastLoaded', { title: item.title, column: LABEL[from], more }) : t('work.board.edge', { title: item.title, where: up ? 'first' : 'last', column: LABEL[from] }));
          return;
        }
        // The new place is spoken only when it was stored; a refusal says so (and the board shows why).
        void reorder(item, from, up ? column[at - 1]!.id : column[at + 2]?.id ?? null, true).then((placed) =>
          say(placed ? t('work.board.position', { title: item.title, at: up ? at : at + 2, total: column.length, column: LABEL[from] }) : t('work.board.notMovedIn', { title: item.title, column: LABEL[from] })));
        return;
      }
      // 1-4 set the state at once (F-026 S9); the toast offers Undo.
      const status = STATE_KEYS[event.key];
      if (status && !event.ctrlKey && !event.metaKey && !event.altKey && !event.repeat && !(item.id in pending)) {
        event.preventDefault();
        if (status === item.status) { say(t('work.board.already', { title: item.title, state: STATUS_LABEL[status] })); return; }
        focusCard.current = { id: item.id, until: focusDeadline() };
        void changeState(item, status).then((stored) => { if (stored) say(t('work.board.isNow', { number: taskNumber(item), state: STATUS_LABEL[status] })); });
        return;
      }
      if (event.key !== ' ' || event.repeat || item.id in pending) return;
      event.preventDefault();
      spaceLift.current = true;
      setLifted({ id: item.id, from, to: from });
      say(t('work.board.pickedUp', { title: item.title, column: LABEL[from] }));
      return;
    }
    const index = COLUMNS.findIndex((column) => column.id === lifted.to);
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = COLUMNS[Math.min(COLUMNS.length - 1, Math.max(0, index + (event.key === 'ArrowRight' ? 1 : -1)))]!.id;
      setLifted({ ...lifted, to: next });
      say(t('work.board.column', { here: next === lifted.from ? 'yes' : 'no', column: LABEL[next] }));
    } else if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (event.key === ' ') spaceLift.current = true;
      setLifted(null);
      if (lifted.to === lifted.from) say(t('work.board.stays', { title: item.title, column: LABEL[lifted.from] }));
      else void move(item, lifted.to, true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setLifted(null);
      say(t('work.board.cancelled', { title: item.title, column: LABEL[lifted.from] }));
    } else if (event.key === 'Tab') {
      setLifted(null);
    }
  };
  const onCardKeyUp = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    // The Space that lifts or drops a card is not also a click that opens it.
    if (event.key === ' ' && spaceLift.current) { event.preventDefault(); spaceLift.current = false; }
  };

  // Without a search a column counts every task of its groups (exact native totals); a search
  // counts the loaded cards it matches.
  const totals: Record<ColumnId, number> = {
    open: cards.open.length + (query ? 0 : hidden.open),
    in_progress: cards.in_progress.length + (query ? 0 : hidden.in_progress),
    blocked: cards.blocked.length + (query ? 0 : hidden.blocked),
    done: cards.done.length + (query ? 0 : hidden.done),
  };
  const truncated = Object.values(hidden).some(Boolean);

  const showColumn = (id: ColumnId) => {
    setShownColumn(id);
    boardRef.current?.closest<HTMLElement>('.pane-scroll')?.scrollTo({ top: 0 });
  };
  const columnIds = `${hintId}-col`;
  /** The ink line of the slot a dragged card would land in: above `beforeId`, or under the last card of the column. */
  const slotFor = (column: ColumnId, id: string, list: BoardTask[]): 'before' | 'after' | undefined => {
    if (!slot || slot.column !== column) return undefined;
    if (slot.beforeId === id) return 'before';
    return slot.beforeId === null && [...list].reverse().find((card) => card.id !== dragging?.id)?.id === id ? 'after' : undefined;
  };
  // A sideways swipe anywhere in the tab's scroll area (a short column leaves most of it empty) moves to the next or the previous status; the status row's tap is
  // its visible alternative. A mostly vertical move is the page scrolling, and `touch-action: pan-y pinch-zoom` keeps the browser from taking a sideways one
  // while a pinch still zooms the page (a two-finger pinch is the browser's, which cancels the swipe).
  useEffect(() => {
    const scroller = phone ? boardRef.current?.closest<HTMLElement>('.pane-scroll') : null;
    if (!scroller) return undefined;
    let start: { x: number; y: number; id: number } | null = null;
    const down = (event: PointerEvent) => { start = event.pointerType === 'touch' ? { x: event.clientX, y: event.clientY, id: event.pointerId } : null; };
    const up = (event: PointerEvent) => {
      const from = start;
      start = null;
      if (!from || from.id !== event.pointerId) return;
      const dx = event.clientX - from.x;
      const dy = event.clientY - from.y;
      if (Math.abs(dx) < 48 || Math.abs(dx) < 1.5 * Math.abs(dy)) return;
      // Past the first or the last status nothing moves, and the column keeps its scroll.
      const shown = boardRef.current?.querySelector<HTMLElement>('.tb-col:not([hidden])')?.dataset.column;
      const next = COLUMNS[COLUMNS.findIndex((column) => column.id === shown) + (dx < 0 ? 1 : -1)]?.id;
      if (!next) return;
      setShownColumn(next);
      scroller.scrollTo({ top: 0 });
    };
    const cancel = () => { start = null; };
    const touchAction = scroller.style.touchAction;
    scroller.style.touchAction = 'pan-y pinch-zoom';
    scroller.addEventListener('pointerdown', down);
    scroller.addEventListener('pointerup', up);
    scroller.addEventListener('pointercancel', cancel);
    return () => {
      scroller.style.touchAction = touchAction;
      scroller.removeEventListener('pointerdown', down);
      scroller.removeEventListener('pointerup', up);
      scroller.removeEventListener('pointercancel', cancel);
    };
  }, [phone]);

  return (
    <div className="tb-wrap">
      <p id={hintId} className="ui-vh">{t('work.board.hint', { open: STATUS_LABEL.open, doing: STATUS_LABEL.in_progress, blocked: STATUS_LABEL.blocked, done: STATUS_LABEL.done })}</p>
      <p className="ui-vh" aria-live="polite">{spoken}</p>
      {/* While a card is picked up by keyboard, say where it goes and how, on screen too (the live
          region above already speaks it, so this copy is hidden from assistive technology). */}
      {lifted ? (
        <p className="tb-note tb-note--moving" aria-hidden="true">
          <Icon name="tasks" size={14} />
          <span><Rich area="work" k="work.board.moving" values={{ title: items.find((item) => item.id === lifted.id)?.title ?? t('work.board.taskFallback'), column: LABEL[lifted.to] }} components={[<b />]} /></span>
        </p>
      ) : null}
      {refusal ? (
        <div className="tb-note tb-note--error" role="alert">
          <Icon name="alert" size={14} /><span>{refusal}</span>
          <button type="button" className="tb-note__x" onClick={() => setRefusal(null)}>{t('work.board.dismiss')}</button>
        </div>
      ) : null}
      {unavailable ? (
        <div className="tb-note tb-note--error" role="alert">
          <Icon name="alert" size={14} /><span>{allFailed ? t('work.board.loadFailed') : t('work.board.someFailed')}</span>
          <button type="button" className="tb-note__x" onClick={refresh}>{t('work.pages.refresh')}</button>
        </div>
      ) : null}
      {query && truncated ? (
        <p className="tb-note" role="note"><Icon name="search" size={14} /><span>{t('work.board.truncated')}</span></p>
      ) : null}
      {filtered && !shown.length && !Object.values(waitingFor).some(Boolean) ? (
        <p className="tb-none" role="status">
          {query ? t('work.board.noMatch', { mine: mine ? 'yes' : 'no', query }) : t('work.board.noneMine')}{' '}
          <Button variant="link" size="sm" onClick={clearFilters}>{t('work.board.showEvery')}</Button>
        </p>
      ) : null}
      {phone ? (
        // The four statuses, each with its glyph and count, always in view (it sticks under the control row while the column scrolls).
        <Tabs variant="segmented" className="tb-status" label={t('work.board.status')} panelIdPrefix={columnIds} value={shownColumn} onChange={(id) => showColumn(id as ColumnId)}
          items={COLUMNS.map((column) => ({
            id: column.id, label: column.label, glyph: <StatusGlyph status={column.status} size={14} />,
            ...(failedRead[column.id] ? {} : { count: totals[column.id], countLabel: t('work.board.countLabel', { count: totals[column.id] }) }),
          }))} />
      ) : null}
      {COLUMNS.map((column) => (
        <ReorderColumn key={column.id} list={lists[column.id]} enabled={phone && writable && column.id === shownColumn && cards[column.id].length > 1}
          onMove={(id, to) => { const item = latest.current.find((card) => card.id === id); if (item) void reorder(item, column.id, cardIds.current[column.id].filter((one) => one !== id)[to] ?? null, false); }} />
      ))}
      <div className={`tb-board${writable ? ' tb-board--movable' : ''}${phone ? ' tb-board--one' : ''}`} ref={boardRef}>
        {COLUMNS.map((column) => {
          const list = cards[column.id];
          const headingId = `${hintId}-${column.id}`;
          return (
            <section key={column.id} className="tb-col" data-column={column.id} id={phone ? `${columnIds}-${column.id}` : undefined}
              role={phone ? 'tabpanel' : undefined} aria-labelledby={phone ? `${columnIds}-tab-${column.id}` : headingId} hidden={phone && column.id !== shownColumn}>
              <div className="tb-col__head">
                <StatusGlyph status={column.status} className="tb-col__g" />
                <h2 className="tb-col__h" id={headingId}>{column.label}</h2>
                {failedRead[column.id] ? null : <span className="tb-col__n">{totals[column.id]}<span className="ui-vh"> {t('work.toolbar.total', { all: totals[column.id] })}</span></span>}
              </div>
              <div className={`tb-col__cards${highlight === column.id ? ' is-over' : ''}`}>
                {list.length ? (
                  <ol className="tb-col__list" ref={lists[column.id]}>
                    {list.map((item) => (
                      <Card key={item.id} item={item} agentOwner={item.owners.length === 1 && item.owners[0]!.kind === 'agent' ? agentAuthorOwner(item.owners[0]!, owners) : undefined} meId={meId} writable={writable} hintId={hintId}
                        saving={item.id in pending} dragged={dragging?.id === item.id} lifted={lifted?.id === item.id} slot={slotFor(column.id, item.id, list)}
                        onPointerDown={(event) => startDrag(event, item, column.id)}
                        onClickCapture={(event) => { if (suppressClick.current) { event.preventDefault(); event.stopPropagation(); } }}
                        onKeyDown={(event) => onCardKey(event, item, column.id)} onKeyUp={onCardKeyUp}
                        onBlur={() => { if (lifted?.id === item.id) { setLifted(null); say(t('work.board.cancelled', { title: item.title, column: LABEL[lifted.from] })); } }}
                        onOpen={() => { if (lifted?.id !== item.id) openWork(item.id, item.title); }}
 />
                    ))}
                  </ol>
                ) : dragging ? <p className="tb-col__empty tb-col__empty--drop">{t('work.board.drop')}</p>
                  : waitingFor[column.id] || !(filtered && !shown.length)
                  // One empty message for a search that matches nothing: the line above the board says it, not each column (#763 C7).
                  ? <p className="tb-col__empty">{failedRead[column.id] ? t('work.board.notLoaded') : waitingFor[column.id] ? t('work.board.loadingColumn', { column: column.label }) : filtered ? t('work.board.noneMatch') : t('work.board.noneYet')}</p> : null}
                {hidden[column.id] ? (
                  <button type="button" className="ws-none__b tb-col__more" onClick={() => showInList(column.group)}>
                    {t('work.board.more', { count: hidden[column.id] })}
                  </button>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
      {dragging ? createPortal(
        <div ref={ghostRef} className="tb-ghost" aria-hidden="true" style={{ width: dragging.width }}>
          <span className="tb-card__id"><span className="ui-task-number">{taskNumber(dragging)}</span></span>
          <span className="tb-ghost__t">{dragging.title}</span>
        </div>,
        document.body,
      ) : null}
    </div>
  );
});
