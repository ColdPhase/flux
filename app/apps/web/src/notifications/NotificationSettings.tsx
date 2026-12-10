import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { MAX_EXTRA_ADDRESSES, type NotificationAddress, type NotificationLevel, type NotificationPreferences, type UpdateNotificationPreferencesCommand } from '@flux/contracts';
import { ApiError } from '../api/client';
import { useStreamEvents } from '../api/stream';
import { useShellData } from '../app/data';
import { InstallFlux } from '../pwa/InstallFlux';
import { NotificationsButton } from '../pwa/NotificationsButton';
import { pushOnServer } from '../pwa/push';
import { SwitchRow } from '../ui/SwitchRow';
import { noteSoundPreferences, soundsChange, soundsOn } from './sound';
import { captureNotificationSession, isCurrentNotificationSession } from './session';
import { Button, ErrorState, Icon, MEDIA, Spinner, useMediaQuery, useToast } from '../ui';
import { Select, Option, OptionGroup } from '../ui/Select';
import { TimeField } from '../ui/TimeField';
import { addAddress, getPreferences, removeAddress, resendVerification, setAddressEnabled, setMute, unsubscribe, updatePreferences, verifyAddress } from './api';
import { levelOptions } from './levelWords';
import { useT, type T } from '../i18n';
import { notificationsChanged } from './mutes';
import './notifications.css';

type MutedPlace = NotificationPreferences['muted'][number];

type PendingMute = { place: MutedPlace; muted: boolean };

/**
 * What Change opens is brought into view (v0.2.2 phone audit, #1568): on a phone the editor opens below the fold, behind the tab bar, and the
 * only sign of it was "Change" becoming "Done". It scrolls the least that shows it (`nearest`, which keeps the page's own bottom room clear of the
 * tab bar), and again when its content grows (the quiet hours' times appear once they are on).
 */
function useRevealed<T extends HTMLElement>(open: boolean, grows?: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => { if (open) ref.current?.scrollIntoView({ block: 'nearest' }); }, [open, grows]);
  return ref;
}


function browserTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } // i18n-skip: reads the browser's time zone, formats nothing
}

function timeZones(current: string) {
  let zones: string[];
  try { zones = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? []; } catch { zones = []; }
  return [...new Set([current, browserTimeZone(), 'UTC', ...zones])].sort((a, b) => a.localeCompare(b));
}

const message = (error: unknown, fallback: string) => (error instanceof ApiError && error.status < 500 ? error.message : fallback);
const shortClock = (value: string) => value.replace(/^0(\d)/, '$1');
const zoneLabel = (zone: string) => zone.replace(/_/g, ' ');

/**
 * Notifications (#116, #872): what to hear about (Only what needs me, Everything, Nothing), where it reaches you
 * (email too, this device, quiet hours), the addresses that email goes to, and muted places. Every change saves
 * at once; nothing here changes how you sign in.
 */
export function NotificationSettings() {
  const { me } = useShellData();
  return <AccountNotificationSettings key={me.user.id} />;
}

function AccountNotificationSettings() {
  const t = useT('notifications');
  const { me, projects, directMessages } = useShellData();
  const ownerId = me.user.id;
  const mounted = useRef(false);
  const phone = useMediaQuery(MEDIA.phone);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState('');
  const [pendingMute, setPendingMute] = useState<PendingMute | null>(null);
  const [staleRead, setStaleRead] = useState(false);
  const [quietOpen, setQuietOpen] = useState(false);
  const [mutedOpen, setMutedOpen] = useState(false);
  const mutedPanel = useRevealed<HTMLDivElement>(mutedOpen);
  const hasPreferences = useRef(false);
  const toast = useToast();
  const ids = { level: useId(), where: useId(), email: useId(), quiet: useId(), muted: useId() };

  const queue = useRef<Promise<void>>(Promise.resolve());
  const sequence = useRef(0);
  const reads = useRef(0);
  const load = useCallback(() => {
    const mine = ++reads.current, edit = sequence.current;
    getPreferences().then((next) => {
      if (mounted.current && mine === reads.current && edit === sequence.current) {
        hasPreferences.current = true;
        setPrefs(next); setFailed(false); setStaleRead(false); noteSoundPreferences(ownerId, next.sound);
      }
    }, () => {
      if (mounted.current && mine === reads.current && edit === sequence.current) {
        if (hasPreferences.current) setStaleRead(true);
        else setFailed(true);
      }
    });
  }, [ownerId]);
  useEffect(load, [load]);
  // A place muted or unmuted from its ⋯ menu, here or in another tab (#1249), is read again: this list is the overview of the same mutes.
  useStreamEvents(ownerId, (event) => { if (notificationsChanged(event)) load(); }, load);
  // Push cannot reach anyone when the server has no VAPID keys. The server's reason comes first: a channel this server lacks is not
  // offered at all, whatever the browser (#763 SG-3). A browser that cannot receive push says so once, in its own "On this device" row.
  const [pushServerOff, setPushServerOff] = useState(false);
  useEffect(() => {
    pushOnServer().then((on) => { if (mounted.current) setPushServerOff(!on); }, () => undefined);
  }, []);

  // Saves run one after another in the order they were made, each numbered. Only the answer to
  // the newest one replaces what is shown, so an older response never undoes a newer edit.
  function save(run: () => Promise<NotificationPreferences>, done = t('notifications.settings.saved'), onError?: (error: unknown) => void, pending?: PendingMute): Promise<boolean> {
    // A save belongs to the account that asked for it: if the tab signs out and in as another account while it waits in the
    // queue, it is never sent (the shell retires the session with the account).
    const session = captureNotificationSession(ownerId);
    if (!session) return Promise.resolve(false);
    const mine = ++sequence.current;
    if (mounted.current) { setSaved(''); setPendingMute(pending ?? null); }
    const next = queue.current.then(async () => {
      if (!isCurrentNotificationSession(session)) return false;
      let result: NotificationPreferences;
      try { result = await run(); }
      catch (error) {
        if (!isCurrentNotificationSession(session)) return false;
        if (onError && mounted.current) onError(error);
        else toast({ message: message(error, t('notifications.settings.saveFailed')), tone: 'danger' });
        if (mounted.current && mine === sequence.current) { setPendingMute(null); load(); }
        return false;
      }
      if (!isCurrentNotificationSession(session)) return false;
      if (mounted.current && mine === sequence.current) {
        hasPreferences.current = true;
        setPrefs(result); setSaved(done); setPendingMute(null); setStaleRead(false); noteSoundPreferences(ownerId, result.sound);
      }
      return true;
    });
    queue.current = next.then(() => undefined);
    return next;
  }
  const change: Change = (command, optimistic) => {
    if (optimistic) setPrefs((current) => (current ? optimistic(current) : current));
    void save(() => updatePreferences(command));
  };

  if (failed) {
    return (
      <div className="pane-scroll"><div className="pane-in">
        <ErrorState title={t('notifications.settings.loadFailed')} actions={<Button variant="secondary" icon="refresh" onClick={() => { setFailed(false); load(); }}>{t('notifications.settings.retry')}</Button>}><p>{t('notifications.settings.loadFailedHint')}</p></ErrorState>
      </div></div>
    );
  }
  if (!prefs) return <div className="pane-scroll"><div className="pane-in"><p className="inbox__loading"><Spinner label={t('notifications.settings.loading')} /></p></div></div>;

  const { email } = prefs;
  // Only the channels this server has (#763 SG-3).
  const missing = pushServerOff && !email.available ? t('notifications.settings.noPushEmail')
    : pushServerOff ? t('notifications.settings.noPush')
      : !email.available ? t('notifications.settings.noEmail') : '';
  // The addresses a notification email goes to: the sign-in address and each confirmed extra one that is switched on (C-49).
  const addresses = (email.accountEnabled ? 1 : 0) + email.addresses.filter((item) => item.verified && item.enabled).length;
  const switchExtra = (id: string, enabled: boolean) => {
    setPrefs((current) => current && { ...current, email: { ...current.email, addresses: current.email.addresses.map((item) => item.id === id ? { ...item, enabled } : item) } });
    void save(() => setAddressEnabled(id, enabled));
  };
  const muted = new Set(prefs.muted.map((place) => `${place.type}:${place.id}`));
  const mutable = [
    ...projects.map((project) => ({ type: 'project' as const, id: project.id, name: project.name })),
    ...directMessages.map((dm) => ({ type: 'dm' as const, id: dm.id, name: dm.title })),
  ].filter((place) => !muted.has(`${place.type}:${place.id}`));
  const setLevel = (level: NotificationLevel) => change({ level }, (current) => ({ ...current, level }));

  return (
    <div className="pane-scroll"><div className="pane-in sset-in nset">
      <div className="sset-head nset__head">
        <div>
          <h2>{t('notifications.settings.title')}</h2>
          <p>{t('notifications.settings.lead')}</p>
        </div>
        <span className="nset__saved" role="status" aria-live="polite">{saved ? <><Icon name="check" size={14} />{saved}</> : null}</span>
      </div>

      {staleRead ? <p className="nset__problem" role="note"><Icon name="alert" size={14} /><span>
        {t('notifications.settings.stale')}{' '}
        <Button variant="quiet" aria-label={t('notifications.settings.staleRetry')} onClick={load}>{t('notifications.settings.refresh')}</Button>
      </span></p> : null}

      <h3 className="sset-sec" id={ids.level}>{t('notifications.settings.tellMe')}</h3>
      <div className="sset-card" role="radiogroup" aria-labelledby={ids.level}>
        {levelOptions(t).map((option) => (
          <label key={option.id} className={`sset-row sset-choice${prefs.level === option.id ? ' is-on' : ''}`}>
            <span className="sset-row__b">
              <span className="sset-row__t" id={`${ids.level}-${option.id}`}>{option.label}</span>
              <span className="sset-row__s" id={`${ids.level}-${option.id}-d`}>{option.detail}</span>
            </span>
            {/* The option is named by its title and described by its line, so a screen reader says each once. */}
            <input type="radio" name="notification-level" value={option.id} checked={prefs.level === option.id} aria-labelledby={`${ids.level}-${option.id}`}
              aria-describedby={`${ids.level}-${option.id}-d`} onChange={() => setLevel(option.id)} />
            <span className="sset-check" aria-hidden="true"><Icon name="check" size={12} /></span>
          </label>
        ))}
      </div>

      <h3 className="sset-sec" id={ids.where}>{t('notifications.settings.where')}</h3>
      {/* Channels this server lacks are not offered: one status line says so (#763 SG-3). */}
      {missing ? <p className="nset__problem nset__server" role="note"><Icon name="bell" size={14} /><span>{missing}</span></p> : null}
      <div className="sset-card" role="group" aria-labelledby={ids.where}>
        {email.available ? (
          <SwitchRow label={t('notifications.settings.emailToo')} checked={prefs.emailMe}
            detail={prefs.level === 'nothing' ? t('notifications.settings.unusedNothing') : addresses === 0 ? t('notifications.settings.noAddress') : t('notifications.settings.toAddresses', { count: addresses })}
            onChange={(emailMe) => change({ emailMe }, (current) => ({ ...current, emailMe }))} />
        ) : null}
        {pushServerOff ? null : (
          <>
            <div className="sset-row sset-row--stack"><span className="sset-row__t">{t('notifications.settings.onDevice')}</span><NotificationsButton /></div>
            {/* One switch (founder decision, 2026-11-13, #1346): what a push says. It is about push, so a server that cannot push does not offer it. */}
            <SwitchRow label={t('notifications.settings.hidePreviews')} checked={prefs.hidePreviews}
              detail={prefs.level === 'nothing' ? t('notifications.settings.unusedNothing') : t('notifications.settings.previewsHint')}
              onChange={(hidePreviews) => change({ hidePreviews }, (current) => ({ ...current, hidePreviews }))} />
          </>
        )}
        <QuietHours prefs={prefs} open={quietOpen} panelId={ids.quiet} onToggle={() => setQuietOpen((open) => !open)} onChange={change} />
      </div>

      {/* One switch in its own card, with no heading (founder decision, 2026-11-13, #1419 item 18): an open tab plays the sounds with a notice, so the level and quiet hours hold them too. */}
      <div className="sset-card sset-gap">
        <SwitchRow label={t('notifications.settings.sounds')} checked={soundsOn(prefs.sound)}
          detail={prefs.level === 'nothing' ? t('notifications.settings.unusedNothing') : t('notifications.settings.soundsHint')}
          onChange={(on) => change({ sound: soundsChange(on) }, (current) => ({ ...current, sound: soundsChange(on) }))} />
      </div>

      {email.available ? (
        <>
          <h3 className="sset-sec" id={ids.email}>{t('notifications.settings.addresses')}</h3>
          {email.lastFailureAt ? (
            <p className="nset__problem" role="note"><Icon name="alert" size={14} /><span><b>{t('notifications.settings.undelivered')}</b> {t('notifications.settings.undeliveredHint')}</span></p>
          ) : null}
          <div className="sset-card" role="group" aria-labelledby={ids.email}>
            <AddressRow email={email.accountAddress} note={t('notifications.settings.signInAddress')} ticked={email.accountEnabled}
              onTick={(accountEnabled) => change({ accountEnabled }, (current) => ({ ...current, email: { ...current.email, accountEnabled } }))} />
            {email.addresses.map((address) => <ExtraAddress key={address.id} address={address} save={save} onSwitch={switchExtra} />)}
            <AddAddress full={email.addresses.length >= MAX_EXTRA_ADDRESSES} save={save} />
          </div>
          <p className="sset-note">
            {prefs.emailMe ? t('notifications.settings.confirmFirst') : t('notifications.settings.emailOff')}
          </p>
        </>
      ) : null}

      <div className="sset-card sset-gap">
        <div className="sset-row">
          <span className="sset-row__b">
            <span className="sset-row__t">{t('notifications.settings.muted')}</span>
            <span className="sset-row__s">{mutedSummary(t, prefs.muted)}</span>
          </span>
          <Button variant="quiet" size="sm" aria-expanded={mutedOpen} aria-controls={ids.muted}
            aria-label={mutedOpen ? t('notifications.settings.closeMuted') : t('notifications.settings.changeMuted')} onClick={() => setMutedOpen((open) => !open)}>{mutedOpen ? t('notifications.settings.done') : t('notifications.settings.change')}</Button>
        </div>
        {mutedOpen ? (
          <div className="nset__panel nset__places" id={ids.muted} ref={mutedPanel}>
            <p className="nset__lead">{t('notifications.settings.mutedLead')}</p>
            {prefs.muted.length ? (
              <ul className="nset__muted">
                {prefs.muted.map((place) => (
                  <li key={`${place.type}:${place.id}`} data-place={`${place.type}:${place.id}`}>
                    <PlaceName place={place} />
                    <Button variant="quiet" busy={pendingMute?.muted === false && pendingMute.place.type === place.type && pendingMute.place.id === place.id}
                      onClick={() => void save(() => setMute({ type: place.type, id: place.id, muted: false }), t('notifications.settings.unmuted', { name: place.name }), undefined, { place, muted: false })}>{t('notifications.settings.unmute')}</Button>
                  </li>
                ))}
              </ul>
            ) : <p className="nset__none">{t('notifications.settings.noMuted')}</p>}
            <MutePicker places={mutable} pending={pendingMute?.muted ? pendingMute : null}
              onMute={(place) => save(() => setMute({ type: place.type, id: place.id, muted: true }), t('notifications.settings.mutedPlace', { name: place.name }), undefined, { place, muted: true })} />
          </div>
        ) : null}
      </div>

      {/* Installing Flux, last on the page, so an install offer that arrives late never moves another row. The card
          shows only when it has a row. */}
      <section className="nset__sec nset__this-device">
        <div className="sset-card"><InstallFlux title={phone ? t('notifications.settings.fluxOnPhone') : t('notifications.settings.installFlux')} phone={phone} stepsSaidAbove={!pushServerOff} /></div>
      </section>
    </div></div>
  );
}

function mutedSummary(t: T, muted: NotificationPreferences['muted']) {
  if (!muted.length) return t('notifications.settings.none');
  const names = muted.slice(0, 3).map((place) => place.name).join(', ');
  return muted.length > 3 ? t('notifications.settings.andMore', { names, count: muted.length - 3 }) : names;
}

function PlaceName({ place }: { place: MutedPlace }) {
  const t = useT('notifications');
  return (
    <span className="nset__place">
      {place.type === 'dm' ? <Icon name="chat" size={14} /> : <span className="nset__hash" aria-hidden="true">#</span>}{place.name}
      <span className="ui-vh">{place.type === 'dm' ? t('notifications.settings.placeDm') : t('notifications.settings.placeSpace')}</span>
    </span>
  );
}

type Change = (command: UpdateNotificationPreferencesCommand, optimistic?: (current: NotificationPreferences) => NotificationPreferences) => void;

/**
 * Quiet hours as one row (C-31): while they last Flux sends no email or push, and sends nothing when they end; the
 * Inbox keeps everything. Change opens the switch, the window and its time zone.
 */
function QuietHours({ prefs, open, panelId, onToggle, onChange }: { prefs: NotificationPreferences; open: boolean; panelId: string; onToggle: () => void; onChange: Change }) {
  const t = useT('notifications');
  const quiet = prefs.quietHours;
  const zones = useMemo(() => timeZones(quiet.timeZone), [quiet.timeZone]);
  const set = (next: Partial<typeof quiet>) => onChange({ quietHours: next }, (current) => ({ ...current, quietHours: { ...current.quietHours, ...next } }));
  const suggested = browserTimeZone();
  // While off, the line names the zone turning it on will use, this browser's, not the stored UTC default (#763 SG-5).
  const shownZone = !quiet.enabled && quiet.timeZone === 'UTC' ? suggested : quiet.timeZone;
  const panel = useRevealed<HTMLDivElement>(open, quiet.enabled);
  return (
    <>
      <div className="sset-row">
        <span className="sset-row__b">
          <span className="sset-row__t">{t('notifications.settings.quiet')}</span>
          <span className="sset-row__s">{quiet.enabled ? t('notifications.settings.quietOn', { start: shortClock(quiet.start), end: shortClock(quiet.end) }) : t('notifications.settings.off')}</span>
        </span>
        <Button variant="quiet" size="sm" aria-expanded={open} aria-controls={panelId}
          aria-label={open ? t('notifications.settings.closeQuiet') : t('notifications.settings.changeQuiet')} onClick={onToggle}>{open ? t('notifications.settings.done') : t('notifications.settings.change')}</Button>
      </div>
      {open ? (
        <div className="nset__panel" id={panelId} ref={panel}>
          <SwitchRow label={t('notifications.settings.useQuiet')} checked={quiet.enabled} detail={t('notifications.settings.quietDetail', { start: shortClock(quiet.start), end: shortClock(quiet.end), zone: zoneLabel(shownZone) })}
            onChange={(on) => set(on && quiet.timeZone === 'UTC' && suggested !== 'UTC' ? { enabled: true, timeZone: suggested } : { enabled: on })} />
          {quiet.enabled ? (
            <div className="nset__times">
              <div className="nset__time"><label htmlFor={`${panelId}-from`}>{t('notifications.settings.from')}</label><TimeField id={`${panelId}-from`} value={quiet.start} onChange={(start) => set({ start })} /></div>
              <div className="nset__time"><label htmlFor={`${panelId}-until`}>{t('notifications.settings.until')}</label><TimeField id={`${panelId}-until`} value={quiet.end} onChange={(end) => set({ end })} /></div>
              <label className="nset__zone">{t('notifications.settings.timeZone')}
                <Select value={quiet.timeZone} onChange={(next) => set({ timeZone: next })}>
                  {zones.map((zone) => <Option key={zone} value={zone}>{zoneLabel(zone)}</Option>)}
                </Select>
              </label>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

type Save = (run: () => Promise<NotificationPreferences>, done?: string, onError?: (error: unknown) => void) => Promise<boolean>;

/**
 * One address as the final design draws it: a tick on the left, the address and a line under it, and the quiet actions at the right
 * edge: Send again, then Remove. On a phone Remove stays at the right edge of the first line and Send again drops under the text, so
 * a long address is never squeezed and Remove is in the same place on every row.
 */
function AddressRow({ email, note, ticked, disabled, onTick, send, remove }: {
  email: string; note: string; ticked: boolean; disabled?: boolean; onTick?: (on: boolean) => void; send?: ReactNode; remove?: ReactNode;
}) {
  const t = useT('notifications');
  const id = useId();
  return (
    <div className="sset-row nset__addr">
      <label className="nset__tick">
        <input id={id} type="checkbox" checked={ticked} disabled={disabled} aria-label={t('notifications.settings.emailTo', { email })} aria-describedby={`${id}-d`}
          onChange={(event) => onTick?.(event.target.checked)} />
      </label>
      <label className="sset-row__b" htmlFor={id}>
        <span className="sset-row__t">{email}</span>
        <span className="sset-row__s" id={`${id}-d`}>{note}</span>
      </label>
      {send ? <span className="nset__send">{send}</span> : null}
      {remove ? <span className="nset__remove">{remove}</span> : null}
    </div>
  );
}

/** One extra address: confirmed, with its tick and Remove, or waiting for its link, with Send again and Remove. */
function ExtraAddress({ address, save, onSwitch }: { address: NotificationAddress; save: Save; onSwitch: (id: string, enabled: boolean) => void }) {
  const t = useT('notifications');
  const remove = <Button variant="quiet" size="sm" aria-label={t('notifications.settings.removeAddress', { email: address.email })} onClick={() => void save(() => removeAddress(address.id), t('notifications.settings.removed'))}>{t('notifications.settings.remove')}</Button>;
  if (address.verified) return <AddressRow email={address.email} note={t('notifications.settings.confirmed')} ticked={address.enabled} onTick={(enabled) => onSwitch(address.id, enabled)} remove={remove} />;
  return (
    <AddressRow email={address.email} note={t('notifications.settings.waitingConfirm')} ticked={false} disabled remove={remove}
      send={<Button variant="quiet" size="sm" aria-label={t('notifications.settings.sendAgainTo', { email: address.email })} onClick={() => void save(() => resendVerification(address.id), t('notifications.settings.sentAgain'))}>{t('notifications.settings.sendAgain')}</Button>} />
  );
}

/** The field to add another address, until the person has as many as they may. */
function AddAddress({ full, save }: { full: boolean; save: Save }) {
  const t = useT('notifications');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!value.trim() || busy) return;
    setBusy(true); setError('');
    try {
      const address = value.trim();
      const added = await save(() => addAddress(address), t('notifications.settings.linkSent'),
        (cause) => setError(message(cause, t('notifications.settings.linkFailed'))));
      if (added) setValue('');
    } catch (cause) {
      setError(message(cause, t('notifications.settings.linkFailed')));
    } finally {
      setBusy(false);
    }
  };

  if (full) return <p className="sset-row sset-row__s">{t('notifications.settings.addressesFull', { count: MAX_EXTRA_ADDRESSES })}</p>;
  return (
    <form className="sset-row nset__add" onSubmit={(event) => void submit(event)} noValidate>
      <label className="ui-vh" htmlFor={inputId}>{t('notifications.settings.addAnother')}</label>
      <input id={inputId} type="email" autoComplete="email" inputMode="email" placeholder={t('notifications.settings.addAnother')} value={value}
        aria-invalid={error ? true : undefined} aria-describedby={error ? `${inputId}-error` : undefined} onChange={(event) => { setValue(event.target.value); setError(''); }} />
      <Button type="submit" size="sm" busy={busy}>{t('notifications.settings.add')}</Button>
      {error ? <p className="nset__add-error" id={`${inputId}-error`} role="alert"><Icon name="alert" size={14} />{error}</p> : null}
    </form>
  );
}

function MutePicker({ places, onMute, pending }: { places: MutedPlace[]; onMute: (place: MutedPlace) => Promise<boolean>; pending: PendingMute | null }) {
  const t = useT('notifications');
  const [choice, setChoice] = useState('');
  const choiceVersion = useRef(0);
  const selectId = useId();
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const place = places.find((item) => `${item.type}:${item.id}` === choice);
  return (
    <div className="nset__row nset__mute" hidden={!places.length && !pending}>
      <label className="ui-vh" htmlFor={selectId}>{t('notifications.settings.placeToMute')}</label>
      <Select id={selectId} value={choice} disabled={!!pending} onChange={(next) => { choiceVersion.current += 1; setChoice(next); }}>
        <Option value="">{t('notifications.settings.choosePlace')}</Option>
        {places.some((item) => item.type === 'project') ? <OptionGroup label={t('notifications.settings.spaces')}>{places.filter((item) => item.type === 'project').map((item) => <Option key={item.id} value={`project:${item.id}`}># {item.name}</Option>)}</OptionGroup> : null}
        {places.some((item) => item.type === 'dm') ? <OptionGroup label={t('notifications.settings.messages')}>{places.filter((item) => item.type === 'dm').map((item) => <Option key={item.id} value={`dm:${item.id}`}>{item.name}</Option>)}</OptionGroup> : null}
      </Select>
      <Button disabled={!place && !pending} busy={!!pending} onClick={() => {
        if (!place) return;
        const selected = choice, version = ++choiceVersion.current;
        void onMute(place).then((acknowledged) => { if (acknowledged && mounted.current && version === choiceVersion.current) setChoice((current) => current === selected ? '' : current); });
      }}>{t('notifications.settings.mute')}</Button>
      {pending ? <p className="nset__mute-pending" role="note">{t('notifications.settings.muting', { name: pending.place.name })}</p> : null}
    </div>
  );
}

/** `/settings/notifications/verify?token=`: confirms one extra address for the signed-in account. */
export function VerifyAddress() {
  const t = useT('notifications');
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [state, setState] = useState<{ status: 'working' } | { status: 'done'; email: string } | { status: 'failed'; text: string }>({ status: 'working' });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    verifyAddress(token).then((prefs) => setState({ status: 'done', email: prefs.confirmed }),
      (error: unknown) => setState({ status: 'failed', text: message(error, t('notifications.verify.failed')) }));
  }, [token, t]);
  return (
    <div className="pane-scroll"><div className="pane-in">
      <div className="inbox-gone" role={state.status === 'working' ? undefined : 'status'}>
        {state.status === 'working' ? <p className="inbox__loading"><Spinner label={t('notifications.verify.working')} /></p> : (
          <>
            <Icon name={state.status === 'done' ? 'check' : 'alert'} size={16} />
            <div>
              <h2>{state.status === 'done' ? t('notifications.verify.done') : t('notifications.verify.badLink')}</h2>
              <p>{state.status === 'done'
                ? t('notifications.verify.confirmed', { email: state.email })
                : t('notifications.verify.newLink', { text: /[.!?]$/.test(state.text.trim()) ? state.text.trim() : `${state.text.trim()}.` })}</p>
              <Link className="ui-btn ui-btn--secondary" to="/settings/notifications">{t('notifications.verify.settings')}</Link>
            </div>
          </>
        )}
      </div>
    </div></div>
  );
}

/** `/unsubscribe?token=`: the page linked from every notification email. It needs no sign-in. */
export function UnsubscribePage() {
  const t = useT('notifications');
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [state, setState] = useState<'ask' | 'working' | 'account' | 'extra' | 'stale' | 'failed'>('ask');
  const stop = () => {
    setState('working');
    unsubscribe(token).then((result) => setState(result.result === 'stale' ? 'stale' : result.stopped), () => setState('failed'));
  };
  // Each email's link switches off the address it came to (C-49); the person's other addresses keep their own switches.
  const ask = t('notifications.unsub.ask');
  const copy = {
    ask: [t('notifications.unsub.askTitle'), ask],
    working: [t('notifications.unsub.askTitle'), ask],
    account: [t('notifications.unsub.stopped'), t('notifications.unsub.account')],
    extra: [t('notifications.unsub.stopped'), t('notifications.unsub.extra')],
    stale: [t('notifications.unsub.staleTitle'), t('notifications.unsub.stale')],
    failed: [t('notifications.unsub.expiredTitle'), t('notifications.unsub.expired')],
  }[state];
  return (
    <div className="auth__head unsub">
      <h1 className="auth__title">{copy[0]}</h1>
      <p className="auth__lead">{copy[1]}</p>
      {state === 'ask' || state === 'working' ? <Button variant="primary" size="lg" busy={state === 'working'} onClick={stop}>{t('notifications.unsub.stop')}</Button> : null}
      <p className="unsub__link"><Link className={`ui-btn ${state === 'failed' || state === 'stale' ? 'ui-btn--primary' : 'ui-btn--secondary'} ui-btn--lg`} to="/settings/notifications">{t('notifications.verify.settings')}</Link></p>
    </div>
  );
}
