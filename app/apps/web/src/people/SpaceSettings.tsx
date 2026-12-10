import { Fragment, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate, useRevalidator } from 'react-router';
import { INVITE_CREATED_EVENT, INVITE_REVOKED_EVENT, type Project, type ProjectGrant, type ProjectPerson, type WorkspaceInvite, type WorkspaceMember } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';
import { whenPageLive } from '../api/pageLeaving';
import { awaitField, isTyping } from '../ui/keys';
import { useStreamEvents } from '../api/stream';
import { useGithubSetUp } from '../github/useGithubSetUp';
import { useShellData } from '../app/data';
import { useProjectShell } from '../project/data';
import { leaveProject, renameProject, setSpaceAi } from '../project/api';
import { SpaceIconRow } from './SpaceIconRow';
import { useShellActions } from '../app/shellContext';
import { useWorkspaceEncryption } from '../encryption/state';
import { Avatar, Button, Icon, Input, useToast } from '../ui';
import { useFocusBack } from '../ui/focusBack';
import { Option, Select } from '../ui/Select';
import { SwitchRow } from '../ui/SwitchRow';
import { attemptKeys, firstName, grantPerson, isManagerRole, listGrants, listInvites, keepPlaces, listMembers, peopleOrder, problemText, revokeGrant } from './api';
import { DeleteSpaceDialog } from './DeleteSpace';
import { PersonLine } from './LastActive';
import { PeoplePicker } from './PeoplePicker';
import { SpaceLabelsCard } from './SpaceLabels';
import { SomeoneNew, SpaceLinks } from './SomeoneNew';
import '../app/settings.css';
import './space.css';
import './people.css';
import { touchFirst, writeNow } from '../ui/focusField';
import { formatList, useT, type T } from '../i18n';

/**
 * What a person is in a space, in the one word every list of people uses (#1424): a guest of the company is a Guest and its owner the Owner (as
 * Settings › Company and the people picker say), a space's admin or a company admin is an Admin, anyone else a Member.
 */
const roleWord = (row: Row) => (row.guest ? 'Guest' : row.owner ? 'Owner' : row.company || row.role === 'manager' ? 'Admin' : 'Member'); // i18n-skip: sort rank words of peopleOrder (api.ts), never shown
/** The same role as the message that is drawn. */
const roleKey = (row: Row) => (row.guest ? 'people.space.role.guest' : row.owner ? 'people.space.role.owner' : row.company || row.role === 'manager' ? 'people.space.role.admin' : 'people.space.role.member');

/** The last admin of a space cannot leave, step down or be removed: the words the server's refusal gets (C-16). */
const lastAdmin = (t: T, error: unknown) => (error instanceof ApiError && error.code === 'LAST_SPACE_ADMIN' ? t('people.space.lastAdmin') : null);

/**
 * A read that failed for a reason that passes (#1272): nothing answered (a connection that died while the tab was idle, a server restarting),
 * or the server said it was busy or broke for a moment. A refusal (403, 404) is not one: asking again changes nothing.
 */
const transient = (error: unknown) => error instanceof NetworkError
  // The connection broke while the answer's body was read: `fetch` had resolved, so the body's own read throws a TypeError.
  || error instanceof TypeError
  || (error instanceof ApiError && (error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500));
/** How long the page waits before it asks again for who is in the space, by attempt; after the last one it says it could not. */
export const ROSTER_RETRY_MS = [800, 2400];

interface Row { userId: string; name: string; email: string | null; role: 'manager' | 'contributor'; company: boolean; guest: boolean; owner: boolean; grantId: string | null; lastActiveAt?: string }

/**
 * A space's settings (F-037, #874; ⋯ › Settings): its name, its people with their roles, the AI switch, Leave space and, for its admins,
 * Delete space. A space's admins and the company's owners and admins change it; everyone else who can open it reads it. The server
 * decides every change again. People are read from the server's grants after each change, never guessed.
 */
export function SpaceSettings() {
  const t = useT('people');
  const shell = useProjectShell();
  const { me, workspace } = useShellData();
  if (!shell) return null;
  // #1438: only the company's owners and admins make invite links, so only they get "Someone new?" in Add people.
  const inviter = workspace?.id === shell.project.workspaceId && isManagerRole(workspace.role ?? 'guest');
  // A guest has no AI (AG-2): their settings have no AI row to read (#1424).
  const guest = workspace?.id === shell.project.workspaceId && workspace.role === 'guest';
  return <SpaceSettingsPage project={shell.project} people={shell.people} meId={me.user.id} meName={me.user.name} companyName={workspace?.name ?? t('people.space.theCompany')} inviter={inviter} guest={guest} />;
}

function SpaceSettingsPage({ project, people, meId, meName, companyName, inviter, guest }: {
  project: Project; people: ProjectPerson[] | null; meId: string; meName: string; companyName: string; inviter: boolean; guest: boolean;
}) {
  const t = useT('people');
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const toast = useToast();
  const encrypted = !!useWorkspaceEncryption(project.workspaceId);
  const { openDetails } = useShellActions();
  // An encrypted space keeps its people and keys in its own internal workspace (F-030, C-24): a space admin changes them in the panel
  // below, not through grants, so the grant-based controls of this page are off for it and `admin` is what Delete asks.
  const admin = project.access === 'manager';
  const manager = admin && !encrypted;
  // A space open to the whole company (Everyone) has no list to add to, and it cannot be left or deleted.
  const everyone = project.visibility === 'workspace' && !encrypted;
  const [roster, setRoster] = useState<{ members: WorkspaceMember[]; grants: ProjectGrant[] } | null>(null);
  const [drawn, setDrawn] = useState<{ from: unknown; order: string[] }>({ from: null, order: [] });
  const [rosterFailed, setRosterFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [problem, setProblem] = useState('');
  const keys = useRef(attemptKeys());
  const load = () => setReload((n) => n + 1);
  // Focus stays on the control the person used: a row that moves (its role changed) or a confirmation that closes hands it back.
  const focusOn = (selector: string, onlyIfLost = false) => requestAnimationFrame(() => {
    const active = document.activeElement;
    if (onlyIfLost && active && active !== document.body && active.isConnected) return;
    document.querySelector('[data-space-settings]')?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  });
  const closeRemoving = (userId: string) => { setRemoving(null); focusOn(`[data-person="${userId}"] .spset__remove`); };
  const closeLeaving = () => { setLeaving(false); focusOn('.spset__leave'); };
  const onEscape = (close: () => void) => (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } };
  useEffect(() => { if (removing) focusOn(`[data-person="${removing}"] .spset__confirm button:last-child`); }, [removing]);
  useEffect(() => { if (leaving) focusOn('.spset__leaving button:last-child'); }, [leaving]);
  // The search or the first person, else "Someone new?" when nobody else is in the company (F-026 §4).
  useEffect(() => { if (adding && !touchFirst()) focusOn('.spset__add input:not([disabled])'); }, [adding]);
  // Opened from the header's faces or ⋯ › Settings, the settings take the focus as any opened panel does (F-026 §4, personas-33): the button
  // that opened them is no longer where the person works. A control inside them, a field being typed in, or a control in the open detail
  // panel beside them keeps it: an admin who unlocks the space in its keys panel stays on Lock now while the settings come back behind it.
  const headRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active?.closest('[data-space-settings], #details') || isTyping(active)) return;
      headRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [project.id]);
  const changed = (message: string) => { setStatus(message); setProblem(''); load(); void revalidator.revalidate(); };
  // The space's Someone new? links (personas-36), for a company owner or admin, read from the server: those made here or in New space, there
  // when Add people is folded and after a reload. Read again when someone joins (a link used goes) and when a link is made or revoked.
  const listsLinks = inviter && manager && !everyone;
  const [links, setLinks] = useState<WorkspaceInvite[]>([]);
  const [freshLink, setFreshLink] = useState<string | null>(null);
  const [linksSeen, setLinksSeen] = useState(0);
  // A link made in Someone new? is listed under the people, below the field the cursor stays in for the next address (personas-36): the page
  // scrolls towards the link's row as far as the field stays in view, so both show where they fit (round 15, new P3-i: the link was out of view).
  useEffect(() => {
    if (!freshLink) return undefined;
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById(`spset-link-${freshLink}`)?.closest('li');
      const field = document.getElementById('spset-new-email');
      const pane = row?.closest<HTMLElement>('.pane-scroll');
      if (!row || !pane) return;
      const view = pane.getBoundingClientRect();
      const below = row.getBoundingClientRect().bottom + 16 - view.bottom;
      const room = field ? field.getBoundingClientRect().top - 16 - view.top : below;
      const by = Math.min(below, room);
      if (by > 0) pane.scrollBy({ top: by });
    });
    return () => cancelAnimationFrame(frame);
  }, [freshLink]);
  // Someone joined with a link made here, was added or removed elsewhere, or their role changed: the people listed are read again at once (#1424).
  useStreamEvents(meId, (event) => {
    if ((event.objectId === project.id && event.kind.startsWith('project.grant_')) || (event.objectId === project.workspaceId && event.kind.startsWith('workspace.member_'))) load();
    if (event.objectId === project.workspaceId && (event.kind === INVITE_CREATED_EVENT || event.kind === INVITE_REVOKED_EVENT)) setLinksSeen((n) => n + 1);
  }, load);

  useEffect(() => {
    if (!listsLinks) return undefined;
    const controller = new AbortController();
    listInvites(project.workspaceId, controller.signal).then((list) => {
      // Newest first, as Settings › Company lists the same links (round 15, daily P3-2: oldest first here).
      setLinks(list.filter((invite) => invite.space?.id === project.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    }, () => undefined);
    return () => controller.abort();
  }, [listsLinks, project.workspaceId, project.id, linksSeen, reload]);

  // A space's admins read the company's people and the space's grants: who is in it, and who could be added. A read that fails for a reason
  // that passes (see `transient`) is asked again on its own, twice; the notice comes only when that did not help (#1272).
  useEffect(() => {
    if (!manager) return undefined;
    const controller = new AbortController();
    let stopWaiting: () => void = () => undefined;
    let timer = 0;
    const read = (attempt: number) => {
      stopWaiting = whenPageLive(() => {
        Promise.all([listMembers(project.workspaceId, controller.signal), listGrants(project.id, controller.signal)]).then(([members, grants]) => {
          setRoster({ members, grants }); setRosterFailed(false);
        }, (error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          if (transient(error) && attempt < ROSTER_RETRY_MS.length) { timer = window.setTimeout(() => read(attempt + 1), ROSTER_RETRY_MS[attempt]); return; }
          setRosterFailed(true);
        });
      });
    };
    read(0);
    return () => { stopWaiting(); window.clearTimeout(timer); controller.abort(); };
  }, [manager, project.id, project.workspaceId, reload]);

  const memberOf = (id: string) => roster?.members.find((member) => member.userId === id) ?? null;
  const grantOf = (id: string) => roster?.grants.find((grant) => grant.principal.kind === 'human' && grant.principal.id === id) ?? null;
  const myGrant = manager ? grantOf(meId) : null;
  // "Leave space" is for someone added to the space; a company admin who only reaches it, or anyone in Everyone, has nothing to leave.
  const canLeave = !everyone && !encrypted && (manager ? !!myGrant : true);

  // A space's admins see its people from the server's read: when it failed the page says so and lists nobody, never both (#1272).
  const listFailed = manager && rosterFailed && !roster;

  // The rows keep the places they were drawn in while the page is open (personas-33), as the company's people do: a role chosen moves no row.
  const rowSource = manager && roster ? roster : people;
  const sortedRows: Row[] = (() => {
    if (manager && roster) {
      const fromMember = (member: WorkspaceMember, grant: ProjectGrant | null): Row => ({
        userId: member.userId, name: member.name, email: member.email, role: grant?.role === 'manager' || isManagerRole(member.role) ? 'manager' : 'contributor',
        company: isManagerRole(member.role), guest: member.role === 'guest', owner: member.role === 'owner', grantId: grant?.id ?? null, lastActiveAt: member.lastActiveAt,
      });
      const list = everyone
        ? roster.members.filter((member) => member.role !== 'guest' || grantOf(member.userId)).map((member) => fromMember(member, grantOf(member.userId)))
        : roster.grants.flatMap((grant) => {
          const member = grant.principal.kind === 'human' ? memberOf(grant.principal.id) : null;
          return member ? [fromMember(member, grant)] : [];
        });
      return list.sort(peopleOrder(meId, roleWord));
    }
    return (people ?? []).filter((person) => person.kind === 'human')
      .map((person): Row => ({ userId: person.id, name: person.name, email: null, role: person.access === 'manager' ? 'manager' : 'contributor', company: false, guest: !!person.guest, owner: !!person.owner, grantId: null, lastActiveAt: person.lastActiveAt }))
      .sort(peopleOrder(meId, roleWord));
  })();
  const rows = keepPlaces(drawn.order, sortedRows);
  if (rowSource && drawn.from !== rowSource) setDrawn({ from: rowSource, order: rows.map((row) => row.userId) });

  // Any company person, the owner too (F-037 "chosen from the company"; the same list New space offers, #905).
  const candidates = (roster?.members ?? []).filter((member) => member.userId !== meId && !grantOf(member.userId));

  async function setRole(row: Row, role: 'manager' | 'contributor') {
    if (busy) return;
    setBusy(row.userId); setProblem('');
    try {
      // In Everyone a member has no grant: "Member" takes the admin grant away; "Admin" is the one grant it has.
      if (everyone && role === 'contributor') { if (row.grantId) await revokeGrant(project.id, row.grantId); }
      else await grantPerson(project.id, row.userId, role, keys.current.for(`${row.userId}:${role}`));
      keys.current.done();
      // At once, with a 10 s Undo that gives the role back, as the company's roles (personas-35). Your own role keeps its line: an admin who
      // made themselves a member can no longer change it back.
      const given = { name: firstName(row.name), role, space: project.name };
      if (row.userId === meId) changed(t('people.space.role.nowSelf', given));
      else {
        changed('');
        const was = row.role;
        toast({ message: t('people.space.role.nowOther', given), tone: 'success', action: { label: t('people.space.undo'), key: 'Z', onClick: () => {
          const back = everyone && was === 'contributor'
            ? listGrants(project.id).then((grants) => { const grant = grants.find((item) => item.principal.kind === 'human' && item.principal.id === row.userId); return grant ? revokeGrant(project.id, grant.id) : undefined; })
            : grantPerson(project.id, row.userId, was, crypto.randomUUID());
          void back.then(() => changed(''), (error: unknown) => { setProblem(lastAdmin(t, error) ?? problemText(error, { workspace: companyName, who: row.name })); load(); });
        } } });
      }
      focusOn(`[data-person="${row.userId}"] [role="combobox"]`, true);
    } catch (error) {
      keys.current.done();
      if (error instanceof ApiError && (error.code === 'GRANT_NOT_FOUND' || error.code === 'GRANT_CONFLICT')) load();
      setProblem(lastAdmin(t, error) ?? problemText(error, { workspace: companyName, who: row.name }));
    } finally { setBusy(null); }
  }
  async function remove(row: Row) {
    if (busy || !row.grantId) return;
    setBusy(row.userId); setProblem('');
    try {
      await revokeGrant(project.id, row.grantId);
      setRemoving(null);
      changed(t('people.space.removed', { name: firstName(row.name), space: project.name }));
      focusOn('.spset__seclead button, .spset__leave', true);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'GRANT_NOT_FOUND') { setRemoving(null); load(); }
      setProblem(lastAdmin(t, error) ?? problemText(error, { workspace: companyName, who: row.name }));
    } finally { setBusy(null); }
  }
  async function addChosen() {
    if (busy || !chosen.length) return;
    setBusy('add'); setProblem('');
    const added: string[] = [];
    try {
      for (const id of chosen) {
        await grantPerson(project.id, id, 'contributor', keys.current.for(`${id}:contributor`));
        keys.current.done();
        added.push(firstName(memberOf(id)?.name ?? t('people.space.someone')));
      }
      setChosen([]); setAdding(false);
      changed(t('people.space.nowIn', { count: added.length, names: formatList(added), space: project.name }));
      // The panel that had focus is gone: Add people takes it back (F-026 §4, round 27).
      requestAnimationFrame(() => focusOn('.spset__seclead button'));
    } catch (error) {
      keys.current.done();
      if (added.length) changed(t('people.space.wereAdded', { count: added.length, names: formatList(added) }));
      setProblem(problemText(error, { workspace: companyName }));
    } finally { setBusy(null); }
  }
  async function leave() {
    if (busy) return;
    setBusy('leave'); setProblem('');
    try {
      await leaveProject(project.id);
      toast({ message: t('people.space.left', { space: project.name }) });
      void navigate('/', { replace: true });
      void revalidator.revalidate();
    } catch (error) {
      setProblem(lastAdmin(t, error) ?? problemText(error, { workspace: companyName }));
      setBusy(null);
    }
  }

  return (
    <div className="pane-scroll">
      <div className="pane-in sset-in spset" data-space-settings="">
        <div className="sset-head">
          <h2 ref={headRef} tabIndex={-1}>{t('people.space.title')}</h2>
          <p>{encrypted ? t('people.space.lead.encrypted')
            : everyone ? t('people.space.lead.everyone', { company: companyName })
              : t('people.space.lead.default')}</p>
        </div>

        <h3 className="sset-sec">{t('people.space.section.name')}</h3>
        <NameCard project={project} manager={manager} companyName={companyName} onRenamed={(name) => changed(t('people.space.renamed', { name }))} onIconChanged={changed} />

        <div className="spset__seclead">
          <h3 className="sset-sec" id="space-people">{t('people.space.section.people')}{!everyone && !listFailed ? <> <span className="spset__count">{rows.length}</span></> : null}</h3>
          {/* The same quiet "+ Add people" as the company's "+ Invite" above its people (round 14: 12 px here, 14 px there). */}
          {manager && !everyone ? <Button variant="quiet" icon="plus" className="access__invite spset__addbtn" aria-expanded={adding} disabled={!roster} onClick={() => { if (!adding && !window.matchMedia('(hover: none)').matches) awaitField(); setAdding((open) => !open); setChosen([]); }}>{t('people.space.add.people')}</Button> : null}
        </div>
        {manager && adding && roster ? (
          <div className="spset__add" role="group" aria-label={t('people.space.add.people')} onKeyDown={onEscape(() => { setAdding(false); setChosen([]); focusOn('.spset__seclead button'); })}>
            {/* With nobody left to add, the list says the true thing: everyone else is already here, or there is nobody else (#1424). */}
            <PeoplePicker listOnly candidates={candidates} value={chosen} onChange={setChosen} disabled={busy === 'add'} companyName={companyName}
              none={roster.members.some((member) => member.userId !== meId) ? t('people.space.add.everyoneIn', { company: companyName, space: project.name }) : undefined} />
            {inviter ? <SomeoneNew workspaceId={project.workspaceId} spaceId={project.id} spaceName={project.name} members={roster.members} inSpace={(id) => !!grantOf(id)}
              meId={meId} companyName={companyName} onTick={(id) => setChosen((list) => (list.includes(id) ? list : [...list, id]))} listed
              onMade={(invite) => { setLinks((list) => [invite, ...list.filter((item) => item.id !== invite.id)]); setFreshLink(invite.id); }} /> : null}
            {/* No dead control (#1424, persona B-4): Add and Cancel while someone is ticked, otherwise one Close. */}
            <div className="newspace__foot">
              {chosen.length ? <>
                <Button variant="primary" busy={busy === 'add'} onClick={() => void addChosen()}>{t('people.space.add.count', { count: chosen.length })}</Button>
                <Button variant="secondary" onClick={() => { setAdding(false); setChosen([]); focusOn('.spset__seclead button'); }}>{t('people.space.cancel')}</Button>
              </> : <Button variant="secondary" onClick={() => { setAdding(false); focusOn('.spset__seclead button'); }}>{t('people.space.close')}</Button>}
            </div>
          </div>
        ) : null}
        {listFailed ? (
          <p className="people__notice" role="alert"><Icon name="alert" size={13} />{t('people.space.loadFailed')}<Button variant="link" size="sm" onClick={() => { setRosterFailed(false); load(); }}>{t('people.space.tryAgain')}</Button></p>
        ) : everyone && !manager ? (
          <ul className="sset-card" aria-label={t('people.space.peopleOfThis')}><li className="sset-row"><span className="sset-row__b"><span className="sset-row__t">{t('people.space.everyoneRow', { company: companyName })}</span>
            </span></li></ul>
        ) : encrypted ? null : (
          // An encrypted space's people are listed once, with their roles, Remove and Add people, in People and encryption under this heading
          // (round 15, daily P2-2: the panel listed the same people beside this card, in another look).
          <ul className="sset-card" aria-label={t('people.space.peopleIn', { name: project.name })} aria-busy={manager && !roster ? true : undefined}>
            {rows.map((row) => (<Fragment key={row.userId}>
              <li className="sset-row" data-person={row.userId}>
                <Avatar name={row.name} id={row.userId} size="md" tone={row.userId === meId ? 'me' : 'neutral'} />
                <span className="spset__who"><b>{row.userId === meId ? meName : row.name}{row.userId === meId ? <span className="spset__you"> {t('people.space.you')}</span> : null}</b><PersonLine email={row.email} lastActiveAt={row.userId === meId ? undefined : row.lastActiveAt} /></span>
                {/* A guest is never a space's admin, so their row has no choice to make: it says Guest, as everywhere (#1424). */}
                {manager && row.userId !== meId && !row.company && !row.guest ? (
                  <span className="spset__rolecell">
                    <Select aria-label={t('people.space.roleOf', { name: row.name })} value={row.role} onChange={(next) => void setRole(row, next as 'manager' | 'contributor')}>
                      <Option value="manager">{t('people.space.role.admin')}</Option>
                      <Option value="contributor">{t('people.space.role.member')}</Option>
                    </Select>
                  </span>
                ) : <span className="spset__role">{t(roleKey(row))}</span>}
                {/* Remove, or its Remove / Keep, in one column as wide as both, so the role never moves when it asks (visual review 2026-11-17 V8). */}
                {manager && !everyone ? (row.userId !== meId && row.grantId ? (
                  <span className="spset__acts">
                    {removing === row.userId ? (
                      <span className="spset__confirm" role="group" aria-label={t('people.space.removeName', { name: row.name })} onKeyDown={onEscape(() => closeRemoving(row.userId))}>
                        <Button variant="danger" size="sm" busy={busy === row.userId} onClick={() => void remove(row)}>{t('people.space.remove')}</Button>
                        <Button variant="secondary" size="sm" onClick={() => closeRemoving(row.userId)}>{t('people.space.keep')}</Button>
                      </span>
                    ) : <Button variant="quiet" size="sm" className="spset__remove" aria-label={t('people.space.removeFrom', { name: row.name, space: project.name })} onClick={() => { setProblem(''); setRemoving(row.userId); }}>{t('people.space.remove')}</Button>}
                  </span>
                ) : <span className="spset__acts spset__acts--none" aria-hidden="true" />) : null}
              </li>
              {/* What Remove ends is said under the person's row, as Settings › Company says it (round 14: it stood at the card's foot). */}
              {manager && removing === row.userId ? <li className="spset__removing" role="status">{t('people.space.stopsSeeing', { name: firstName(row.name), space: project.name })}</li> : null}
            </Fragment>))}
          </ul>
        )}
        {listsLinks ? <SpaceLinks workspaceId={project.workspaceId} companyName={companyName} links={links} fresh={freshLink} meId={meId}
          onRevoked={(id) => setLinks((list) => list.filter((invite) => invite.id !== id))} /> : null}
        {encrypted ? (
          <button type="button" className="sset-card spset__keys" data-encrypted-keys="" onClick={() => openDetails({ kind: 'people', workspaceId: project.workspaceId })}>
            <span className="sset-row"><Icon name="lock" size={16} /><span className="sset-row__b"><span className="sset-row__t">{t('people.space.keys.title')}</span>
              <span className="sset-row__s">{admin ? t('people.space.keys.admin') : t('people.space.keys.member')}</span></span>
            <Icon name="chevron-right" size={16} /></span>
          </button>
        ) : null}
        <p className="spset__status" role="status">{status}</p>
        {problem ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{problem}</p> : null}

        {/* The space's labels (#1694, C-89), under People, for its admins: anyone in the space makes one from a task; rename, colour and delete are here. */}
        {admin ? <SpaceLabelsCard projectId={project.id} onChanged={changed} /> : null}

        {guest ? null : <>
        <h3 className="sset-sec">{t('people.space.section.ai')}</h3>
        {encrypted
          ? <ul className="sset-card" data-encrypted-line=""><li className="sset-row"><Icon name="lock" size={16} /><span className="sset-row__b"><span className="sset-row__t">{t('people.space.ai.encryptedTitle')}</span>
            <span className="sset-row__s">{t('people.space.ai.encryptedNote')}</span></span></li></ul>
          : <AiCard project={project} manager={manager} onChanged={changed} />}
        </>}

        {admin ? <GithubRow projectId={project.id} /> : null}

        <div className="spset__actions">
          {canLeave ? (leaving ? (
            <div className="details__confirm spset__leaving" role="group" aria-label={t('people.space.leave.named', { space: project.name })} onKeyDown={onEscape(closeLeaving)}>
              <p className="sset-note">{t('people.space.leave.note', { space: project.name })}</p>
              <div className="details__actions">
                <Button variant="danger" busy={busy === 'leave'} onClick={() => void leave()}>{t('people.space.leave.named', { space: project.name })}</Button>
                <Button variant="secondary" onClick={closeLeaving}>{t('people.space.cancel')}</Button>
              </div>
            </div>
          ) : <Button variant="secondary" className="spset__leave" onClick={() => { setProblem(''); setLeaving(true); }}>{t('people.space.leave.label')}</Button>) : null}
          {admin && !everyone ? <Button variant="danger" className="spset__delete" onClick={() => setDeleting(true)}>{t('people.space.delete.label')}</Button> : null}
        </div>
        <DeleteSpaceDialog space={deleting ? { id: encrypted ? project.workspaceId : project.id, name: project.name, encrypted } : null} onClose={() => setDeleting(false)}
          onDeleted={(_id, name) => { setDeleting(false); toast({ message: t('people.space.deleted', { name }) }); void navigate('/', { replace: true }); void revalidator.revalidate(); }} />
      </div>
    </div>
  );
}

/** The space's name, with Change for its admins. */
function NameCard({ project, manager, companyName, onRenamed, onIconChanged }: { project: Project; manager: boolean; companyName: string; onRenamed: (name: string) => void; onIconChanged: (message: string) => void }) {
  const t = useT('people');
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(project.name);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const keys = useRef(attemptKeys());
  const changeRef = useRef<HTMLButtonElement>(null);
  const close = () => { setEditing(false); setProblem(''); };
  useFocusBack(changeRef, editing);
  async function save(event: FormEvent) {
    event.preventDefault();
    const next = value.trim();
    if (!next) { setProblem(t('people.space.name.give')); return; }
    if (busy) return;
    if (next === project.name) { close(); return; }
    setBusy(true); setProblem('');
    try {
      const renamed = await renameProject(project.id, next, keys.current.for(next));
      keys.current.done();
      close();
      onRenamed(renamed.name);
    } catch (error) {
      setProblem(problemText(error, { workspace: companyName }));
    } finally { setBusy(false); }
  }
  return (
    <div className="sset-card">
      <div className="sset-row spset__name">
        {editing ? (
          <form onSubmit={(event) => void save(event)} noValidate onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
            <Input label={t('people.space.name.field')} value={value} maxLength={200} autoFocus={writeNow} error={problem || undefined} onChange={(event) => { setValue(event.target.value); setProblem(''); }} />
            {/* Save and Cancel under the field, as the company name's (visual review 2026-11-17 V3): beside it they left a phone ~175 px for the name. */}
            <div className="details__actions">
              <Button type="submit" variant="primary" busy={busy}>{t('people.space.save')}</Button>
              <Button variant="secondary" onClick={close}>{t('people.space.cancel')}</Button>
            </div>
          </form>
        ) : <>
          <b>{project.name}</b>
          {manager ? <Button ref={changeRef} variant="quiet" size="sm" aria-label={t('people.space.name.changeAria', { name: project.name })} onClick={() => { setValue(project.name); setEditing(true); }}>{t('people.space.change')}</Button> : null}
        </>}
      </div>
      <SpaceIconRow project={project} manager={manager} companyName={companyName} onChanged={onIconChanged} />
    </div>
  );
}

/**
 * The space's GitHub, for its admins (#1419): one row to the GitHub page, where repositories are connected. A server without GitHub has no
 * row at all, not one that says so (`useGithubSetUp`, the same answer every place asks, #1424).
 */
function GithubRow({ projectId }: { projectId: string }) {
  const t = useT('people');
  if (!useGithubSetUp(projectId, true)) return null;
  return (
    <>
      <h3 className="sset-sec">{t('people.space.section.github')}</h3>
      <ul className="sset-card" data-github-row="">
        <li>
          <Link to={`/projects/${projectId}/github`} className="sset-row sset-row--link">
            <span className="sset-row__ic" aria-hidden="true"><Icon name="link" size={16} /></span>
            <span className="sset-row__b"><span className="sset-row__t">{t('people.space.github.title')}</span><span className="sset-row__s">{t('people.space.github.lead')}</span></span>
            <span className="sset-row__go"><Icon name="chevron-right" size={12} /></span>
          </Link>
        </li>
      </ul>
    </>
  );
}

/** The space's AI switch (AG-10): on by default; its admins turn it off, which stops what agents were doing here at once. */
function AiCard({ project, manager, onChanged }: { project: Project; manager: boolean; onChanged: (message: string) => void }) {
  const t = useT('people');
  const on = project.ai === 'allowed';
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const keys = useRef(attemptKeys());
  async function change(next: boolean) {
    if (busy) return;
    setBusy(true); setProblem('');
    try {
      const result = await setSpaceAi(project.id, next ? 'allowed' : 'blocked', keys.current.for(String(next)));
      keys.current.done();
      const stopped = result.stopped ? result.stopped.runs + result.stopped.units : 0;
      onChanged(next ? t('people.space.ai.on') : stopped ? t('people.space.ai.offStopped', { count: stopped }) : t('people.space.ai.off'));
    } catch (error) {
      keys.current.done();
      setProblem(error instanceof ApiError && error.status === 403 ? t('people.space.ai.adminsOnly') : t('people.space.ai.failed'));
    } finally { setBusy(false); }
  }
  return (
    <>
      <div className="sset-card" data-ai-switch={on ? 'on' : 'off'}>
        {/* Under the section's "AI" heading the row says what the switch does, not "AI" a second time (round 14). */}
        <SwitchRow label={t('people.space.ai.label')} checked={on} disabled={!manager} onChange={(next) => void change(next)} />
      </div>
      {problem ? <p className="people__notice" role="alert"><Icon name="alert" size={13} />{problem}</p> : null}
    </>
  );
}
