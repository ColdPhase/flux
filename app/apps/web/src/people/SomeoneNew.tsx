import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject, type SyntheticEvent } from 'react';
import type { WorkspaceInvite, WorkspaceMember } from '@flux/contracts';
import { Button, Icon, Input } from '../ui';
import { attemptKeys, createInvite, problemText, revokeInvite } from './api';
import { youLabel } from '../docs/format';
import { formatDate, useT } from '../i18n';
import './people.css';
import './space.css';

const EMAIL = /^[^\s@]+@[^\s@]+$/;

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/** Enter in a link's read-only field does nothing: in New space it would submit the window (personas-36: it created the space early). */
const keepWindow = (event: KeyboardEvent<HTMLInputElement>) => { if (event.key === 'Enter') event.preventDefault(); };
const UNTIL = { day: 'numeric', month: 'short' } as const;
/** How long a link made here works (days), also the number its messages say. */
const INVITE_DAYS = 7;

/**
 * "Someone new?" under the company's people in Add people (founder decisions 2026-11-13, #1438, and 2026-11-14, #1424): one component for
 * Space settings and New space. The email of someone not in the company makes the company's invite link (Member, 7 days, locked to that
 * address) that also adds them to the space when they join. It is copied at once and shown in place with Copy link, under one sentence; Flux
 * sends no email. In Space settings the link names the space at once (`spaceId`); in New space the space does not exist yet, so the window
 * collects the links (`onMade`, `links`) and Create space ties them to it. An address of someone already in the company ticks them in the list
 * instead. Each link made stays listed with its Copy link (personas-33): a second one never hides the first, which still works.
 * Space settings lists its links itself, read from the server (`listed`, `SpaceLinks`), so they stay when Add people folds and on a reload.
 * Focus stays in the Email field for the next address (personas-36): after Invite, and on what is wrong with the one typed. The link is one
 * Tab further, and Enter in it never submits the window around it.
 */
export function SomeoneNew({ workspaceId, spaceId, spaceName, companyName, members, inSpace, meId, onTick, onMade, links, listed = false }: {
  workspaceId: string; spaceId: string | null; spaceName: string; companyName: string; members: WorkspaceMember[];
  inSpace: (userId: string) => boolean; meId: string; onTick: (userId: string) => void; onMade?: (invite: WorkspaceInvite) => void;
  /** The links already made where the parent keeps them (New space), so closing Add people and opening it again lists them still. */
  links?: WorkspaceInvite[];
  /** The parent lists the links (Space settings' `SpaceLinks`): this row then shows none of its own. */
  listed?: boolean;
}) {
  const t = useT('people');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [status, setStatus] = useState('');
  const [own, setOwn] = useState<WorkspaceInvite[]>([]);
  const made = listed ? [] : links ?? own;
  const fresh = made.at(-1) ?? null;
  const keys = useRef(attemptKeys());
  const fieldRef = useRef<HTMLInputElement>(null);
  // Back to the field for the next address, or to fix this one: also after a press of Invite, which a busy button would otherwise leave.
  const toField = () => fieldRef.current?.focus();
  async function invite(event: SyntheticEvent) {
    event.preventDefault();
    if (busy) return;
    const address = email.trim().toLowerCase();
    setStatus(''); setProblem('');
    if (!EMAIL.test(address)) { setProblem(t('people.new.enterEmail')); toField(); return; }
    const known = members.find((member) => member.email.toLowerCase() === address);
    if (known) {
      if (known.userId === meId || inSpace(known.userId)) setProblem(t('people.new.alreadyIn', { self: known.userId === meId ? 'yes' : 'no', name: known.name, space: spaceName }));
      else { onTick(known.userId); setEmail(''); setStatus(t('people.new.ticked', { name: known.name, company: companyName })); }
      toField();
      return;
    }
    setBusy(true);
    try {
      const made = await createInvite(workspaceId, { role: 'member', email: address, expiresInDays: INVITE_DAYS, spaceId }, keys.current.for(`space:${spaceId ?? 'new'}:${address}`));
      keys.current.done();
      setOwn((list) => [...list, made]); setEmail('');
      onMade?.(made);
      // One sentence says what happened and what to do (#1424, persona B-4): the link's field has no second hint.
      setStatus(await copyText(made.link) ? t('people.new.createdCopied', { days: INVITE_DAYS }) : t('people.new.created', { days: INVITE_DAYS }));
    } catch (error) {
      setProblem(problemText(error, { workspace: companyName, email: address }));
    } finally { setBusy(false); requestAnimationFrame(toField); }
  }
  return (
    <div className="spset__new" data-someone-new="">
      {/* Not a <form>: New space is one already, and a form inside a form would also submit the window (Enter included). */}
      <div className="spset__newform" role="form" aria-label={t('people.new.form')}>
        <Input ref={fieldRef} id="spset-new-email" label={t('people.new.label')} type="email" inputMode="email" autoComplete="off" spellCheck={false} placeholder={t('people.new.placeholder')} value={email}
          aria-invalid={problem ? true : undefined} aria-describedby={problem || fresh ? undefined : 'spset-new-hint'} onChange={(event) => { setEmail(event.target.value); if (problem) setProblem(''); }}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void invite(event); }} />
        <Button variant="secondary" busy={busy} onClick={(event) => void invite(event)}>{t('people.new.invite')}</Button>
      </div>
      {problem ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{problem}</p>
        : fresh ? null : <p className="people__hint" id="spset-new-hint">{t('people.new.hint', { company: companyName, space: spaceName })}</p>}
      {made.map((invite, at) => (
        <div key={invite.id} className="people__link" role="group" aria-label={t('people.new.linkGroup')}>
          <Input id={`spset-new-link-${at}`} label={t('people.new.linkFor', { has: invite.email ? 'yes' : 'no', email: invite.email ?? '' })} readOnly value={invite.link}
            onFocus={(event) => event.currentTarget.select()} onKeyDown={keepWindow} />
          <div className="details__actions"><Button variant="secondary" aria-label={t('people.new.copyFor', { has: invite.email ? 'yes' : 'no', email: invite.email ?? '' })}
            onClick={() => void copyText(invite.link).then((ok) => setStatus(ok ? t('people.new.copied') : t('people.new.copyBlocked')))}><Icon name="copy" size={14} />{t('people.new.copyLink')}</Button></div>
        </div>
      ))}
      <p className="people__invite-status" role="status">{status ? <><Icon name="check" size={13} />{status}</> : null}</p>
    </div>
  );
}

/**
 * The links waiting to be used, one list on both pages that show them (round 14: Settings › Company said "Copy" and "Waiting to be used", Space
 * settings "Copy link" and "Invited with a link" for the same links): the heading "Waiting to be used · N", each row the address, a line of what
 * it gives, **Copy link** and **Revoke**. Revoke asks once, in place, with the focus on Keep it, the safe answer, as Remove's Keep (round 14).
 * The link just made (or one the browser refused to copy) shows once in its row, in a read-only field to read or select.
 */
export function InviteLinkList({ headingId, links, meta, shown, linkId, linkRef, canRevoke = () => true, onCopy, onRevoke, note = null }: {
  headingId: string; links: WorkspaceInvite[]; meta: (invite: WorkspaceInvite) => string;
  /**
   * What was just said about one link ("created and copied", "Link copied."), drawn in that link's row, under its field (round 15): it shows with
   * the link it is about, comes into view with it, and goes with the row when the link is used, revoked or expires.
   */
  note?: { about: string; line: ReactNode } | null;
  /** The link shown in its row: the one just made, or one the browser refused to copy. */
  shown: (invite: WorkspaceInvite) => boolean; linkId: (invite: WorkspaceInvite) => string; linkRef?: RefObject<HTMLInputElement | null>;
  canRevoke?: (invite: WorkspaceInvite) => boolean; onCopy: (invite: WorkspaceInvite) => void; onRevoke: (invite: WorkspaceInvite) => void;
}) {
  const t = useT('people');
  const [revoking, setRevoking] = useState<string | null>(null);
  const askRef = useRef<HTMLDivElement>(null);
  const who = (invite: WorkspaceInvite) => invite.email ?? t('people.new.anyone');
  useEffect(() => { if (revoking) askRef.current?.querySelector<HTMLButtonElement>('button:last-child')?.focus(); }, [revoking]);
  const keep = (invite: WorkspaceInvite) => { setRevoking(null); requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-invite="${CSS.escape(invite.id)}"] [data-revoke]`)?.focus()); };
  return (
    <>
      <h4 id={headingId}>{t('people.new.waiting')} <span className="people__count">{links.length}</span></h4>
      <ul className="people__list sset-card people__waiting" aria-label={t('people.new.waitingCount', { count: links.length })}>
        {links.map((invite) => (
          <li className="people__item" key={invite.id} data-invite={invite.id}>
            <div className="people__row">
              <span className="people__who"><b>{who(invite)}</b><span>{meta(invite)}</span></span>
              <span className="people__acts">
                <Button variant="quiet" size="sm" className="people__act" onClick={() => onCopy(invite)}>{t('people.new.copyLink')}<span className="ui-vh"> {t('people.new.forWho', { who: who(invite) })}</span></Button>
                {canRevoke(invite) ? <Button variant="quiet" size="sm" className="people__act" data-revoke="" aria-expanded={revoking === invite.id}
                  onClick={() => setRevoking(revoking === invite.id ? null : invite.id)}>{t('people.new.revoke')}<span className="ui-vh"> {t('people.new.linkForWho', { who: who(invite) })}</span></Button> : null}
              </span>
            </div>
            {shown(invite) ? (
              <div className="people__link" role="group" aria-label={t('people.new.linkGroup')}>
                <Input ref={linkRef} id={linkId(invite)} label={t('people.new.linkFor', { has: invite.email ? 'yes' : 'no', email: invite.email ?? '' })} readOnly value={invite.link} onFocus={(event) => event.currentTarget.select()} onKeyDown={keepWindow} />
              </div>
            ) : null}
            {note?.about === invite.id ? note.line : null}
            {/* A revoked link can't come back, so Revoke asks once, in place (#763 FT-13). */}
            {revoking === invite.id ? (
              <div className="people__edit" role="group" aria-label={t('people.new.revokeFor', { who: who(invite) })} ref={askRef}
                onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); keep(invite); } }}>
                <p className="access__preview">{t('people.new.revokeNote')}</p>
                <div className="details__actions">
                  <Button variant="danger" onClick={() => { setRevoking(null); onRevoke(invite); }}>{t('people.new.revokeLink')}</Button>
                  <Button variant="secondary" onClick={() => keep(invite)}>{t('people.new.keepIt')}</Button>
                </div>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * The links Someone new? made for a space, as Space settings lists them (personas-36): read from the server, so they are there when Add people
 * is folded and after a reload, also those made in New space, in the same list as Settings › Company's (`InviteLinkList`). A link used, revoked
 * or expired leaves the list.
 */
export function SpaceLinks({ workspaceId, companyName, links, fresh, meId, onRevoked }: {
  workspaceId: string; companyName: string; links: WorkspaceInvite[]; fresh: string | null; meId: string; onRevoked: (id: string) => void;
}) {
  const t = useT('people');
  // What was said and which link it is about (null: about none listed, as a revoked one): drawn in that link's row (round 15).
  const [said, setSaid] = useState<{ text: string; about: string | null }>({ text: '', about: null });
  const setStatus = (text: string, about: string | null = null) => setSaid({ text, about });
  const status = said.about === null ? said.text : '';
  const [problem, setProblem] = useState('');
  const [shown, setShown] = useState<string | null>(null);
  async function copy(invite: WorkspaceInvite) {
    const copied = await copyText(invite.link);
    setStatus(copied ? t('people.new.copied') : t('people.new.copyBlocked'), invite.id);
    // Where the browser refuses, the link is shown in its row to be selected by hand.
    if (!copied) setShown(invite.id);
  }
  async function revoke(invite: WorkspaceInvite) {
    setProblem(''); setStatus('');
    try {
      await revokeInvite(workspaceId, invite.id);
      setStatus(t('people.new.revoked'));
      onRevoked(invite.id);
    } catch (error) {
      setProblem(problemText(error, { workspace: companyName }));
    }
  }
  const statusLine = <p className="people__invite-status" role="status">{status ? <><Icon name="check" size={13} />{status}</> : null}</p>;
  if (!links.length) return <div className="people__waiting-none">{statusLine}{problem ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{problem}</p> : null}</div>;
  return (
    <section className="details__sec spset__links" aria-labelledby="spset-links-h" data-space-links="">
      <InviteLinkList headingId="spset-links-h" links={links} shown={(invite) => fresh === invite.id || shown === invite.id} linkId={(invite) => `spset-link-${invite.id}`}
        meta={(invite) => t('people.new.meta', { date: formatDate(invite.expiresAt, UNTIL), who: youLabel(invite.createdBy.name, invite.createdBy.id === meId) })}
        onCopy={(invite) => void copy(invite)} onRevoke={(invite) => void revoke(invite)}
        note={said.about && said.text ? { about: said.about, line: <p className="people__invite-status" role="status"><Icon name="check" size={13} />{said.text}</p> } : null} />
      {statusLine}
      {problem ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{problem}</p> : null}
    </section>
  );
}
