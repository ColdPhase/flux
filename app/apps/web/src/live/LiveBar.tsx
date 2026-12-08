import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router';
import { Avatar, Button, duration, Icon, IconButton, MEDIA, Sheet, Spinner, play, useMediaQuery, useStripOnlyModal } from '../ui';
import { anchorPath, callTitle, KIND_WORD } from './anchors';
import { useLive, useLiveHere, type LiveValue } from './LiveProvider';
import { canPublishScreen } from './capture';
import type { MediaPerson, ScreenMode, VideoRef } from './media';
import { LiveVideo } from './Video';
import { MicControl } from './AudioSettings';
import { DeviceButton } from './DeviceButton';
import { FaceSound } from './ParticipantVolume';
import { InvitePanel, peopleToInvite, useInvited } from './InvitePanel';
import { LivePanel } from './LivePanel';
import { Popover } from './Popover';
import { LiveDot, namesLine } from './LiveEntry';
import { PushOffer } from '../notifications/PushOffer';

function Face({ person, name }: { person: MediaPerson; name: string }) {
  // Sharing a screen shows on the face where the muted microphone does (F-041): it is the more important of the two.
  return (
    <span className={`lv-face${person.speaking ? ' is-speaking' : ''}${person.quality === 'poor' || person.quality === 'lost' ? ' is-weak' : ''}`} data-sharing={person.screen ? '' : undefined}>
      <Avatar name={name} id={person.userId} size="sm" tone={person.local ? 'me' : 'neutral'} />
      {person.screen ? <span className="lv-face__muted lv-face__screen" aria-hidden="true"><Icon name="screen" size={9} /></span>
        : !person.mic ? <span className="lv-face__muted" aria-hidden="true"><Icon name="mic-off" size={9} /></span> : null}
    </span>
  );
}

/**
 * The compact live strip (#59 §2) between the view tabs and the work. It stays in the
 * document flow, so it never covers the composer, result actions or the edited material.
 * One row of controls, and one quiet line for what someone shows; the rest is in “More”.
 */
export function LiveBar() {
  const live = useLive();
  const { presentable } = useLiveHere();
  const navigate = useNavigate();
  const phone = useMediaQuery(MEDIA.phone);
  const [moreOpen, setMoreOpen] = useState(false);
  // "Invite someone" is the strip's one invite control and opens its own small list, not ⋯'s panel (F-041 point 4, #1424).
  const [inviteOpen, setInviteOpen] = useState(false);
  const [invited, onInvited] = useInvited(live.session?.id);
  const moreRef = useRef<HTMLButtonElement>(null);
  const inviteRef = useRef<HTMLButtonElement>(null);
  const [showBusy, setShowBusy] = useState(false);
  // More is a sheet on a phone. On a tablet or computer it is a popover under the strip, except while a thread or Details
  // sheet covers the work below the strip: a popover would sit under that sheet's frame, so it opens as a sheet then, and
  // one already open closes when such a sheet opens.
  const stripOnly = useStripOnlyModal();
  const [moreAs, setMoreAs] = useState<'sheet' | 'popover'>('popover');
  if (stripOnly && moreAs === 'popover' && moreOpen && !phone) setMoreOpen(false);
  const [inviteAs, setInviteAs] = useState<'sheet' | 'popover'>('popover');
  if (stripOnly && inviteAs === 'popover' && inviteOpen && !phone) setInviteOpen(false);

  // An invitation you opened: one card, three calm answers.
  if (live.phase === 'idle' && live.invitation) {
    const invitation = live.invitation;
    return (
      <section className="lv-bar lv-bar--invite" aria-label="Invitation to a call">
        <div className="lv-row">
          <span className="lv-row__lead"><Avatar name={live.fullName(invitation.inviterId)} id={invitation.inviterId} size="sm" /></span>
          {invitation.anchor.context.type === 'space' ? (
            <p className="lv-row__text"><b>{live.nameOf(invitation.inviterId)}</b> invited you to the call in <b>{invitation.anchor.label}</b>
              <span className="lv-row__muted"> · microphone and camera stay off</span></p>
          ) : (
            <p className="lv-row__text"><b>{live.nameOf(invitation.inviterId)}</b> invited you to a call on <b>“{invitation.anchor.label}”</b>
              <span className="lv-row__muted"> · {KIND_WORD[invitation.anchor.context.type]}, microphone and camera stay off</span></p>
          )}
          <span className="lv-row__acts">
            <Button variant="primary" onClick={() => void live.answerInvitation('join')}>Join</Button>
            <Button variant="quiet" onClick={() => void live.answerInvitation('later')}>Later</Button>
            <Button variant="quiet" icon="chat" onClick={() => void live.answerInvitation('text')}>Reply in text</Button>
          </span>
        </div>
        {/* Someone calls the person: the one offer to turn notifications on may come here too, under the same conditions as on Home (#1243, F-041). */}
        <PushOffer userId={live.meId} ready />
      </section>
    );
  }

  if (live.phase === 'ended' && live.notice) {
    return (
      <section className="lv-bar lv-bar--ended" aria-label="Call">
        <div className="lv-row" role="status">
          <span className="lv-row__lead"><Icon name="together" size={16} /></span>
          <p className="lv-row__text">{live.notice}</p>
          <span className="lv-row__acts"><Button variant="quiet" onClick={live.dismissNotice}>Dismiss</Button></span>
        </div>
      </section>
    );
  }

  // A call being started or joined: the strip is there from the click and says so (#1304); its devices and More come with the connection.
  if ((live.phase === 'starting' || live.phase === 'joining') && live.anchor) {
    const connectingTo = live.anchor;
    return (
      <section className="lv-bar" aria-label="Call">
        <div className="lv-row">
          <span className="lv-row__lead" role="status" aria-live="polite"><Spinner /><span className="lv-status">Connecting…</span></span>
          <button type="button" className="lv-where" onClick={() => navigate(anchorPath(connectingTo), { state: { liveFollow: true } })}
            title={connectingTo.context.type === 'space' ? `Back to ${connectingTo.label}` : `Back to “${connectingTo.label}”`}>
            <span className="lv-where__t">{callTitle(connectingTo)}</span>
            {connectingTo.context.type === 'space' ? null : <span className="lv-where__k">{KIND_WORD[connectingTo.context.type]}</span>}
          </button>
        </div>
      </section>
    );
  }

  if (live.phase === 'idle' || live.phase === 'ended' || !live.anchor) return null;

  const media = live.media;
  const people = media?.people ?? [];
  const connecting = live.phase === 'starting' || live.phase === 'joining';
  const reconnecting = live.phase === 'rejoining' || media?.connection === 'reconnecting';
  const others = people.filter((person) => !person.local);
  // Individual tracks: a person sharing from two devices shows two screens (#128).
  const screens = media?.screens ?? [];
  const cameras = media?.cameras ?? [];
  const me = people.find((person) => person.local);
  // Also while a shared screen switches mode (it is published again): the line and its choice stay in place.
  const sharingScreen = !!me?.screen || media?.devices.screen.state === 'on';
  const screenRefused = !sharingScreen && media?.devices.screen.state === 'denied' && !!media.devices.screen.note;
  const soundBlocked = !!media && media.connection === 'connected' && !media.canPlayAudio && !live.quiet && others.some((person) => person.mic);
  const shown = live.shown;
  const followingName = live.following ? live.nameOf(live.following) : null;
  const where = live.anchor;
  const status = connecting ? 'Connecting…' : reconnecting ? 'Reconnecting…' : live.quiet ? 'Quiet' : 'Live';

  const showThis = async () => {
    if (!presentable || showBusy) return;
    setShowBusy(true);
    try { await live.present(presentable); } finally { setShowBusy(false); }
  };

  const faces = (
    <span className="lv-faces lv-faces--room" aria-label={`In the call: ${namesLine(people.map((p) => p.userId), live.nameOf, live.meId)}`}>
      {people.slice(0, phone ? 3 : 5).map((person) => <FaceSound key={person.userId} live={live} person={person}><Face person={person} name={live.fullName(person.userId)} /></FaceSound>)}
      {people.length > (phone ? 3 : 5) ? <span className="lv-face lv-face--more">+{people.length - (phone ? 3 : 5)}</span> : null}
    </span>
  );

  const openInvite = () => { if (!inviteOpen) setInviteAs(stripOnly || phone ? 'sheet' : 'popover'); setInviteOpen(true); };
  const panel = <LivePanel live={live} presentable={presentable} onShow={() => { setMoreOpen(false); void showThis(); }} onClose={() => setMoreOpen(false)}
    {...(phone ? { onInvite: () => { setMoreOpen(false); openInvite(); } } : {})} />;
  const invitePanel = <InvitePanel live={live} invited={invited} onInvited={onInvited} onClose={() => setInviteOpen(false)} />;
  const openPanel = () => { if (!moreOpen) setMoreAs(stripOnly ? 'sheet' : 'popover'); setMoreOpen(true); };
  // Someone the space has who is not in the call: only then is there anything to invite, so the control is not shown otherwise.
  const canInvite = live.phase === 'in' && !live.quiet && peopleToInvite(live).length > 0;
  // Its starter alone in a call nobody else has joined (F-041 point 6): it says so; the way to invite someone is the strip's one control,
  // which on a phone, with no room for it in the row, is in this line while nobody has joined.
  const nobodyJoined = live.phase === 'in' && live.session?.createdBy === live.meId && !live.othersJoined && others.length === 0;

  return (
    <section className={`lv-bar${live.quiet ? ' is-quiet' : ''}${reconnecting ? ' is-reconnecting' : ''}`} aria-label="Call">
      <div className="lv-row">
        <span className="lv-row__lead" role="status" aria-live="polite">
          {connecting || reconnecting ? <Spinner /> : <LiveDot on={!live.quiet} />}
          <span className="lv-status">{status}</span>
        </span>
        <button type="button" className="lv-where" onClick={() => navigate(anchorPath(where), { state: { liveFollow: true } })}
          title={where.context.type === 'space' ? `Back to ${where.label}` : `Back to “${where.label}”`}>
          <span className="lv-where__t">{callTitle(where)}</span>
          {where.context.type === 'space' ? null : <span className="lv-where__k">{KIND_WORD[where.context.type]}</span>}
        </button>
        {!phone ? faces : null}
        <span className="lv-row__acts">
          {live.quiet ? (
            <Button variant="secondary" icon="hearing" onClick={() => live.setQuiet(false)}>Return</Button>
          ) : (
            <>
              {soundBlocked ? <Button variant="secondary" icon="hearing" onClick={() => void live.startAudio()}>Turn on sound</Button> : null}
              {!phone && presentable ? (
                <Button variant="quiet" icon="show" busy={showBusy} onClick={() => void showThis()} aria-disabled={live.phase !== 'in' || undefined}
                  data-tip={`Show “${presentable.label}” to everyone here`}>Show this</Button>
              ) : null}
              {!phone && screens.length ? (
                <Button variant="quiet" icon="screen" aria-pressed={live.stage.open} onClick={() => (live.stage.open ? live.closeStage() : live.openStage(screens[0]!.key))}>
                  {screens.length === 1 ? `${live.nameOf(screens[0]!.userId).split(' ')[0]}’s screen` : `${screens.length} screens`}
                </Button>
              ) : !phone && cameras.length && !screens.length ? (
                <Button variant="quiet" icon="video" aria-pressed={live.stage.open} onClick={() => (live.stage.open ? live.closeStage() : live.openStage(null))}>Cameras</Button>
              ) : null}
              {!phone && canInvite ? <Button ref={inviteRef} variant="quiet" icon="plus" aria-haspopup="dialog" aria-expanded={inviteOpen} onClick={openInvite}>Invite someone</Button> : null}
              <MicControl live={live} />
              {!phone ? <DeviceButton kind="camera" live={live} /> : null}
              {!phone && canPublishScreen() ? <DeviceButton kind="screen" live={live} /> : null}
            </>
          )}
          <IconButton ref={moreRef} icon="more" label="Call details and more" aria-expanded={moreOpen} aria-haspopup="dialog" onClick={() => { if (moreOpen) setMoreOpen(false); else openPanel(); }} />
          <Button variant="danger" icon={phone ? undefined : 'leave'} className="lv-leave" onClick={() => void live.leave()}>Leave</Button>
        </span>
      </div>

      {nobodyJoined && !live.quiet ? (
        <div className="lv-line" role="status">
          <Icon name="together" size={14} />
          <span className="lv-line__text">Nobody joined</span>
          {phone && canInvite ? <Button variant="quiet" aria-haspopup="dialog" onClick={openInvite}>Invite someone</Button> : null}
        </div>
      ) : null}
      {sharingScreen ? (
        <div className="lv-line lv-line--sharing" role="status">
          {/* What goes out, small (#1665): a whole screen shows this picture inside itself, so it is a still refreshed each second, not a stream. */}
          {me?.screen ? <SentPreview video={me.screen} /> : <span className="lv-dot lv-dot--share" aria-hidden="true" />}
          <span className="lv-line__text">You are sharing your screen. Everyone in the call can see it.
            {/* The browser or the person gave no sound with it (#1665): said once, in the line. */}
            {media?.screenSound === false ? <span className="lv-line__note">Your screen is shared without sound. To share sound, share a Chrome tab with Share tab audio on.</span> : null}</span>
          <ScreenModeChoice live={live} />
          <Button variant="quiet" onClick={() => void live.setDevice('screen', false)}>Stop sharing</Button>
        </div>
      ) : null}
      {screenRefused ? (
        // The system would not let the browser record the screen (macOS's Screen & System Audio Recording, #1665): how to allow it.
        <div className="lv-line" role="alert">
          <Icon name="screen" size={14} />
          <span className="lv-line__text">{media?.devices.screen.note}</span>
        </div>
      ) : null}
      {screens.length ? (
        // Someone shares a screen (F-041): one line says who, with View while the stage is closed, and a small live picture of the
        // screen that opens it (#1665).
        <div className="lv-line lv-line--screen" role="status">
          {live.stage.open ? <Icon name="screen" size={14} /> : (
            // A pointer's shortcut to the stage; View beside it is the one control for the keyboard and screen readers.
            <span className="lv-preview" aria-hidden="true" onClick={() => live.openStage(screens[0]?.key ?? null)}>
              <LiveVideo key={screens[0]!.key} video={screens[0]!} className="lv-preview__video" />
            </span>
          )}
          <span className="lv-line__text"><b>{namesLine([...new Set(screens.map((p) => p.userId))], live.nameOf, live.meId)}</b> {new Set(screens.map((p) => p.userId)).size === 1 ? 'is' : 'are'} sharing a screen</span>
          {live.stage.open ? null : <Button variant="secondary" onClick={() => live.openStage(screens[0]?.key ?? null)}>View</Button>}
        </div>
      ) : phone && cameras.length ? (
        <div className="lv-line">
          <Icon name="video" size={14} />
          <span className="lv-line__text">Cameras are on</span>
          <Button variant="quiet" onClick={() => live.openStage(null)}>View</Button>
        </div>
      ) : null}
      {live.screenStopped && !screens.some((screen) => screen.userId === live.screenStopped) ? (
        <div className="lv-line" role="status">
          <Icon name="screen" size={14} />
          <span className="lv-line__text">{live.nameOf(live.screenStopped).split(' ')[0]} stopped sharing</span>
        </div>
      ) : null}
      {shown && (shown.fresh || live.following) ? (
        <ShownLine live={live} />
      ) : null}
      {/* The followed person's Show has its own line with Stop following (C-79): no second line says the same. */}
      {followingName && !(shown && (shown.fresh || shown.presentation.createdBy === live.following)) ? (
        <div className="lv-line" role="status">
          <Icon name="follow" size={14} />
          <span className="lv-line__text">Following {followingName}: you move with what they show. Moving on your own stops it.</span>
          <Button variant="quiet" onClick={() => live.follow(null)}>Stop following</Button>
        </div>
      ) : null}

      {phone ? (
        // On a phone a new shared screen is offered, not opened (F-041): View or Not now.
        <Sheet open={!!live.screenOffer} onClose={live.dismissScreenOffer} label="Shared screen" className="lv-sheet">
          {live.screenOffer ? (
            <div className="lv-offer">
              {/* The screen itself, small and live (#1665): the same picture the stage shows. */}
              {screens.find((screen) => screen.key === live.screenOffer!.key) ? (
                <LiveVideo video={screens.find((screen) => screen.key === live.screenOffer!.key)!} className="lv-offer__video" aria-hidden="true" />
              ) : null}
              <p className="lv-offer__text"><b>{live.nameOf(live.screenOffer.userId).split(' ')[0]}</b> is sharing a screen</p>
              <Button variant="primary" onClick={() => live.openStage(live.screenOffer!.key)}>{`View ${live.nameOf(live.screenOffer.userId).split(' ')[0]}’s screen`}</Button>
              <Button variant="quiet" onClick={live.dismissScreenOffer}>Not now</Button>
            </div>
          ) : null}
        </Sheet>
      ) : null}
      {phone || moreAs === 'sheet' ? (
        <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} label="Call details" className="lv-sheet">{panel}</Sheet>
      ) : (
        <Popover open={moreOpen} onClose={() => setMoreOpen(false)} anchorRef={moreRef} label="Call details" className="lv-pop--panel">{panel}</Popover>
      )}
      {phone || inviteAs === 'sheet' ? (
        <Sheet open={inviteOpen} onClose={() => setInviteOpen(false)} label="Invite someone" className="lv-sheet lv-sheet--half">{invitePanel}</Sheet>
      ) : (
        <Popover open={inviteOpen} onClose={() => setInviteOpen(false)} anchorRef={inviteRef} label="Invite someone" className="lv-pop--panel">{invitePanel}</Popover>
      )}
    </section>
  );
}

const SCREEN_MODES: { id: ScreenMode; label: string; tip: string }[] = [
  { id: 'text', label: 'Sharp text', tip: 'Code and documents stay readable: up to 2560×1440, 15 frames a second' },
  { id: 'motion', label: 'Smooth motion', tip: 'For a moving demo or video: up to 1920×1080, 60 frames a second' },
];

/** How your screen is sent, chosen while you share; the next share starts the same way. */
function ScreenModeChoice({ live }: { live: LiveValue }) {
  const ref = useRef<HTMLDivElement>(null);
  const labelId = useId();
  const mode = live.media?.screenMode ?? 'text';
  const choose = (next: ScreenMode) => { if (next !== mode) void live.setScreenMode(next); };
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (!delta) return;
    event.preventDefault();
    const index = SCREEN_MODES.findIndex((item) => item.id === mode);
    const next = SCREEN_MODES[(index + delta + SCREEN_MODES.length) % SCREEN_MODES.length]!;
    choose(next.id);
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(`[data-screen-mode="${next.id}"]`)?.focus());
  };
  return (
    <div ref={ref} className="seg lv-line__seg" role="radiogroup" aria-labelledby={labelId} onKeyDown={move}>
      <span id={labelId} className="ui-vh">How your screen is sent</span>
      {SCREEN_MODES.map((item) => (
        <button key={item.id} type="button" role="radio" className="seg__b" data-screen-mode={item.id} data-tip={item.tip}
          aria-checked={mode === item.id} tabIndex={mode === item.id ? 0 : -1} onClick={() => choose(item.id)}>{item.label}</button>
      ))}
    </div>
  );
}

/** A still of what your shared screen sends, taken again each second (#1665): a live picture of a whole screen would film itself. */
function SentPreview({ video }: { video: VideoRef }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const attach = useRef(video.attach);
  useEffect(() => { attach.current = video.attach; });
  useEffect(() => {
    // The video is never on the page: only its frame, drawn into the small picture.
    const element = document.createElement('video');
    element.muted = true;
    element.playsInline = true;
    const detach = attach.current(element);
    void element.play().catch(() => undefined);
    const draw = () => {
      const target = canvas.current;
      const context = target?.getContext('2d');
      if (!target || !context || !element.videoWidth) return;
      target.width = 192;
      target.height = Math.round((192 * element.videoHeight) / element.videoWidth);
      context.drawImage(element, 0, 0, target.width, target.height);
    };
    element.addEventListener('loadeddata', draw, { once: true });
    const timer = window.setInterval(draw, 1000);
    return () => { window.clearInterval(timer); detach(); element.srcObject = null; };
  // A track published again (the other screen mode) is drawn from then on.
  }, [video.key, video.trackSid]);
  return <canvas ref={canvas} className="lv-preview lv-preview--sent" role="img" aria-label="What your screen sends" />;
}

function ShownLine({ live }: { live: LiveValue }) {
  const shown = live.shown!;
  const mine = shown.presentation.createdBy === live.meId;
  const who = live.nameOf(shown.presentation.createdBy);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Arrives calmly: a short fade and rise, no sound and no focus change. The same Show moving within a page does not arrive again.
    void play(ref.current, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], duration('--dur-in'), '--ease-out');
  }, [shown.presentation.createdBy, shown.presentation.ref.id]);
  const following = live.following === shown.presentation.createdBy;
  if (mine) return (
    // The presenter's own line says what happened and how it ends (C-79, #1661).
    <div ref={ref} className="lv-line lv-line--shown" role="status" aria-live="polite">
      <Icon name="show" size={14} />
      <span className="lv-line__text">
        You are showing <b>“{shown.fragment.label}”</b><span className="lv-row__muted"> · everyone here can open it or follow you</span>
      </span>
      <span className="lv-line__acts"><Button variant="quiet" onClick={() => void live.stopShowing()}>Stop showing</Button></span>
    </div>
  );
  return (
    <div ref={ref} className="lv-line lv-line--shown" role="status" aria-live="polite">
      <Icon name="show" size={14} />
      <span className="lv-line__text">
        {`${who} is showing `}<b>“{shown.fragment.label}”</b><span className="lv-row__muted"> · {shown.fragment.what}</span>
      </span>
      {shown.fragment.path ? (
        <span className="lv-line__acts">
          <Button variant="secondary" onClick={() => live.view(shown)}>View</Button>
          {following
            ? <Button variant="quiet" onClick={() => live.follow(null)}>Stop following</Button>
            : <Button variant="quiet" icon="follow" onClick={() => live.follow(shown.presentation.createdBy)}>Follow {who.split(' ')[0]}</Button>}
        </span>
      ) : null}
    </div>
  );
}
