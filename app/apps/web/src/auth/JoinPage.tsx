import { useEffect, useRef, useState } from 'react';
import { Form, Link, useActionData, useLocation, useNavigate, useNavigation, useRevalidator } from 'react-router';
import type { AcceptInviteResult, IdentityCapabilities, InvitePreview } from '@flux/contracts';
import { PASSWORD_MIN_LENGTH, getCapabilities, getMe, type MeResponse } from '../api/auth';
import { ApiError, NetworkError } from '../api/client';
import { acceptInvite, previewInvite } from '../people/api';
import { Button, Icon, Input, Spinner } from '../ui';
import type { FormResult } from './logic';
import { focusesOnOpen } from '../ui/focusField';
import { Rich, formatDate, useT } from '../i18n';

// The page an invite link opens (F-035, #763 PE-2): `/join#<token>`. The token stays in the fragment (never sent in a
// request line) and in this tab's session storage, so signing in comes back here with it. Founder decision 2026-11-13 (#1438):
// the page is the create-account form first (sign in second), joining lands in Everyone with the composer ready, there is no
// "You joined" step, and a member's ordinary role needs no explaining.

const STORE = 'flux.invite-token';

function readToken(): string {
  const fromHash = window.location.hash.replace(/^#/, '').trim();
  try {
    if (fromHash) { sessionStorage.setItem(STORE, fromHash); forgetJoined(); }
    return fromHash || sessionStorage.getItem(STORE) || '';
  } catch { return fromHash; }
}
function forgetToken() { try { sessionStorage.removeItem(STORE); } catch { /* nothing kept */ } }

/**
 * This tab joined with its link (#1424, persona A-2): the landing replaced `/join` in the history, and a reload, a restored tab or Back that
 * still reaches `/join` opens Flux, never "Open the invite link again" to someone who is already in. A new link opened here clears it.
 */
const JOINED = 'flux.invite-joined';
function markJoined() { try { sessionStorage.setItem(JOINED, '1'); } catch { /* nothing kept */ } }
function joinedHere() { try { return sessionStorage.getItem(JOINED) === '1'; } catch { return false; } }
function forgetJoined() { try { sessionStorage.removeItem(JOINED); } catch { /* nothing kept */ } }

type State =
  | { kind: 'loading' }
  | { kind: 'problem'; problem: Problem }
  /** `ssoOnly`: the provider's label when single sign-on is the only way in (then the provider makes the account, F-024). */
  | { kind: 'ready'; preview: InvitePreview; me: MeResponse | null; ssoOnly: string | null }
  /** Only an admin of an encrypted space without an unlock password stops here: everyone else opens the space at once. */
  | { kind: 'joined'; result: AcceptInviteResult };

/** What stopped the link, as a name; its title and text are read where the page is drawn, in the language in use. */
type Problem = 'noToken' | 'network' | 'used' | 'expired' | 'revoked' | 'tooMany' | 'invalid';
const PROBLEM_WORDS: Record<Problem, [title: string, text: string]> = {
  noToken: ['auth.join.noToken.title', 'auth.join.noToken.text'],
  network: ['auth.join.network.title', 'auth.join.network.text'],
  used: ['auth.join.used.title', 'auth.join.used.text'],
  expired: ['auth.join.expired.title', 'auth.join.expired.text'],
  revoked: ['auth.join.revoked.title', 'auth.join.revoked.text'],
  tooMany: ['auth.join.tooMany.title', 'auth.join.tooMany.text'],
  invalid: ['auth.join.invalid.title', 'auth.join.invalid.text'],
};

function problemOf(error: unknown): Problem {
  if (error instanceof NetworkError) return 'network';
  if (error instanceof ApiError) {
    if (error.code === 'INVITE_USED') return 'used';
    if (error.code === 'INVITE_EXPIRED') return 'expired';
    if (error.code === 'INVITE_REVOKED') return 'revoked';
    if (error.status === 429) return 'tooMany';
  }
  return 'invalid';
}

/** Where joining lands: the space the server named, with its composer ready, or Home. */
function landingOf(result: AcceptInviteResult) {
  return result.landingSpaceId ? `/projects/${result.landingSpaceId}` : '/';
}

export function JoinPage() {
  const t = useT('auth');
  const [state, setState] = useState<State>(() => (readToken() || joinedHere() ? { kind: 'loading' } : { kind: 'problem', problem: 'noToken' }));
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState('');
  const navigate = useNavigate();
  const location = useLocation();
  const revalidator = useRevalidator();
  const created = useActionData() as FormResult | undefined;
  // Back on `/join` after this tab joined, with no new link: Flux opens in its place.
  useEffect(() => { if (!readToken() && joinedHere()) navigate('/', { replace: true }); }, [location.key, navigate]);

  /** What the page shows for the link and this tab's session; `madeHere`: the account was just made on this page, so it joins at once. */
  function show([me, preview, capabilities]: [MeResponse | null, InvitePreview, IdentityCapabilities | null], madeHere: boolean) {
    // An account made from this link joined as it was made (#1471): the page lands it as a join from here does (#763 FT-3, #1438).
    const joinNow = !!me && madeHere && preview.state !== 'member';
    // A link this account already used, or someone already here: Flux opens, with nothing more to say (#1438).
    if (me && preview.state !== 'pending' && !joinNow) { forgetToken(); navigate('/', { replace: true }); return; }
    setState({ kind: 'ready', preview, me, ssoOnly: capabilities?.ssoOnly ? capabilities.sso?.label ?? t('auth.sso.fallback') : null });
    if (joinNow) void join();
  }
  const failed = (error: unknown) => {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    setState({ kind: 'problem', problem: problemOf(error) });
  };
  const fetchLink = (signal?: AbortSignal) => Promise.all([getMe(signal).catch(() => null), previewInvite(readToken(), signal),
    getCapabilities(signal).catch(() => null)]);

  // A link pasted into this tab while the page is open is a navigation of the fragment only, which leaves `location.key` as it was: it is
  // counted here, so the page reads the new link the way it reads any arrival.
  const [pasted, setPasted] = useState(0);
  useEffect(() => {
    const arrived = () => { if (window.location.hash.length > 1) setPasted((count) => count + 1); };
    window.addEventListener('hashchange', arrived);
    return () => window.removeEventListener('hashchange', arrived);
  }, []);

  // Read on arrival, and again when the page is opened again from itself: signing out from here (a link for another address) lands on this same page,
  // signed out, and a new link may be pasted into the tab. Its own create-account form also ends on this page (`created` belongs to that location):
  // with what to fix, the form shows it and nothing is read; with the account made and signed in, the page joins at once, as that account (#1438).
  // One read per arrival, so the submission is never also taken for an arrival (which forgot the token and opened Home before the join could land
  // in Everyone); a pasted link is never taken for the form's answer.
  const opened = useRef(false);
  const readFor = useRef(pasted);
  useEffect(() => {
    const answer = readFor.current === pasted ? created : undefined;
    readFor.current = pasted;
    if (!readToken() || (answer && !answer.created)) return undefined;
    if (opened.current && !answer) setState({ kind: 'loading' });
    opened.current = true;
    // The token is kept in this tab's session storage: take it out of the address and the browser's history.
    if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    const controller = new AbortController();
    fetchLink(controller.signal).then((read) => show(read, !!answer?.created), failed);
    return () => controller.abort();
    // `created` is the action's answer for this very location; `show` and `join` only read this tab's token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key, pasted]);

  async function join() {
    const token = readToken();
    setBusy(true); setRefusal('');
    try {
      const result = await acceptInvite(token);
      forgetToken();
      markJoined();
      // F-030: an admin of an encrypted space without an unlock password is told so before it opens; a toast would not outlive the change of pages.
      if (result.needsUnlockPassword) { setState({ kind: 'joined', result }); return; }
      revalidator.revalidate();
      navigate(landingOf(result), { replace: true, state: { focusComposer: true } });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'INVITE_WRONG_ACCOUNT') {
        setRefusal(t('auth.join.refusal'));
      } else if (error instanceof ApiError && error.status === 401) {
        navigate('/sign-in?next=%2Fjoin');
      } else setState({ kind: 'problem', problem: problemOf(error) });
    } finally { setBusy(false); }
  }

  if (state.kind === 'loading') return <div className="auth__card" aria-busy="true"><Spinner label={t('auth.join.opening')} /></div>;
  if (state.kind === 'problem') {
    return (
      <>
        <div className="auth__head"><h1 className="auth__title">{t(PROBLEM_WORDS[state.problem][0])}</h1><p className="auth__lead">{t(PROBLEM_WORDS[state.problem][1])}</p></div>
        <p className="auth__alt"><Link className="ui-link" to="/">{t('auth.join.openFlux')}</Link></p>
      </>
    );
  }
  if (state.kind === 'joined') {
    const { result } = state;
    const open = () => { revalidator.revalidate(); navigate(landingOf(result), { replace: true, state: { focusComposer: true } }); };
    return (
      <>
        <div className="auth__head"><h1 className="auth__title">{t('auth.join.joinedTitle', { company: result.workspaceName })}</h1>
          <p className="auth__lead">{t('auth.join.joinedRole', { role: result.role, company: result.workspaceName })}</p></div>
        <div className="auth__notice" role="status" data-invite-keys="needed">
          <Icon name="lock" />
          <div>
            <p><strong>{t('auth.join.joinedNeeded', { company: result.workspaceName })}</strong></p>
            <p>{t('auth.join.joinedText')}</p>
          </div>
        </div>
        <div className="auth__card"><Button variant="primary" size="lg" block autoFocus onClick={open}>{t('auth.join.open', { company: result.workspaceName })}</Button></div>
      </>
    );
  }

  const { preview, me, ssoOnly } = state;
  // The address a link is for is said once (persona round 6): on the create-account form it is the Email field itself, so the note leaves it out.
  const notesFor = (address: boolean) => (address && preview.emailLocked) || preview.encrypted ? (
    <div className="auth__notice" role="note">
      <Icon name={preview.encrypted ? 'lock' : 'mail'} />
      <div>
        {address && preview.emailLocked ? <p><Rich area="auth" k="auth.join.linkFor" values={{ known: preview.email ? 'yes' : 'no', email: preview.email ?? '' }} components={[<strong />]} /></p> : null}
        {preview.encrypted ? <p>{t('auth.join.encrypted', { company: preview.workspaceName, role: preview.role })}</p> : null}
      </div>
    </div>
  ) : null;
  const notes = notesFor(true);
  const head = (
    <div className="auth__head">
      <h1 className="auth__title">{t('auth.join.title', { company: preview.workspaceName })}</h1>
      {/* A link made from a space names it (#1424): the person learns where they will land, not only the company. */}
      <p className="auth__lead">{t('auth.join.invited', { who: preview.invitedBy, hasSpace: preview.spaceName ? 'yes' : 'no', space: preview.spaceName ?? '', role: preview.role })}</p>
    </div>
  );
  const expires = <p className="auth__alt">{t('auth.join.expires', { date: formatDate(preview.expiresAt, { day: 'numeric', month: 'long' }) })}</p>;
  if (me) {
    // A link for one address cannot be used by another account (#1424): no Join that could only be refused. Signing out lands on this page again,
    // signed out, where the address is filled in and locked, for the person who has an account and the one who does not.
    if (preview.email !== null && me.user.email.trim().toLowerCase() !== preview.email) {
      return (
        <>
          {head}
          {notes}
          <div className="auth__card">
            <p className="auth__lead"><Rich area="auth" k="auth.join.signedInAs" values={{ email: me.user.email }} components={[<strong />]} /></p>
            <Form method="post" action="/sign-out" aria-label={t('auth.join.signOutToUse')}>
              <input type="hidden" name="next" value="/join" />
              <Button type="submit" variant="primary" size="lg" block>{t('auth.join.signOutToUse')}</Button>
            </Form>
          </div>
          {expires}
        </>
      );
    }
    return (
      <>
        {head}
        {notes}
        <div className="auth__card">
          <p className="auth__lead"><Rich area="auth" k="auth.join.signedInAs" values={{ email: me.user.email }} components={[<strong />]} /></p>
          {refusal ? <div className="auth__error" role="alert"><Icon name="alert" /><div><p>{refusal}</p></div></div> : null}
          <Button variant="primary" size="lg" block busy={busy} onClick={() => void join()}>{t('auth.join.title', { company: preview.workspaceName })}</Button>
          <p className="auth__alt"><Rich area="auth" k="auth.join.notYou" components={[<Link className="ui-link" to="/sign-out" />]} /></p>
        </div>
        {expires}
      </>
    );
  }
  // F-024: with single sign-on as the only way in, the first sign-in makes the account. Otherwise an invite link always allows one (#1471).
  if (ssoOnly) {
    return (
      <>
        {head}
        {notes}
        <div className="auth__card">
          <Button variant="primary" size="lg" block onClick={() => navigate('/sign-in?next=%2Fjoin')}>{t('auth.join.signInToJoin')}</Button>
          <p className="auth__alt">{t('auth.join.newHere', { sso: ssoOnly })}</p>
        </div>
        {expires}
      </>
    );
  }
  return (
    <>
      {head}
      {notesFor(preview.email === null)}
      <JoinSignUp result={created} token={readToken()} lockedEmail={preview.email} />
      {/* The form's "An account with this email already exists" offers Sign in to join itself: the way is said once. */}
      {created?.accountExists ? null : <p className="auth__alt"><Rich area="auth" k="auth.join.alreadyHave" components={[<Link className="ui-link" to="/sign-in?next=%2Fjoin" />]} /></p>}
      {expires}
    </>
  );
}

/** The create-account form first (#1438): the same fields and rules as the sign-up page; the route's action makes the account, then the page joins. */
function JoinSignUp({ result, token, lockedEmail }: { result: FormResult | undefined; token: string; lockedEmail: string | null }) {
  const t = useT('auth');
  const navigation = useNavigation();
  const submitting = navigation.state === 'submitting' || (navigation.state === 'loading' && navigation.formMethod !== undefined) || !!result?.created;
  const formRef = useRef<HTMLFormElement>(null);
  const [passwordLength, setPasswordLength] = useState(0);
  const [editedAfter, setEditedAfter] = useState<typeof result>(undefined);
  const passwordError = editedAfter === result && passwordLength >= PASSWORD_MIN_LENGTH ? undefined : result?.fieldErrors?.password;
  useEffect(() => {
    if (result?.fieldErrors && Object.values(result.fieldErrors).some(Boolean)) formRef.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
  }, [result]);
  return (
    <Form method="post" className="auth__form" noValidate ref={formRef} aria-label={t('auth.join.form')}>
      {result?.formError ? (
        <div className="auth__error" role="alert"><Icon name="alert" /><div><p>{result.formError}</p>
          {result.accountExists ? <p><Link className="ui-link" to="/sign-in?next=%2Fjoin">{t('auth.join.signInToJoin')}</Link> · <Link className="ui-link" to="/forgot-password">{t('auth.reset.link')}</Link></p> : null}</div></div>
      ) : null}
      <Input label={t('auth.field.name')} name="name" autoComplete="name" defaultValue={result?.values?.name} error={result?.fieldErrors?.name} hint={t('auth.field.nameHint')} autoFocus={focusesOnOpen()} />
      {/* #1471: the account is made from this link; a link for one address fills it in, read-only. */}
      <input type="hidden" name="inviteToken" value={token} />
      <Input label={t('auth.field.email')} name="email" type="email" autoComplete="email" inputMode="email" autoCapitalize="none" spellCheck={false}
        readOnly={lockedEmail !== null} defaultValue={lockedEmail ?? result?.values?.email} error={result?.fieldErrors?.email}
        hint={lockedEmail !== null ? t('auth.field.joinEmail') : undefined} />
      <Input label={t('auth.field.password')} name="password" type="password" autoComplete="new-password" error={passwordError}
        onChange={(event) => { setPasswordLength(event.target.value.length); setEditedAfter(result); }}
        hint={passwordLength >= PASSWORD_MIN_LENGTH ? undefined : t('auth.signUp.hint', { count: PASSWORD_MIN_LENGTH })} />
      <Button type="submit" variant="primary" size="lg" block busy={submitting}>{submitting ? t('auth.join.joining') : t('auth.join.form')}</Button>
    </Form>
  );
}
