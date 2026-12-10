import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Form, Link, Outlet, useActionData, useLoaderData, useLocation, useNavigate, useNavigation, useRevalidator, useSearchParams } from 'react-router';
import type { IdentityCapabilities } from '@flux/contracts';
import { PASSWORD_MIN_LENGTH, claimAddress, getCapabilities, getPendingClaim, getResetLinkAccount, startSso } from '../api/auth';
import { whenPageLive } from '../api/pageLeaving';
import { ApiError, NetworkError } from '../api/client';
import { Button, ErrorState, FluxLogo, Icon, Input } from '../ui';
import { safeNext, signedOauthQuery, takePasswordChangedFor, type FormResult, type SignUpMode, type forgotPasswordLoader } from './logic';
import { focusesOnOpen } from '../ui/focusField';
import { Rich, useT } from '../i18n';

/** The plain Flux logo tile and wordmark, large above the page's title (#351, F-026 S-D/S-P sign-in). */
function Brand() {
  const t = useT('auth');
  return (
    <Link to="/" className="brand" aria-label={t('auth.brand.home')}>
      <FluxLogo size={44} />
      <span className="brand__name" aria-hidden="true">flux</span>{/* i18n-skip: the wordmark */}
    </Link>
  );
}

/** Quiet single-column frame for signing in and account recovery. */
export function AuthLayout() {
  const t = useT('auth');
  const location = useLocation();
  const connectionFlow = location.pathname === '/connect-agent' || location.pathname === '/consent';
  return (
    <div className="auth">
      <a className="ui-skip" href="#auth-main">{t('auth.skip')}</a>
      <main className="auth__main" id="auth-main" tabIndex={-1}>
        {/* Keyed by path so each page settles in when it replaces the previous one. */}
        <div className={`auth__col${connectionFlow ? ' auth__col--connection' : ''}`} key={location.pathname}>
          <Brand />
          <Outlet />
        </div>
      </main>
      <footer className="auth__foot">{t('auth.footer')}</footer>
    </div>
  );
}

function Heading({ title, company, children }: { title: string; company?: string | null; children?: ReactNode }) {
  return (
    <div className="auth__head">
      {company ? <p className="auth__company">{company}</p> : null}
      <h1 className="auth__title">{title}</h1>
      {children ? <p className="auth__lead">{children}</p> : null}
    </div>
  );
}

function FormError({ message, children }: { message?: string; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (message) ref.current?.focus(); }, [message]);
  if (!message) return null;
  return (
    <div className="auth__error" role="alert" tabIndex={-1} ref={ref}>
      <Icon name="alert" />
      <div><p>{message}</p>{children}</div>
    </div>
  );
}

function useSubmitting() {
  const navigation = useNavigation();
  return navigation.state === 'submitting' || (navigation.state === 'loading' && navigation.formMethod !== undefined);
}

/** Focus the first invalid field after a failed submit. */
function useFocusFirstInvalid(result: FormResult | undefined) {
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (result?.fieldErrors && Object.values(result.fieldErrors).some(Boolean)) {
      formRef.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
    }
  }, [result]);
  return formRef;
}

const NOTICES: Record<string, string> = {
  'signed-out': 'auth.notice.signedOut',
  'password-changed': 'auth.notice.passwordChanged',
  'email-verified': 'auth.notice.emailVerified',
};

/** The operator's single sign-on, when configured (#113). Hidden while unknown or unavailable. */
const SSO_RECHECK_MS = 5000;

/**
 * The capabilities the route's loader read before the page showed (#847), kept fresh only where it matters: asked again every few
 * seconds while the provider is unreachable, so its button comes back without a reload; asked once if the loader could not read them.
 */
function useCapabilities(first: IdentityCapabilities | null) {
  const [capabilities, setCapabilities] = useState<IdentityCapabilities | null>(first);
  const known = capabilities !== null;
  const unreachable = capabilities?.sso !== null && capabilities?.sso?.reachable === false;
  useEffect(() => {
    if (known && !unreachable) return undefined;
    const controller = new AbortController();
    let waiting: () => void = () => undefined;
    const load = () => {
      // A page being left starts no read (#471); one whose navigation was cancelled reads once it is live.
      waiting();
      waiting = whenPageLive(() => {
        getCapabilities(controller.signal).then(setCapabilities).catch(() => undefined);
      });
    };
    if (!known) load();
    const timer = unreachable ? window.setInterval(load, SSO_RECHECK_MS) : undefined;
    return () => {
      waiting();
      controller.abort();
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [known, unreachable]);
  return capabilities;
}



function SsoSignIn({ sso, next, oauthQuery }: { sso: NonNullable<IdentityCapabilities['sso']>; next: string | null; oauthQuery?: string }) {
  const t = useT('auth');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const unreachable = t('auth.sso.unreachable', { label: sso.label });
  const start = async () => {
    setBusy(true); setFailed('');
    try {
      const { url } = await startSso(sso.providerId, oauthQuery ? '/' : safeNext(next), oauthQuery);
      window.location.assign(url);
    } catch (error) {
      setBusy(false);
      setFailed(error instanceof NetworkError ? t('auth.error.network') : unreachable);
    }
  };
  return (
    <div className="auth__sso">
      <Button variant="primary" size="lg" block busy={busy} disabled={!sso.reachable} onClick={() => void start()}>{t('auth.sso.signInWith', { label: sso.label })}</Button>
      {failed || !sso.reachable ? <p className="auth__sso-error" role="alert">{failed || unreachable}</p> : null}
    </div>
  );
}

const SSO_MESSAGES: Record<string, string> = {
  no_refresh_token: 'auth.sso.noRefreshToken',
  email_held: 'auth.sso.emailHeld',
  sign_in_closed: 'auth.sso.signInClosed',
};

export function SignInPage() {
  const t = useT('auth');
  const result = useActionData() as FormResult | undefined;
  const submitting = useSubmitting();
  const formRef = useFocusFirstInvalid(result);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const notice = params.get('notice');
  const location = useLocation();
  const next = location.pathname === '/login' ? `${location.pathname}${location.search}` : params.get('next');
  const shownRef = useRef<string | null>(null);
  const { capabilities: loaded } = useLoaderData() as { capabilities: IdentityCapabilities | null };
  const capabilities = useCapabilities(loaded);
  const sso = capabilities?.sso ?? null;
  const ssoOnly = capabilities?.ssoOnly ?? false;
  const ssoFailed = params.get('sso') === 'failed';
  const reason = params.get('sso_reason');
  const ssoMessage = t((reason && SSO_MESSAGES[reason]) || 'auth.sso.failed');
  // On the MCP authorization step the page is `/login?<signed request>` (#310): the provider button carries it.
  const oauthQuery = location.pathname === '/login' ? signedOauthQuery(location.search) ?? undefined : undefined;

  // One-time notices arrive as a query flag and drop it from the address. What they say stays on the page until the person signs in (#1424):
  // "Your password was changed" is the answer to the reset just made, not a toast that may pass unseen.
  const [said, setSaid] = useState<string | null>(() => (notice && NOTICES[notice] ? notice : null));
  // After a reset the address it was for is filled in (personas-35), so only the new password is left to type.
  const [changedFor] = useState(() => (notice === 'password-changed' ? takePasswordChangedFor() : null));
  useEffect(() => {
    if (!notice || !NOTICES[notice] || shownRef.current === notice) return;
    shownRef.current = notice;
    setSaid(notice);
    const rest = new URLSearchParams(params);
    rest.delete('notice');
    navigate({ search: rest.toString() ? `?${rest}` : '' }, { replace: true });
  }, [notice, params, navigate]);
  const saidLine = said ? <p className="auth__notice" role="status"><Icon name="check" size={14} />{t(NOTICES[said]!)}</p> : null;

  const suffix = next ? `?next=${encodeURIComponent(next)}` : '';
  // With the sole provider in SSO-only mode, single sign-on is the only way in: no password form (F-024 S5a/S5b).
  if (sso && ssoOnly) {
    return (
      <>
        <Heading title={t('auth.signIn.label')} company={capabilities?.company}>{t('auth.signIn.lead')}</Heading>
        {saidLine}
        <div className="auth__card">
          <SsoSignIn sso={sso} next={next} oauthQuery={oauthQuery} />
          <FormError message={ssoFailed ? ssoMessage : undefined} />
        </div>
      </>
    );
  }
  return (
    <>
      <Heading title={t('auth.signIn.label')} company={capabilities?.company}>{t('auth.signIn.lead')}</Heading>
      {saidLine}
      <div className="auth__card">
        <Form method="post" className="auth__form" noValidate ref={formRef} aria-label={t('auth.signIn.label')}>
          <FormError message={result?.formError ?? (ssoFailed ? ssoMessage : undefined)} />
          <Input label={t('auth.field.email')} name="email" type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
            defaultValue={result?.values?.email ?? changedFor ?? undefined} error={result?.fieldErrors?.email} autoFocus={focusesOnOpen() && (!changedFor || !!result)} />
          <Input label={t('auth.field.password')} name="password" type="password" autoComplete="current-password" error={result?.fieldErrors?.password}
            labelAside={<Link className="ui-link" to="/forgot-password">{t('auth.signIn.forgot')}</Link>} autoFocus={focusesOnOpen() && !!changedFor && !result} />
          <Button type="submit" variant="primary" size="lg" block busy={submitting}>{submitting ? t('auth.signIn.busy') : t('auth.signIn.label')}</Button>
        </Form>
      </div>
      {/* #1471: accounts come from a link; only a test deployment offers a form without one. */}
      {capabilities?.signup === 'open'
        ? <p className="auth__alt"><Rich area="auth" k="auth.signIn.create" components={[<Link className="ui-link" to={`/sign-up${suffix}`} />]} /></p>
        : <p className="auth__alt">{t('auth.signIn.inviteOnly')}</p>}
    </>
  );
}

/** `/setup` and `/sign-up` (#1471): one form for the owner's account from the setup link and for an account from an invite link. */
export function SignUpPage() {
  const t = useT('auth');
  const { mode } = useLoaderData() as { mode: SignUpMode };
  const result = useActionData() as FormResult | undefined;
  const submitting = useSubmitting();
  const formRef = useFocusFirstInvalid(result);
  const [params] = useSearchParams();
  const next = params.get('next');
  const suffix = next ? `?next=${encodeURIComponent(next)}` : '';
  // The length hint goes away once the password is long enough (#189), and so does the last
  // attempt's error once the password has been changed to a long enough one.
  const [passwordLength, setPasswordLength] = useState(0);
  const [editedAfter, setEditedAfter] = useState<typeof result>(undefined);
  const passwordError = editedAfter === result && passwordLength >= PASSWORD_MIN_LENGTH ? undefined : result?.fieldErrors?.password;
  // A setup link pasted into a /setup tab that is already open changes only the fragment, which reads no loader again (personas-30): its
  // token is read the moment it arrives, as when the link opens a new tab.
  const revalidator = useRevalidator();
  useEffect(() => {
    const arrived = () => { if (window.location.pathname === '/setup' && window.location.hash.length > 1) void revalidator.revalidate(); };
    window.addEventListener('hashchange', arrived);
    return () => window.removeEventListener('hashchange', arrived);
  }, [revalidator]);
  if (mode.kind === 'closed') {
    return (
      <>
        <Heading title={t('auth.signUp.askInvite')}>{t('auth.inviteOnly')}</Heading>
        <p className="auth__alt"><Link className="ui-link" to={`/sign-in${suffix}`}>{t('auth.signIn.label')}</Link></p>
      </>
    );
  }
  if (mode.kind === 'set-up') {
    return (
      <>
        <Heading title={t('auth.signUp.setUpTitle')}>{t('auth.signUp.setUpLead')}</Heading>
        {/* One button needs no card around it (visual review 2026-11-17, core 25): it stands as wide as a form, where a form's would. */}
        <Link className="ui-btn ui-btn--primary ui-btn--lg ui-btn--block" to="/sign-in">{t('auth.signIn.label')}</Link>
      </>
    );
  }
  if (mode.kind === 'no-setup-link') {
    return <Heading title={t('auth.signUp.noSetupTitle')}>{t('auth.signUp.noSetupLead')}</Heading>;
  }
  const setup = mode.kind === 'setup';
  const locked = mode.kind === 'invite' ? mode.email : null;
  const title = setup ? t('auth.signUp.setupTitle') : mode.kind === 'invite' ? t('auth.join.title', { company: mode.company }) : t('auth.signUp.createTitle');
  const lead = setup ? t('auth.signUp.setupLead') : t('auth.signUp.createLead');
  return (
    <>
      <Heading title={title}>{lead}</Heading>
      <Form method="post" className="auth__form" noValidate ref={formRef} aria-label={setup ? t('auth.signUp.ownerForm') : t('auth.signUp.form')}>
        <FormError message={result?.formError}>
          {result?.accountExists ? <p><Link className="ui-link" to="/sign-in">{t('auth.signIn.label')}</Link> · <Link className="ui-link" to="/forgot-password">{t('auth.reset.link')}</Link></p> : null}
        </FormError>
        {setup ? <input type="hidden" name="setupToken" value={mode.token} /> : null}
        {mode.kind === 'invite' ? <input type="hidden" name="inviteToken" value={mode.token} /> : null}
        <Input label={t('auth.field.name')} name="name" autoComplete="name" defaultValue={result?.values?.name} error={result?.fieldErrors?.name}
          hint={t('auth.field.nameHint')} autoFocus={focusesOnOpen()} />
        <Input label={t('auth.field.email')} name="email" type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
          readOnly={locked !== null} hint={locked !== null ? t('auth.field.joinEmail') : undefined}
          defaultValue={locked ?? result?.values?.email ?? params.get('email') ?? undefined} error={result?.fieldErrors?.email} />
        <Input label={t('auth.field.password')} name="password" type="password" autoComplete="new-password" error={passwordError}
          onChange={(event) => { setPasswordLength(event.target.value.length); setEditedAfter(result); }}
          hint={passwordLength >= PASSWORD_MIN_LENGTH ? undefined : t('auth.signUp.hint', { count: PASSWORD_MIN_LENGTH })} />
        <Button type="submit" variant="primary" size="lg" block busy={submitting}>{submitting ? t('auth.signUp.busy') : setup ? t('auth.signUp.ownerButton') : t('auth.signUp.form')}</Button>
      </Form>
      {setup ? null : <p className="auth__alt"><Rich area="auth" k="auth.signIn.alreadyHave" components={[<Link className="ui-link" to={`/sign-in${suffix}`} />]} /></p>}
    </>
  );
}

/**
 * A provider sign-in found its verified email on a Flux account nobody has verified (#313). Linking comes first:
 * the person can sign in to that account. Claiming releases the address from it; its data stays with it.
 */
export function ClaimPage() {
  const t = useT('auth');
  const [params] = useSearchParams();
  const [claim, setClaim] = useState<{ email: string } | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const back = params.get('return') ?? '/sign-in';
  const oauthQuery = signedOauthQuery(back.includes('?') ? back.slice(back.indexOf('?')) : '') ?? undefined;
  useEffect(() => {
    const controller = new AbortController();
    getPendingClaim(controller.signal).then(setClaim).catch(() => setClaim(null));
    return () => controller.abort();
  }, []);
  const capabilities = useCapabilities(null);
  const sso = capabilities?.sso;
  const linkable = capabilities?.linkable === true;
  const confirm = async () => {
    if (!sso) return;
    setBusy(true); setFailed('');
    try {
      await claimAddress();
      const { url } = await startSso(sso.providerId, '/', oauthQuery);
      window.location.assign(url);
    } catch (error) {
      setBusy(false);
      setFailed(error instanceof ApiError && error.status === 409 ? t('auth.claim.taken')
        : error instanceof NetworkError ? t('auth.error.network') : t('auth.claim.failed'));
    }
  };
  if (claim === undefined) return <Heading title={t('auth.moment')} />;
  if (claim === null) {
    return (
      <ErrorState level={1} title={t('auth.claim.nothingTitle')}
        actions={<Link className="ui-btn ui-btn--secondary ui-btn--lg" to={back}>{t('auth.backToSignIn')}</Link>}>
        <p>{t('auth.claim.nothingText')}</p>
      </ErrorState>
    );
  }
  return (
    <>
      <Heading title={t('auth.claim.title')}>
        <Rich area="auth" k="auth.claim.lead" values={{ email: claim.email }} components={[<strong />]} />
      </Heading>
      <div className="auth__notice" role="status">
        <Icon name="alert" />
        <div>
          <p><Rich area="auth" k={linkable ? 'auth.claim.linkFirst' : 'auth.claim.keep'} components={[<strong />]} /></p>
          <p><Rich area="auth" k="auth.claim.claim" components={[<strong />]} /></p>
        </div>
      </div>
      {failed ? <FormError message={failed} /> : null}
      <div className="auth__form">
        {linkable ? <Link className="ui-btn ui-btn--primary ui-btn--lg ui-btn--block" to="/sign-in">{t('auth.claim.signInThere')}</Link> : null}
        <Button variant="secondary" size="lg" block busy={busy} disabled={!sso} onClick={() => void confirm()}>{t('auth.claim.button')}</Button>
      </div>
      <p className="auth__alt"><Link className="ui-link" to={back}>{t('auth.claim.cancel')}</Link></p>
    </>
  );
}

function ResetUnavailable() {
  const t = useT('auth');
  return (
    <div className="auth__notice" role="status">
      <Icon name="mail" />
      <div>
        <p><strong>{t('auth.reset.unavailableTitle')}</strong></p>
        <p>{t('auth.reset.unavailableText')}</p>
      </div>
    </div>
  );
}

export function ForgotPasswordPage() {
  const t = useT('auth');
  const { passwordReset } = useLoaderData() as Awaited<ReturnType<typeof forgotPasswordLoader>>;
  const result = useActionData() as FormResult | undefined;
  const submitting = useSubmitting();
  const formRef = useFocusFirstInvalid(result);
  const unavailable = passwordReset === 'unavailable' || result?.resetUnavailable;

  if (result?.sentTo) {
    return (
      <>
        <Heading title={t('auth.reset.checkEmail')} />
        <div className="auth__sent" role="status">
          <p><Rich area="auth" k="auth.reset.sent" values={{ email: result.sentTo }} components={[<strong />]} /></p>
          <p>{t('auth.reset.nothingArrived')}</p>
        </div>
        <p className="auth__alt"><Link className="ui-link" to="/sign-in">{t('auth.backToSignIn')}</Link></p>
      </>
    );
  }

  return (
    <>
      <Heading title={t('auth.reset.title')}>{unavailable ? null : t('auth.reset.lead')}</Heading>
      {/* Without email there is nothing to fill in: the message and the way back only (#763 FR-6). */}
      {unavailable ? <><ResetUnavailable /><p className="auth__alt"><Link className="ui-link" to="/sign-in">{t('auth.backToSignIn')}</Link></p></> : <><Form method="post" className="auth__form" noValidate ref={formRef} aria-label={t('auth.reset.requestForm')}>
        <FormError message={result?.formError} />
        <Input label={t('auth.field.email')} name="email" type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
          defaultValue={result?.values?.email} error={result?.fieldErrors?.email} autoFocus={focusesOnOpen()} />
        <Button type="submit" variant="primary" size="lg" block busy={submitting}>{submitting ? t('auth.reset.sending') : t('auth.reset.send')}</Button>
      </Form>
      <p className="auth__alt"><Link className="ui-link" to="/sign-in">{t('auth.backToSignIn')}</Link></p></>}
    </>
  );
}

export function ResetPasswordPage() {
  const t = useT('auth');
  const result = useActionData() as FormResult | undefined;
  const submitting = useSubmitting();
  const formRef = useFocusFirstInvalid(result);
  const [params] = useSearchParams();
  // A mailed link arrives as `?token=`; one made in Settings › Company or by ./flux reset-link carries it after `#` (#1471), which is
  // kept for this page and taken out of the address.
  const [fromHash] = useState(() => window.location.hash.replace(/^#/, '').trim());
  useEffect(() => {
    if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  }, []);
  const token = params.get('token') || fromHash || null;
  const linkError = params.get('error');
  // Whose password it is: the address of the account the link is for, once the server says (a link that no longer works is told on Save, as before).
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    if (!token || linkError) return;
    const controller = new AbortController();
    getResetLinkAccount(token, controller.signal).then(setAccount, () => undefined);
    return () => controller.abort();
  }, [token, linkError]);

  // A link the server refused on Save is the same dead link: the page says so, without the filled form under it (visual review
  // 2026-11-17, core 25).
  if (!token || linkError || result?.invalidToken) {
    return (
      <ErrorState level={1} title={t('auth.reset.deadTitle')}
        actions={<><Link className="ui-btn ui-btn--primary ui-btn--lg" to="/forgot-password">{t('auth.reset.requestNew')}</Link><Link className="ui-btn ui-btn--secondary ui-btn--lg" to="/sign-in">{t('auth.backToSignIn')}</Link></>}>
        <p>{t('auth.reset.deadText', { has: result?.invalidToken && result.formError ? 'yes' : 'no', error: result?.formError ?? '' })}</p>
      </ErrorState>
    );
  }

  return (
    <>
      <Heading title={t('auth.reset.chooseTitle')}>{t('auth.reset.chooseLead', { has: account ? 'yes' : 'no', account: account ?? '' })}</Heading>
      <Form method="post" className="auth__form" noValidate ref={formRef} aria-label={t('auth.reset.chooseTitle')}>
        <FormError message={result?.formError} />
        <input type="hidden" name="token" value={token} />
        {/* The address named above goes with the form, not in a link: the sign-in page after it fills Email with it (personas-35). */}
        {account ? <input type="hidden" name="account" value={account} /> : null}
        <Input label={t('auth.field.newPassword')} name="password" type="password" autoComplete="new-password" error={result?.fieldErrors?.password}
          hint={t('auth.reset.hint', { count: PASSWORD_MIN_LENGTH })} autoFocus={focusesOnOpen()} />
        <Input label={t('auth.field.repeatPassword')} name="confirm" type="password" autoComplete="new-password" error={result?.fieldErrors?.confirm} />
        <Button type="submit" variant="primary" size="lg" block busy={submitting}>{submitting ? t('auth.reset.saving') : t('auth.reset.save')}</Button>
      </Form>
    </>
  );
}

/** Reached by address; the account menu signs out directly. */
export function SignOutPage() {
  const t = useT('auth');
  const result = useActionData() as FormResult | undefined;
  const submitting = useSubmitting();
  const { capabilities } = useLoaderData() as { capabilities: IdentityCapabilities | null };
  // With single sign-on as the only way in there is no password to remember (#847).
  const sso = capabilities?.ssoOnly ? capabilities.sso : null;
  return (
    <>
      <Heading title={t('auth.signOut.title')}>{sso ? t('auth.signOut.withSso', { label: sso.label }) : t('auth.signOut.withPassword')}</Heading>
      <Form method="post" className="auth__form" aria-label={t('auth.signOut.label')}>
        <FormError message={result?.formError} />
        <Button type="submit" variant="primary" size="lg" block busy={submitting}>{submitting ? t('auth.signOut.busy') : t('auth.signOut.label')}</Button>
      </Form>
      <p className="auth__alt"><Link className="ui-link" to="/">{t('auth.signOut.stay')}</Link></p>
    </>
  );
}
