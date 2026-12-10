import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Avatar, Button, duration, Icon, IconButton, MEDIA, Sheet, Spinner, play, useMediaQuery, useStripOnlyModal } from '../ui';
import { anchorPath, callTitle, KIND_WORD } from './anchors';
import { useLive, useLiveHere, type LiveValue } from './LiveProvider';
import { canPublishScreen } from './capture';
import type { MediaPerson, VideoRef } from './media';
import { LiveVideo } from './Video';
import { MicControl } from './AudioSettings';
import { CameraControl, PhoneCameraSheet } from './CameraPanel';
import { DeviceButton } from './DeviceButton';
import { FaceSound } from './ParticipantVolume';
import { InvitePanel, peopleToInvite, useInvited } from './InvitePanel';
import { LivePanel } from './LivePanel';
import { Popover } from './Popover';
import { LiveDot, namesLine } from './LiveEntry';
import { followersLine } from './callview-model';
import { said } from '../i18n/say';
import { canFullscreenCall, leaveCallFullscreen, toggleCallFullscreen, useCallFullscreen } from './fullscreen';
import { SignalBars } from './SignalBars';
import { PushOffer } from '../notifications/PushOffer';
import { Rich, useT } from '../i18n';

function Face({ person, name }: { person: MediaPerson; name: string }) {
  const t = useT('live');
  // The badge where the muted microphone goes: a weak connection (the signal bars, C-88) is the most important of the three, then sharing a
  // screen (F-041), then a muted microphone. A weak face is dimmed.
  return (
    <span className={`lv-face${person.speaking ? ' is-speaking' : ''}${person.weak ? ' is-weak' : ''}`} data-sharing={person.screen ? '' : undefined} data-quality={person.quality}>
      <Avatar name={name} id={person.userId} size="sm" tone={person.local ? 'me' : 'neutral'} />
      {person.weak ? <span className="lv-face__muted lv-face__weak"><SignalBars size={9} label={t('live.bar.weak')} /></span>
        : person.screen ? <span className="lv-face__muted lv-face__screen" aria-hidden="true"><Icon name="screen" size={9} /></span>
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
  const t = useT('live');
  const live = useLive();
  const { presentable } = useLiveHere();
  const navigate = useNavigate();
  // A phone held sideways (the window is wider than tall and under 500 px high) has the phone's strip: one row with the call's own buttons in it (C-87).
  const landscapePhone = useMediaQuery(MEDIA.phoneLandscape);
  const phone = useMediaQuery(MEDIA.phone) || landscapePhone;
  const fullscreen = useCallFullscreen();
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
  // While its preview is open the invitation is being answered (#1706): its Join opened the preview, which has its own Join and Cancel.
  if (live.phase === 'idle' && live.invitation && !live.preview) {
    const invitation = live.invitation;
    return (
      <section className="lv-bar lv-bar--invite" aria-label={t('live.bar.invitation')}>
        <div className="lv-row">
          <span className="lv-row__lead"><Avatar name={live.fullName(invitation.inviterId)} id={invitation.inviterId} size="sm" /></span>
          {invitation.anchor.context.type === 'space' ? (
            <p className="lv-row__text"><Rich area="live" k="live.bar.invitedSpace" values={{ who: live.nameOf(invitation.inviterId), place: invitation.anchor.label }}
              components={[<b />, <b />, <span className="lv-row__muted" />]} /></p>
          ) : (
            <p className="lv-row__text"><Rich area="live" k="live.bar.invitedOn" values={{ who: live.nameOf(invitation.inviterId), place: invitation.anchor.label, kind: invitation.anchor.context.type }}
              components={[<b />, <b />, <span className="lv-row__muted" />]} /></p>
          )}
          <span className="lv-row__acts">
            <Button variant="primary" onClick={() => void live.answerInvitation('join')}>{t('live.entry.join')}</Button>
            <Button variant="quiet" onClick={() => void live.answerInvitation('later')}>{t('live.bar.later')}</Button>
            <Button variant="quiet" icon="chat" onClick={() => void live.answerInvitation('text')}>{t('live.bar.replyInText')}</Button>
          </span>
        </div>
        {/* Someone calls the person: the one offer to turn notifications on may come here too, under the same conditions as on Home (#1243, F-041). */}
        <PushOffer userId={live.meId} ready />
      </section>
    );
  }

  if (live.phase === 'ended' && live.notice) {
    return (
      <section className="lv-bar lv-bar--ended" aria-label={t('live.entry.call')}>
        <div className="lv-row" role="status">
          <span className="lv-row__lead"><Icon name="together" size={16} /></span>
          <p className="lv-row__text">{live.notice}</p>
          <span className="lv-row__acts"><Button variant="quiet" onClick={live.dismissNotice}>{t('live.bar.dismiss')}</Button></span>
        </div>
      </section>
    );
  }

  // A call being started or joined: the strip is there from the click and says so (#1304); its devices and More come with the connection.
  if ((live.phase === 'starting' || live.phase === 'joining') && live.anchor) {
    const connectingTo = live.anchor;
    return (
      <section className="lv-bar" aria-label={t('live.entry.call')}>
        <div className="lv-row">
          <span className="lv-row__lead" role="status" aria-live="polite"><Spinner /><span className="lv-status">{t('live.bar.connecting')}</span></span>
          <button type="button" className="lv-where" onClick={() => navigate(anchorPath(connectingTo), { state: { liveFollow: true } })}
            title={t('live.bar.backTo', { kind: connectingTo.context.type === 'space' ? 'space' : 'other', label: connectingTo.label })}>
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
  const me = people.find((person) => person.local);
  // Also while a shared screen switches mode (it is published again): the line and its choice stay in place.
  const sharingScreen = !!me?.screen || media?.devices.screen.state === 'on';
  const screenRefused = !sharingScreen && media?.devices.screen.state === 'denied' && !!media.devices.screen.note;
  const soundBlocked = !!media && media.connection === 'connected' && !media.canPlayAudio && !live.quiet && others.some((person) => person.mic);
  const shown = live.shown;
  // The call view shows a shared screen big (Speaker, nobody else pinned over it): its own title says whose it is, so the line below does not (C-87).
  const pinnedPerson = !!live.pinned && people.some((person) => person.userId === live.pinned);
  const screenBig = live.stage.open && live.callMode === 'speaker' && screens.length > 0 && !pinnedPerson;
  const followingName = live.following ? live.nameOf(live.following) : null;
  const where = live.anchor;
  const status = connecting ? t('live.bar.connecting') : reconnecting ? t('live.bar.reconnecting') : live.quiet ? t('live.bar.quiet') : t('live.bar.live');

  const showThis = async () => {
    if (!presentable || showBusy) return;
    setShowBusy(true);
    try { await live.present(presentable); } finally { setShowBusy(false); }
  };

  const faces = (
    <span className="lv-faces lv-faces--room" aria-label={t('live.bar.inTheCall', { names: namesLine(people.map((p) => p.userId), live.nameOf, live.meId) })}>
      {people.slice(0, phone ? 3 : 5).map((person) => <FaceSound key={person.userId} live={live} person={person}><Face person={person} name={live.fullName(person.userId)} /></FaceSound>)}
      {people.length > (phone ? 3 : 5) ? <span className="lv-face lv-face--more">+{people.length - (phone ? 3 : 5)}</span> : null}
    </span>
  );

  // A sheet is drawn on the page, outside the element that is full screen: full screen ends when one opens.
  const openInvite = () => { if (!inviteOpen) setInviteAs(stripOnly || phone ? 'sheet' : 'popover'); if (stripOnly || phone) leaveCallFullscreen(); setInviteOpen(true); };
  const panel = <LivePanel live={live} presentable={presentable} onShow={() => { setMoreOpen(false); void showThis(); }} onClose={() => setMoreOpen(false)}
    {...(phone ? { onInvite: () => { setMoreOpen(false); openInvite(); } } : {})} />;
  const invitePanel = <InvitePanel live={live} invited={invited} onInvited={onInvited} onClose={() => setInviteOpen(false)} />;
  const openPanel = () => { if (!moreOpen) setMoreAs(stripOnly ? 'sheet' : 'popover'); if (stripOnly || phone) leaveCallFullscreen(); setMoreOpen(true); };
  // Someone the space has who is not in the call: only then is there anything to invite, so the control is not shown otherwise.
  const canInvite = live.phase === 'in' && !live.quiet && peopleToInvite(live).length > 0;
  // Its starter alone in a call nobody else has joined (F-041 point 6): it says so; the way to invite someone is the strip's one control,
  // which on a phone, with no room for it in the row, is in this line while nobody has joined.
  const nobodyJoined = live.phase === 'in' && live.session?.createdBy === live.meId && !live.othersJoined && others.length === 0;

  return (
    <section className={`lv-bar${live.quiet ? ' is-quiet' : ''}${reconnecting ? ' is-reconnecting' : ''}`} aria-label={t('live.entry.call')}>
      <div className="lv-row">
        <span className="lv-row__lead" role="status" aria-live="polite">
          {connecting || reconnecting ? <Spinner /> : <LiveDot on={!live.quiet} />}
          <span className="lv-status">{status}</span>
        </span>
        <button type="button" className="lv-where" onClick={() => navigate(anchorPath(where), { state: { liveFollow: true } })}
          title={t('live.bar.backTo', { kind: where.context.type === 'space' ? 'space' : 'other', label: where.label })}>
          <span className="lv-where__t">{callTitle(where)}</span>
          {where.context.type === 'space' ? null : <span className="lv-where__k">{KIND_WORD[where.context.type]}</span>}
        </button>
        {!phone ? faces : null}
        <span className="lv-row__acts">
          {live.quiet ? (
            <Button variant="secondary" icon="hearing" onClick={() => live.setQuiet(false)}>{t('live.bar.return')}</Button>
          ) : (
            <>
              {soundBlocked ? <Button variant="secondary" icon="hearing" onClick={() => void live.startAudio()}>{t('live.bar.turnOnSound')}</Button> : null}
              {!phone && presentable ? (
                <Button variant="quiet" icon="show" busy={showBusy} onClick={() => void showThis()} aria-disabled={live.phase !== 'in' || undefined}
                  data-tip={t('live.bar.showTip', { label: presentable.label })}>{t('live.bar.showThis')}</Button>
              ) : null}
              {!phone && canInvite ? <Button ref={inviteRef} variant="quiet" icon="plus" aria-haspopup="dialog" aria-expanded={inviteOpen} onClick={openInvite}>{t('live.bar.invite')}</Button> : null}
              {landscapePhone && live.stage.open ? (
                // Sideways, the call view has no bar of its own: its full screen and Back to work are in this row (C-87).
                <>
                  {screenBig && canFullscreenCall() ? <IconButton icon={fullscreen ? 'full-exit' : 'full'} label={fullscreen ? t('live.bar.exitFullScreen') : t('live.bar.fullScreen')} onClick={() => void toggleCallFullscreen()} /> : null}
                  <Button variant="quiet" icon="chevron-left" onClick={live.closeStage}>{t('live.entry.backToWork')}</Button>
                </>
              ) : null}
              <MicControl live={live} />
              {!phone ? <CameraControl live={live} /> : null}
              {!phone && canPublishScreen() ? <DeviceButton kind="screen" live={live} /> : null}
            </>
          )}
          <IconButton ref={moreRef} icon="more" label={t('live.bar.details')} aria-expanded={moreOpen} aria-haspopup="dialog" onClick={() => { if (moreOpen) setMoreOpen(false); else openPanel(); }} />
          <Button variant="danger" icon={phone ? undefined : 'leave'} className="lv-leave" onClick={() => void live.leave()}>{t('live.bar.leave')}</Button>
        </span>
      </div>

      {phone ? <PhoneCameraSheet live={live} /> : null}
      {me?.weak && !reconnecting ? (
        // Only for you, and in no other words (C-88, the founder's calls mockup): it goes by itself when the link recovers.
        <div className="lv-line lv-line--weak" role="status">
          <SignalBars size={14} />
          <span className="lv-line__text"><b>{t('live.bar.weakLine')}</b></span>
        </div>
      ) : null}
      {nobodyJoined && !live.quiet ? (
        <div className="lv-line" role="status">
          <Icon name="together" size={14} />
          <span className="lv-line__text">{t('live.bar.nobodyJoined')}</span>
          {phone && canInvite ? <Button variant="quiet" aria-haspopup="dialog" onClick={openInvite}>{t('live.bar.invite')}</Button> : null}
        </div>
      ) : null}
      {sharingScreen ? (
        <div className="lv-line lv-line--sharing" role="status">
          {/* What goes out, small (#1665): a whole screen shows this picture inside itself, so it is a still refreshed each second, not a stream. */}
          {me?.screen ? <SentPreview video={me.screen} /> : <span className="lv-dot lv-dot--share" aria-hidden="true" />}
          {/* One sentence and Stop sharing (the founder's calls mockup, 2026-12-08): what everyone sees, and "with sound" only when
              its sound goes too. How the screen is sent is chosen in ⋯. */}
          <span className="lv-line__text"><b>{t('live.bar.everyoneSees', { surface: media?.screenSurface && media.screenSurface in SURFACES ? media.screenSurface : 'other' })}</b>
            {media?.screenSound ? <span className="lv-row__muted">{t('live.bar.withSound')}</span> : null}</span>
          <Button variant="quiet" onClick={() => void live.setDevice('screen', false)}>{t('live.bar.stopSharing')}</Button>
        </div>
      ) : null}
      {screenRefused ? (
        // The system would not let the browser record the screen (macOS's Screen & System Audio Recording, #1665): how to allow it.
        <div className="lv-line" role="alert">
          <Icon name="screen" size={14} />
          <span className="lv-line__text">{media?.devices.screen.note ? said(t, media.devices.screen.note) : null}</span>
        </div>
      ) : null}
      {screens.length && !screenBig ? (
        // Someone shares a screen (F-041): one line says who, with View while the call view is not showing it, and a small live picture of the
        // screen that opens it (#1665).
        <div className="lv-line lv-line--screen" role="status">
          {/* A pointer's shortcut to the call view; View beside it is the one control for the keyboard and screen readers. */}
          <span className="lv-preview" aria-hidden="true" onClick={() => live.openStage(screens[0]?.key ?? null)}>
            <LiveVideo key={screens[0]!.key} video={screens[0]!} className="lv-preview__video" />
          </span>
          <span className="lv-line__text"><Rich area="live" k="live.bar.isSharing" values={{ names: namesLine([...new Set(screens.map((p) => p.userId))], live.nameOf, live.meId), count: new Set(screens.map((p) => p.userId)).size }} components={[<b />]} /></span>
          <Button variant="secondary" onClick={() => live.openStage(screens[0]?.key ?? null)}>{t('live.bar.view')}</Button>
        </div>
      ) : null}
      {live.screenStopped && !screens.some((screen) => screen.userId === live.screenStopped) ? (
        <div className="lv-line" role="status">
          <Icon name="screen" size={14} />
          <span className="lv-line__text">{t('live.bar.stoppedSharing', { name: live.nameOf(live.screenStopped).split(' ')[0]! })}</span>
        </div>
      ) : null}
      {shown && (shown.fresh || live.following) ? (
        <ShownLine live={live} />
      ) : null}
      {followingName ? (
        <div className="lv-line" role="status">
          <Icon name="follow" size={14} />
          <span className="lv-line__text">{t('live.bar.following', { name: followingName })}</span>
          {/* The followed person's Show line above carries Stop following (C-79; the calls mockup's row 7): this line only says what
              following does, so there is one Stop following. */}
          {shown && shown.presentation.createdBy === live.following && shown.fragment.path ? null
            : <Button variant="quiet" onClick={() => live.follow(null)}>{t('live.bar.stopFollowing')}</Button>}
        </div>
      ) : null}

      {phone ? (
        // On a phone a new shared screen is offered, not opened (F-041): View or Not now.
        <Sheet open={!!live.screenOffer} onClose={live.dismissScreenOffer} label={t('live.bar.sharedScreen')} className="lv-sheet">
          {live.screenOffer ? (
            <div className="lv-offer">
              {/* The screen itself, small and live (#1665): the same picture the stage shows. */}
              {screens.find((screen) => screen.key === live.screenOffer!.key) ? (
                <LiveVideo video={screens.find((screen) => screen.key === live.screenOffer!.key)!} className="lv-offer__video" aria-hidden="true" />
              ) : null}
              <p className="lv-offer__text"><Rich area="live" k="live.bar.offerSharing" values={{ name: live.nameOf(live.screenOffer.userId).split(' ')[0]! }} components={[<b />]} /></p>
              <Button variant="primary" onClick={() => live.openStage(live.screenOffer!.key)}>{t('live.bar.viewScreen', { name: live.nameOf(live.screenOffer.userId).split(' ')[0]! })}</Button>
              <Button variant="quiet" onClick={live.dismissScreenOffer}>{t('live.bar.notNow')}</Button>
            </div>
          ) : null}
        </Sheet>
      ) : null}
      {phone || moreAs === 'sheet' ? (
        <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} label={t('live.bar.callDetails')} className="lv-sheet">{panel}</Sheet>
      ) : (
        <Popover open={moreOpen} onClose={() => setMoreOpen(false)} anchorRef={moreRef} label={t('live.bar.callDetails')} className="lv-pop--panel">{panel}</Popover>
      )}
      {phone || inviteAs === 'sheet' ? (
        <Sheet open={inviteOpen} onClose={() => setInviteOpen(false)} label={t('live.bar.invite')} className="lv-sheet lv-sheet--half">{invitePanel}</Sheet>
      ) : (
        <Popover open={inviteOpen} onClose={() => setInviteOpen(false)} anchorRef={inviteRef} label={t('live.bar.invite')} className="lv-pop--panel">{invitePanel}</Popover>
      )}
    </section>
  );
}

/** What the sharer picked, in their line (`displaySurface`); a browser that does not say gets "your screen" (the message's `other`). */
const SURFACES: Record<string, true> = { monitor: true, window: true, browser: true };

/** A still of what your shared screen sends, taken again each second (#1665): a live picture of a whole screen would film itself. */
function SentPreview({ video }: { video: VideoRef }) {
  const t = useT('live');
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
  return <canvas ref={canvas} className="lv-preview lv-preview--sent" role="img" aria-label={t('live.bar.sentLabel')} />;
}

function ShownLine({ live }: { live: LiveValue }) {
  const t = useT('live');
  const shown = live.shown!;
  const mine = shown.presentation.createdBy === live.meId;
  const who = live.nameOf(shown.presentation.createdBy);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Arrives calmly: a short fade and rise, no sound and no focus change. The same Show moving within a page does not arrive again.
    void play(ref.current, [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], duration('--dur-in'), '--ease-out');
  }, [shown.presentation.createdBy, shown.presentation.ref.id]);
  const following = live.following === shown.presentation.createdBy;
  // Who follows the presenter (C-87, #1722): each follower's own call field, read from the room, so it changes the moment someone starts or stops.
  const followers = mine ? (live.media?.people ?? []).filter((person) => !person.local && person.following === live.meId).map((person) => person.userId) : [];
  const followersSay = followersLine(followers, { fullName: live.fullName });
  const followersText = followersSay ? said(t, followersSay) : null;
  if (mine) return (
    // The presenter's own line says what happened and how it ends (C-79, #1661).
    <div ref={ref} className="lv-line lv-line--shown" role="status" aria-live="polite">
      <Icon name="show" size={14} />
      <span className="lv-line__text">
        <Rich area="live" k="live.bar.youShowing" values={{ label: shown.fragment.label }} components={[<b />]} /><span className="lv-row__muted"> · {shown.fragment.what}</span>
        {followersText ? <span className="lv-row__muted lv-line__followers"> · {followersText}</span> : null}
      </span>
      <span className="lv-line__acts"><Button variant="quiet" onClick={() => void live.stopShowing()}>{t('live.bar.stopShowing')}</Button></span>
    </div>
  );
  return (
    <div ref={ref} className="lv-line lv-line--shown" role="status" aria-live="polite">
      <Icon name="show" size={14} />
      <span className="lv-line__text">
        <Rich area="live" k="live.bar.isShowing" values={{ who, label: shown.fragment.label }} components={[<b />]} /><span className="lv-row__muted"> · {shown.fragment.what}</span>
      </span>
      {shown.fragment.path ? (
        <span className="lv-line__acts">
          <Button variant="secondary" onClick={() => live.view(shown)}>{t('live.bar.view')}</Button>
          {following
            ? <Button variant="quiet" onClick={() => live.follow(null)}>{t('live.bar.stopFollowing')}</Button>
            : <Button variant="quiet" icon="follow" onClick={() => live.follow(shown.presentation.createdBy)}>{t('live.bar.follow', { name: who.split(' ')[0]! })}</Button>}
        </span>
      ) : null}
    </div>
  );
}
