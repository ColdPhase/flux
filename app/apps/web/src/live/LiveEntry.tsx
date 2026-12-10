import { useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { LiveSession, ProjectPerson } from '@flux/contracts';
import { Avatar, Button, Icon, Spinner, useLoopPause } from '../ui';
import { useProjectShell } from '../project/data';
import { anchorLabel, anchorPath, KIND_WORD, sameContext, type LiveAnchor } from './anchors';
import { sessionAt, useLive, useLiveHere, useProjectSessions } from './LiveProvider';
import { Popover } from './Popover';
import { formatList, t as say, useT } from '../i18n';

/** The live mark; its breathing ring runs only while it can be seen (#155 AC-4) and never with reduced motion. */
export function LiveDot({ on }: { on: boolean }) {
  const loop = useLoopPause<HTMLSpanElement>();
  return <span ref={on ? loop : undefined} className={`lv-dot${on ? ' lv-dot--on' : ''}`} aria-hidden="true" />;
}

function firstName(name: string) { return name.trim().split(/\s+/)[0] || name; }

export function namesLine(ids: string[], nameOf: (id: string) => string, meId: string): string {
  const others = ids.filter((id) => id !== meId).map((id) => firstName(nameOf(id)));
  const withMe = ids.includes(meId) ? [...others, say('live.names.youInList')] : others;
  if (!withMe.length) return say('live.names.nobody');
  if (withMe.length === 1) return others.length ? withMe[0]! : say('live.names.you');
  if (withMe.length <= 3) return formatList(withMe);
  return say('live.names.others', { first: withMe[0]!, second: withMe[1]!, count: withMe.length - 2 });
}

/** Who may join: everyone who can open the anchor, which is the project's audience. */
export function audienceOf(people: ProjectPerson[] | null | undefined, meId: string): string {
  const humans = (people ?? []).filter((person) => person.kind === 'human' && person.id !== meId).map((person) => firstName(person.name));
  if (!humans.length) return say('live.audience.onlyYou');
  if (humans.length <= 3) return say('live.audience.some', { names: formatList(humans), count: humans.length });
  return say('live.audience.many', { first: humans[0]!, second: humans[1]!, count: humans.length - 2 });
}

/** Who is in a call, by first name, never you: "Nia", "Nia and Jonas" (F-041). */
function whoIsIn(session: LiveSession, nameOf: (id: string) => string, meId: string): string | null {
  if (session.participants === null) return null;
  const ids = session.participants.map((p) => p.userId).filter((id) => id !== meId);
  return ids.length ? namesLine(ids, nameOf, meId) : null;
}

/**
 * The words of a Join (F-041, #1230): "Join · Nia", and "Join · Nia · at “Loan rules”" for a call at another task or page than the
 * one open. A call of the space itself is never "at" anything: it is the space's.
 */
export function joinWords(session: LiveSession, opts: { who: string | null; place: string | null; away: boolean }): string {
  const at = opts.away && session.context.type !== 'space' ? (opts.place ? 'place' : session.context.type) : 'none';
  return say('live.join.words', { hasWho: opts.who ? 'yes' : 'no', who: opts.who ?? '', at, place: opts.place ?? '' });
}

/**
 * “Call” where the work is (#59 §1; one name for a call, #1424): one action opens the preview of a call at the current task, doc or the space (from its
 * conversation, F-041), and its Start call starts it and tells the space's people (#1706). Any call of the space with someone in it turns the
 * header's Call into Join wherever the person is in the space (#1230): the one at this place first, else the newest elsewhere.
 */
export function LiveEntry({ variant = 'header', anchor: given, onAction }: {
  /** `more`: the header's Call as a row of More (⋯), where a narrow header moves it (Spokój rule 3). */
  variant?: 'header' | 'inline' | 'more'; anchor?: LiveAnchor | null; onAction?(): void;
}) {
  const t = useT('live');
  const live = useLive();
  const here = useLiveHere();
  const navigate = useNavigate();
  const anchor = given ?? here.anchor;
  const shell = useProjectShell();
  const projectId = anchor?.projectId ?? shell?.project.id;
  const projectPeople = shell && shell.project.id === projectId ? shell.people : null;
  const configured = live.capability === 'configured';
  const { items } = useProjectSessions(projectId, configured);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const noteId = useId();
  const nameOf = (id: string) => projectPeople?.find((person) => person.id === id)?.name ?? live.nameOf(id);
  const hereSession = sessionAt(items, anchor);
  const hereJoinable = hereSession && hereSession.state === 'available' ? hereSession : null;
  // A task's own button is for its task only; the header (and its row in More) joins a call anywhere in the space.
  const away = variant !== 'inline' && !hereJoinable ? liveElsewhere(items, anchor)[0] ?? null : null;
  const awayLabel = useWarmLabel(away);

  // Spokój rule 7: the header's Call keeps its place in every view. Where there is nothing to work on together
  // (nothing open to anchor a call, or still checking) it stays, and a click says why
  // (#763 sweep: a permanently greyed button read as broken).
  // While you are in the call the slot shows the call's state, "In call" with the live dot (a spinner while it connects), not a Call button again
  // (#1378); it is the same quiet button and explains itself, so it starts nothing and the slot keeps its width.
  const dimmed = (reason: string, mark?: 'in' | 'connecting') => variant === 'more' ? (
    <button type="button" role="menuitem" className="newmenu__item top__more-narrow lv-now" data-more-row aria-disabled="true" aria-describedby={noteId}>
      {mark ? mark === 'connecting' ? <Spinner /> : <LiveDot on /> : <Icon name="call" size={16} />}<span>{mark ? t('live.entry.inCall') : t('live.entry.call')}</span><span id={noteId} className="ui-vh">{reason}</span>
    </button>
  ) : variant === 'header' ? (
    <span className="lv-entry">
      <Button ref={buttonRef} variant="quiet" icon={mark ? undefined : 'call'} className="lv-entry__btn lv-entry__btn--why" aria-label={mark ? t('live.entry.inCall') : t('live.entry.call')} aria-describedby={noteId}
        aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((value) => !value)}>
        {mark ? mark === 'connecting' ? <Spinner /> : <LiveDot on /> : null}
        <span className="lv-entry__label">{mark ? t('live.entry.inCall') : t('live.entry.call')}</span>
      </Button>
      <span id={noteId} className="ui-vh">{reason}</span>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={buttonRef} label={t('live.entry.call')} className="lv-pop--narrow">
        <p className="lv-pop__text">{reason}</p>
      </Popover>
    </span>
  ) : null;
  // A server without a media server has no calls, so Call is not shown anywhere: no greyed button, no row and no explanation (founder decision
  // on #1419 item 4, #1424). Until the server has said which it is (one short read), nothing is shown either, so a server without calls never
  // flashes a Call that goes away.
  if (!configured) return null;
  const inSession = live.phase === 'in' || live.phase === 'joining' || live.phase === 'rejoining' || live.phase === 'starting';
  const busy = live.phase === 'starting' || live.phase === 'joining';

  // In the call, the header's slot shows the call and opens it, not a Call that does nothing (#1424, C-87, #1707): the call view, over the work
  // (again to put it away), after going to the call's place when you are elsewhere. The strip has no button for it.
  const goToCall = () => {
    const where = live.anchor;
    if (!where) return;
    if (live.stage.open) { live.closeStage(); return; }
    if (!here.anchor || !sameContext(here.anchor.context, where.context)) navigate(anchorPath(where), { state: { liveFollow: true } });
    live.openStage(null);
  };
  if (inSession) {
    if (busy && (variant === 'header' || variant === 'more')) return dimmed(t('live.entry.connecting'), 'connecting');
    if (variant === 'more') return (
      <button type="button" role="menuitem" className="newmenu__item top__more-narrow lv-now" data-more-row aria-describedby={noteId} onClick={() => { onAction?.(); goToCall(); }}>
        <LiveDot on={!live.quiet} /><span className="lv-now__t">{t('live.entry.inCall')}</span><span id={noteId} className="ui-vh">{live.stage.open ? t('live.entry.backToWorkDot') : t('live.entry.openCallView')}</span>
      </button>
    );
    if (variant === 'header') return (
      <span className="lv-entry">
        <Button variant="quiet" className="lv-entry__btn lv-entry__btn--on" aria-label={t('live.entry.inCall')} aria-describedby={noteId} aria-pressed={live.stage.open} data-tip={live.stage.open ? t('live.entry.backToWork') : t('live.entry.showEveryone')} onClick={goToCall}>
          <LiveDot on={!live.quiet} /><span className="lv-entry__label">{t('live.entry.inCall')}</span>
        </Button>
        <span id={noteId} className="ui-vh">{live.stage.open ? t('live.entry.inBack') : t('live.entry.inOpen')}</span>
      </span>
    );
    if (anchor && live.session && sameContext(live.session.context, anchor.context))
      return <p className="lv-inline-note lv-inline-note--on"><span className="lv-dot" aria-hidden="true" />{t('live.entry.inCallFor', { kind: anchor.context.type })}</p>;
    return null;
  }

  // Nothing open to start at (Tasks or Wiki without an object open) and no call of the space to join: Call says why (the order of #763:
  // the place first).
  if (!anchor && !(hereJoinable ?? away)) return dimmed(t('live.entry.openFirst'));

  const target = hereJoinable ?? away;
  const kind = anchor ? anchor.context.type : 'space';
  const audience = audienceOf(projectPeople, live.meId);
  const joinable = !!target;
  const present = target ? (target.participants ?? []).map((p) => p.userId).filter((id) => id !== live.meId) : [];
  const label = target ? joinWords(target, { who: whoIsIn(target, nameOf, live.meId), place: awayLabel, away: target === away }) : t('live.entry.call');

  // Join and Call open the preview (#1706); the header's button, pressed again, closes it.
  const act = () => {
    if (variant === 'header' && live.preview) live.cancelPreview();
    else if (target && target === away) void live.join(away, awayAnchor(away, awayLabel, shell?.project));
    else if (target) void live.join(target, anchor ?? undefined);
    else if (anchor) void live.start(anchor);
  };

  if (variant === 'more') return (
    <button type="button" role="menuitem" className="newmenu__item top__more-narrow lv-now" data-more-row aria-describedby={noteId} onClick={() => { onAction?.(); act(); }}>
      {joinable ? <LiveDot on /> : <Icon name="call" size={16} />}<span className="lv-now__t">{joinable ? label : t('live.entry.call')}</span>
      <span id={noteId} className="ui-vh">{joinable ? t('live.entry.previewFirst') : t('live.entry.callAbout', { kind, audience })}</span>
    </button>
  );

  if (variant === 'inline') {
    return (
      <div className="lv-inline">
        <Button variant={joinable ? 'primary' : 'secondary'} icon="together" busy={busy} onClick={act} aria-describedby={noteId}>{joinable ? (present.length ? t('live.entry.joinNames', { names: namesLine(present, nameOf, live.meId) }) : t('live.entry.joinTheCall')) : label}</Button>
        <p id={noteId} className="lv-inline__note">{joinable ? t('live.entry.noteJoin', { live: present.length ? 'yes' : 'no' }) : t('live.entry.noteStart', { audience })}</p>
      </div>
    );
  }

  // The header: Join keeps Call's fixed slot (#873), so nothing in the row moves; who and where are its description and tooltip.
  return (
    <span className="lv-entry">
      <Button variant={joinable ? 'primary' : 'quiet'} icon={joinable ? undefined : 'call'} busy={busy} className={`lv-entry__btn${joinable ? ' lv-entry__btn--join' : ''}`}
        onClick={act} data-tip={joinable ? label : t('live.entry.tipStart', { audience })} aria-describedby={noteId} aria-expanded={live.preview ? true : undefined}
        aria-label={joinable ? t('live.entry.join') : t('live.entry.call')}>
        {joinable ? <LiveDot on /> : null}
        {joinable && present.length ? <span className="lv-faces" aria-hidden="true">{present.slice(0, 2).map((id) => <Avatar key={id} name={nameOf(id)} id={id} size="sm" />)}</span> : null}
        <span className="lv-entry__label">{joinable ? t('live.entry.join') : t('live.entry.call')}</span>
      </Button>
      <span id={noteId} className="ui-vh">{joinable ? t('live.entry.srJoin', { label }) : t('live.entry.srStart', { kind, audience })}</span>
    </span>
  );
}

/** The anchor a call elsewhere is joined with: its place's title once read (a call of the space is named by the space). */
function awayAnchor(session: LiveSession, label: string | null, project: { id: string; name: string } | undefined): LiveAnchor {
  const spaceName = session.context.type === 'space' && project?.id === session.projectId ? project.name : null;
  return { projectId: session.projectId, context: session.context, label: label ?? spaceName ?? KIND_WORD[session.context.type] };
}

/** Whether the header has folded Call and Join into More, as the CSS decides it: a phone under 360 px, or a header under 44 rem (48.5 rem from 1001 px). */
function useCallFolded(): boolean {
  const measure = () => {
    const main = document.querySelector('.app__main');
    if (!main) return false;
    if (document.querySelector('header.phead')) return window.innerWidth <= 359;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    return main.clientWidth / rem <= (window.innerWidth >= 1001 ? 48.5 : 44);
  };
  const [folded, setFolded] = useState(measure);
  useEffect(() => {
    const main = document.querySelector('.app__main');
    if (!main) return undefined;
    const update = () => setFolded(measure());
    update();
    const observer = new ResizeObserver(update);
    observer.observe(main);
    return () => observer.disconnect();
  }, []);
  return folded;
}

/**
 * The sessions of this space that are not at the place the person is (and none while they are in one) and are not empty: a call stays
 * joinable for a while after everyone left it, and is not "live now" then. Also whether a call is here to join.
 */
function useElsewhere() {
  const live = useLive();
  const here = useLiveHere();
  const shell = useProjectShell();
  const { items } = useProjectSessions(shell?.project.id, live.capability === 'configured');
  const inSession = live.phase === 'in' || live.phase === 'joining' || live.phase === 'rejoining' || live.phase === 'starting';
  const joinable = !inSession && sessionAt(items, here.anchor)?.state === 'available';
  const others = inSession ? [] : liveElsewhere(items, here.anchor);
  const people = shell?.people;
  const nameOf = (id: string) => people?.find((person) => person.id === id)?.name ?? live.nameOf(id);
  // With no call here, the first call elsewhere takes the header's Join (or its row in More when the header is folded): the rows list the rest.
  const rows = joinable ? others : others.slice(1);
  return { live, others, rows, joinable, nameOf, anchor: here.anchor, inSession };
}

/** The calls of the space live at another place than `anchor`: not empty (a call stays joinable for a while after everyone left it). */
function liveElsewhere(items: LiveSession[], anchor: LiveAnchor | null) {
  return items.filter((item) => !sameContext(item.context, anchor?.context) && (item.participants === null || item.participants.length > 0));
}

const placeLabels = new Map<string, string>();
const labelKey = (session: LiveSession) => `${session.projectId}:${session.context.type}:${session.context.id}`;

/** The place's title, read once and kept: More opens with its rows already named, so none appears above the one focused (#873). */
function useWarmLabel(given: LiveSession | null): string | null {
  // A call of the space is never "at" a place (joinWords) and is named by the space: nothing to read.
  const session = given?.context.type === 'space' ? null : given;
  const key = session ? labelKey(session) : '';
  const [state, setLabel] = useState<{ key: string; label: string | null }>({ key, label: placeLabels.get(key) ?? null });
  const label = state.key === key ? state.label : placeLabels.get(key) ?? null;
  useEffect(() => {
    if (!session) return undefined;
    const controller = new AbortController();
    anchorLabel(session.projectId, session.context, controller.signal).then((title) => { if (title) { placeLabels.set(key, title); setLabel({ key, label: title }); } }, () => undefined);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return label;
}

/**
 * A call elsewhere in the space (#873): one row each in More to join it, with where it is and who is in it, so the header's row never grows
 * when one starts and nothing in it moves. Starting a call here stays Call's one click.
 */
export function LiveNowRows() {
  const t = useT('live');
  const { live, others, rows, joinable, nameOf, anchor, inSession } = useElsewhere();
  // The header's slot joins the call elsewhere; starting a separate call here is a row (one more click, as it is rarer).
  const startHere = !inSession && !joinable && others.length > 0 && anchor && live.capability === 'configured';
  return <>
    {rows.map((session) => <LiveNowRow key={session.id} session={session} nameOf={nameOf} />)}
    {startHere ? <button type="button" role="menuitem" className="newmenu__item" data-more-row onClick={() => void live.start(anchor)}>
      <span>{t('live.entry.startHere')}</span><span className="ui-vh">{t('live.entry.startHereFor', { kind: anchor.context.type })}</span>
    </button> : null}
  </>;
}

function LiveNowRow({ session, nameOf }: { session: LiveSession; nameOf: (id: string) => string }) {
  const t = useT('live');
  const live = useLive();
  const shell = useProjectShell();
  const label = useWarmLabel(session);
  // The row is there from the first frame (the place's title may be a moment behind): it never appears above a row that has focus.
  const words = joinWords(session, { who: session.participants === null ? t('live.entry.presenceUnknown') : whoIsIn(session, nameOf, live.meId), place: label, away: true });
  return (
    <button type="button" role="menuitem" className="newmenu__item lv-now" data-more-row
      onClick={() => void live.join(session, awayAnchor(session, label, shell?.project))}>
      <LiveDot on /><span className="lv-now__t">{words}</span><span className="ui-vh">{t('live.entry.liveNowSpace')}</span>
    </button>
  );
}

/**
 * The live mark on More while a call is live in the space and the header has no room for its own Join (#873), and its words, which
 * More's name carries (`id`): "More live now in this space". They avoid "call" and "join", so a name match on Call or Join in the row
 * never lands on More. The rows are in More; this warms the places' titles for them.
 */
export function LiveCue({ id, buttonId }: { id: string; buttonId: string }) {
  const t = useT('live');
  const { others, rows, joinable } = useElsewhere();
  const folded = useCallFolded();
  // The header's Join shows the first call; the dot says More holds more of them, or holds Join itself when the header is folded.
  const shown = rows.length > 0 || ((joinable || others.length > 0) && folded);
  useEffect(() => {
    const button = document.getElementById(buttonId);
    if (!shown || !button) return undefined;
    button.setAttribute('aria-labelledby', `${buttonId} ${id}`);
    return () => button.removeAttribute('aria-labelledby');
  }, [shown, buttonId, id]);
  if (!shown) return null;
  return (
    <span className="top__live-cue" id={id}>
      <LiveDot on />
      <span className="ui-vh">{others.length ? t('live.entry.liveNowThere') : t('live.entry.liveNowHere')}</span>
      {others.map((session) => <LabelWarm key={session.id} session={session} />)}
    </span>
  );
}

function LabelWarm({ session }: { session: LiveSession }) {
  useWarmLabel(session);
  return null;
}
