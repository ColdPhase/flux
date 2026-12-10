import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useRevalidator, useSearchParams } from 'react-router';
import type { IdentityCapabilities, SessionSummary } from '@flux/contracts';
import { ApiError } from '../api/client';
import { changeEmail, changePassword, endOtherSessions, endSession, getCapabilities, getMe, listSessions, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, setShowLastActive, updateName } from '../api/auth';
import { useT, formatDate, type T } from '../i18n';
import { chooseLanguage } from '../i18n/account';
import { INTERFACE_LANGUAGES, INTERFACE_LANGUAGE_NAMES, type InterfaceLanguage } from '@flux/contracts';
import { Avatar, Button, Icon, Input, Spinner } from '../ui';
import { Option, Select } from '../ui/Select';
import { photoProblem, removeMyPhoto, setMyPhoto, usePhotoOf } from '../people/photos';
import { SwitchRow } from '../ui/SwitchRow';
import { writeNow } from '../ui/focusField';

// Settings → Account (#763 SG-1): the person changes their own name, address and password and sees where they are signed
// in. Each is one row with its value and Change; the form opens in place, and saving says so on the row. Under single
// sign-on the provider owns the address and the password, so those rows are not offered.

const failure = (error: unknown, fallback: string) => (error instanceof ApiError && error.status < 500 && error.message ? error.message : fallback);

/** One account fact with Change; its form opens under it and closes on Cancel or once saved. */
function EditRow({ title, value, open, onOpen, done, children }: {
  title: string; value: ReactNode; open: boolean; onOpen: (open: boolean) => void; done: string; children: ReactNode;
}) {
  const t = useT('account');
  const formId = useId();
  return (
    <li className="sset-acct">
      <div className="sset-row">
        <span className="sset-row__b"><span className="sset-row__t">{title}</span><span className="sset-row__s">{value}</span></span>
        <Button variant="quiet" size="sm" aria-expanded={open} aria-controls={open ? formId : undefined} onClick={() => onOpen(!open)}>
          {open ? t('account.row.cancel') : t('account.row.change')}<span className="ui-vh"> {title.toLowerCase()}</span>
        </Button>
      </div>
      {open ? <div className="sset-acct__form" id={formId}>{children}</div> : null}
      <p className="sset-acct__done" role="status">{done && !open ? <><Icon name="check" size={13} />{done}</> : null}</p>
    </li>
  );
}

export function AccountEditing({ userId, name, email, language, languageAuto }: { userId: string; name: string; email: string; language: InterfaceLanguage; languageAuto: boolean }) {
  const t = useT('account');
  const revalidator = useRevalidator();
  const [params] = useSearchParams();
  const [capabilities, setCapabilities] = useState<IdentityCapabilities | null>(null);
  const [open, setOpen] = useState<'photo' | 'name' | 'email' | 'password' | 'language' | null>(null);
  const photo = usePhotoOf(userId);
  const [done, setDone] = useState<Record<string, string>>(params.get('email') === 'confirmed' ? { email: t('account.email.confirmed') } : {});
  useEffect(() => {
    const controller = new AbortController();
    getCapabilities(controller.signal).then(setCapabilities, () => undefined);
    return () => controller.abort();
  }, []);
  // The provider owns the address and the password under single sign-on (F-024); the server refuses both there too.
  const passwords = capabilities ? !capabilities.ssoOnly && !capabilities.sso : false;
  const finish = (key: string, message: string) => { setOpen(null); setDone((current) => ({ ...current, [key]: message })); revalidator.revalidate(); };
  const toggle = (key: 'photo' | 'name' | 'email' | 'password' | 'language') => (next: boolean) => { setOpen(next ? key : null); setDone((current) => ({ ...current, [key]: '' })); };
  return (
    <section aria-labelledby="account-edit">
      <h3 className="sset-sub" id="account-edit">{t('account.details')}</h3>
      <ul className="sset-card">
        <EditRow title={t('account.photo.title')} value={photo ? t('account.photo.have') : t('account.photo.initials')} open={open === 'photo'} onOpen={toggle('photo')} done={done.photo ?? ''}>
          <PhotoForm name={name} hasPhoto={!!photo} onDone={(message) => finish('photo', message)} />
        </EditRow>
        <EditRow title={t('account.name.title')} value={name} open={open === 'name'} onOpen={toggle('name')} done={done.name ?? ''}>
          <NameForm current={name} onDone={() => finish('name', t('account.name.saved'))} />
        </EditRow>
        {passwords ? (
          <EditRow title={t('account.email.title')} value={email} open={open === 'email'} onOpen={toggle('email')} done={done.email ?? ''}>
            <EmailForm current={email} onDone={(message) => finish('email', message)} />
          </EditRow>
        ) : null}
        {passwords ? (
          <EditRow title={t('account.password.title')} value={t('account.password.value')} open={open === 'password'} onOpen={toggle('password')} done={done.password ?? ''}>
            <PasswordForm onDone={(others) => finish('password', others ? t('account.password.changedOthers') : t('account.password.changed'))} />
          </EditRow>
        ) : null}
        <EditRow title={t('account.language.title')} value={languageAuto ? t('account.language.autoNamed', { language: INTERFACE_LANGUAGE_NAMES[language] }) : INTERFACE_LANGUAGE_NAMES[language]} open={open === 'language'} onOpen={toggle('language')} done={done.language ?? ''}>
          <LanguageForm language={language} languageAuto={languageAuto} onDone={() => finish('language', t('account.language.saved'))} />
        </EditRow>
      </ul>
      <Sessions />
    </section>
  );
}

/**
 * The person's photo (F-039, #1226; design README, "Profile photos"): choose a picture, see it as the circles people will see, save.
 * The server keeps the middle square, so the preview shows exactly that. Remove goes back to the initials.
 */
function PhotoForm({ name, hasPhoto, onDone }: { name: string; hasPhoto: boolean; onDone: (message: string) => void }) {
  const t = useT('account');
  const input = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<{ file: File; url: string } | null>(null);
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [error, setError] = useState('');
  useEffect(() => () => { if (chosen) URL.revokeObjectURL(chosen.url); }, [chosen]);
  async function pick(file: File | undefined) {
    if (!file) return;
    setError('');
    const problem = await photoProblem(file);
    if (problem) { setChosen(null); setError(problem); return; }
    setChosen({ file, url: URL.createObjectURL(file) });
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!chosen) { input.current?.click(); return; }
    setBusy('save'); setError('');
    try { await setMyPhoto(chosen.file); onDone(t('account.photo.saved')); }
    catch (cause) { setError(failure(cause, t('account.photo.saveFailed'))); }
    finally { setBusy(null); }
  }
  async function remove() {
    setBusy('remove'); setError('');
    try { await removeMyPhoto(); onDone(t('account.photo.removed')); }
    catch (cause) { setError(failure(cause, t('account.photo.removeFailed'))); }
    finally { setBusy(null); }
  }
  return (
    <form className="sset-acct__fields" noValidate onSubmit={(event) => void save(event)}>
      <input ref={input} className="ui-vh" type="file" accept="image/png,image/jpeg,image/webp" tabIndex={-1} aria-hidden="true"
        onChange={(event) => { void pick(event.target.files?.[0]); event.target.value = ''; }} />
      {chosen ? (
        <div className="sset-photo" data-photo-preview="">
          <Avatar name={name} photo={chosen.url} size="lg" tone="me" />
          <Avatar name={name} photo={chosen.url} size="sm" tone="me" />
          <span className="sset-row__s">{t('account.photo.square')}</span>
        </div>
      ) : null}
      {error ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{error}</p> : null}
      <div className="details__actions">
        <Button variant="quiet" onClick={() => input.current?.click()} disabled={busy !== null}>{chosen ? t('account.photo.chooseAnother') : t('account.photo.choose')}</Button>
        {hasPhoto ? <Button variant="quiet" busy={busy === 'remove'} disabled={busy === 'save'} onClick={() => void remove()}>{t('account.photo.remove')}</Button> : null}
        {chosen ? <Button type="submit" variant="primary" busy={busy === 'save'} disabled={busy === 'remove'}>{t('account.photo.save')}</Button> : null}
      </div>
    </form>
  );
}

function NameForm({ current, onDone }: { current: string; onDone: () => void }) {
  const t = useT('account');
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    const next = value.trim();
    if (!next) { setError(t('account.name.enter')); return; }
    if (next === current) { onDone(); return; }
    setBusy(true); setError('');
    try { await updateName(next); onDone(); } catch (cause) { setError(failure(cause, t('account.name.saveFailed'))); } finally { setBusy(false); }
  }
  return (
    <form className="sset-acct__fields" noValidate onSubmit={(event) => void submit(event)}>
      <Input label={t('account.name.title')} autoComplete="name" value={value} maxLength={200} autoFocus={writeNow} error={error || undefined} hint={t('account.name.hint')} onChange={(event) => { setValue(event.target.value); setError(''); }} />
      <div className="details__actions"><Button type="submit" variant="primary" busy={busy}>{t('account.name.save')}</Button></div>
    </form>
  );
}

function EmailForm({ current, onDone }: { current: string; onDone: (message: string) => void }) {
  const t = useT('account');
  const [value, setValue] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ email?: string; password?: string; form?: string }>({});
  async function submit(event: FormEvent) {
    event.preventDefault();
    const next = value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next)) { setErrors({ email: t('account.email.enterNew') }); return; }
    if (next === current.toLowerCase()) { setErrors({ email: t('account.email.same') }); return; }
    if (!password) { setErrors({ password: t('account.password.enterCurrent') }); return; }
    setBusy(true); setErrors({});
    try {
      await changeEmail(next, password);
      // The server answers the same whether the address changed at once, waits for its link, or belongs to someone else.
      const me = await getMe();
      onDone(me?.user.email.toLowerCase() === next ? t('account.email.changedTo', { email: next }) : t('account.email.linkSent', { email: next }));
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'INVALID_PASSWORD') setErrors({ password: t('account.password.wrong') });
      else setErrors({ form: failure(cause, t('account.email.changeFailed')) });
    } finally { setBusy(false); }
  }
  return (
    <form className="sset-acct__fields" noValidate onSubmit={(event) => void submit(event)}>
      <Input label={t('account.email.new')} type="email" inputMode="email" autoComplete="email" autoCapitalize="none" spellCheck={false} autoFocus={writeNow} value={value}
        error={errors.email} onChange={(event) => { setValue(event.target.value); setErrors({}); }} />
      <Input label={t('account.password.current')} type="password" autoComplete="current-password" value={password} error={errors.password}
        onChange={(event) => { setPassword(event.target.value); setErrors({}); }} />
      {errors.form ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{errors.form}</p> : null}
      <div className="details__actions"><Button type="submit" variant="primary" busy={busy}>{t('account.email.change')}</Button></div>
    </form>
  );
}

function PasswordForm({ onDone }: { onDone: (others: boolean) => void }) {
  const t = useT('account');
  const [currentPassword, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [others, setOthers] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<{ current?: string; next?: string; form?: string }>({});
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!currentPassword) { setErrors({ current: t('account.password.enterCurrent') }); return; }
    if (next.length < PASSWORD_MIN_LENGTH) { setErrors({ next: t('account.password.atLeast', { count: PASSWORD_MIN_LENGTH }) }); return; }
    if (next.length > PASSWORD_MAX_LENGTH) { setErrors({ next: t('account.password.atMost', { count: PASSWORD_MAX_LENGTH }) }); return; }
    setBusy(true); setErrors({});
    try { await changePassword(currentPassword, next, others); onDone(others); } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'INVALID_PASSWORD') setErrors({ current: t('account.password.wrong') });
      else setErrors({ form: failure(cause, t('account.password.changeFailed')) });
    } finally { setBusy(false); }
  }
  return (
    <form className="sset-acct__fields" noValidate onSubmit={(event) => void submit(event)}>
      <Input label={t('account.password.current')} type="password" autoComplete="current-password" autoFocus={writeNow} value={currentPassword} error={errors.current}
        onChange={(event) => { setCurrent(event.target.value); setErrors({}); }} />
      <Input label={t('account.password.new')} type="password" autoComplete="new-password" value={next} error={errors.next}
        hint={t('account.password.hint', { count: PASSWORD_MIN_LENGTH })} onChange={(event) => { setNext(event.target.value); setErrors({}); }} />
      {/* An on/off in Settings is always this switch (#872). */}
      <div className="sset-acct__switch"><SwitchRow label={t('account.password.signOutOthers')} checked={others} onChange={setOthers} /></div>
      {errors.form ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{errors.form}</p> : null}
      <div className="details__actions"><Button type="submit" variant="primary" busy={busy}>{t('account.password.change')}</Button></div>
    </form>
  );
}

const dated = (iso: string) => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? iso : formatDate(date, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };

/** A plain name for a browser from its user agent: enough to tell devices apart, never the raw string; an app that is no browser says its own name. */
function deviceName(t: T, agent: string | null): string {
  if (!agent) return t('account.device.unknown');
  // The browsers that carry another's name in their agent come first: Chrome and Edge on iPhone and Android say Safari or Chrome too.
  const browser = /Edg(e|A|iOS)?\//.test(agent) ? 'Edge' : /OPR\/|Opera/.test(agent) ? 'Opera' : /SamsungBrowser\//.test(agent) ? 'Samsung Internet' : /Firefox\/|FxiOS\//.test(agent) ? 'Firefox' // i18n-skip: browser names
    : /Chrome\/|CriOS\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : /^(?!Mozilla)[A-Za-z][\w.-]*(?=\/)/.exec(agent)?.[0] ?? t('account.device.unknown');
  const system = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android' : /CrOS/.test(agent) ? 'ChromeOS' : /Mac OS X/.test(agent) ? 'Mac'
    : /Windows/.test(agent) ? 'Windows' : /Linux/.test(agent) ? 'Linux' : '';
  return system ? t('account.device.on', { browser, system }) : browser;
}

/** Where the person is signed in: this device first, then the others with End, and one way to end them all. */
function Sessions() {
  const t = useT('account');
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const load = (signal?: AbortSignal) => listSessions(signal).then((list) => { setSessions(list); setFailed(false); }, () => { if (!signal?.aborted) setFailed(true); });
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, []);
  async function end(id: string | 'others') {
    setBusy(id); setStatus('');
    try {
      if (id === 'others') {
        const { revoked, disconnected } = await endOtherSessions();
        const devices = t('account.sessions.signedOutMany', { count: revoked });
        setStatus(disconnected ? t('account.sessions.aiDisconnected', { signedOut: devices }) : devices);
      }
      else { await endSession(id); setStatus(t('account.sessions.signedOutThat')); }
      await load();
    } catch { setStatus(t('account.sessions.failed')); } finally { setBusy(null); }
  }
  const ordered = sessions ? [...sessions.filter((item) => item.current), ...sessions.filter((item) => !item.current)] : null;
  const others = ordered?.filter((item) => !item.current).length ?? 0;
  return (
    <section aria-labelledby="account-sessions">
      <h3 className="sset-sub" id="account-sessions">{t('account.sessions.title')}</h3>
      {failed ? <p className="sset-note" role="alert">{t('account.sessions.listFailed')} <button type="button" className="ui-link" onClick={() => void load()}>{t('account.sessions.tryAgain')}</button></p>
        : !ordered ? <p className="sset-note"><Spinner label={t('account.sessions.loading')} /></p> : (
          <ul className="sset-card" aria-label={t('account.sessions.list')}>
            {ordered.map((item) => (
              <li key={item.id} className="sset-row">
                <span className="sset-row__ic" aria-hidden="true"><Icon name="monitor" size={16} /></span>
                <span className="sset-row__b">
                  <span className="sset-row__t">{deviceName(t, item.userAgent)}{item.current ? <span className="sset-row__meta">{t('account.sessions.thisDevice')}</span> : null}</span>
                  <span className="sset-row__s">{t('account.sessions.signedIn', { when: dated(item.createdAt) })}</span>
                </span>
                {item.current ? null : <Button variant="quiet" size="sm" busy={busy === item.id} onClick={() => void end(item.id)}>{t('account.sessions.signOut')}<span className="ui-vh"> {t('account.sessions.signOutNamed', { device: deviceName(t, item.userAgent), when: dated(item.createdAt) })}</span></Button>}
              </li>
            ))}
          </ul>
        )}
      {others > 1 ? <div className="details__actions sset-gap sset-lead"><Button variant="secondary" busy={busy === 'others'} onClick={() => void end('others')}>{t('account.sessions.signOutOthers')}</Button></div> : null}
      <p className="sset-acct__done" role="status">{status}</p>
    </section>
  );
}

/**
 * "Show when I was last active" (#1225, C-58): the person's own switch, on by default. Off, the server erases the time it holds and the people
 * lists show no line for them. The switch shows the new state at once and goes back, with the reason, when the server did not accept it.
 */
export function LastActiveSwitch({ shows }: { shows: boolean }) {
  const t = useT('account');
  const revalidator = useRevalidator();
  // What the person just chose, until the shell has read it back; then the shell's own value again.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const on = chosen ?? shows;
  async function change(next: boolean) {
    if (busy.current) return;
    busy.current = true; setChosen(next); setFailed(false);
    try {
      await setShowLastActive(next);
      await revalidator.revalidate();
    } catch {
      setFailed(true);
    } finally { busy.current = false; setChosen(null); }
  }
  return (
    <>
      <div className="sset-card sset-gap" data-last-active-switch={on ? 'on' : 'off'}>
        <SwitchRow label={t('account.lastActive.label')} checked={on} onChange={(next) => void change(next)}
          detail={t('account.lastActive.detail')} />
      </div>
      {failed ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{t('account.lastActive.failed')}</p> : null}
    </>
  );
}

/**
 * Settings › Account › Language (#1586, C-95): the language Flux speaks to the person in the app, and in the emails and notifications it sends them.
 * "Same as this browser" is the default; choosing a language applies at once and is kept on the account, so every device and every email follows it.
 */
function LanguageForm({ language, languageAuto, onDone }: { language: InterfaceLanguage; languageAuto: boolean; onDone: () => void }) {
  const t = useT('account');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function change(next: string) {
    setBusy(true); setError('');
    try { await chooseLanguage(next as InterfaceLanguage | 'auto'); onDone(); } catch { setError(t('account.language.failed')); } finally { setBusy(false); }
  }
  return (
    <div className="sset-acct__fields">
      <Select aria-label={t('account.language.choose')} value={languageAuto ? 'auto' : language} disabled={busy} onChange={(next) => void change(next)}>
        <Option value="auto">{t('account.language.auto')}</Option>
        {INTERFACE_LANGUAGES.map((code) => <Option key={code} value={code}>{INTERFACE_LANGUAGE_NAMES[code]}</Option>)}
      </Select>
      {error ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{error}</p> : null}
    </div>
  );
}
