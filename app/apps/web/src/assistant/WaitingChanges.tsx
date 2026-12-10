import { useCallback, useEffect, useMemo, useState } from 'react';
import { agentNamed, assistantChangeLine, WORK_LIMITS, type AssistantChange } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';

import { Button } from '../ui';
import { useShellActions } from '../app/shellContext';
import { applyChange, editChange, listConversationChanges, listRunChanges, skipChange, undoRunChanges } from './api';
import { RefLink } from '../place/origin';
import { useKeepFocus } from './useKeepFocus';
import { waitingHash } from './waitingHash';
import { useLocation } from 'react-router';
import { ClampedWords } from './ClampedWords';
import { peopleNamed } from './peopleNamed';
import { writeNow } from '../ui/focusField';
import { Rich, t, useT } from '../i18n';

// An agent's message about what it changed, and what waits for its owner (F-036 AG-3, #855; mockup UndoApproval).
// Everyone who can read the conversation sees the change line with Undo; only the owner sees what waits, and only the
// owner, in their own session, decides it: Approve, Edit or Skip, Delete or Keep.

const waiting = (change: AssistantChange) => change.state === 'waiting';
/** Made by the run and still on the record: applied (possibly after a wait), or undone. */
const made = (change: AssistantChange) => change.state === 'applied' || change.state === 'applied_after_wait' || change.state === 'undone';
/** A change a person made meanwhile kept from being made: "Skipped #4: Jonas changed it while I worked". */
const skipped = (change: AssistantChange) => change.state === 'refused' && !!change.line?.startsWith('Skipped');
/** What became of a waiting change once decided: "Approved by Ada", "Skipped", "Kept", or why it was not made. */
const decided = (change: AssistantChange) => change.state === 'skipped' || change.state === 'refused' && !skipped(change) && change.waitReason === null && !!change.line;

/** The owner's (and the conversation's visible) agent changes of this conversation, by run. */
export function useAssistantChanges(conversationId: string | null, refreshKey: unknown, enabled = true) {
  const [changes, setChanges] = useState<AssistantChange[]>([]);
  const refresh = useCallback(async () => {
    if (!conversationId || !enabled) { setChanges([]); return; }
    try { setChanges((await listConversationChanges(conversationId)).items); } catch { /* the conversation reports lost access itself */ }
  }, [conversationId, enabled]);
  useEffect(() => {
    // F-029 (#614): the changes of a workspace whose AI is off are not shown and not asked for.
    if (!conversationId || !enabled) return;
    let live = true;
    listConversationChanges(conversationId).then((page) => { if (live) setChanges(page.items); }).catch(() => undefined);
    return () => { live = false; };
  }, [conversationId, refreshKey, enabled]);
  const shown = useMemo(() => (enabled ? changes : []), [enabled, changes]);
  const byRun = useMemo(() => {
    const runs = new Map<string, AssistantChange[]>();
    for (const change of shown) if (waiting(change) || made(change) || skipped(change) || decided(change)) runs.set(change.runId, [...(runs.get(change.runId) ?? []), change]);
    return runs;
  }, [shown]);
  return { byRun, refresh };
}

/**
 * One run's changes, for the asker's own answer (#842): the change line with Undo, and what waits for them. `refreshKey` reads them again when
 * the run moves; a run with none shows nothing.
 */
export const readRunChanges = async (runId: string) => (await listRunChanges(runId)).items.filter((change) => waiting(change) || made(change) || skipped(change) || decided(change));

/** `initial` is what the page read already, so the card has its change line when it first appears and does not grow after. */
export function useRunChanges(runId: string | null, refreshKey: unknown, enabled = true, initial: AssistantChange[] = []) {
  const [changes, setChanges] = useState<AssistantChange[]>(initial);
  const read = useCallback(() => readRunChanges(runId!), [runId]);
  const refresh = useCallback(async () => {
    if (!runId || !enabled) return;
    try { setChanges(await read()); } catch { /* the answer is shown without its change line */ }
  }, [runId, enabled, read]);
  useEffect(() => {
    if (!runId || !enabled) return;
    let live = true;
    read().then((items) => { if (live) setChanges(items); }).catch(() => undefined);
    return () => { live = false; };
  }, [runId, enabled, read, refreshKey]);
  return { changes, refresh };
}

// Undo, Approve and Skip never fail silently offline: they say "Offline" (AST-10.15).
export const failure = (error: unknown) => error instanceof NetworkError ? t('assistant.common.offline') : error instanceof ApiError && error.message ? error.message : t('assistant.common.noFlux');

/** "Changed since. Open it": the closing words open the object, when it has a place to open; on the object's own page (`here`) they go. */
function Said({ text, change, here }: { text: string; change: AssistantChange | undefined; here: boolean }) {
  const { openDetails } = useShellActions();
  const open = /\. (Open (?:it|the task))$/.exec(text);
  if (here && open) return <>{text.slice(0, open.index + 1)}</>;
  if (!open || !change?.objectId) return <>{text}</>;
  const head = text.slice(0, open.index + 1);
  // A decision opens in Details and a message in its conversation (round 15 ai P2-4: "Replies since. Open it" was words that opened nothing).
  const target = change.objectType === 'work' || change.objectType === 'decision'
    ? <button type="button" className="ui-link" onClick={() => openDetails({ kind: change.objectType as 'work' | 'decision', id: change.objectId!, projectId: change.projectId })}>{open[1]}</button>
    : change.objectType === 'doc' ? <RefLink className="ui-link" to={`/projects/${change.projectId}/docs/${change.objectId}`}>{open[1]}</RefLink>
    : change.objectType === 'message' && change.conversationId ? <RefLink className="ui-link" to={`/projects/${change.projectId}/conversations/${change.conversationId}#message-${change.objectId}`}>{open[1]}</RefLink> : null;
  return target ? <>{head} {target}</> : <>{text}</>;
}

/**
 * The change line on the agent's message (AG-3): "Updated the Wiki page Calibration (3 changes) · moved #4 to In progress · Undo".
 * Undo restores the earlier versions; the line is then struck through and ends "Undone by Ada". There is no separate Activity list.
 */
function ChangeLine({ changes, onChanged, meId, standalone, here }: { changes: AssistantChange[]; onChanged: () => Promise<void>; meId?: string; standalone: boolean; here: boolean }) {
  const t = useT('assistant');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; change?: AssistantChange } | null>(null);
  const { ref: home, keep } = useKeepFocus<HTMLElement>(() => document.getElementById(`answer-${changes[0]?.runId}`));
  const done = changes.filter(made);
  const skips = changes.filter(skipped);
  if (!done.length && !skips.length || changes[0]!.runState === 'working') return null;
  const runId = changes[0]!.runId;
  const live = done.filter((change) => change.state !== 'undone');
  // "Undone by Ada": the first name, as the line's own label and the guide say.
  const undoer = done.find((change) => change.state === 'undone' && change.decidedBy)?.decidedBy?.name;
  const undoneBy = undoer ? undoer.trim().split(/\s+/)[0] || undoer : undefined;
  const owner = changes[0]!.owner;
  const first = owner.name.trim().split(/\s+/)[0] || owner.name;
  const yours = !meId || owner.id === meId;
  // A local client's change is labelled "Ada · via Claude Code" (mcp-cowork LC-2), for its owner too; the assistant's reads "Ada's assistant".
  const via = changes[0]!.via;
  const agentLabel = agentNamed(changes[0]!.agentName || 'Assistant', owner.name); // i18n-skip: the agent's name, written by the contract
  const undo = () => keep(async () => {
    setBusy(true); setNote(null);
    try {
      const result = await undoRunChanges(runId);
      const refused = result.changes.find((entry) => entry.message && entry.change.state !== 'undone');
      if (result.changedSince.length) setNote({ text: refused?.message && result.changedSince.length === 1 ? refused.message : result.message, change: refused?.change });
    } catch (error) { setNote({ text: failure(error) }); }
    finally { setBusy(false); await onChanged(); }
  });
  return (
    <section ref={home} tabIndex={-1} className="assistant-message" aria-label={via ? t('assistant.change.whatVia', { via }) : t('assistant.change.whatLabel', { whose: yours ? 'you' : 'other', name: first })} data-run={runId}>
      {standalone && via ? <p className="assistant-message__who">{t('assistant.change.who', { first, via })}</p>
        : standalone && !yours ? <p className="assistant-message__who">{agentLabel}</p> : null}
      {/* One text, so a long line wraps as words do and "· Undo" follows its last word, never alone on a line of its own (#1581). */}
      {done.length ? <p className="assistant-message__line" role="status" aria-live="polite"><span className="assistant-message__text">
        {live.length ? <span>{assistantChangeLine(live)}</span> : <s>{assistantChangeLine(done)}</s>}
        {live.length && live.some((change) => change.undoable) ? <span className="assistant-message__tail"><span aria-hidden="true"> · </span>
          <Button variant="link" busy={busy} onClick={() => void undo()}>{t('assistant.common.undo')}</Button></span> : null}
        {!live.length ? <span className="assistant-message__tail"><span aria-hidden="true"> · </span><span>{t('assistant.change.undoneBy', { named: undoneBy ? 'yes' : 'no', name: undoneBy ?? '' })}</span></span> : null}
      </span></p> : null}
      {note ? <p className="assistant-message__note" role="status"><Said text={note.text} change={note.change} here={here} /></p> : null}
      {skips.map((change) => <p key={change.id} className="assistant-message__note">{change.line}</p>)}
    </section>
  );
}

/** Who would read what, for a change that would notify people (#1089, #1102): "Jonas and Maja would read: …", in three lines with "Show all". */
function ToldWords({ change }: { change: AssistantChange }) {
  const t = useT('assistant');
  const told = change.tells;
  if (!told.length || !change.after) return null;
  return <div className="assistant-waiting__said"><span>{t('assistant.told.read', { names: peopleNamed(told), count: told.length })}</span> <ClampedWords text={change.after} /></div>;
}

/** One waiting change as a card: a deletion asks [Delete] [Keep]; a task proposed for another person (under Ask me first, #1656) [Approve] [Edit] [Skip]. */
function WaitingCard({ change, agent, busy, onAct, editing, onEdit }: {
  change: AssistantChange; agent: string; busy: string; onAct: (key: string, action: () => Promise<unknown>) => void;
  editing: boolean; onEdit: (open: boolean) => void;
}) {
  const t = useT('assistant');
  const [title, setTitle] = useState(change.objectTitle);
  const removal = change.waitReason === 'removal';
  const proposal = !!change.forPerson;
  const noun = change.phrase.split(' ').pop() ?? t('assistant.waiting.item');
  const hasTitle = change.objectTitle ? 'yes' : 'no';
  const what = removal ? <Rich area="assistant" k="assistant.waiting.deleteWhat" values={{ hasTitle, agent, noun, title: change.objectTitle }} components={[<b key="b" />]} />
    : proposal ? <Rich area="assistant" k="assistant.waiting.createFor" values={{ agent, title: change.objectTitle, person: change.forPerson!.name }} components={[<b key="b" />]} />
    : <Rich area="assistant" k="assistant.waiting.wants" values={{ hasTitle, agent, phrase: change.phrase, title: change.objectTitle }} components={[<b key="b" />]} />;
  return (
    <li className="assistant-waiting__card" data-change={change.id}>
      <p className="assistant-waiting__what">{what}</p>
      {/* What Flux would send the person, before the OK (#1089): the title and blocker, or the decision's title. On a task for
          someone else it names the third person it would tell. Long words take three lines and "Show all". */}
      <ToldWords change={change} />
      {change.line ? <p className="assistant-waiting__why">{change.line}</p> : null}
      {editing ? <form className="assistant-waiting__edit" onSubmit={(event) => { event.preventDefault(); onAct(`edit:${change.id}`, async () => { await editChange(change, title.trim()); onEdit(false); }); }}>
        <label className="ui-vh" htmlFor={`edit-${change.id}`}>{t('assistant.waiting.titleLabel')}</label>
        <input id={`edit-${change.id}`} value={title} maxLength={WORK_LIMITS.title} onChange={(event) => setTitle(event.target.value)} autoFocus={writeNow} />
        <Button type="submit" variant="secondary" busy={busy === `edit:${change.id}`} disabled={!title.trim() || !!busy}>{t('assistant.common.save')}</Button>
        <Button variant="secondary" disabled={!!busy} onClick={() => { setTitle(change.objectTitle); onEdit(false); }}>{t('assistant.common.cancel')}</Button>
      </form> : <div className="assistant-proposal__actions">
        <Button variant="primary" busy={busy === `apply:${change.id}`} disabled={!!busy} onClick={() => onAct(`apply:${change.id}`, () => applyChange(change))}>{removal ? t('assistant.common.delete') : t('assistant.common.approve')}</Button>
        {proposal ? <Button variant="secondary" disabled={!!busy} onClick={() => onEdit(true)}>{t('assistant.common.edit')}</Button> : null}
        <Button variant="quiet" busy={busy === `skip:${change.id}`} disabled={!!busy} onClick={() => onAct(`skip:${change.id}`, () => skipChange(change))}>{removal ? t('assistant.common.keep') : t('assistant.common.skip')}</Button>
      </div>}
    </li>
  );
}

/** Tasks the agent proposes for other people, together: each with [Edit] [Skip], and Approve all for the group. */
function ProposalGroup({ changes, agent, busy, onAct, editing, onEdit }: {
  changes: AssistantChange[]; agent: string; busy: string; onAct: (key: string, action: () => Promise<unknown>) => void;
  editing: string | null; onEdit: (id: string | null) => void;
}) {
  const t = useT('assistant');
  const [titles, setTitles] = useState<Record<string, string>>({});
  return (
    <li className="assistant-waiting__card">
      <p className="assistant-waiting__what">{t('assistant.waiting.groupWants', { agent, count: changes.length })}</p>
      <ul className="assistant-waiting__list">
        {changes.map((change) => editing === change.id ? (
          <li key={change.id}><form className="assistant-waiting__edit" onSubmit={(event) => { event.preventDefault();
            onAct(`edit:${change.id}`, async () => { await editChange(change, (titles[change.id] ?? change.objectTitle).trim()); onEdit(null); }); }}>
            <label className="ui-vh" htmlFor={`edit-${change.id}`}>{t('assistant.waiting.titleLabel')}</label>
            <input id={`edit-${change.id}`} value={titles[change.id] ?? change.objectTitle} maxLength={WORK_LIMITS.title} autoFocus={writeNow}
              onChange={(event) => setTitles((current) => ({ ...current, [change.id]: event.target.value }))} />
            <Button type="submit" variant="secondary" busy={busy === `edit:${change.id}`} disabled={!(titles[change.id] ?? change.objectTitle).trim() || !!busy}>{t('assistant.common.save')}</Button>
            <Button variant="secondary" disabled={!!busy} onClick={() => onEdit(null)}>{t('assistant.common.cancel')}</Button>
          </form></li>
        ) : (
          <li key={change.id} data-change={change.id}>
            <span className="assistant-waiting__task"><b>{change.objectTitle}</b><small>{t('assistant.waiting.forPerson', { known: change.forPerson ? 'yes' : 'no', person: change.forPerson?.name ?? '' })}</small><ToldWords change={change} /></span>
            <Button variant="link" disabled={!!busy} onClick={() => onEdit(change.id)}>{t('assistant.common.edit')}</Button>
            <Button variant="link" busy={busy === `skip:${change.id}`} disabled={!!busy} onClick={() => onAct(`skip:${change.id}`, () => skipChange(change))}>{t('assistant.common.skip')}</Button>
          </li>
        ))}
      </ul>
      {changes[0]?.line ? <p className="assistant-waiting__why">{changes[0].line}</p> : null}
      <div className="assistant-proposal__actions">
        <Button variant="primary" busy={busy === 'group'} disabled={!!busy || editing !== null} onClick={() => onAct('group', async () => {
          const results: { message: string | null }[] = [];
          for (const change of changes) {
            try { results.push(await applyChange(change)); } catch (error) { results.push({ message: failure(error) }); }
          }
          return { changes: results };
        })}>{t('assistant.waiting.approveAll')}</Button>
      </div>
    </li>
  );
}

/** One run's message: the change line with Undo for everyone who can read it, then what waits for its owner. */
export function WaitingChanges({ changes, onChanged, meId, standalone = false, here = false }: { changes: AssistantChange[]; onChanged: () => Promise<void>; meId?: string;
  /** Not under the assistant's own answer: the message names whose assistant it is itself. */
  standalone?: boolean;
  /** On the changed object's own page: "Changed since" has no "Open it", the person is there already. */
  here?: boolean }) {
  const t = useT('assistant');
  const pending = changes.filter(waiting);
  const proposals = pending.filter((change) => !!change.forPerson);
  const singles = proposals.length > 1 ? pending.filter((change) => !change.forPerson) : pending;
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [messages, setMessages] = useState<string[]>([]);
  const runId = changes[0]!.runId;
  const agent = 'Assistant'; // i18n-skip: the agent's name
  // A decided card goes away; focus stays in the run's waiting list, or else on its message or answer (AC-8).
  const { ref: home, keep } = useKeepFocus<HTMLElement>(() => document.querySelector<HTMLElement>(`.assistant-message[data-run="${runId}"]`) ?? document.getElementById(`answer-${runId}`));
  const act = (key: string, action: () => Promise<unknown>) => void keep(async () => {
    setBusy(key); setMessages([]);
    try {
      const result = await action() as { changes?: { message: string | null }[]; message?: string | null } | undefined;
      setMessages([...(result?.changes ?? []).map((entry) => entry.message), result?.message ?? null].filter((message): message is string => !!message));
    } catch (error) { setMessages([failure(error)]); }
    finally { setBusy(''); await onChanged(); }
  });
  const settled = changes.filter(decided);
  // Opened from the Inbox (`#waiting-<runId>`): what waits is brought into view and takes the focus once the thread shows it.
  const sought = useLocation().hash === waitingHash(runId);
  useEffect(() => {
    if (!sought) return undefined;
    let tries = 0;
    let timer = 0;
    const seek = () => {
      const node = document.querySelector<HTMLElement>(`.assistant-waiting[data-run="${CSS.escape(runId)}"]`);
      if (node && !node.closest('.is-opening')) { node.scrollIntoView({ block: 'start' }); node.focus({ preventScroll: true }); return; }
      if (++tries < 80) timer = window.setTimeout(seek, 100);
    };
    seek();
    return () => window.clearTimeout(timer);
  }, [sought, runId]);
  return (<>
    <ChangeLine changes={changes} onChanged={onChanged} meId={meId} standalone={standalone} here={here} />
    {pending.length || settled.length || messages.length ? <section ref={home} tabIndex={-1} className="assistant-waiting" aria-label={t('assistant.waiting.label')} data-run={runId}>
      {pending.length ? <ul className="assistant-waiting__cards">
        {singles.map((change) => <WaitingCard key={change.id} change={change} agent={agent} busy={busy} onAct={act}
          editing={editing === change.id} onEdit={(open) => setEditing(open ? change.id : null)} />)}
        {proposals.length > 1 ? <ProposalGroup changes={proposals} agent={agent} busy={busy} onAct={act} editing={editing} onEdit={setEditing} /> : null}
      </ul> : null}
      {settled.map((change) => <p key={change.id} className="assistant-waiting__done">
        {change.state === 'skipped' ? `${change.line}: ${change.phrase}${change.objectTitle ? ` ${change.objectTitle}` : ''}` : change.line}
      </p>)}
      {messages.length ? <p className="assistant-answer__error" role="alert">{[...new Set(messages)].join(' · ')}</p> : null}
    </section> : null}
  </>);
}
