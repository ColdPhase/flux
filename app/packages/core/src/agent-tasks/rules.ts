import { createHash } from 'node:crypto';
import { ASSISTANT_PLANS, planClientOfProvider, type TaskAgentLine, type TaskAgentState } from '@flux/contracts';

// The rules of a person's agent working on a task (#856, F-036 AG-5), without a database: what it is told, the
// deterministic ids of its runs, and the one plain line the task panel shows (docs/design: AgentStates).

/** The task as data in the run's request: its number and title, and nothing the agent should obey. */
export function taskRunPrompt(task: { number: number; title: string }): string {
  return `Task #${task.number}: ${task.title.replace(/\s+/g, ' ').trim().slice(0, 300)}`.slice(0, 600);
}

/** What the agent says when it takes a task, before its model is called (AgentStates 1). No model call is made for it. */
export const TAKEN_WORDS = 'Got it, I\'m on it.';

/**
 * What it says instead when its run waits for the key's next day (v0.2.1 real-model gate, train 37 row 36): the owner's API key has nothing left
 * today, so "I'm on it" would be a promise it cannot keep. The task's state line says when it starts and where the budget is raised.
 */
export const BUDGET_WAIT_WORDS = 'Waiting: today\u2019s AI budget is used up, so I\u2019ll start when it starts again.';

/** The state line of a run that the key's budget stopped part way (round 15 ai P2-1): what was left could not hold its next request. */
export const BUDGET_SHORT_WORDS = 'Stopped: not enough of today\u2019s AI budget was left';

/** What the agent says in the task when that happens, instead of "I couldn't finish this.": the budget, never a riddle. */
export const BUDGET_SHORT_SAID = 'I stopped: not enough of today\u2019s AI budget was left for my next step.';

/** The words of a task's start: on it, or waiting for the key's next day when its run was admitted paused (#854). */
export function takenWords(run: { resumeAt: Date | null; endReason: string | null }): string {
  return run.resumeAt && run.endReason === 'budget' ? BUDGET_WAIT_WORDS : TAKEN_WORDS;
}

/**
 * One owner assignment, one run: the same assignment event always names the same run, so a drained event that is handled twice
 * (a crash after the run was made) meets its earlier run instead of starting a second.
 */
export function taskRunClientId(eventId: string): string {
  const digits = createHash('sha256').update(`flux.agent-task.run.v1:${eventId}`).digest('hex').slice(0, 32).split('');
  digits[12] = '8';
  digits[16] = ((parseInt(digits[16]!, 16) & 0x3) | 0x8).toString(16);
  const hex = digits.join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const IN_FLIGHT = new Set(['queued', 'reading', 'dispatching']);

type OwnerRef = { kind: 'human' | 'agent'; id: string };
/**
 * A task's owners after an agent hands it back (#1669): the agent's place goes to its person, added last, and the other owners stay. A person
 * who already owns the task is not named twice.
 */
export function ownersHandedBack(owners: readonly OwnerRef[], agentId: string, personId: string): OwnerRef[] {
  const next = owners.filter((owner) => !(owner.kind === 'agent' && owner.id === agentId)).map((owner) => ({ kind: owner.kind, id: owner.id }));
  return next.some((owner) => owner.kind === 'human' && owner.id === personId) ? next : [...next, { kind: 'human', id: personId }];
}

export interface TaskAgentFacts {
  viewerId: string;
  /** Whether the viewer is an admin of the task's space. */
  viewerIsAdmin: boolean;
  /** The people and the agents among the task's owners (#1669), each in the order they were added. */
  task: { ownerUserIds: string[]; ownerAgentIds: string[]; status: string };
  /** The agent that holds the task now, or else the one whose latest run this is. */
  agent: { id: string; name: string; owner: { id: string; name: string } } | null;
  run: {
    id: string; status: string; engine: 'server' | 'runtime'; provider: string; endReason: string | null; resumeAt: Date | null;
    stopRequestedAt: Date | null; stopRequestedBy: { id: string; name: string } | null; planLimitResetsAt: Date | null;
  } | null;
  /** The run that continues this one after the provider's limit, if there is one. */
  successor: { resumeAt: Date | null } | null;
  /** Changes of the run that wait for the owner's OK. */
  waitingChanges: number;
  /** Whether the agent itself last changed the task's owner: a real hand-back, not a person taking the task back. */
  handedBackByAgent?: boolean;
  /** The name of the person who holds the task, when that is not the agent's owner (someone took it): "the task is with Maja". */
  taskOwnerName?: string | null;
  /**
   * The other agent this one asked a question and is waiting for (#841), whose owner may stop its answer (the asking owner may not),
   * and the answer's run, which the provider's limit can pause like any other.
   */
  waitingForAnswer?: { name: string; ownerId: string; run: { status: string; engine: 'server' | 'runtime'; provider: string; endReason: string | null; resumeAt: Date | null } } | null;
}

const vendor = (run: { engine: string; provider: string }) => (run.engine === 'runtime' ? ASSISTANT_PLANS[planClientOfProvider(run.provider)].company : 'The API key');

/** The state line of an agent on a task: the line, the words, and what this reader may do about it. */
export function taskAgentState(facts: TaskAgentFacts): TaskAgentState {
  const { task, agent, run, successor, viewerId } = facts;
  const none = (): TaskAgentState => ({ agent, line: null, text: '', resumesAt: null, stoppedBy: null, canStop: false, canTryAgain: false, canTakeBack: false, canMarkDone: false, runId: run?.id ?? null });
  if (!agent || !run) return none();
  const holds = task.ownerAgentIds.includes(agent.id);
  const withOwner = task.ownerUserIds.includes(agent.owner.id);
  // Someone else among the owners who is not the agent's owner (they took it): the first of them.
  const other = task.ownerUserIds.find((id) => id !== agent.owner.id) ?? null;
  const mine = agent.owner.id === viewerId;
  const who = mine ? 'you' : agent.owner.name;
  const state = (line: TaskAgentLine, text: string, extra: Partial<TaskAgentState> = {}): TaskAgentState => ({
    agent, line, text, resumesAt: null, stoppedBy: null, canStop: false, canTryAgain: false, canTakeBack: false, canMarkDone: false, runId: run.id, ...extra,
  });
  const mayStop = mine || facts.viewerIsAdmin;
  // Where the task is after the run stopped: with the agent's owner it went back to them (or is about to: the hand-back is the drain's next
  // step); if someone else took it, it is theirs.
  const whereNow = () => holds || withOwner ? ` · the task is back with ${who}`
    : other ? ` · the task is with ${other === viewerId ? 'you' : facts.taskOwnerName ?? 'someone else'}` : '';
  if (facts.waitingForAnswer && holds) {
    const answer = facts.waitingForAnswer;
    const mayStopAnswer = viewerId === answer.ownerId || facts.viewerIsAdmin;
    const resumes = answer.run.status === 'queued' && answer.run.resumeAt && answer.run.endReason !== 'no_room' ? answer.run.resumeAt : null;
    // A paused answer shows as paused, with when it resumes: it is not "didn't answer".
    if (resumes) return state('paused_by_limit', `Waiting for ${answer.name} to answer · ${answer.run.engine === 'server' ? 'today\u2019s AI budget is used up' : `${vendor(answer.run)} limit reached`}`,
      { resumesAt: resumes.toISOString(), canStop: mayStopAnswer, ...(answer.run.engine === 'server' ? { budget: true } : {}) });
    return state('working', `Waiting for ${answer.name} to answer…`, { canStop: mayStopAnswer });
  }
  if (IN_FLIGHT.has(run.status)) {
    if (!holds) return none();
    if (run.status === 'queued') {
      const resumes = run.resumeAt && run.endReason !== 'no_room' ? run.resumeAt : null;
      // The key's daily budget (train 37 row 36): the plain truth, the owner's own words for the owner; the panel adds when it starts again.
      if (resumes) return run.engine === 'server'
        ? state('paused_by_limit', mine ? 'Waiting: today\u2019s AI budget is used up' : `Waiting: ${agent.owner.name}\u2019s AI budget for today is used up`,
          { resumesAt: resumes.toISOString(), canStop: mayStop, budget: true })
        : state('paused_by_limit', `${vendor(run)} limit reached`, { resumesAt: resumes.toISOString(), canStop: mayStop });
      return state('waiting_for_room', run.endReason === 'no_room' ? 'Waiting for room on the server' : 'Waiting for its turn', { canStop: mayStop });
    }
    return state('working', run.stopRequestedAt ? 'Stopping…' : 'Working…', { canStop: mayStop && !run.stopRequestedAt });
  }
  // The provider's limit paused it: the run that continues it is queued and starts by itself.
  if (run.endReason === 'plan_limit' && successor) {
    return state('paused_by_limit', `${vendor(run)} limit reached`, { resumesAt: (successor.resumeAt ?? run.planLimitResetsAt)?.toISOString() ?? null, canStop: holds && mayStop });
  }
  if (facts.waitingChanges > 0) return state('waiting_for_ok', mine ? 'Waiting for your OK' : `Waiting for ${agent.owner.name}'s OK`);
  if (run.status === 'completed' || run.status === 'truncated') {
    // Done is the same for every reader (#856): the task's history line says it ("Planner marked it done"), and the client draws no second
    // line for it (personas-26: "Marked done" twice). The agent's owner alone may take it back: that same line carries their Undo.
    if (task.status === 'done' && holds) return state('done', 'Marked done', { canTakeBack: mine });
    // Back with its owner to check only when the agent handed it back: a person who took the task back says nothing here.
    if (!holds && facts.handedBackByAgent && withOwner && task.status !== 'done')
      return state('handed_back', mine ? 'Back with you to check' : `Back with ${agent.owner.name} to check`, { canMarkDone: mine });
    return none();
  }
  if (run.status === 'stopped') {
    if (task.status === 'done') return none();
    // AI turned off in the space (C-17): the owner is told here, where they asked, because the agent can no longer write there.
    if (run.endReason === 'ai_off') return state('stopped', `Stopped: AI was turned off in this space${whereNow()}`);
    const by = run.stopRequestedBy;
    return state('stopped', `Stopped by ${by?.id === viewerId ? 'you' : by?.name ?? 'someone'}${whereNow()}`, { stoppedBy: by });
  }
  if (!holds) return none();
  // The key's budget had too little left for the run's next request (the gateway holds a request's most before it is sent): it stopped
  // there, with budget still shown in Settings, so the line says so instead of "Couldn't finish" (v0.2.1 round 15 ai P2-1).
  if (run.endReason === 'budget') return state('failed', mine ? BUDGET_SHORT_WORDS : `Stopped: not enough of ${agent.owner.name}\u2019s AI budget for today was left`,
    { canTryAgain: mine, canTakeBack: mine, canStop: false, budget: true });
  // #1556: the run never reached Flux's model gateway; the provider was not asked, and only whoever runs Flux can fix the path.
  const reason = run.endReason === 'sign_in_again' ? `Sign in to ${vendor(run)} again` : run.endReason === 'gateway_unreachable' ? 'Flux couldn\'t reach its model gateway'
    : run.status === 'denied' || run.status === 'revoked' ? 'No longer allowed here'
    : run.status === 'input_too_large' ? 'Too much to read at once' : 'Couldn\'t finish';
  return state('failed', reason, { canTryAgain: mine, canTakeBack: mine, canStop: false });
}
