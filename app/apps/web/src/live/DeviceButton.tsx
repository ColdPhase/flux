import { useT, type T } from '../i18n';
import { said } from '../i18n/say';
import { Icon, Spinner, type IconName } from '../ui';
import type { LiveValue } from './LiveProvider';
import type { DeviceKind, DeviceStatus } from './media';

export const DEVICE: Record<DeviceKind, { on: IconName; off: IconName }> = {
  mic: { on: 'mic', off: 'mic-off' },
  camera: { on: 'video', off: 'video-off' },
  screen: { on: 'screen', off: 'screen' },
};

/** What a device button says: never "on" unless it is really captured and published. */
export function deviceLabel(t: T, kind: DeviceKind, status: DeviceStatus, sending: boolean) {
  if (status.state === 'starting') return t('call.device.starting', { kind });
  if (sending) return kind === 'screen' ? t('call.device.stopSharing') : t('call.device.on', { kind });
  // A screen is refused by the system, not the browser (macOS's Screen & System Audio Recording, #1665): the strip's line says how to allow it.
  if (status.state === 'denied') return kind === 'screen' ? t('call.device.screenBlocked') : t('call.device.blocked', { kind });
  if (status.state === 'missing') return t('call.device.missing', { kind });
  if (status.state === 'busy') return t('call.device.busy', { kind });
  if (status.state === 'failed') return t('call.device.failed', { kind });
  if (status.state === 'unsupported') return t('call.device.unsupported', { kind });
  return kind === 'screen' ? t('call.device.share') : t('call.device.off', { kind });
}

export function DeviceButton({ kind, live, compact = false }: { kind: DeviceKind; live: LiveValue; compact?: boolean }) {
  const t = useT('call');
  const tLive = useT('live'); // the notes about a device are `live`'s words
  const status = live.media?.devices[kind] ?? { state: 'off', note: null };
  const me = live.media?.people.find((person) => person.local);
  // A screen switching mode is published again; it stays "on" (captured) meanwhile, so the button does not flicker.
  const sending = kind === 'mic' ? !!me?.mic : kind === 'camera' ? !!me?.camera : !!me?.screen || status.state === 'on';
  const problem = ['denied', 'missing', 'busy', 'failed', 'unsupported'].includes(status.state);
  const label = deviceLabel(t, kind, status, sending);
  const connected = live.media?.connection === 'connected';
  return (
    <button type="button" className={`lv-dev lv-dev--${kind}${sending ? ' is-on' : ''}${problem ? ' is-problem' : ''}${compact ? ' lv-dev--compact' : ''}`}
      aria-pressed={sending} aria-label={label} data-tip={status.note ? said(tLive, status.note) : label} aria-disabled={!connected || status.state === 'starting' || undefined}
      onClick={() => { if (connected && status.state !== 'starting') void live.setDevice(kind, !sending); }}>
      {status.state === 'starting' ? <Spinner /> : <Icon name={sending ? DEVICE[kind].on : DEVICE[kind].off} size={16} />}
      {problem ? <span className="lv-dev__badge" aria-hidden="true">!</span> : null}
    </button>
  );
}
