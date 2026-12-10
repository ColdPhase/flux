import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { WorkspaceMember } from '@flux/contracts';
import { ApiError } from '../api/client';
import { Button, Icon, Input } from '../ui';
import { Option, Select } from '../ui/Select';
import { encryptionProblem, grantUnlockPassword, isWrongPassword, lockWorkspace, newRecoveryCode, setUnlockPassword, type EncryptedWorkspace, type KeyRotation } from './api';
import { checkPassword, generatePassphrase, loadWords } from './passphrase';
import { PasswordLength, passwordRefusal } from './PasswordLength';
import { RecoveryCodeBlock, useUnkeptCode } from './RecoveryCode';
import { UnlockForm, whoCanUnlock } from './LockedSpace';
import { writeNow } from '../ui/focusField';
import { formatList, useT, type T } from '../i18n';
import { clock, dayOf, whenOf } from './when';

type Panel =
  | { kind: 'password'; via: 'current' | 'recovery' | 'grant' }
  | { kind: 'lock' }
  | { kind: 'unlock' }
  | { kind: 'code' }
  | { kind: 'allow' }
  | { kind: 'shown'; code: string };

const first = (person: string) => person.trim().split(/\s+/)[0] || person;

/**
 * People → Encryption (F-030, #655, S3): its own section before AI, in its place in every state. Everyone reads the first
 * line. Owners and admins get a row of quiet buttons whose places never change: only a button's label or its dimming does
 * (a button that cannot act now is dimmed, not removed). Each button opens one inline group below the row, one at a time.
 * Passwords and the recovery code are typed or shown here and kept nowhere.
 *
 * The wire says whether the caller has a password, when a holder's permission to set a first one ends
 * (`passwordGrantUntil`), whether a recovery code exists, and, on the member rows a holder reads, who lacks a password
 * (`unlockPassword`). So an owner or admin without a password sees **Set your unlock password** while a holder's permission
 * lasts, **Use the recovery code** otherwise, and a dimmed **Set your unlock password** when neither is possible; a holder
 * who lets someone set a first password is offered only the owners and admins without one.
 */
type RotationState = 'stalled' | 'paused' | 'starting' | 'running';
/** Where a key rotation is (S2c): it cannot finish; it waits for an unlock; it is about to start (pending while unlocked); it runs. */
function rotationState(rotation: KeyRotation, locked: boolean): RotationState {
  if (rotation.stalled) return 'stalled';
  if (locked) return 'paused';
  if (!rotation.startedAt) return 'starting';
  return rotation.paused ? 'paused' : 'running';
}
type KeyReason = KeyRotation['reason'];
/** " after Ben left": why the key changes or changed, when the server names the person. */
function why(t: T, reason: KeyReason): string {
  const who = reason?.name ? first(reason.name) : '';
  if (!who) return '';
  return t('encryption.rotation.why', { kind: reason!.kind === 'removed' ? 'removed' : reason!.kind === 'demoted' ? 'demoted' : 'deleted', who });
}
function rotationLine(t: T, rotation: KeyRotation, locked: boolean, name: string): string {
  const why_ = why(t, rotation.reason);
  switch (rotationState(rotation, locked)) {
    // What the security notice every holder gets says too: no table, no column, nothing about the content.
    case 'stalled': return t('encryption.rotation.stalled');
    case 'paused': return t('encryption.rotation.paused', { why: why_, name });
    case 'starting': return t('encryption.rotation.starting', { why: why_, name });
    default: return t('encryption.rotation.running', { why: why_, name, percent: Math.max(0, Math.min(99, Math.round(rotation.percent))) });
  }
}
/** "The new key opens for Ada, Cy and the recovery code.": the holder set the rotation sealed the new key to. */
function openForLine(t: T, rotation: KeyRotation): string {
  const names = (rotation.openFor ?? []).map((holder) => (holder.kind === 'recovery' ? t('encryption.rotation.theCode') : first(holder.name)));
  if (!names.length) return '';
  return t('encryption.rotation.openFor', { list: formatList(names) });
}

export function EncryptionSection({ workspace, members, meId, myRole, offerCode, onChanged }: {
  workspace: EncryptedWorkspace; members: WorkspaceMember[] | null; meId: string; myRole: string;
  /** Counts up when an owner has just removed an owner or admin: the group that makes a new recovery code opens in place. */
  offerCode: number; onChanged: () => void;
}) {
  const t = useT('encryption');
  const enc = workspace.encryption;
  const name = workspace.name;
  const [panel, setPanel] = useState<Panel | null>(null);
  // What the section last said, and the state it holds in (round 15, daily P2-1): "Board minutes is locked." stayed under "Unlocked by Ada" after
  // the space was unlocked from its centre card. A line is shown only while the space is in the state it was said in.
  const [said, setSaid] = useState<{ text: string; state: string | null } | null>(null);
  const setStatus = (text: string, state: string | null = null) => setSaid(text ? { text, state } : null);
  const [offered, setOffered] = useState(offerCode);
  if (offered !== offerCode) { setOffered(offerCode); setPanel({ kind: 'code' }); setStatus(''); }
  const triggers = useRef<Record<string, HTMLButtonElement | null>>({});
  const headingId = useId();
  const lineId = useId();
  const unkept = useUnkeptCode(workspace.id);
  if (!enc) return null;
  const status = said && (said.state ?? enc.state) === enc.state ? said.text : '';

  const manager = myRole === 'owner' || myRole === 'admin';
  const owner = myRole === 'owner';
  const locked = enc.state === 'locked';
  // A key rotation (an owner or admin left) ends the old recovery code until an owner makes a new one.
  const noCode = !enc.recoveryCode;
  const rotation = enc.rotation;
  const changedOn = enc.keyChangedAt && !Number.isNaN(Date.parse(enc.keyChangedAt)) ? dayOf(enc.keyChangedAt) : '';
  const keyWhy = why(t, enc.keyChangeReason);
  // The other owners and admins, whom a holder can let set a first password.
  const candidates = manager && enc.myPassword && members
    ? members.filter((member) => member.userId !== meId && (member.role === 'owner' || member.role === 'admin') && member.unlockPassword === false) : [];
  // A first password: with a holder's permission, or with the recovery code. Neither: the button waits, dimmed, in its place.
  // The server names only a grant that is valid when it answers; one that ran out since is answered in place (403) when it is used.
  const grantUntil = !enc.myPassword && enc.passwordGrantUntil && !Number.isNaN(Date.parse(enc.passwordGrantUntil)) ? enc.passwordGrantUntil : null;
  const firstPassword: Panel = enc.myPassword ? { kind: 'password', via: 'current' } : { kind: 'password', via: grantUntil ? 'grant' : 'recovery' };
  const canFirst = enc.myPassword || !!grantUntil || !noCode;
  const passwordLabel = enc.myPassword ? t('encryption.password.change') : grantUntil || noCode ? t('encryption.password.setYour') : t('encryption.section.useCode');

  // The trigger takes the focus at once, before the open group goes, so it never falls to the page: a lock or unlock turns the space's page
  // into the locked panel or back into Space settings, and each takes a free focus for itself as it opens (test_encrypted_workspaces 22). The
  // next frame puts it there again only if it was lost meanwhile (the trigger drawn anew): a key pressed since (Enter opening the group
  // again) keeps what it focused.
  const closeTo = (key: string) => {
    triggers.current[key]?.focus({ preventScroll: true });
    setPanel(null);
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) triggers.current[key]?.focus({ preventScroll: true });
    });
  };
  const toggle = (next: Panel) => {
    setStatus('');
    setPanel((open) => (open && JSON.stringify(open) === JSON.stringify(next) ? null : next));
  };
  // A button that cannot act while the space is locked is dimmed and still reachable, so nothing around it moves.
  const dim = (also = false) => ({ ...(locked || also ? { 'aria-disabled': true as const } : {}), className: `people__enc-button${locked || also ? ' is-dim' : ''}` });
  const guard = (run: () => void, also = false) => () => { if (locked || also) return; run(); };
  // `holds`: the state the line is about (locked after Lock, unlocked after Unlock); any other line holds in the state it was said in.
  const saved = (message: string, key: string, holds: string = enc.state) => { setStatus(message, holds); closeTo(key); onChanged(); };

  return (
    <section className="details__sec people__enc" aria-labelledby={headingId} data-encryption-section={enc.state}>
      <h4 id={headingId}>{t('encryption.section.title')}</h4>
      <p className="people__enc-line" id={lineId}>{locked ? t('encryption.section.lineLocked')
        : t('encryption.section.lineUnlocked', { hasBy: enc.unlockedBy ? 'yes' : 'no', who: enc.unlockedBy?.name ?? '', ...(enc.unlockedAt ? whenOf(enc.unlockedAt) : { when: 'none', date: '', time: '' }) })}</p>
      {manager ? (
        <>
          <div className="people__enc-actions">
            <Button ref={(element) => { triggers.current.password = element; }} variant="quiet" {...dim(!canFirst)} aria-expanded={panel?.kind === 'password'}
              onClick={guard(() => toggle(firstPassword), !canFirst)}>{passwordLabel}</Button>
            {/* Lock now's slot reads "Unlock…" while locked, for whoever can unlock (UI audit EN-1); its place never changes. */}
            {locked ? (
              <Button ref={(element) => { triggers.current.lock = element; }} variant="quiet" {...(enc.canUnlock ? { className: 'people__enc-button' } : dim())}
                aria-expanded={panel?.kind === 'unlock'} onClick={enc.canUnlock ? () => toggle({ kind: 'unlock' }) : undefined} data-encryption-unlock="">{enc.canUnlock ? t('encryption.section.unlockEllipsis') : t('encryption.section.lockNow')}</Button>
            ) : (
              <Button ref={(element) => { triggers.current.lock = element; }} variant="quiet" {...dim()} aria-expanded={panel?.kind === 'lock'} onClick={guard(() => toggle({ kind: 'lock' }))}>{t('encryption.section.lockNow')}</Button>
            )}
            {owner ? <Button ref={(element) => { triggers.current.code = element; }} variant="quiet" {...dim()} aria-expanded={panel?.kind === 'code' || panel?.kind === 'shown'} onClick={guard(() => toggle({ kind: 'code' }))}>{t('encryption.section.newCode')}</Button> : null}
            {candidates.length ? (
              <Button ref={(element) => { triggers.current.allow = element; }} variant="quiet" {...dim()} aria-expanded={panel?.kind === 'allow'} onClick={guard(() => toggle({ kind: 'allow' }))}>
                {candidates.length === 1 ? t('encryption.section.letOne', { name: first(candidates[0]!.name) }) : t('encryption.section.letSomeone')}
              </Button>
            ) : null}
          </div>
          {locked ? <p className="people__hint" data-locked-hint="">{enc.canUnlock ? t('encryption.section.unlockToChange', { name }) : t('encryption.section.needUnlock', { name, unlockers: whoCanUnlock(t, enc, meId) })}</p> : null}
          {grantUntil ? <p className="people__hint" data-password-grant="">{t('encryption.section.grantUntil', { time: clock(grantUntil) })}</p>
            : !enc.myPassword ? <p className="people__hint">{t('encryption.section.noPassword', { hasCode: noCode ? 'no' : 'yes' })}</p> : null}
          {rotation ? <p className="people__hint" data-key-rotation={rotationState(rotation, locked)}>{rotationLine(t, rotation, locked, name)}</p>
            : changedOn ? <p className="people__hint" data-key-changed="">{t('encryption.section.keyChanged', { date: changedOn, hasWhy: keyWhy ? 'yes' : 'no', why: keyWhy })}</p> : null}
          {rotation && openForLine(t, rotation) ? <p className="people__hint" data-key-open-for="">{openForLine(t, rotation)}</p> : null}
          {owner && unkept && !noCode ? <p className="people__hint" data-unkept-recovery-code="">{t('encryption.section.unkept', { name })}</p> : null}
          {noCode ? <p className="people__hint" data-no-recovery-code="">{t(owner ? 'encryption.section.noCodeOwner' : 'encryption.section.noCodeOther', { name })}</p> : null}
        </>
      ) : null}

      {panel?.kind === 'password' ? (
        <PasswordEditor key={panel.via} workspace={workspace} start={panel.via} recoveryCode={!noCode} onClose={() => closeTo('password')}
          onSaved={(message) => saved(message, 'password')} />
      ) : null}
      {panel?.kind === 'lock' && !locked ? (
        <LockConfirm workspace={workspace} holder={enc.myPassword} onClose={() => closeTo('lock')} onLocked={() => saved(t('encryption.section.isLocked', { name }), 'lock', 'locked')} />
      ) : null}
      {panel?.kind === 'unlock' && locked ? (
        <div className="people__edit people__unlock" role="group" aria-label={t('encryption.unlock.label', { name })}>
          <UnlockForm workspaceId={workspace.id} name={name} encryption={enc} autoFocus={writeNow} onCancel={() => closeTo('lock')}
            onUnlocked={() => saved(t('encryption.section.isUnlocked', { name }), 'lock', 'unlocked')} />
        </div>
      ) : null}
      {panel?.kind === 'code' ? (
        <NewCodeConfirm workspace={workspace} none={noCode} onClose={() => closeTo('code')} onMade={(code) => { setPanel({ kind: 'shown', code }); onChanged(); }} />
      ) : null}
      {panel?.kind === 'shown' ? (
        <div className="people__edit people__code" role="group" aria-label={t('encryption.section.newCodeLabel')}>
          <RecoveryCodeBlock workspaceId={workspace.id} workspaceName={name} code={panel.code} lead={t('encryption.section.newCodeLead', { name })}
            onDone={() => { setStatus(t('encryption.section.codeInUse'), enc.state); closeTo('code'); }} />
        </div>
      ) : null}
      {panel?.kind === 'allow' && candidates.length ? (
        <AllowConfirm workspace={workspace} candidates={candidates} onClose={() => closeTo('allow')}
          onAllowed={(person, until) => saved(t('encryption.section.canSet', { who: first(person.name), hasUntil: until ? 'yes' : 'no', time: until ? clock(until) : '' }), 'allow')} />
      ) : null}
      <p className="people__done" role="status">{status ? <><Icon name="check" size={13} />{status}</> : null}</p>
    </section>
  );
}

/** Focuses the first field of a group when it opens. */
function useFocusFirst<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => { ref.current?.focus({ preventScroll: false }); }, []);
  return ref;
}

const closeOnEscape = (onClose: () => void) => (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };

/** Asks for the holder's own unlock password before a lock-sensitive change. */
function ConfirmGroup({ label, line, field, action, busy, problem, onSubmit, onClose }: {
  label: string; line: string; field: string; action: string; busy: boolean; problem: string; onSubmit: (password: string) => void; onClose: () => void;
}) {
  const t = useT('encryption');
  const [password, setPassword] = useState('');
  const ref = useFocusFirst<HTMLInputElement>();
  const submit = (event: FormEvent) => { event.preventDefault(); if (!busy && password) onSubmit(password); };
  return (
    <form className="details__confirm people__confirm people__edit" role="group" aria-label={label} onSubmit={submit} onKeyDown={closeOnEscape(onClose)} noValidate>
      <p>{line}</p>
      <Input ref={ref} label={field} type="password" autoComplete="current-password" autoCapitalize="none" spellCheck={false} value={password} aria-invalid={problem ? true : undefined}
        onChange={(event) => setPassword(event.target.value)} />
      <div className="details__actions">
        <Button type="submit" variant="primary" busy={busy} aria-disabled={!password || undefined}>{action}</Button>
        <Button variant="secondary" onClick={onClose}>{t('encryption.cancel')}</Button>
      </div>
      <p className="people__problem" role="alert">{problem}</p>
    </form>
  );
}

/** "Lock now": everyone loses access until an owner or admin unlocks it again. */
function LockConfirm({ workspace, holder, onClose, onLocked }: { workspace: EncryptedWorkspace; holder: boolean; onClose: () => void; onLocked: () => void }) {
  const t = useT('encryption');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  // The ask opens on its safe answer, as Remove's Keep and Revoke's Keep it (round 15, daily P3-3).
  const keep = useFocusFirst<HTMLButtonElement>();
  async function lock() {
    if (busy) return;
    setBusy(true); setProblem('');
    try { await lockWorkspace(workspace.id); onLocked(); }
    catch (error) { setProblem(encryptionProblem(error, { workspace: workspace.name })); setBusy(false); }
  }
  return (
    <div className="details__confirm people__confirm people__edit" role="group" aria-label={t('encryption.lock.label', { name: workspace.name })} onKeyDown={closeOnEscape(onClose)}>
      <p>{t('encryption.lock.text', { name: workspace.name, holder: holder ? 'yes' : 'no' })}</p>
      <div className="details__actions">
        <Button variant="danger" busy={busy} onClick={() => void lock()}>{t('encryption.lock.label', { name: workspace.name })}</Button>
        <Button ref={keep} variant="secondary" onClick={onClose}>{t('encryption.lock.keepUnlocked')}</Button>
      </div>
      <p className="people__problem" role="alert">{problem}</p>
    </div>
  );
}

/** "New recovery code" (owners): the old one stops working, so it asks for the owner's own unlock password. */
function NewCodeConfirm({ workspace, none, onClose, onMade }: { workspace: EncryptedWorkspace; none: boolean; onClose: () => void; onMade: (code: string) => void }) {
  const t = useT('encryption');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  async function make(password: string) {
    setBusy(true); setProblem('');
    try { onMade((await newRecoveryCode(workspace.id, password)).recoveryCode); }
    catch (error) { setProblem(isWrongPassword(error) ? t('encryption.error.wrongPassword', { name: workspace.name }) : encryptionProblem(error, { workspace: workspace.name })); setBusy(false); }
  }
  return <ConfirmGroup label={t('encryption.code.label')} line={none ? t('encryption.code.none', { name: workspace.name }) : t('encryption.code.replace')} field={t('encryption.unlock.yourPassword')} action={t('encryption.code.make')} busy={busy} problem={problem} onSubmit={(password) => void make(password)} onClose={onClose} />;
}

/** "Let Ben set an unlock password": the holder's own password allows it for a short time; Ben's session alone could never add one. */
function AllowConfirm({ workspace, candidates, onClose, onAllowed }: {
  workspace: EncryptedWorkspace; candidates: WorkspaceMember[]; onClose: () => void; onAllowed: (person: WorkspaceMember, until: string | null) => void;
}) {
  const t = useT('encryption');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [who, setWho] = useState(candidates[0]!.userId);
  const [password, setPassword] = useState('');
  const person = candidates.find((candidate) => candidate.userId === who) ?? candidates[0]!;
  const firstName = first(person.name);
  const selectId = useId();
  const ref = useFocusFirst<HTMLInputElement>();
  async function allow(event: FormEvent) {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true); setProblem('');
    try {
      const granted = await grantUnlockPassword(workspace.id, person.userId, password);
      onAllowed(person, granted?.expiresAt && !Number.isNaN(Date.parse(granted.expiresAt)) ? granted.expiresAt : null);
    } catch (error) {
      setProblem(error instanceof ApiError && error.code === 'UNLOCK_INCORRECT' ? t('encryption.error.wrongPassword', { name: workspace.name }) : encryptionProblem(error, { workspace: workspace.name, who: firstName }));
      if (error instanceof ApiError && error.code === 'UNLOCK_INCORRECT') setPassword('');
      setBusy(false);
    }
  }
  return (
    <form className="details__confirm people__confirm people__edit" role="group" aria-label={candidates.length === 1 ? t('encryption.section.letOne', { name: firstName }) : t('encryption.section.letSomeone')}
      onSubmit={(event) => void allow(event)} onKeyDown={closeOnEscape(onClose)} noValidate>
      <p>{t('encryption.allow.text', { single: candidates.length === 1 ? 'yes' : 'no', name: firstName })}</p>
      {candidates.length > 1 ? (
        <div className="people__field">
          <label htmlFor={selectId}>{t('encryption.allow.who')}</label>
          <Select id={selectId} value={who} onChange={(next) => { setWho(next); setProblem(''); }}>
            {candidates.map((candidate) => <Option key={candidate.userId} value={candidate.userId}>{candidate.name}</Option>)}
          </Select>
        </div>
      ) : null}
      <Input ref={ref} label={t('encryption.unlock.yourPassword')} type="password" autoComplete="current-password" autoCapitalize="none" spellCheck={false} value={password} aria-invalid={problem ? true : undefined}
        onChange={(event) => setPassword(event.target.value)} />
      <div className="details__actions">
        <Button type="submit" variant="primary" busy={busy} aria-disabled={!password || undefined}>{t('encryption.allow.button', { name: firstName })}</Button>
        <Button variant="secondary" onClick={onClose}>{t('encryption.cancel')}</Button>
      </div>
      <p className="people__problem" role="alert">{problem}</p>
    </form>
  );
}

/**
 * Set or change the person's own unlock password. Changing needs the current password or the recovery code; a first password
 * needs a holder's permission (a grant) or the recovery code. The new one follows the rule the server enforces.
 */
function PasswordEditor({ workspace, start, recoveryCode, onClose, onSaved }: { workspace: EncryptedWorkspace; start: 'current' | 'recovery' | 'grant'; recoveryCode: boolean; onClose: () => void; onSaved: (message: string) => void }) {
  const t = useT('encryption');
  const [via, setVia] = useState(start);
  const [secret, setSecret] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [nextError, setNextError] = useState('');
  const [repeatError, setRepeatError] = useState('');
  const secretRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const repeatRef = useRef<HTMLInputElement>(null);
  const lengthId = useId();
  const check = checkPassword(next);
  useEffect(() => { (via === 'grant' ? nextRef : secretRef).current?.focus(); }, [via]);

  async function suggest() {
    try {
      const phrase = generatePassphrase(await loadWords());
      setNext(phrase); setRepeat(phrase); setShown(true); setNextError(''); setRepeatError('');
    } catch { setProblem(t('encryption.password.words')); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setProblem('');
    if (via !== 'grant' && !secret.trim()) { setProblem(via === 'current' ? t('encryption.password.enterCurrent') : t('encryption.unlock.enterCode')); secretRef.current?.focus(); return; }
    if (check.problem) { setNextError(passwordRefusal(check)); nextRef.current?.focus(); return; }
    if (next !== repeat) { setRepeatError(t('encryption.password.noMatch')); repeatRef.current?.focus(); return; }
    setBusy(true);
    try {
      await setUnlockPassword(workspace.id, via === 'current' ? { currentPassword: secret, newPassword: next } : via === 'recovery' ? { recoveryCode: secret.trim(), newPassword: next } : { newPassword: next });
      onSaved(start === 'current' ? t('encryption.password.changed') : t('encryption.password.set'));
    } catch (error) {
      if (isWrongPassword(error)) { setProblem(via === 'recovery' ? t('encryption.error.wrongCode', { name: workspace.name }) : t('encryption.error.wrongPassword', { name: workspace.name })); setSecret(''); secretRef.current?.focus(); }
      else if (error instanceof ApiError && error.code === 'PASSWORD_TOO_WEAK') { setNextError(encryptionProblem(error, { workspace: workspace.name })); nextRef.current?.focus(); }
      else setProblem(encryptionProblem(error, { workspace: workspace.name }));
      setBusy(false);
    }
  }

  const type = shown ? 'text' : 'password';
  return (
    <form className="people__edit people__password" role="group" aria-label={start === 'current' ? t('encryption.password.change') : t('encryption.password.setYour')} onSubmit={(event) => void submit(event)} onKeyDown={closeOnEscape(onClose)} noValidate>
      {via !== 'grant' ? (
        <Input ref={secretRef} label={via === 'current' ? t('encryption.password.currentLabel') : t('encryption.recovery.label')} type={via === 'current' ? 'password' : 'text'} autoComplete={via === 'current' ? 'current-password' : 'off'}
          autoCapitalize="none" spellCheck={false} value={secret} onChange={(event) => { setSecret(event.target.value); if (problem) setProblem(''); }} />
      ) : null}
      <Input ref={nextRef} label={t('encryption.password.newLabel')} type={type} autoComplete="new-password" autoCapitalize="none" spellCheck={false} value={next} error={nextError || null} aria-describedby={lengthId}
        onChange={(event) => { setNext(event.target.value); if (nextError) setNextError(''); }} />
      <PasswordLength id={lengthId} check={check} />
      <Input ref={repeatRef} label={t('encryption.password.repeatLabel')} type={type} autoComplete="new-password" autoCapitalize="none" spellCheck={false} value={repeat} error={repeatError || null}
        onChange={(event) => { setRepeat(event.target.value); if (repeatError) setRepeatError(''); }} />
      <div className="people__enc-quiet">
        <Button variant="quiet" onClick={() => void suggest()}>{t('encryption.password.suggest')}</Button>
        {recoveryCode && start !== 'recovery' ? <Button variant="quiet" onClick={() => { setVia(via === 'recovery' ? start : 'recovery'); setSecret(''); setProblem(''); }}>{via === 'recovery' ? (start === 'current' ? t('encryption.password.useCurrent') : t('encryption.password.useHolder')) : t('encryption.password.useCode')}</Button> : null}
      </div>
      <div className="details__actions">
        <Button type="submit" variant="primary" busy={busy}>{start === 'current' ? t('encryption.password.save') : t('encryption.password.setButton')}</Button>
        <Button variant="secondary" onClick={onClose}>{t('encryption.cancel')}</Button>
      </div>
      <p className="people__problem" role="alert">{problem}</p>
    </form>
  );
}
