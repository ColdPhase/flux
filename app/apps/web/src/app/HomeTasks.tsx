import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { WorkItem } from '@flux/contracts';
import { useStreamEvents } from '../api/stream';
import { formatNumber, useT } from '../i18n';
import { Button, EmptyState, ErrorState, Icon, MEDIA, PullToRefresh, Spinner, StatusGlyph, useMediaQuery } from '../ui';
import { listAssignedWork, listGivenWork } from '../work/api';
import { STATUS_LABEL, blockedLine, dueShort, taskNumber } from '../work/format';
import { ownerNames } from '../work/owners';
import { getProject } from '../project/api';
import { useShellData } from './data';
import { startsSpaces } from '../people/api';
import { useShellActions } from './shellContext';
import { RefLink } from '../place/origin';

/** At most this many tasks are shown; the rest stay in each project's Tasks. */
const CAP = 500;
/** The project Tasks view's order: what is moving, what is stuck, what waits. */
const ORDER: Record<string, number> = { in_progress: 0, blocked: 1, open: 2 };

interface Loaded { userId: string; items: WorkItem[]; total: number; failed: boolean; given: WorkItem[]; givenTotal: number; names: Map<string, string> }

/**
 * Home's Tasks (#190 HOME-2): the work you own that is open, in progress or blocked, across every
 * project you can read now, grouped by project. Only the current account's latest answer is shown;
 * nothing is kept between mounts or accounts. It reads again when shown, when the tab becomes
 * visible and on project events, without polling.
 */
export function HomeTasks() {
  const t = useT('app');
  const { me, workspace, workspaces, projects } = useShellData();
  const { openNavigation, openCreate } = useShellActions();
  const narrow = useMediaQuery(MEDIA.navDrawer);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [refresh, setRefresh] = useState(0);
  // A pull to refresh waits for this read to end, so the mark runs as long as the work does.
  const readEnded = useRef<(() => void) | null>(null);
  // A burst of project events (messages, assistant progress) reads once, not once per event.
  const soon = useRef<number | null>(null);
  const again = () => {
    if (soon.current !== null) window.clearTimeout(soon.current);
    soon.current = window.setTimeout(() => { soon.current = null; setRefresh((n) => n + 1); }, 400);
  };
  useEffect(() => () => { if (soon.current !== null) window.clearTimeout(soon.current); }, []);

  useStreamEvents(me.user.id, (event) => { if ((event.objectType === 'project' || event.objectType === 'workspace') && !event.kind.endsWith('observed.v1') && !event.kind.endsWith('.notice.v1')) again(); }, again);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') setRefresh((n) => n + 1); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const userId = me.user.id;
    void (async () => {
      let read: Awaited<ReturnType<typeof listAssignedWork>>;
      let gave: Awaited<ReturnType<typeof listGivenWork>>;
      try {
        const ids = workspaces.map((space) => space.id);
        [read, gave] = await Promise.all([listAssignedWork(ids, CAP, controller.signal), listGivenWork(ids, CAP, controller.signal)]);
      } catch { if (!controller.signal.aborted) { readEnded.current?.(); readEnded.current = null; } return; }
      const { items, total, failed } = read;
      // Project names as the sidebar shows them; a project granted after the shell loaded asks once.
      const names = new Map(projects.map((project) => [project.id, project.name]));
      for (const projectId of new Set([...items, ...gave.items].map((item) => item.projectId))) {
        if (names.has(projectId)) continue;
        // A space that cannot be read has no name here: the list calls it by the fallback below.
        try { names.set(projectId, (await getProject(projectId, controller.signal)).name); } catch { if (controller.signal.aborted) return; }
      }
      if (!controller.signal.aborted) { setLoaded({ userId, items, total, failed: failed || gave.failed, given: gave.items, givenTotal: gave.total, names }); readEnded.current?.(); readEnded.current = null; }
    })();
    return () => controller.abort();
  }, [me.user.id, workspaces, projects, refresh]);

  const shown = loaded?.userId === me.user.id ? loaded : null;
  if (!shown) return <div className="home-tasks__center"><Spinner label={t('app.tasks.loading')} /></div>;

  // On a touch screen, pulling the list down from the top reads again (the list also reads when shown again).
  const pulling = (node: ReactNode) => <PullToRefresh onRefresh={() => new Promise<void>((resolve) => { readEnded.current = resolve; setRefresh((n) => n + 1); })}>{node}</PullToRefresh>;
  // The work, a space at a time, in the Tasks view's order.
  const byPlace = (list: WorkItem[]) => {
    const groups = new Map<string, WorkItem[]>();
    for (const item of list) groups.set(item.projectId, [...(groups.get(item.projectId) ?? []), item]);
    return [...groups.entries()]
      .map(([projectId, items]) => ({ projectId, name: shown.names.get(projectId) ?? t('app.tasks.space'),
        items: items.sort((a, b) => (ORDER[a.status] ?? 3) - (ORDER[b.status] ?? 3) || b.updatedAt.localeCompare(a.updatedAt)) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId));
  };
  const ordered = byPlace(shown.items);
  const gave = byPlace(shown.given);
  // A row reads as in every other list (personas-33): its state glyph with its word, then its number and title. Under them one quiet line: what a blocked
  // task waits for, who has a task you gave, and its due day (#1519).
  const row = (item: WorkItem, giver: boolean) => {
    // Who has a task you gave: its owners, "Jonas" or "Jonas, Maja" (#1669).
    const meta = [giver && item.owners.length ? ownerNames(item.owners, me.user.id) : null, item.dueOn ? dueShort(item.dueOn) : null].filter(Boolean).join(' · ');
    return (
      <li key={item.id}>
        <RefLink className="home-tasks__item" to={`/projects/${item.projectId}/tasks?open=work:${item.id}`}>
          <span className={`home-tasks__status is-${item.status}`}><StatusGlyph status={item.status} size={16} className="home-tasks__glyph" />{STATUS_LABEL[item.status]}</span>
          <span className="home-tasks__body">
            <span className="home-tasks__title"><span className="home-tasks__num ui-task-number">{taskNumber(item)}</span> {item.title}</span>
            {item.status === 'blocked' ? <span className="home-tasks__why">{blockedLine(item, me.user.id)}</span> : null}
            {meta ? <span className="home-tasks__meta">{meta}</span> : null}
          </span>
          <Icon name="chevron-right" size={14} className="home-tasks__go" />
        </RefLink>
      </li>
    );
  };
  const places = (list: typeof ordered, giver: boolean) => list.map((group) => (
    <div className="home-tasks__place" key={group.projectId}>
      <h3 className="home-tasks__name">{group.name}</h3>
      <ul className="home-tasks__list">{group.items.map((item) => row(item, giver))}</ul>
    </div>
  ));

  if (!shown.items.length && !shown.given.length) {
    if (shown.failed) {
      return (
        <ErrorState title={t('app.tasks.errorTitle')} actions={<Button variant="secondary" icon="refresh" onClick={again}>{t('app.tasks.tryAgain')}</Button>}>
          <p>{t('app.tasks.nothingLost')}</p>
        </ErrorState>
      );
    }
    const action = !projects.length
      ? startsSpaces(workspace) ? <Button variant="primary" icon="plus" onClick={() => openCreate({ kind: 'space' })}>{t('app.tasks.createSpace')}</Button> : null
      : narrow ? <Button onClick={openNavigation}>{t('app.tasks.openSpaces')}</Button> : null;
    return pulling(
      <div className="view-empty">
        <EmptyState icon="tasks" title={t('app.tasks.emptyTitle')} action={action}><p>{t('app.tasks.emptyBody')}</p></EmptyState>
      </div>,
    );
  }

  return pulling(
    <section className="home-tasks" aria-labelledby="home-tasks-h">
      {/* The page's header already says "My tasks": the list is named the same, for a screen reader only (one name for one place). */}
      <h2 id="home-tasks-h" className="home-tasks__h ui-vh">{t('app.tasks.heading')}</h2>
      {shown.failed ? (
        <p className="home-tasks__note" role="alert">{t('app.tasks.partial')} <button type="button" className="ui-link" onClick={again}>{t('app.tasks.tryAgain')}</button></p>
      ) : null}
      {places(ordered, false)}
      {shown.total > shown.items.length ? (
        <p className="home-tasks__more">{t('app.tasks.showing', { shown: formatNumber(shown.items.length), total: formatNumber(shown.total) })}</p>
      ) : null}
      {/* The tasks you made for other people and that are not done: who has each, and when it is due (#1519, "tasks I gave others"). */}
      {gave.length ? (
        <section className="home-tasks__given" aria-labelledby="home-given-h">
          <h2 id="home-given-h" className="home-tasks__section">{t('app.tasks.gave')}</h2>
          {places(gave, true)}
          {shown.givenTotal > shown.given.length ? <p className="home-tasks__more">{t('app.tasks.showing', { shown: formatNumber(shown.given.length), total: formatNumber(shown.givenTotal) })}</p> : null}
        </section>
      ) : null}
    </section>,
  );
}
