import {
  assistantChangeSummary,
  blockedWords,
  decisionAppPath,
  type AssistantChange,
  MAX_SNOOZE_DAYS,
  REMINDER_LATER_HOURS,
  oneLinePreviewText,
  ownerList,
  type NeedsYouAsideEntry,
  type NeedsYouAsideResponse,
  type NeedsYouItem,
  type NeedsYouKind,
  type NeedsYouResolved,
  type NeedsYouResponse,
  type NeedsYouTaskRef,
  type ResolveNeedsYouCommand,
  type WaitingOn,
} from '@flux/contracts';
import { ForbiddenError, InvalidInputError, NotFoundError } from '../access/errors.js';
import type { Principal } from '../principal.js';
import { linkReader } from '../work/service.js';
import type { WorkRecord } from '../work/ports.js';
import type { NeedsYouPorts, NeedsYouRestore, StoredNeedsYou } from './ports.js';
import { channelsOf } from '../notifications/preferences.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^(decision|blocked|note|assistant|proposal|question):[0-9a-f-]{36}$/i;
/** Mentions older than this no longer ask for an answer; they stay in the notification history. */
const MENTION_DAYS = 14;
/** A call's link (F-041): `/projects/<space>/live/<call>`, with `?invitation=<id>` for an invitation. */
const CALL_URL = /^\/projects\/([0-9a-f-]{36})\/live\/([0-9a-f-]{36})(?:\?invitation=[0-9a-f-]{36})?$/i;
/** Most items of the queue; a project with more proposals than this still has them in Details. */
const MAX_ITEMS = 300;
const MAX_DECISIONS = 200;
const MAX_ACCEPTERS = 6;
/** Most notifications read for the queue's mentions, questions, invitations and tasks given to the person. */
const MAX_NOTES = 400;
/** `notifying` (#1243) counts at most this many unread notifications, the newest, however many read ones are newer. */
const NOTIFYING_NEWEST = 100;
const OVER = new Set(['done']);
/** Whether the person is among the task's owners (#1669). */
const ownedBy = (task: WorkRecord, userId: string) => task.owners.some((owner) => owner.kind === 'human' && owner.id === userId);
/** Who waits on a blocked task, as "Ada is waiting for you" names them: its owners, or whoever made it when nobody owns it. */
const askersOf = (task: WorkRecord) => (task.owners.length ? task.owners : [task.createdBy]);
/** The askers in one line, as the cards name owners: "Ada", "Ada and Jonas", "Ada, Jonas and 2 more" (#1669, C-89). */
const askerLine = (task: WorkRecord, names: ReadonlyMap<string, string>) => ownerList(askersOf(task).map((asker) => names.get(`${asker.kind}:${asker.id}`) ?? 'Someone'));
/** The item's title for the person waited on: "Ada is waiting for you: #4 Title", "Ada and Jonas are waiting for you: #4 Title". */
const waitingTitle = (task: WorkRecord, askers: string) => `${askers} ${askersOf(task).length > 1 ? 'are' : 'is'} waiting for you: #${task.number} ${excerpt(task.title, 80)}`;

const DAY_MS = 86_400_000;

const iso = (date: Date) => date.toISOString();
const excerpt = (text: string, max = 200) => {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};
const ref = (work: Pick<WorkRecord, 'id' | 'number' | 'title'>): NeedsYouTaskRef => ({ id: work.id, number: work.number, title: work.title });
/** Most agent questions read for one person: the open ones and the recently answered ones. */
const MAX_AGENT_QUESTIONS = 200;
/** The notification that told the person about an agent question, so Done marks it read as a note's Done does. */
const questionNotes = new WeakMap<NeedsYouItem, string>();

function human(principal: Principal) {
  if (principal.kind !== 'human' || !principal.id) throw new ForbiddenError('Only a signed-in person has an Inbox', 'NEEDS_YOU_NEEDS_PERSON');
  return principal.id;
}

/** Whether a stored state still holds at `now`, given the status of the task it may wait for. */
function holds(state: StoredNeedsYou, now: Date, statuses: Map<string, string>) {
  if (state.state !== 'snoozed') return true;
  if (state.until) return state.until.getTime() > now.getTime();
  // A task that is finished, set aside or no longer there ends the wait.
  const status = state.untilWorkId ? statuses.get(state.untilWorkId) : undefined;
  return status !== undefined && !OVER.has(status);
}

/**
 * The Inbox "Needs you" queue (#342, F-026 S1/S11). What needs a person is computed from current rows
 * for them alone: proposed decisions they can accept (O-009 DA-2: one person with write access
 * accepts), questions addressed to them, their blocked tasks and unread mentions. Only what the person
 * did with an item is stored. Every list is filtered by the access policy at the moment of reading.
 */
export function createNeedsYou(ports: NeedsYouPorts, now: () => Date = () => new Date()) {
  /** Unread notifications that would notify the person, counted by the read of `candidates` that made the list (#1243). */
  const notifyingOf = new WeakMap<NeedsYouItem[], number>();
  /** The spaces the person could read for the read of `candidates` that made the list. */
  const projectsOf = new WeakMap<NeedsYouItem[], Set<string>>();
  /** Whether the person was in any company for that read: someone removed is in none, and keeps their choices for Restore (personas-35). */
  const memberOf = new WeakMap<NeedsYouItem[], boolean>();
  /**
   * Everything that needs the person now. `keep`: `note:` keys listed even though their notification is read, so the "done today" list
   * can show a mention, a question or a task the person marked done (Done reads it, #1424 E). `finished`: `note:` keys of tasks given to the
   * person that their own Done finished, with the version it left, listed while the task is still as that Done left it (personas-33).
   */
  async function candidates(principal: Principal, keep: ReadonlySet<string> = new Set(), finished: ReadonlyMap<string, number> = new Map()): Promise<NeedsYouItem[]> {
    const userId = human(principal);
    const items: NeedsYouItem[] = [];
    const workspaceIds = await ports.access.workspaceIds(principal);
    const projects = new Set<string>();
    const blocked: WorkRecord[] = [];
    for (const workspaceId of workspaceIds) {
      for (const id of await ports.access.visibleProjects(principal, workspaceId)) projects.add(id);
      // Tasks they own, tasks waiting for them and tasks held by an agent they own (#550).
      blocked.push(...(await ports.work.listBlockedFor(principal, workspaceId, userId, { limit: 200, offset: 0 })).items);
    }

    // Proposed decisions the person can accept now.
    const proposed = await ports.repository.proposedDecisions([...projects], MAX_DECISIONS);
    const acceptable = new Map<string, boolean>();
    for (const projectId of new Set(proposed.map((decision) => decision.projectId))) acceptable.set(projectId, await ports.access.canAccept(principal, projectId));
    const decisions = proposed.filter((decision) => acceptable.get(decision.projectId));
    const links = await linkReader(ports.work, decisions.map((decision) => decision.id));
    const authors = await ports.work.names(decisions.map((decision) => decision.proposedBy));
    const projectNames = await ports.access.projectNames([...new Set([...decisions.map((d) => d.projectId), ...blocked.map((w) => w.projectId)])]);
    const accepters = new Map<string, { id: string; name: string; you: boolean }[]>();
    for (const projectId of new Set(decisions.map((decision) => decision.projectId))) {
      const people = (await ports.access.accepters(projectId, MAX_ACCEPTERS + 1)).map((person) => ({ ...person, you: person.id === userId }));
      accepters.set(projectId, [...people.filter((person) => person.you), ...people.filter((person) => !person.you)].slice(0, MAX_ACCEPTERS));
    }
    const works = new Map<string, WorkRecord | null>();
    const work = async (id: string) => {
      if (!works.has(id)) works.set(id, await ports.work.findWork(id));
      return works.get(id) ?? null;
    };
    /** Reads the tasks a loop below will ask for in one statement, so a long queue is not one read per task (the route is polled). */
    const prefetch = async (ids: readonly string[]) => {
      const missing = [...new Set(ids)].filter((id) => !works.has(id));
      if (!missing.length) return;
      const found = await ports.work.findWorks(missing);
      for (const id of missing) works.set(id, found.get(id) ?? null);
    };
    await prefetch(decisions.flatMap((decision) => links(decision.id)
      .filter((link) => link.from.id === decision.id && link.role === 'affects' && link.to.type === 'work').slice(0, 4).map((link) => link.to.id)));
    // How many messages each decision's discussion holds, in one read (a discussed decision says so on its card).
    const replies = decisions.length && ports.discussionReplies ? await ports.discussionReplies(decisions.map((decision) => decision.id)) : new Map<string, number>();
    for (const decision of decisions) {
      // #763 FT-8: your own proposal waits for someone else, never in your Inbox, also when nobody else here can accept it (personas-30:
      // the only person of a space found what they had just proposed there as something that needs them). It stays on its card.
      if (decision.proposedBy.kind === 'human' && decision.proposedBy.id === userId) continue;
      const related = links(decision.id).filter((link) => link.from.id === decision.id);
      const basedOn = related.filter((link) => link.role === 'source' && link.toTitle).map((link) => link.toTitle).slice(0, 4);
      const affects: NeedsYouTaskRef[] = [];
      for (const link of related.filter((entry) => entry.role === 'affects' && entry.to.type === 'work').slice(0, 4)) {
        const task = await work(link.to.id);
        // Only work in this decision's project, and only work still to do, is worth waiting for.
        if (task && task.projectId === decision.projectId && !OVER.has(task.status)) affects.push(ref(task));
      }
      const by = decision.proposedBy;
      const name = authors.get(`${by.kind}:${by.id}`) ?? (by.kind === 'agent' ? 'Agent' : 'Someone');
      const supersedes = decision.supersedesId ? (await ports.work.findDecision(decision.supersedesId))?.title ?? null : null;
      items.push({
        key: `decision:${decision.id}`, kind: 'decision', title: decision.title, detail: excerpt(oneLinePreviewText(decision.rationale)),
        project: { id: decision.projectId, name: projectNames.get(decision.projectId) ?? 'Space' },
        from: { kind: by.kind, id: by.id, name }, at: iso(decision.createdAt),
        url: decisionAppPath(decision.projectId, decision.id),
        decision: {
          id: decision.id, version: decision.version, proposedBy: { kind: by.kind, id: by.id, name }, basedOn, affects,
          // Only the people it is asked of (personas-27): the one who proposed it is not asked, unless that is you and nobody else can.
          accepters: (accepters.get(decision.projectId) ?? []).filter((person) => person.you || !(by.kind === 'human' && person.id === by.id)), canAccept: true, supersedes,
          ...(replies.get(decision.id) ? { replies: replies.get(decision.id)! } : {}),
        },
        blocked: null, reason: null, snoozeTask: affects[0] ?? null,
      });
    }

    // The person's blocked tasks.
    const plans = blocked.length ? await ports.work.taskPlans(blocked.map((task) => task.id)) : new Map();
    const askers = await ports.work.names(blocked.flatMap((task) => (task.waitingFor?.id === userId ? askersOf(task) : [])));
    const waitedFor = await ports.work.names(blocked.flatMap((task) => (task.waitingFor ? [task.waitingFor] : [])));
    // An item's time is when the task was blocked (C11), not its last edit: put back to Blocked by an Undo, it keeps its place in the list.
    const changedAt = blocked.length ? await ports.repository.statusChangedAt(blocked.map((task) => task.id)) : new Map<string, Date>();
    // The task a blocked task waits for: the one it names, else its first unfinished prerequisite.
    const waitingOf = (task: WorkRecord): { id: string } | undefined => (task.waitingOn?.kind === 'task' ? { id: task.waitingOn.id }
      : plans.get(task.id)?.prerequisites.find((item: { status: string; id: string }) => !OVER.has(item.status)));
    await prefetch(blocked.flatMap((task) => { const waiting = waitingOf(task); return waiting ? [waiting.id] : []; }));
    for (const task of blocked) {
      const waiting = waitingOf(task);
      const waitingTask = waiting ? await work(waiting.id) : null;
      const waitingDecision = task.waitingOn?.kind === 'decision' ? await ports.work.findDecision(task.waitingOn.id) : null;
      // The person waited on hears it as "Ada is waiting for you"; the owner (or an agent owner's person) keeps the plain item.
      const waitedOn = task.waitingFor?.id === userId && !ownedBy(task, userId);
      const asker = waitedOn ? askerLine(task, askers) : null;
      const reason = task.blocker?.trim() ? excerpt(task.blocker, 120) : null;
      // The task is the title, and what it waits for is the line under it, in the words the board, the panel and Home use (personas-28):
      // "#6 Seal the lids", "Waiting for Basia Wrona · the new seals". The person waited on reads who waits, and the reason alone.
      const on: WaitingOn | null = waitingDecision ? { kind: 'decision', id: waitingDecision.id, title: waitingDecision.title }
        : task.waitingOn?.kind === 'task' && waitingTask ? { kind: 'task', id: waitingTask.id, number: waitingTask.number, title: waitingTask.title } : null;
      const person = task.waitingFor ? { name: waitedFor.get(`${task.waitingFor.kind}:${task.waitingFor.id}`) ?? 'Someone' } : null;
      const blockedAt = iso(changedAt.get(task.id) ?? task.createdAt);
      items.push({
        key: `blocked:${task.id}`, kind: 'blocked',
        title: waitedOn ? waitingTitle(task, asker!) : `#${task.number} ${excerpt(task.title, 120)}`,
        detail: waitedOn ? reason ?? '' : excerpt(blockedWords({ blocker: task.blocker, waitingFor: person, waitingOn: on }), 160), project: { id: task.projectId, name: projectNames.get(task.projectId) ?? 'Space' },
        from: null, at: blockedAt, url: `/projects/${task.projectId}/tasks?open=work:${task.id}`,
        decision: null, reason: null,
        blocked: { workId: task.id, number: task.number, version: task.version, blocker: task.blocker, since: blockedAt, waitingForUserId: task.waitingFor?.id ?? null, waitingFor: waitingTask ? ref(waitingTask) : null,
          waitingDecision: waitingDecision ? { id: waitingDecision.id, title: waitingDecision.title } : null, waitingOn: task.waitingOn,
          ...(waitedOn ? { waitedBy: asker } : {}) },
        snoozeTask: waitingTask ? ref(waitingTask) : null,
      });
    }

    // People's questions and mentions, still unread.
    const since = now().getTime() - MENTION_DAYS * 86_400_000;
    // Read by kind, never as the newest N of every notification: what needs the person stays however many ordinary messages came since (C1).
    const inbox = await ports.inbox.needs(userId, { since: new Date(since), keep: [...keep].flatMap((key) => (key.startsWith('note:') ? [key.slice(5)] : [])),
      limit: MAX_NOTES, newest: NOTIFYING_NEWEST });
    // What would notify the person now and is still unread (#1243): the tab's "(N)" and the app's badge.
    const level = (await ports.level?.(userId)) ?? 'needsYou';
    const channels = channelsOf({ level, emailMe: false });
    // An agent's question with ready-made answers (S14, #763 IN-1/IN-2) is read from the question itself, not from the notification
    // that announced it: it carries its answers and leaves the queue once it is answered, here, in the conversation or in Agents.
    const asked = await ports.repository.agentQuestions(userId, [...projects], new Date(since), MAX_AGENT_QUESTIONS);
    const askedByMessage = new Map(asked.map((question) => [question.messageId, question]));
    const questionOf = (url: string | null) => { const id = /#message-([0-9a-f-]{36})$/i.exec(url ?? '')?.[1]?.toLowerCase(); return id ? askedByMessage.get(id) : undefined; };
    const openAsked = asked.filter((question) => !question.answered);
    if (openAsked.length) for (const [id, name] of await ports.access.projectNames([...new Set(openAsked.map((question) => question.projectId))])) projectNames.set(id, name);
    const noteOfQuestion = new Map<string, string>();
    for (const note of inbox.items) { const question = note.reason === 'question' ? questionOf(note.url) : undefined; if (question && !noteOfQuestion.has(question.id)) noteOfQuestion.set(question.id, note.id); }
    await prefetch(openAsked.flatMap((question) => (question.taskId ? [question.taskId] : [])));
    for (const question of openAsked) {
      if (ports.aiAllowed && !await ports.aiAllowed(question.projectId)) continue;
      const task = question.taskId ? await work(question.taskId) : null;
      const taskRef = task && task.projectId === question.projectId ? ref(task) : null;
      const item: NeedsYouItem = {
        key: `question:${question.id}`, kind: 'question', title: excerpt(question.question), detail: '',
        project: { id: question.projectId, name: projectNames.get(question.projectId) ?? 'Space' },
        from: { kind: 'agent', id: question.agent.id, name: question.agent.name }, at: iso(question.createdAt),
        url: `/projects/${question.projectId}/conversations/${question.conversationId}#message-${question.messageId}`,
        decision: null, blocked: null, reason: 'question', snoozeTask: taskRef && !OVER.has(task!.status) ? taskRef : null,
        agentQuestion: { id: question.id, options: question.options, task: taskRef, conversationId: question.conversationId, messageId: question.messageId },
      };
      const noteId = noteOfQuestion.get(question.id);
      if (noteId) questionNotes.set(item, noteId);
      items.push(item);
    }
    // An invitation to a call asks something only while someone is in the call (F-041). A call started in a space is no item here (#1438 point 11).
    const callOf = (url: string | null) => { const match = CALL_URL.exec(url ?? ''); return match ? { projectId: match[1]!.toLowerCase(), sessionId: match[2]!.toLowerCase() } : null; };
    const callNotes = [...inbox.items.filter((note) => !note.readAt), ...inbox.unreadNewest].filter((note) => note.reason === 'invitation');
    const callIds = [...new Set(callNotes.flatMap((note) => { const call = callOf(note.url); return call ? [call.sessionId] : []; }))];
    const running = callIds.length && ports.runningCalls ? await ports.runningCalls(callIds) : new Set<string>();
    // The tab's "(N)" counts what asks something now: an invitation not once the call is over (F-041).
    const askingNow = (note: { url: string | null }) => { const call = callOf(note.url); return !(call && ports.runningCalls) || running.has(call.sessionId); };
    const notifying = inbox.unreadNewest.filter((note) => note.reason && note.reason in channels && channels[note.reason].push
      && (note.reason !== 'invitation' || askingNow(note))).length;
    // The space of a notification made in a space, read together (#1424): the Inbox says "Kind · who · space" for every row.
    const noteProjects = [...new Set(inbox.items.filter((note) => note.source.type === 'project' && !note.readAt).map((note) => note.source.id))].filter((id) => !projectNames.has(id));
    if (noteProjects.length) for (const [id, name] of await ports.access.projectNames(noteProjects)) projectNames.set(id, name);
    const unread = (note: (typeof inbox.items)[number]) => !note.readAt || keep.has(`note:${note.id}`);
    // A question or a mention in a decision's discussion says which decision it is about (#1424, persona round 8).
    const threadOf = (url: string | null) => /\/conversations\/([0-9a-f-]{36})#/i.exec(url ?? '')?.[1]?.toLowerCase() ?? null;
    const asking = inbox.items.filter((note) => (note.reason === 'mention' || note.reason === 'question') && unread(note)).map((note) => threadOf(note.url)).filter((id): id is string => !!id);
    const discussed = asking.length && ports.decisionsDiscussed ? await ports.decisionsDiscussed([...new Set(asking)]) : new Map<string, { decisionId: string; title: string }>();
    // What the person asked, for each answer to a question of theirs (the Inbox's Reply shows it above the answer), in one read.
    const answers = inbox.items.filter((note) => note.answer === true && (note.reason === 'mention' || note.reason === 'question') && unread(note) && note.createdAt.getTime() >= since);
    const youAsked = answers.length && ports.askedBefore ? await ports.askedBefore(userId, answers.map((note) => ({ id: note.id, url: note.url }))) : new Map<string, string>();
    for (const note of inbox.items) {
      if ((note.reason !== 'mention' && note.reason !== 'question' && note.reason !== 'invitation') || !unread(note) || note.createdAt.getTime() < since) continue;
      const call = note.reason === 'invitation' ? callOf(note.url) : null;
      if (note.reason === 'invitation' && call && ports.runningCalls && !running.has(call.sessionId)) continue;
      // The question card above stands for it while open; once answered, nothing is left to do.
      if (note.reason === 'question' && questionOf(note.url)) continue;
      // Someone asking you something, or to join them, is a question; a mention is a mention.
      const kind: NeedsYouKind = note.reason === 'mention' ? 'mention' : 'question';
      // Who and where, as for every other kind. What a mention or a question says is then its title (a call of a space is no item, #1438 point 11), since "Maja asked
      // you in Community garden sensors" would say the line above again; a notification of an encrypted space has no words, so it keeps its sentence.
      const from = note.from?.id ? { kind: note.from.kind, id: note.from.id, name: note.from.name } : null;
      const project = note.source.type === 'project' ? { id: note.source.id, name: projectNames.get(note.source.id) ?? 'Space' } : null;
      // A message between two people has a sender and no space: its sentence ends with the phrase, where a group's names the group.
      const pair = note.source.type === 'dm' && / (asked|mentioned|answered) you$/.test(note.title);
      // What it says is its title, whole: the open item reads a long question in full (round 15 look-1 P2-3); a row clamps it to two lines.
      const words = from && (project || pair) ? excerpt(note.body, 600) : '';
      const plain = words && (note.reason === 'mention' || note.reason === 'question');
      // An answer to a question the person asked (#1424 decision 1), as the generator recorded it: a Reply in a plain and an encrypted space alike.
      const answer = note.answer === true;
      const about = note.reason === 'invitation' ? undefined : discussed.get(threadOf(note.url) ?? '');
      items.push({
        key: `note:${note.id}`, kind, title: plain ? words : note.title, detail: plain ? '' : excerpt(note.body), project, from,
        at: iso(note.createdAt), url: note.url ?? `/inbox/${note.id}`, decision: null, blocked: null, reason: note.reason, snoozeTask: null,
        ...(call ? { call } : {}), ...(answer ? { answer: true } : {}), ...(answer && youAsked.has(note.id) ? { asked: excerpt(youAsked.get(note.id)!, 240) } : {}), ...(about ? { about } : {}),
      });
    }
    // A person's own reminder on a task, when it came due (#1697, C-94): from its notification while it is unread (opening the task reads it) and the person
    // still reads the task, which is shown as it is now ("Reminder · Doing · overdue since Fri 4 Dec"), finished or not. Done puts the item away and changes nothing.
    for (const note of inbox.items) {
      if (note.reason !== 'reminder' || !unread(note) || note.createdAt.getTime() < since) continue;
      const workId = /open=work:([0-9a-f-]{36})/i.exec(note.url ?? '')?.[1]?.toLowerCase();
      const task = workId ? await work(workId) : null;
      if (!task || !projects.has(task.projectId) || task.creationRevertedAt) continue;
      if (!projectNames.has(task.projectId)) for (const [id, name] of await ports.access.projectNames([task.projectId])) projectNames.set(id, name);
      items.push({
        key: `note:${note.id}`, kind: 'reminder', title: `#${task.number} ${excerpt(task.title, 120)}`, detail: '',
        project: { id: task.projectId, name: projectNames.get(task.projectId) ?? 'Space' }, from: null,
        at: iso(note.createdAt), url: `/projects/${task.projectId}/tasks?open=work:${task.id}`, decision: null, blocked: null, reason: null, snoozeTask: null,
        reminder: { workId: task.id, number: task.number, status: task.status, dueOn: task.dueOn },
      });
    }
    // A task someone else or an agent gave you (#1424 C), from the newest notification that gave it, while it is unread (opening the task
    // reads it) and the task is still yours, not started, not finished and not undone. A blocked one is its Blocked item.
    const givenSeen = new Set<string>();
    await prefetch(inbox.items.flatMap((note) => (note.reason === 'assigned' && note.group ? note.group
      : note.reason === 'assigned' && note.given && unread(note) ? [note.given] : [])));
    for (const note of inbox.items) {
      // The tasks one giver (an agent or a local client) gave you within 10 minutes (#1716) are one item, from their one notification, read
      // or not (its link opens the Inbox): those still open and yours, each opened on its own. Done and Not now put the item away; a later
      // task of the same 10 minutes brings it back.
      if (note.reason === 'assigned' && note.group && note.createdAt.getTime() >= since) {
        const open: WorkRecord[] = [];
        for (const workId of note.group) {
          if (givenSeen.has(workId)) continue;
          givenSeen.add(workId);
          const task = await work(workId);
          if (task && projects.has(task.projectId) && ownedBy(task, userId) && task.status === 'open' && !task.creationRevertedAt) open.push(task);
        }
        const head = open[0];
        if (!head) continue;
        if (!projectNames.has(head.projectId)) for (const [id, name] of await ports.access.projectNames([head.projectId])) projectNames.set(id, name);
        items.push({
          key: `note:${note.id}`, kind: 'task', title: `Gave you ${open.length === 1 ? 'a task' : `${open.length} tasks`}`,
          detail: excerpt(open.map((task) => `#${task.number} ${task.title}`).join(' · '), 160),
          project: { id: head.projectId, name: projectNames.get(head.projectId) ?? 'Space' },
          from: note.from?.id ? { kind: note.from.kind, id: note.from.id, name: note.from.name } : null,
          at: iso(note.createdAt), url: `/projects/${head.projectId}/tasks`, decision: null, blocked: null, reason: null, snoozeTask: null,
          tasks: open.map((task) => ({ workId: task.id, projectId: task.projectId, number: task.number, title: excerpt(task.title, 120) })),
        });
        continue;
      }
      if (note.reason !== 'assigned' || note.group || !note.given || givenSeen.has(note.given)) continue;
      givenSeen.add(note.given);
      if (!unread(note)) continue;
      const task = await work(note.given);
      const doneByYou = task?.status === 'done' && finished.get(`note:${note.id}`) === task.version;
      if (!task || !projects.has(task.projectId) || !ownedBy(task, userId) || (task.status !== 'open' && !doneByYou) || task.creationRevertedAt) continue;
      if (!projectNames.has(task.projectId)) for (const [id, name] of await ports.access.projectNames([task.projectId])) projectNames.set(id, name);
      items.push({
        key: `note:${note.id}`, kind: 'task', title: `#${task.number} ${excerpt(task.title, 120)}`, detail: '',
        project: { id: task.projectId, name: projectNames.get(task.projectId) ?? 'Space' },
        from: note.from?.id ? { kind: note.from.kind, id: note.from.id, name: note.from.name } : null,
        at: iso(note.createdAt), url: `/projects/${task.projectId}/tasks?open=work:${task.id}`, decision: null, blocked: null, reason: null, snoozeTask: null,
        task: { workId: task.id, number: task.number, version: task.version },
      });
    }
    // Suggestions agents you connected made through MCP (#661), one question each.
    for (const proposal of await ports.repository.agentProposals(userId, [...projects], 50)) {
      if (ports.aiAllowed && !await ports.aiAllowed(proposal.projectId)) continue;
      const names = await ports.access.projectNames([proposal.projectId]);
      items.push({
        key: `proposal:${proposal.id}`, kind: 'question', title: `${proposal.agentName} suggests: ${excerpt(proposal.suggestedAction, 100)}`,
        detail: excerpt(proposal.fact), project: { id: proposal.projectId, name: names.get(proposal.projectId) ?? 'Space' },
        from: { kind: 'agent', id: proposal.agentId, name: proposal.agentName }, at: iso(proposal.createdAt),
        url: `/projects/${proposal.projectId}/agents`, decision: null, blocked: null, reason: 'question', snoozeTask: null,
        proposal: { id: proposal.id, fact: proposal.fact, interpretation: proposal.interpretation, suggestedAction: proposal.suggestedAction, source: proposal.source },
      });
    }
    // One item per agent run, or per local client, with what waits for you (F-036 AG-7): "Assistant · 3 things wait for you · Approve all · Open".
    // Reports of what an agent did never come here; they stay on its message.
    const runs = new Map<string, AssistantChange[]>();
    for (const change of ports.assistant ? await ports.assistant.waiting(userId) : []) runs.set(change.runId, [...(runs.get(change.runId) ?? []), change]);
    if (runs.size) for (const [id, name] of await ports.access.projectNames([...new Set([...runs.values()].map((group) => group[0]!.projectId))])) projectNames.set(id, name);
    for (const [runId, group] of runs) {
      const head = group[0]!;
      const count = group.length;
      items.push({
        key: `assistant:${runId}`, kind: 'question', title: `${count} ${count === 1 ? 'thing waits' : 'things wait'} for you`,
        detail: excerpt(assistantChangeSummary(group)),
        project: { id: head.projectId, name: projectNames.get(head.projectId) ?? 'Space' }, from: null, at: head.createdAt,
        url: head.conversationId ? `/projects/${head.projectId}/conversations/${head.conversationId}` : `/projects/${head.projectId}`, decision: null, blocked: null, reason: 'question', snoozeTask: null,
        assistantChanges: { runId, agentName: head.agentName, summary: assistantChangeSummary(group),
          changes: group.map((change) => ({ id: change.id, version: change.version, phrase: change.phrase, verb: change.verb, objectTitle: change.objectTitle,
            line: change.line, waitReason: change.waitReason, forPerson: change.forPerson, tells: change.tells, after: change.tells.length ? change.after : null })) },
      });
    }
    // One list, newest first (README §7 Inbox, founder decision 2026-11-13); the key keeps two items of the same moment in a steady order.
    const sorted = items.sort((a, b) => b.at.localeCompare(a.at) || a.key.localeCompare(b.key));
    notifyingOf.set(sorted, notifying);
    projectsOf.set(sorted, projects);
    memberOf.set(sorted, workspaceIds.length > 0);
    return sorted;
  }

  /** The row of done today for a blocked task the person's Done finished or let continue, from the task as that Done left it. */
  async function doneBlockedItem(key: string, restore: NeedsYouRestore, projects: ReadonlySet<string>): Promise<NeedsYouItem | null> {
    const task = await ports.work.findWork(restore.workId);
    if (!task || task.version !== restore.version || task.creationRevertedAt || !projects.has(task.projectId)) return null;
    const waitedBy = restore.wait ? askerLine(task, await ports.work.names(askersOf(task))) : null;
    const name = (await ports.access.projectNames([task.projectId])).get(task.projectId) ?? 'Space';
    return {
      key, kind: 'blocked', title: waitedBy ? waitingTitle(task, waitedBy) : `#${task.number} ${excerpt(task.title, 120)}`,
      detail: '', project: { id: task.projectId, name }, from: null, at: iso(task.updatedAt), url: `/projects/${task.projectId}/tasks?open=work:${task.id}`,
      decision: null, reason: null, snoozeTask: null,
      blocked: { workId: task.id, number: task.number, version: task.version, blocker: null, since: iso(task.updatedAt), waitingForUserId: restore.waitingForUserId ?? null,
        waitingFor: null, waitingDecision: null, waitingOn: restore.waitingOn ?? null, ...(waitedBy ? { waitedBy } : {}) },
    };
  }

  /**
   * The queue after the person's own choices; also forgets choices that no longer mean anything. What is put off (`later`) and what was
   * done in the last 24 hours (`done`) are the items that would come back if brought back: the two counts and their lists (#1424 E).
   */
  async function queue(principal: Principal) {
    const userId = human(principal);
    const stored = await ports.repository.states(userId);
    const at = now();
    const dayAgo = at.getTime() - DAY_MS;
    const doneLately = (entry: StoredNeedsYou) => entry.state !== 'snoozed' && entry.updatedAt.getTime() >= dayAgo;
    const finished = new Map(stored.flatMap((entry) => (entry.restore && doneLately(entry) && entry.key.startsWith('note:') ? [[entry.key, entry.restore.version] as const] : [])));
    const all = await candidates(principal, new Set(stored.filter((entry) => doneLately(entry) && entry.key.startsWith('note:')).map((entry) => entry.key)), finished);
    const notifying = notifyingOf.get(all) ?? 0;
    const statuses = await ports.repository.workStatuses(stored.flatMap((entry) => (entry.untilWorkId ? [entry.untilWorkId] : [])));
    const byKey = new Map(stored.map((entry) => [entry.key, entry]));
    const shown: NeedsYouItem[] = [];
    const later: { item: NeedsYouItem; entry: StoredNeedsYou }[] = [];
    const done: { item: NeedsYouItem; entry: StoredNeedsYou }[] = [];
    // A Done that changed a task holds while the task is as it left it (personas-33); changed since (blocked again, reopened), the item is a
    // need again, or no longer anything, and the choice is forgotten.
    const versionOf = (item: NeedsYouItem) => item.task?.version ?? item.blocked?.version;
    const moved = new Set<string>();
    for (const item of all) {
      const entry = byKey.get(item.key);
      if (entry?.restore && versionOf(item) !== entry.restore.version) moved.add(entry.key);
      if (!entry || moved.has(entry.key) || !holds(entry, at, statuses)) { shown.push(item); continue; }
      if (entry.state === 'snoozed') later.push({ item, entry });
      else if (doneLately(entry)) done.push({ item, entry });
    }
    // A blocked task the person's Done finished or let continue is no need any more, yet it is in done today until Put back (personas-33).
    const keys = new Set(all.map((item) => item.key));
    for (const entry of stored) {
      if (!entry.restore || keys.has(entry.key) || !entry.key.startsWith('blocked:') || !doneLately(entry)) continue;
      const item = await doneBlockedItem(entry.key, entry.restore, projectsOf.get(all) ?? new Set());
      if (item) { done.push({ item, entry }); keys.add(entry.key); }
    }
    // A snooze that ended, and a choice about a decision or task that is no longer a need, are forgotten. Someone removed from the company
    // sees no need at all while they are out, yet their choices are kept: Restore brings back everything Remove took (founder decision F,
    // personas-35: 26 items put off for later came back into the Inbox after Remove and Restore).
    const member = memberOf.get(all) ?? true;
    const stale = stored.filter((entry) => (entry.state === 'snoozed' && !holds(entry, at, statuses)) || moved.has(entry.key)
      || (member && !entry.key.startsWith('note:') && !keys.has(entry.key))).map((entry) => entry.key);
    await ports.repository.deleteStates(userId, stale);
    return { items: shown.slice(0, MAX_ITEMS), all, later, done, notifying };
  }

  const asideEntry = ({ item, entry }: { item: NeedsYouItem; entry: StoredNeedsYou }): NeedsYouAsideEntry => ({
    item, state: entry.state, until: entry.until ? iso(entry.until) : null,
    untilTask: entry.untilWorkId ? (item.snoozeTask?.id === entry.untilWorkId ? item.snoozeTask : null) : null, at: iso(entry.updatedAt),
  });
  /** Soonest back first; one that waits for a task comes after every one that waits for a time. */
  const backAt = (entry: StoredNeedsYou) => entry.until?.getTime() ?? Number.MAX_SAFE_INTEGER;

  return {
    /** `leaveOut`: items "N for later" and "N done today" do not count (a locked encrypted space's, F-030), as their lists leave them out. */
    async list(principal: Principal, leaveOut: (item: NeedsYouItem) => boolean = () => false): Promise<NeedsYouResponse> {
      const { items, later, done, notifying } = await queue(principal);
      return { items, count: items.length, later: later.filter((entry) => !leaveOut(entry.item)).length, doneToday: done.filter((entry) => !leaveOut(entry.item)).length, notifying };
    },

    /** The lists behind "2 for later" and "4 done today" (#1424 E): exactly what those counts count. */
    async aside(principal: Principal): Promise<NeedsYouAsideResponse> {
      const { later, done } = await queue(principal);
      return {
        later: [...later].sort((a, b) => backAt(a.entry) - backAt(b.entry) || a.item.key.localeCompare(b.item.key)).map(asideEntry),
        done: [...done].sort((a, b) => b.entry.updatedAt.getTime() - a.entry.updatedAt.getTime() || a.item.key.localeCompare(b.item.key)).map(asideEntry),
      };
    },

    async resolve(principal: Principal, key: string, command: ResolveNeedsYouCommand): Promise<NeedsYouResolved> {
      const userId = human(principal);
      if (!KEY.test(key)) throw new NotFoundError('Inbox item', 'NEEDS_YOU_NOT_FOUND');
      const item = (await candidates(principal)).find((entry) => entry.key === key.toLowerCase());
      if (!item) throw new NotFoundError('Inbox item', 'NEEDS_YOU_NOT_FOUND');
      let value: { state: 'done' | 'declined' | 'snoozed'; until: Date | null; untilWorkId: string | null };
      const extra = (command as { until?: unknown; untilWorkId?: unknown });
      if (command.action !== 'snooze' && (extra.until !== undefined || extra.untilWorkId !== undefined)) throw new InvalidInputError('Only a snooze has a time or a task');
      if (command.action === 'snooze' && (extra.until === undefined) === (extra.untilWorkId === undefined)) throw new InvalidInputError('Snooze until a time or until a task is done, not both', 'NEEDS_YOU_SNOOZE_CHOICE');
      let restore: NeedsYouRestore | null = null;
      if (command.action === 'done') {
        value = { state: 'done', until: null, untilWorkId: null };
        // Done on a task given to you finishes it; on your blocked task too; for the person a task waits for, the task continues
        // (#1424, round 8). The change is the task's own, and what it changed is kept so Undo and Put back change it back (personas-33).
        if (item.kind === 'task' && item.task && ports.tasks) {
          const after = await ports.tasks.finish(principal, item.task.workId, item.task.version);
          restore = { workId: item.task.workId, version: after.version, to: 'open' };
        } else if (item.kind === 'blocked' && item.blocked && ports.tasks) {
          const blocked = item.blocked;
          const waited = blocked.waitedBy !== undefined && blocked.waitedBy !== null;
          const after = waited ? await ports.tasks.waitDone(principal, blocked.workId, blocked.version) : await ports.tasks.finish(principal, blocked.workId, blocked.version);
          restore = { workId: blocked.workId, version: after.version, to: 'blocked', ...(waited ? { waitingForUserId: userId, wait: true as const }
            : { ...(blocked.waitingForUserId ? { waitingForUserId: blocked.waitingForUserId } : {}), ...(blocked.waitingOn ? { waitingOn: { kind: blocked.waitingOn.kind, id: blocked.waitingOn.id } } : {}) }) };
        }
      }
      else if (command.action === 'decline') value = { state: 'declined', until: null, untilWorkId: null };
      else if (command.action === 'remind_later') {
        // The reminder comes again three hours ahead and this item is put away; the task is not changed (#1697).
        if (item.kind !== 'reminder' || !item.reminder || !ports.tasks) throw new InvalidInputError('Only a reminder can be set again', 'NEEDS_YOU_NOT_A_REMINDER');
        await ports.tasks.remind(principal, item.reminder.workId, new Date(now().getTime() + REMINDER_LATER_HOURS * 3_600_000));
        value = { state: 'done', until: null, untilWorkId: null };
      }
      else if (typeof extra.untilWorkId === 'string') {
        if (!UUID.test(extra.untilWorkId) || item.snoozeTask?.id !== extra.untilWorkId) throw new InvalidInputError('This item has no such task to wait for', 'NEEDS_YOU_TASK_UNKNOWN');
        value = { state: 'snoozed', until: null, untilWorkId: extra.untilWorkId };
      } else {
        const until = new Date(String(extra.until));
        const ahead = until.getTime() - now().getTime();
        if (Number.isNaN(until.getTime()) || ahead < 60_000 || ahead > MAX_SNOOZE_DAYS * 86_400_000) {
          throw new InvalidInputError(`Choose a time from a minute to ${MAX_SNOOZE_DAYS} days ahead`, 'NEEDS_YOU_SNOOZE_RANGE');
        }
        value = { state: 'snoozed', until, untilWorkId: null };
      }
      await ports.repository.putState(userId, item.key, { ...value, restore });
      // Done is also "read" for a mention or question, so the notification history agrees.
      const noteId = item.key.startsWith('note:') ? item.key.slice(5) : questionNotes.get(item);
      if (noteId && value.state !== 'snoozed') await ports.repository.setNotificationRead(userId, noteId, true);
      return { key: item.key, state: value.state, until: value.until ? iso(value.until) : null, untilWorkId: value.untilWorkId };
    },

    /** Undo of `resolve`: the item is back as it was. Only the person's own choice is touched. */
    async restore(principal: Principal, key: string): Promise<void> {
      const userId = human(principal);
      if (!KEY.test(key)) throw new NotFoundError('Inbox item', 'NEEDS_YOU_NOT_FOUND');
      const lower = key.toLowerCase();
      const own = (await ports.repository.states(userId)).find((entry) => entry.key === lower);
      if (!own) return;
      // What the Done changed goes back first: a task changed since answers a conflict and the choice stays (personas-33).
      if (own.restore && own.state === 'done' && ports.tasks) await ports.tasks.putBack(principal, own.restore, new Date(own.updatedAt.getTime() - 60_000));
      await ports.repository.deleteStates(userId, [lower]);
      if (lower.startsWith('note:') && own.state !== 'snoozed') await ports.repository.setNotificationRead(userId, lower.slice(5), false);
      if (lower.startsWith('question:') && own.state !== 'snoozed') {
        const item = (await candidates(principal)).find((entry) => entry.key === lower);
        const noteId = item ? questionNotes.get(item) : undefined;
        if (noteId) await ports.repository.setNotificationRead(userId, noteId, false);
      }
    },
  };
}
