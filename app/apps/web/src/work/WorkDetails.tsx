import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { isTyping } from '../ui/keys';
import { Rich, useT, type T } from '../i18n';
import { useSpaceAi } from '../ai/spaceAi';
import { useRevalidator } from 'react-router';
import { WORK_LIMITS, waitingPhrase, withoutCiteMarks, type TaskLabel, type ObjectLink, type PrincipalRef, type Project, type ProjectPerson, type WorkspaceMember, type WorkStatus, type WorkDetailObject, type WorkDetailProjection } from '@flux/contracts';
import { ApiError } from '../api/client';
import { useStreamEvents } from '../api/stream';
import { AgentIdentity, Avatar, Button, Icon, Kreska, PanelGlyph, StatusGlyph, useToast } from '../ui';
import { Morph } from '../ui/Morph';
import { getProject, listWorkspaceMembers } from '../project/api';
import { useShellData } from '../app/data';
import { DetailsSkeleton } from '../app/SurfaceSkeletons';
import { useRegisterLiveHere } from '../live/LiveProvider';
import { LiveEntry } from '../live/LiveEntry';
import { useShellActions, type ObjectView } from '../app/shellContext';
import { resolveNeedsYou, restoreNeedsYou, useNeedsYou } from '../notifications/needsYou';
import { announceInboxChange } from '../notifications/api';
import { useNeedsYouActions } from '../notifications/useNeedsYouActions';
import { NotNowButton, WaitingLine } from '../notifications/NeedsYouCard';
import '../notifications/needs-you.css';
import { useDiscussDecision } from './discuss';
import { useNewestOnWrite, usePanelOpening } from './panelOpening';
import { DecisionComposer, DecisionMessages, useDecisionDiscussion } from './DecisionDiscussion';
import { createWork, undoTaskCreation, updateWork } from './api';
import { useAcceptDecision } from './acceptDecision';
import { STATUS_LABEL, blockedLine, decisionState, isFinished, linked, noOwnerWord, shortDate, statusPhrase, taskNumber } from './format';
import { docsLinking } from '../docs/AddToDoc';
import { agentAuthorOwner, useAgentOwners } from '../agents/owners';
import { useAgentHue } from '../agents/hues';
import { TaskPeople } from '../agents/TaskPeople';
import { listProjectPeople, useProjectShell } from '../project/data';
import { useWorkRead } from './useWorkRead';
import { useNativeOwn, useWorkChoices, useDetailRelations, type DetailRelations } from './useDetailReads';
import { WorkPagination } from './WorkPagination';
import { ActivityTimeline, TaskComposer, useTaskActivity } from './TaskActivity';
import { PropertyMenu } from './PropertyMenu';
import { ownerNames, ownerShortName, personOwns, withOwner, withoutOwner } from './owners';
import { WaitingField } from './WaitingField';
import { useComposerDraft } from '../composer/draft';
import { RefLink } from '../place/origin';
import { ReadyToClose, TaskPullRequests } from '../github/TaskPullRequests';
import { ReminderField } from './ReminderField';
import { DueField, PriorityControl, StatusControl, TitleField, useStateKeys } from './TaskParts';
import { Checklist } from './Checklist';
import { LabelPicker } from './LabelPicker';
import { LabelPills, PriorityMark } from './taskMarks';
import { DescriptionField } from './DescriptionField';
import { stateWords } from './taskState';
import { personLabel } from '../people/api';
import { named, youLabel } from '../docs/format';
import { useGivenTaskOpened } from '../notifications/givenTask';
import { MessageText } from '../app/MessageText';
import { plainWords } from './messageWords';
import { TASK_ROWS } from './taskPanelRows';
import { writeNow } from '../ui/focusField';
import { useCreatedToast } from './taskState';

/** The user id in an owner choice's value (`human:<id>`), for the person's photo (F-039); null for an agent or nobody. */
const humanId = (value: string | null | undefined) => value?.startsWith('human:') ? value.slice('human:'.length) : null;

// The Details panel for work items and decisions, and the two forms that start from a
// message (#101). Everything shown here is visible to the people with access to the project;
// the panel says so. Changes send If-Match and an Idempotency-Key that retries reuse.

interface Context {
  project: Project;
  members: WorkspaceMember[];
  /** The people in the space (F-037): the Owner and Waiting-for choices offer these and nobody else, so nobody is given a task unannounced. */
  spacePeople: { userId: string; name: string; guest?: boolean }[];
}

const forbidden = (error: unknown) => error instanceof ApiError && error.status === 403 ? [] : Promise.reject(error);

async function loadContext(projectId: string, signal: AbortSignal): Promise<Context> {
  const project = await getProject(projectId, signal);
  const [members, audience] = await Promise.all([
    listWorkspaceMembers(project.workspaceId, signal).catch(forbidden),
    listProjectPeople(projectId, signal).catch(() => [] as ProjectPerson[]),
  ]);
  const spacePeople = audience.filter((person) => person.kind === 'human').map((person) => ({ userId: person.id, name: person.name, guest: !!person.guest }));
  return { project, members, spacePeople };
}

function readable(t: T, error: unknown) {
  if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') return t('taskpanel.error.versionConflict');
  if (error instanceof ApiError && error.code === 'TASK_PREREQUISITES_UNMET') return t('taskpanel.error.prerequisitesUnmet');
  if (error instanceof ApiError && error.code === 'WAITING_ON_RESOLVED') return t('taskpanel.error.waitingResolved');
  if (error instanceof ApiError && error.code === 'WAITING_ON_CYCLE') return t('taskpanel.error.waitingCycle');
  if (error instanceof ApiError && error.code === 'WAITING_ON_ITSELF') return t('taskpanel.error.waitingItself');
  if (error instanceof ApiError && error.code === 'TASK_PART_OF_ITSELF') return t('taskpanel.error.partOfItself');
  if (error instanceof ApiError && error.code === 'TASK_PART_OF_CYCLE') return t('taskpanel.error.partOfCycle');
  if (error instanceof ApiError && error.code === 'TASK_SUBTASK_DEPTH') return t('taskpanel.error.subtaskDepth');
  if (error instanceof ApiError && error.code === 'CHECKLIST_FULL') return t('taskpanel.error.checklistFull');
  if (error instanceof ApiError && error.code === 'CHECKLIST_ITEM_NOT_FOUND') return t('taskpanel.error.checklistItemGone');
  if (error instanceof ApiError && (error.code === 'LABEL_NOT_FOUND' || error.code === 'LABEL_LIMIT')) return error.code === 'LABEL_NOT_FOUND' ? t('taskpanel.error.labelGone') : t('taskpanel.error.labelLimit');
  if (error instanceof ApiError && error.code === 'NOT_WAITING_FOR_YOU') return t('taskpanel.error.notWaitingForYou');
  if (error instanceof ApiError && error.code === 'SUPERSEDED_DECISION_CHANGED') return t('taskpanel.error.supersededChanged');
  if (error instanceof ApiError && error.status === 404) return t('taskpanel.error.gone');
  if (error instanceof ApiError && error.status === 403) return t('taskpanel.error.readOnly');
  return error instanceof Error ? error.message : t('taskpanel.error.saveFailed');
}

type OwnWork = Extract<WorkDetailObject, { kind: 'work' }>;
type OwnDecision = Extract<WorkDetailObject, { kind: 'decision' }>;
interface PanelDraft { busy: boolean; error: string; attempt: string; blocker?: string }
interface PanelCommands {
  state: PanelDraft;
  setBusy: (value: boolean) => void;
  setError: (value: string) => void;
  setAttempt: (value: string) => void;
  setBlocker: (value: string | undefined) => void;
  isCurrent: () => boolean;
}

/** Object scope owns private state; versions and paging never remount it. */
export function WorkDetails({ view }: { view: ObjectView }) {
  const t = useT('taskpanel');
  const { me } = useShellData();
  const shell = useProjectShell();
  const projectId = view.projectId ?? shell?.project.id ?? '';
  const accountId = me.user.id;
  const key = JSON.stringify([accountId, projectId, view.kind, view.id]);
  // Returning to the same object starts a new ownership lifetime. An earlier A command
  // must stay retired after A → B → A, even though its serialized scope matches again.
  const owner = useMemo(() => ({ key }), [key]);
  const activeOwner = useRef<typeof owner | null>(owner);
  useLayoutEffect(() => { activeOwner.current = owner; return () => { activeOwner.current = null; }; }, [owner]);
  const initial = useMemo(() => ({ owner, state: { busy: false, error: '', attempt: crypto.randomUUID() } as PanelDraft }), [owner]);
  const [panelDraft, setPanelDraft] = useState(initial);
  const draft = panelDraft.owner === owner ? panelDraft.state : initial.state;
  const patchDraft = (patch: Partial<PanelDraft>) => { if (activeOwner.current === owner) setPanelDraft((current) => ({ owner, state: { ...(current.owner === owner ? current.state : initial.state), ...patch } })); };
  const commands: PanelCommands = { state: draft, setBusy: (busy) => patchDraft({ busy }), setError: (error) => patchDraft({ error }), setAttempt: (attempt) => patchDraft({ attempt }), setBlocker: (blocker) => patchDraft({ blocker }), isCurrent: () => activeOwner.current === owner };
  const [tick, setTick] = useState(0);
  const revalidator = useRevalidator();
  const reload = useCallback(() => { setTick((value) => value + 1); revalidator.revalidate(); }, [revalidator]);
  // A change to this project's work by anyone (for example an Undo of a task's creation, #238, or the owner deleting an agent's line in
  // the thread, #961) re-reads the open object, so no other tab or account keeps acting on what it showed before. Private drafts are kept.
  useStreamEvents(accountId, (event) => {
    if (event.objectType === 'project' && event.objectId === projectId && /^project\.((work|decision|link)_|assistant_change_undone\.)/.test(event.kind)) setTick((value) => value + 1);
  }, () => setTick((value) => value + 1));
  const load = useCallback((signal: AbortSignal) => loadContext(projectId, signal), [projectId]);
  const contextRead = useWorkRead(projectId ? { accountId, projectId, selector: 'detail-context' } : null, load, tick, revalidator.state === 'idle');
  const context = contextRead.phase === 'ready' || contextRead.phase === 'refreshing' ? contextRead.value : null;
  const own = useNativeOwn(accountId, projectId, view.kind, view.id, !!context, tick);
  const detail = context ? own.value : null;
  const relations = useDetailRelations(accountId, projectId, detail);
  const [shownWith, setShownWith] = useState<string | null>(null);
  const unavailable = contextRead.phase === 'unavailable' || own.read.phase === 'unavailable';
  if (!projectId || unavailable) {
    // A read that failed for now is said as every place says it, with Try again and no server words (#1369); one that is gone or closed is "Not available".
    const failure = contextRead.phase === 'unavailable' ? contextRead.error : own.read.phase === 'unavailable' ? own.read.error : null;
    const gone = !projectId || (failure instanceof ApiError && (failure.status === 404 || failure.status === 403));
    return <div className="details"><p className="details__eyebrow">{t('taskpanel.panel.eyebrow')}</p><h3 className="details__title">{gone ? t('taskpanel.panel.notAvailable') : t('taskpanel.panel.loadFailed')}</h3>
      <p className="details__lead" role="alert">{!projectId ? t('taskpanel.panel.openInSpace') : gone ? t('taskpanel.error.gone') : t('taskpanel.panel.nothingLost')}</p>
      {gone ? null : <Button variant="secondary" icon="refresh" onClick={reload}>{t('taskpanel.action.tryAgain')}</Button>}</div>;
  }
  // A task's panel appears in its final layout (#899, motion rule 2): its relationships decide which rows and sections it has,
  // so their first read finishes before it is shown. Once shown, a refresh or another page keeps the panel (and its drafts).
  const relationsSettled = relations.read.phase !== 'loading' && relations.read.phase !== 'idle';
  if (relationsSettled && shownWith !== key) setShownWith(key);
  if (!context || !detail || (detail.object.kind === 'work' && shownWith !== key && !relationsSettled)) return <DetailsSkeleton title={view.kind === 'work' ? view.title : undefined} />;
  const currentContext = { ...context, project: { ...context.project, access: detail.access } };
  const object = detail.object;
  if (object.kind === 'work') return <WorkPanel key={key} item={object} context={currentContext} detail={detail} relations={relations} reload={reload} commands={commands} />;
  return <DecisionPanel key={key} decision={object} context={currentContext} detail={detail} relations={relations} reload={reload} revision={tick} commands={commands} />;
}

function RelationPages({ relations }: { relations: DetailRelations }) {
  const t = useT('taskpanel');
  // Pagination shows only when there is another page (Spokój rule 4); a failed read stays visible. While the first read is pending its status
  // is still there for a screen reader, but it takes no room: a row that stood for the length of the read pushed the sections below it down
  // by 61 px and took them back when the page arrived (#863 rule 6).
  const paged = !relations.page || !!relations.page.previousCursor || !!relations.page.nextCursor || relations.page.before > 0;
  const pending = !relations.page && relations.read.phase !== 'unavailable';
  return <div data-detail-relations-phase={relations.read.phase} data-detail-relations-observed-at={relations.page?.observedAt}>
    {paged ? pending ? <nav className="ui-vh" aria-label={t('taskpanel.relations.pages')} aria-busy="true"><span role="status">{t('taskpanel.relations.loading')}</span></nav>
      : <WorkPagination {...relations} page={relations.page} label={t('taskpanel.relations.pages')} noun="links" stepsWhenPaged /> : null}
    {relations.read.phase === 'unavailable' ? <p className="wd-error" role="alert">{t('taskpanel.relations.failed')} <button type="button" className="wd-inline" onClick={relations.onRefresh}>{t('taskpanel.relations.refresh')}</button></p> : null}
    {relations.page && !relations.complete ? <p className="wd-muted">{t('taskpanel.relations.partial')}</p> : null}
  </div>;
}

function emptyLinks(t: T, relations: DetailRelations, empty: string) {
  return relations.complete ? empty : relations.page ? t('taskpanel.relations.noMatch') : relations.busy ? t('taskpanel.relations.loadingList') : t('taskpanel.relations.unavailable');
}

/** Buttons and links to the other ends of an object's links. */
function Linked({ items, empty }: { items: { key: string; label: ReactNode; open: () => void; hint?: string }[]; empty?: string }) {
  if (!items.length) return empty ? <p className="wd-muted">{empty}</p> : null;
  return <ul className="wd-links">{items.map((item) => <li key={item.key}><button type="button" className="wd-link" onClick={item.open}><span>{item.label}</span>{item.hint ? <small>{item.hint}</small> : null}<Icon name="chevron-right" size={14} /></button></li>)}</ul>;
}

/** The other ends a task, decision or result came from; `of` names the task a message link arrives for ("Source of #1"). */
function Sources({ links, id, project, of }: { links: ObjectLink[]; id: string; project: Project; of?: string }) {
  const t = useT('taskpanel');
  const sources = links.filter((link) => link.from.id === id && link.role === 'source');
  if (!sources.length) return null;
  return (
    <ul className="wd-links">
      {sources.map((link) => {
        const to = link.to.type === 'message'
          ? `/projects/${project.id}/conversations/${link.conversationId}#message-${link.to.id}`
          : link.to.type === 'material' ? `/materials/${link.to.id}/versions/${link.to.version}` : null;
        const kind = link.to.type === 'message' ? t('taskpanel.source.message') : link.to.type === 'thought' ? t('taskpanel.source.thought') : t('taskpanel.source.wikiPage', { version: link.to.type === 'material' ? link.to.version : '' });
        // A task made from a map thought before the map was removed (C-75) names it as plain text: there is no map to open.
        return <li key={link.id}>{to ? <RefLink className="wd-link" to={to} state={link.to.type === 'message' ? { keepPanel: true, ...(of ? { sourceOf: of } : {}) } : undefined}><span><b>{kind}:</b> {link.toTitle}</span><Icon name="chevron-right" size={14} /></RefLink>
          : link.to.type === 'thought' ? <span className="wd-link"><span><b>{kind}:</b> {link.toTitle}</span></span> : null}</li>;
      })}
    </ul>
  );
}

/** Wiki pages that include or mention this result or decision (#112), and "Add to a Wiki page" (#763 D6: the view is the Wiki). */
/** Every native role has a reachable destination, including links outside the named sections. */
/** One word per object (CW-7, journeys-and-vocabulary.md). */
const PRIORITY_KEY = { urgent: 'taskpanel.priority.urgent', high: 'taskpanel.priority.high', normal: 'taskpanel.priority.normal', low: 'taskpanel.priority.low' } as const;
const OBJECT_WORD: Record<string, string> = { work: 'taskpanel.object.task', decision: 'taskpanel.object.decision', doc: 'taskpanel.object.doc', 'message': 'taskpanel.object.message', material: 'taskpanel.object.file' };
const LINK_ROLE: Record<string, string> = { source: 'taskpanel.role.source', affects: 'taskpanel.role.affects', related: 'taskpanel.role.related', mentions: 'taskpanel.role.mentions', part_of: 'taskpanel.role.partOf' };

function OtherRelationships({ object, relations, project }: { object: WorkDetailObject; relations: DetailRelations; project: Project }) {
  const t = useT('taskpanel');
  const { openDetails } = useShellActions();
  const items = relations.links.flatMap((link) => {
    const outgoing = link.from.type === object.kind && link.from.id === object.id;
    const other = outgoing ? link.to : link.from;
    const title = outgoing ? link.toTitle : link.fromTitle;
    if (!outgoing && other.type === 'doc') return [];
    if (outgoing && link.role === 'source' && ['message', 'material', 'thought'].includes(other.type)) return [];
    // A subtask is listed in its parent's Subtasks (#841); the other way round it is the "Part of" row (C-81), not a second line here.
    if (link.role === 'part_of' && (!outgoing || (object.kind === 'work' && object.parent?.id === other.id))) return [];
    if (object.kind === 'work' && other.type === 'decision') return [];
    // The map was removed (C-75): a link kept to one of its thoughts or maps is not listed, since nothing can open it.
    if (other.type === 'thought' || other.type === 'sketch') return [];
    if (object.kind === 'decision' && other.type === 'work' && ['affects'].includes(link.role)) return [];
    const body = <><span>{OBJECT_WORD[other.type] ? t(OBJECT_WORD[other.type]!) : other.type}: {title}</span><small>{LINK_ROLE[link.role] ? t(LINK_ROLE[link.role]!) : link.role.replaceAll('_', ' ')}</small><Icon name="chevron-right" size={14} /></>;
    if (other.type === 'work' || other.type === 'decision') {
      const kind = other.type, id = other.id;
      return [<li key={link.id}><button type="button" className="wd-link" onClick={() => openDetails({ kind, id, projectId: project.id })}>{body}</button></li>];
    }
    const to = other.type === 'message' && link.conversationId ? `/projects/${project.id}/conversations/${link.conversationId}#message-${other.id}`
      : other.type === 'material' ? `/materials/${other.id}/versions/${other.version}`
        : other.type === 'doc' ? `/projects/${project.id}/docs/${other.id}` : null;
    return to ? [<li key={link.id}><RefLink className="wd-link" to={to}>{body}</RefLink></li>] : [];
  });
  return items.length ? <section className="details__sec" aria-label={t('taskpanel.also')}><h4>{t('taskpanel.also')}</h4><ul className="wd-links">{items}</ul></section> : null;
}

/** "Shown on the Wiki page Sensor network." A sentence only when the object is on a page; the action to add it stays (#871). */
function InDocs({ object, kind, project, relations, notYet }: { object: { id: string; title: string }; relations: DetailRelations; kind?: 'decision'; project: Project; notYet?: string }) {
  const t = useT('taskpanel');
  const { openDetails } = useShellActions();
  const docs = docsLinking(relations.links, object.id);
  const pages = docs.map((doc, index) => (
    <Fragment key={doc.id}>{index === 0 ? '' : index === docs.length - 1 ? <>{' '}{t('taskpanel.docs.and')}{' '}</> : ', '}<RefLink className="wd-inline" to={`/projects/${project.id}/docs/${doc.id}`}>{doc.title}</RefLink></Fragment>
  ));
  const addable = !!kind && !notYet;
  if (!docs.length && !kind) return null;
  return (
    <div className="details__sec wd-docs">
      {docs.length ? <p className="wd-sentence"><Rich area="taskpanel" k="taskpanel.docs.shown" values={{ count: docs.length }} components={[<Fragment key="pages">{pages}</Fragment>]} /></p> : null}
      {!docs.length && !relations.complete ? <p className="wd-muted">{emptyLinks(t, relations, '')}</p> : null}
      {kind && notYet ? <div className="wd-actions wd-actions--hint"><Button variant="secondary" icon="doc" disabled aria-describedby={`wd-docs-hint-${object.id}`}>{t('taskpanel.docs.add')}</Button><small className="wd-muted" id={`wd-docs-hint-${object.id}`}>{notYet}</small></div> : null}
      {addable ? <div className="wd-actions"><Button variant="secondary" icon="doc" onClick={() => openDetails({ kind: 'add-to-doc', projectId: project.id, from: { type: kind, id: object.id, title: object.title }, inDocs: docs.filter((doc) => doc.role === 'source').map((doc) => doc.id), inDocsComplete: relations.complete })}>{t('taskpanel.docs.add')}</Button></div> : null}
    </div>
  );
}

/** The one word for a task nobody owns (F-026 §7 Tasks): Create, the Board, the conversation's card and the panel say it alike. */

function WorkPanel({ item, context, detail, relations, reload, commands }: { item: OwnWork; context: Context; detail: WorkDetailProjection; relations: DetailRelations; reload: () => void; commands: PanelCommands }) {
  const t = useT('taskpanel');
  const { openDetails, labelPanel } = useShellActions();
  // A thread opened from here offers "‹ Task #1" back to this task.
  const label = t('taskpanel.panel.label', { number: taskNumber(item) });
  useEffect(() => { labelPanel(label); return () => labelPanel(null); }, [labelPanel, label]);
  // Your own agents (the shell's list, #904): the only agents the Owner field offers.
  const { me, agents: ownAgents, workspace } = useShellData();
  const hue = useAgentHue();
  // A task someone gave you leaves your Inbox once you open it (#1424 C).
  useGivenTaskOpened(me.user.id, item);
  // A task whose creation was undone (#238) stays as read-only history: no change, live or new-target control.
  const reverted = item.lifecycle?.state === 'creation_reverted' ? item.lifecycle : null;
  const writable = !reverted;
  const { busy, error } = commands.state;
  const { setBusy, setError, setBlocker, isCurrent } = commands;
  const blocker = commands.state.blocker ?? item.blocker ?? '';
  const [editingBlocker, setEditingBlocker] = useState(false);
  // Closing the blocker's field (Save or Cancel) gives focus back to its Edit, so the keyboard keeps its place.
  const editButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editingBlocker) editButton.current?.focus({ preventScroll: true });
    wasEditing.current = editingBlocker;
  }, [editingBlocker]);
  const owners = useAgentOwners(context.project);
  const decisions = linked(relations.links, item.id, 'decision');
  const docs = docsLinking(relations.links, item.id);
  // An open task is the most specific place to work together, and a fragment others can open.
  const liveAnchor = { projectId: item.projectId, context: { type: 'work' as const, id: item.id }, label: item.title };
  useRegisterLiveHere(reverted ? null : liveAnchor, reverted ? null : { ref: { type: 'work', id: item.id, version: item.version }, label: item.title, what: 'task' });

  // The same change of the same version retried after a lost response reuses its command UUID: it never
  // contributes the saved blocker to the task conversation twice. A different change gets a new one.
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const latest = useRef(item);
  useEffect(() => { latest.current = item; });
  const toast = useToast();
  async function change(command: Parameters<typeof updateWork>[1], base: Pick<OwnWork, 'id' | 'version'> = item, onConflict?: () => void, onSaved?: (stored: Awaited<ReturnType<typeof updateWork>>) => void): Promise<boolean> { // i18n-skip: generic type arguments, not text
    const key = JSON.stringify([base.id, base.version, command]);
    if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
    setBusy(true); setError('');
    try { const stored = await updateWork(base, command, attempt.current.id); attempt.current = null; if (isCurrent()) { onSaved?.(stored); reload(); } return true; }
    catch (cause) { if (!isCurrent()) return false; setError(readable(t, cause)); if (cause instanceof ApiError && cause.status === 409) { attempt.current = null; onConflict?.(); reload(); } return false; }
    finally { setBusy(false); }
  }
  // A title draft is based on the version shown when its editing began. A newer version that arrives live while the
  // field is open (someone else's change, which the field hides) is a conflict the person is told about, never silently
  // written over. After that conflict the latest version is shown, and trying again saves over it.
  const titleBase = useRef<number | null>(null);
  const blockerBase = useRef<number | null>(null);
  const outcomeBase = useRef<number | null>(null);
  // The version our own last save made: the panel shows the new words before it has read that version back, and the next edit starts from it.
  const savedVersion = useRef({ id: '', version: 0 });
  // Where an empty description's "+ Add a description" is drawn: with the other "Add" lines below the rows.
  const [descriptionSlot, setDescriptionSlot] = useState<HTMLElement | null>(null);
  const fieldEdits = useRef({ title: 0, blocker: 0, outcome: 0 });
  const rebase = useRef<{ title?: number; blocker?: number; outcome?: number }>({});
  useEffect(() => {
    for (const field of ['title', 'blocker', 'outcome'] as const) {
      const version = rebase.current[field];
      if (version !== undefined && item.version > version) {
        (field === 'title' ? titleBase : field === 'blocker' ? blockerBase : outcomeBase).current = item.version;
        delete rebase.current[field];
      }
    }
  }, [item.version]);
  async function saveField(field: 'title' | 'blocker' | 'outcome', value: string | null) {
    const base = field === 'title' ? titleBase : field === 'outcome' ? outcomeBase : blockerBase;
    const version = base.current ?? item.version;
    const edit = fieldEdits.current[field];
    const ok = await change({ [field]: value }, { id: item.id, version }, () => {
      // Rebase only to the snapshot visible when the conflict is reported. Later
      // live changes must still conflict with an explicit retry.
      base.current = latest.current.version;
      if (latest.current.version <= version) rebase.current[field] = version;
    }, (stored) => {
      if (field === 'outcome') savedVersion.current = { id: item.id, version: Math.max(savedVersion.current.id === item.id ? savedVersion.current.version : 0, stored.version) };
      delete rebase.current[field];
      if (fieldEdits.current[field] === edit) {
        base.current = null;
        if (field === 'blocker') { setBlocker(undefined); setEditingBlocker(false); }
      } else {
        // Text entered while the answer waited is a new draft after our own
        // stored change. Only that acknowledged version becomes its base.
        base.current = stored.version;
      }
    });
    return ok;
  }
  // The owners are one list (#1669): + adds one to the list the person sees, × takes one off it, each saved at once against the version shown.
  // A change that came in meanwhile is a conflict they are told about; the panel then shows the latest owners and the same press works on them.
  // After a remove, focus goes to the next chip's × (the + after the last one; the chip it was on is gone), so the keyboard keeps its place
  // in the row, and a screen reader hears what changed once ("Removed Jonas Berg").
  const ownersRow = useRef<HTMLElement>(null);
  const focusAfter = useRef<number | null>(null);
  const [ownersSaid, setOwnersSaid] = useState('');
  useEffect(() => {
    const at = focusAfter.current;
    if (at === null) return;
    focusAfter.current = null;
    const row = ownersRow.current;
    (row?.querySelectorAll<HTMLButtonElement>('.wd-owner__x')[at] ?? row?.querySelector<HTMLButtonElement>('.wd-add'))?.focus({ preventScroll: true }); // i18n-skip: generic type arguments, not text
  }, [item.version]);
  async function saveOwners(next: PrincipalRef[], said: string, removedAt?: number) {
    if (busy) return;
    // Set before the save: the saved version can arrive (live) before the save's own answer does.
    focusAfter.current = removedAt ?? null;
    if (!await change({ owners: next }, { id: item.id, version: item.version })) { focusAfter.current = null; return; }
    setOwnersSaid(said);
  }
  function addOwner(value: string) {
    const [kind, ...rest] = value.split(':');
    const option = addOptions.find((one) => one.value === value);
    if (kind === 'human' || kind === 'agent') void saveOwners(withOwner(item.owners, { kind, id: rest.join(':') }), option ? t('taskpanel.owners.added', { name: option.label }) : t('taskpanel.owners.addedUnnamed'));
  }
  /** The blocked task's Inbox Done (`POST /needs-you/blocked:<id>`), kept with the person's choice so it is in done today and Undo puts it back. */
  async function doneAsInbox(words: string, mascot?: 'wink') {
    if (busy) return;
    setBusy(true); setError('');
    const key = `blocked:${item.id}`;
    try {
      await resolveNeedsYou(key, { action: 'done' });
      announceInboxChange();
      toast({ message: words, ...(mascot ? { mascot } : {}), action: { label: t('taskpanel.action.undo'), key: 'Z', onClick: () => {
        void restoreNeedsYou(key).then(() => { announceInboxChange(); if (isCurrent()) reload(); }, (cause: unknown) => {
          toast({ message: cause instanceof ApiError && cause.message ? cause.message : t('taskpanel.toast.undoFailed'), tone: 'danger' });
        });
      } } });
      if (isCurrent()) reload();
    }
    catch (cause) { if (isCurrent()) { setError(readable(t, cause)); if (cause instanceof ApiError && (cause.status === 409 || cause.status === 404)) reload(); } }
    finally { setBusy(false); }
  }
  // One tap or a key changes the state at once, and the toast takes it back (S9).
  async function setState(next: WorkStatus) {
    if (!writable || busy || next === item.status) return;
    // Done on your own blocked task is the Inbox item's Done (sweep-34 C9: the same action gives the same result wherever it is taken).
    if (next === 'done' && item.status === 'blocked' && personOwns(item.owners, me.user.id)) { await doneAsInbox(stateWords(item, 'done'), 'wink'); return; }
    // Undo restores what this change replaced: leaving "blocked" clears its reason, so the reason goes back too.
    const before = { status: item.status, blocker: item.status === 'blocked' ? item.blocker : null, waitingFor: item.status === 'blocked' ? item.waitingFor : null,
      waitingOn: item.status === 'blocked' ? item.waitingOn : null, dropped: item.status === 'done' && item.dropped, cameOfIt: item.status === 'done' ? item.cameOfIt : null };
    if (await change({ status: next })) {
      // The one wink (F-026 §3) on a task closed: the words carry it without the face.
      const mascot = next === 'done' ? 'wink' as const : undefined;
      // A put-back blocker is not said again in the task's conversation (restore).
      // Leaving Done clears "dropped" and its line the same way, and they go back too (#868).
      const restore = before.status === 'blocked' && (before.blocker || before.waitingFor || before.waitingOn)
        ? { status: before.status, ...(before.blocker ? { blocker: before.blocker } : {}), ...(before.waitingFor ? { waitingFor: { kind: 'human' as const, id: before.waitingFor.id } } : {}),
          ...(before.waitingOn ? { waitingOn: { kind: before.waitingOn.kind, id: before.waitingOn.id } } : {}), restore: true as const }
        : before.status === 'done' && (before.dropped || before.cameOfIt)
          ? { status: before.status, ...(before.dropped ? { dropped: true } : {}), ...(before.cameOfIt ? { cameOfIt: before.cameOfIt } : {}), restore: true as const }
          : { status: before.status, restore: true as const };
      // Closing says it in the words of the wink (#N done); the other states keep their status label, in the board's words.
      // Z takes it back from the panel too, as on the board (#763 C2).
      toast({ message: stateWords(item, next), mascot, action: { label: t('taskpanel.action.undo'), key: 'Z', onClick: () => { void change(restore, latest.current); } } });
    }
  }
  useStateKeys(writable, (status) => void setState(status));
  // The labels (#1694): a tick in the picker is saved at once and the next one after it, each on the version the one before made, so a quick
  // second tick is never a conflict with the person's own first. What was chosen shows until the task has been read again.
  const [labelsShown, setLabelsShown] = useState<{ labels: TaskLabel[]; version: number } | null>(null);
  const labels = labelsShown && item.version < labelsShown.version ? labelsShown.labels : item.labels;
  const labelSaves = useRef<{ chain: Promise<void>; version: number; pending: number }>({ chain: Promise.resolve(), version: 0, pending: 0 });
  function saveLabels(next: TaskLabel[]) {
    setLabelsShown({ labels: next, version: Number.POSITIVE_INFINITY });
    const saves = labelSaves.current;
    saves.pending++;
    saves.chain = saves.chain.then(async () => {
      const base = { id: item.id, version: Math.max(latest.current.version, saves.version) };
      try {
        const stored = await updateWork(base, { labelIds: next.map((label) => label.id) }, crypto.randomUUID());
        saves.version = stored.version;
        if (--saves.pending === 0 && isCurrent()) { setLabelsShown({ labels: stored.labels, version: stored.version }); reload(); }
      } catch (cause) {
        saves.pending--;
        if (!isCurrent()) return;
        setError(readable(t, cause));
        if (saves.pending === 0) { setLabelsShown(null); reload(); }
      }
    });
  }
  // The label says "(you)"; the face is drawn from the name alone, never from that label (#763 H11-9: "M(").
  // A guest is marked as in every list of people (#1424): "Gia Mlyn · Guest".
  const people = context.spacePeople.length ? context.spacePeople.map((member) => ({ value: `human:${member.userId}`, name: member.name, label: personLabel(member, me.user.id) }))
    : [{ value: `human:${me.user.id}`, name: me.user.name, label: youLabel(me.user.name, true) }];
  for (const owner of item.owners)
    if (owner.kind === 'human' && !people.some((person) => person.value === `human:${owner.id}`)) people.push({ value: `human:${owner.id}`, name: owner.name, label: owner.name });
  const waitingPeople = people.map((person) => ({ ...person, id: person.value.slice('human:'.length) }));
  if (item.waitingFor && !waitingPeople.some((person) => person.id === item.waitingFor!.id)) waitingPeople.push({ value: `human:${item.waitingFor.id}`, id: item.waitingFor.id, name: item.waitingFor.name, label: item.waitingFor.name });
  // F-029 (#614): a workspace whose AI is off offers no agent as an owner. #904: only your own agents are offered; a task another
  // person's agent holds keeps showing it among the owners, without it being a choice.
  const aiOff = useSpaceAi(context.project.id).blocked;
  const agents = aiOff ? [] : ownAgents.map((agent) => ({ value: `agent:${agent.id}`, label: t('taskpanel.owners.agentLabel', { name: agent.name }) }));
  // "Add an owner" lists the people of the space and then your agents who are not owners yet (#1669).
  const owned = new Set(item.owners.map((owner) => `${owner.kind}:${owner.id}`));
  const addOptions = [
    ...people.filter((person) => !owned.has(person.value)).map(({ name, ...person }) => ({ ...person, group: t('taskpanel.owners.people'), icon: <Avatar name={name} id={humanId(person.value)} size="sm" /> })),
    ...agents.filter((agent) => !owned.has(agent.value)).map((agent) => ({ ...agent, group: t('taskpanel.owners.yourAgents'), icon: <Kreska size={16} hue={hue(agent.value.slice('agent:'.length))} /> })),
  ];
  // Each owner is its face and first name, "Ada (you)" (#1669); an agent is "Ada's Planner" for every reader, as on the card, the List row and
  // the discussion (L1414–1416, L277).
  const ownerFace = (owner: OwnWork['owners'][number]) => owner.kind === 'agent'
    ? <AgentIdentity name={owner.name} owner={agentAuthorOwner(owner, owners)} icon={16} hue={hue(owner)} />
    : <><Avatar name={owner.name} id={owner.id} size="sm" tone={owner.id === me.user.id ? 'me' : 'neutral'} /><span>{ownerShortName(owner, item.owners, me.user.id)}</span></>;
  // What it can wait for (#868): a person, a decision still to make or another task, one thing. The last two are read only while the blocker is edited.
  const choosingWait = editingBlocker && writable;
  const decisionChoices = useWorkChoices(me.user.id, context.project.id, choosingWait ? { purpose: 'choices', choice: 'doc_refs', kind: 'decision' } : null, choosingWait);
  const taskChoices = useWorkChoices(me.user.id, context.project.id, choosingWait ? { purpose: 'choices', choice: 'open_work' } : null, choosingWait);
  const waitingValue = item.waitingFor ? `human:${item.waitingFor.id}` : item.waitingOn ? `${item.waitingOn.kind}:${item.waitingOn.id}` : '';
  const waitOptions = [
    ...(decisionChoices.page?.items ?? []).flatMap((row) => row.kind === 'decision' && row.status === 'proposed' ? [{ value: `decision:${row.id}`, label: row.title, group: t('taskpanel.waiting.decisions') }] : []),
    ...(taskChoices.page?.items ?? []).flatMap((row) => row.kind === 'work' && row.id !== item.id ? [{ value: `task:${row.id}`, label: `${taskNumber(row)} ${row.title}`, group: t('taskpanel.waiting.tasks') }] : []),
  ];
  if (item.waitingOn && !waitOptions.some((option) => option.value === waitingValue))
    waitOptions.push({ value: waitingValue, label: item.waitingOn.kind === 'task' ? `${taskNumber(item.waitingOn)} ${item.waitingOn.title}` : item.waitingOn.title, group: item.waitingOn.kind === 'task' ? t('taskpanel.waiting.tasks') : t('taskpanel.waiting.decisions') });
  const waitingOptions = [{ value: '', label: t('taskpanel.waiting.noOne') }, ...waitingPeople.map((person) => ({ value: `human:${person.id}`, label: person.label, group: t('taskpanel.owners.people') })), ...waitOptions];
  const waitingName = item.waitingFor?.name ?? (item.waitingOn ? waitingPhrase(item.waitingOn) : t('taskpanel.waiting.noOne'));
  function chooseWait(value: string) {
    const [kind, ...rest] = value.split(':');
    const id = rest.join(':');
    // The pick is saved at once; the reason being written is then based on that saved version, so its Save is never a conflict with the
    // person's own pick (personas-30: "Someone changed this a moment ago…").
    void change(!value ? { waitingFor: null, waitingOn: null } : kind === 'human' ? { waitingFor: { kind: 'human', id } } : { waitingOn: { kind: kind as 'decision' | 'task', id } },
      item, undefined, (stored) => { if (blockerBase.current !== null) blockerBase.current = stored.version; });
  }
  // The person a blocked task waits for says they are done, and it goes back to Doing by itself (#868). Reading the space is enough.
  // It is the Inbox item's Done, through the same call (persona round 10: one action, one result, wherever it is taken): "#4 can continue"
  // with Undo (Z), the item in done today, and Undo or Put back make the task Blocked again for this person with its reason.
  const waitedOnMe = item.status === 'blocked' && item.waitingFor?.id === me.user.id;
  // A task of your own that waits for you is finished by its Done, as in the Inbox.
  const waitingDone = () => doneAsInbox(personOwns(item.owners, me.user.id) ? stateWords(item, 'done') : t('taskpanel.waiting.canContinue', { number: taskNumber(item) }));
  const finished = isFinished(item);
  const composer = useComposerDraft(me.user.id, context.project.id, `task:${item.id}`);
  const activity = useTaskActivity({ item, links: relations.links, project: context.project, members: context.members, me: { id: me.user.id, name: me.user.name }, revision: detail.observedAt });
  const composerId = useId();
  // Empty sections are hidden (#868): a task without a source has no "From" row. While the relationships have more pages
  // than the one shown, the row stays, so paging never adds or takes rows away.
  const cameFrom = relations.links.some((link) => link.from.type === 'work' && link.from.id === item.id && link.role === 'source') || !!item.planIntent || !relations.complete;
  // On the phone's sheet and a short panel it opens at its top, with a blocked task's "Waiting for" card whole (round 14 look-a A3).
  const scrollRef = useRef<HTMLDivElement>(null);
  usePanelOpening(scrollRef, item.id, '.wd-blocker');
  useNewestOnWrite(scrollRef);

  return (
    <div className="details wd wd--task" data-detail-kind="work" data-detail-id={item.id} data-version={item.version}>
      <PanelGlyph><StatusGlyph status={item.status} size={14} /></PanelGlyph>
      <div className="wd__scroll" ref={scrollRef}>
        {/* "#4 · Rain barrel monitor" above the title, as drawn (§7 Tasks): the task's number and the space it belongs to (#1364). */}
        <p className="wd__ref"><span className="ui-task-number">{taskNumber(item)}</span><span aria-hidden="true"> ·</span><span className="ui-vh">{' '}{t('taskpanel.panel.in')}</span>{' '}{context.project.name}</p>
        <TitleField title={item.title} editable={writable} onEdit={() => { titleBase.current = item.version; }}
          onDraftChange={() => { fieldEdits.current.title++; }} onSave={(title) => saveField('title', title)} />
        <DescriptionField value={item.outcome} editable={writable} addSlot={descriptionSlot} people={context.spacePeople.map((member) => ({ kind: 'human' as const, name: member.name }))}
          onEdit={() => { outcomeBase.current = Math.max(item.version, savedVersion.current.id === item.id ? savedVersion.current.version : 0); }} onDraftChange={() => { fieldEdits.current.outcome++; }} onSave={(text) => saveField('outcome', text)} />
        {item.status === 'blocked' ? (
          <section className="wd-blocker" aria-label={t('taskpanel.blocker.label')}>
            {/* Status already says Blocked: the card is what it waits for, then Edit and Unblock (or Done) under the words (round 14 look-b P8).
                It stands under the title, as a decision's answer stands under its reason, so a phone's half sheet shows what the task is and what
                it waits for without scrolling the title away (round 15 look-1 P2-1, look-3 F2). */}
            <div className="wd-blocker__head">
              <p className="wd-blocker__text">
                {item.waitingFor ? <><Rich area="taskpanel" k="taskpanel.blocker.waitingFor" values={{ name: named(item.waitingFor, me.user.id) }} components={[<b />]} />{item.blocker ? ` · ${item.blocker}` : ''}</>
                  : item.waitingOn ? <><Rich area="taskpanel" k="taskpanel.blocker.waitingForLink" values={{ name: item.waitingOn.kind === 'task' ? `${taskNumber(item.waitingOn)} ${item.waitingOn.title}` : waitingPhrase(item.waitingOn) }}
                    components={[<button type="button" className="wd-inline" onClick={() => openDetails({ kind: item.waitingOn!.kind === 'decision' ? 'decision' : 'work', id: item.waitingOn!.id, projectId: item.projectId }, { back: 'push' })} />, <b />]} />{item.blocker ? ` · ${item.blocker}` : ''}</>
                    : blockedLine(item, me.user.id)}
              </p>
              {(writable || waitedOnMe) && !editingBlocker ? <div className="wd-blocker__acts">
                {writable ? <Button ref={editButton} variant="quiet" size="sm" disabled={busy} onClick={() => { blockerBase.current ??= item.version; setEditingBlocker(true); }}>{t('taskpanel.action.edit')}</Button> : null}
                {waitedOnMe ? <Button variant="secondary" size="sm" className="wd-blocker__resolve" disabled={busy} onClick={() => void waitingDone()}>{t('taskpanel.action.done')}</Button>
                  : <Button variant="quiet" size="sm" className="wd-blocker__resolve" disabled={busy} onClick={() => {
                    // The button goes with the blocker: focus goes to Status, which says what changed and where Z puts it back (F-026 §4).
                    void setState('in_progress').then(() => requestAnimationFrame(() => document.querySelector<HTMLElement>('#details [data-field="status"] .wd-state')?.focus({ preventScroll: true })));
                  }}>{t('taskpanel.action.unblock')}</Button>}
              </div> : null}
            </div>
            {writable && editingBlocker ? (
              <form className="wd-blocker-form" onSubmit={(event) => { event.preventDefault(); void saveField('blocker', blocker.trim() || null); }}>
                {/* One field (#1438 point 12): the reason as words, or a person, a decision or a task picked from its list. */}
                <WaitingField choices={waitingOptions.filter((option) => option.value !== '')} choice={waitingValue} choiceLabel={waitingName} text={blocker} pickDisabled={busy} autoFocus={writeNow} maxLength={2000}
                  onChoice={chooseWait} onText={(value) => { fieldEdits.current.blocker++; blockerBase.current ??= item.version; setBlocker(value); }} />
                {commands.state.blocker !== undefined && item.blocker !== blocker ? <p className="wd-muted">{t('taskpanel.blocker.now', { reason: item.blocker || t('taskpanel.blocker.noReason') })}</p> : null}
                <div className="wd-blocker__form-acts">
                  <Button variant="secondary" size="sm" onClick={() => { blockerBase.current = null; setBlocker(undefined); setEditingBlocker(false); }}>{t('taskpanel.action.cancel')}</Button>
                  <Button type="submit" variant="secondary" size="sm" busy={busy} disabled={blocker.trim() === (item.blocker ?? '')}>{t('taskpanel.action.save')}</Button>
                </div>
              </form>
            ) : null}
          </section>
        ) : null}

        <dl className="wd-rows">
          <div className="wd-row">
            <dt>{t(TASK_ROWS.status)}</dt>
            <dd data-field="status">{writable ? <StatusControl status={item.status} dropped={item.dropped} disabled={busy} onChoose={(status) => void setState(status)} /> : <span className="wd-value"><StatusGlyph status={item.status} size={16} /><span>{reverted ? t('taskpanel.status.undoneHistory') : statusPhrase(item)}</span></span>}</dd>
          </div>
          <div className="wd-row">
            <dt id={`${item.id}-owners`}>{t(TASK_ROWS.owners)}</dt>
            <dd ref={ownersRow} className="wd-owners">
              {item.owners.length ? (
                <ul className="wd-owners__list" aria-labelledby={`${item.id}-owners`}>
                  {item.owners.map((owner, index) => (
                    <li key={`${owner.kind}:${owner.id}`} className="wd-owner">
                      {ownerFace(owner)}
                      {/* While a change saves the × keeps its focus (aria-disabled), as the property menus do. */}
                      {writable ? <button type="button" className="wd-owner__x" aria-label={t('taskpanel.owners.removeLabel', { name: named(owner, me.user.id) })} aria-disabled={busy || undefined}
                        onClick={() => void saveOwners(withoutOwner(item.owners, owner), t('taskpanel.owners.removed', { name: named(owner, me.user.id) }), index)}><Icon name="x" size={12} /></button> : null}
                    </li>
                  ))}
                </ul>
              ) : <span className="wd-value"><Icon name="person" size={16} /><span className="wd-muted">{noOwnerWord()}</span></span>}
              {writable && addOptions.length ? <PropertyMenu label={t('taskpanel.owners.add')} adds value="" options={addOptions} disabled={busy} onChoose={addOwner} /> : null}
              <span className="wd-owners__said" role="status">{ownersSaid}</span>
            </dd>
          </div>
          <div className="wd-row">
            <dt>{t(TASK_ROWS.priority)}</dt>
            <dd>{writable ? <PriorityControl priority={item.priority} disabled={busy} onChoose={(priority) => void change({ priority })} />
              : <span className="wd-value"><PriorityMark priority={item.priority} dash /><span>{t(PRIORITY_KEY[item.priority])}</span></span>}</dd>
          </div>
          <div className="wd-row">
            <dt id={`${item.id}-labels`}>{t(TASK_ROWS.labels)}</dt>
            <dd className="wd-labels" aria-labelledby={`${item.id}-labels`}>
              <LabelPills labels={labels} size="panel" />
              {writable ? <LabelPicker projectId={item.projectId} selected={labels} onChange={saveLabels} canCreate={workspace?.role !== 'guest'} label={t('taskpanel.label.add')} className="wd-add"><Icon name="plus" size={14} /></LabelPicker>
                : labels.length ? null : <span className="wd-muted">{t('taskpanel.row.noLabels')}</span>}
            </dd>
          </div>
          {cameFrom ? <div className="wd-row">
            <dt>{t(TASK_ROWS.from)}</dt>
            <dd className="wd-from"><CameFrom item={item} links={relations.links} project={context.project} empty={emptyLinks(t, relations, '')} /></dd>
          </div> : null}
          {item.parent ? <div className="wd-row">
            <dt>{t('taskpanel.row.partOf')}</dt>
            <dd><PartOf item={item} parent={item.parent} writable={writable} busy={busy} projectId={context.project.id}
              onChoose={(parentId) => void change({ parentId })} open={(id) => openDetails({ kind: 'work', id, projectId: item.projectId }, { back: 'push' })} /></dd>
          </div> : null}
          {writable || item.dueOn ? <div className="wd-row">
            <dt>{t(TASK_ROWS.due)}</dt>
            <dd><DueField value={item.dueOn} editable={writable} finished={finished} disabled={busy} onSave={(day) => change({ dueOn: day })}
              repeat={item.repeat} number={item.number} onRepeat={(rule) => change({ repeat: rule })} /></dd>
          </div> : null}
          {!reverted ? <div className="wd-row">
            <dt>{t(TASK_ROWS.remind)}</dt>
            <dd><ReminderField key={item.id} workId={item.id} dueOn={item.dueOn} disabled={busy} onFail={(cause) => setError(readable(t, cause))} /></dd>
          </div> : null}
          <TaskPeople workId={item.id} revision={`${detail.observedAt}:${activity.lines.length}`} />
        </dl>
        {reverted ? <p className="wd-muted wd-history" data-task-lifecycle="creation_reverted">{t('taskpanel.undone.line', { name: named(reverted.revertedBy, me.user.id), today: shortDate(reverted.revertedAt) === 'today' ? 'yes' : 'no', date: shortDate(reverted.revertedAt) })}</p> : null}
        {error ? <p className="wd-error" role="alert">{error}</p> : null}

        {/* At Done, one optional line (#868). It sits below the actions, so no control above it moves when a task is finished (Spokój rule 7). */}
        {finished && !reverted && (writable || item.cameOfIt) ? <dl className="wd-rows wd-rows--after">
          <div className="wd-row">
            <dt>{t('taskpanel.row.cameOfIt')}</dt>
            <dd><CameOfIt line={item.cameOfIt} dropped={item.dropped} editable={writable} disabled={busy} onSaveLine={(line) => change({ cameOfIt: line })} onDropped={(dropped) => void change({ dropped })} /></dd>
          </div>
        </dl> : null}
        <ReadyToClose item={item} writable={writable} busy={busy} done={() => void setState('done')} />
        {!reverted && !finished ? <LiveEntry variant="inline" anchor={liveAnchor} /> : null}

        {item.creationUndo?.reason === 'eligible' && writable ? <UndoCreation key={`${me.user.id}:${item.id}:${item.version}`} item={item} userId={me.user.id} reload={reload} isCurrent={isCurrent} /> : null}

        <Checklist key={item.id} taskId={item.id} version={item.version} items={item.checklist} writable={writable} me={{ kind: 'human', id: me.user.id, name: me.user.name }}
          ticker={(by) => by.kind === 'agent' ? <AgentIdentity icon={false} name={by.name} owner={agentAuthorOwner(by, owners)} />
            : by.id === me.user.id ? t('taskpanel.you') : ownerShortName(by, item.owners, me.user.id)}
          reload={reload} onFail={(cause) => setError(readable(t, cause))} />

        {item.prerequisites.length ? <Prerequisites item={item} openDetails={(view) => openDetails(view, { back: 'push' })} /> : null}
        <div ref={setDescriptionSlot} className="wd-adddesc-slot" />
        <Subtasks item={item} writable={writable} busy={busy} reload={reload} openDetails={(view) => openDetails(view, { back: 'push' })} onPartOf={(parentId) => void change({ parentId })} />

        <TaskPullRequests item={item} project={context.project} writable={writable} reload={reload} />

        <RelationPages relations={relations} />

        {decisions.length ? (
          <section className="details__sec" aria-labelledby="wd-decisions">
            <h4 id="wd-decisions">{t('taskpanel.section.decisions')}</h4>
            <Linked items={decisions.map((entry) => ({ key: entry.link.id, label: entry.title, open: () => openDetails({ kind: 'decision', id: entry.id, projectId: context.project.id }, { back: 'push' }) }))} />
          </section>
        ) : null}
        <OtherRelationships object={item} relations={relations} project={context.project} />
        {docs.length ? <InDocs object={item} project={context.project} relations={relations} /> : null}

        <ActivityTimeline state={activity} composer={composer} item={item} project={context.project} me={{ id: me.user.id, name: me.user.name }} writable={writable} composerId={composerId} />
      </div>
      {/* The "↓ N new" band of the discussion stands here, under the scroll (TaskActivity). */}
      <div className="wd__below" />
      <div className="wd__foot" data-version={item.version}>
        <TaskComposer state={activity} composer={composer} meId={me.user.id} writable={writable} readOnly={!!reverted} id={composerId} />
      </div>
    </div>
  );
}

/**
 * The one optional line at Done, "what came of it" (#868), edited where it is read, and whether the task was dropped, not finished.
 * Enter or leaving the field saves, Esc puts the old line back, and the line is also written in the task's discussion once.
 */
function CameOfIt({ line, dropped, editable, disabled, onSaveLine, onDropped }: { line: string | null; dropped: boolean; editable: boolean; disabled?: boolean; onSaveLine: (line: string | null) => Promise<boolean>; onDropped: (dropped: boolean) => void }) {
  const t = useT('taskpanel');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const tried = useRef<string | null>(null);
  useLayoutEffect(() => { if (editing) field.current?.focus({ preventScroll: true }); }, [editing]);
  const leave = () => { setEditing(false); tried.current = null; requestAnimationFrame(() => opener.current?.focus({ preventScroll: true })); };
  async function save(fromBlur: boolean) {
    const next = draft.trim();
    if (next === (line ?? '')) { leave(); return; }
    // Leaving the field after a failed attempt does not send the same line again by itself.
    if (fromBlur && tried.current === next) return;
    tried.current = next;
    if (await onSaveLine(next || null)) leave();
  }
  if (!editable) return <span className="wd-value">{line}</span>;
  return (
    <div className="wd-came">
      {editing ? (
        <input ref={field} type="text" className="wd-came__field" aria-label={t('taskpanel.row.cameOfIt')} maxLength={500} value={draft} placeholder={t('taskpanel.came.placeholder')} disabled={disabled}
          onChange={(event) => setDraft(event.target.value.replace(/\n/g, ' '))} onBlur={() => void save(true)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void save(false); }
            else if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); leave(); }
          }} />
      ) : (
        <button ref={opener} type="button" className="wd-state wd-came__text" disabled={disabled} aria-label={line ? t('taskpanel.came.edit', { line }) : t('taskpanel.came.addLabel')}
          onClick={() => { setDraft(line ?? ''); setEditing(true); }}><span className={line ? undefined : 'wd-muted'}>{line ?? t('taskpanel.came.add')}</span></button>
      )}
      <label className="wd-came__dropped"><input type="checkbox" checked={dropped} disabled={disabled} onChange={(event) => onDropped(event.target.checked)} /><span>{t('taskpanel.came.dropped')}</span></label>
    </div>
  );
}

/**
 * "Undo task creation" (#238): only for a server-derived eligible task. One command identity per intended Undo
 * survives a remount and a lost response, so a retry returns the same receipt instead of a second notice.
 */
function UndoCreation({ item, userId, reload, isCurrent }: { item: OwnWork; userId: string; reload: () => void; isCurrent: () => boolean }) {
  const t = useT('taskpanel');
  const identityKey = `flux:creation-undo:${userId}:${item.projectId}:${item.id}:${item.version}`;
  const attempt = useRef<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => pending.current?.abort(), []);
  async function undo() {
    if (busy || !isCurrent()) return;
    if (!attempt.current) {
      try { attempt.current = sessionStorage.getItem(identityKey); } catch { /* An in-memory retry still works. */ }
      attempt.current ??= crypto.randomUUID();
      try { sessionStorage.setItem(identityKey, attempt.current); } catch { /* Storage may be disabled. */ }
    }
    const controller = new AbortController(); pending.current = controller;
    setBusy(true); setError('');
    try {
      await undoTaskCreation(item, attempt.current, controller.signal);
      try { sessionStorage.removeItem(identityKey); } catch { /* No persisted retry to remove. */ }
      if (!controller.signal.aborted && isCurrent()) reload();
    } catch (cause) {
      if (!controller.signal.aborted && isCurrent()) setError(cause instanceof ApiError && cause.status === 409
        ? t('taskpanel.undo.changed') : readable(t, cause));
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <section className="details__sec wd-undo" aria-label={t('taskpanel.undo.label')}>
    <Button variant="secondary" busy={busy} disabled={busy} onClick={() => void undo()}>{t('taskpanel.undo.label')}</Button>
    <p className="wd-muted">{t('taskpanel.undo.note')}</p>
    {error ? <p className="wd-error" role="alert">{error} <button type="button" className="wd-inline" onClick={reload}>{t('taskpanel.undo.refresh')}</button></p> : null}
  </section>;
}

/** Where the task came from, as one value: its sources, or the plan revision that made it. */
function CameFrom({ item, links, project, empty }: { item: OwnWork; links: ObjectLink[]; project: Project; empty: string }) {
  const has = links.some((link) => link.from.id === item.id && link.role === 'source');
  return (
    <>
      <Sources links={links} id={item.id} project={project} of={taskNumber(item)} />
      {item.planIntent ? (
        <p className="wd-plan"><Rich area="taskpanel" k="taskpanel.plan.from" values={{ version: item.planIntent.version, key: item.planIntent.intentKey }}
          components={[<RefLink className="wd-inline" to={`/materials/${item.planIntent.materialId}/versions/${item.planIntent.version}`} />, <code />]} /></p>
      ) : null}
      {!has && !item.planIntent ? <span className="wd-muted">{empty}</span> : null}
    </>
  );
}

/** What this task waits for: each direct prerequisite with its state in words, never colour alone. */
function Prerequisites({ item, openDetails }: { item: OwnWork; openDetails: ReturnType<typeof useShellActions>['openDetails'] }) {
  const t = useT('taskpanel');
  const waiting = item.prerequisites.filter((prerequisite) => !prerequisite.met).length;
  // What still blocks it comes first.
  const ordered = [...item.prerequisites].sort((a, b) => Number(a.met) - Number(b.met) || a.title.localeCompare(b.title));
  return (
    <section className="details__sec" aria-labelledby={`wd-waits-${item.id}`}>
      <h4 id={`wd-waits-${item.id}`}>{t('taskpanel.prereq.title')}</h4>
      <p className={waiting ? 'wd-waiting' : 'wd-muted'} role="status">
        {waiting ? t('taskpanel.prereq.waiting', { waiting, total: item.prerequisites.length }) : t('taskpanel.prereq.allDone')}
      </p>
      <ul className="wd-links">
        {ordered.map((prerequisite) => (
          <li key={prerequisite.id}>
            <button type="button" className="wd-link" onClick={() => openDetails({ kind: 'work', id: prerequisite.id, projectId: item.projectId })}>
              <StatusGlyph status={prerequisite.status} size={14} />
              <span>{prerequisite.title}</span>
              <small>{STATUS_LABEL[prerequisite.status]}{prerequisite.met ? null : <> · {t('taskpanel.prereq.stateWaiting')}</>}</small>
              <Icon name="chevron-right" size={14} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The tasks that are part of this one (#841, C-81): how many are done, and who has each. The parent does not wait for them. A person adds
 * one under the list: a title and Enter makes it, in the same space, and the field stays for the next. One level: a subtask offers none.
 */
function Subtasks({ item, writable, busy, reload, openDetails, onPartOf }: { item: OwnWork; writable: boolean; busy: boolean; reload: () => void; openDetails: ReturnType<typeof useShellActions>['openDetails']; onPartOf: (parentId: string) => void }) {
  const subtasks = item.subtasks ?? [];
  const meId = useShellData().me.user.id;
  const t = useT('taskpanel');
  const done = subtasks.filter((subtask) => subtask.status === 'done').length;
  const addable = writable && !item.parent;
  if (!subtasks.length && !addable) return null;
  return (
    <section className="details__sec wd-subtasks" aria-labelledby={subtasks.length ? `wd-subtasks-${item.id}` : undefined} aria-label={subtasks.length ? undefined : t('taskpanel.subtasks.label')} data-subtasks="">
      {subtasks.length ? <h4 id={`wd-subtasks-${item.id}`}>{t('taskpanel.subtasks.title', { done, total: subtasks.length })}</h4> : null}
      {subtasks.length ? (
        <ul className="wd-links">
          {subtasks.map((subtask) => (
            <li key={subtask.id}>
              <button type="button" className="wd-link" onClick={() => openDetails({ kind: 'work', id: subtask.id, projectId: item.projectId })}>
                <StatusGlyph status={subtask.status} size={14} />
                <span>{subtask.title}</span>
                <small>{STATUS_LABEL[subtask.status]}{subtask.owners.length ? ` · ${ownerNames(subtask.owners, meId)}` : ''}</small>
                <Icon name="chevron-right" size={14} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {addable ? <AddSubtask item={item} reload={reload} /> : null}
      {addable && !subtasks.length ? <PartOfLine item={item} busy={busy} onChoose={onPartOf} /> : null}
    </section>
  );
}

/**
 * "+ Part of a task…" (C-81, C-89): a task of its own that has no subtasks has one more quiet line, which opens the same task menu as a subtask's
 * "Part of" row and makes this task a subtask of the one chosen. The tasks offered are read when the menu opens; the server refuses what makes no sense.
 */
function PartOfLine({ item, busy, onChoose }: { item: OwnWork; busy: boolean; onChoose: (parentId: string) => void }) {
  const t = useT('taskpanel');
  const { me } = useShellData();
  const [choosing, setChoosing] = useState(false);
  const choices = useWorkChoices(me.user.id, item.projectId, choosing ? { purpose: 'choices', choice: 'open_work' } : null, choosing);
  const tasks = (choices.page?.items ?? []).flatMap((row) => row.kind === 'work' && row.id !== item.id ? [{ value: row.id, label: `${taskNumber(row)} ${row.title}`, group: t('taskpanel.waiting.tasks') }] : []);
  const options = tasks.length ? tasks : [{ value: '', label: choices.page ? t('taskpanel.partOf.noOther') : t('taskpanel.partOf.loading') }];
  return (
    <div className="wd-actions wd-addsub">
      <PropertyMenu label={t('taskpanel.partOf.label')} line value="" options={options} disabled={busy} onOpen={() => setChoosing(true)} onClose={() => setChoosing(false)}
        onChoose={(value) => { setChoosing(false); if (value) onChoose(value); }}>{t('taskpanel.partOf.line')}</PropertyMenu>
    </div>
  );
}

/** "Add a subtask": a line that opens a field; Enter makes the subtask and the field stays for the next one, Esc closes it (C-81). */
function AddSubtask({ item, reload }: { item: OwnWork; reload: () => void }) {
  const t = useT('taskpanel');
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const attempt = useRef<{ title: string; key: string } | null>(null);
  const created = useCreatedToast(reload);
  const id = useId();
  const text = title.trim();
  async function submit() {
    if (!text || inFlight.current) return;
    inFlight.current = true;
    // A retry of the same title after a lost response reuses its identity, so one subtask is made, never two.
    const key = attempt.current?.title === text ? attempt.current.key : crypto.randomUUID();
    attempt.current = { title: text, key };
    setBusy(true); setError('');
    try {
      const made = await createWork(item.projectId, { title: text, parentId: item.id }, key);
      attempt.current = null;
      setTitle('');
      created(made);
      reload();
    } catch (cause) { setError(readable(t, cause)); }
    finally { inFlight.current = false; setBusy(false); requestAnimationFrame(() => field.current?.focus({ preventScroll: true })); }
  }
  const close = () => { setOpen(false); setTitle(''); setError(''); requestAnimationFrame(() => opener.current?.focus({ preventScroll: true })); };
  if (!open) return <div className="wd-actions wd-addsub"><Button ref={opener} variant="quiet" icon="plus" onClick={() => setOpen(true)}>{t('taskpanel.subtasks.add')}</Button></div>;
  return (
    <form className="wd-addsub__form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label className="ui-vh" htmlFor={id}>{t('taskpanel.subtasks.newTitle')}</label>
      <input ref={field} id={id} type="text" className="wd-addsub__field" maxLength={WORK_LIMITS.title} value={title} readOnly={busy} autoFocus={writeNow} enterKeyHint="done" autoComplete="off"
        placeholder={t('taskpanel.subtasks.placeholder')} aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => { setTitle(event.target.value.replace(/\n/g, ' ')); setError(''); }}
        onKeyDown={(event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); } }} />
      <Button variant="quiet" size="sm" onClick={close}>{t('taskpanel.action.done')}</Button>
      {error ? <p className="wd-error" id={`${id}-error`} role="alert">{error}</p> : null}
    </form>
  );
}

/**
 * "Part of" on a subtask (C-81): the task above it, which opens; for whoever may change it, the choice of another task, or none (it is a task of its
 * own again). The tasks offered are read only when the menu is opened, as the waiting-for choices are; the server refuses what makes no sense.
 */
function PartOf({ item, parent, writable, busy, projectId, onChoose, open }: { item: OwnWork; parent: NonNullable<OwnWork['parent']>; writable: boolean; busy: boolean; projectId: string; onChoose: (parentId: string | null) => void; open: (id: string) => void }) {
  const t = useT('taskpanel');
  const { me } = useShellData();
  const [choosing, setChoosing] = useState(false);
  const choices = useWorkChoices(me.user.id, projectId, choosing ? { purpose: 'choices', choice: 'open_work' } : null, choosing);
  const label = `${taskNumber(parent)} ${parent.title}`;
  const view = <><StatusGlyph status={parent.status} size={14} /><span className="wd-partof__t"><span className="ui-task-number">{taskNumber(parent)}</span> {parent.title}</span></>;
  if (!writable) return <button type="button" className="wd-state wd-partof" aria-label={t('taskpanel.partOf.openLabel', { task: label })} onClick={() => open(parent.id)}>{view}</button>;
  const tasks = (choices.page?.items ?? []).flatMap((row) => row.kind === 'work' && row.id !== item.id && row.id !== parent.id ? [{ value: row.id, label: `${taskNumber(row)} ${row.title}`, group: t('taskpanel.waiting.tasks') }] : []);
  const options = [
    { value: 'open', icon: <Icon name="chevron-right" size={16} />, label: t('taskpanel.partOf.open', { number: taskNumber(parent) }) },
    { value: 'none', label: t('taskpanel.partOf.none') },
    ...tasks,
  ];
  return (
    <PropertyMenu label={t('taskpanel.row.partOf')} value="" options={options} disabled={busy} onOpen={() => setChoosing(true)} onClose={() => setChoosing(false)}
      onChoose={(value) => { setChoosing(false); if (value === 'open') open(parent.id); else onChoose(value === 'none' ? null : value); }}>{view}</PropertyMenu>
  );
}

function DecisionPanel({ decision, context, detail, relations, reload, revision, commands }: { decision: OwnDecision; context: Context; detail: WorkDetailProjection; relations: DetailRelations; reload: () => void; revision: number; commands: PanelCommands }) {
  const t = useT('taskpanel');
  const { openDetails } = useShellActions();
  const owners = useAgentOwners(context.project);
  const earlier = decision.supersedes ? detail.context.find((item) => item.id === decision.supersedes) : null;
  const later = decision.supersededBy ? detail.context.find((item) => item.id === decision.supersededBy) : null;
  const affected = linked(relations.links, decision.id, 'work', ['affects']);
  const { me } = useShellData();
  const earlierRead = useNativeOwn(me.user.id, context.project.id, 'decision', earlier?.id, true, revision);
  const earlierObject = earlierRead.value?.object.kind === 'decision' ? earlierRead.value.object : null;
  const { busy, error } = commands.state;
  const { setBusy, setError, isCurrent } = commands;
  // The panel is the Inbox's decision card first (F-026 P4, S11; #763 D1): the reason, what it rests on,
  // Accept / Not now / Discuss and who else can accept. Not now and the waiting line are the Inbox item's, when it has one.
  const queue = useNeedsYou(me.user.id);
  // A person is named as every list of people names them (personas-28): "Ada Kowalska (you)" for the reader.
  const youOr = (who: { kind: string; id: string; name: string }) => named(who, me.user.id);
  const handlers = useNeedsYouActions(queue);
  const need = decision.status === 'proposed' ? queue.items?.find((entry) => entry.key === `decision:${decision.id}`) ?? null : null;
  const discuss = useDiscussDecision();
  const sources = relations.links.filter((link) => link.from.id === decision.id && link.role === 'source');
  // Its one discussion (#1424): the thread on its card, shown here under the decision with the field at the panel's foot.
  const composer = useComposerDraft(me.user.id, context.project.id, `decision:${decision.id}`);
  const discussion = useDecisionDiscussion(decision.id, `${revision}:${composer.sent.length}`);

  // Accept goes with its row (F-026 §4, persona round 31): the focus goes on to the next control where it was, the same by key or with the
  // mouse and in every engine, never to the card in the conversation that opened the panel.
  const accepted = useRef(false);
  const decideMark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!accepted.current || decision.status === 'proposed') return;
    accepted.current = false;
    const mark = decideMark.current;
    const panel = mark?.closest('#details');
    if (!mark || !panel || isTyping(document.activeElement)) return;
    const next = [...panel.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])')]
      .find((element) => element.getClientRects().length > 0 && Boolean(mark.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING));
    next?.focus({ preventScroll: true });
  }, [decision.status]);
  // The answer stays in view while the discussion scrolls (personas-35, 200 %: R scrolled to the newest message and Accept, Not now and
  // Discuss went out of view above it), and the discussion keeps the room to be read (personas-36, 200 %: the pinned title and answer filled
  // the panel's 209 px and no message showed). F-026 §4: the title and the whole answer stick while they take at most two fifths of the
  // scrolling room; otherwise the title scrolls with the rest and only the row of Accept, Not now and Discuss stays, as a bar at the top;
  // and where even that row would take more, nothing sticks. Read again whenever the panel, the title or the answer changes size.
  const identityRef = useRef<HTMLDivElement>(null);
  const answerRef = useRef<HTMLElement>(null);
  const proposed = decision.status === 'proposed';
  useLayoutEffect(() => {
    const identity = identityRef.current;
    const scroller = identity?.closest<HTMLElement>('.wd__scroll');
    if (!identity || !scroller) return undefined;
    const PINNED_SHARE = 0.4;
    const place = () => {
      const answer = answerRef.current;
      const actions = answer?.querySelector<HTMLElement>('.nyc__actions');
      const room = scroller.clientHeight;
      // The part of the title that stays in view when it sticks (its own `top` takes its upper padding out of view).
      const title = identity.offsetHeight + (parseFloat(getComputedStyle(identity).top) || 0);
      const bar = actions ? actions.offsetHeight + 16 : 0;
      // A bar goes back to the whole answer only with some room to spare, so a size at the edge never switches it back and forth.
      const limit = room * PINNED_SHARE;
      const pin = !answer || !actions ? (title <= limit ? 'all' : 'none')
        : title + answer.offsetHeight <= (scroller.dataset.pin === 'bar' ? limit * 0.9 : limit) ? 'all' : bar <= limit ? 'bar' : 'none';
      if (scroller.dataset.pin !== pin) scroller.dataset.pin = pin;
      // As a bar, the answer sticks with its waiting line out of view above the scrolling area (whose top padding a sticky `top` counts
      // from), so only its row of buttons stays.
      const hidden = pin === 'bar' && answer && actions ? Math.max(0, actions.getBoundingClientRect().top - answer.getBoundingClientRect().top - 8) : 0;
      const padding = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
      scroller.style.setProperty('--wd-decide-top', `${Math.round(pin === 'bar' ? -hidden - padding : title)}px`);
    };
    place();
    // Placed again in the next frame, never inside the observer's own delivery: what it changes resizes what it observes (WebKit reports
    // "ResizeObserver loop completed with undelivered notifications" as a page error).
    let frame = 0;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); });
    observer.observe(scroller);
    observer.observe(identity);
    if (answerRef.current) observer.observe(answerRef.current);
    // Scrolled, what passes under the pinned title fades out under its line rather than being cut mid-bubble (visual review 2026-11-17, core 6).
    const scrolled = () => {
      const on = scroller.scrollTop > 2;
      if (on !== ('scrolled' in scroller.dataset)) { if (on) scroller.dataset.scrolled = ''; else delete scroller.dataset.scrolled; }
    };
    scrolled();
    scroller.addEventListener('scroll', scrolled, { passive: true });
    return () => { cancelAnimationFrame(frame); observer.disconnect(); scroller.removeEventListener('scroll', scrolled); delete scroller.dataset.pin; delete scroller.dataset.scrolled; };
  }, [proposed]);
  // Undo gives the focus back to the control that made the change (F-026 §4): once the decision is proposed again, Accept has it, not the
  // replaced decision's link the focus went on to (personas-35). Focus the person took out of the panel meanwhile stays where it is. On a
  // phone the tap on Undo left it on the page or on the field Accept had handed it to (personas-33/34): there Accept has it whenever no
  // window or menu is open.
  const acceptButton = useRef<HTMLButtonElement>(null);
  const acceptUndone = useRef(false);
  useEffect(() => {
    if (!acceptUndone.current || decision.status !== 'proposed') return;
    acceptUndone.current = false;
    const button = acceptButton.current;
    const active = document.activeElement;
    const nowhere = !active || active === document.body || active.id === 'content' || !!active.closest('.ui-toast');
    if (!button) return;
    // The phone's sheet is itself a window: only a menu open over it keeps the focus.
    if (window.matchMedia('(hover: none)').matches ? !!document.querySelector('[role="menu"]:not([inert])') : isTyping(active) || (!nowhere && !button.closest('#details')?.contains(active))) return;
    button.focus({ preventScroll: true });
    // Read again after the Undo: proposed once more, at a new version, also when the accepted state was never drawn here.
  }, [decision.status, decision.version]);
  // Accept works at once here as in the Inbox, with the same 10 s Undo that takes the acceptance back (round 8, #1424).
  const acceptNow = useAcceptDecision(me.user.id);
  function accept(event?: FormEvent) {
    event?.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    acceptNow(decision, {
      accepted: () => { setBusy(false); if (isCurrent()) { accepted.current = true; reload(); } },
      // The toast says what happened; the panel reads the decision again.
      failed: (conflict) => { setBusy(false); if (isCurrent() && conflict) reload(); },
      // Taken back or kept, the panel shows the decision as it is now.
      undoing: (back) => { acceptUndone.current = true; const again = () => { if (isCurrent()) reload(); }; back.then(again, () => { acceptUndone.current = false; again(); }); },
    });
  }
  // Plain sentences, drawn only when they apply (#871): the decision this one replaces, and the one that replaced it. A proposed decision
  // whose earlier one is named below does not also say "replaces an earlier decision" in its top line: it is said once (#1058).
  const earlierDay = earlierObject ? shortDate(earlierObject.decidedAt ?? earlierObject.createdAt) : '';
  // On the phone's sheet and a short panel it opens at its top, with the answer's row whole (round 14 new P2-3, round 15 look-1 P2-2).
  const scrollRef = useRef<HTMLDivElement>(null);
  usePanelOpening(scrollRef, decision.id, '.wd-decide');
  useNewestOnWrite(scrollRef);

  return (
    <div className="details wd wd--decision" data-detail-kind="decision" data-detail-id={decision.id}>
      <div className="wd__scroll" ref={scrollRef}>
      <div className="wd-decision-identity" ref={identityRef}>
        <p className={`details__eyebrow wd-eyebrow${decision.status === 'proposed' ? ' wd-need' : ''}`}><Icon name="flag" size={13} /><Morph value={decision.status}>{earlier ? decisionState({ ...decision, supersedes: null }) : decisionState(decision)}</Morph></p>
        <h3 className={`details__title${decision.status === 'superseded' ? ' wd-was' : ''}`}>{decision.title}</h3>
      </div>
      {/* The reasons as formatted text, the one message renderer (lists, `#12`, `[[Page]]`), never a cite mark's id (v0.2.1 real-model gate rows 28, 37). */}
      {decision.rationale ? <div className="details__lead wd-reasons" data-decision-reasons=""><MessageText body={withoutCiteMarks(decision.rationale)} /></div> : null}
      {sources.length ? (
        <section className="details__sec" aria-labelledby="wd-based">
          <h4 id="wd-based">{t('taskpanel.decision.basedOn')}</h4>
          <Sources links={relations.links} id={decision.id} project={context.project} />
        </section>
      ) : null}
      <span ref={decideMark} hidden />
      {decision.status === 'proposed' ? (
        <section className="wd-decide" aria-label={t('taskpanel.decision.yourAnswer')} ref={answerRef}>
          <div className="nyc__foot wd-decide__foot">
            <div className="nyc__actions">
              <Button ref={acceptButton} variant="primary" busy={busy} onClick={() => void accept()}>{t('taskpanel.decision.accept')}</Button>
              {need ? <NotNowButton onClick={() => handlers.snooze(need, 'tomorrow')} /> : null}
              <Button variant="quiet" onClick={() => void discuss(context.project.id, decision.id)}>{t('taskpanel.decision.discuss')}</Button>
            </div>
            {need ? <WaitingLine item={need} /> : null}
          </div>
          {error ? <p className="wd-error" role="alert">{error}</p> : null}
        </section>
      ) : null}
      <dl className="wd-rows wd-decision-rows">
        {/* Who and when as two items of one centred row, so "· today" stands on the label's line beside an agent's Kreska (ai P3, round 15). */}
        <div className="wd-row"><dt>{t('taskpanel.decision.proposed')}</dt><dd><span className="wd-value wd-by">{decision.proposedBy.kind === 'agent' ? <AgentIdentity name={decision.proposedBy.name} owner={agentAuthorOwner(decision.proposedBy, owners)} hue={decision.proposedBy.colour} /> : <span>{youOr(decision.proposedBy)}</span>}{' '}<span>· {shortDate(decision.createdAt)}</span></span></dd></div>
        {/* The card's words (personas-30): "Accepted by Ola Nowicka · today", never a second word for the same thing. */}
        {decision.decidedBy ? <div className="wd-row"><dt>{t('taskpanel.decision.acceptedBy')}</dt><dd><span className="wd-value wd-by"><span>{youOr(decision.decidedBy)}</span>{' '}<span>· {shortDate(decision.decidedAt!)}</span></span></dd></div> : null}
      </dl>

      {earlier ? (
        <div className="details__sec wd-replaces">
          <p className="wd-sentence"><Rich area="taskpanel" k="taskpanel.decision.replaces" values={{ title: earlier.title, hasDate: earlierDay ? 'yes' : 'no', date: earlierDay }}
            components={[<button type="button" className="wd-inline" onClick={() => openDetails({ kind: 'decision', id: earlier.id, projectId: context.project.id })} />]} /></p>
          {earlierObject?.rationale ? <p className="wd-quote">{t('taskpanel.decision.earlierReason', { text: plainWords(earlierObject.rationale) })}</p> : null}
          {earlierRead.read.phase === 'unavailable' ? <p className="wd-error" role="alert">{t('taskpanel.decision.earlierFailed')} <button type="button" className="wd-inline" onClick={reload}>{t('taskpanel.action.tryAgain')}</button></p> : null}
        </div>
      ) : null}
      {later ? (
        <div className="details__sec wd-replaces">
          <p className="wd-sentence"><Rich area="taskpanel" k="taskpanel.decision.replacedBy" values={{ title: later.title }}
            components={[<button type="button" className="wd-inline" onClick={() => openDetails({ kind: 'decision', id: later.id, projectId: context.project.id })} />]} /></p>
        </div>
      ) : null}

      <RelationPages relations={relations} />
      {affected.length ? (
        <section className="details__sec" aria-labelledby="wd-affects">
          <h4 id="wd-affects">{t('taskpanel.decision.affects')}</h4>
          <Linked items={affected.map((entry) => ({ key: entry.link.id, label: entry.title, open: () => openDetails({ kind: 'work', id: entry.id, projectId: context.project.id }) }))} />
        </section>
      ) : null}

      <OtherRelationships object={decision} relations={relations} project={context.project} />
      <InDocs object={decision} kind="decision" project={context.project} relations={relations} notYet={decision.status === 'proposed' ? t('taskpanel.decision.onlyAccepted') : undefined} />
      <DecisionMessages state={discussion} composer={composer} project={context.project} members={context.members} me={{ id: me.user.id, name: me.user.name }} />
      </div>
      <div className="wd__foot">
        <DecisionComposer state={discussion} composer={composer} meId={me.user.id} />
      </div>
    </div>
  );
}
