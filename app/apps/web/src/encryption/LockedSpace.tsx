import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Navigate, useNavigate, useParams, useRevalidator } from 'react-router';
import { useShellData } from '../app/data';
import { useShellActions } from '../app/shellContext';
import { Button, Icon, Input } from '../ui';
import { ApiError } from '../api/client';
import { encryptionProblem, unlockWorkspace, type WorkspaceEncryption } from './api';
import { isManagerOf, setLockedPlace, useSpace } from './state';
import './encryption.css';
import { focusesOnOpen } from '../ui/focusField';
import { formatList, useT, type T } from '../i18n';
import { whenOf } from './when';

/**
 * The panel of an encrypted workspace that waits to be unlocked (F-030, #655, S3). It is the page behind the sidebar's
 * "Waiting to be unlocked" row, and it replaces any place inside the workspace that is opened or open while it is locked
 * (the address stays, so Back works). A member or guest can only wait; an owner or admin unlocks here with their own
 * unlock password, or with the recovery code. Unlocking changes the page back without a reload: the shell reads the
 * workspaces again, and every place that failed with `423` loads again.
 */
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/** Why the space is locked (UI audit LK-1): "Ada locked Garden club at 22:10." or "The server restarted at 22:15." */
export function lockedReason(t: T, encryption: WorkspaceEncryption | null, name: string, meId: string): string {
  const because = encryption?.lockedBecause;
  if (!because) return t('encryption.locked.encrypted');
  // "at 22:10" today, "on 21 Oct at 22:10" on another day, nothing when the time cannot be read: the message's own branches.
  const when = whenOf(because.at);
  if (because.reason === 'restart') return t('encryption.locked.restart', when);
  const kind = because.by ? (because.by.id === meId ? 'me' : 'named') : 'someone';
  return t('encryption.locked.by', { kind, who: because.by ? firstName(because.by.name) : '', name, ...when });
}

/** "Ada, Jonas or Ben can unlock it.": the owners and admins with an unlock password, by first name. */
export function whoCanUnlock(t: T, encryption: WorkspaceEncryption | null, meId: string): string {
  const names = (encryption?.unlockers ?? []).filter((person) => person.id !== meId).map((person) => firstName(person.name));
  return t('encryption.locked.canUnlock', { count: names.length, list: formatList(names, 'disjunction') });
}

/** False while focus is on purpose inside a panel or dialog (an admin who just pressed Lock now in the keys panel keeps their button). */
const focusIsFree = () => typeof document === 'undefined' || !document.activeElement?.closest('.ui-panel__body, [role="dialog"]');

export function LockedSpace({ workspaceId }: { workspaceId: string | null }) {
  const t = useT('encryption');
  const space = useSpace(workspaceId);
  const { me } = useShellData();
  const revalidator = useRevalidator();
  const { openDetails } = useShellActions();
  const name = space?.name ?? t('encryption.locked.thisSpace');
  const encryption = space?.encryption ?? null;
  const manager = isManagerOf(space);
  // `canUnlock` is the server's answer: an owner or admin with an unlock password, or with the recovery code while one exists.
  const unlocker = manager && !!encryption?.canUnlock;
  const hasPassword = !!encryption?.myPassword;
  const codeExists = !!encryption?.recoveryCode;
  const reason = lockedReason(t, encryption, name, me.user.id);

  // The shell names this space in its header while the panel is on show.
  useLayoutEffect(() => {
    setLockedPlace(workspaceId);
    return () => setLockedPlace(null);
  }, [workspaceId]);

  // The space is open for this tab already (another tab or person unlocked it, and the shell has read that): load the place again.
  // Once each time the shell turns to "open": `revalidator` is a new object on every revalidation, so with it as a dependency a
  // shell read that still says open while the place answers 423 (the lock not yet in the list) read everything again without end.
  const unlockedNow = !!space && encryption?.state !== 'locked';
  const revalidate = useRef(revalidator.revalidate);
  useLayoutEffect(() => { revalidate.current = revalidator.revalidate; });
  useEffect(() => { if (unlockedNow) void revalidate.current(); }, [unlockedNow]);

  // One calm card in the middle of the space's pane (F-026 §7 Spaces): the lock, "<name> is locked", what happened and who can unlock it. A
  // member only waits; a space admin who can unlock it has the field, Unlock and the recovery code in the same card. The header above it
  // is the space's own, so nothing here repeats it.
  // The sentences of the paragraph, each its own message, in the order they are read.
  const unlockers = () => whoCanUnlock(t, encryption, me.user.id);
  const text = (manager
    ? hasPassword ? [reason, t('encryption.locked.typePassword')]
      : unlocker ? [reason, t('encryption.locked.noPassword', { name }), unlockers(), ...(codeExists ? [t('encryption.locked.orCode')] : [])]
        : [reason, t('encryption.locked.noPassword', { name }), unlockers()]
    : [reason, space?.role === 'guest' ? t('encryption.locked.guestWait') : unlockers()]).join(' ');
  // A locked space has no settings page to reach its keys from: its admins open them here (who has a password, a rotation waiting). Inside the
  // form, above the line a refusal is said in, so that reserved line is at the card's foot instead of a gap above this (review of #1360).
  const keys = workspaceId ? <Button variant="quiet" data-encrypted-keys="" onClick={() => openDetails({ kind: 'people', workspaceId })}>{t('encryption.locked.keys')}</Button> : null;
  return (
    <div className="pane-scroll"><div className="pane-in locked">
      <div className="locked__card" data-locked-space={workspaceId ?? ''}>
        <span className="locked__icon" aria-hidden="true"><Icon name="lock" size={20} /></span>
        <h2 className="locked__title">{t('encryption.locked.title', { name })}</h2>
        <p className="locked__text" data-locked-reason="">{text}</p>
        {manager && unlocker && workspaceId ? <UnlockForm workspaceId={workspaceId} name={name} encryption={encryption} autoFocus={focusIsFree() && focusesOnOpen()} more={keys} /> : null}
        {manager && !unlocker ? keys : null}
      </div>
    </div></div>
  );
}

/**
 * The unlock field (F-030): the person's own unlock password, or the recovery code swapped in place. Used by the locked panel
 * and, after Lock now, by People → Encryption in Lock now's slot (UI audit EN-1). An error is said right under the field; in the
 * centred card its lines are kept free, so the field and Unlock never move.
 */
export function UnlockForm({ workspaceId, name, encryption, autoFocus = false, onUnlocked, onCancel, more }: {
  workspaceId: string; name: string; encryption: WorkspaceEncryption | null; autoFocus?: boolean; onUnlocked?: () => void; onCancel?: () => void;
  /** One more quiet action on its own row under the others, above the refusal line (the locked card's "People and encryption"). */
  more?: ReactNode;
}) {
  const t = useT('encryption');
  const revalidator = useRevalidator();
  const hasPassword = !!encryption?.myPassword;
  // A key rotation ends the old recovery code until an owner makes a new one (F-030, #655).
  const codeExists = !!encryption?.recoveryCode;
  const [recovery, setRecovery] = useState(false);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const inFlight = useRef(false);
  const fieldRef = useRef<HTMLInputElement>(null);
  const statusId = useId();
  const usingRecovery = (recovery && codeExists) || !hasPassword;

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (busy || inFlight.current) return;
    if (!secret.trim()) {
      setProblem(usingRecovery ? t('encryption.unlock.enterCode') : t('encryption.unlock.enterPassword'));
      fieldRef.current?.focus();
      return;
    }
    inFlight.current = true;
    setBusy(true); setProblem('');
    try {
      await unlockWorkspace(workspaceId, usingRecovery ? { recoveryCode: secret.trim() } : { password: secret });
      setSecret('');
      await revalidator.revalidate();
      onUnlocked?.();
    } catch (error) {
      setSecret('');
      setProblem(error instanceof ApiError && error.code === 'UNLOCK_INCORRECT' && usingRecovery
        ? t('encryption.error.wrongCode', { name }) : encryptionProblem(error, { workspace: name }));
      fieldRef.current?.focus();
    } finally { inFlight.current = false; setBusy(false); }
  }

  return (
    <form className="locked__form" onSubmit={(event) => void unlock(event)} noValidate aria-label={t('encryption.unlock.label', { name })}
      onKeyDown={onCancel ? (event) => { if (event.key === 'Escape') { event.stopPropagation(); onCancel(); } } : undefined}>
      <div className="locked__row">
        <Input ref={fieldRef} label={usingRecovery ? t('encryption.recovery.label') : t('encryption.unlock.yourPassword')} type={usingRecovery ? 'text' : 'password'}
          autoComplete={usingRecovery ? 'off' : 'current-password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus={autoFocus}
          value={secret} aria-invalid={problem ? true : undefined} aria-describedby={problem ? statusId : undefined}
          onChange={(event) => { setSecret(event.target.value); if (problem) setProblem(''); }} />
        <Button type="submit" variant="primary" busy={busy}>{t('encryption.unlock.button')}</Button>
      </div>
      {/* Right under the field it is about, as every field's error (visual review 2026-11-17 V9: it was under two links at the card's foot). */}
      <p className="locked__status" id={statusId} role="alert">{problem}</p>
      <div className="locked__actions">
        {hasPassword && codeExists ? <Button variant="quiet" onClick={() => { setRecovery(!recovery); setSecret(''); setProblem(''); requestAnimationFrame(() => fieldRef.current?.focus()); }}>{recovery ? t('encryption.unlock.usePassword') : t('encryption.unlock.useCode')}</Button> : null}
        {onCancel ? <Button variant="secondary" onClick={onCancel}>{t('encryption.cancel')}</Button> : null}
      </div>
      {/* Its own row, so a longer "Use my unlock password" never wraps the row above and moves the field. */}
      {more ? <div className="locked__actions">{more}</div> : null}
    </form>
  );
}

/** The sidebar row's page: `/spaces/:workspaceId`. Once the space is unlocked it leads into its first project, or Home. */
export function LockedSpacePage() {
  const workspaceId = useParams().workspaceId ?? '';
  const { projects, workspaces } = useShellData();
  const navigate = useNavigate();
  const space = useSpace(workspaceId);
  const open = workspaces.some((item) => item.id === workspaceId);
  const first = projects.find((project) => project.workspaceId === workspaceId)?.id;
  useEffect(() => { if (open) navigate(first ? `/projects/${first}` : '/', { replace: true }); }, [open, first, navigate]);
  // A space the person is not in (or that is gone) is not a locked one.
  if (!space && !open) return <Navigate to="/" replace />;
  return <LockedSpace workspaceId={workspaceId} />;
}
