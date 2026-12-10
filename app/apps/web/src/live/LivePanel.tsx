import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Avatar, Button, Icon, IconButton } from '../ui';
import { Rich, formatNumber, useT, type T } from '../i18n';
import { said } from '../i18n/say';
import { AudioSettingsRow } from './AudioSettings';
import { CameraSettingsRow } from './CameraPanel';
import type { Presentable } from './anchors';
import { spoken, type Part } from './diagnostics';
import { DeviceButton } from './DeviceButton';
import { peopleToInvite } from './InvitePanel';
import { audienceOf } from './LiveEntry';
import { PersonSound } from './ParticipantVolume';
import type { LiveValue } from './LiveProvider';
import { canPublishScreen } from './capture';
import type { DiagnosticRow, MediaPerson, ScreenMode } from './media';

function presence(t: T, person: MediaPerson): string {
  // One rule for a weak link (C-88): Flux's own measure, not LiveKit's rating.
  return t('live.panel.presence', { mic: person.mic ? 'on' : 'off', camera: person.camera ? 'on' : 'off', screen: person.screen ? 'on' : 'off', weak: person.weak ? 'on' : 'off' });
}

/**
 * Everything beyond the strip, on request: who is here, your devices and
 * their real state, quiet, measured connection details and what personal help does (not).
 */
export function LivePanel({ live, presentable, onShow, onClose, onInvite }: {
  live: LiveValue; presentable: Presentable | null; onShow(): void; onClose(): void;
  /** On a phone the strip has no room for "Invite someone", so ⋯ holds its one row; on a computer the strip has it and this is absent (#1424). */
  onInvite?: () => void;
}) {
  const t = useT('live');
  const [diagOpen, setDiagOpen] = useState(false);
  const people = live.media?.people ?? [];
  const anchor = live.anchor!;
  const canInvite = !!onInvite && live.phase === 'in' && !live.quiet && peopleToInvite(live).length > 0;

  return (
    <div className="lv-panel">
      <header className="lv-panel__head">
        {/* Always in the first screen: on a phone the sheet fills the view and has no Escape. */}
        <IconButton icon="x" label={t('live.entry.backToWork')} onClick={onClose} className="lv-panel__close" />
        <p className="lv-panel__k">{t('live.panel.callInSpace', { kind: anchor.context.type })}</p>
        <h2 className="lv-panel__t">{anchor.label}</h2>
        <p className="lv-panel__aud"><Icon name="lock" size={12} />{t('live.panel.audience', { audience: audienceOf(live.people, live.meId) })}</p>
      </header>

      <section className="lv-panel__sec" aria-labelledby="lv-here">
        <h3 id="lv-here">{t('live.panel.hereNow')}</h3>
        {live.media?.connection === 'connected' || live.media?.connection === 'reconnecting' ? (
          <ul className="lv-people">
            {people.map((person) => (
              <li key={person.userId} className={`lv-person${person.speaking ? ' is-speaking' : ''}`}>
                <Avatar name={live.fullName(person.userId)} id={person.userId} size="md" tone={person.local ? 'me' : 'neutral'} />
                <span className="lv-person__b"><b>{person.local ? t('live.names.you') : live.nameOf(person.userId)}</b><span>{person.local && live.quiet ? t('live.panel.quietState') : presence(t, person)}</span></span>
                {person.speaking ? <span className="lv-person__speaking">{t('live.panel.speaking')}</span> : null}
                <PersonSound live={live} person={person} />
              </li>
            ))}
          </ul>
        ) : <p className="lv-panel__text">{t('live.panel.connectingCall')}</p>}
        {canInvite ? <Button variant="quiet" icon="plus" onClick={onInvite}>{t('live.bar.invite')}</Button> : null}
      </section>

      <section className="lv-panel__sec" aria-labelledby="lv-you">
        <h3 id="lv-you">{t('live.names.you')}</h3>
        <div className="lv-devices">
          <DeviceRow live={live} kind="mic" label={t('live.panel.microphone')} />
          <DeviceRow live={live} kind="camera" label={t('live.panel.camera')} />
          {canPublishScreen() ? <><DeviceRow live={live} kind="screen" label={t('live.panel.shareScreen')} /><ScreenModeChoice live={live} /></> : (
            <p className="lv-panel__text lv-panel__note"><Icon name="screen" size={14} /><Rich area="live" k="live.panel.noScreenShare" components={[<b />]} /></p>
          )}
        </div>
        {live.audio && !live.quiet ? <AudioSettingsRow onOpen={onClose} /> : null}
        {live.camera && !live.quiet ? <CameraSettingsRow onOpen={onClose} /> : null}
        {presentable ? (
          <Button variant="secondary" icon="show" block className="lv-panel__show" onClick={onShow} title={t('live.panel.show', { label: presentable.label })}><span>{t('live.panel.show', { label: presentable.label })}</span></Button>
        ) : <p className="lv-panel__text">{t('live.panel.openToShow')}</p>}
        <button type="button" role="switch" aria-checked={live.quiet} className="lv-switch" onClick={() => { live.setQuiet(!live.quiet); }}>
          <span className="lv-switch__track" aria-hidden="true"><span className="lv-switch__knob" /></span>
          <span className="lv-switch__b"><b>{t('live.panel.workQuietly')}</b><span>{t('live.panel.workQuietlyBody')}</span></span>
        </button>
      </section>

      <section className="lv-panel__sec" aria-labelledby="lv-help">
        <h3 id="lv-help">{t('live.panel.help')}</h3>
        <p className="lv-help"><Icon name="spark" size={14} /><span><Rich area="live" k="live.panel.helpAssistants" components={[<b />]} /></span></p>
        <p className="lv-help"><Icon name="mic-off" size={14} /><span><Rich area="live" k="live.panel.helpNotes" components={[<b />]} /></span></p>
        <p className="lv-help"><Icon name="alert" size={14} /><span>{t('live.panel.helpPhones')}</span></p>
      </section>

      <section className="lv-panel__sec">
        <button type="button" className="lv-disclose" aria-expanded={diagOpen} onClick={() => setDiagOpen((open) => !open)}>
          <Icon name={diagOpen ? 'chevron-down' : 'chevron-right'} size={14} />{t('live.panel.connectionDetails')}
        </button>
        {diagOpen ? <Diagnostics live={live} /> : null}
      </section>

      <footer className="lv-panel__foot">
        <Button variant="quiet" onClick={onClose}>{t('live.panel.close')}</Button>
        <Button variant="danger" icon="leave" onClick={() => { onClose(); void live.leave(); }}>{t('live.panel.leaveCall')}</Button>
      </footer>
    </div>
  );
}

function DeviceRow({ live, kind, label }: { live: LiveValue; kind: 'mic' | 'camera' | 'screen'; label: string }) {
  const t = useT('live');
  const status = live.media?.devices[kind];
  return (
    <div className="lv-device">
      <DeviceButton kind={kind} live={live} compact />
      <span className="lv-device__b"><b>{label}</b><span>{status?.note ? said(t, status.note) : (status?.state === 'on' ? t('live.panel.deviceOn') : status?.state === 'starting' ? t('live.panel.deviceStarting') : t('live.panel.deviceOff'))}</span></span>
    </div>
  );
}

/** A part of a row in the language in use; a figure keeps its places ("15.0", "80") and its decimal mark is the language's. */
const part = (t: T, what: Part) => spoken(what, (words) => said(t, words), (value, digits) => formatNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }));

/** Measured values, refreshed every two seconds while open: resolution, frame rate, bitrate, loss. */
function Diagnostics({ live }: { live: LiveValue }) {
  const t = useT('live');
  const [rows, setRows] = useState<DiagnosticRow[] | null>(null);
  const diagnostics = live.diagnostics;
  const nameOf = live.nameOf;
  useEffect(() => {
    if (!diagnostics) return;
    let stopped = false;
    const tick = async () => {
      const next = await diagnostics(nameOf).catch(() => null);
      if (!stopped) setRows(next);
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 2000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [diagnostics, nameOf]);
  if (!rows) return <p className="lv-panel__text">{t('live.panel.measuring')}</p>;
  return (
    <div className="lv-diag" role="table" aria-label={t('live.panel.measured')}>
      {rows.map((row, index) => (
        <div key={index} className="lv-diag__row" role="row">
          <span role="cell" className="lv-diag__who">{part(t, row.who)}</span>
          <span role="cell" className="lv-diag__what">{part(t, row.what)}</span>
          <span role="cell" className="lv-diag__v">{row.values.map((value) => part(t, value)).join(' · ')}</span>
          {row.warning ? <span role="cell" className="lv-diag__warn"><Icon name="alert" size={12} />{part(t, row.warning)}</span> : null}
        </div>
      ))}
      <p className="lv-panel__text">{t('live.panel.qualityNote')}</p>
    </div>
  );
}

const SCREEN_MODES: { id: ScreenMode; labelKey: string; tipKey: string }[] = [
  { id: 'text', labelKey: 'live.panel.sharpText', tipKey: 'live.panel.sharpTextTip' },
  { id: 'motion', labelKey: 'live.panel.smoothMotion', tipKey: 'live.panel.smoothMotionTip' },
];

/**
 * How your screen is sent, in ⋯ (the founder's calls mockup, 2026-12-08: the sharer's line is one sentence). Remembered for the
 * next share on this browser; a screen being shared changes at once.
 */
function ScreenModeChoice({ live }: { live: LiveValue }) {
  const t = useT('live');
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
    <div className="lv-screen-mode">
      <span id={labelId} className="lv-screen-mode__k">{t('live.panel.howSent')}</span>
      <div ref={ref} className="seg lv-panel__seg" role="radiogroup" aria-labelledby={labelId} onKeyDown={move}>
        {SCREEN_MODES.map((item) => (
          <button key={item.id} type="button" role="radio" className="seg__b" data-screen-mode={item.id} data-tip={t(item.tipKey)}
            aria-checked={mode === item.id} tabIndex={mode === item.id ? 0 : -1} onClick={() => choose(item.id)}>{t(item.labelKey)}</button>
        ))}
      </div>
    </div>
  );
}
