import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useT, type T } from '../i18n';
import { said } from '../i18n/say';
import { Avatar, Button, Icon, IconButton, MEDIA, Sheet, Spinner, useMediaQuery } from '../ui';
import { Option, Select } from '../ui/Select';
import { AudioPanel, useLevelWord } from './AudioSettings';
import { useAudioSnapshot, useCameraSnapshot } from './audio-settings-state';
import { callTitle } from './anchors';
import { useNow } from './callLines';
import { CameraPanel } from './CameraPanel';
import { BACKGROUNDS, backgroundKey } from './camera-prefs';
import { DEVICE, deviceLabel } from './DeviceButton';
import { audienceOf, namesLine } from './LiveEntry';
import { useLive, type LiveValue, type PreviewRequest } from './LiveProvider';
import { Popover } from './Popover';
import type { PreviewSession, PreviewSnapshot } from './preview';
import { usePreviewSnapshot } from './preview-state';
import { deviceName } from '../i18n/say';
import { LiveVideo } from './Video';
import './audio-settings.css';
import './call-preview.css';

/**
 * The preview before a call (#1706, C-86; drawn in docs/design/final/README.md, "A preview before every join"): your camera and microphone as
 * they are, before anyone else sees or hears them. Every way into a call opens it first, and its **Join** (**Start call** for a call being
 * started) is where the call is joined or started and its notices go out. Nothing is sent before: the tracks are local, and Join publishes
 * these same tracks. On a computer it is the pane under the header, where the call view will be (not a modal); on a phone a full-height sheet.
 */

const minutes = (from: string, now: number) => Math.max(1, Math.round((now - Date.parse(from)) / 60_000));

/** The words under the place: who is in the call and for how long, or for a call being started, who can join. */
function who(t: T, live: LiveValue, request: PreviewRequest, now: number): { ids: string[]; words: string } {
  if (request.kind === 'start') return { ids: [], words: audienceOf(live.people, live.meId) };
  const { session } = request;
  if (session.participants === null) return { ids: [], words: t('call.preview.unknownWho') };
  const ids = session.participants.map((person) => person.userId).filter((id) => id !== live.meId);
  if (!ids.length) return { ids, words: t('call.preview.nobody', { minutes: minutes(session.createdAt, now) }) };
  return { ids, words: t('call.preview.inCall', { count: ids.length, names: namesLine(ids, live.nameOf, live.meId), minutes: minutes(session.createdAt, now) }) };
}

/** Your camera, large and mirrored; while it is off, your face on a quiet ground. */
function Tile({ live, preview }: { live: LiveValue; preview: PreviewSnapshot | null }) {
  const t = useT('call');
  const video = preview?.video ?? null;
  return (
    <div className={`lv-tile lv-prev__cam${video ? ' has-video' : ' is-off'}`}>
      {video ? <LiveVideo video={video} className="lv-tile__video is-mirror" /> : (
        <span className="lv-prev__face"><Avatar name={live.fullName(live.meId)} id={live.meId} size="lg" tone="me" /></span>
      )}
      <span className="lv-tile__name"><span>{t('call.you')}</span></span>
    </div>
  );
}

/** The microphone's level and its word, which is its text alternative: "Off" while the microphone is, so the line never moves. */
function PreviewMeter({ session, state }: { session: PreviewSession; state: PreviewSnapshot['meter'] }) {
  const t = useT('call');
  const fill = useRef<HTMLSpanElement>(null);
  const word = useLevelWord(state === 'live', () => session.level(), fill);
  const text = state === 'live' ? (word === 'Speaking' ? t('call.meter.speaking') : t('call.meter.quiet')) : state === 'starting' ? t('call.meter.starting') : state === 'unavailable' ? t('call.notAvailable') : t('call.meter.off');
  return (
    <span className="lv-meter__row lv-prev__meter">
      <span className="lv-meter__track" role="img" aria-label={t('call.meter.level', { word: text })}><span ref={fill} className="lv-meter__fill" /></span>
      <span className="lv-meter__word" aria-hidden="true">{text}</span>
    </span>
  );
}

/** The strip's own device button in the preview: never "on" unless the capture really runs. */
function PreviewDevice({ kind, preview, session }: { kind: 'mic' | 'camera'; preview: PreviewSnapshot | null; session: PreviewSession | null }) {
  const t = useT('call');
  const tLive = useT('live'); // the notes about a device are `live`'s words
  const status = preview?.[kind] ?? { state: 'off' as const, note: null };
  const on = status.state === 'on';
  const problem = ['denied', 'missing', 'busy', 'failed', 'unsupported'].includes(status.state);
  const label = deviceLabel(t, kind, status, on);
  return (
    <button type="button" className={`lv-dev lv-dev--${kind}${on ? ' is-on' : ''}${problem ? ' is-problem' : ''}`} aria-pressed={on} aria-label={label}
      data-tip={status.note ? said(tLive, status.note) : label} aria-disabled={!session || status.state === 'starting' || undefined}
      onClick={() => { if (session && status.state !== 'starting') void session.setDevice(kind, !on); }}>
      {status.state === 'starting' ? <Spinner /> : <Icon name={on ? DEVICE[kind].on : DEVICE[kind].off} size={16} />}
      {problem ? <span className="lv-dev__badge" aria-hidden="true">!</span> : null}
    </button>
  );
}

/** What the browser said about a device that would not start, in the quiet line the strip uses: the one line of the preview that can be a fifth. */
function Problem({ preview }: { preview: PreviewSnapshot | null }) {
  const t = useT('live');
  const note = [preview?.mic, preview?.camera].find((status) => status && status.state !== 'on' && status.state !== 'starting' && status.note)?.note;
  return note ? <p className="lv-prev__problem" role="status"><Icon name="alert" size={14} />{said(t, note)}</p> : null;
}

/**
 * The preview's parts, in the layout of a computer or of a phone. Join and Cancel are here and nowhere else; the microphone's row opens the
 * very same Audio settings as the strip's (a popover on a computer, a sheet on a phone), the background's row the Camera choice.
 */
function Parts({ live, request, phone, join }: { live: LiveValue; request: PreviewRequest; phone: boolean; join: RefObject<HTMLButtonElement | null> }) {
  const t = useT('call');
  const session = live.previewSession;
  const preview = usePreviewSnapshot(session);
  const audioSnap = useAudioSnapshot(live.audio);
  const cameraSnap = useCameraSnapshot(live.camera);
  const now = useNow(request.kind === 'join');
  const joining = request.kind === 'start' ? t('call.preview.start') : t('call.preview.join');
  const here = who(t, live, request, now);
  const [audioOpen, setAudioOpen] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const micButton = useRef<HTMLButtonElement>(null);
  const starting = preview?.mic.state === 'starting' || preview?.camera.state === 'starting' || !!cameraSnap?.preparing;
  // Focus starts on Join (the pane here, the sheet through its `initialFocus`): Enter joins, and Escape cancels.
  useLayoutEffect(() => { if (!phone) join.current?.focus({ preventScroll: true }); }, [phone, join]);

  const micDevice = audioSnap?.inputs.find((device) => device.id === audioSnap.inputId);
  const micName = micDevice ? deviceName(t, micDevice) : t('call.default');
  const place = request.anchor ? callTitle(request.anchor) : request.kind === 'join' ? t('call.preview.place') : '';
  const faces = here.ids.slice(0, 3).map((id) => <Avatar key={id} name={live.fullName(id)} id={id} size="sm" />);
  const bg = cameraSnap?.background ?? 'none';
  const backgroundNote = cameraSnap?.preparing ? t('call.camera.preparing', { exposed: 'no' }) : cameraSnap?.slow ? t('call.camera.slow') : null;

  const actions = (
    <div className="lv-prev__acts">
      <Button ref={join} variant="primary" busy={starting} onClick={() => void live.confirmPreview()}>{joining}</Button>
      {phone ? null : <Button variant="quiet" onClick={live.cancelPreview}>{t('call.cancel')}</Button>}
    </div>
  );
  const line = <p className="lv-prev__line">{t('call.preview.nothingSent')}</p>;
  const audio = live.audio ? (
    phone
      ? <Sheet open={audioOpen} onClose={() => setAudioOpen(false)} label={t('call.audioSettings')} className="lv-sheet"><AudioPanel live={live} onClose={() => setAudioOpen(false)} /></Sheet>
      : <Popover open={audioOpen} onClose={() => setAudioOpen(false)} anchorRef={micButton} label={t('call.audioSettings')} align="start" className="lv-pop--audio lv-pop--prev"><AudioPanel live={live} onClose={() => setAudioOpen(false)} /></Popover>
  ) : null;

  if (phone) {
    return (
      <>
        <Tile live={live} preview={preview} />
        <div className="lv-prev__buttons">
          <PreviewDevice kind="mic" preview={preview} session={session} />
          <PreviewDevice kind="camera" preview={preview} session={session} />
          {cameraSnap?.several ? <IconButton icon="refresh" label={t('call.preview.switchCamera')} onClick={() => void live.camera?.next()} className="lv-prev__switch" /> : null}
        </div>
        {session ? <PreviewMeter session={session} state={preview?.meter ?? 'off'} /> : null}
        <Problem preview={preview} />
        <ul className="lv-prev__list">
          <li>
            <button ref={micButton} type="button" className="lv-audio-row" aria-haspopup="dialog" onClick={() => setAudioOpen(true)}>
              <span className="lv-audio-row__b"><b>{t('call.microphone')}</b><span>{micName}</span></span>
              <Icon name="chevron-right" size={14} />
            </button>
          </li>
          <li>
            <button type="button" className="lv-audio-row" aria-haspopup="dialog" onClick={() => setCameraOpen(true)}>
              <span className="lv-audio-row__b"><b>{t('call.background')}</b><span>{cameraSnap?.canBackground === false ? t('call.notAvailable') : t(backgroundKey(bg))}</span></span>
              <Icon name="chevron-right" size={14} />
            </button>
          </li>
        </ul>
        <div className="lv-prev__who">
          {faces.length ? <span className="lv-prev__faces">{faces}</span> : null}
          <span>{here.words}</span>
        </div>
        {actions}
        {line}
        {audio}
        <Sheet open={cameraOpen} onClose={() => setCameraOpen(false)} label={t('call.cameraSettings')} className="lv-sheet">
          <CameraPanel live={live} onClose={() => setCameraOpen(false)} />
        </Sheet>
      </>
    );
  }

  return (
    <>
      <Tile live={live} preview={preview} />
      <div className="lv-prev__col">
        <h2 className="lv-prev__place">{place}</h2>
        <div className="lv-prev__who">
          {faces.length ? <span className="lv-prev__faces">{faces}</span> : null}
          <span>{here.words}</span>
        </div>
        <div className="lv-prev__row">
          <PreviewDevice kind="camera" preview={preview} session={session} />
          <Select aria-label={t('call.camera')} className="lv-prev__select" value={cameraSnap?.deviceId ?? 'default'} onChange={(id) => void live.camera?.setDevice(id)}>
            {(cameraSnap?.devices ?? [{ id: 'default', label: t('call.default') }]).map((device) => <Option key={device.id} value={device.id}>{deviceName(t, device)}</Option>)}
          </Select>
        </div>
        <div className="lv-prev__row">
          <span className="lv-prev__icon" aria-hidden="true"><Icon name="image" size={16} /></span>
          {cameraSnap?.canBackground === false ? <span className="lv-prev__plain">{t('call.camera.noBackground')}</span> : (
            <Select aria-label={t('call.background')} className="lv-prev__select lv-prev__bg" style={{ '--lv-bg-prefix': JSON.stringify(t('call.camera.bgPrefix')) } as CSSProperties} value={bg} onChange={(id) => void live.camera?.setBackground(id as typeof bg)}>
              {BACKGROUNDS.map((item) => <Option key={item.id} value={item.id}>{t(item.key)}</Option>)}
            </Select>
          )}
        </div>
        {backgroundNote ? <p className="lv-prev__problem" role="status"><Icon name="alert" size={14} />{backgroundNote}</p> : null}
        <div className="lv-prev__row lv-prev__anchor">
          <PreviewDevice kind="mic" preview={preview} session={session} />
          <button ref={micButton} type="button" className="ui-select lv-prev__select lv-prev__mic" aria-label={t('call.audioSettings')} aria-haspopup="dialog" aria-expanded={audioOpen}
            onClick={() => setAudioOpen((open) => !open)}>
            <span className="ui-select__value">{micName}</span>
            <Icon name="chevron-down" size={14} className="ui-select__chev" />
          </button>
          {audio}
        </div>
        {session ? <PreviewMeter session={session} state={preview?.meter ?? 'off'} /> : null}
        <Problem preview={preview} />
        {actions}
        {line}
      </div>
    </>
  );
}

/** Enter joins unless a select or a menu has it (then it chooses); Escape is Cancel, after what is open inside has closed. */
function useKeys(live: LiveValue) {
  return (event: KeyboardEvent<HTMLElement>) => {
    // React's events cross portals: a list or sheet opened from here is not this surface's.
    if (event.defaultPrevented || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    // An open select or menu has its own Escape (it closes first); the preview's Cancel is the next one.
    if (event.key === 'Escape') {
      if (event.target instanceof Element && event.target.closest('[aria-expanded="true"]')) return;
      event.stopPropagation();
      live.cancelPreview();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (event.target instanceof Element && event.target.closest('button, a, input, textarea, select, [role="combobox"], [role="option"], [role="listbox"], [role="radio"], [role="dialog"]')) return;
    event.preventDefault();
    void live.confirmPreview();
  };
}

/** Where the call view will be: over the work area under the header, as the stage is, and not a modal (the header and the strip stay usable). */
function Pane({ live, request }: { live: LiveValue; request: PreviewRequest }) {
  const t = useT('call');
  const root = useRef<HTMLElement>(null);
  const join = useRef<HTMLButtonElement>(null);
  const onKeyDown = useKeys(live);
  // The work under it is not reachable by Tab or a reader while it is covered.
  useEffect(() => {
    const here = root.current;
    const siblings = [...(here?.parentElement?.children ?? [])].filter((node): node is HTMLElement => node instanceof HTMLElement && node !== here && !node.inert);
    for (const node of siblings) node.inert = true;
    return () => { for (const node of siblings) node.inert = false; };
  }, []);
  return (
    <section ref={root} className="lv-prev" tabIndex={-1} aria-label={request.kind === 'start' ? t('call.preview.startTitle') : t('call.preview.joinTitle')} onKeyDown={onKeyDown}>
      <div className="lv-prev__in"><Parts live={live} request={request} phone={false} join={join} /></div>
    </section>
  );
}

/** A phone: one full-height sheet with the panel header, the place under the title, and ×. */
function PhoneSheet({ live, request }: { live: LiveValue; request: PreviewRequest }) {
  const t = useT('call');
  const onKeyDown = useKeys(live);
  const join = useRef<HTMLButtonElement>(null);
  const title = request.kind === 'start' ? t('call.preview.startTitle') : t('call.preview.joinTitle');
  const place: ReactNode = request.anchor ? callTitle(request.anchor) : '';
  return (
    <Sheet open onClose={live.cancelPreview} label={title} className="lv-sheet lv-prev-sheet" initialFocus={join}>
      <div className="lv-panel lv-prev__sheet" onKeyDown={onKeyDown}>
        <header className="lv-panel__head">
          <IconButton icon="x" label={t('call.cancel')} onClick={live.cancelPreview} className="lv-panel__close" />
          <h2 className="lv-panel__t">{title}</h2>
          <p className="lv-panel__k">{place}</p>
        </header>
        <div className="lv-prev__body"><Parts live={live} request={request} phone join={join} /></div>
      </div>
    </Sheet>
  );
}

export function CallPreview() {
  const live = useLive();
  const phone = useMediaQuery(MEDIA.phone);
  const request = live.preview;
  if (!request) return null;
  return phone ? <PhoneSheet live={live} request={request} /> : <Pane live={live} request={request} />;
}
