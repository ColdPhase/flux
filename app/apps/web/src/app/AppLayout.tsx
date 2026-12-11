import { Suspense, lazy, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PinPlace, ProjectPerson } from '@flux/contracts';
import { NavigationType, Outlet, useLocation, useMatches, useNavigate, useNavigation, useNavigationType, useParams, useRevalidator } from 'react-router';
import { useStreamEvents } from '../api/stream';
import { WORKSPACE_LOCKED_DOM_EVENT, isEncryptionEvent } from '../encryption/api';
import { useLockedPeople, useLockedPlace } from '../encryption/state';
import { Button, Drawer, Icon, IconButton, Kreska, MEDIA, SidePanel, SizeSwap, Tabs, ViewFade, useMediaQuery, useToast, useSidePanelMode, useAfterFirstFrames } from '../ui';
import { routeView } from '../ui/motion-rules';
import { useShellData } from './data';
import { NoLongerIn, useNotAvailableShown } from './NotAvailable';
import { registerServiceWorker, syncPushSubscription } from '../pwa';
import { DeferredCallPreview, DeferredCreateHost, DeferredDetails, DeferredJumpTo, DeferredLiveBar, DeferredLiveStage, DeferredNotices } from './DeferredSurfaces';
import { BusyNotice, OfflineNotice } from './BusyNotice';

/** The Connect AI window's code (with its steps and sign-in) comes only when it is opened in place. */
const ConnectAiDialog = lazy(() => import('../ai/ConnectAiDialog'));
import { RouteProgress } from './RouteProgress';
import { PendingView, ThreadOpening, useQuietViewKeys, useSwitching } from './PendingView';
import { DetailsSkeleton } from './SurfaceSkeletons';
import './pending-view.css';
import { useInboxDot } from '../notifications/dot';
import { useTabSignals } from '../notifications/tabSignals';
import { useAnsweredInbox } from '../notifications/answered';
import { placeOf } from './place';
import { placeOfPath, rememberPlace } from '../search/recent';
import { ShellContext, ShellPanelContext, createShellPanelStore, isOwned, type CreateRequest, type DetailsView, type OwnedPanel } from './shellContext';
import { arrivalEntry, entryOf, noteSpaceLost, onFlush, recall, remember as keepPlace, setCurrentEntry } from '../place/memory';
import { RouteOriginBack, useGoToOrigin, useRouteOrigin } from '../place/origin';
import { restoreTop, usePaneMemory } from '../place/scroll';
import { Sidebar } from './Sidebar';
import { SPACE_AI_POLICY_CHANGED_EVENT, SPACE_ORDER_CHANGED_EVENT } from '@flux/contracts';
import { useMarkAllRead } from './markAllRead';
import { audienceLine, useProjectShell } from '../project/data';
import { LiveProvider } from '../live/LiveProvider';
import { LiveCue, LiveEntry, LiveNowRows } from '../live/LiveEntry';
import '../live/live.css';
import './project-header.css';
import { WorkReadProvider, useProjectWorkSummary } from '../work/WorkReadContext';
import { WORK_CREATION_UNDONE_EVENT } from '../work/taskState';
import { OverviewContext } from '../project/OverviewContext';
import { remember, remembered } from './remembered';
import { rememberSpace } from './lastSpace';
import { OwnWorkingAgentsProvider, ProjectAgentStop } from './WorkingAgent';
import { HeaderFaces, MoreMenu, type MoreItem } from './HeaderParts';
import { beginNotificationSession, retireNotificationSession } from '../notifications/session';
import { retireLeftCopies } from '../docs/drafts';
import { AgentChatDotsProvider } from '../my-agents/AgentChatDots';
import { DmUnreadProvider } from '../dm/dmUnread';
import { aiOffLine } from '../dm/names';
import { PlaceMutesProvider, notificationsChanged, useMuteRow } from '../notifications/mutes';
import { PhotosContext } from '../people/photos';
import { startsSpaces } from '../people/api';
import { PinsScope, usePinList } from '../pins/pins';
import { useT, type T } from '../i18n';
import { PhoneAvatar, PhoneBack, PhoneDock, PhoneHomeLead, phoneHidesDock, phoneOffersCreate, phonePlaces } from './PhoneChrome';
import { isTyping, stopAwaitingField, watchConversationLinks, watchLostFocus, windowOrMenuOpen } from '../ui/keys';

const lastConversationPath = (userId: string, projectId: string) => remembered('conversation', userId, projectId) ?? `/projects/${projectId}`;
/** The Tasks view last chosen in this project (#136), e.g. `?status=blocked&show=mine`. */
const lastTasksSearch = (userId: string, projectId: string) => remembered('tasks', userId, projectId) ?? '';

/**
 * Esc in a composer (F-026 §4): focus goes to the newest message of the conversation the composer writes to, the draft stays, and the single
 * keys work from there. A conversation with no message yet gives it to the page's content.
 */
function leaveComposer(field: HTMLElement) {
  const place = field.closest('.convo-split__stream, .dm, .agc, #content') ?? document.getElementById('content');
  // The newest message the reader can see (one above the decision cards is off screen, persona round 31), else the newest, brought into view.
  const items = place ? [...place.querySelectorAll<HTMLElement>('[id^="message-"][tabindex], .agc__turn[tabindex]')] : [];
  let feed: HTMLElement | null = items[0]?.parentElement ?? null;
  while (feed && feed !== document.body && !(/(auto|scroll)/.test(getComputedStyle(feed).overflowY) && feed.scrollHeight > feed.clientHeight)) feed = feed.parentElement;
  const box = (feed && feed !== document.body ? feed : document.getElementById('content'))?.getBoundingClientRect();
  const seen = box ? items.filter((item) => { const r = item.getBoundingClientRect(); return r.height > 0 && r.bottom > box.top && r.top < box.bottom; }) : [];
  const newest = seen.at(-1) ?? items.at(-1);
  field.blur();
  newest?.focus({ preventScroll: seen.length > 0 });
  if (newest && !seen.length) newest.scrollIntoView({ block: 'nearest' });
  // A stream still opening (hidden until its first reads) cannot take it: the page's content does.
  if (!newest || document.activeElement !== newest) document.getElementById('content')?.focus({ preventScroll: true });
}

/** The control that stands for an object outside the panel: a task's or a decision's card in the conversation, else its row or card in Tasks. */
function objectControl(view: DetailsView): HTMLElement | null {
  if (typeof view !== 'object' || !('id' in view) || (view.kind !== 'work' && view.kind !== 'decision')) return null;
  // A card folded into "8 task updates" (S8) is hidden: the fold's own button stands for it.
  const outside = (element: HTMLElement | null) => {
    if (!element || element.closest('#details')) return null;
    const fold = element.closest('.convo-fold')?.querySelector<HTMLElement>('.convo-fold__b[aria-expanded="false"]');
    return fold ?? element;
  };
  const id = CSS.escape(view.id);
  return [...document.querySelectorAll<HTMLElement>(`[data-native-ref="${view.kind}:${id}"], [data-decision-card="${id}"]`)].map(outside).find(Boolean)
    ?? outside(document.querySelector<HTMLElement>(`[data-work-id="${id}"] .ws-item, [data-card-id="${id}"] .tb-card__open`));
}

const SIDEBAR_KEY = 'flux.sidebar';
/** The lists that show a conversation's newest line: Messages and the phone's Spaces. */
const DM_PREVIEW_LISTS = new Set(['/dm', '/projects']);
/** The views of a space, drawn inactive in a locked space's header (F-026 §7 Spaces). */
/** The wordmark is the product's name in every language. */
const WORDMARK = 'flux';
const lockedViews = (t: T) => [{ id: 'conversation', label: t('shell.header.conversation') }, { id: 'tasks', label: t('shell.header.tasks') }, { id: 'docs', label: t('shell.header.wiki') }];
/** The width the sidebar settles at when it is full and when it is the rail (tokens.css). */
const SIDE_WIDTHS = { full: '--side-w', rail: '--rail-w' } as const;

/** A view that takes the panel's whole content: opening another one over it leaves "‹ back" (Spokój rule 2). */
const REPLACING = new Set(['owned', 'work', 'decision']);
const replaces = (view: DetailsView) => typeof view === 'object' && REPLACING.has(view.kind);
const KIND_LABEL: Record<string, string> = { work: 'shell.panel.kindTask', decision: 'shell.panel.kindDecision' };
/**
 * The heading of a panel that has no kind chip is the label of what opened it (#1058; #871 one label per thing): "People and privacy" for a
 * direct message's own panel (a space has no panel of its own, #1419), "Linked objects" for a message's, the button's own words for the rest.
 * Its close control is "Close <heading>", except where the heading is a request ("Add to a Wiki page"), which only reads as "Close". A panel
 * with a chip keeps "Details" as its name for assistive technology, with its kind after it.
 */
const panelHeading = (t: T, view: DetailsView): { title: string; close: string } => {
  if (view === 'place') return { title: t('shell.panel.place'), close: t('shell.panel.placeClose') };
  switch (view.kind) {
    case 'add-to-doc': return { title: t('shell.panel.addToDoc'), close: t('shell.panel.close') };
    case 'people': return { title: t('shell.panel.people'), close: t('shell.panel.peopleClose') };
    case 'overview': return { title: t('shell.panel.overview'), close: t('shell.panel.overviewClose') };
    default: return { title: t('shell.panel.details'), close: t('shell.panel.detailsClose') };
  }
};

/** The place a panel's content belongs to (#763 H11-8): one project or direct message with all its views, else the page itself. */
const panelPlace = (pathname: string) => /^\/(?:projects|dm|spaces)\/[^/]+/.exec(pathname)?.[0] ?? pathname.replace(/\/+$/, '');

/** A project's conversation address with a thread open: `/projects/:projectId/conversations/:conversationId`. */
const THREAD_ROUTE = /^\/projects\/([^/]+)\/conversations\/([^/]+)/;

const NO_ORIGIN = { key: '', path: '/', label: '' };

/**
 * The page at the address, or, for a person who left the company or was removed and has no company now, "You’re no longer in Riverside
 * Bakery" on every page of the company they can still reach, as Home says it (personas-37 P3-4: /inbox said "Nothing needs you right now").
 * Home, Spaces (which says it in its list) and Settings stay theirs.
 */
function CompanyPage() {
  const { workspace, removedFrom } = useShellData();
  const { pathname } = useLocation();
  if (!workspace && removedFrom && pathname !== '/' && pathname !== '/projects' && !/^\/settings(\/|$)/.test(pathname)) return <NoLongerIn company={removedFrom} />;
  return <Outlet />;
}
/** What a history entry keeps of its panel (#592): an object the panel shows over the page and the way back it left. A thread or an agent a view owns is kept by its own route. */
interface DetailsPlace { open: boolean; view: DetailsView; trail: { label: string; view: DetailsView }[]; scroll: number; owned: boolean }
const panelBody = () => document.querySelector<HTMLElement>('#details .ui-panel__body');
/**
 * The panel body's scroll as its scroll events last gave it (#1689): what the panel shows is kept as it changes, and reading the scroll then
 * made the page's layout be worked out in the press that opened the panel, before it could move. A body that was not there before starts at
 * the top; a scroll put back on it arrives as a scroll event.
 */
const seenScroll = { body: null as HTMLElement | null, top: 0 };
const panelScrollSeen = () => {
  const body = panelBody();
  if (body !== seenScroll.body) { seenScroll.body = body; seenScroll.top = 0; }
  return seenScroll.top;
};
/**
 * What is kept of a panel view (#592): ids only. A message's text or the fields of a form (Add to docs,
 * Make it a project) are never written to storage; a view that is not kept shows as a closed panel.
 */
const KEPT_VIEWS = new Set(['work', 'decision', 'overview', 'people', 'owned']);
const persistable = (view: DetailsView): DetailsView | null => {
  if (view === 'place') return view;
  if (typeof view !== 'object' || !KEPT_VIEWS.has(view.kind)) return null;
  return view.kind === 'overview' ? { kind: 'overview', messageId: view.messageId } : view;
};
const placeOfDetails = (open: boolean, view: DetailsView, trail: { label: string; view: DetailsView }[]): DetailsPlace => {
  const shown = persistable(view);
  const owned = isOwned(view) || trail.some((entry) => isOwned(entry.view));
  if (!shown) return { open: false, view: 'place', trail: [], scroll: 0, owned };
  return { open, view: shown, scroll: panelScrollSeen(), owned,
    trail: trail.flatMap((entry) => { const kept = persistable(entry.view); return kept ? [{ label: entry.label, view: kept }] : []; }) };
};
const isPanelView = (value: unknown): value is DetailsView => value === 'place' || (!!value && typeof value === 'object' && typeof (value as { kind?: unknown }).kind === 'string');
function isDetailsPlace(value: unknown): value is DetailsPlace {
  if (!value || typeof value !== 'object') return false;
  const kept = value as Partial<DetailsPlace>;
  return typeof kept.open === 'boolean' && typeof kept.owned === 'boolean' && isPanelView(kept.view) && Number.isFinite(kept.scroll)
    && Array.isArray(kept.trail) && kept.trail.every((entry) => !!entry && typeof entry.label === 'string' && isPanelView(entry.view));
}

/**
 * Authenticated frame: one sidebar on the outer background and a rounded panel with
 * the place's header, its view tabs and the work area, plus a Details panel closed by default.
 * At 680px and below the sidebar becomes a drawer and the sheet fills the screen; the panel
 * overlays below 1000px and becomes a full-screen sheet on the phone.
 */
export function AppLayout() {
  const { me, photos } = useShellData();
  const { projectId } = useParams();
  return (
    <PhotosContext.Provider value={photos}>
      <WorkReadProvider accountId={me.user.id} projectId={projectId ?? null}><AgentChatDotsProvider identity={me.user.id}><DmUnreadProvider identity={me.user.id}><PlaceMutesProvider identity={me.user.id}><AppLayoutContent /></PlaceMutesProvider></DmUnreadProvider></AgentChatDotsProvider></WorkReadProvider>
    </PhotosContext.Provider>
  );
}

function AppLayoutContent() {
  const t = useT('shell');
  const { me, workspace, workspaces, lockedWorkspaces, projects, reachableSpaces, directMessages, agents } = useShellData();
  // F-030 (#655): the workspaces that wait to be unlocked, as the latest read has them, for the handler of `423` below.
  const lockedNow = useRef(lockedWorkspaces);
  useLayoutEffect(() => { lockedNow.current = lockedWorkspaces; });
  const lockedPlaceId = useLockedPlace();
  const location = useLocation();
  const navigation = useNavigation();
  const navType = useNavigationType();
  // The entry on show, for everything that keeps or finds a place (#592). Set while rendering, so effects of this
  // render and its children already see their own entry.
  setCurrentEntry(entryOf(location));
  const routeOrigin = useRouteOrigin();
  const aiConnections = location.pathname === '/settings/ai-connections';
  // A page inside Settings (#266 PF-5): on the phone its header leads back instead of opening the drawer.
  const settingsPage = /^\/settings\/./.test(location.pathname);
  // Back from a direct link goes to the page that leads there: the AI pages to Settings › AI (#513).
  const settingsParent = /^\/settings\/(assistant|ai-connections|agents\/.+)/.test(location.pathname) ? '/settings/agents' : '/settings';
  const navDrawer = useMediaQuery(MEDIA.navDrawer);
  const tablet = useMediaQuery(MEDIA.tablet);
  const phone = useMediaQuery(MEDIA.phone);
  // The one detail panel is the same right-hand panel in every view of a space, the Wiki included (#1365).
  const panelMode = useSidePanelMode();
  const [navOpen, setNavOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detailsView, setDetailsView] = useState<DetailsView>('place');
  // The panel opens at the height it was left at, and its body at the place it was left at, when its entry is returned to (#592).
  const [sheetStart, setSheetStart] = useState<boolean | null>(null);
  const [panelScrollTo, setPanelScrollTo] = useState<{ top: number } | null>(null);
  const [detailsAccount, setDetailsAccount] = useState(me.user.id);
  if (detailsAccount !== me.user.id) { setDetailsAccount(me.user.id); setDetailsView('place'); setDetailsOpen(false); }
  const [jumpOpen, setJumpOpen] = useState(false);
  // The one Connect AI window, opened in place by the composer's Connect your AI (#1424).
  const [connectAi, setConnectAi] = useState(false);
  // The one Create window (#345): the computer's New and the phone's "+" open it, on Task (#1438 point 8).
  const [create, setCreate] = useState<CreateRequest | null>(null);
  // After a task is created, `C` and New open on the space it went to until the person goes to another place (#1235): adding several is one key each.
  const keptSpace = useRef<{ projectId: string; path: string } | null>(null);
  const pathNow = useRef(location.pathname);
  useLayoutEffect(() => {
    pathNow.current = location.pathname;
    if (keptSpace.current && keptSpace.current.path !== location.pathname) keptSpace.current = null;
  });
  const paneRef = useRef<HTMLElement>(null);
  // A page that is scrolled under the phone's header gets the header's hairline, so its text never slides under the header and is cut
  // mid-glyph with nothing between them (round 14, look-a B4). Read from the page's own scroller; a new page starts unscrolled.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return undefined;
    const read = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.classList.contains('pane-scroll')) return;
      pane.toggleAttribute('data-scrolled', target.scrollTop > 2);
    };
    pane.removeAttribute('data-scrolled');
    pane.addEventListener('scroll', read, { capture: true, passive: true });
    return () => pane.removeEventListener('scroll', read, { capture: true });
  }, [location.pathname]);
  const sideRef = useRef<HTMLElement>(null);
  const drawerTitleId = useId();

  // One panel for a task, a decision, an agent and a thread (F-026 S4, Spokój rule 2): opening another object from it
  // replaces its content and leaves "‹ back", one step at a time; a thread or an agent a view owns takes the same place.
  const [owned, setOwned] = useState<OwnedPanel | null>(null);
  const [panelSlot, setPanelSlot] = useState<HTMLElement | null>(null);
  const [trail, setTrail] = useState<{ label: string; view: DetailsView }[]>([]);

  const toggleDetails = useCallback((next?: boolean) => {
    const open = next ?? !detailsOpen;
    if (open === detailsOpen) return;
    if (open) setNavOpen(false);
    if (!open) setTrail([]);
    // The work area beside the panel reflows without animation: the panel's own fade is the action's one motion (#863).
    setDetailsOpen(open);
  }, [detailsOpen]);

  const ownedRef = useRef<OwnedPanel | null>(null);
  const closeRef = useRef<() => void>(() => undefined);
  const now = useRef({ detailsOpen, detailsView, toggleDetails });
  useLayoutEffect(() => { now.current = { detailsOpen, detailsView, toggleDetails }; });
  // The open object names itself for the way back ("Task #2"); without a name its kind does.
  const panelLabel = useRef<string | null>(null);
  const labelOf = useCallback((view: DetailsView) => panelLabel.current ?? (typeof view === 'object' ? (view.kind === 'owned' ? ownedRef.current?.chip : KIND_LABEL[view.kind] && t(KIND_LABEL[view.kind]!)) : undefined) ?? t('shell.panel.back'), [t]);
  const showPanel = useCallback((panel: OwnedPanel) => {
    const current = now.current;
    // A thread that replaces a task keeps the way back to it; another registration of the same view does not.
    if (current.detailsOpen && replaces(current.detailsView) && (current.detailsView as { kind: string }).kind !== 'owned') {
      setTrail((list) => [...list, { label: labelOf(current.detailsView), view: current.detailsView }]);
    }
    ownedRef.current = panel;
    setOwned(panel);
    setDetailsView({ kind: 'owned' });
    now.current = { ...current, detailsView: { kind: 'owned' }, detailsOpen: true };
    if (!current.detailsOpen) current.toggleDetails(true);
  }, [labelOf]);
  const reopenPanel = useCallback((key: string) => {
    if (ownedRef.current?.key !== key) return;
    const current = now.current;
    if (current.detailsOpen && isOwned(current.detailsView)) return;
    // It takes the place of a task or decision that covers it, which keeps the way back.
    if (current.detailsOpen && replaces(current.detailsView)) setTrail((list) => [...list, { label: labelOf(current.detailsView), view: current.detailsView }]);
    setDetailsView({ kind: 'owned' });
    now.current = { ...current, detailsView: { kind: 'owned' }, detailsOpen: true };
    if (!current.detailsOpen) current.toggleDetails(true);
  }, [labelOf]);
  const hidePanel = useCallback((key: string) => {
    if (ownedRef.current?.key !== key) return;
    ownedRef.current = null;
    // A view that swaps one owned panel for another unregisters and registers in one step: only a panel still unowned closes.
    queueMicrotask(() => {
      if (ownedRef.current) return;
      setOwned(null);
      const view = now.current.detailsView;
      if (typeof view === 'object' && view.kind === 'owned') { setDetailsOpen(false); setTrail([]); }
      setTrail((list) => list.filter((entry) => !(typeof entry.view === 'object' && entry.view.kind === 'owned')));
    });
  }, []);

  // Refresh this browser's push subscription for the signed-in account; it never prompts (#41).
  useEffect(() => {
    void registerServiceWorker().then((registration) => {
      if (registration) void syncPushSubscription().catch(() => undefined);
    });
  }, [me.user.id]);

  // New or changed direct messages refresh the sidebar list (#107). An open DM refetches itself.
  const revalidator = useRevalidator();
  const toast = useToast();
  const markAllRead = useMarkAllRead();
  // F-029 (#614): a workspace's AI was turned off or on (the stream), or a refusal says so: the shell reads the policy again.
  // Coming back to the tab does too, at most once a minute, so a missed event never leaves AI showing for long.
  const revalidate = revalidator.revalidate;
  useEffect(() => {
    let last = Date.now();
    const refresh = () => { last = Date.now(); void revalidate(); };
    const back = () => { if (document.visibilityState === 'visible' && Date.now() - last > 60_000) refresh(); };
    // A refusal for AI that the next read does not end (a place of a space that waits to be unlocked keeps answering 403 to its
    // AI reads) must not start one read after another: at most one in a few seconds, as for `423` below.
    let lastAiRefusal = 0;
    const aiBlocked = () => { if (Date.now() - lastAiRefusal < 3000) return; lastAiRefusal = Date.now(); refresh(); };
    window.addEventListener('flux:space-ai-off', aiBlocked);
    // F-030 (#655): a place answered `423` because its encrypted workspace locked since the shell last read it. A workspace the
    // shell already shows as locked teaches nothing new: the locked panel's own reads answer `423` again, and each answer must
    // not start another read. A shell that still shows it unlocked is read again, at most once in a few seconds.
    let lastRefusal = 0;
    const locked = (event: Event) => {
      const id = (event as CustomEvent<{ workspaceId: string | null }>).detail?.workspaceId;
      if ((id && lockedNow.current.some((space) => space.id === id)) || Date.now() - lastRefusal < 3000) return;
      lastRefusal = Date.now();
      refresh();
    };
    window.addEventListener(WORKSPACE_LOCKED_DOM_EVENT, locked);
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => {
      window.removeEventListener('flux:space-ai-off', aiBlocked);
      window.removeEventListener(WORKSPACE_LOCKED_DOM_EVENT, locked);
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [revalidate]);
  // A message in a known conversation is read into the lists that show its newest line when one of them is open, else when one opens next
  // (personas-28: the phone's Spaces showed the line before the one just sent until a reload).
  const dmPreviewsStale = useRef(false);
  useStreamEvents(me.user.id, (event) => {
    // The person moved a space in another tab or on another device (#1250): the shell reads their order again. It is shown without
    // animation: rows only move in answer to the person's own input here.
    if (event.kind === SPACE_ORDER_CHANGED_EVENT) { revalidator.revalidate(); return; }
    // A space's AI switch, name, icon (F-040) or existence changed (AG-10): the sidebar, its header and its views read them again at once.
    if (event.kind === SPACE_AI_POLICY_CHANGED_EVENT || event.kind === 'project.renamed.v1' || event.kind === 'project.updated.v1' || event.kind === 'project.deleted.v1') { revalidator.revalidate(); return; }
    // An encrypted workspace was unlocked or locked (F-030, #655): its places turn into the locked panel, or back, without a reload.
    if (isEncryptionEvent(event.kind)) { revalidator.revalidate(); return; }
    // A page was deleted (#941): the Wiki's list of pages reads again; an open page asks for itself.
    if (event.kind === 'project.doc_deleted.v1') { revalidator.revalidate(); return; }
    // Access was given or taken (#763 FT-8): Home, Projects and the sidebar list the person's projects again at once.
    if (event.kind === 'project.grant_set.v1' || event.kind === 'project.grant_revoked.v1') { revalidator.revalidate(); return; }
    // Someone's company role changed: a member made a guest has no AI from that moment (AG-2, #1034), so the shell reads its role again at once.
    if (event.kind === 'workspace.member_role_changed.v1') { revalidator.revalidate(); return; }
    // This person was removed from a space, or left it elsewhere (#862): it leaves the sidebar, and a place of it that is open lands on the
    // nearest place with one line saying why (#592).
    if (event.kind === 'project.access_ended.v1') { noteSpaceLost(event.objectId); revalidator.revalidate(); return; }
    // This person's place in the company or an encrypted space ended (#862): the tab has forgotten what it kept (every event does), reads its
    // shell again, and a place of one of its spaces that is open lands on the nearest place with one line, as above.
    if (event.kind === 'workspace.access_ended.v1') {
      for (const project of projects) if (project.workspaceId === event.objectId) noteSpaceLost(project.id);
      revalidator.revalidate();
      return;
    }
    // This person muted a place or followed a thread in another tab (#1249): the mutes and the open thread read it themselves.
    if (notificationsChanged(event)) return;
    // Someone saw a message (#534): only the open conversation shows it, and it asks for itself.
    if (event.objectType !== 'dm' || event.kind === 'dm.observed.v1') return;
    const known = directMessages.some((dm) => dm.id === event.objectId);
    if (!known || event.kind !== 'dm.message_sent.v1' || DM_PREVIEW_LISTS.has(location.pathname)) revalidator.revalidate();
    else dmPreviewsStale.current = true;
  }, () => revalidator.revalidate());
  useEffect(() => {
    if (!dmPreviewsStale.current || !DM_PREVIEW_LISTS.has(location.pathname)) return;
    dmPreviewsStale.current = false;
    revalidator.revalidate();
  }, [location.pathname, revalidator]);

  const inboxSignals = useInboxDot(me.user.id, location.pathname);
  const inboxUnread = inboxSignals.count;
  // What would notify you and is unread: the tab's "(N)", its favicon dot and the installed app's badge (#1243).
  useTabSignals(inboxSignals.notifying);
  // A reply that answered a question or mention waiting in the Inbox takes it out, with Undo (#1170).
  useAnsweredInbox(me.user.id);
  // Following a link to a conversation keeps what is typed meanwhile for its composer (P2 #2).
  useEffect(() => watchConversationLinks(), []);
  // What had focus went away under it: the next control takes it, never the page itself (F-026 §4).
  useEffect(() => watchLostFocus(), []);
  // A page arrived at with nothing that takes the focus (Back to Home, a reload of the board) gives it to its content, never the page itself
  // (persona round 29), once the page's own focus (a composer, the Inbox's item, a marked message) has had its turn. The same on a touch
  // screen, where the content raises no keyboard (personas-36: Back from a new conversation left the phone's Spaces page with no focus).
  useEffect(() => {
    // Anything that took the focus since (the page's own, or the person) ends it: this is only for a page that gave it to nothing.
    let taken = false;
    const onFocus = () => { taken = true; };
    document.addEventListener('focusin', onFocus, true);
    const timer = window.setTimeout(() => {
      const active = document.activeElement;
      // A field asked for and still on its way (Reply from the Inbox while the thread is read in) gives the focus itself.
      if (!taken && (!active || active === document.body) && !isTyping(null) && !document.querySelector('.ui-overlay[data-state="open"]')) document.getElementById('content')?.focus({ preventScroll: true });
    }, 400);
    return () => { window.clearTimeout(timer); document.removeEventListener('focusin', onFocus, true); };
  }, [location.key]);
  // The computer's sidebar collapses to its 64px rail with "[" (F-026 S19), remembered on this device.
  const [railed, setRailed] = useState(() => { try { return localStorage.getItem(SIDEBAR_KEY) === 'rail'; } catch { return false; } });
  const toggleRail = useCallback(() => setRailed((current) => {
    const next = !current;
    try { if (next) localStorage.setItem(SIDEBAR_KEY, 'rail'); else localStorage.removeItem(SIDEBAR_KEY); } catch { /* this visit only */ }
    return next;
  }), []);
  // The Wiki's page asks for room (C-83, "What folds first" step 2): the sidebar is the rail while it does, on the computer only, and the
  // person's own choice is untouched. Unfolding it then opens the drawer, as on a tablet.
  const [crowded, setCrowded] = useState(false);
  const autoRail = crowded && !railed && !tablet && !navDrawer && !phone;
  const drawerSide = tablet || autoRail;
  // A drawer opened from that rail closes when the sidebar is itself again.
  const [wasDrawerSide, setWasDrawerSide] = useState(drawerSide);
  if (wasDrawerSide !== drawerSide) { setWasDrawerSide(drawerSide); if (!drawerSide && !navDrawer) setNavOpen(false); }
  // The account this tab shows owns the settings saves still queued (notifications/session.ts).
  useEffect(() => {
    const session = beginNotificationSession(me.user.id);
    // Unsaved Wiki text a closed tab left on this device does not outlive its account's absence or another account's visit (#982).
    retireLeftCopies(me.user.id);
    return () => retireNotificationSession(session);
  }, [me.user.id]);

  const projectId = location.pathname.match(/^\/projects\/([^/]+)/)?.[1];
  const detailsOwner = useMemo(() => ({ accountId: me.user.id, projectId }), [me.user.id, projectId]);
  const detailsScope = useRef<typeof detailsOwner | null>(detailsOwner);
  useLayoutEffect(() => { detailsScope.current = detailsOwner; return () => { detailsScope.current = null; }; }, [detailsOwner]);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  const [metadataSlot, setMetadataSlot] = useState<HTMLElement | null>(null);
  const panelGuard = useRef<(() => boolean) | null>(null);
  // A task or decision opened afresh in its space (a card on the board or in the conversation, Create) gets its own address, `?open=`,
  // as one opened from Search, Home or the Inbox does (founder question B, persona round 29): a reload keeps it, Back closes it first.
  // The address then opens it (the `?open=` effect below); true when it was given one.
  const addressFor = useRef<(kind: 'work' | 'decision', id: string, projectId: string | undefined, title: string | undefined) => boolean>(() => false);
  // The title the opener knew (a task's row or card) for the object it gave an address: the `?open=` effect below opens it with that title,
  // so its loading panel shows the real title in its own place and nothing moves when the task arrives (#863 rule 6). Kept in memory for
  // that one opening, never in the entry's state: a reload or a Back reads the task afresh.
  const addressedTitle = useRef<{ open: string; title: string } | null>(null);
  // The object `addressFor` gave its address to, until that address arrives: its panel opened at once (#1689). That address is the panel's
  // own entry, so the phone's sheet takes no back layer entry (#1545) in the frames before it arrives: Back would have had a second step.
  const addressing = useRef<string | null>(null);
  // That object's panel closed (× or Esc) before its address arrived: the address is to go again when it does.
  const closedEarly = useRef<string | null>(null);
  const [addressed, setAddressed] = useState<string | null>(null);
  const shell = useMemo(() => ({
    openDetails(view: DetailsView = 'place', options?: { back?: 'push' | 'keep' }) {
      if (detailsScope.current !== detailsOwner) return;
      const next = typeof view === 'object' && 'id' in view ? { ...view, projectId: view.projectId ?? projectId } : view;
      const current = now.current;
      // Also over a thread (a task card in it, a task made from a reply): the task has its address there too (persona round 30 P2 2).
      const afresh = !options?.back;
      // The address is given, and the panel opens at once all the same (#1689): the navigation reaches the page as a transition, a frame or
      // more later, and the sheet waited for it before it started to move. The `?open=` effect then finds it shown.
      if (afresh && typeof next === 'object' && 'id' in next && (next.kind === 'work' || next.kind === 'decision')) {
        const given = addressFor.current(next.kind, next.id, (next as { projectId?: string }).projectId, (next as { title?: string }).title);
        setAddressed(given ? `${next.kind}:${next.id}` : null);
      }
      // Opened from the panel, an object replaces the one shown and keeps the way back; so does anything that takes the place of a
      // thread or an agent a view owns, which has no other way back. Any other opening starts afresh.
      const covers = current.detailsOpen && isOwned(current.detailsView) && ownedRef.current && !isOwned(next);
      if (options?.back !== 'keep' && ((options?.back === 'push' && current.detailsOpen && replaces(current.detailsView) && replaces(next)) || covers)) {
        setTrail((list) => [...list, { label: labelOf(current.detailsView), view: current.detailsView }]);
      } else if (options?.back !== 'keep') setTrail([]);
      panelLabel.current = null;
      setDetailsView(next);
      // Open from now on, before the next render: a thread that registers in the same commit as a reload's `?open=` object is covered by it
      // and is its way back ("‹ Thread"; persona round 31).
      now.current = { ...current, detailsView: next, detailsOpen: true };
      current.toggleDetails(true);
    },
    /** The open object's name for "‹ back" from the next one ("Task #2"). */
    labelPanel(label: string | null) { panelLabel.current = label; },
    showPanel, hidePanel, reopenPanel, closePanel: () => closeRef.current(), guardPanel(guard: (() => boolean) | null) { panelGuard.current = guard; },
    openCreate(request: CreateRequest = {}) {
      setNavOpen(false); setJumpOpen(false);
      const kept = keptSpace.current;
      // A task made from My tasks is yours, so it is on the list you made it from (round 15 new P2-1); the Owner chip still changes it.
      const mine = pathNow.current === '/tasks' && (!request.kind || request.kind === 'task') && request.ownerMe === undefined ? { ownerMe: true } : {};
      setCreate(!request.kind && kept && kept.path === pathNow.current ? { ...request, ...mine, projectId: kept.projectId } : { ...request, ...mine });
    },
    openSearch() { setNavOpen(false); setJumpOpen(true); },
    openConnectAi() { setNavOpen(false); setJumpOpen(false); setConnectAi(true); },
    openNavigation() { setDetailsOpen(false); setNavOpen(true); },
    actionSlot,
    metadataSlot,
    crowdSidebar: setCrowded,
    sidebarRailed: railed,
  }), [actionSlot, metadataSlot, projectId, detailsOwner, showPanel, hidePanel, reopenPanel, labelOf, railed]);
  // What the panel shows goes to the few views that read it through a store, so the actions above stay the same as panels open and close and
  // a long conversation under a sheet is not drawn again (#1689).
  const [panelStore] = useState(createShellPanelStore);
  const panelKey = detailsOpen && isOwned(detailsView) ? owned?.key ?? null : null;
  const shownObject = detailsOpen && typeof detailsView === 'object' && (detailsView.kind === 'work' || detailsView.kind === 'decision') ? detailsView : null;
  const shownKind = shownObject?.kind;
  const shownId = shownObject && 'id' in shownObject ? shownObject.id : undefined;
  useLayoutEffect(() => {
    panelStore.set({ panelSlot, panelKey, shownObject: shownKind && shownId ? { kind: shownKind, id: shownId } : null });
  }, [panelStore, panelSlot, panelKey, shownKind, shownId]);

  // A link inside the phone's sheet (#117 overview) leads to its destination; the docked and the floating card stay (#1365).
  const [shownPath, setShownPath] = useState(location.pathname);
  if (shownPath !== location.pathname) {
    setShownPath(location.pathname);
    // A link in the panel that leads to a thread or back to a task keeps the panel (its state says so).
    const keep = (location.state as { keepPanel?: boolean } | null)?.keepPanel === true;
    if (((panelMode === 'sheet' && !keep) || aiConnections) && detailsOpen) setDetailsOpen(false);
    // A docked panel that shows an object or a form of the place being left does not follow the person to another place
    // (#763 H11-8): it closes and its "‹ back" trail goes with it, so Details opened there is that place's. The place's
    // own Details ('place') reads the new place by itself; a view-owned thread or agent is closed by its view.
    if (!keep && typeof detailsView === 'object' && !isOwned(detailsView) && panelPlace(shownPath) !== panelPlace(location.pathname)) {
      if (detailsOpen) setDetailsOpen(false);
      setDetailsView('place'); setTrail([]);
    }
  }
  // Back, Forward or the way back to an entry restores the object its panel showed, the way back it left, whether it was open
  // and how far it was scrolled (#592). A thread or an agent a view owns is kept by its own route, so it is not restored here.
  // Closing an object that had its own entry goes Back over it: the entry it returns to shows no panel, whatever was kept for it.
  const [closingBack, setClosingBack] = useState(false);
  const [shownKey, setShownKey] = useState(location.key);
  const [shownSearch, setShownSearch] = useState(location.search);
  if (shownKey !== location.key) {
    setShownKey(location.key);
    setShownSearch(location.search);
    // The address given to an object opened at once has arrived, or the person has gone elsewhere first (see `addressing`).
    if (addressed) setAddressed(null);
    // Back (or Forward) off the entry of the object the panel shows (`?open=`): it steps back to what it covered (a thread), or closes.
    const leftOpen = new URLSearchParams(shownSearch).get('open');
    const shownId = typeof detailsView === 'object' && 'id' in detailsView ? `${detailsView.kind}:${detailsView.id}` : null;
    if (navType === 'POP' && leftOpen && leftOpen !== new URLSearchParams(location.search).get('open') && shownId === leftOpen && detailsOpen) {
      const top = trail.at(-1);
      // With no way back kept (a reload on the object's address), a thread the route still shows comes back in its place.
      if (top) { setTrail(trail.slice(0, -1)); setDetailsView(top.view); } else if (owned) setDetailsView({ kind: 'owned' }); else setDetailsOpen(false);
    }
    const arrival = arrivalEntry(location, navType);
    const kept = arrival ? recall<unknown>('details', arrival) : undefined;
    if (arrival && isDetailsPlace(kept) && !kept.owned) {
      setDetailsView(kept.view); setTrail(kept.trail); setDetailsOpen(kept.open);
      if (kept.open && kept.scroll > 0) setPanelScrollTo({ top: kept.scroll });
    }
    if (arrival) { const height = recall<unknown>('sheet', arrival); setSheetStart(typeof height === 'boolean' ? height : null); }
    // Only the Back that closing took ends the panel; a newer step taken before it (opening something) keeps what it opened.
    if (closingBack) { setClosingBack(false); if (navType === 'POP') setDetailsOpen(false); }
  }
  // The object shown is the one whose address is on its way (`addressed`): that address is its entry (see `addressing`).
  const addressPending = !!addressed && typeof detailsView === 'object' && 'id' in detailsView && `${detailsView.kind}:${detailsView.id}` === addressed
    && new URLSearchParams(location.search).get('open') !== addressed;
  const trailNow = useRef(trail);
  useEffect(() => { trailNow.current = trail; });
  useEffect(() => {
    // An object opened at once, before its address arrives, belongs to the entry that address makes, not to the one being left: Back to that
    // one finds it as it was (#1689).
    if (addressPending) return;
    keepPlace('details', placeOfDetails(detailsOpen, detailsView, trail));
  }, [location.key, detailsOpen, detailsView, trail, addressPending]);
  // The panel's own reading position is kept as it scrolls, and put back with the object it belongs to.
  useEffect(() => {
    const write = () => keepPlace('details', placeOfDetails(now.current.detailsOpen, now.current.detailsView, trailNow.current));
    const onScroll = (event: Event) => {
      const body = panelBody();
      if (!body || event.target !== body) return;
      seenScroll.body = body; seenScroll.top = body.scrollTop;
      write();
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    const unflush = onFlush(write);
    return () => { document.removeEventListener('scroll', onScroll, true); unflush(); };
  }, []);
  useLayoutEffect(() => {
    if (!panelScrollTo) return;
    return restoreTop(panelBody, panelScrollTo.top);
  }, [panelScrollTo]);
  usePaneMemory(paneRef, location, navType);
  // `?open=work:<id>` (a notification's link, #116, a search result, #114, or a doc reference, #112)
  // opens that object in Details on its project. Each address is handled once, and the flag leaves it without reloading the
  // page's data: that navigation finishes at once, so no load of this page is left running that
  // could land after the person has moved on or signed out.
  const navigate = useNavigate();
  useLayoutEffect(() => { addressFor.current = (kind, id, objectProject, title) => {
    if (!projectId || (objectProject && objectProject !== projectId)) return false;
    const params = new URLSearchParams(location.search);
    if (params.get('open') === `${kind}:${id}`) return false;
    addressedTitle.current = title ? { open: `${kind}:${id}`, title } : null;
    addressing.current = `${kind}:${id}`;
    closedEarly.current = null;
    // An object opened while another one has the entry (`?open=`, a card clicked with a task open) takes that entry's place, and keeps its way
    // of closing: one × or Esc closes the panel, never walking back through every object opened before (#1660). The panel's own trail ("‹ #4")
    // is no entry, so it is untouched.
    const replace = params.has('open');
    params.delete('open');
    const rest = params.toString();
    // The entry's own asks (write in the composer, keep a panel, a found message) are not the object's: they would act again on its entry.
    const kept: Record<string, unknown> = { ...(location.state && typeof location.state === 'object' ? location.state : {}) };
    for (const ask of ['focusComposer', 'keepPanel', 'found', 'sourceOf']) delete kept[ask];
    // `openPushed`: closing goes Back over this entry instead of leaving a second one with the same address. The flag reads as the links
    // write it (`open=work:<id>`), not encoded.
    const openPushed = replace ? (location.state as { openPushed?: boolean } | null)?.openPushed === true : true;
    navigate({ pathname: location.pathname, search: `?${rest ? `${rest}&` : ''}open=${kind}:${id}`, hash: location.hash }, { replace, defaultShouldRevalidate: false, state: { ...kept, openPushed } });
    return true;
  }; });
  const openedAt = useRef<string | null>(null);
  const openShown = useRef<{ kind: string; id: string } | null>(null);
  useEffect(() => { openShown.current = detailsOpen && typeof detailsView === 'object' && 'id' in detailsView ? { kind: detailsView.kind, id: detailsView.id } : null; });
  useEffect(() => {
    if (openedAt.current === location.key) return;
    openedAt.current = location.key;
    const open = new URLSearchParams(location.search).get('open') ?? '';
    const match = /^(work|decision):([0-9a-f-]{36})$/i.exec(open);
    // The address given to an object opened at once (`addressing`) is spent by the first arrival after it, its own or one that came first: a
    // later link to the same object is then a new opening, not that address arriving after a quick close.
    const asking = addressing.current;
    addressing.current = null;
    if (!match) return;
    // The address names what it opened and keeps it (founder question B, persona round 28): a reload opens it again, Back leaves for where
    // the link was followed from and takes the sheet or panel with it, and closing it takes the flag off the address (`closePanel`). The
    // entry is the link's own, as a thread opened by a link is (A-1). The place it lands on gives the focus to the object, never the composer.
    const kind = match[1]!.toLowerCase() as 'work' | 'decision';
    const id = match[2]!.toLowerCase();
    const asked = asking === `${kind}:${id}`;
    if (openShown.current?.kind === kind && openShown.current.id === id) return;
    // Its panel opened at once and was closed before the address arrived (a quick ×): the address goes again, as that close would have taken it.
    // Told by the close itself: the panel's state may not have committed yet, so "not open" here can mean "not open yet".
    const closed = asked && closedEarly.current === asking;
    closedEarly.current = null;
    if (closed) { closeRef.current(); return; }
    const known = addressedTitle.current?.open === `${kind}:${id}` ? addressedTitle.current.title : undefined;
    addressedTitle.current = null;
    // The address `openDetails` gave to the object it opened at once (#1689) can commit before the panel's own state does: the panel is shown
    // again here, but that opening already left the way back ("‹ Thread"), so the trail is kept as it is. Opened afresh, it pushed the way back
    // a second time, and Back to the thread still showed "‹ Thread" (C-77). Its address has arrived, as an afresh opening would have said.
    if (asked) setAddressed(null);
    shell.openDetails({ kind, id, ...(known ? { title: known } : {}) }, asked ? { back: 'keep' } : undefined);
  }, [location.key, location.search, shell]);
  // A return to a place that is gone lands on its nearest parent with one line saying so (#592); the line is said once.
  const notedAt = useRef<string | null>(null);
  useEffect(() => {
    const state = location.state as { note?: unknown } | null;
    if (typeof state?.note !== 'string' || notedAt.current === location.key) return;
    notedAt.current = location.key;
    toast({ message: state.note });
    navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, defaultShouldRevalidate: false, state: { ...state, note: undefined } });
  }, [location.key, location.state, location.pathname, location.search, location.hash, navigate, toast]);
  // ⌘K / Ctrl+K opens Search from anywhere, also while typing, as the sidebar hint says.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A surface with its own Ctrl+K (the doc editor's link picker) handles it first.
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      setNavOpen(false);
      setJumpOpen((open) => !open);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // "[" collapses or expands the sidebar, and "G" then "I" goes to the Inbox (F-026 §4 keyboard).
  useEffect(() => {
    let leader = 0;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || isTyping(event.target)) return;
      if (document.getElementById('root')?.hasAttribute('data-modal') || document.querySelector('[role="menu"]:not([inert])')) return;
      // On a tablet the sidebar is always the rail (Spokój); "[" opens it as the drawer instead.
      // So does a sidebar the Wiki's folding rules made the rail (C-83).
      if (event.key === '[') { event.preventDefault(); if (drawerSide) setNavOpen((open) => !open); else toggleRail(); return; }
      const key = event.key.toLowerCase();
      if (key === 'g') { leader = Date.now(); return; }
      // G I always lands on the Inbox's open item (persona round 29 P2 2): the sidebar link that kept focus from the last arrival lets it go.
      if (key === 'i' && Date.now() - leader < 1200) { event.preventDefault(); leader = 0; (document.activeElement as HTMLElement | null)?.blur?.(); navigate('/inbox'); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [toggleRail, navigate, drawerSide]);


  // Typing on a touch phone (#266 PF-3): the view bar steps aside for the keyboard once a text field
  // takes focus, stays aside while focus moves to the same composer's buttons (Send, Attach,
  // Sources), and comes back shortly after focus leaves it, so no tap lands on a moved control.
  const appRef = useRef<HTMLDivElement>(null);
  const touch = useMediaQuery(MEDIA.touch);
  useEffect(() => {
    const app = appRef.current;
    const pane = paneRef.current;
    if (!phone || !touch || !app || !pane) return;
    let timer = 0;
    const field = (el: EventTarget | null) => el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)
      || (el instanceof HTMLInputElement && !['checkbox', 'radio', 'file', 'range', 'button', 'submit', 'reset', 'color'].includes(el.type));
    const group = (el: EventTarget | null) => (el instanceof Element ? el.closest('.composer, form') : null);
    const onIn = (event: FocusEvent) => {
      if (field(event.target)) { window.clearTimeout(timer); app.dataset.typing = 'true'; }
      else if (app.dataset.typing && group(event.target)) window.clearTimeout(timer);
    };
    const onOut = (event: FocusEvent) => {
      if (!app.dataset.typing) return;
      const next = event.relatedTarget;
      if (next instanceof Node && pane.contains(next) && (field(next) || (group(next) && group(next) === group(event.target)))) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { delete app.dataset.typing; }, 200);
    };
    pane.addEventListener('focusin', onIn);
    pane.addEventListener('focusout', onOut);
    return () => { window.clearTimeout(timer); delete app.dataset.typing; pane.removeEventListener('focusin', onIn); pane.removeEventListener('focusout', onOut); };
  }, [phone, touch]);

  // iOS Safari does not shrink the layout for the on-screen keyboard (no interactive-widget support),
  // so on touch screens the app follows the visual viewport while the keyboard is up, keeping the
  // composer and Send above it (#266 PF-3, #268). Chromium already resizes; there this never applies.
  useEffect(() => {
    const viewport = window.visualViewport;
    const app = appRef.current;
    if (!viewport || !app || !touch) return;
    const update = () => {
      // Pinch-zoom also shrinks the visual viewport: only an unzoomed one that lost height has a keyboard (#341).
      if (viewport.scale <= 1.01 && window.innerHeight - viewport.height > 120) {
        app.style.setProperty('--app-h', `${Math.round(viewport.height)}px`);
        app.style.setProperty('--app-top', `${Math.round(viewport.offsetTop)}px`);
      } else {
        app.style.removeProperty('--app-h');
        app.style.removeProperty('--app-top');
      }
    };
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    update();
    return () => { viewport.removeEventListener('resize', update); viewport.removeEventListener('scroll', update); app.style.removeProperty('--app-h'); app.style.removeProperty('--app-top'); };
  }, [touch]);

  // Switching a project view, a place or a Settings section puts the new screen in place at once, with at most a 120 ms fade-in (#863,
  // `ViewFade` around the routes below): the old content is not held and nothing crossfades. The router keeps the old route until the
  // new one's code and reads are here, so from the frame the switch is made on the content area shows the new screen's own loading
  // state (`PendingView`) over the old view, which stays mounted but hidden (a draft and a scroll place survive a cancelled switch).
  // Opening a thread beside the conversation or a page inside the Wiki is not a switch. The reading position is restored by its own
  // owner and never animated.
  const switching = useSwitching(navigation.state === 'loading' && navigation.location ? routeView(navigation.location.pathname) : null, routeView(location.pathname));
  useQuietViewKeys(!!switching);
  const switchingName = switching ? projects.find((project) => switching.startsWith(`/projects/${project.id}/`))?.name ?? directMessages.find((dm) => switching === `/dm/${dm.id}`)?.title ?? 'the conversation' : '';

  const sidebarProps = { workspace, directMessages, agents, user: me.user, inboxUnread };
  const where = placeOf(location.pathname);
  // Home's computer layout has no header row; keep its name available to assistive technology.
  const homeRoot = where === 'home' && location.pathname === '/';
  const activeProject = reachableSpaces.find((project) => project.id === projectId);
  // The Conversation tab returns to the conversation that was open before any other page of the space (Tasks, Wiki,
  // its settings, #1169). Only the conversation's own addresses count as the conversation, so a page outside the three views never
  // becomes where Conversation leads.
  const onConversation = /^\/projects\/[^/]+(\/conversations\/[^/]+)?\/?$/.test(location.pathname);
  const onWiki = /^\/projects\/[^/]+\/docs(\/|$)/.test(location.pathname);
  useEffect(() => {
    if (!projectId || !onConversation) return;
    // The view's place, not the object open over it: a task's `?open=` is the panel's entry (persona round 29), and the panel goes with the
    // person across the space's views by itself. Kept here, the tab would open a task again that was closed on another view; the Tasks view
    // remembers only its own view too.
    const search = new URLSearchParams(location.search);
    search.delete('open');
    const rest = search.toString();
    remember('conversation', me.user.id, projectId, `${location.pathname}${rest ? `?${rest}` : ''}`);
  }, [me.user.id, projectId, onConversation, location.pathname, location.search]);
  const shellProject = useProjectShell();
  const project = shellProject && shellProject.project.id === projectId ? shellProject : undefined;
  const workSummary = useProjectWorkSummary();
  const openWork = project ? workSummary.summary?.unfinishedTotal : undefined;
  // Conversation · Tasks · Wiki, every space from the start (#873, C-75); quiet tabs without
  // counts. The unfinished work count stays readable to assistive technology on the Tasks tab.
  const projectViews = projectId ? [
    { id: 'conversation', label: t('shell.header.conversation'), to: onConversation ? `${location.pathname}${location.search}` : lastConversationPath(me.user.id, projectId) },
    { id: 'tasks', label: t('shell.header.tasks'), to: `/projects/${projectId}/tasks${lastTasksSearch(me.user.id, projectId)}`, ...(openWork ? { countLabel: t('shell.header.openCount', { count: openWork }) } : {}) },
    { id: 'docs', label: t('shell.header.wiki'), to: `/projects/${projectId}/docs`, end: false },
  ] : null;
  const places = phonePlaces(t, location.pathname, inboxUnread);
  // The phone's "+" where its place offers one, for someone who can make something: a guest in no space makes nothing (C-75).
  const phoneCreate = (startsSpaces(workspace) || projects.length > 0) && phoneOffersCreate(location.pathname);
  const audience = project ? audienceLine(project.people, me.user.id) : t('shell.header.spaceAccess');
  // The audience line leads to the space's settings, where its people are and its admins change them (F-037, #874).
  const openAudience = () => { if (projectId) void navigate(`/projects/${projectId}/settings`); };
  // A task or decision opens in the one detail panel with its kind as a chip (F-026 S4).
  const ownedShown = isOwned(detailsView) && owned ? owned : null;
  const objectChip = ownedShown ? ownedShown.chip : typeof detailsView === 'object' ? (KIND_LABEL[detailsView.kind] ? t(KIND_LABEL[detailsView.kind]!) : undefined) : undefined;
  // "‹ back": the owner's own way back (an agent's thread to its agent), else the step this content replaced.
  const trailTop = trail.at(-1);
  const goToOrigin = useGoToOrigin(routeOrigin ?? NO_ORIGIN);
  const stepBack = () => {
    if (!trailTop) return;
    // The object it steps back from had its own entry (`?open=`, a task card in a thread): Back leaves that entry, and the panel steps back
    // on the entry it returns to (the Back above), so the thread comes back where it was read (F-026 §4). Only when what it leaves is the
    // object the address names; a step back inside the panel to that object keeps the entry.
    const named = new URLSearchParams(location.search).get('open');
    const leaving = typeof detailsView === 'object' && 'id' in detailsView ? `${detailsView.kind}:${detailsView.id}` : null;
    if (named && leaving === named && (location.state as { openPushed?: boolean } | null)?.openPushed) { navigate(-1); return; }
    // A panel kept over the page that a link inside it led to (a task's source message) steps back to the page it was followed
    // from, where that panel returns as it was, not to the conversation that link opened: a sheet or an overlay covers the
    // header's control, and this is the one visible back (#592).
    if (ownedShown && routeOrigin && (location.state as { keepPanel?: boolean } | null)?.keepPanel === true) { goToOrigin(); return; }
    setTrail((list) => list.slice(0, -1));
    // A thread a view owns leaves its address first; the panel stays for what it gives way to.
    if (ownedShown) ownedShown.onClose({ keepPanel: true });
    const view = trailTop.view;
    if (typeof view === 'object' && view.kind === 'owned' && !ownedRef.current) return;
    shell.openDetails(view, { back: 'keep' });
  };
  // A task or decision a reference opened in the phone's sheet (the Inbox's Discuss or Open, a Home item) covers the header where the
  // "‹ Inbox" control sits, as a thread's sheet does: the panel's one back carries it, with no step of its own before it (#592 rule 7).
  const objectOrigin = !ownedShown && routeOrigin && panelMode === 'sheet' && typeof detailsView === 'object' && (detailsView.kind === 'work' || detailsView.kind === 'decision')
    ? { label: routeOrigin.label, onClick: goToOrigin } : undefined;
  const back = ownedShown?.back ? { label: ownedShown.back.label, onClick: ownedShown.back.run } : trailTop ? { label: trailTop.label, onClick: stepBack }
    : ownedShown?.origin ? { label: ownedShown.origin.label, onClick: ownedShown.origin.run } : objectOrigin;
  // Esc and × close the whole panel; a thread or an agent a view owns also leaves its address.
  const closePanel = () => {
    if (panelGuard.current?.()) return;
    if (addressing.current) closedEarly.current = addressing.current;
    ownedShown?.onClose();
    toggleDetails(false);
    // An object the address names (`?open=`) is closed: the flag leaves the address, in the same entry.
    const params = new URLSearchParams(location.search);
    if (params.has('open') && !ownedShown && (location.state as { openPushed?: boolean } | null)?.openPushed) {
      // Back once the panel has closed and handed the focus back, so the step does not land while focus is still inside it.
      // A Back to an address with a #message- fragment lets the browser put focus on that message: the control closing gave it to keeps it.
      // Opened again, or moved on, before then (a click on the same row a moment later): the person's newer step stands and no Back is taken.
      const entry = (window.history.state as { key?: string } | null)?.key;
      setClosingBack(true);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (now.current.detailsOpen || (window.history.state as { key?: string } | null)?.key !== entry) { setClosingBack(false); return; }
        const kept = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
        const after = () => requestAnimationFrame(() => { if (kept?.isConnected && document.activeElement !== kept) kept.focus({ preventScroll: true }); });
        window.addEventListener('popstate', after, { once: true });
        navigate(-1);
      }));
      return;
    }
    if (params.has('open') && !ownedShown) {
      params.delete('open');
      const search = params.toString();
      // `opened`: the place keeps the focus where closing gave it (the object's card), and does not take this for an arrival.
      const kept = location.state && typeof location.state === 'object' ? location.state : {};
      navigate({ pathname: location.pathname, search: search ? `?${search}` : '', hash: location.hash }, { replace: true, defaultShouldRevalidate: false, state: { ...kept, opened: true } });
    }
  };
  useLayoutEffect(() => { closeRef.current = closePanel; });
  // A task whose creation was undone from its toast, or a proposal withdrawn from its toast (#1424 L), leaves the panel that shows it (audit 3274a05 P3 4).
  useEffect(() => {
    const onUndone = (event: Event) => {
      const detail = (event as CustomEvent<{ workId?: string; decisionId?: string }>).detail ?? {};
      const kind = detail.decisionId ? 'decision' : 'work';
      const id = detail.decisionId ?? detail.workId;
      const shown = now.current;
      if (shown.detailsOpen && typeof shown.detailsView === 'object' && shown.detailsView.kind === kind && 'id' in shown.detailsView && shown.detailsView.id === id) closeRef.current();
    };
    window.addEventListener(WORK_CREATION_UNDONE_EVENT, onUndone);
    return () => window.removeEventListener(WORK_CREATION_UNDONE_EVENT, onUndone);
  }, []);
  // Esc (F-026 §4 "Where focus goes"): with a panel open it closes the panel wherever focus is, unless a window or a menu is open or the focused
  // control used Esc first (a title being edited, the `@` list); with none, Esc in a composer leaves it for the newest message, keeping the
  // draft, so the single keys work from there (persona round 27, P2 6 and 7). Esc inside the panel is the panel's own.
  // A thread's panel that is still opening is a panel shown too (`threadOpening`, below): Esc cancels it as its close control does.
  const panelShownRef = useRef(false);
  const cancelRef = useRef<(() => void) | null>(null);
  // A question an Inbox item opened in a place with no panel of its own (a direct message, `openThread`): Esc goes Back to the Inbox with its
  // open item, as closing a thread the Inbox opened does (F-026 §4, personas-34 P2 1). Words written in its field stay: Esc leaves the field
  // first, keeping them, and the next Esc goes back.
  const inboxBackRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const arrived = location.state as { openThread?: boolean; openPushed?: boolean } | null;
    inboxBackRef.current = arrived?.openThread && arrived.openPushed ? () => navigate(-1) : null;
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"], [role="menu"], [role="listbox"], #details')) return;
      // A window, a calendar or a menu that is open takes Esc first, wherever focus is while it opens.
      if (windowOrMenuOpen()) return;
      // A field other than a composer keeps its Escape while it holds something (a search being typed) or writes a page; an empty one
      // ("Search tasks" with nothing in it) does not stop Esc from closing the panel (audit 3274a05 P3 1).
      const field = target instanceof HTMLTextAreaElement && target.closest('.composer, .composer__box') ? target : null;
      const other = field ? null : target?.closest<HTMLElement>('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
      if (other && (other.isContentEditable || other instanceof HTMLSelectElement || ((other instanceof HTMLInputElement || other instanceof HTMLTextAreaElement) && other.value !== ''))) return;
      if (other && !panelShownRef.current) return;
      if (panelShownRef.current) { event.preventDefault(); (cancelRef.current ?? closeRef.current)(); return; }
      const inboxBack = inboxBackRef.current;
      if (inboxBack && !other && (!field || field.value === '')) { event.preventDefault(); inboxBack(); return; }
      if (!field) return;
      event.preventDefault();
      leaveComposer(field);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  // A thread that a press opens beside the conversation (#863 rule 2): the route's reads take a moment, and the panel is its own screen, so it is up
  // from the frame of the press with the thread's loading rows, and takes the thread in its place when the view's own panel arrives. The loading
  // state outlasts the navigation until that panel is showing (or a moment after it has ended without it), so the panel never closes between.
  const threadTarget = navigation.state === 'loading' && navigation.location ? THREAD_ROUTE.exec(navigation.location.pathname)?.[2] ?? null : null;
  const pendingThread = useSwitching(threadTarget, ownedShown?.key.startsWith('thread:') ? ownedShown.key.slice('thread:'.length) : '');
  const threadOpening = pendingThread && !switching ? pendingThread : null;
  // The thread whose rows the panel last showed while nothing else was open: a cancelled opening leaves with them, over its 120 ms exit, not with whatever
  // the closed panel would show (the space's Overview). Something else taking the panel forgets it.
  const [rowsFor, setRowsFor] = useState<string | null>(null);
  if (threadOpening && rowsFor !== threadOpening) setRowsFor(threadOpening);
  else if (detailsOpen && !threadOpening && rowsFor !== null) setRowsFor(null);
  const opening = threadOpening ?? (detailsOpen ? null : rowsFor);
  // The phone's sheet opens at the height its entry was left at when the thread is one that is returned to (#592), as the thread's own panel will:
  // from the pending navigation's entry while it is out, from the arrival's once it has committed (`sheetStart`).
  const threadSheet = threadOpening && navigation.location ? recall<unknown>('sheet', arrivalEntry(navigation.location, NavigationType.Push) ?? entryOf(navigation.location)) : undefined;
  // The thread's composer that the press was arriving at will not come: keys are shortcuts again (`stopAwaitingField`).
  const cancelThread = () => { stopAwaitingField(); void navigate(`${location.pathname}${location.search}${location.hash}`, { replace: true, defaultShouldRevalidate: false, state: location.state }); };
  // Esc with a panel open closes it wherever focus is (F-026 §4), the thread's loading panel included: since a press arriving at the thread's
  // composer leaves the focus outside the panel (round 28), its own Esc no longer saw the key, and the opening could not be cancelled.
  const panelShown = (detailsOpen || !!threadOpening) && panelMode !== 'sheet';
  const sheetContent = useAfterFirstFrames(detailsOpen && panelMode === 'sheet') || panelMode !== 'sheet';
  useEffect(() => { panelShownRef.current = panelShown; });
  useLayoutEffect(() => { cancelRef.current = threadOpening ? cancelThread : null; });
  const dmId = location.pathname.match(/^\/dm\/([^/]+)/)?.[1];
  const activeAgent = agents.find((agent) => agent.id === location.pathname.match(/^\/agents\/([^/]+)/)?.[1]);
  const activeDm = directMessages.find((dm) => dm.id === dmId);
  // Mute and Unmute in a place's ⋯ menu (#1249): the same mutes as Settings and the sidebar's mark.
  const spaceMute = useMuteRow('project', activeProject?.id);
  const dmMute = useMuteRow('dm', activeDm?.id);
  const placeMute = spaceMute ?? dmMute;
  // The pinned messages of the place shown (C-74, #1615): one list for the header's count, the messages' lines, the ⋯ menus and the panel. A 1:1
  // whose other person left takes no new messages, so its list is read only.
  const pinPlace = useMemo<PinPlace | null>(() => activeProject ? { type: 'project', id: activeProject.id } : activeDm ? { type: 'dm', id: activeDm.id }
    : activeAgent ? { type: 'agent', id: activeAgent.id } : null, [activeProject?.id, activeDm?.id, activeAgent?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const pins = usePinList(pinPlace, me.user.id, !activeDm || activeDm.kind !== 'pair' || activeDm.participantIds.length >= 2);
  const pinCount = pins.items?.length ?? 0;
  const openPins = () => shell.openDetails({ kind: 'pins' });
  const pinsOpen = typeof detailsView === 'object' && detailsView.kind === 'pins' && detailsOpen;
  const matches = useMatches();
  const notFound = matches.some((match) => (match.handle as { notFound?: boolean } | undefined)?.notFound === true);
  // A space that waits to be unlocked: the address of its row, or any place of it that turned into the locked panel (F-030, #655).
  const lockedId = location.pathname.match(/^\/spaces\/([^/]+)/)?.[1] ?? lockedPlaceId;
  const lockedSpace = lockedId ? [...workspaces, ...lockedWorkspaces].find((space) => space.id === lockedId) : undefined;
  const lockedHere = !!lockedId && lockedSpace?.encryption?.state === 'locked';
  const notAvailable = useNotAvailableShown();
  // An encrypted space has a small lock after its name in its header, locked or not (F-026 §4, as the locked space is drawn).
  const encryptedHere = lockedHere || (!!activeProject?.workspaceId && workspaces.some((space) => space.id === activeProject.workspaceId && !!space.encryption));
  const encryptedMark = encryptedHere ? <Icon name="lock" size={14} label={t('shell.header.encrypted')} className="title-lock" data-encrypted-mark="" /> : null;
  // A locked space keeps its header (F-026 §7 Spaces): its name and lock, the views inactive, its people as faces and ⋯, no Call.
  const lockedPeople = useLockedPeople(lockedHere ? lockedSpace.id : null);
  // A place has a name and, when it is locked, one line saying so. No place carries a subtitle that describes it or its audience
  // (#871): the audience of a space is the default and is not said, and a direct message is named by its people.
  const place = lockedHere
    ? { crumb: null, title: lockedSpace.name, noDetails: true }
    : location.pathname === '/projects'
    ? { crumb: null, title: t('shell.header.spaces'), noDetails: true }
    // One header for the whole of Settings, whatever page is open in it (F-026 §4, #1362).
    : /^\/settings(\/(appearance|account|company|notifications|agents|ai-connections|shortcuts)(\/.*)?)?$/.test(location.pathname)
    ? { crumb: null, title: t('shell.header.settings'), noDetails: true }
    : activeAgent
    ? { crumb: null, title: activeAgent.name, noDetails: true }
    : activeProject
    // A space has no panel of its own (#1419): a place panel left open from a direct message closes here, never an empty "People and privacy".
    ? { crumb: null, title: activeProject.name, noDetails: true }
    : where === 'inbox'
      ? location.pathname.startsWith('/settings/')
        ? { crumb: null, title: t('shell.header.notificationSettings'), noDetails: true }
        // The count beside the title says what the Inbox holds ("Inbox 5", a quiet number and never a pill, README §2 and §7, #1367).
        : { crumb: null, title: t('shell.header.inbox'), count: location.pathname === '/inbox' ? inboxUnread : 0, noDetails: true }
    : where === 'dm'
      ? activeDm
        // A pair is named by the other person. A group names its people beneath its title, since the title may be a topic (#871).
        // While AI is off (C-73) the line under the title says so and who turned it off: "AI off · turned off by Marek".
        ? { crumb: null, title: activeDm.title, ...(activeDm.kind === 'group' || activeDm.aiOff.length
          ? { topic: [activeDm.kind === 'group' ? activeDm.audience : '', aiOffLine(activeDm.aiOff, me.user.id)].filter(Boolean).join(' · ') } : {}) }
        : dmId === 'new'
          ? { crumb: null, title: t('shell.header.newMessage'), noDetails: true }
          : { crumb: null, title: t('shell.header.messages'), noDetails: true }
      // Pages reached from Home name themselves (#763 NV-1); only `/` is Home. My tasks span every space, so no single
      // space is named above them (#190).
      : location.pathname === '/tasks'
        ? { crumb: null, title: t('shell.header.myTasks'), noDetails: true }
      : notFound
        ? { crumb: null, title: t('shell.header.notFound'), noDetails: true }
      // A header names the place or nothing (#1371): a page of the Wiki, an agent that is not there and a space that did not open are never "Home".
      : /^\/materials\//.test(location.pathname)
        // A saved source by its id alone, for the moment before it goes to its place in its space (its header names the space and has its tabs).
        ? { crumb: null, title: t('shell.header.wiki'), noDetails: true }
      : /^\/agents\//.test(location.pathname)
        ? { crumb: null, title: t('shell.header.messages'), noDetails: true }
      : /^\/projects\/[^/]+/.test(location.pathname)
        ? { crumb: null, title: t('shell.header.spaces'), noDetails: true }
      : { crumb: location.pathname === '/' ? workspace?.name ?? null : null, title: t('shell.header.home'), noDetails: true };
  // A place without its own Details (Inbox, the DM list) never keeps the generic panel open.
  if ('noDetails' in place && detailsOpen && detailsView === 'place') setDetailsOpen(false);
  const placeCount = 'count' in place && place.count ? <span className="top__n">{place.count}<span className="ui-vh">{t('shell.header.needYou', { count: place.count })}</span></span> : null;

  // The computer's header is one row (F-026 §4): the name, the place's views as underline tabs,
  // then what needs you, the people and agents, and More.
  // ⌘K's "Recent" lists the places the person opened on this device (F-026 E02): a project's view, a direct message, the
  // Inbox, Home. A project or conversation this account cannot open (the not-found page) is not remembered.
  const openable = projectId ? !!activeProject : dmId && dmId !== 'new' ? !!activeDm : true;
  // A Wiki page is remembered with its own title, read from the doc the reader loaded (its current title, for any version).
  const shownDoc = (matches[matches.length - 1]?.loaderData as { doc?: { title?: unknown } } | undefined)?.doc;
  const docTitle = typeof shownDoc?.title === 'string' && shownDoc.title.trim() ? shownDoc.title : undefined;
  useEffect(() => {
    const opened = placeOfPath(location.pathname);
    if (!opened || !openable) return;
    rememberPlace(me.user.id, opened.key.endsWith(':docs') && docTitle && /\/docs\/[^/]+$/.test(opened.path) ? { ...opened, title: docTitle } : opened);
    // The space last worked in is where Create goes when it opens outside any space (#1438 point 6).
    const spaceId = /^project:([^:]+):/.exec(opened.key)?.[1];
    if (spaceId) rememberSpace(me.user.id, spaceId);
  }, [location.pathname, openable, me.user.id, docTitle]);
  const rowViews = phone ? null
    : activeProject && projectViews ? { items: projectViews, label: t('shell.header.spaceViews'), inactive: false }
      : lockedHere ? { items: lockedViews(t), label: t('shell.header.spaceViews'), inactive: true }
      : null;
  const heading = typeof detailsView === 'object' && detailsView.kind === 'pins' ? { title: t('shell.header.pinnedCount', { count: pinCount }), close: t('shell.header.closePinned') } : panelHeading(t, detailsView);
  // The Inbox's and the Spaces list's one bulk action (#1250): everything unread is read; what needs an action stays in the Inbox. It is on every Inbox address
  // (an open item and a missing one too), so the header's ⋯ never comes and goes (#1376).
  const offersBulkRead = (where === 'inbox' && /^\/inbox(\/|$)/.test(location.pathname)) || location.pathname === '/projects';
  const bulkRead: MoreItem[] = offersBulkRead ? [{ label: t('shell.nav.markAllRead'), icon: 'check', run: markAllRead }] : [];
  const moreItems: MoreItem[] = [
    ...bulkRead,
    // A header with no room for them (Spokój rule 3) moves the people and Call here; the views stay in the row. The people go first,
    // where the name would otherwise be cut under its 220 px slot (#1375).
    ...(project?.people ? [{ label: t('shell.header.people'), icon: 'people' as const, run: openAudience, narrow: 'people' as const }] : []),
    // The header's pin button moves here with the people (C-74).
    ...(activeProject && pinCount ? [{ label: t('shell.nav.pinned'), icon: 'pin' as const, run: openPins, narrow: 'people' as const, count: pinCount }] : []),
    ...(activeProject ? [{ label: t('shell.header.call'), node: <LiveEntry variant="more" /> }, { label: t('shell.header.liveNow'), node: <LiveNowRows /> }] : []),
    ...(activeProject && projectId ? [{ label: t('shell.header.settings'), icon: 'gear' as const, run: () => void navigate(`/projects/${projectId}/settings`) }] : []),
    ...(placeMute ? [{ label: placeMute.label, icon: placeMute.icon, hint: placeMute.hint, run: placeMute.run }] : []),
    // An agent's chat keeps its Settings in ⋯ on the computer as on the phone (#1419 item 14): the header names it once.
    ...(activeAgent ? [{ label: t('shell.header.settings'), icon: 'gear' as const, run: () => void navigate(`/settings/agents/${activeAgent.id}`) }] : []),
    // Only a direct message has a panel of its own; a space's people, AI and GitHub are in its settings (#1419).
    ...(activeDm ? [{ label: t('shell.header.peopleAndPrivacy'), icon: 'people' as const, run: () => shell.openDetails('place') }] : []),
    // No sidebar row: the sidebar folds with its own control and `[`, and the rail and the navigation button open it (README §4, #1376).
  ];
  // The same conditions as the rows above: My tasks, an agent's chat and Settings have none, and then no ⋯ is shown (#1424).
  const hasMoreRows = offersBulkRead || !!project?.people || !!activeProject || !!placeMute || !('noDetails' in place);

  // The phone's header (F-026 §4 Phone): inside a space the title row is Back, the space's plain title (two lines at most) with who is here
  // beneath it, and More, with Join between them while a call is live (#1239); Search and Call are the first rows of More. The views are
  // the underline tabs in the row under it (#873). The dock owns Search wherever it is present.
  // An entry behind this one in the tab's history that Flux made (the router's index), not merely a non-initial key: opening
  // a `?open=` link replaces the first entry, so its key changes while there is still nothing of Flux behind it (#763 P2-2).
  const inAppBehind = () => { const index = (window.history.state as { idx?: unknown } | null)?.idx; return typeof index === 'number' && index > 0; };
  const goBack = (fallback: string) => { if (inAppBehind()) void navigate(-1); else void navigate(fallback); };
  // CW-11: Back follows the way the person came (#341 AC-4), one place at a time: entries that only opened or changed a
  // sheet on the same page (`?open=…`, a #message) are stepped over together, so Back never walks through old sheets.
  const steps = useRef<{ key: string; path: string }[]>([]);
  useEffect(() => {
    const entry = { key: location.key, path: location.pathname };
    const at = steps.current.findIndex((item) => item.key === location.key);
    if (at >= 0) steps.current = steps.current.slice(0, at + 1);
    else if (navType === 'REPLACE' && steps.current.length) steps.current = [...steps.current.slice(0, -1), entry];
    // A step back or forward to an entry this tab never recorded: start again from here.
    else if (navType === 'POP') steps.current = [entry];
    else steps.current = [...steps.current, entry].slice(-50);
  }, [location.key, location.pathname, navType]);
  const goBackAPlace = (fallback: string) => {
    const entries = steps.current;
    const here = entries.length - 1;
    let to = here - 1;
    while (to >= 0 && entries[to]!.path === location.pathname) to--;
    // Land on that page as it first opened, not on a sheet it showed later.
    while (to > 0 && entries[to - 1]!.path === entries[to]!.path) to--;
    if (to >= 0 && inAppBehind()) void navigate(to - here);
    else goBack(fallback);
  };
  // An opened reference leads back to where it was followed from, in the place of the generic back (#592).
  const phoneBack = (fallback: string) => routeOrigin ? <RouteOriginBack origin={routeOrigin} className="origin-back--phone" /> : <PhoneBack onBack={() => goBack(fallback)} />;
  const searchButton = <IconButton icon="search" label={t('shell.header.search')} size={24} className="phead__round" onClick={shell.openSearch} />;
  /** "5 people": agents are not members and are not counted (#1424). */
  const peopleLine = (people: ProjectPerson[] | null) => {
    if (!people) return '';
    const humans = people.filter((person) => person.kind === 'human').length;
    return `${humans} ${humans === 1 ? 'person' : 'people'}`;
  };
  // The phone's More holds the space's Search and Call (Join, while a call is live, which the header also shows from 360 px wide), its Settings
  // and Mute: a space has no panel of its own (#873, #1239, #1419).
  // Pinned N is the second row, after Search, while something is pinned (C-74).
  const pinnedRow: MoreItem[] = pinCount ? [{ label: t('shell.nav.pinned'), icon: 'pin', run: openPins, count: pinCount }] : [];
  const phoneMoreItems: MoreItem[] = projectId ? [
    { label: t('shell.header.search'), icon: 'search', run: shell.openSearch },
    ...pinnedRow,
    ...(activeProject ? [{ label: t('shell.header.call'), node: <LiveEntry variant="more" /> }, { label: t('shell.header.liveNow'), node: <LiveNowRows /> }] : []),
    { label: t('shell.header.settings'), icon: 'gear', run: () => void navigate(`/projects/${projectId}/settings`) },
    ...(spaceMute ? [{ label: spaceMute.label, icon: spaceMute.icon, hint: spaceMute.hint, run: spaceMute.run }] : []),
  ] : [];
  // A direct message's More holds what a space's does that applies to it: Search first, Mute and People and privacy (#1374). It has no calls (#1419).
  const phoneDmItems: MoreItem[] = activeDm ? [
    { label: t('shell.header.search'), icon: 'search', run: shell.openSearch },
    ...pinnedRow,
    ...(dmMute ? [{ label: dmMute.label, icon: dmMute.icon, hint: dmMute.hint, run: dmMute.run }] : []),
    { label: t('shell.header.peopleAndPrivacy'), icon: 'people', run: () => shell.openDetails('place') },
  ] : [];
  const mainPlace = ['/projects', '/inbox', '/dm', '/settings'].includes(location.pathname) || /^\/inbox\//.test(location.pathname);
  const homePage = /^\/(tasks|docs)(\/|$)/.test(location.pathname);
  const backOnly = settingsPage || dmId === 'new' || homePage;
  const spaceHeader = !!activeProject && !!projectViews && !backOnly;
  const phoneHeader = (
    <header className={`phead${mainPlace ? ' phead--large' : ''}${spaceHeader || lockedHere ? ' phead--space' : activeDm ? ' phead--space phead--dm' : ''}${activeAgent ? ' phead--agent' : ''}`}>
      {backOnly ? (
        <>{phoneBack(settingsPage ? settingsParent : homePage ? '/' : '/projects')}
          <div className="phead__id"><div className="phead__title"><h1>{place.title}</h1>{'topic' in place && place.topic ? <p className="phead__sub">{place.topic}</p> : null}</div></div></>
      ) : activeProject && projectViews ? (
        // The title is the title, not a menu: the views are the same underline tabs as on every width, in the row under it (#873).
        <>{routeOrigin ? phoneBack('/projects') : <PhoneBack onBack={() => goBackAPlace('/projects')} />}
          <div className="phead__id"><div className="phead__title">
            {encryptedMark ? <div className="phead__titlerow"><h1 title={place.title}>{place.title}</h1>{encryptedMark}</div> : <h1 title={place.title}>{place.title}</h1>}
            <p className="phead__sub">{peopleLine(project?.people ?? null)}{onWiki ? <span className="phead__meta-slot" ref={setMetadataSlot} /> : null}</p>
          </div></div></>
      ) : activeDm ? (
        // A direct message's title row is a space's (#1239, #1374): Back, the name, Join while a call is live, and More with Search and Call first.
        <>{phoneBack('/projects')}
          <div className="phead__id"><div className="phead__title">
            <h1 title={activeDm.title}>{activeDm.title}</h1>
            <p className="phead__sub">{activeDm.aiOff.length ? aiOffLine(activeDm.aiOff, me.user.id) : activeDm.kind === 'group' ? t('shell.header.messagesWith', { audience: activeDm.audience }) : t('shell.header.messages')}</p>
          </div></div></>
      ) : activeAgent ? (
        // An agent's chat is a normal conversation (F-026 §7 Agents and AI, drawn in phone-assistant, #1356): Back, its face and name,
        // and the line that says only its owner talks to it. Its Settings are in ⋯, where a space keeps its own.
        <>{phoneBack('/projects')}
          <div className="phead__id">
            <Kreska size={32} hue={activeAgent.colour} />
            <div className="phead__title"><h1 title={activeAgent.name}>{activeAgent.name}</h1><p className="phead__sub">{t('shell.header.yourAgent')}</p></div>
          </div></>
      ) : location.pathname === '/' ? (
        <div className="phead__id">
          <PhoneHomeLead />
          <div className="phead__title"><h1><span className="ui-vh">{t('shell.header.home')}</span><span className="phead__word" aria-hidden="true">{WORDMARK}</span></h1></div>
        </div>
      ) : (
        // A locked space keeps its header on the phone (F-026 §4, §7): Back, its name and lock, and the views inactive in the row under it. An
        // installed app has no browser Back (LK-2), so the sidebar row's page (/spaces/:id) leads back to Spaces and a deep link to Home.
        <>{routeOrigin ? <RouteOriginBack origin={routeOrigin} className="origin-back--phone" />
            : lockedHere ? <PhoneBack onBack={() => goBack(location.pathname.startsWith('/spaces/') ? '/projects' : '/')} /> : null}
          <div className="phead__id"><div className="phead__title">{encryptedMark ? <div className="phead__titlerow"><h1>{place.title}</h1>{encryptedMark}</div> : placeCount ? <div className="phead__titlerow"><h1>{place.title}</h1>{placeCount}</div> : <h1>{place.title}</h1>}{'topic' in place && place.topic ? <p className="phead__sub">{place.topic}</p> : null}</div></div></>
      )}
      <div className="phead__right">
        <span className="top__actions" ref={setActionSlot} />
        {activeProject && /^\/projects\/[^/]+(\/conversations\/|\/?$)/.test(location.pathname) ? <ProjectAgentStop projectId={activeProject.id} /> : null}
        {/* A space's header keeps only Join here, while a call is live (the CSS hides the rest of the entry); Search and Call are in More (#1239).
            A direct message's header has no Join: it has no calls (#1374, #1419). A space's settings keep Call and Search icons; Call is dimmed where it is unavailable. */}
        {spaceHeader ? <LiveEntry /> : activeProject ? <><LiveEntry />{searchButton}</> : null}
        {activeProject && projectId && !backOnly ? <MoreMenu items={phoneMoreItems} className="phead__round" size={24} cue={(id, buttonId) => <LiveCue id={id} buttonId={buttonId} />} /> : null}
        {activeDm ? <MoreMenu items={phoneDmItems} className="phead__round" size={24} /> : null}
        {bulkRead.length && !activeProject && !activeDm ? <MoreMenu items={bulkRead} className="phead__round" size={24} /> : null}
        {activeAgent ? <MoreMenu items={[...pinnedRow, { label: t('shell.header.settings'), icon: 'gear', run: () => void navigate(`/settings/agents/${activeAgent.id}`) }]} className="phead__round" size={24} /> : null}
        {!backOnly && !activeProject && !activeDm && !activeAgent && !lockedHere && location.pathname !== '/settings' ? <PhoneAvatar id={me.user.id} name={me.user.name} /> : null}
      </div>
      {spaceHeader && projectViews ? <Tabs className="phead__views" label={t('shell.header.spaceViews')} items={projectViews} replace /> : null}
      {lockedHere ? <Tabs className="phead__views" label={t('shell.header.spaceViews')} items={lockedViews(t)} inactive /> : null}
    </header>
  );

  return (
    <ShellContext.Provider value={shell}><ShellPanelContext.Provider value={panelStore}>
    <PinsScope value={pins}>
    {/* One live session per tab, above the routes, so navigation keeps it (#62). */}
    <LiveProvider meId={me.user.id}>
    <OwnWorkingAgentsProvider>
    <div className={`app${phone && !detailsOpen && !lockedHere && phoneCreate ? ' app--fab' : ''}`} ref={appRef}>
      <a className="ui-skip" href="#content">{t('shell.header.skip')}</a>
      {phone ? null : navDrawer ? (
        <Drawer open={navOpen && navDrawer} onClose={() => setNavOpen(false)} labelledBy={drawerTitleId} id="nav-drawer" className="nav-drawer">
          <Sidebar {...sidebarProps} onClose={() => setNavOpen(false)} titleId={drawerTitleId} />
        </Drawer>
      ) : (
        // Tablet (Spokój): the sidebar is the 64 px rail (its width is set in CSS); its expand control opens the sidebar as a drawer.
        <aside className={`app__side${railed || autoRail ? ' app__side--rail' : ''}`} aria-label={t('shell.header.sidebar')} ref={sideRef}>
          {/* Folding to the rail and unfolding take a short size change; the control used keeps focus (#720). */}
          <SizeSwap id={railed || autoRail ? 'rail' : 'full'} host={sideRef} dress="app__side" keep=".side__toggle" widths={SIDE_WIDTHS} still={tablet}>
            <Sidebar {...sidebarProps} collapsed={railed || drawerSide} onToggleCollapsed={drawerSide ? () => setNavOpen(true) : toggleRail} />
          </SizeSwap>
        </aside>
      )}
      {!phone && !navDrawer && drawerSide ? (
        <Drawer open={navOpen} onClose={() => setNavOpen(false)} labelledBy={drawerTitleId} id="nav-drawer" className="nav-drawer">
          <Sidebar {...sidebarProps} onClose={() => setNavOpen(false)} titleId={drawerTitleId} />
        </Drawer>
      ) : null}

      <div className="app__main">
        {phone ? phoneHeader : (
        <header className={`top${activeProject || lockedHere ? ' top--project' : ''} top--row${homeRoot && !navDrawer ? ' top--bare' : ''}`}>
          {navDrawer ? (
            <IconButton icon="menu" label={t('shell.header.openNavigation')} size={18} aria-expanded={navOpen} aria-controls={navOpen ? 'nav-drawer' : undefined}
              aria-haspopup="dialog" data-tip-align="start" onClick={() => { setDetailsOpen(false); setNavOpen(true); }} className="top__menu" />
          ) : null}
          {routeOrigin ? <RouteOriginBack origin={routeOrigin} className="origin-back--header" /> : null}
          <div className="top__title">
            {place.crumb && !activeProject ? <><span className="top__crumb">{place.crumb}</span><span className="top__slash" aria-hidden="true">/</span></> : null}
            {activeAgent ? <Kreska size={24} hue={activeAgent.colour} /> : null}
            <h1 title={place.title}>{place.title}</h1>
            {placeCount}
            {encryptedMark}
            {'topic' in place && place.topic ? <span className="top__topic">{place.topic}</span> : null}
          </div>
          {rowViews ? <Tabs className="top__views" label={rowViews.label} items={rowViews.items} inactive={rowViews.inactive} replace /> : null}
          <div className="top__right">
            {/* A view can put one quiet action here (a DM's Select, #96). */}
            <span className="top__actions" ref={setActionSlot} />
            {/* The pinned messages (C-74): a fixed slot before the faces, empty while nothing is pinned, so nothing moves. */}
            {pinPlace ? <span className="top__pins-slot">{pinCount ? <Button variant="quiet" icon="pin" className="top__pins" aria-label={t('shell.header.pinnedMessagesCount', { count: pinCount })} data-tip={t('shell.header.pinnedMessages')}
              aria-expanded={pinsOpen} onClick={() => (pinsOpen ? closePanel() : openPins())}>{pinCount}</Button> : null}</span> : null}
            {project?.people ? <HeaderFaces people={project.people} meId={me.user.id} audience={audience} projectId={projectId} onOpen={openAudience} />
              : lockedHere && lockedPeople ? <HeaderFaces people={lockedPeople} meId={me.user.id} audience={audienceLine(lockedPeople, me.user.id)} onOpen={() => shell.openDetails({ kind: 'people', workspaceId: lockedSpace.id })} /> : null}
            {activeProject ? <LiveEntry /> : null}
            {/* ⋯ is there only where it has rows: My tasks and an agent's chat have none, so no empty menu opens (#1424). */}
            {hasMoreRows ? <MoreMenu items={moreItems} cue={activeProject ? (id, buttonId) => <LiveCue id={id} buttonId={buttonId} /> : undefined} /> : null}
          </div>
        </header>
        )}
        <DeferredLiveBar />
        {/* The conversation and its one panel share a row under the one header (Spokój, F-026 layout per screen). */}
        <div className="app__body">
          {/* A thread's own panel is its loading state, with its own cancel: a row across the top would lie over the panel's head. */}
          {threadOpening ? null : <RouteProgress />}
          <BusyNotice />
          <OfflineNotice />
          {/* The one main landmark, the skip link's target (#763 AX-1): a view's own header is then not a second banner. */}
          <main className={`app__pane${switching ? ' is-switching' : ''}`} id="content" ref={paneRef} tabIndex={-1} data-sheet={panelMode === 'sheet' && detailsOpen ? '' : undefined}>
            <ViewFade id={switching ?? routeView(location.pathname)} host={paneRef} skip=".deferred-surface--stage, .lv-stage, .lv-prev">
              <CompanyPage />
              {switching ? <PendingView view={switching} name={switchingName} userId={me.user.id} /> : null}
              <DeferredLiveStage />
              <DeferredCallPreview />
            </ViewFade>
          </main>
          <SidePanel open={detailsOpen || !!threadOpening} onClose={opening ? cancelThread : closePanel} title={opening ? t('shell.header.replies') : ownedShown ? ownedShown.label : heading.title} closeLabel={opening ? t('shell.header.cancelThread') : ownedShown ? ownedShown.closeLabel : heading.close} chip={opening ? t('shell.header.thread') : objectChip} id="details" backLayer={!opening && !ownedShown && !new URLSearchParams(location.search).has('open') && !addressPending} back={opening ? undefined : back} startFull={opening ? typeof threadSheet === 'boolean' ? threadSheet : sheetStart ?? false : sheetStart ?? ownedShown?.startFull} onHeight={(full) => keepPlace('sheet', full)}
            contentKey={opening ? `owned:thread:${opening}` : ownedShown ? `owned:${ownedShown.key}` : typeof detailsView === 'object' ? JSON.stringify(detailsView) : detailsView}
            context={opening ? undefined : phone && typeof detailsView === 'object' && detailsView.kind === 'overview' ? <OverviewContext /> : undefined}
            focusBack={() => objectControl(now.current.detailsView)}>
            {opening ? <ThreadOpening /> : null}
            {opening && !detailsOpen ? null : isOwned(detailsView) ? <div className="ui-panel__slot" ref={setPanelSlot} />
              // The phone's sheet starts to move from the frame after the press with the object's skeleton (its title when the card gave it), and
              // the object mounts once it moves (#1689): a task's panel is large, and mounting it in that frame held the sheet back.
              : !sheetContent ? <DetailsSkeleton title={typeof detailsView === 'object' && detailsView.kind === 'work' && 'title' in detailsView ? detailsView.title : undefined} />
              : <DeferredDetails view={detailsView} dm={activeDm ? { id: activeDm.id, kind: activeDm.kind, title: activeDm.title, me: me.user.name, meId: me.user.id, people: activeDm.people, peopleIds: activeDm.peopleIds, audience: activeDm.audience, aiOff: activeDm.aiOff, workspaceId: activeDm.workspaceId } : null} onBack={() => { if (activeDm) setDetailsView('place'); else closePanel(); }} />}
          </SidePanel>
        </div>
        {/* A locked space's place keeps the tab bar on the phone (LK-2), and offers no "+" there. */}
        {phone && !detailsOpen && (lockedHere || notAvailable || !phoneHidesDock(location.pathname) || phoneCreate) ? (
          <PhoneDock places={places} onSearch={shell.openSearch} onCreate={() => shell.openCreate()} create={!lockedHere && !notAvailable && !!workspace && phoneCreate} capsule={lockedHere || notAvailable || !phoneHidesDock(location.pathname)} />
        ) : null}
      </div>

      {/* + Create is the one action of every view: its code comes when idle and on the first press, so it is here before a click ends (#1428). */}
      {connectAi ? <Suspense fallback={null}><ConnectAiDialog onClose={() => setConnectAi(false)} /></Suspense> : null}
      <DeferredCreateHost request={create} onClose={() => setCreate(null)} onTask={(projectId) => { keptSpace.current = { projectId, path: pathNow.current }; rememberSpace(me.user.id, projectId); }} />
      {/* Someone wrote, mentioned, assigned or called while you are elsewhere: one card, apart from the Undo toasts (#1243). */}
      <DeferredNotices identity={me.user.id} meName={me.user.name} placeName={(id) => projects.find((project) => project.id === id)?.name ?? null} />
      <DeferredJumpTo open={jumpOpen} onClose={() => setJumpOpen(false)} userId={me.user.id} />
    </div>
    </OwnWorkingAgentsProvider>
    </LiveProvider>
    </PinsScope>
    </ShellPanelContext.Provider></ShellContext.Provider>
  );
}
