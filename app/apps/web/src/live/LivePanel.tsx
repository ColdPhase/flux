import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Avatar, Button, Icon, IconButton } from '../ui';
import { AudioSettingsRow } from './AudioSettings';
import { CameraSettingsRow } from './CameraPanel';
import { KIND_WORD, type Presentable } from './anchors';
import { DeviceButton } from './DeviceButton';
import { peopleToInvite } from './InvitePanel';
import { audienceOf } from './LiveEntry';
import { PersonSound } from './ParticipantVolume';
import type { LiveValue } from './LiveProvider';
import { canPublishScreen } from './capture';
import type { DiagnosticRow, MediaPerson, ScreenMode } from './media';

function presence(person: MediaPerson): string {
  const parts = [person.mic ? 'microphone on' : 'microphone off'];
  if (person.camera) parts.push('camera on');
  if (person.screen) parts.push('sharing a screen');
  // One rule for a weak link (C-88): Flux's own measure, not LiveKit's rating.
  if (person.weak) parts.push('weak connection');
  return parts.join(' · ');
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
  const [diagOpen, setDiagOpen] = useState(false);
  const people = live.media?.people ?? [];
  const anchor = live.anchor!;
  const canInvite = !!onInvite && live.phase === 'in' && !live.quiet && peopleToInvite(live).length > 0;

  return (
    <div className="lv-panel">
      <header className="lv-panel__head">
        {/* Always in the first screen: on a phone the sheet fills the view and has no Escape. */}
        <IconButton icon="x" label="Back to work" onClick={onClose} className="lv-panel__close" />
        <p className="lv-panel__k">{anchor.context.type === 'space' ? 'Call in the space' : `Call on this ${KIND_WORD[anchor.context.type]}`}</p>
        <h2 className="lv-panel__t">{anchor.label}</h2>
        <p className="lv-panel__aud"><Icon name="lock" size={12} />{audienceOf(live.people, live.meId)} · the same people who can open it</p>
      </header>

      <section className="lv-panel__sec" aria-labelledby="lv-here">
        <h3 id="lv-here">Here now</h3>
        {live.media?.connection === 'connected' || live.media?.connection === 'reconnecting' ? (
          <ul className="lv-people">
            {people.map((person) => (
              <li key={person.userId} className={`lv-person${person.speaking ? ' is-speaking' : ''}`}>
                <Avatar name={live.fullName(person.userId)} id={person.userId} size="md" tone={person.local ? 'me' : 'neutral'} />
                <span className="lv-person__b"><b>{person.local ? 'You' : live.nameOf(person.userId)}</b><span>{person.local && live.quiet ? 'quiet: not sending or hearing' : presence(person)}</span></span>
                {person.speaking ? <span className="lv-person__speaking">speaking</span> : null}
                <PersonSound live={live} person={person} />
              </li>
            ))}
          </ul>
        ) : <p className="lv-panel__text">Connecting to the call…</p>}
        {canInvite ? <Button variant="quiet" icon="plus" onClick={onInvite}>Invite someone</Button> : null}
      </section>

      <section className="lv-panel__sec" aria-labelledby="lv-you">
        <h3 id="lv-you">You</h3>
        <div className="lv-devices">
          <DeviceRow live={live} kind="mic" label="Microphone" />
          <DeviceRow live={live} kind="camera" label="Camera" />
          {canPublishScreen() ? <><DeviceRow live={live} kind="screen" label="Share a window or screen" /><ScreenModeChoice live={live} /></> : (
            <p className="lv-panel__text lv-panel__note"><Icon name="screen" size={14} />This browser cannot share its screen. You can still see screens others share, and show Flux work with <b>Show this</b>.</p>
          )}
        </div>
        {live.audio && !live.quiet ? <AudioSettingsRow onOpen={onClose} /> : null}
        {live.camera && !live.quiet ? <CameraSettingsRow onOpen={onClose} /> : null}
        {presentable ? (
          <Button variant="secondary" icon="show" block className="lv-panel__show" onClick={onShow} title={`Show “${presentable.label}”`}><span>Show “{presentable.label}”</span></Button>
        ) : <p className="lv-panel__text">Open a task or Wiki page in this space to show it here.</p>}
        <button type="button" role="switch" aria-checked={live.quiet} className="lv-switch" onClick={() => { live.setQuiet(!live.quiet); }}>
          <span className="lv-switch__track" aria-hidden="true"><span className="lv-switch__knob" /></span>
          <span className="lv-switch__b"><b>Work quietly</b><span>Stops your microphone, camera and screen and what you hear. You stay in the call and can return.</span></span>
        </button>
      </section>

      <section className="lv-panel__sec" aria-labelledby="lv-help">
        <h3 id="lv-help">Help and privacy</h3>
        <p className="lv-help"><Icon name="spark" size={14} /><span><b>Personal assistants</b> are not used in calls yet. No assistant hears the room or sees cameras and screens, and nobody can use your AI connection.</span></p>
        <p className="lv-help"><Icon name="mic-off" size={14} /><span><b>Audio notes</b> are not available. Nothing said here is recorded, transcribed or summarized.</span></p>
        <p className="lv-help"><Icon name="alert" size={14} /><span>On phones and tablets the browser may pause sound or camera when you switch apps or lock the screen. Drafts and saved work stay, and Flux reconnects when you come back.</span></p>
      </section>

      <section className="lv-panel__sec">
        <button type="button" className="lv-disclose" aria-expanded={diagOpen} onClick={() => setDiagOpen((open) => !open)}>
          <Icon name={diagOpen ? 'chevron-down' : 'chevron-right'} size={14} />Connection details
        </button>
        {diagOpen ? <Diagnostics live={live} /> : null}
      </section>

      <footer className="lv-panel__foot">
        <Button variant="quiet" onClick={onClose}>Close</Button>
        <Button variant="danger" icon="leave" onClick={() => { onClose(); void live.leave(); }}>Leave call</Button>
      </footer>
    </div>
  );
}

function DeviceRow({ live, kind, label }: { live: LiveValue; kind: 'mic' | 'camera' | 'screen'; label: string }) {
  const status = live.media?.devices[kind];
  return (
    <div className="lv-device">
      <DeviceButton kind={kind} live={live} compact />
      <span className="lv-device__b"><b>{label}</b><span>{status?.note ?? (status?.state === 'on' ? 'On and sent to everyone here' : status?.state === 'starting' ? 'Waiting for the browser…' : 'Off')}</span></span>
    </div>
  );
}

/** Measured values, refreshed every two seconds while open: resolution, frame rate, bitrate, loss. */
function Diagnostics({ live }: { live: LiveValue }) {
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
  if (!rows) return <p className="lv-panel__text">Measuring…</p>;
  return (
    <div className="lv-diag" role="table" aria-label="Measured connection details">
      {rows.map((row, index) => (
        <div key={`${row.who}-${row.what}-${index}`} className="lv-diag__row" role="row">
          <span role="cell" className="lv-diag__who">{row.who}</span>
          <span role="cell" className="lv-diag__what">{row.what}</span>
          <span role="cell" className="lv-diag__v">{row.values.join(' · ')}</span>
          {row.warning ? <span role="cell" className="lv-diag__warn"><Icon name="alert" size={12} />{row.warning}</span> : null}
        </div>
      ))}
      <p className="lv-panel__text">Quality adjusts automatically to each person’s connection. Hidden videos are paused.</p>
    </div>
  );
}

const SCREEN_MODES: { id: ScreenMode; label: string; tip: string }[] = [
  { id: 'text', label: 'Sharp text', tip: 'Code and documents stay readable: up to 2560×1440, 15 frames a second' },
  { id: 'motion', label: 'Smooth motion', tip: 'For a moving demo or video: up to 1920×1080, 60 frames a second' },
];

/**
 * How your screen is sent, in ⋯ (the founder's calls mockup, 2026-12-08: the sharer's line is one sentence). Remembered for the
 * next share on this browser; a screen being shared changes at once.
 */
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
    <div className="lv-screen-mode">
      <span id={labelId} className="lv-screen-mode__k">How your screen is sent</span>
      <div ref={ref} className="seg lv-panel__seg" role="radiogroup" aria-labelledby={labelId} onKeyDown={move}>
        {SCREEN_MODES.map((item) => (
          <button key={item.id} type="button" role="radio" className="seg__b" data-screen-mode={item.id} data-tip={item.tip}
            aria-checked={mode === item.id} tabIndex={mode === item.id ? 0 : -1} onClick={() => choose(item.id)}>{item.label}</button>
        ))}
      </div>
    </div>
  );
}
