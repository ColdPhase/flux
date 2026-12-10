import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useT } from '../i18n';
import { Avatar, Icon, IconButton, MEDIA, Sheet, Spinner, useMediaQuery, useStripOnlyModal } from '../ui';
import { Option, Select } from '../ui/Select';
import { closeCameraSettings, openCameraSettings, toggleCameraSettings, useAudioSettingsOpen, useCameraSettingsOpen, useCameraSnapshot } from './audio-settings-state';
import { BACKGROUNDS, type Background } from './camera-prefs';
import { DeviceButton } from './DeviceButton';
import type { LiveValue } from './LiveProvider';
import { Popover } from './Popover';
import { usePreviewSnapshot } from './preview-state';
import { deviceName, said } from '../i18n/say';
import { LiveVideo } from './Video';
import tileNone from '../../background/background-tile-none.webp?no-inline';
import tileBlur from '../../background/background-tile-blur.webp?no-inline';
import tileSand from '../../background/background-tile-sand.webp?no-inline';
import tileSlate from '../../background/background-tile-slate.webp?no-inline';
import './audio-settings.css';
import './camera.css';

/** A small picture of what each choice does behind a person: made for Flux (`background/make_pictures.py`). */
const TILES: Record<Background, string> = { none: tileNone, blur: tileBlur, sand: tileSand, slate: tileSlate };

/** Your picture, mirrored, with the camera it comes from: the call's own when it is sending, else the preview's, else your face on a quiet ground. */
function CameraPicture({ live }: { live: LiveValue }) {
  const t = useT('call');
  const preview = usePreviewSnapshot(live.previewSession);
  const own = live.media?.cameras.find((camera) => camera.local) ?? preview?.video ?? null;
  return (
    <div className={`lv-tile lv-camera__pic${own ? ' has-video' : ' is-off'}`}>
      {own ? <LiveVideo video={own} className="lv-tile__video is-mirror" second /> : (
        <span className="lv-camera__off"><Avatar name={live.fullName(live.meId)} id={live.meId} size="lg" tone="me" /></span>
      )}
      <span className="lv-tile__name"><span>{t('call.you')}</span></span>
    </div>
  );
}

/** Four equal tiles, a radio group: arrow keys move between them and choose, as in any radio group. */
function BackgroundTiles({ value, onChange }: { value: Background; onChange(next: Background): void }) {
  const t = useT('call');
  const group = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent<HTMLElement>) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const at = BACKGROUNDS.findIndex((item) => item.id === value);
    const next = BACKGROUNDS[(at + step + BACKGROUNDS.length) % BACKGROUNDS.length]!;
    onChange(next.id);
    group.current?.querySelector<HTMLElement>(`[data-background="${next.id}"]`)?.focus();
  };
  return (
    <div ref={group} className="lv-camera__tiles" role="radiogroup" aria-label={t('call.background')} onKeyDown={move}>
      {BACKGROUNDS.map((item) => (
        <button key={item.id} type="button" role="radio" aria-checked={value === item.id} tabIndex={value === item.id ? 0 : -1}
          data-background={item.id} className="lv-camera__tile" onClick={() => onChange(item.id)}>
          <img src={TILES[item.id]} alt="" width={84} height={63} draggable={false} />
          <span>{t(item.key)}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * The camera's device and its background, one choice (#1708, drawn in docs/design/final/README.md, "Camera and background"): in a popover under
 * the strip, or a sheet. It holds in the preview and in the call, and is remembered on this browser. Everything here is this person's own and
 * local: nothing is sent to anyone, and a background is made on the device, before anything is sent.
 */
export function CameraPanel({ live, onClose }: { live: LiveValue; onClose(): void }) {
  const t = useT('call');
  const camera = live.camera;
  const snap = useCameraSnapshot(camera);
  const heading = useId();
  if (!camera || !snap) return null;
  return (
    <div className="lv-panel lv-audio lv-camera">
      <header className="lv-panel__head">
        <IconButton icon="x" label={t('call.camera.close')} onClick={onClose} className="lv-panel__close" />
        <h2 className="lv-panel__t">{t('call.camera')}</h2>
      </header>
      {snap.notice ? <p className="lv-audio__notice" role="status"><Icon name="alert" size={14} />{said(t, snap.notice)}</p> : null}

      <section className="lv-panel__sec">
        <Select aria-label={t('call.camera')} className="lv-audio__select" value={snap.deviceId} onChange={(id) => void camera.setDevice(id)} data-autofocus>
          {snap.devices.map((device) => <Option key={device.id} value={device.id}>{deviceName(t, device)}</Option>)}
        </Select>
        <CameraPicture live={live} />
      </section>

      <section className="lv-panel__sec" aria-labelledby={heading}>
        <h3 id={heading}>{t('call.background')}</h3>
        {snap.canBackground ? (
          <>
            <BackgroundTiles value={snap.background} onChange={(next) => void camera.setBackground(next)} />
            {snap.preparing ? (
              <p className="lv-camera__state" role="status"><Spinner />{t('call.camera.preparing', { exposed: snap.exposed ? 'yes' : 'no' })}</p>
            ) : null}
            {snap.slow ? <p className="lv-help" role="status"><Icon name="alert" size={14} /><span>{t('call.camera.slow')}</span></p> : null}
          </>
        ) : <p className="lv-help"><span>{t('call.camera.noBackground')}</span></p>}
      </section>
      <p className="lv-camera__lock"><Icon name="lock" size={12} />{t('call.camera.lock')}</p>
    </div>
  );
}

/**
 * The strip's camera: its button, and on a computer a small arrow that opens the Camera choice, as the microphone's does. The choice is a popover
 * under the strip, or a sheet where the strip's popovers cannot reach (a phone, or a thread sheet covering the work).
 */
export function CameraControl({ live }: { live: LiveValue }) {
  const t = useT('call');
  const phone = useMediaQuery(MEDIA.phone);
  const stripOnly = useStripOnlyModal();
  const open = useCameraSettingsOpen();
  const arrow = useRef<HTMLButtonElement>(null);
  const [as, setAs] = useState<'sheet' | 'popover'>('popover');
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setAs(phone || stripOnly ? 'sheet' : 'popover');
  }
  useEffect(() => { if (open && as === 'popover' && stripOnly && !phone) closeCameraSettings(); }, [open, as, stripOnly, phone]);
  // Closed with the strip's devices (Quiet, leaving): nothing stays open for the next call.
  useEffect(() => () => closeCameraSettings(), []);
  const panel = <CameraPanel live={live} onClose={closeCameraSettings} />;
  return (
    <>
      <DeviceButton kind="camera" live={live} />
      {!phone && live.camera ? (
        <IconButton ref={arrow} icon="chevron-down" size={12} label={t('call.cameraSettings')} className="lv-mic__more" aria-haspopup="dialog" aria-expanded={open}
          onClick={toggleCameraSettings} />
      ) : null}
      {live.camera ? (
        as === 'sheet'
          ? <Sheet open={open} onClose={closeCameraSettings} label={t('call.cameraSettings')} className="lv-sheet">{panel}</Sheet>
          : <Popover open={open} onClose={closeCameraSettings} anchorRef={arrow} label={t('call.cameraSettings')} className="lv-pop--audio">{panel}</Popover>
      ) : null}
    </>
  );
}

/**
 * ⋯'s row that opens the Camera choice: from every device, including the phone, which has no arrow beside its camera. On the phone, where
 * the strip has no camera button, it is a sheet over the call's own.
 */
export function CameraSettingsRow({ onOpen }: { onOpen(): void }) {
  const t = useT('call');
  return (
    <button type="button" className="lv-audio-row" aria-haspopup="dialog" onClick={() => { onOpen(); openCameraSettings(); }}>
      <Icon name="video" size={16} />
      <span className="lv-audio-row__b"><b>{t('call.cameraSettings')}</b><span>{t('call.camera.rowHint')}</span></span>
      <Icon name="chevron-right" size={14} />
    </button>
  );
}

/**
 * On the phone the strip has no camera button, so nothing else renders the sheet that ⋯'s Camera row opens: it renders here, once, with the strip.
 * (The computer's strip renders its own popover.) Audio settings and the Camera choice are never open together.
 */
export function PhoneCameraSheet({ live }: { live: LiveValue }) {
  const t = useT('call');
  const phone = useMediaQuery(MEDIA.phone);
  const open = useCameraSettingsOpen();
  const audioOpen = useAudioSettingsOpen();
  useEffect(() => () => closeCameraSettings(), []);
  if (!phone || !live.camera || audioOpen) return null;
  return <Sheet open={open} onClose={closeCameraSettings} label={t('call.cameraSettings')} className="lv-sheet"><CameraPanel live={live} onClose={closeCameraSettings} /></Sheet>;
}
