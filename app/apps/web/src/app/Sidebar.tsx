import { useT } from '../i18n';
import { useEffect, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { Link, NavLink, useLocation, useNavigation } from 'react-router';
import { useProjectNews } from './projectNews';
import { Avatar, FluxLogo, Icon, IconButton, Kreska, choosesInPlace, useTravelingHighlight } from '../ui';
import { useKeyboardMove, useReorder } from '../ui/reorder';
import { useScrollEdges } from '../ui/scrollEdges';
import { MoreMenu, type MoreItem } from './HeaderParts';
import { useNeedsYouSpaces } from '../notifications/dot';
import { useMarkAllRead } from './markAllRead';
import { spaceRowLabel, useOrderedProjects, useSpaceMoves } from './spaceOrder';
import type { MyAgent } from '@flux/contracts';
import { type DirectMessageSummary, type ProjectSummary, type WorkspaceSummary, useShellData } from './data';
import { UserMenu } from './UserMenu';
import { useShellActions } from './shellContext';
import { WorkingAgent } from './WorkingAgent';
import { NewMenu } from './NewMenu';
import { useAgentUnread } from '../my-agents/AgentChatDots';
import { useDmUnread } from '../dm/dmUnread';
import type { SpaceIcon } from '@flux/contracts';
import { SpaceFace } from '../ui/SpaceFace';
import { useLiveSpaces } from '../live/spaces';
import { lockedLine, useEncryptedWorkspaceIds, useLockedPlace, useLockedWorkspaces } from '../encryption/state';
import '../encryption/waiting.css';
import { usePlaceMutes } from '../notifications/mutes';
import { isTyping } from '../ui/keys';
import { startsConversations, startsSpaces } from '../people/api';

export interface SidebarProps {
  workspace: WorkspaceSummary | null;
  // The spaces come from the person's own order (`useOrderedProjects`), not from a prop.
  directMessages: DirectMessageSummary[];
  /** The person's agents, the first (Assistant) pinned at the top of Messages. */
  agents?: MyAgent[];
  user: { id: string; name: string; email: string };
  /** In the drawer: a close button and closing after navigation. */
  onClose?: () => void;
  /** How many Inbox items are unread; 0 shows no count. */
  inboxUnread?: number;
  titleId?: string;
  /** The computer's 64px rail (`[`, F-026 S19): icons only. */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}

/** A space's tile, as the final design draws them (F-026 §4): its letter, or the emoji or picture its admins chose (F-040). */
/** The product's name and its wordmark are the same in every language. */
const PRODUCT = 'Flux';
const WORDMARK = 'flux';

function ProjectTile({ name, icon, size = 20 }: { name: string; icon?: SpaceIcon | null; size?: number }) {
  return <span className="side__pj" style={{ width: size, height: size }} aria-hidden="true"><SpaceFace name={name} icon={icon} size={size} /></span>;
}

/** The tile of a space that waits to be unlocked: the lock glyph where a project has its letter (F-030, #655). */
function LockTile({ size = 20 }: { size?: number }) {
  return <span className="side__pj side__pj--lock" style={{ width: size, height: size }} aria-hidden="true"><Icon name="lock" size={Math.round(size * 0.6)} /></span>;
}

/**
 * The place the person is in stays in view in a list that scrolls: a long list opens on it, and moving to it scrolls only as far as needed,
 * clear of the fades, once for each place. It moves this list's own `scrollTop` and nothing else: `scrollIntoView` would also scroll the folding sidebar's
 * clipped frame sideways while it animates its width.
 */
function useCurrentInView(ref: RefObject<HTMLElement | null>, key: string, deps: readonly unknown[]) {
  // Once per place and list: a row that arrives later (a new message) never pulls back a list the person has scrolled themselves.
  const shown = useRef<{ list: HTMLElement | null; key: string }>({ list: null, key: '' });
  useEffect(() => {
    const list = ref.current;
    const current = list?.querySelector<HTMLElement>('[aria-current="page"], .is-open');
    if (!list || !current || (shown.current.list === list && shown.current.key === key)) return;
    shown.current = { list, key };
    const box = list.getBoundingClientRect();
    const at = current.getBoundingClientRect();
    let by = at.top < box.top + 28 ? at.top - box.top - 28 : at.bottom > box.bottom - 32 ? at.bottom - box.bottom + 32 : 0;
    if (!by) return;
    // A band that rests only on a whole tile (the short rail, app.css) goes to the tile's resting place at or beyond that, so the snap
    // that follows never pulls the current place back under the fade.
    if (getComputedStyle(list).scrollSnapType.includes('mandatory')) {
      const pad = parseFloat(getComputedStyle(list).scrollPaddingTop) || 0;
      const stops = [...list.querySelectorAll<HTMLElement>('.side__ib, .side__rail-project, .side__rail-dm')]
        .map((tile) => Math.round(tile.getBoundingClientRect().top - box.top - list.clientTop - pad));
      const stop = by > 0 ? Math.min(...stops.filter((offset) => offset >= by)) : Math.max(...stops.filter((offset) => offset <= by));
      if (Number.isFinite(stop)) by = stop;
    }
    list.scrollTop += by;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, key, ...deps]);
}

/**
 * The sidebar (F-026 §4, F-037): the logo and the collapse control; New (C) and Search (⌘K); Home, Inbox and
 * My tasks; Spaces, one flat list of the spaces the person was added to; then Messages; the working agent with Stop;
 * the account and Settings. Collapsed, it is the 64px rail of icons. A space has one conversation (UI116-1): its roots
 * and threads live in its Conversation view, not in this list. A space never reveals another's contents.
 */
export function Sidebar({ directMessages, agents = [], user, onClose, titleId, inboxUnread = 0, collapsed = false, onToggleCollapsed }: SidebarProps) {
  const t = useT('shell');
  const { openSearch, openCreate } = useShellActions();
  // Encrypted spaces that wait to be unlocked (F-030, #655): one row each, in place of their projects.
  const locked = useLockedWorkspaces();
  // An encrypted space has a small lock after its name (F-026 §4); its link's name says so.
  const encryptedIn = useEncryptedWorkspaceIds();
  const encrypted = (project: ProjectSummary) => !!project.workspaceId && encryptedIn.has(project.workspaceId);
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  const location = useLocation();
  const projectId = location.pathname.match(/^\/projects\/([^/]+)/)?.[1];
  const lockedHere = useLockedPlace();
  const lockedOpen = (workspaceId: string) => location.pathname.startsWith(`/spaces/${workspaceId}`) || lockedHere === workspaceId;
  // The person's own order (#1250): Everyone first, then the spaces they moved, then the rest as they were made.
  const projects = useOrderedProjects();
  const news = useProjectNews(useMemo(() => projects.map((project) => project.id), [projects]));
  // The places this person muted (#1249): a small muted mark after the name; what is new there is a quiet count, never bold.
  const { muted } = usePlaceMutes();
  // What the person has not read in each direct message (#1424 decision 10), kept fresh from the server.
  const dmUnread = useDmUnread();
  // The dot is for what needs the person: a space that holds an Inbox item (a question to them, a decision, a blocked task).
  const shell = useShellData();
  // Someone in no company (removed, or not invited yet) can make nothing here (personas-30): no New, no C, no New message.
  const company = !!shell.workspace;
  // Nor can a guest who is in no space yet: everything New makes lives in a space, and a guest starts none (C-75).
  const creates = company && (startsSpaces(shell.workspace) || shell.projects.length > 0);
  const starts = company && startsConversations(shell.workspace);
  const needing = useNeedsYouSpaces(shell.me.user.id);
  // A call is on in the space (F-041): the call glyph after its name, before the muted mark and the unread mark.
  const calls = useLiveSpaces();
  const navigate = onClose ? () => onClose() : undefined;
  // Home is current only on Home (#763 NV-1): a page reached from it (the Wiki, New space, a missing page) is no place
  // of the sidebar, so nothing is marked current there.
  const home = location.pathname === '/';
  const myTasks = location.pathname === '/tasks';
  const inbox = /^\/inbox(\/|$)/.test(location.pathname);
  // Subtle navigation feedback (#155, UI116-5): the highlight travels to a chosen project at once, while
  // the project loads; the row becomes current (aria-current) when its content shows. A newer choice
  // retargets it, and a navigation that ends elsewhere (refused, cancelled) returns it.
  const navigation = useNavigation();
  const pendingProject = navigation.state !== 'idle' ? navigation.location?.pathname.match(/^\/projects\/([^/]+)/)?.[1] ?? null : null;
  const projectList = useRef<HTMLUListElement>(null);
  const glide = useRef<HTMLLIElement>(null);
  // Moving a space (#1250): a drag, or a long press on touch, on the expanded list; ⋯ › Move up / Move down for the keyboard.
  const moves = useSpaceMoves(projects);
  const markAll = useMarkAllRead();
  const expanded = !(collapsed && !onClose);
  const rows = 'li[data-space-id]';
  useReorder(projectList, { rows, idOf: (row) => row.dataset.spaceId ?? '', fixed: moves.fixed, onMove: moves.moveTo, enabled: expanded && projects.length - moves.fixed > 1 });
  const move = useKeyboardMove(projectList, rows);
  // The row's own ⋯ keeps the focus, wherever the row went.
  const moveBy = (id: string, step: -1 | 1) => move(() => { moves.moveTo(id, projects.findIndex((project) => project.id === id) + step); }, `[data-space-id="${CSS.escape(id)}"] .side__more`);
  const moveItems = (id: string, at: number): MoreItem[] => [
    ...(at > moves.fixed ? [{ label: t('shell.nav.moveUp'), icon: 'chevron-up' as const, run: () => moveBy(id, -1) }] : []),
    ...(at < projects.length - 1 ? [{ label: t('shell.nav.moveDown'), icon: 'chevron-down' as const, run: () => moveBy(id, 1) }] : []),
  ];
  const glideTo = useTravelingHighlight(projectList, glide, ['.side__project[data-pending]', '.side__project.is-open']);
  // The collapsed rail (a tablet's sidebar, or `[` on a computer) has the same highlight over its project tiles; only one
  // of the two lists is rendered at a time, and the other's refs are empty.
  // Where the rail's middle band can scroll (a short window, #727), its lower edge fades softly, so a cut tile reads as
  // "more below"; the fade is static, set only when the band's size or contents change.
  const railMiddle = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const band = railMiddle.current;
    if (!band) return undefined;
    const check = () => band.toggleAttribute('data-scrolls', band.scrollHeight > band.clientHeight + 1);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(band);
    for (const child of band.children) observer.observe(child);
    return () => observer.disconnect();
  }, [collapsed, onClose, projects.length, directMessages.length, agents.length]);
  // The expanded list and the drawer scroll as one (#1375): they show where they can go and keep the current place in view, as the rail does.
  const scroller = useRef<HTMLDivElement>(null);
  const lists = [collapsed, onClose, projects.length, directMessages.length, agents.length] as const;
  const railScroll = useRef<HTMLDivElement>(null);
  useScrollEdges(scroller, lists);
  useScrollEdges(railScroll, lists);
  useScrollEdges(railMiddle, lists);
  // A locked space is known to be the open place a moment after its page (the route's boundary says so): its tile comes into view then too.
  const here = `${location.pathname}|${lockedHere ?? ''}`;
  useCurrentInView(scroller, here, lists);
  useCurrentInView(railScroll, here, lists);
  useCurrentInView(railMiddle, here, lists);
  const railProjects = useRef<HTMLElement>(null);
  const railGlide = useRef<HTMLSpanElement>(null);
  const glideRailTo = useTravelingHighlight(railProjects, railGlide, ['.side__rail-project[data-pending]', '.side__rail-project.is-open']);
  const searchKeys = mac ? 'Meta+K' : 'Control+K';
  // The rail's controls name themselves in the one tooltip, beside the rail (round 14, look-a B1): no native `title` there.
  const keysLabel = mac ? '⌘K' : 'Ctrl K'; // i18n-skip: key names
  const searchTip = t('shell.nav.searchTip', { keys: keysLabel });
  useEffect(() => {
    // "C" opens New from anywhere outside a field or dialog (F-026 §4 keyboard); the drawer has its own.
    if (onClose) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (!creates || event.key.toLowerCase() !== 'c' || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      // A menu that is open (Status, a message's ⋯) has the keys: C never opens New over it.
      if (isTyping(target) || target?.closest('[role="dialog"], [role="menu"]') || document.querySelector('[role="menu"]:not([inert])')) return;
      event.preventDefault();
      openCreate(projectId ? { projectId } : {});
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [creates, onClose, openCreate, projectId]);
  const onNew = () => openCreate(projectId ? { projectId } : {});
  // The arrow keys move between the sidebar's rows (F-026 §4); Enter or a click arrives in the place.
  const onRowKeys = (event: ReactKeyboardEvent<HTMLElement>) => {
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.metaKey || event.ctrlKey || event.altKey) return;
    const from = (event.target as HTMLElement).closest('a[href]');
    if (!from) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('a[href]')].filter((row) => row.getClientRects().length > 0 && !row.closest('[inert]'));
    const at = rows.indexOf(from as HTMLElement);
    const next = rows[at + (event.key === 'ArrowDown' ? 1 : -1)];
    if (at < 0 || !next) return;
    event.preventDefault();
    next.focus();
  };

  if (collapsed && !onClose) {
    return (
      <div className="side side--rail" onKeyDown={onRowKeys}>
        {/* The toggle is in the top row, where the expanded sidebar's collapse control is (S1, Spokój anchors). */}
        <IconButton icon="sidebar" label={t('shell.nav.expand')} aria-keyshortcuts="[" className="side__toggle" data-tip-side="end" onClick={onToggleCollapsed} />
        {creates ? <NewMenu compact onNew={onNew} /> : null}
        {/* Search stays beside New, outside the band that scrolls: on a short window (200 % zoom) it was half under New, cut by the band's
            edge as the band brought the open space into view (personas-33/34). */}
        <button type="button" className="side__ib side__rail-search" aria-label={t('shell.nav.search')} aria-keyshortcuts={searchKeys} data-tip={searchTip} data-tip-side="end" onClick={openSearch}><Icon name="search" size={18} /></button>
        {/* Places and the lists share one middle band: on a short window (a phone on its side) the whole band scrolls, so
            projects keep room; the toggle, New, Search, Stop and the account stay put outside it, and their menus are not clipped (#727). */}
        <div className="side__rail-middle" ref={railMiddle}>
        <nav className="side__rail-places" aria-label={t('shell.nav.places')}>
          <Link to="/" className="side__ib" aria-label={t('shell.nav.home')} data-tip={t('shell.nav.home')} data-tip-side="end" aria-current={home ? 'page' : undefined}><Icon name="home" size={18} /></Link>
          <Link to="/inbox" className="side__ib" aria-label={inboxUnread ? t('shell.nav.inboxNew', { count: inboxUnread }) : t('shell.nav.inbox')} data-tip={t('shell.nav.inbox')} data-tip-side="end" aria-current={inbox ? 'page' : undefined}>
            <Icon name="inbox" size={18} />{inboxUnread ? <span className="side__count side__count--rail" aria-hidden="true">{inboxUnread}</span> : null}
          </Link>
          <Link to="/tasks" className="side__ib" aria-label={t('shell.nav.myTasks')} data-tip={t('shell.nav.myTasks')} data-tip-side="end" aria-current={myTasks ? 'page' : undefined}><Icon name="tasks" size={18} /></Link>
        </nav>
        <div className="side__rail-scroll" ref={railScroll}>
        <nav className="side__rail-projects" aria-label={t('shell.nav.spaces')} ref={railProjects}>
          <span className="side__rail-glide" ref={railGlide} aria-hidden="true" />
          {projects.map((project) => (
            <NavLink key={project.id} to={`/projects/${project.id}`} end={false} className={`side__rail-project${project.id === projectId ? ' is-open' : ''}`} aria-label={`${project.name}${encrypted(project) ? ', encrypted' : ''}${muted.has(`project:${project.id}`) ? ', muted' : ''}${calls.has(project.id) ? ', call on' : ''}${needing.has(project.id) && !muted.has(`project:${project.id}`) ? ', needs you' : ''}`} title={`${project.name}${encrypted(project) ? ' · Encrypted' : ''}${muted.has(`project:${project.id}`) ? ' · Muted' : ''}`}
              onClick={(event) => { if (choosesInPlace(event)) glideRailTo(event.currentTarget); }}
              data-glide-id={project.id} data-pending={pendingProject === project.id && project.id !== projectId ? '' : undefined}>
              <ProjectTile name={project.name} icon={project.icon} size={28} />
              {calls.has(project.id) ? <span className="side__rail-live" aria-hidden="true"><Icon name="call" size={12} /></span> : null}
              {/* The rail keeps the list's dot for what needs you on the tile's corner, as a DM's face has it (visual review 2026-11-17, core 12). */}
              {needing.has(project.id) && !muted.has(`project:${project.id}`) ? <span className="side__dot" aria-hidden="true" /> : null}
            </NavLink>
          ))}
          {locked.map((space) => (
            // A locked space is the open place on its own address and on its project's (round 14: on /projects/… its tile was not marked, so the
            // rail never brought it into view).
            <Link key={space.id} to={`/spaces/${space.id}`} className={`side__rail-project side__rail-locked${lockedOpen(space.id) ? ' is-open' : ''}`} aria-current={lockedOpen(space.id) ? 'page' : undefined}
              aria-label={`${space.name}, ${lockedLine(space).toLowerCase()}`} title={`${space.name} · ${lockedLine(space)}`}>
              <LockTile size={28} />
            </Link>
          ))}
        </nav>
        <nav className="side__rail-dms" aria-label={t('shell.nav.privateConversations')}>
          {directMessages.length || agents.length || starts
            ? <Link to="/dm" className="side__ib" aria-label={t('shell.nav.messages')} aria-current={location.pathname === '/dm' ? 'page' : undefined}><Icon name="chat" size={18} /></Link> : null}
          {agents.map((agent) => <RailAgent key={agent.id} agent={agent} />)}
          {directMessages.map((dm) => (
            <NavLink key={dm.id} to={`/dm/${dm.id}`} end={false} className="side__rail-dm"
              aria-label={`${dm.title}${muted.has(`dm:${dm.id}`) ? ', muted' : ''}${dmUnread.has(dm.id) && !muted.has(`dm:${dm.id}`) ? ', new messages' : ''}`} title={`${dm.title}${muted.has(`dm:${dm.id}`) ? ' · Muted' : ''}`}>
              <Avatar name={dm.kind === 'group' ? dm.title : dm.people[0] ?? dm.title} id={dm.kind === 'pair' ? dm.peopleIds[0] : null} size="lg" />
              {/* The rail has no names to make bold: an unread conversation has the dot on its face (#1424 decision 10). */}
              {dmUnread.has(dm.id) && !muted.has(`dm:${dm.id}`) ? <span className="side__dot" aria-hidden="true" /> : null}
            </NavLink>
          ))}
        </nav>
        </div>
        </div>
        <WorkingAgent compact />
        <UserMenu compact id={user.id} name={user.name} />
      </div>
    );
  }

  return (
    <div className="side" onKeyDown={onRowKeys}>
      <div className="side__brand">
        {/* The wordmark names the drawer; Home is the first place below, so the mark is not a second link. */}
        <span className="side__logo">
          <span className="side__glyph" role="img" aria-label={PRODUCT} id={titleId}><FluxLogo size={24} /></span>
          <span className="side__word" aria-hidden="true">{WORDMARK}</span>
        </span>
        {onClose ? <IconButton icon="x" label={t('shell.nav.close')} onClick={onClose} />
          : <IconButton icon="sidebar" label={t('shell.nav.collapse')} aria-keyshortcuts="[" className="side__toggle" data-tip-side="end" onClick={onToggleCollapsed} />}
      </div>
      <div className="side__actions">
        {creates ? <NewMenu onNew={onNew} /> : null}
        {/* Without New (no company: never invited, or removed; a guest in no space) Search is the row's one button and says its name (round 14: a lone square). */}
        <button type="button" className={`side__search${creates ? '' : ' side__search--wide'}`} aria-label={t('shell.nav.search')} aria-keyshortcuts={searchKeys} title={t('shell.nav.searchTitle', { keys: keysLabel })} onClick={() => { onClose?.(); openSearch(); }}>
          <Icon name="search" size={16} />{creates ? null : <span aria-hidden="true">{t('shell.nav.search')}</span>}
        </button>
      </div>
      <div className="side__scroll" ref={scroller}>
        <nav className="side__places" aria-label={t('shell.nav.places')}>
          {/* Plain links with an explicit current place: NavLink would also mark a parent path current. */}
          <Link to="/" className="side__item" aria-current={home ? 'page' : undefined} onClick={navigate}>
            <Icon name="home" className="side__ic" /><span className="side__label">{t('shell.nav.home')}</span>
          </Link>
          <Link to="/inbox" className="side__item" aria-label={inboxUnread ? t('shell.nav.inboxNew', { count: inboxUnread }) : t('shell.nav.inbox')} aria-current={inbox ? 'page' : undefined} onClick={navigate}>
            <Icon name="inbox" className="side__ic" /><span className="side__label">{t('shell.nav.inbox')}</span>
            {inboxUnread ? <span className="side__count" aria-hidden="true">{inboxUnread}</span> : null}
          </Link>
          <Link to="/tasks" className="side__item" aria-current={myTasks ? 'page' : undefined} onClick={navigate}>
            <Icon name="tasks" className="side__ic" /><span className="side__label">{t('shell.nav.myTasks')}</span>
          </Link>
        </nav>

        {/* An empty section is not shown (Spokój rule 4, #763 FR-4), in the drawer as in the sidebar. A space waiting to be unlocked is a row
            of it (F-030). The drawer holds the same items as the sidebar: New in the actions above creates, so neither has a "+" here (#1375). */}
        {projects.length || locked.length ? <nav className="side__sec" aria-labelledby="side-projects">
          <div className="side__head">
            <h2 className="side__h" id="side-projects">{t('shell.nav.spaces')}</h2>
            <span className="side__head-end">
              {/* One action for everything unread (#1250), in the heading's ⋯ and in the Inbox's. */}
              {projects.length ? <MoreMenu label={t('shell.nav.moreForSpaces')} size={14} className="side__add side__more-head" items={[{ label: t('shell.nav.markAllRead'), icon: 'check', run: markAll }]} /> : null}
            </span>
          </div>
          {projects.length || locked.length ? (
            <ul className="side__list" ref={projectList}>
              <li className="side__glide" ref={glide} aria-hidden="true" role="none" />
              {projects.map((project, at) => {
                const open = project.id === projectId;
                const quiet = muted.has(`project:${project.id}`);
                const fresh = news.get(project.id) ?? 0;
                // Unread is bold; a muted space is never bold, its unread is the quiet count (#1249, #1250).
                const unread = fresh > 0 && !quiet;
                const items = at < moves.fixed ? [] : moveItems(project.id, at);
                return (
                  <li key={project.id} className="side__row" data-space-id={project.id} data-everyone={at < moves.fixed ? '' : undefined}>
                    <NavLink to={`/projects/${project.id}`} end={false} className={`side__item side__project${open ? ' is-open' : ''}${unread ? ' is-unread' : ''}`} onClick={(event) => { if (choosesInPlace(event)) glideTo(event.currentTarget); navigate?.(); }}
                      data-glide-id={project.id} data-pending={pendingProject === project.id && !open ? '' : undefined}
                      title={project.name} draggable={false}
                      aria-label={spaceRowLabel(t, project.name, { encrypted: encrypted(project), quiet, fresh, needsYou: needing.has(project.id), call: calls.has(project.id) })}
                      data-encrypted={encrypted(project) ? '' : undefined}>
                      <ProjectTile name={project.name} icon={project.icon} />
                      <span className="side__label">{project.name}</span>
                      {encrypted(project) ? <Icon name="lock" size={12} className="side__lock" /> : null}
                      {calls.has(project.id) ? <Icon name="call" size={12} className="side__live" data-call-mark="" /> : null}
                      {quiet ? <Icon name="quiet" size={12} className="side__muted" data-muted-mark="" /> : null}
                      {fresh && quiet ? <span className="side__quiet" aria-hidden="true">{fresh}</span> : needing.has(project.id) ? <span className="side__dot" aria-hidden="true" /> : null}
                    </NavLink>
                    {items.length ? <MoreMenu label={t('shell.nav.moreFor', { name: project.name })} size={14} className="side__more" items={items} /> : null}
                  </li>
                );
              })}
              {locked.map((space) => (
                <li key={space.id}>
                  <Link to={`/spaces/${space.id}`} className="side__item side__locked" aria-current={lockedOpen(space.id) ? 'page' : undefined} onClick={navigate} title={`${space.name} · ${lockedLine(space)}`} data-locked-space={space.id}>
                    <LockTile />
                    <span className="side__names">
                      <span className="side__label">{space.name}</span>
                      <span className="side__sub">{lockedLine(space)}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
          <span className="ui-vh" role="status" aria-live="polite">{moves.status}</span>
        </nav> : null}

        {/* A guest with no conversation and no agent has no Messages heading over nothing (audit P3 5): they start none, and the
            first one someone starts with them brings the heading with it. */}
        {directMessages.length || agents.length || starts ? <nav className="side__sec" aria-labelledby="side-dms">
          <div className="side__head">
            <h2 className="side__h" id="side-dms"><Link to="/dm" className="side__h-link" aria-current={location.pathname === '/dm' ? 'page' : undefined} onClick={navigate}>{t('shell.nav.messages')}</Link></h2>
            {/* New (C) creates, in the drawer too (#1375); only a Messages heading over nothing offers its "+" (New message), on the computer and in the drawer alike (#1424).
                A guest does not start conversations, so they are not offered one (#1424, as New space). */}
            {!(directMessages.length || agents.length) && starts ? <Link to="/dm/new" className="side__add" aria-label={t('shell.nav.newMessage')} onClick={navigate}><Icon name="plus" size={14} /></Link> : null}
          </div>
          {directMessages.length || agents.length ? (
            <ul className="side__list">
              {agents.map((agent, index) => <ListAgent key={agent.id} agent={agent} pinned={index === 0} onNavigate={navigate} />)}
              {directMessages.map((dm) => {
                // Unread is bold, as a space's; a muted conversation is never bold, its unread is the quiet count (#1424 decision 10, #1249).
                const quiet = muted.has(`dm:${dm.id}`);
                const fresh = dmUnread.get(dm.id) ?? 0;
                return (
                  <li key={dm.id}>
                    <NavLink to={`/dm/${dm.id}`} end={false} className={`side__item side__dm${fresh && !quiet ? ' is-unread' : ''}`} onClick={navigate} title={dm.title}
                      aria-label={quiet ? `${dm.title}, muted` : fresh ? `${dm.title}, new messages` : undefined}>
                      <Avatar name={dm.kind === 'group' ? dm.title : dm.people[0] ?? dm.title} id={dm.kind === 'pair' ? dm.peopleIds[0] : null} size="sm" /><SideName title={dm.title} />
                      {quiet ? <Icon name="quiet" size={12} className="side__muted" data-muted-mark="" /> : null}
                      {quiet && fresh ? <span className="side__quiet" aria-hidden="true">{fresh}</span> : null}
                    </NavLink>
                  </li>
                );
              })}
            </ul>
          ) : null /* Its heading leads to Messages; an empty list says nothing (#763 FR-4). */}
        </nav> : null}
      </div>
      <WorkingAgent />
      <UserMenu id={user.id} name={user.name} onNavigate={onClose} />
    </div>
  );
}

/** An agent in the collapsed rail: a dot while its chat has something unread (its answers and the reports of its work, #919). */
function RailAgent({ agent }: { agent: MyAgent }) {
  const t = useT('shell');
  const unread = useAgentUnread(agent.id);
  return (
    <NavLink to={`/agents/${agent.id}`} end={false} className="side__rail-dm side__rail-agent" aria-label={t('shell.nav.agentLabel', { name: agent.name, unread: unread ? 'yes' : 'no' })} title={t('shell.nav.agentRow', { name: agent.name })}>
      <Kreska size={28} hue={agent.colour} />
      {unread ? <span className="side__dot" aria-hidden="true" /> : null}
    </NavLink>
  );
}

/** An agent in Messages, its name bold while its chat has something unread, as every conversation (#1424 decision 10). */
function ListAgent({ agent, pinned, onNavigate }: { agent: MyAgent; pinned: boolean; onNavigate?: () => void }) {
  const t = useT('shell');
  const unread = useAgentUnread(agent.id);
  return (
    <li>
      <NavLink to={`/agents/${agent.id}`} end={false} className={`side__item side__dm side__agent${unread ? ' is-unread' : ''}`} onClick={onNavigate} title={t('shell.nav.agentRow', { name: agent.name })} data-agent={agent.id}>
        <Kreska size={20} hue={agent.colour} /><span className="side__label">{agent.name}</span>
        {pinned ? <Icon name="pin" size={12} className="side__pin" aria-label={t('shell.nav.pinned')} /> : null}
        {unread ? <span className="ui-vh">{t('shell.nav.newMessagesHidden')}</span> : null}
      </NavLink>
    </li>
  );
}

/** A conversation's name in its row: a long name ends in "…" before "(removed)", which always stays whole (round 14: "Tomek Wiśniewski (remo…"). */
function SideName({ title }: { title: string }) {
  const t = useT('shell');
  if (!title.endsWith(REMOVED_MARK)) return <span className="side__label">{title}</span>;
  return <span className="side__label side__label--removed"><span>{title.slice(0, -REMOVED_MARK.length)}</span> <span className="side__removed">{t('shell.sidebar.removed')}</span></span>;
}
const REMOVED_MARK = ' (removed)'; // i18n-skip: the end of the name the server gives someone who left (`removedName`); the mark people read is the message
