import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router';
import type { LivePresentation, LivePresentationRef, LiveSession, ProjectPerson } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';
import { streamLive, useStreamEvents } from '../api/stream';
import { MEDIA, useMediaQuery, useToast } from '../ui';
import { announceInboxChange } from '../notifications/api';
import { listProjectPeople } from '../project/data';
import { anchorLabel, anchorPath, sameContext, resolveFragment, type LiveAnchor, type Presentable, type ResolvedFragment } from './anchors';
import {
  discoverSessions, followInSession, getSession, joinSession, leaveSession, linkInSession, listPresentations, liveCapability, pendingInvitations,
  presentInSession, replyToInvitation, startSession, stopShowingInSession, type LiveCapability,
} from './api';
import type { CallAudio } from './call-audio';
import type { CameraControl } from './camera';
import type { DeviceKind, LiveMediaConnection, MediaSnapshot, ScreenMode } from './media';
import type { PreviewSession } from './preview';
import { rememberStart } from './start-state';

/**
 * One live session per tab (#59 §2): it lives above the routes, so moving between the
 * conversation, a task and a doc keeps the same connection. Starting or joining
 * never asks for a device. Nothing here changes work: saved results stay in their objects.
 */

export type Phase = 'idle' | 'starting' | 'joining' | 'in' | 'rejoining' | 'ended';
export type CallMode = 'grid' | 'speaker';
const CALL_MODE_KEY = 'flux.live.callMode';
function storedCallMode(): CallMode {
  try { return localStorage.getItem(CALL_MODE_KEY) === 'speaker' ? 'speaker' : 'grid'; } catch { return 'grid'; }
}

export interface ShownFragment {
  presentation: LivePresentation;
  fragment: ResolvedFragment;
  /** Arrived after you joined (the latest earlier one is kept quietly). */
  fresh: boolean;
}

export interface PendingInvitation {
  invitationId: string;
  sessionId: string;
  projectId: string;
  inviterId: string;
  anchor: LiveAnchor;
}

/**
 * The preview before a call (#1706, C-86): every way into a call opens it first. Joining or starting happens only on its button; Cancel, Escape
 * and the header's Join pressed again close it and tell nobody anything. The anchor of a join may arrive a moment later (the place's title).
 */
export type PreviewRequest =
  | { kind: 'join'; session: LiveSession; anchor: LiveAnchor | null }
  | { kind: 'start'; anchor: LiveAnchor };

export interface LiveValue {
  capability: LiveCapability | 'loading';
  phase: Phase;
  session: LiveSession | null;
  anchor: LiveAnchor | null;
  /** A calm sentence about the last ending or failure. */
  notice: string | null;
  media: MediaSnapshot | null;
  /** Sound settings of the call (devices, volumes, the meter), once a connection exists (#1244). */
  audio: CallAudio | null;
  /** The camera's device and background (#1708), once a connection exists: the preview opens one. */
  camera: CameraControl | null;
  /** The preview before a call, while one is open (#1706), and its tracks once the media code has loaded. */
  preview: PreviewRequest | null;
  previewSession: PreviewSession | null;
  /** Join (or Start call) from the preview: the call starts only here. */
  confirmPreview(): Promise<void>;
  /** Close the preview: nothing was sent, and every capture stops. */
  cancelPreview(): void;
  quiet: boolean;
  following: string | null;
  shown: ShownFragment | null;
  invitation: PendingInvitation | null;
  /** Someone else has been in this call since you joined it (F-041): until then its starter reads "Nobody joined · Invite someone". */
  othersJoined: boolean;
  /** Names of the session project's people; "You" for yourself. */
  nameOf(userId: string): string;
  /** The person's own name, also for yourself (initials on faces). */
  fullName(userId: string): string;
  people: ProjectPerson[];
  meId: string;
  start(anchor: LiveAnchor): Promise<void>;
  join(session: LiveSession, anchor?: LiveAnchor): Promise<void>;
  leave(): Promise<void>;
  setDevice(kind: DeviceKind, on: boolean): Promise<void>;
  /** Sharp text or smooth motion for your screen; a screen being shared switches at once. */
  setScreenMode(mode: ScreenMode): Promise<void>;
  setQuiet(on: boolean): void;
  startAudio(): Promise<void>;
  present(item: Presentable): Promise<boolean>;
  /** Ends your Show for everyone in the call (C-79, #1661). */
  stopShowing(): Promise<void>;
  view(shown: ShownFragment): void;
  follow(userId: string | null): void;
  answerInvitation(choice: 'join' | 'later' | 'text'): Promise<void>;
  dismissNotice(): void;
  diagnostics: LiveMediaConnection['diagnostics'] | null;
  /**
   * The call view over the work area (C-87, #1707; `stage` in code): everyone in the call, and a shared screen big. Opened by the header's In call,
   * by View on a shared screen and by itself for a new share. `focus` is the screen key it shows; `auto`: opened by itself because someone started
   * sharing (F-041 point 8): no motion and no focus taken.
   */
  stage: { open: boolean; focus: string | null; auto?: boolean };
  /** Opens the call view; `focus`: a shared screen's key, which also puts it in Speaker so it is shown big. */
  openStage(focus?: string | null): void;
  closeStage(): void;
  /** Grid or Speaker; kept on this device. */
  callMode: CallMode;
  setCallMode(mode: CallMode): void;
  /** Whom you pinned in Speaker: a person's id or a screen's key. Only for you: nothing is sent or stored (C-87). */
  pinned: string | null;
  pin(key: string | null): void;
  /** On a phone a new shared screen is offered in a sheet instead of opening the stage (F-041): the screen, until viewed or put off. */
  screenOffer: { key: string; userId: string } | null;
  dismissScreenOffer(): void;
  /** Who stopped sharing a moment ago ("Nia stopped sharing"), for a few seconds. */
  screenStopped: string | null;
}

interface HereEntry { anchor: LiveAnchor | null; presentable: Presentable | null }
export interface Here { anchor: LiveAnchor | null; presentable: Presentable | null }

const LiveContext = createContext<LiveValue | null>(null);
interface HereRegistry { register(entry: HereEntry): number; update(id: number, entry: HereEntry): void; remove(id: number): void; here: Here }
const HereContext = createContext<HereRegistry>({ register: () => 0, update: () => undefined, remove: () => undefined, here: { anchor: null, presentable: null } });

const EMPTY_SNAPSHOT_SUBSCRIBE = () => () => undefined;
const nullSnapshot = () => null;

export function useLive(): LiveValue {
  const value = useContext(LiveContext);
  if (!value) throw new Error('useLive outside LiveProvider');
  return value;
}

/** Whether this server has a media server ('loading' until it is known, and outside the provider). */
export function useLiveCapability(): LiveCapability | 'loading' {
  return useContext(LiveContext)?.capability ?? 'loading';
}

/** The anchor and fragment of whatever the person is looking at now (the Details panel wins). */
export function useLiveHere(): Here {
  return useContext(HereContext).here;
}

/**
 * A view says where the person is (an anchor for a task's "Call") and what it could
 * show ("Show this"). It never publishes anything by itself: private navigation is private.
 */
export function useRegisterLiveHere(anchor: LiveAnchor | null, presentable: Presentable | null) {
  const { register, update, remove } = useContext(HereContext);
  // The keys capture the content; the objects are rebuilt on every render by callers. Another object is registered again, so what was opened
  // most recently wins; a move within the same one (the heading in view of a Wiki page, C-79) updates its entry where it is.
  const full = JSON.stringify([anchor, presentable]);
  const what = JSON.stringify([anchor, presentable ? { ...presentable, ref: placeless(presentable.ref) } : null]);
  const slot = useRef<number | null>(null);
  useEffect(() => {
    const [entryAnchor, entryPresentable] = JSON.parse(full) as [LiveAnchor | null, Presentable | null];
    const id = register({ anchor: entryAnchor, presentable: entryPresentable });
    slot.current = id;
    return () => { slot.current = null; remove(id); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [what, register, remove]);
  useEffect(() => {
    if (slot.current === null) return;
    const [entryAnchor, entryPresentable] = JSON.parse(full) as [LiveAnchor | null, Presentable | null];
    update(slot.current, { anchor: entryAnchor, presentable: entryPresentable });
  }, [full, update]);
}

/** A reference without its place in the object: the heading of a live Wiki page (C-79). */
function placeless(ref: LivePresentationRef): LivePresentationRef {
  if (ref.type !== 'material' || ref.section === undefined) return ref;
  return { ...ref, section: 0 };
}

/** The same Show: the same object, version and place. A live Wiki page is the page as it is now, whatever version it was loaded at. */
function sameRef(a: LivePresentationRef, b: LivePresentationRef) {
  const live = (ref: LivePresentationRef) => ref.type === 'material' && ref.section !== undefined;
  const key = (ref: LivePresentationRef) => JSON.stringify([ref.type, ref.id, live(ref) ? null : ref.version, ref.type === 'material' ? ref.section ?? null : null]);
  return key(a) === key(b);
}

/**
 * Where following has taken you (C-79): the address without an earlier version's part, so a view that tidies its own address there (an
 * earlier version that is now the page itself, a page's `#section`) is still the same place.
 */
function placeOf(pathname: string) {
  return pathname.replace(/\/versions\/\d+$/, '').replace(/(.)\/+$/, '$1');
}

function readable(error: unknown): string {
  if (error instanceof NetworkError) return 'Flux could not be reached. Your work is safe; try again in a moment.';
  if (error instanceof ApiError) {
    if (error.status === 404) return 'This call is no longer available to you.';
    if (error.status === 429) return 'Too many attempts. Wait a few seconds, then try again.';
    if (error.code === 'LIVE_SESSION_LIMIT')
      return 'This space already has as many calls as it allows. Join one that is running.';
    if (error.status === 503) return 'Calls are not working right now. Everything else is unaffected.';
    if (error.code === 'LIVE_SESSION_ENDED' || error.code === 'LIVE_SESSION_UNAVAILABLE') return 'This call has ended.';
    return error.message;
  }
  return 'The live connection failed. Your work is safe; try again.';
}

const REJOIN_DELAYS = [800, 2500, 6000];

/** Whether the person is typing now: a text field, the composer included, has focus. A stage opening by itself would cover it (F-041 point 8). */
function typingNow(): boolean {
  const field = document.activeElement;
  if (!(field instanceof HTMLElement)) return false;
  if (field.isContentEditable || field instanceof HTMLTextAreaElement) return true;
  return field instanceof HTMLInputElement && !/^(button|checkbox|radio|submit|reset|file|range|color|image)$/.test(field.type);
}

export function LiveProvider({ meId, children }: { meId: string; children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const [capability, setCapability] = useState<LiveCapability | 'loading'>('loading');
  const [phase, setPhase] = useState<Phase>('idle');
  const [session, setSession] = useState<LiveSession | null>(null);
  const [anchor, setAnchor] = useState<LiveAnchor | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [quiet, setQuietState] = useState(false);
  const [following, setFollowing] = useState<string | null>(null);
  const [shown, setShown] = useState<ShownFragment | null>(null);
  const [invitation, setInvitation] = useState<PendingInvitation | null>(null);
  const [people, setPeople] = useState<ProjectPerson[]>([]);
  const [connection, setConnection] = useState<LiveMediaConnection | null>(null);
  const [preview, setPreview] = useState<PreviewRequest | null>(null);
  const previewRef = useRef<PreviewRequest | null>(null);
  const [stage, setStage] = useState<{ open: boolean; focus: string | null; auto?: boolean }>({ open: false, focus: null });
  const [callMode, setCallModeState] = useState<CallMode>(storedCallMode);
  const [pinned, setPinned] = useState<string | null>(null);
  const setCallMode = useCallback((mode: CallMode) => {
    setCallModeState(mode);
    try { localStorage.setItem(CALL_MODE_KEY, mode); } catch { /* the choice is only not remembered */ }
  }, []);
  const phoneWide = useMediaQuery(MEDIA.phone);
  const [screenOffer, setScreenOffer] = useState<{ key: string; userId: string } | null>(null);
  const [screenStopped, setScreenStopped] = useState<string | null>(null);
  const othersJoinedRef = useRef(false);
  const connectionRef = useRef<LiveMediaConnection | null>(null);
  const rejoining = useRef(false);
  const cursor = useRef<string | null>(null);
  const phaseRef = useRef<Phase>('idle');
  const sessionRef = useRef<LiveSession | null>(null);
  const quietRef = useRef(false);
  const followingRef = useRef<string | null>(null);
  const shownRef = useRef<ShownFragment | null>(null);
  const pathRef = useRef(location.pathname);
  useEffect(() => {
    phaseRef.current = phase; sessionRef.current = session; quietRef.current = quiet; followingRef.current = following; shownRef.current = shown;
    pathRef.current = location.pathname;
  });

  const media = useSyncExternalStore(connection?.subscribe ?? EMPTY_SNAPSHOT_SUBSCRIBE, connection?.getSnapshot ?? nullSnapshot);
  // Someone else came into the call (F-041): from then on it is not a call "nobody joined".
  // Remembered for the call it happened in, so a later call starts again from "Nobody joined".
  const someoneElse = phase === 'in' && !!session && !!media?.people.some((person) => !person.local);
  const [joinedIn, setJoinedIn] = useState<string | null>(null);
  if (someoneElse && session && joinedIn !== session.id) setJoinedIn(session.id);
  // Also after a reload: the server keeps who has been in the call.
  const othersJoined = !!session && (joinedIn === session.id || session.joinedBy.some((userId) => userId !== session.createdBy));
  useEffect(() => { if (session) othersJoinedRef.current = othersJoined; });

  // A shared screen is seen (F-041 point 8): a screen someone starts sharing opens each other person's stage on it once (a sheet offers it
  // on a phone); closing the stage keeps it closed for that share, also across a reconnect. A person who is typing is not interrupted: the
  // stage would cover the field they type in, so the strip's View is the offer. A screen that stops closes its stage and says so.
  const sessionId = session?.id ?? null;
  const screenKeys = phase === 'in' ? (media?.screens ?? []).map((screen) => `${screen.key}\u0000${screen.userId}`).join('\u0001') : null;
  // The shares this call has already offered; it is kept while the connection is away (rejoining), reset for another call.
  const [screensSeen, setScreensSeen] = useState<{ session: string | null; keys: string }>({ session: null, keys: '' });
  const [screensGone, setScreensGone] = useState<Record<string, string>>({});
  if (screensSeen.session !== sessionId) {
    setScreensSeen({ session: sessionId, keys: '' });
    setScreensGone({});
  } else if (screenKeys !== null && screenKeys !== screensSeen.keys) {
    // Compared with the screens of the previous render (React's "information from previous renders"), not in an effect.
    const parse = (keys: string) => new Map(keys ? keys.split('\u0001').map((entry) => entry.split('\u0000') as [string, string]) : []);
    const before = parse(screensSeen.keys);
    const now = parse(screenKeys);
    setScreensSeen({ session: sessionId, keys: screenKeys });
    // A screen sent again (its mode switched, or the connection came back) leaves and returns within moments: the same share, not a new one or an end.
    const back = [...now.keys()].filter((key) => screensGone[key]);
    if (back.length) setScreensGone((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !back.includes(key))));
    const typing = typingNow();
    for (const [key, userId] of now) {
      // Another device of the person's own is not another participant: its screen is theirs, so nothing opens by itself for it.
      if (before.has(key) || screensGone[key] || typing || userId === meId) continue;
      // A phone is offered the screen in a sheet, unless its call view is already open: there the screen simply becomes the big one, as on a computer.
      if (phoneWide && !stage.open) setScreenOffer({ key, userId });
      else { setStage((current) => current.open ? current : { open: true, focus: key, auto: true }); setCallModeState('speaker'); }
    }
    const gone = [...before].filter(([key]) => !now.has(key));
    if (gone.length) setScreensGone((current) => ({ ...current, ...Object.fromEntries(gone) }));
  }
  // After a reconnect the other people's screens take a moment to come back: a share is not over until it has been gone longer than that.
  const returned = useRef(0);
  const phaseBefore = useRef<Phase>('idle');
  useEffect(() => {
    if (phase === 'in' && phaseBefore.current === 'rejoining') returned.current = Date.now();
    phaseBefore.current = phase;
  }, [phase]);
  // A screen still gone after a moment has stopped: its stage closes and the strip says so.
  useEffect(() => {
    const entries = Object.entries(screensGone);
    if (!entries.length) return undefined;
    const timer = window.setTimeout(() => {
      for (const [key, userId] of entries) {
        setScreenOffer((current) => current?.key === key ? null : current);
        setStage((current) => current.open && current.focus === key ? { ...current, open: false } : current);
        setScreenStopped(userId);
      }
      setScreensGone({});
    }, Date.now() - returned.current < 15_000 ? 10_000 : 2_500);
    return () => window.clearTimeout(timer);
  }, [screensGone]);
  useEffect(() => {
    if (!screenStopped) return undefined;
    const timer = window.setTimeout(() => setScreenStopped(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [screenStopped]);


  // Whether this server has a media server at all. Unavailable is a normal, explained state.
  useEffect(() => {
    const controller = new AbortController();
    liveCapability(controller.signal).then(setCapability, (error: unknown) => {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setCapability('unavailable');
    });
    return () => controller.abort();
  }, []);

  // The update prompt (outside this provider) says that reloading would leave the session.
  useEffect(() => {
    const on = phase === 'in' || phase === 'rejoining' || phase === 'joining';
    document.documentElement.dataset.live = on ? 'on' : 'off';
    return () => { document.documentElement.dataset.live = 'off'; };
  }, [phase]);
  // The call view is open (C-87): the phone drops its dock and, sideways, its header, so the call has the whole window.
  const callViewOpen = stage.open && (phase === 'in' || phase === 'rejoining');
  useEffect(() => {
    if (callViewOpen) document.documentElement.dataset.callview = 'open';
    else delete document.documentElement.dataset.callview;
    return () => { delete document.documentElement.dataset.callview; };
  }, [callViewOpen]);

  // Leaving the app (sign-out, closing the tab) releases every device and the room.
  useEffect(() => () => { connection?.dispose(); }, [connection]);

  const names = useMemo(() => new Map(people.map((person) => [person.id, person.name])), [people]);
  const nameOf = useCallback((userId: string) => (userId === meId ? 'You' : names.get(userId) ?? 'Someone'), [names, meId]);
  const fullName = useCallback((userId: string) => names.get(userId) ?? (userId === meId ? 'You' : 'Someone'), [names, meId]);

  const loadPeople = useCallback((projectId: string) => {
    void listProjectPeople(projectId).then(setPeople, () => undefined);
  }, []);

  /** Reads every presentation to the end, so earlier ones are context and only new ones are news. */
  const catchUp = useCallback(async (id: string, projectId: string, initial: boolean) => {
    let after = cursor.current;
    let last: LivePresentation | null = null;
    // The presentation this tab read last is gone (C-79): its presenter stopped showing, their Show moved on within the page, or it is no
    // longer readable. The session's Show is then read again from its start, once.
    let again = false;
    for (let page = 0; page < 20; page += 1) {
      let result;
      try { result = await listPresentations(id, after); }
      catch (error) {
        if (again || !(error instanceof ApiError && error.code === 'LIVE_PRESENTATION_NOT_FOUND')) throw error;
        again = true; after = null; last = null; page = -1;
        continue;
      }
      if (result.items.length) { last = result.items.at(-1)!; after = last.id; }
      if (!result.nextAfter || !result.items.length) break;
    }
    cursor.current = after;
    if (sessionRef.current?.id !== id) return;
    const before = shownRef.current;
    // Read again and no Show is newer than the one on screen: that Show is over. Whoever followed it stays where they are.
    if (again && (!last || (before && last.id !== before.presentation.id && last.createdAt <= before.presentation.createdAt))) {
      if (!before) return;
      setShown(null);
      shownRef.current = null;
      if (followingRef.current && followingRef.current === before.presentation.createdBy) {
        toast({ message: `${names.get(before.presentation.createdBy) ?? 'They'} stopped showing. You stay where you are.` });
        setFollowing(null);
      }
      return;
    }
    if (!last || (before && last.id === before.presentation.id)) return;
    const fragment = await resolveFragment(projectId, last.ref);
    if (sessionRef.current?.id !== id) return;
    const fresh = !initial && last.createdBy !== meId;
    const next = { presentation: last, fragment, fresh: fresh || last.createdBy === meId };
    setShown(next);
    shownRef.current = next;
    // Following opens what the followed person shows, and moves with them within it (C-79); it never pulls back after you move away.
    // A move within the page you are on replaces its entry, so Back leaves the page rather than stepping through its headings.
    if (fresh && followingRef.current === last.createdBy && fragment.path) {
      const target = fragment.path.split('#')[0]!;
      navigate(fragment.path, { replace: placeOf(target) === placeOf(pathRef.current), state: { liveFollow: true } });
    }
  }, [meId, navigate, names, toast]);

  /** The media SDK is loaded only when someone previews or joins a session; the connection is made once and kept. */
  const ensureConnection = useCallback(async () => {
    let next = connectionRef.current;
    if (!next) {
      const { LiveMediaConnection } = await import('./media');
      next = connectionRef.current ?? new LiveMediaConnection();
      connectionRef.current = next;
      setConnection(next);
    }
    // The call is told when your link turns weak, so the others see the signal bars (C-88).
    next.reportLink = (weak) => (sessionRef.current ? linkInSession(sessionRef.current.id, weak) : Promise.reject(new Error('not in a call')));
    return next;
  }, []);

  const connect = useCallback(async (target: LiveSession, targetAnchor: LiveAnchor | null, mode: 'joining' | 'rejoining') => {
    setPhase(mode);
    const grant = await joinSession(target.id);
    // Being in the call answers its notice and any invitation: the server read them, so the Inbox and Home read again (#1368).
    announceInboxChange();
    const next = await ensureConnection();
    await next.connect(grant.mediaUrl, grant.token);
    next.setHearing(!quietRef.current);
    setSession(grant.session);
    sessionRef.current = grant.session;
    setAnchor(targetAnchor);
    setPhase('in');
    return grant.session;
  }, [ensureConnection]);

  /** Joining, from the preview's button: the devices the preview showed are published as they are (the same tracks), and the rest stays off. */
  const joinNow = useCallback(async (target: LiveSession, targetAnchor?: LiveAnchor) => {
    if (phaseRef.current === 'in' && sessionRef.current?.id === target.id) { connectionRef.current?.preview.release(); return; }
    if (phaseRef.current === 'in' || phaseRef.current === 'rejoining') await connectionRef.current?.disconnect();
    setNotice(null);
    setInvitation(null);
    setShown(null);
    setFollowing(null);
    cursor.current = null;
    setPinned(null);
    let resolved = targetAnchor ?? null;
    try {
      if (!resolved) {
        const label = await anchorLabel(target.projectId, target.context);
        if (label === null) throw new ApiError(404, 'LIVE_CONTEXT_NOT_FOUND', 'Not found');
        resolved = { projectId: target.projectId, context: target.context, label };
      }
      // The strip is there from the click, saying it is connecting (#1304): a slow connection never looks like nothing happened.
      setAnchor(resolved);
      loadPeople(target.projectId);
      const joined = await connect(target, resolved, 'joining');
      // What the preview showed goes out as it was (#1706): its own tracks, published after the join, and what is left of it is released.
      const current = connectionRef.current;
      if (current) {
        void Promise.all((['mic', 'camera'] as const).filter((kind) => current.preview.has(kind)).map((kind) => current.setDevice(kind, true)))
          .finally(() => current.preview.release());
      }
      await catchUp(joined.id, joined.projectId, true).catch(() => undefined);
    } catch (error) {
      connectionRef.current?.preview.release();
      setPhase('idle');
      setSession(null);
      setAnchor(null);
      await connectionRef.current?.disconnect().catch(() => undefined);
      toast({ message: readable(error), tone: 'danger' });
    }
  }, [catchUp, connect, loadPeople, toast]);

  const startNow = useCallback(async (target: LiveAnchor) => {
    if (phaseRef.current !== 'idle' && phaseRef.current !== 'ended') return;
    // At once, before the next render: a second click while this one starts must not start another (#1304).
    phaseRef.current = 'starting';
    setPhase('starting');
    setAnchor(target);
    try {
      // Someone may have started one here a moment ago: join it instead of opening a second.
      const running = await discoverSessions(target.projectId).then((page) => page.items, () => [] as LiveSession[]);
      const existing = running.find((item) => sameContext(item.context, target.context));
      const created = existing ?? await startSession(target.context, crypto.randomUUID());
      await joinNow(created, target);
    } catch (error) {
      connectionRef.current?.preview.release();
      setPhase('idle');
      setAnchor(null);
      toast({ message: readable(error), tone: 'danger' });
    }
  }, [joinNow, toast]);

  // ---- The preview before a call (#1706) ----

  /** Opens the preview; one already open is replaced by the new request and keeps the devices it has on. */
  const openPreview = useCallback(async (request: PreviewRequest) => {
    const open = previewRef.current !== null;
    previewRef.current = request;
    setPreview(request);
    if (request.kind === 'join') {
      loadPeople(request.session.projectId);
      // The place's title, for the line under "Join the call": read once, a moment after the preview is there.
      if (!request.anchor) {
        void anchorLabel(request.session.projectId, request.session.context).then((label) => {
          if (label === null || previewRef.current !== request) return;
          const next: PreviewRequest = { ...request, anchor: { projectId: request.session.projectId, context: request.session.context, label } };
          previewRef.current = next;
          setPreview(next);
        }, () => undefined);
      }
    } else loadPeople(request.anchor.projectId);
    const next = await ensureConnection();
    if (previewRef.current === null) return;
    if (!open) await next.preview.open();
  }, [ensureConnection, loadPeople]);

  const cancelPreview = useCallback(() => {
    previewRef.current = null;
    setPreview(null);
    connectionRef.current?.preview.release();
  }, []);

  const join = useCallback(async (target: LiveSession, targetAnchor?: LiveAnchor) => {
    if (phaseRef.current === 'in' && sessionRef.current?.id === target.id) return;
    if (phaseRef.current === 'joining' || phaseRef.current === 'starting') return;
    await openPreview({ kind: 'join', session: target, anchor: targetAnchor ?? null });
  }, [openPreview]);

  const start = useCallback(async (target: LiveAnchor) => {
    if (phaseRef.current !== 'idle' && phaseRef.current !== 'ended') return;
    await openPreview({ kind: 'start', anchor: target });
  }, [openPreview]);

  const confirmPreview = useCallback(async () => {
    const request = previewRef.current;
    if (!request) return;
    previewRef.current = null;
    setPreview(null);
    if (request.kind === 'start') await startNow(request.anchor);
    else await joinNow(request.session, request.anchor ?? undefined);
  }, [joinNow, startNow]);

  const leave = useCallback(async () => {
    const current = sessionRef.current;
    // Leaving ends your Show for the others too (C-79).
    if (current && shownRef.current?.presentation.createdBy === meId) await stopShowingInSession(current.id).catch(() => undefined);
    setPhase('idle');
    setSession(null);
    setShown(null);
    setFollowing(null);
    setQuietState(false);
    const alone = (media?.people.filter((person) => !person.local).length ?? 0) === 0;
    rejoining.current = false;
    setStage({ open: false, focus: null });
    setPinned(null);
    await connectionRef.current?.disconnect().catch(() => undefined);
    if (current) await leaveSession(current.id).catch(() => undefined);
    toast({ message: alone ? 'You left. Nobody else was here, so the call closes shortly. Your work is saved.' : 'You left the call. Everything you saved stays where it is.' });
  }, [media, meId, toast]);

  // The connection dropped without you leaving: rejoin through Flux (current access is
  // checked again, and a replaced room is joined fresh). Devices stay off afterwards.
  const anchorRef = useRef<LiveAnchor | null>(null);
  useEffect(() => { anchorRef.current = anchor; });
  const onDrop = useCallback((endReason: MediaSnapshot['endReason']) => {
    const current = sessionRef.current;
    if (!current || endReason === 'left') return;
    if (endReason === 'elsewhere' || endReason === 'removed') {
      setPhase('ended'); setSession(null); setShown(null); setFollowing(null);
      setNotice(endReason === 'elsewhere'
        ? 'You joined this call from another window, so this one stopped. Nothing was lost.'
        : 'You were disconnected from the call, for example by leaving in another window or signing out.');
      return;
    }
    rejoining.current = true;
    setPhase('rejoining');
    void (async () => {
      for (const delay of REJOIN_DELAYS) {
        await new Promise((resolve) => window.setTimeout(resolve, delay));
        if (!rejoining.current) return;
        try {
          const fresh = await getSession(current.id);
          if (fresh.state === 'ending' || fresh.state === 'ended') break;
          if (!rejoining.current) return;
          await connect(fresh, anchorRef.current, 'rejoining');
          rejoining.current = false;
          toast({ message: 'Reconnected. Your microphone, camera and screen stay off until you turn them on.' });
          return;
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) break;
        }
      }
      if (!rejoining.current) return;
      rejoining.current = false;
      await connectionRef.current?.disconnect().catch(() => undefined);
      setPhase('ended');
      setSession(null);
      setShown(null);
      setFollowing(null);
      // A call nobody else joined ends after 10 minutes alone (F-041 point 6); its starter is told so.
      setNotice(current.createdBy === meId && !othersJoinedRef.current ? 'Nobody joined, so the call ended. Your work is saved.'
        : 'The call ended or can no longer be reached. Nothing you saved was lost.');
    })();
  }, [connect, meId, toast]);
  useEffect(() => {
    if (!connection) return;
    return connection.subscribe(() => {
      const snapshot = connection.getSnapshot();
      if (snapshot.connection !== 'disconnected' || phaseRef.current !== 'in' || rejoining.current) return;
      onDrop(snapshot.endReason);
    });
  }, [connection, onDrop]);

  // Shown fragments arrive as identifier-only references; each is read through its own API.
  useEffect(() => {
    if (phase !== 'in' || !session) return;
    let stopped = false;
    const tick = async () => {
      if (stopped || document.visibilityState === 'hidden') return;
      try { await catchUp(session.id, session.projectId, false); } catch { /* next tick */ }
    };
    // Someone you follow moves you within about a second (C-79, #1662); otherwise a Show is news within a few seconds.
    const timer = window.setInterval(() => { void tick(); }, following ? 700 : 2500);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [phase, session, catchUp, following]);

  // Following ends as soon as you go somewhere yourself (§3, C-79). It goes on while you are where it took you: the place a follow or View
  // navigation opened (it carries `liveFollow`), also when that view tidies its own address there. Any other address is your own move,
  // whether the router pushed or replaced it (#1667): a space's tabs replace their entry (#1597), and the Wiki tab arrives by a redirect.
  // Back and Forward are always your own move (a view tidies its address by replacing it), also onto an entry that following opened a
  // moment before: that entry still carries `liveFollow`, so they are told apart by the navigation, and by the address with its query
  // (one task's `?open=` after another's is the same path).
  const navigationType = useNavigationType();
  const followedAt = useRef<string | null>(null);
  const lastPath = useRef(location.pathname);
  const lastAddress = useRef(location.pathname + location.search);
  useEffect(() => {
    const place = placeOf(location.pathname);
    const address = location.pathname + location.search;
    const moved = address !== lastAddress.current;
    lastAddress.current = address;
    if (navigationType === 'POP') {
      lastPath.current = location.pathname;
      if (!moved || !followingRef.current) return;
    } else {
      if ((location.state as { liveFollow?: boolean } | null)?.liveFollow) { followedAt.current = place; lastPath.current = location.pathname; return; }
      if (location.pathname === lastPath.current) return;
      lastPath.current = location.pathname;
      if (!followingRef.current || place === followedAt.current) return;
    }
    toast({ message: `Stopped following ${names.get(followingRef.current) ?? 'them'}: you moved on your own.` });
    setFollowing(null);
  }, [location.pathname, location.search, location.state, navigationType, names, toast]);

  // Deliberate work also ends following: typing, clicking, scrolling, dragging or panning in the view or in the Details panel beside it
  // (a task's discussion is outside the view). Flux's own scroll to the shown heading is none of these; Tab, Shift and Escape are not work.
  useEffect(() => {
    if (!following) return;
    let over = false;
    const stop = (event: Event) => {
      if (over || !(event.target instanceof Element) || !event.target.closest('#content, .ui-panel')) return;
      if (event instanceof KeyboardEvent && ['Tab', 'Shift', 'Escape'].includes(event.key)) return;
      over = true;
      setFollowing(null);
      toast({ message: `Stopped following ${names.get(following) ?? 'them'}.` });
    };
    const events = ['pointerdown', 'keydown', 'wheel'] as const;
    for (const name of events) document.addEventListener(name, stop, { capture: true, passive: true });
    return () => { for (const name of events) document.removeEventListener(name, stop, { capture: true }); };
  }, [following, names, toast]);

  // An invitation link lands on the anchor with a quiet card: join, later or reply in text.
  // It is taken from the navigation once, because the anchor view may tidy its own URL.
  const invitedBy = (location.state as { liveInvitation?: { sessionId: string; invitationId: string } } | null)?.liveInvitation;
  const [invited, setInvited] = useState<{ sessionId: string; invitationId: string } | null>(null);
  if (invitedBy && invitedBy.invitationId !== invited?.invitationId) setInvited(invitedBy);
  useEffect(() => {
    if (!invited) return;
    let cancelled = false;
    void (async () => {
      const [target, pending] = await Promise.all([getSession(invited.sessionId), pendingInvitations().catch(() => ({ items: [] }))]);
      const row = pending.items.find((item) => item.id === invited.invitationId);
      const label = await anchorLabel(target.projectId, target.context);
      if (cancelled || label === null) return;
      loadPeople(target.projectId);
      if (sessionRef.current?.id === target.id) return;
      setInvitation({
        invitationId: invited.invitationId, sessionId: target.id, projectId: target.projectId,
        inviterId: row?.inviterId ?? target.createdBy, anchor: { projectId: target.projectId, context: target.context, label },
      });
    })().catch(() => { if (!cancelled) toast({ message: 'This invitation is no longer open. The session may have ended.' }); });
    return () => { cancelled = true; };
  }, [invited, loadPeople, toast]);

  const answerInvitation = useCallback(async (choice: 'join' | 'later' | 'text') => {
    const current = invitation;
    if (!current) return;
    if (choice === 'join') {
      try { await join(await getSession(current.sessionId), current.anchor); }
      catch (error) { toast({ message: readable(error), tone: 'danger' }); }
      return;
    }
    try {
      const answer = await replyToInvitation(current.invitationId, choice);
      setInvitation(null);
      if (choice === 'later') { toast({ message: 'Saved for later. It stays in your inbox; nobody was told.' }); return; }
      const where = answer.next.kind === 'open_project_conversation' && answer.next.context.type === 'conversation'
        ? `/projects/${current.projectId}/conversations/${answer.next.context.id}` : anchorPath(current.anchor);
      navigate(where, { state: { focusComposer: true } });
      toast({ message: 'Write your reply in the conversation. Nothing was sent for you.' });
    } catch (error) {
      toast({ message: readable(error), tone: 'danger' });
    }
  }, [invitation, join, navigate, toast]);

  // A Show being sent: Stop showing waits for it, so a Show that moved a moment before the stop does not come back after it.
  const sending = useRef<Promise<unknown>>(Promise.resolve());
  const send = useCallback(async (item: Presentable, quietly: boolean) => {
    const current = sessionRef.current;
    if (!current || phaseRef.current !== 'in') return false;
    // A move of a Show that was stopped meanwhile is not sent: it would bring the Show back after Stop showing.
    if (quietly && shownRef.current?.presentation.createdBy !== meId) return false;
    const step = (async () => {
      await presentInSession(current.id, item.ref, crypto.randomUUID());
      await catchUp(current.id, current.projectId, false).catch(() => undefined);
    })();
    sending.current = step.catch(() => undefined);
    try {
      await step;
      return true;
    } catch (error) {
      // The Show moving with you is quiet: it stays where it was, and the next move tries again.
      if (!quietly) toast({ message: error instanceof ApiError && error.status === 404 ? 'This can’t be shown here: it is not part of this session’s space or changed meanwhile.' : readable(error), tone: 'danger' });
      return false;
    }
  }, [catchUp, meId, toast]);
  // The line says what happened (C-79): no toast besides it.
  const present = useCallback((item: Presentable) => send(item, false), [send]);

  const stopShowing = useCallback(async () => {
    const current = sessionRef.current;
    if (!current || shownRef.current?.presentation.createdBy !== meId) return;
    // The line goes at once, and from now on no move of yours is sent (`send`); a move already on its way is written first.
    setShown(null);
    shownRef.current = null;
    await sending.current;
    try { await stopShowingInSession(current.id); }
    catch (error) { toast({ message: readable(error), tone: 'danger' }); }
    await catchUp(current.id, current.projectId, false).catch(() => undefined);
  }, [catchUp, meId, toast]);

  const view = useCallback((item: ShownFragment) => {
    if (!item.fragment.path) return;
    navigate(item.fragment.path, { state: { liveFollow: true } });
    setShown({ ...item, fresh: false });
  }, [navigate]);

  const follow = useCallback((userId: string | null) => {
    setFollowing(userId);
    followedAt.current = placeOf(pathRef.current);
    if (userId && shown && shown.presentation.createdBy === userId && shown.fragment.path) view(shown);
  }, [shown, view]);

  const setQuiet = useCallback((on: boolean) => {
    setQuietState(on);
    const current = connectionRef.current;
    if (!current) return;
    if (on) {
      setFollowing(null);
      void Promise.all((['mic', 'camera', 'screen'] as const).map((kind) => current.setDevice(kind, false)));
      current.setHearing(false);
    } else {
      // Returning resumes listening only; nothing is sent until you turn it on.
      current.setHearing(true);
    }
  }, []);

  const setDevice = useCallback(async (kind: DeviceKind, on: boolean) => {
    const current = connectionRef.current;
    if (!current) return;
    if (on && quietRef.current) { setQuietState(false); current.setHearing(true); }
    const status = await current.setDevice(kind, on);
    // What the person turned on or off is how the next preview starts (#1706); a device the browser refused is not remembered as on.
    if (kind !== 'screen' && (!on || status.state === 'on')) rememberStart(kind, on);
  }, []);

  const setScreenMode = useCallback(async (mode: ScreenMode) => { await connectionRef.current?.setScreenMode(mode); }, []);

  const startAudio = useCallback(async () => { await connectionRef.current?.startAudio(); }, []);

  const value = useMemo<LiveValue>(() => ({
    capability, phase, session, anchor, notice, media, quiet, following, shown, invitation, othersJoined, nameOf, fullName, people, meId,
    start, join, leave, setDevice, setScreenMode, setQuiet, startAudio, present, stopShowing, view, follow, answerInvitation,
    dismissNotice: () => setNotice(null),
    audio: connection?.audio ?? null,
    camera: connection?.camera ?? null,
    preview, previewSession: connection?.preview ?? null, confirmPreview, cancelPreview,
    diagnostics: connection ? connection.diagnostics.bind(connection) : null,
    stage,
    openStage: (focus: string | null = null) => { setScreenOffer(null); setStage({ open: true, focus }); if (focus) setCallMode('speaker'); },
    closeStage: () => setStage((current) => ({ ...current, open: false })),
    callMode, setCallMode, pinned, pin: setPinned,
    screenOffer, screenStopped,
    dismissScreenOffer: () => setScreenOffer(null),
  }), [capability, phase, session, anchor, notice, media, quiet, following, shown, invitation, othersJoined, nameOf, fullName, people, meId,
    start, join, leave, setDevice, setScreenMode, setQuiet, startAudio, present, stopShowing, view, follow, answerInvitation, connection, stage, screenOffer, screenStopped,
    callMode, setCallMode, pinned, preview, confirmPreview, cancelPreview]);

  // The registry of what the current views are about.
  const [entries, setEntries] = useState<{ id: number; entry: HereEntry }[]>([]);
  const nextId = useRef(1);
  const register = useCallback((entry: HereEntry) => {
    const id = nextId.current++;
    setEntries((current) => [...current, { id, entry }]);
    return id;
  }, []);
  const update = useCallback((id: number, entry: HereEntry) => setEntries((current) => current.map((item) => (item.id === id ? { id, entry } : item))), []);
  const remove = useCallback((id: number) => setEntries((current) => current.filter((item) => item.id !== id)), []);
  const here = useMemo<Here>(() => {
    // What the person opened most recently wins: a task opened in Details over the page
    // beneath it, and a doc opened afterwards over a task still docked in Details.
    let anchor: LiveAnchor | null = null;
    let presentable: Presentable | null = null;
    for (const { entry } of entries) {
      if (entry.anchor) anchor = entry.anchor;
      if (entry.presentable) presentable = entry.presentable;
    }
    return { anchor, presentable };
  }, [entries]);
  const hereValue = useMemo(() => ({ register, update, remove, here }), [register, update, remove, here]);

  // Whom you follow is told to the call, so the presenter's line can name you (C-87, #1722). It is sent when it changes and again after a
  // reconnect (a new connection is a new participant, which has no field yet); only to the server, which writes it into the media room. The
  // field goes with your participant when you leave, so nothing is sent for that.
  const followSent = useRef<{ session: string; presenter: string | null } | null>(null);
  useEffect(() => {
    if (phase !== 'in' || !session) { if (phase === 'idle' || phase === 'ended') followSent.current = null; return; }
    const sent = followSent.current;
    if (sent && sent.session === session.id && sent.presenter === following) return;
    // Nothing to say before anyone was followed.
    if (!following && (!sent || sent.session !== session.id)) { followSent.current = { session: session.id, presenter: null }; return; }
    followSent.current = { session: session.id, presenter: following };
    void followInSession(session.id, following).catch(() => { if (followSent.current?.presenter === following) followSent.current = null; });
  }, [phase, session, following]);
  // After a reconnect the new participant has no field: say it again.
  useEffect(() => { if (phase === 'rejoining') followSent.current = null; }, [phase]);

  // While your Show is on, it moves with you (C-79, #1662; founder decision 2026-11-22): the heading you have in view, and the next page or
  // task you open. A move within the same page waits for a second since the last one, so scrolling sends a few calm updates, not a stream;
  // another object goes at once. Opening what cannot be shown (the conversation) leaves the Show where it was.
  const lastSent = useRef(0);
  const myShow = shown && shown.presentation.createdBy === meId ? shown.presentation.ref : null;
  const myShowKey = myShow ? JSON.stringify(myShow) : null;
  const nextKey = here.presentable ? JSON.stringify(here.presentable) : null;
  useEffect(() => {
    if (phase !== 'in' || !myShowKey || !nextKey) return;
    const showing = JSON.parse(myShowKey) as LivePresentationRef;
    const next = JSON.parse(nextKey) as Presentable;
    if (sameRef(showing, next.ref)) return;
    const within = sameRef(placeless(showing), placeless(next.ref));
    const timer = window.setTimeout(() => {
      lastSent.current = Date.now();
      void send(next, true);
    }, within ? Math.max(250, 1000 - (Date.now() - lastSent.current)) : 250);
    return () => window.clearTimeout(timer);
  }, [phase, myShowKey, nextKey, send]);

  return <LiveContext.Provider value={value}><HereContext.Provider value={hereValue}>{children}</HereContext.Provider></LiveContext.Provider>;
}

/**
 * Live sessions running in one project, for the header's quiet "live now" cue. The server
 * rechecks each session's anchor for this reader; presence can be unknown.
 */
const sessionsSeen = new Map<string, LiveSession[]>();

/** The server's `project.live_changed.v1` (apps/server/src/live/events.ts): a call of the space started, changed its people or ended. */
export const LIVE_CHANGED_EVENT = 'project.live_changed.v1';

export function useProjectSessions(projectId: string | undefined, enabled: boolean): { items: LiveSession[]; refresh(): void } {
  const { phase, meId } = useLive();
  const key = projectId ? `${meId}:${projectId}` : null;
  const [loaded, setLoaded] = useState<{ key: string; items: LiveSession[] } | null>(null);
  const [tick, setTick] = useState(0);
  // A call of the space starting, someone joining or leaving it and its end come over the live stream (`project.live_changed.v1`, #1175):
  // read again then, and when the stream may have missed something. No timer while the stream is open (#862).
  useStreamEvents(meId, (event) => {
    if (enabled && event.kind === LIVE_CHANGED_EVENT && event.objectId === projectId) setTick((n) => n + 1);
  }, () => { if (enabled) setTick((n) => n + 1); });
  useEffect(() => {
    if (!projectId || !key || !enabled) return;
    const controller = new AbortController();
    const load = () => discoverSessions(projectId, controller.signal).then((page) => { sessionsSeen.set(key, page.items); setLoaded({ key, items: page.items }); }, () => undefined);
    void load();
    // Only while the live stream is down, when nothing tells this tab of a call: a look every 12 s.
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !streamLive()) void load();
    }, 12_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [projectId, key, enabled, tick, phase]);
  // What the header already read is there when a row of More mounts with its menu, so a call in the space is never missed
  // while that read is on its way (#873: the narrow phone's Join row).
  const items = !enabled || !key ? [] : loaded && loaded.key === key ? loaded.items : sessionsSeen.get(key) ?? [];
  return { items, refresh: () => setTick((n) => n + 1) };
}

export function sessionAt(items: LiveSession[], anchor: LiveAnchor | null) {
  return anchor ? items.find((item) => sameContext(item.context, anchor.context)) ?? null : null;
}
