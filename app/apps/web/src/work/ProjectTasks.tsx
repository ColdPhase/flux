import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { redirect, useLoaderData, useLocation, useRevalidator, useSearchParams, type LoaderFunctionArgs } from 'react-router';
import { decisionAppPath, type Project, type ProjectWorkViewQuery, type WorkItem, type WorkObjectType, type WorkRowProjection } from '@flux/contracts';
import { Button, EmptyState, ErrorState, Icon, MEDIA, useMediaQuery, useToastTop } from '../ui';
import { useRowMotion } from '../ui/rowMotion';
import { getProject } from '../project/api';
import { WORK_EVENT, streamLive, useStreamEvents } from '../api/stream';
import { useShellActions } from '../app/shellContext';
import { useShellData } from '../app/data';
import { remember } from '../app/remembered';
import { STATUS_LABEL, isFinished } from './format';
import { Rich, useT } from '../i18n';
import { TaskRow, type TaskRowProps } from './TaskRow';
import { useStateChange } from './taskState';
import { getProjectWorkView, workViewReadUrl } from './read-api';
import { useProjectWorkPage } from './WorkReadContext';
import { useWorkRead } from './useWorkRead';
import { WorkPagination } from './WorkPagination';
import { laidOut, useWorkReadingPosition } from './useWorkReadingPosition';
import { useTaskFeedback } from './useTaskFeedback';
import { TaskBoard, matchesTask } from './TaskBoard';
import { useAgentOwners } from '../agents/owners';
import { listProjectPeople } from '../project/data';
import { listSpaceLabels } from './api';
import { TaskToolbar } from './TaskToolbar';
import { FILTER_KEYS, NO_FILTER, filterQuery, isFiltered, localDay, readFilter, readGroup, writeFilter, type GroupBy, type TaskFilter } from './taskFilter';
import { groupTasks } from './taskGroups';
import './work.css';
import { preferredMode, rememberMode, type TaskMode } from './taskMode';

interface TasksData { project: Project }

/** Object rows use their separate bounded page; this loader supplies the project contract. */
export async function projectTasksLoader({ params, request }: LoaderFunctionArgs): Promise<TasksData> {
  // Tasks lists no decisions (#342): an older `?open=decision:<id>` link (a bookmark, a notification written before) opens where every
  // decision opens, over its space's conversation, so it is never a dead link.
  const decision = /^decision:([0-9a-f-]{36})$/i.exec(new URL(request.url).searchParams.get('open') ?? '');
  if (decision) throw redirect(decisionAppPath(params.projectId!, decision[1]!.toLowerCase()));
  return { project: await getProject(params.projectId!, request.signal) };
}

function Group({ id, title, count, children }: { id: string; title: string; count: number; children: ReactNode }) {
  if (!count) return null;
  return (
    <section className="ws-group" id={`ws-${id}`} aria-labelledby={`g-${id}`}>
      <h2 className="ws-group__h" id={`g-${id}`}>{title} <span>{count}</span></h2>
      <ul className="ws-list">{children}</ul>
    </section>
  );
}

/**
 * The groups of the Tasks tab, in the Board's order: To do, Doing, Blocked, Done (#1581). `status` in the URL shows one of them. Decisions wait in
 * the Inbox, not here (F-026 S1); the old `needs`, `rules`
 * and `results` views are not groups any more and their links lead to the Inbox or to All.
 */
const GROUPS = ['open', 'in_progress', 'blocked', 'finished'] as const;
type GroupId = typeof GROUPS[number];
const GROUP_LABEL: Record<GroupId, string> = {
  // "Done", the board's word for the same tasks (#763 C5); the URL keeps `finished`. Getters: read where drawn, in the language in use.
  get in_progress() { return STATUS_LABEL.in_progress; }, get blocked() { return STATUS_LABEL.blocked; }, get open() { return STATUS_LABEL.open; }, get finished() { return STATUS_LABEL.done; },
};
const isGroup = (value: string | null): value is GroupId => GROUPS.includes(value as GroupId);

/** Coming back to the window reads Tasks again when its last read is older than this (the shell's rule for its own policy, `AppLayout`, #1690). */
const FOCUS_REREAD_MS = 60_000;

type Mode = TaskMode;

const cursors = new Map<string, string | null>();
const taskViewKey = (accountId: string, projectId: string, status: GroupId | null, mine: boolean, filtered = '') =>
  `flux:task-view:${accountId}:${projectId}:${status ?? 'all'}:${mine ? 'mine' : 'all'}${filtered ? `:${filtered}` : ''}`;
function storedCursor(key: string): string | null {
  if (cursors.has(key)) return cursors.get(key)!;
  try {
    const cursor = sessionStorage.getItem(key);
    return cursor && cursor.length <= 512 ? cursor : null;
  } catch { return null; }
}
function keepCursor(key: string, cursor: string | null) {
  cursors.set(key, cursor);
  try { if (cursor) sessionStorage.setItem(key, cursor); else sessionStorage.removeItem(key); } catch { /* Keep this visit's page. */ }
}

/** The project's Tasks tab: committed work as a board or a grouped list, the rules it follows and what was learned. */
export function ProjectTasks() {
  const t = useT('work');
  const { project } = useLoaderData() as TasksData;
  const owners = useAgentOwners(project);
  const { openDetails, openCreate } = useShellActions();
  const revalidator = useRevalidator();
  const [search, setSearch] = useSearchParams();
  const { me } = useShellData();
  const scroller = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const routeKey = `${me.user.id}:${project.id}:${location.key}`;
  // The filters and the List's grouping live in the address (C-93, #1696): Back, Forward and a shared link restore them. A change is a history entry.
  // The same object for as long as the filter says the same: the address also carries `?open=` and the view's own keys, and a new object for each of
  // them would draw the board again behind a sheet that opens over it (#1689).
  const nowFilter = readFilter(search);
  const [kept, setKept] = useState(nowFilter);
  const filter = JSON.stringify(kept) === JSON.stringify(nowFilter) ? kept : nowFilter;
  if (filter !== kept) setKept(filter);
  const group = readGroup(search);
  const filterFields = useMemo(() => filterQuery(filter), [filter]);
  const filterSig = isFiltered(filter) || group !== 'status' ? JSON.stringify([filter, group]) : '';
  const changeSearch = (change: (params: URLSearchParams) => void) => {
    const next = new URLSearchParams(search);
    change(next);
    next.delete('cursor');
    setSearch(next, { state: location.state });
  };
  const setFilter = (next: TaskFilter) => changeSearch((params) => writeFilter(params, next, group));
  const setGroup = (by: GroupBy) => changeSearch((params) => writeFilter(params, filter, by));
  const [chosen, setChosen] = useState(() => ({ userId: me.user.id, mode: preferredMode(me.user.id) }));
  const preference = chosen.userId === me.user.id ? chosen.mode : preferredMode(me.user.id);
  // A List view (`status`, or a page `cursor`) opens the List; otherwise Kanban or List follows
  // the person's own choice unless the URL names one (`view`).
  const fromUrl = () => {
    const status = isGroup(search.get('status')) ? search.get('status') as GroupId : null;
    const cursor = search.get('cursor') || null;
    const asked = search.get('view');
    const mode: Mode = asked === 'board' || asked === 'list' ? asked : status || cursor ? 'list' : preferredMode(me.user.id);
    return { routeKey, status, mine: search.get('show') === 'mine', cursor: mode === 'list' ? cursor : null, mode };
  };
  const [saved, setSaved] = useState<Record<string, WorkItem>>({});
  const focusRow = useRef<{ id: string; until: number } | null>(null);
  const [stored, setViewState] = useState(fromUrl);
  const [searched, setSearched] = useState({ routeKey: `${me.user.id}:${project.id}`, text: search.get('q') ?? '' });
  // A router POP, account switch or project switch selects its actual URL immediately.
  const view = stored.routeKey === routeKey ? stored : fromUrl();
  const { status: viewStatus, mine, cursor: viewCursor, mode: viewMode } = view;
  // Every device has the same control row and both views (#868); the phone's board shows one status at a time (#1560).
  const phone = useMediaQuery(MEDIA.phone);
  const status = viewStatus;
  const cursor = viewCursor;
  const listing = viewMode === 'list';
  const mode = viewMode;
  const boardSearch = searched.routeKey === `${me.user.id}:${project.id}` ? searched.text : '';
  const setBoardSearch = (text: string) => setSearched({ routeKey: `${me.user.id}:${project.id}`, text });
  // The List reads its chosen view page by page. The board's Open column is the same bounded read
  // of the open group; its other columns are read by the board (see TaskBoard).
  const query = useMemo<ProjectWorkViewQuery>(() => mode === 'list'
    ? { purpose: 'tasks', group: status ?? 'all', mine, kinds: 'work', ...filterFields, ...(cursor ? { cursor } : {}) }
    : { purpose: 'tasks', group: 'open', mine, kinds: 'work', ...filterFields }, [mode, status, mine, cursor, filterFields]);
  const selector = workViewReadUrl(project.id, query);
  const load = useCallback((signal: AbortSignal) => getProjectWorkView(project.id, query, signal), [project.id, query]);
  const { page: read, refresh: refreshPage } = useProjectWorkPage(project.id, selector, load);
  const data = read.phase === 'ready' || read.phase === 'refreshing' ? read.value : null;
  const counts = data ? mine ? data.summary.mine : data.summary.all : null;
  const viewKey = taskViewKey(me.user.id, project.id, status, mine, filterSig);
  const readingKey = listing ? `${viewKey}:reading:${cursor ?? 'first'}` : `${taskViewKey(me.user.id, project.id, null, mine, filterSig)}:board:reading`;
  const saveReading = useWorkReadingPosition(scroller, readingKey, data !== null, data?.summary.observedAt);
  // The task the person just changed (a tap, a swipe, Undo) stays in sight on the phone (#1628): the List follows a row that moved to another
  // group, so Undo can bring it back to a place the List has scrolled away from, under the sticky controls or out of sight. Once the read after the
  // change is drawn the row is brought to the nearest edge of what is free: below the controls, above the toast.
  const changedRow = useRef<string | null>(null);
  const toast = useToastTop();
  const toastTop = useRef(toast);
  useLayoutEffect(() => { toastTop.current = toast; });
  const observed = data?.summary.observedAt;
  useLayoutEffect(() => {
    const id = changedRow.current;
    const pane = scroller.current;
    if (!id || !pane || !phone || !listing) return;
    const row = pane.querySelector<HTMLElement>(`.ws-task[data-work-id="${id}"]`);
    if (!row) return;
    changedRow.current = null;
    const bounds = pane.getBoundingClientRect();
    const controls = pane.querySelector<HTMLElement>('.ws-task-controls');
    const top = Math.max(bounds.top, controls?.getBoundingClientRect().bottom ?? bounds.top) + 8;
    const bottom = Math.min(bounds.bottom, toastTop.current ?? bounds.bottom) - 8;
    const box = laidOut(row, pane);
    if (box.top < top) pane.scrollTop += box.top - top;
    else if (box.bottom > bottom) pane.scrollTop += Math.min(box.bottom - bottom, box.top - top);
    saveReading();
  }, [observed, phone, listing, saveReading]);
  // The chosen view is local state mirrored into the URL with `replaceState`: switching views is
  // instant, and back/forward or a shared link restore it. Kanban or List is a personal choice:
  // the URL names it only when it differs from that choice.
  const params = new URLSearchParams();
  if (listing && status) params.set('status', status);
  if (mine) params.set('show', 'mine');
  if (listing && cursor) params.set('cursor', cursor);
  if (mode !== (mode === 'list' && (status || cursor) ? 'list' : preference)) params.set('view', mode);
  writeFilter(params, filter, group);
  if (boardSearch.trim()) params.set('q', boardSearch.trim());
  const viewSearch = params.toString();
  useEffect(() => {
    if (listing) keepCursor(viewKey, cursor);
    remember('tasks', me.user.id, project.id, viewSearch ? `?${viewSearch}` : '');
    const url = new URL(window.location.href);
    for (const key of ['status', 'show', 'cursor', 'view', ...FILTER_KEYS]) url.searchParams.delete(key);
    for (const [key, value] of new URLSearchParams(viewSearch)) url.searchParams.set(key, value);
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
  }, [viewKey, cursor, mode, listing, viewSearch, me.user.id, project.id, location.search]);

  const setView = (next: { status?: GroupId | null; mine?: boolean; mode?: Mode }) => {
    saveReading();
    if (listing) keepCursor(viewKey, cursor);
    const nextStatus = next.status === undefined ? status : next.status;
    const nextMine = next.mine ?? mine;
    const nextMode = next.mode ?? mode;
    setViewState({ routeKey, status: nextStatus, mine: nextMine, mode: nextMode,
      cursor: nextMode === 'list' ? storedCursor(taskViewKey(me.user.id, project.id, nextStatus, nextMine, filterSig)) : null });
  };
  const chooseMode = (next: Mode) => { setChosen({ userId: me.user.id, mode: next }); rememberMode(me.user.id, next); setView({ mode: next }); };
  const movePage = (nextCursor: string) => {
    saveReading();
    keepCursor(viewKey, nextCursor);
    setViewState({ ...view, cursor: nextCursor });
  };
  const refresh = () => {
    saveReading();
    if (listing) keepCursor(viewKey, null);
    setViewState({ ...view, cursor: null });
    refreshPage();
  };
  // The board's own column reads follow this revision as well as the router's revalidation.
  const [boardRevision, setBoardRevision] = useState(0);
  const refreshBoard = useCallback(() => { refreshPage(); setBoardRevision((current) => current + 1); }, [refreshPage]);
  // "5 of 14 tasks" (#1696): the tasks the filters keep, from a read of one row (its total), and all of the space's from the summary.
  const idle = revalidator.state === 'idle';
  const anything = isFiltered(filter) || mine;
  const countQuery = useMemo<ProjectWorkViewQuery>(() => ({ purpose: 'tasks', group: 'all', mine, kinds: 'work', limit: 1, ...filterFields }), [mine, filterFields]);
  const countScope = useMemo(() => anything ? { accountId: me.user.id, projectId: project.id, selector: workViewReadUrl(project.id, countQuery) } : null, [anything, me.user.id, project.id, countQuery]);
  const countLoad = useCallback((signal: AbortSignal) => getProjectWorkView(project.id, countQuery, signal), [project.id, countQuery]);
  const countRead = useWorkRead(countScope, countLoad, boardRevision, idle);
  const shownTotal = anything && (countRead.phase === 'ready' || countRead.phase === 'refreshing') ? countRead.value.total : null;
  const allTotal = data?.summary.workTotal ?? null;
  // The chips of the choices that are not the quick ones name the person or label (read once the address names one).
  const [names, setNames] = useState<{ people: ReadonlyMap<string, string>; labels: ReadonlyMap<string, string> }>({ people: new Map(), labels: new Map() });
  const wantsNames = filter.people.some((entry) => entry !== 'none') || filter.labels.length > 0;
  useEffect(() => {
    if (!wantsNames) return undefined;
    const controller = new AbortController();
    void Promise.all([listProjectPeople(project.id, controller.signal).catch(() => []), listSpaceLabels(project.id, controller.signal).then((read) => read.labels, () => [])])
      .then(([people, labels]) => { if (!controller.signal.aborted) setNames({ people: new Map(people.map((person) => [`${person.kind}:${person.id}`, person.name])), labels: new Map(labels.map((label) => [label.id, label.name])) }); });
    return () => controller.abort();
  }, [project.id, wantsNames]);
  // One tap on a glyph, or the keys 1-4 on a row, change its state; the toast offers Undo (F-026 S9).
  const shownSaved = (item: WorkItem) => { changedRow.current = item.id; setSaved((now) => ({ ...now, [item.id]: item })); };
  const storeState = useStateChange(shownSaved, refreshPage);
  useTaskFeedback(scroller, !phone && listing, data?.summary.observedAt, saved);
  const changeState: TaskRowProps['onChange'] = (item, status) => {
    if (document.activeElement?.closest(`[data-work-id="${item.id}"]`)) focusRow.current = { id: item.id, until: performance.now() + 5000 };
    void storeState(item, status);
  };
  // The row is drawn in another group after its state changes: keep focus on it when that is where it was.
  useLayoutEffect(() => {
    const wanted = focusRow.current;
    if (!wanted) return;
    if (performance.now() > wanted.until) { focusRow.current = null; return; }
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const button = scroller.current?.querySelector<HTMLButtonElement>(`[data-work-id="${wanted.id}"] .ws-item`);
    if (button) { button.focus({ preventScroll: true }); focusRow.current = null; }
  });
  // "+ Task" opens the one Create window, here in this project (F-026 S3).
  const startNew = () => openCreate({ kind: 'task', projectId: project.id });
  // New → Task (an old ?new=task link) opens the same window once, then drops the parameter.
  useEffect(() => {
    if (search.get('new') !== 'task') return;
    const next = new URLSearchParams(search);
    next.delete('new');
    setSearch(next, { replace: true, state: location.state });
    openCreate({ kind: 'task', projectId: project.id });
  }, [search, setSearch, openCreate, project.id, location.state]);

  // A change read again: the shell's loaders, then the board's reads once they are done. The reads also follow the router's revalidation (its
  // state back to idle), but a revalidation whose loaders answer before its "loading" is drawn never shows that change, and the board kept
  // the task before the event (#1583: WebKit, task 15 of 25 never reached the board). The revision is drawn either way.
  const lastRead = useRef(0);
  const reread = useCallback(() => { lastRead.current = Date.now(); void revalidator.revalidate().then(refreshBoard); }, [revalidator, refreshBoard]);
  useEffect(() => {
    // Coming back to the window reads again at most once a minute, as the shell does for its policy (AppLayout): what was read, or heard on the
    // live stream, less than a minute ago is as it is, and a read of everything the view shows (the loaders, the board's columns, the owners'
    // names, about four requests) on each focus was a flicker of the owners' labels for nothing (#1690).
    // The loaders read as the view opened.
    if (!lastRead.current) lastRead.current = Date.now();
    const back = () => { if (document.visibilityState === 'visible' && Date.now() - lastRead.current > FOCUS_REREAD_MS) reread(); };
    window.addEventListener('focus', back);
    // A timer only while the live stream is down (#862); while it is open, a change to this space's work reads at once (below).
    const interval = window.setInterval(() => { if (!streamLive() && document.visibilityState === 'visible') reread(); }, 15000);
    return () => { window.removeEventListener('focus', back); window.clearInterval(interval); };
  }, [reread]);
  useStreamEvents(me.user.id, (event) => {
    if (event.objectType === 'project' && event.objectId === project.id && WORK_EVENT.test(event.kind) && document.visibilityState === 'visible') reread();
  }, reread);

  // A stored state change shows at once; the List's own read catches up with that version.
  const loaded = (data?.items.filter((item): item is WorkRowProjection => item.kind === 'work') ?? [])
    .map((item) => { const stored = saved[item.id]; return stored && stored.version > item.version ? { ...item, status: stored.status, blocker: stored.blocker, version: stored.version } : item; });
  // The search filters the List's current page as it filters the board's cards (#1424); the groups then count what is shown.
  const needle = boardSearch.trim().toLowerCase();
  const work = needle ? loaded.filter((item) => matchesTask(item, needle)) : loaded;
  const searchedPage = !!needle && !!data && (!!data.previousCursor || !!data.nextCursor);
  const by = (state: WorkRowProjection['status']) => work.filter((item) => item.status === state);
  const finished = work.filter(isFinished);
  const groupCount = (id: GroupId, visible: number) => needle ? visible : visible ? counts?.[id] ?? 0 : 0;
  // A task opened from its row brings its title: the panel's loading state shows it in its own place (#863 rule 6).
  const openObject = (kind: WorkObjectType, id: string, title?: string) => () => { saveReading(); openDetails({ kind, id, ...(title ? { title } : {}) }); };
  // The row of the task open in the panel is marked, as its card is on the Board (round 15 look-3 e).
  const workRow = (item: WorkRowProjection, muted = false) => <TaskRow key={item.id} item={item} meId={me.user.id} owners={owners} writable muted={muted} onOpen={openObject('work', item.id, item.title)} onChange={changeState} />;
  const nothing = data !== null && cursor === null && !Object.values(data.summary.all).some(Boolean);
  const emptyContinuation = data !== null && cursor !== null && !data.items.length;
  // One empty state for both views (#1560): a space with no tasks says so in the same block on the Board and in the List.
  const emptySpace = <div className="view-empty"><EmptyState icon="tasks" title={t('work.list.emptyTitle')}><p>{t('work.list.emptyBody')}</p></EmptyState></div>;

  // The board is a `memo`: its handlers keep one identity and call the latest of what they use, so the board draws again only when what it shows changes.
  const latest = useRef({ saveReading, openDetails, setView, setBoardSearch, setFilter });
  useLayoutEffect(() => { latest.current = { saveReading, openDetails, setView, setBoardSearch, setFilter }; });
  const openWork = useCallback((id: string, title: string) => { latest.current.saveReading(); latest.current.openDetails({ kind: 'work', id, title }); }, []);
  const showInList = useCallback((group: string) => { if (isGroup(group)) latest.current.setView({ mode: 'list', status: group }); }, []);
  const clearFilters = useCallback(() => { latest.current.setBoardSearch(''); latest.current.setView({ mine: false }); latest.current.setFilter(NO_FILTER); }, []);
  // A task that changes state moves to another group, a new one grows in, a finished list collapses its rows (#593 AC-4).
  useRowMotion(scroller, '.ws-task[data-work-id]', (el) => el.dataset.workId, [mode, status ?? 'all', mine, cursor ?? '', needle, phone, read.phase === 'ready' || read.phase === 'refreshing' ? 'ready' : 'loading'].join('|'));
  return (
    <div className="tb-root">
      <TaskToolbar projectId={project.id} mode={mode} onMode={chooseMode} group={group} onGroup={setGroup} query={boardSearch} onQuery={setBoardSearch} mine={mine} onMine={(next) => setView({ mine: next })}
        filter={filter} onFilter={setFilter} labelNames={names.labels} personNames={names.people} shown={shownTotal} all={allTotal} onNew={startNew} phone={phone} />
      <div className="pane-scroll" ref={scroller} data-own-place="">
      {!listing && nothing ? (
        <div className="pane-in ws-tasks" data-work-observed-at={data?.summary.observedAt}>{emptySpace}</div>
      ) : !listing ? (
        <div className="tb" data-work-observed-at={data?.summary.observedAt}>
          <TaskBoard project={project} openRead={read} meId={me.user.id} mine={mine} filter={filter} query={boardSearch.trim().toLowerCase()} writable
            revision={boardRevision}
            openWork={openWork} refresh={refreshBoard} showInList={showInList} clearFilters={clearFilters} />
        </div>
      ) : (
      <div className="pane-in ws-tasks" data-work-observed-at={data?.summary.observedAt}>
        {/* The one control row above holds Mine for both views on every device (#868); a list opened on one state from the board
            says so in one line with its way back. */}
        <div className="ws-task-controls">
          {status ? <p className="ws-only">{t('work.list.only', { state: GROUP_LABEL[status] })}<Button variant="link" size="sm" onClick={() => setView({ status: null })}>{t('work.list.showAll')}</Button></p> : null}
          {/* No Refresh: the List updates live, and on focus (#1419). */}
          <WorkPagination noun="tasks" page={data} caption={needle && data ? t('work.list.matches', { count: work.length }) : undefined} busy={read.phase !== 'ready' && read.phase !== 'unavailable'} onCursor={movePage} stepsWhenPaged />
        </div>
        {read.phase === 'unavailable' ? <ErrorState title={t('work.list.loadFailed')} actions={<Button variant="secondary" icon="refresh" onClick={refresh}>{t('work.list.tryAgain')}</Button>}><p>{t('work.list.draftKept')}</p></ErrorState> : null}
        {nothing ? emptySpace : null}
        {emptyContinuation ? <p className="ws-none" role="status"><Rich area="work" k="work.list.emptyPage" components={[<Button variant="link" size="sm" onClick={refresh} />]} /></p> : null}
        {group !== 'status' && data && (data.previousCursor || data.nextCursor) ? <p className="tb-note" role="note"><Icon name="list" size={14} /><span>{t('work.list.groupsNote')}</span></p> : null}
        {searchedPage ? <p className="tb-note" role="note"><Icon name="search" size={14} /><span>{t('work.list.searchNote')}</span></p> : null}
        {needle && loaded.length && !work.length ? <p className="ws-none" role="status">{t('work.board.noMatch', { mine: mine ? 'yes' : 'no', query: boardSearch.trim() })}{' '}
          <Button variant="link" size="sm" onClick={() => setBoardSearch('')}>{t('work.list.clearSearch')}</Button></p> : null}
        {data && !nothing && !emptyContinuation && !data.total ? <p className="ws-none" role="status">
          {isFiltered(filter) ? t('work.list.noFilterMatch') : mine ? t('work.list.noneMine', { status: status ? 'yes' : 'no', state: status ? GROUP_LABEL[status] : '' }) : t('work.list.noneIn', { status: status ? 'yes' : 'no', state: status ? GROUP_LABEL[status] : '' })}{' '}
          <Button variant="link" size="sm" onClick={() => { if (isFiltered(filter)) setFilter(NO_FILTER); else setView(mine ? { mine: false } : { status: null }); }}>{isFiltered(filter) ? t('work.toolbar.clear') : mine ? t('work.list.showEveryones') : t('work.list.showAllShort')}</Button>
        </p> : null}
        {group === 'status' ? <>
          <Group id="open" title={GROUP_LABEL.open} count={groupCount('open', by('open').length)}>{by('open').map((item) => workRow(item))}</Group>
          <Group id="progress" title={GROUP_LABEL.in_progress} count={groupCount('in_progress', by('in_progress').length)}>{by('in_progress').map((item) => workRow(item))}</Group>
          <Group id="blocked" title={GROUP_LABEL.blocked} count={groupCount('blocked', by('blocked').length)}>{by('blocked').map((item) => workRow(item))}</Group>
          <Group id="finished" title={GROUP_LABEL.finished} count={groupCount('finished', finished.length)}>{finished.map((item) => workRow(item, true))}</Group>
        </> : groupTasks(group, work, me.user.id, localDay()).map((one) => (
          <Group key={one.id} id={`by-${one.id}`} title={one.title} count={one.items.length}>{one.items.map((item) => workRow(item, item.status === 'done'))}</Group>
        ))}
      </div>
      )}
      </div>
    </div>
  );
}
