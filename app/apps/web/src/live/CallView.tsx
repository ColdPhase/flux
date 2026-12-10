import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useT } from '../i18n';
import { Button, Icon, IconButton, MEDIA, duration, initials, play, useMediaQuery } from '../ui';
import { PersonPhoto } from '../ui/Avatar';
import { useLive } from './LiveProvider';
import type { MediaPerson, VideoRef } from './media';
import { LiveVideo } from './Video';
import { SignalBars } from './SignalBars';
import { bigOf, gridShape, newSpeakerClock, orderPeople, shortName, speakerOf, zoomStep } from './callview-model';
import { canFullscreenCall, toggleCallFullscreen, useCallFullscreen } from './fullscreen';

type Zoom = { mode: 'fit' } | { mode: 'scale'; scale: number };

/**
 * The call view (C-87, #1707): everyone in the call, and a shared screen big, over the work area, opened by the header's In call, by View on a
 * shared screen and by itself for a new share. A tile for everyone (a camera, or the face); Grid or Speaker; Pin is for you only; a shared
 * screen is read at Fit, 1:1 or zoomed and panned by each viewer, with its controls on the screen. The strip stays above it, and “Back to
 * work” or Escape returns to exactly where you were.
 */
export function CallView() {
  const t = useT('call');
  const live = useLive();
  const media = live.media;
  const everyone = useMemo(() => orderPeople(media?.people ?? []), [media?.people]);
  // One entry per shared track: two devices of one person are two screens (#128).
  const screens = media?.screens ?? [];
  const open = live.stage.open && (live.phase === 'in' || live.phase === 'rejoining');
  const phone = useMediaQuery(MEDIA.phone);
  const ids = everyone.map((person) => person.userId);
  const short = (userId: string) => (userId === live.meId ? t('call.you') : shortName(userId, ids, live.fullName));
  const long = (userId: string) => (userId === live.meId ? t('call.you') : live.fullName(userId));
  const screenName = (screen: VideoRef) => {
    const same = screens.filter((other) => other.userId === screen.userId);
    return same.length > 1 ? t('call.screenOfN', { name: short(screen.userId), number: same.indexOf(screen) + 1 }) : t('call.screenOf', { name: short(screen.userId) });
  };

  const mode = live.callMode;
  const focusId = screens.some((screen) => screen.key === live.stage.focus) ? live.stage.focus : screens[0]?.key ?? null;
  const knownKeys = new Set([...ids, ...screens.map((screen) => screen.key)]);
  // A pin of someone who left the call is no pin.
  const { pin: setPin, pinned } = live;
  const stale = !!pinned && everyone.length > 0 && !knownKeys.has(pinned);
  useEffect(() => { if (stale) setPin(null); }, [stale, setPin]);

  // Speaker's big person: after two seconds of someone else speaking, not on every word.
  const clock = useRef(newSpeakerClock());
  const [speaker, setSpeaker] = useState<string | null>(null);
  const peopleRef = useRef(everyone);
  useEffect(() => { peopleRef.current = everyone; });
  useEffect(() => {
    if (!open || mode !== 'speaker') return undefined;
    const look = () => { const next = speakerOf(clock.current, peopleRef.current, Date.now()); setSpeaker((current) => (current === next ? current : next)); };
    look();
    const timer = window.setInterval(look, 400);
    return () => window.clearInterval(timer);
  }, [open, mode]);
  useEffect(() => { if (mode === 'speaker') { const next = speakerOf(clock.current, everyone, Date.now()); setSpeaker((current) => (current === next ? current : next)); } }, [everyone, mode]);

  const big = bigOf({ pinned: live.pinned, knownKeys, screenKey: focusId, speaker });
  // A screen is big in Speaker only, when nobody else is pinned over it (a pinned screen's key is the screen's own).
  const bigScreen = mode === 'speaker' ? screens.find((screen) => screen.key === big.key) ?? null : null;

  const [showPeople, setShowPeople] = useState(true);
  const [zoom, setZoom] = useState<Zoom>({ mode: 'fit' });
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Pin or Unpin changes the button a tile has (an icon button, or the text button): the new one takes the focus the pressed one had, so
  // the keyboard stays where it was and Escape still reaches this view. Pin also moves a tile (the grid becomes Speaker).
  const [refocus, setRefocus] = useState<{ key: string; pinned: boolean } | null>(null);
  const fullscreen = useCallFullscreen();
  const [zoomFor, setZoomFor] = useState<string | null>(bigScreen?.key ?? null);
  // A different screen starts fitted again.
  if (zoomFor !== (bigScreen?.key ?? null)) { setZoomFor(bigScreen?.key ?? null); setNatural(null); setZoom({ mode: 'fit' }); }
  const groupId = useId();
  const modeId = useId();

  // Opened by you: a short entrance and focus on Back to work. Opened by itself because someone started sharing (F-041): it is there at once
  // and takes no focus, so typing goes on where it was (motion rule 5).
  const auto = !!live.stage.auto;
  useLayoutEffect(() => {
    if (!open || auto) return;
    void play(rootRef.current, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], duration('--dur-in'), '--ease-out', { fill: 'backwards' });
    rootRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // Full screen ends with the screen it was for (or with the view): nothing is left full screen on a call view that shows no screen.
  useEffect(() => { if ((!open || !bigScreen) && fullscreen) void toggleCallFullscreen(); }, [open, bigScreen, fullscreen]);

  useEffect(() => {
    if (!refocus || (live.pinned === refocus.key) !== refocus.pinned) return;
    for (const tile of rootRef.current?.querySelectorAll<HTMLElement>('[data-tile]') ?? []) {
      if (tile.dataset.tile === refocus.key) tile.querySelector<HTMLElement>(refocus.pinned ? '.lv-tile__unpin' : '.lv-tile__pin')?.focus({ preventScroll: true });
    }
  }, [refocus, live.pinned]);

  if (!open) return null;

  const scale = zoom.mode === 'scale' ? zoom.scale : null;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.stopPropagation(); live.closeStage(); return; }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement;
    if (typing || !bigScreen) return;
    if (event.key === '+' || event.key === '=') { event.preventDefault(); setZoom({ mode: 'scale', scale: zoomStep(scale, 1) }); }
    else if (event.key === '-') { event.preventDefault(); setZoom({ mode: 'scale', scale: zoomStep(scale, -1) }); }
    else if (event.key === '0') { event.preventDefault(); setZoom({ mode: 'fit' }); }
    else if (event.key === '1') { event.preventDefault(); setZoom({ mode: 'scale', scale: 1 }); }
    else if ((event.key === 'f' || event.key === 'F') && canFullscreenCall()) { event.preventDefault(); void toggleCallFullscreen(); }
  };

  const pin = (key: string) => { setRefocus({ key, pinned: true }); live.pin(key); live.setCallMode('speaker'); };
  const unpin = (key: string) => { setRefocus({ key, pinned: false }); live.pin(null); };
  const tile = (person: MediaPerson, extra: { big?: boolean } = {}) => (
    <PersonTile key={person.userId} person={person} self={person.userId === live.meId} full={long(person.userId)} first={short(person.userId)} big={!!extra.big}
      pinned={live.pinned === person.userId} onPin={() => pin(person.userId)} onUnpin={() => unpin(person.userId)} />
  );
  const screenTile = (screen: VideoRef) => (
    <ScreenTile key={screen.key} video={screen} name={screenName(screen)} pinned={live.pinned === screen.key}
      onPin={() => pin(screen.key)} onUnpin={() => unpin(screen.key)} />
  );

  const shape = gridShape(everyone.length, phone ? 2 : 4);
  const bigPerson = big.kind !== 'screen' && !bigScreen ? everyone.find((person) => person.userId === big.key) ?? null : null;
  // People beside the big tile: everyone but the big person; a screen is one of them while someone else is big, and on a phone (no picker) while
  // another screen is: pinning it makes it the big one.
  const side = [
    ...screens.filter((screen) => !bigScreen || (phone && screen.key !== bigScreen.key)).map(screenTile),
    ...everyone.filter((person) => person !== bigPerson).map((person) => tile(person)),
  ];
  const title = bigScreen ? screenName(bigScreen) : null;
  const canFull = !!bigScreen && canFullscreenCall();
  const stripped = !live.media || everyone.length === 0;

  return (
    <div ref={rootRef} className={`lv-stage lv-stage--${mode}${bigScreen ? ' has-screen' : ''}${fullscreen ? ' is-fullscreen' : ''}`} role="region" aria-label={t('call.view.label')} onKeyDown={onKeyDown}
      // Once the person works in a call view that opened by itself, it is theirs: if it reopens (a screen sent again), it takes focus as usual.
      onPointerDownCapture={auto ? () => live.openStage(live.stage.focus) : undefined} onFocusCapture={auto ? () => live.openStage(live.stage.focus) : undefined}>
      <div className="lv-stage__bar">
        <div className="seg lv-stage__mode" role="radiogroup" aria-labelledby={modeId}>
          <span id={modeId} className="ui-vh">{t('call.view.layout')}</span>
          <button type="button" role="radio" className="seg__b" aria-checked={mode === 'grid'} onClick={() => live.setCallMode('grid')}>{t('call.view.grid')}</button>
          <button type="button" role="radio" className="seg__b" aria-checked={mode === 'speaker'} onClick={() => live.setCallMode('speaker')}>{t('call.view.speaker')}</button>
        </div>
        {mode === 'speaker' && screens.length > 1 ? (
          <div className="seg lv-stage__pick" role="radiogroup" aria-labelledby={groupId}>
            <span id={groupId} className="ui-vh">{t('call.view.screenToFocus')}</span>
            {screens.map((screen) => (
              <button key={screen.key} type="button" role="radio" className="seg__b" aria-checked={screen.key === bigScreen?.key}
                onClick={() => { live.openStage(screen.key); if (live.pinned) live.pin(screen.key); }}>{screenName(screen)}</button>
            ))}
          </div>
        ) : title ? <p className="lv-stage__title lv-stage__title--bar"><Icon name="screen" size={14} />{title}</p> : null}
        <span className="lv-stage__end">
          {bigScreen && !phone && everyone.length > 1 ? (
            <IconButton icon="panel" label={showPeople ? t('call.view.hidePeople') : t('call.view.showPeople')} aria-pressed={!showPeople} onClick={() => setShowPeople((value) => !value)} />
          ) : null}
          {canFull ? <IconButton icon={fullscreen ? 'full-exit' : 'full'} label={fullscreen ? t('call.view.exitFullScreen') : t('call.view.fullScreen')} aria-keyshortcuts="F" onClick={() => void toggleCallFullscreen()} /> : null}
          <Button variant="quiet" icon="chevron-left" onClick={live.closeStage} data-autofocus className="lv-stage__back">{t('call.view.back')}</Button>
        </span>
      </div>
      <div className="lv-stage__body">
        {title ? <p className="lv-stage__title lv-stage__title--body"><Icon name="screen" size={14} />{title}</p> : null}
        {stripped ? null : mode === 'grid' ? (
          <div className="lv-grid" role="group" aria-label={t('call.view.people')} data-count={everyone.length} style={{ '--cols': shape.columns, '--rows': shape.rows } as CSSProperties}>
            {everyone.slice(0, shape.shown).map((person) => tile(person))}
            {shape.more ? <div className="lv-tile lv-tile--more"><span aria-hidden="true">+{shape.more}</span><span className="ui-vh">{t('call.view.more', { count: shape.more })}</span></div> : null}
          </div>
        ) : (
          <div className="lv-speaker">
            <div className="lv-big">
              {bigScreen ? (
                <ScreenView video={bigScreen} zoom={zoom} setZoom={setZoom} natural={natural} setNatural={setNatural} name={screenName(bigScreen)} />
              ) : bigPerson ? tile(bigPerson, { big: true }) : null}
            </div>
            {showPeople && side.length ? <div className="lv-side" role="group" aria-label={t('call.view.people')}>{side}</div> : null}
          </div>
        )}
      </div>
    </div>
  );
}

/** One person: their camera, or their face on white, and their name with what the others should know at a glance. */
function PersonTile({ person, self, full, first, big, pinned, onPin, onUnpin }: {
  person: MediaPerson; self: boolean; full: string; first: string; big: boolean; pinned: boolean; onPin(): void; onUnpin(): void;
}) {
  const t = useT('call');
  // A weak connection is always the signal bars, and video that is not sent always the person's face, never a word (C-88).
  return (
    <TileFrame k={person.userId} video={person.camera?.paused ? null : person.camera} mirror={person.local} speaking={person.speaking} big={big} face={<Face id={person.userId} name={full} />}
      full={full} first={first} pinLabel={self ? t('call.view.pinSelf') : t('call.view.pin', { name: first })} pinned={pinned} onPin={onPin} onUnpin={onUnpin}
      marks={<>
        {person.screen ? <Icon name="screen" size={11} /> : null}
        {!person.mic ? <Icon name="mic-off" size={11} /> : null}
        {person.weak ? <SignalBars size={12} label={t('call.view.weak')} /> : null}
      </>} />
  );
}

/** A shared screen as a small tile, while someone else is the big one (a pinned person); Pin puts it big. */
function ScreenTile({ video, name, pinned, onPin, onUnpin }: { video: VideoRef; name: string; pinned: boolean; onPin(): void; onUnpin(): void }) {
  const t = useT('call');
  return (
    <TileFrame k={video.key} video={video} screen mirror={false} speaking={false} big={false} face={null} full={name} first={name}
      pinLabel={t('call.view.pin', { name })} pinned={pinned} onPin={onPin} onUnpin={onUnpin} marks={<Icon name="screen" size={11} />} />
  );
}

function TileFrame({ k, video, screen = false, mirror, speaking, big, face, full, first, pinLabel, pinned, onPin, onUnpin, marks }: {
  k: string; video: VideoRef | null; screen?: boolean; mirror: boolean; speaking: boolean; big: boolean; face: ReactNode; full: string; first: string;
  pinLabel: string; pinned: boolean; onPin(): void; onUnpin(): void; marks: ReactNode;
}) {
  const t = useT('call');
  // A phone has no hover: a tap on a tile shows its Pin for a few seconds.
  const [tapped, setTapped] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const onTap = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse' || (event.target as Element).closest('button')) return;
    setTapped(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setTapped(false), 4000);
  };
  return (
    <div role="group" aria-label={full} className={`lv-tile${video ? ' has-video' : ' is-face'}${screen ? ' is-screen' : ''}${speaking ? ' is-speaking' : ''}${big ? ' is-big' : ''}${tapped ? ' is-tapped' : ''}`}
      data-tile={k} onPointerUp={onTap}>
      {video ? <LiveVideo video={video} className={`lv-tile__video${mirror ? ' is-mirror' : ''}`} aria-hidden="true" /> : face}
      <span className="lv-tile__name">
        {full === first ? <span>{full}</span> : <><span className="lv-tile__full">{full}</span><span className="lv-tile__first" aria-hidden="true">{first}</span></>}
        {marks}
      </span>
      {pinned ? (
        <Button variant="quiet" size="sm" icon="pin" className="lv-tile__unpin" aria-label={t('call.view.unpinName', { name: first })} onClick={onUnpin}>{t('call.view.unpin')}</Button>
      ) : (
        <IconButton icon="pin" size={14} label={pinLabel} className="lv-tile__pin" onClick={onPin} />
      )}
    </div>
  );
}

function Face({ id, name }: { id: string; name: string }) {
  return <span className="lv-tile__face" aria-hidden="true">{initials(name)}<PersonPhoto id={id} px={96} /></span>;
}

/**
 * A shared screen, big: contained on black at Fit, read at 1:1 or zoomed and panned by this viewer alone. Its controls are on the screen, shown
 * on hover and keyboard focus and while it is zoomed. A phone pinches and double-taps (a double tap fits).
 */
function ScreenView({ video, zoom, setZoom, natural: measured, setNatural, name }: {
  video: VideoRef; zoom: Zoom; setZoom(zoom: Zoom): void; natural: { w: number; h: number } | null; setNatural(size: { w: number; h: number }): void; name: string;
}) {
  const t = useT('call');
  // The screen's own size, as it is shared: what 1:1 and the zoom steps are of. Not the size of the picture arriving, which is a smaller layer
  // while the link is weak (C-88): 1:1 would then be 1:1 of the smaller layer, and ask the media server for no more than it.
  const natural = video.width && video.height ? { w: video.width, h: video.height } : measured;
  const viewportRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; scale: number } | null>(null);
  const lastTap = useRef<{ at: number; x: number; y: number } | null>(null);
  const ratio = window.devicePixelRatio || 1;
  const scale = zoom.mode === 'scale' ? zoom.scale : null;
  const size = natural && scale !== null ? { width: (natural.w / ratio) * scale, height: (natural.h / ratio) * scale } : null;
  /** The scale the screen has now, fitted or not, in the units of the steps (1 = one screen pixel per display pixel). */
  const effective = (): number => {
    if (scale !== null) return scale;
    const view = viewportRef.current;
    if (!view || !natural) return 1;
    return Math.min(view.clientWidth / (natural.w / ratio), view.clientHeight / (natural.h / ratio));
  };
  const step = (direction: 1 | -1) => setZoom({ mode: 'scale', scale: zoomStep(scale, direction) });

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (event.pointerType === 'touch') {
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touches.current.size === 2) {
        const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
        pinch.current = { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale: effective() };
      }
      return;
    }
    if (zoom.mode === 'fit' || event.button !== 0) return;
    drag.current = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
    viewport.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    if (event.pointerType === 'touch') {
      if (!touches.current.has(event.pointerId)) return;
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinch.current && touches.current.size === 2) {
        const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
        const next = pinch.current.scale * ((Math.hypot(a.x - b.x, a.y - b.y) || 1) / pinch.current.distance);
        setZoom({ mode: 'scale', scale: Math.max(0.25, Math.min(4, next)) });
      }
      return;
    }
    if (!viewport || !drag.current) return;
    viewport.scrollLeft = drag.current.left - (event.clientX - drag.current.x);
    viewport.scrollTop = drag.current.top - (event.clientY - drag.current.y);
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    drag.current = null;
    if (event.pointerType !== 'touch') return;
    const wasPinch = !!pinch.current;
    touches.current.delete(event.pointerId);
    if (touches.current.size < 2) pinch.current = null;
    if (wasPinch || event.type === 'pointercancel') { lastTap.current = null; return; }
    // A double tap fits the screen again.
    const now = performance.now();
    const last = lastTap.current;
    if (last && now - last.at < 320 && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 40) { lastTap.current = null; setZoom({ mode: 'fit' }); }
    else lastTap.current = { at: now, x: event.clientX, y: event.clientY };
  };

  return (
    <div className={`lv-screen${zoom.mode === 'fit' ? ' is-fit' : ' is-zoomed'}`}>
      <div ref={viewportRef} className="lv-stage__view" tabIndex={0}
        aria-label={t('call.zoom.view', { name, sized: natural ? 'yes' : 'no', w: natural?.w ?? 0, h: natural?.h ?? 0 })}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        <LiveVideo key={video.key} video={video} className="lv-stage__video"
          style={size ? { width: size.width, height: size.height, maxWidth: 'none', maxHeight: 'none' } : undefined}
          onDimensions={(w, h) => setNatural({ w, h })} />
      </div>
      <div className="lv-zoom" role="group" aria-label={t('call.zoom.label')}>
        <button type="button" className="ui-btn ui-btn--quiet" aria-pressed={zoom.mode === 'fit'} onClick={() => setZoom({ mode: 'fit' })} aria-keyshortcuts="0">{t('call.zoom.fit')}</button>
        <button type="button" className="ui-btn ui-btn--quiet" aria-pressed={scale === 1} onClick={() => setZoom({ mode: 'scale', scale: 1 })} aria-keyshortcuts="1" data-tip={t('call.zoom.actual')}>1:1</button>
        <IconButton icon="zoom-out" label={t('call.zoom.out')} onClick={() => step(-1)} aria-keyshortcuts="-" />
        <span className="lv-zoom__pct" aria-live="polite">{scale === null ? <span className="ui-vh">{t('call.zoom.fitted')}</span> : `${Math.round(scale * 100)}%`}</span>
        <IconButton icon="zoom-in" label={t('call.zoom.in')} onClick={() => step(1)} aria-keyshortcuts="+" />
      </div>
    </div>
  );
}
