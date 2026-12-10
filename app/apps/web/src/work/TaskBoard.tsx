import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { useRevalidator } from 'react-router';
import type { Project, ProjectWorkView, WorkGroup, WorkItem, WorkRowProjection, WorkStatus } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';
import { AgentIdentity, Button, Icon, MEDIA, StatusGlyph, Tabs, initials, useMediaQuery } from '../ui';
import { PersonName } from '../ui/PersonName';
import { useRowMotion } from '../ui/rowMotion';
import { updateWork } from './api';
import { DROPPED, STATUS_LABEL, blockedLine, dueShort, taskNumber } from './format';
import { STATE_KEYS, useStateChanges } from './taskState';
import { getProjectWorkView, workViewReadUrl } from './read-api';
import type { ReadState } from './read-state';
import { useWorkRead } from './useWorkRead';
import { agentAuthorOwner, useAgentOwners } from '../agents/owners';
import { useAgentHue } from '../agents/hues';
import { useShellPanel } from '../app/shellContext';
import { NO_OWNER, OwnerFaces, ownedBy } from './owners';
import { ChecklistCount, LabelPills, PriorityMark, RepeatMark } from './taskMarks';
import './board.css';

// The Tasks board (#136, UI116-4, #868): four columns, the four states, and no
// card order. A card moves by dragging with a mouse or pen or by keyboard (Space, arrows, Space); on touch its state changes
// in its panel. Every move is the existing versioned status command.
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
  { id: 'open', label: STATUS_LABEL.open, status: 'open', group: 'open' },
  { id: 'in_progress', label: STATUS_LABEL.in_progress, status: 'in_progress', group: 'in_progress' },
  { id: 'blocked', label: STATUS_LABEL.blocked, status: 'blocked', group: 'blocked' },
  { id: 'done', label: STATUS_LABEL.done, status: 'done', group: 'finished' },
];
const LABEL: Record<ColumnId, string> = { open: STATUS_LABEL.open, in_progress: STATUS_LABEL.in_progress, blocked: STATUS_LABEL.blocked, done: STATUS_LABEL.done };

/** A dropped task is Done with a "dropped" note, in the Done column. */
export const columnOf = (status: WorkStatus): ColumnId =>
  status === 'open' ? 'open' : status === 'in_progress' ? 'in_progress' : status === 'blocked' ? 'blocked' : 'done';

/** A short, stable label of the task's own id; the full id is its title and in Details. */
export const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8).toUpperCase();

/** One card: a bounded native task row, not a full WorkItem. */
type BoardTask = WorkRowProjection;

/** The board's search over its loaded cards: the title, its owners, what it waits for, its labels, its number ("#12") or its id. */
export function matchesTask(item: Pick<BoardTask, 'id' | 'number' | 'title' | 'owners' | 'blocker'> & Partial<Pick<BoardTask, 'labels'>>, query: string) {
  if (!query) return true;
  const q = query.toLowerCase().trim();
  if (/^#\d+$/.test(q)) return taskNumber(item) === q;
  return [item.title, ...item.owners.map((owner) => owner.name), ...(item.labels ?? []).map((label) => label.name), item.blocker ?? '', shortId(item.id), item.id].some((text) => text.toLowerCase().includes(q));
}

/** A calm sentence for a refused or failed move; the board then shows the stored state. */
function moveError(error: unknown, title: string) {
  if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') return `“${title}” was changed by someone else a moment ago, so it was not moved. The board shows its current state.`;
  if (error instanceof ApiError && error.code === 'TASK_PREREQUISITES_UNMET') return `“${title}” was not moved: it can start or finish only when every task it waits for is done.`;
  if (error instanceof ApiError && error.status === 404) return `“${title}” is no longer available to you.`;
  if (error instanceof ApiError && error.status === 403) return 'You can read this space but not change it.';
  if (error instanceof NetworkError) return `Flux could not be reached, so “${title}” was not moved. Try again when you are online.`;
  return `“${title}” could not be moved. Its current state is shown; try again.`;
}

/** A keyboard or menu move keeps focus on its card for this long while the card is redrawn. */
const focusDeadline = () => performance.now() + 5000;

const without = <T,>(record: Record<string, T>, key: string) => {
  const next = { ...record };
  delete next[key];
  return next;
};

interface Drag {
  id: string; number: number; title: string; from: ColumnId; pointerId: number;
  x0: number; y0: number; dx: number; dy: number; width: number;
  started: boolean; cancelled: boolean; over: ColumnId | null;
}


interface CardProps {
  agentOwner?: string;
  item: BoardTask; meId: string; writable: boolean; hintId: string;
  saving: boolean; dragged: boolean; lifted: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLLIElement>) => void;
  onClickCapture: (event: ReactMouseEvent) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onKeyUp: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onBlur: () => void;
  onOpen: () => void;
}

/**
 * One card as drawn (#868): its title, its labels as pills (#1694), then one line: its priority's mark when it is not Normal (#1693), its number, a due
 * day when it has one, `☑ 2/5` when it has a checklist (#1692), and its owner's face, an agent tag or "No owner"; several
 * owners are their faces, up to three, then "+2" (#1669).
 * A blocked card says what it waits for in one line. There is no ⋯: a card opens its task, whose panel holds the actions; a
 * mouse or pen drags it, and the keyboard moves it (Space, arrows, Space) or sets its state (1–4).
 */
function Card({ item, agentOwner, meId, writable, hintId, saving, dragged, lifted, onPointerDown, onClickCapture, onKeyDown, onKeyUp, onBlur, onOpen }: CardProps) {
  const hue = useAgentHue();
  // The task the one panel shows: its card is the open one (#763 IN-3), a soft fill (board.css). Each card reads it for itself, so a panel
  // opened or closed draws only the card it marks, not the whole board in the press that moves the sheet (#1689).
  const open = useShellPanel((shown) => shown.shownObject?.kind === 'work' && shown.shownObject.id === item.id);
  const blocked = item.status === 'blocked';
  const owner = item.owners.length === 1 ? item.owners[0]! : null;
  const dropped = item.status === 'done' && item.dropped;
  const note = saving ? 'Saving…' : dropped ? DROPPED : null;
  const classes = ['tb-card', blocked && 'tb-card--blocked', dropped && 'tb-card--set-aside',
    dragged && 'is-dragging', lifted && 'is-lifted', saving && 'is-saving'].filter(Boolean).join(' ');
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
        <span className="tb-card__id" title={`Task ${taskNumber(item)} · ${item.id}`}><span className="ui-vh">Task </span><span className="ui-task-number">{taskNumber(item)}</span></span>
        {item.dueOn ? <span className="tb-card__due">{dueShort(item.dueOn)}<RepeatMark repeat={item.repeat} /></span> : null}
        <ChecklistCount counts={item.checklistCounts} />
        {note ? <span className="tb-card__state">{note}</span> : null}
        {item.owners.length > 1 ? <span className="tb-card__owner"><OwnerFaces owners={item.owners} meId={meId} hue={hue} /></span> : owner ? (
          // A person is a face and a name; an agent is Kreska and its one label, "Planner · Ada's agent", on one line (#1364).
          owner.kind === 'agent'
            ? <span className="tb-card__owner tb-card__owner--agent"><AgentIdentity name={owner.name} owner={agentOwner} icon={20} hue={hue(owner)} /></span>
            : <span className="tb-card__owner">
              <span className="tb-av" aria-hidden="true">{initials(owner.name)}</span>
              {/* "(you)" stays whole where the column is narrow (beside the open panel), and the name gives way (round 14 daily P2-3). */}
              <PersonName className="tb-card__name" name={owner.name} mark={owner.id === meId ? 'you' : null} />
            </span>
        ) : <span className="tb-card__owner tb-card__owner--none">{NO_OWNER}</span>}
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
function useGroupRead(accountId: string, projectId: string, group: WorkGroup, mine: boolean, revision: number, idle: boolean) {
  const selector = workViewReadUrl(projectId, { purpose: 'tasks', group, mine });
  const scope = useMemo(() => ({ accountId, projectId, selector }), [accountId, projectId, selector]);
  const load = useCallback((signal: AbortSignal) => getProjectWorkView(projectId, { purpose: 'tasks', group, mine }, signal), [projectId, group, mine]);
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

export function TaskBoard({ project, openRead, meId, mine, query, writable, revision, openWork, refresh, showInList, clearFilters }: TaskBoardProps) {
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
  const progressRead = useGroupRead(meId, project.id, 'in_progress', mine, revision, idle);
  const blockedRead = useGroupRead(meId, project.id, 'blocked', mine, revision, idle);
  const finishedRead = useGroupRead(meId, project.id, 'finished', mine, revision, idle);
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

  const confirmationScope = JSON.stringify([meId, project.id, mine, query.trim().toLowerCase()]);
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

  useEffect(() => { latest.current = items; });
  // "Mine" is the tasks the person or one of their own agents is among the owners of (#865, #1669); the server reads it the same way, this only
  // keeps a saved edit in step.
  const isMine = (item: BoardTask) => ownedBy(item.owners, meId);
  const shown = items.filter((item) => (!mine || isMine(item)) && matchesTask(item, query));
  const columnFor = (item: BoardTask) => pending[item.id] ?? columnOf(item.status);
  const cards: Record<ColumnId, BoardTask[]> = { open: [], in_progress: [], blocked: [], done: [] };
  for (const item of shown) cards[columnFor(item)].push(item);
  // Tasks of each column beyond its bounded first page; the List shows them.
  const hidden: Record<ColumnId, number> = { open: beyond(openPage), in_progress: beyond(progressPage), blocked: beyond(blockedPage), done: beyond(finishedPage) };
  const highlight = dragging ? over : lifted && lifted.to !== lifted.from ? lifted.to : null;
  const filtered = !!query || mine;

  const say = (text: string) => setSpoken(text);

  async function move(item: BoardTask, to: ColumnId, keepFocus: boolean) {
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
    setRefusal(null);
    try {
      const saved = await updateWork(item, { status }, commandId);
      attempts.current.delete(key);
      rememberSaved(saved, item);
      // A drag or "Move to…" is confirmed like a key or a tap: the bottom toast with Undo (Z), so the board never shifts (#763 C3).
      offerUndo(item, saved, status);
    } catch (cause) {
      // A refusal is final for this version; a lost response keeps its id so a retry cannot apply twice.
      if (cause instanceof ApiError) attempts.current.delete(key);
      // A refusal says why where it happened, until dismissed (the card is back where it was).
      setRefusal(moveError(cause, item.title));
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

  const startDrag = (event: ReactPointerEvent<HTMLLIElement>, item: BoardTask, from: ColumnId) => {
    // Touch scrolls the board; on touch a task's state changes in its panel (Status).
    if (!writable || event.button !== 0 || event.pointerType === 'touch' || item.id in pending || drag.current) return;
    if ((event.target as Element).closest('a')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const state: Drag = { id: item.id, number: item.number, title: item.title, from, pointerId: event.pointerId, x0: event.clientX, y0: event.clientY,
      dx: event.clientX - rect.left, dy: event.clientY - rect.top, width: rect.width, started: false, cancelled: false, over: null };
    drag.current = state;
    const scroller = boardRef.current?.closest<HTMLElement>('.pane-scroll') ?? null;
    const clear = () => {
      document.documentElement.classList.remove('tb-is-dragging');
      setDragging(null);
      setOver(null);
    };
    const cancel = () => {
      if (!state.started || state.cancelled) return;
      state.cancelled = true;
      state.over = null;
      clear();
      say(`Cancelled. “${state.title}” stays in ${LABEL[state.from]}.`);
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
      const target = state.over;
      clear();
      const now = latest.current.find((candidate) => candidate.id === state.id);
      // Dropped outside a column, or back on its own: nothing changes.
      if (target && now) void move(now, target, false);
      else say(`“${state.title}” stays in ${LABEL[state.from]}.`);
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
      // 1-4 set the state at once (F-026 S9); the toast offers Undo.
      const status = STATE_KEYS[event.key];
      if (status && !event.ctrlKey && !event.metaKey && !event.altKey && !event.repeat && !(item.id in pending)) {
        event.preventDefault();
        if (status === item.status) { say(`“${item.title}” is already ${STATUS_LABEL[status]}.`); return; }
        focusCard.current = { id: item.id, until: focusDeadline() };
        void changeState(item, status).then((stored) => { if (stored) say(`${taskNumber(item)} is now ${STATUS_LABEL[status]}.`); });
        return;
      }
      if (event.key !== ' ' || event.repeat || item.id in pending) return;
      event.preventDefault();
      spaceLift.current = true;
      setLifted({ id: item.id, from, to: from });
      say(`Picked up “${item.title}” in ${LABEL[from]}. Left and Right arrows choose a column, Space moves it there, Escape cancels.`);
      return;
    }
    const index = COLUMNS.findIndex((column) => column.id === lifted.to);
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = COLUMNS[Math.min(COLUMNS.length - 1, Math.max(0, index + (event.key === 'ArrowRight' ? 1 : -1)))]!.id;
      setLifted({ ...lifted, to: next });
      say(next === lifted.from ? `${LABEL[next]}, where it is now.` : `${LABEL[next]}.`);
    } else if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (event.key === ' ') spaceLift.current = true;
      setLifted(null);
      if (lifted.to === lifted.from) say(`“${item.title}” stays in ${LABEL[lifted.from]}.`);
      else void move(item, lifted.to, true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setLifted(null);
      say(`Cancelled. “${item.title}” stays in ${LABEL[lifted.from]}.`);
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
      <p id={hintId} className="ui-vh">Space picks the task up to move it between columns. The keys 1 to 4 set its state: To do, Doing, Blocked, Done. Z undoes the last change.</p>
      <p className="ui-vh" aria-live="polite">{spoken}</p>
      {/* While a card is picked up by keyboard, say where it goes and how, on screen too (the live
          region above already speaks it, so this copy is hidden from assistive technology). */}
      {lifted ? (
        <p className="tb-note tb-note--moving" aria-hidden="true">
          <Icon name="tasks" size={14} />
          <span>Moving “{items.find((item) => item.id === lifted.id)?.title ?? 'task'}” to <b>{LABEL[lifted.to]}</b>. ← → choose a column · Enter or Space drops it · Esc cancels.</span>
        </p>
      ) : null}
      {refusal ? (
        <div className="tb-note tb-note--error" role="alert">
          <Icon name="alert" size={14} /><span>{refusal}</span>
          <button type="button" className="tb-note__x" onClick={() => setRefusal(null)}>Dismiss</button>
        </div>
      ) : null}
      {unavailable ? (
        <div className="tb-note tb-note--error" role="alert">
          <Icon name="alert" size={14} /><span>{allFailed ? 'The board could not be loaded.' : 'Some columns could not be loaded. The others are current.'}</span>
          <button type="button" className="tb-note__x" onClick={refresh}>Refresh</button>
        </div>
      ) : null}
      {query && truncated ? (
        <p className="tb-note" role="note"><Icon name="search" size={14} /><span>The search looks through the tasks loaded on the board, the newest 50 of each status. The List shows every task, page by page.</span></p>
      ) : null}
      {filtered && !shown.length && !Object.values(waitingFor).some(Boolean) ? (
        <p className="tb-none" role="status">
          {query ? `No task${mine ? ' of yours' : ''} matches “${query}”.` : 'Nothing of yours on the board.'}{' '}
          <Button variant="link" size="sm" onClick={clearFilters}>Show every task</Button>
        </p>
      ) : null}
      {phone ? (
        // The four statuses, each with its glyph and count, always in view (it sticks under the control row while the column scrolls).
        <Tabs variant="segmented" className="tb-status" label="Task status" panelIdPrefix={columnIds} value={shownColumn} onChange={(id) => showColumn(id as ColumnId)}
          items={COLUMNS.map((column) => ({
            id: column.id, label: column.label, glyph: <StatusGlyph status={column.status} size={14} />,
            ...(failedRead[column.id] ? {} : { count: totals[column.id], countLabel: `, ${totals[column.id]} ${totals[column.id] === 1 ? 'task' : 'tasks'}` }),
          }))} />
      ) : null}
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
                {failedRead[column.id] ? null : <span className="tb-col__n">{totals[column.id]}<span className="ui-vh"> {totals[column.id] === 1 ? 'task' : 'tasks'}</span></span>}
              </div>
              <div className={`tb-col__cards${highlight === column.id ? ' is-over' : ''}`}>
                {list.length ? (
                  <ol className="tb-col__list">
                    {list.map((item) => (
                      <Card key={item.id} item={item} agentOwner={item.owners.length === 1 && item.owners[0]!.kind === 'agent' ? agentAuthorOwner(item.owners[0]!, owners) : undefined} meId={meId} writable={writable} hintId={hintId}
                        saving={item.id in pending} dragged={dragging?.id === item.id} lifted={lifted?.id === item.id}
                        onPointerDown={(event) => startDrag(event, item, column.id)}
                        onClickCapture={(event) => { if (suppressClick.current) { event.preventDefault(); event.stopPropagation(); } }}
                        onKeyDown={(event) => onCardKey(event, item, column.id)} onKeyUp={onCardKeyUp}
                        onBlur={() => { if (lifted?.id === item.id) { setLifted(null); say(`Cancelled. “${item.title}” stays in ${LABEL[lifted.from]}.`); } }}
                        onOpen={() => { if (lifted?.id !== item.id) openWork(item.id, item.title); }}
 />
                    ))}
                  </ol>
                ) : dragging ? <p className="tb-col__empty tb-col__empty--drop">Drop here</p>
                  : waitingFor[column.id] || !(filtered && !shown.length)
                  // One empty message for a search that matches nothing: the line above the board says it, not each column (#763 C7).
                  ? <p className="tb-col__empty">{failedRead[column.id] ? 'Not loaded.' : waitingFor[column.id] ? `Loading ${column.label} tasks…` : filtered ? 'Nothing here matches.' : 'Nothing here yet.'}</p> : null}
                {hidden[column.id] ? (
                  <button type="button" className="ws-none__b tb-col__more" onClick={() => showInList(column.group)}>
                    {hidden[column.id]} more in the List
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
}
