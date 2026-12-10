import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentStop } from '@flux/contracts';
import { ApiError, NetworkError } from '../api/client';
import { useStreamEvents } from '../api/stream';
import { useToast } from '../ui';
import { useT, type T } from '../i18n';
import { getAgentStops, stopAgent } from './api';
import { getWork, updateWork } from '../work/api';
import { withOwner } from '../work/owners';

/** The task a stop is about: its number and its status now (in progress: Stop; open or blocked: Take back). */
export interface StopTarget { id: string; number: number; status: string }

/** What a person is told when Stop did not happen; nothing changed in any of these. */
function stopMessage(t: T, cause: unknown): string {
  if (cause instanceof NetworkError) return t('agents.stop.offline');
  if (cause instanceof ApiError) {
    if (cause.code === 'AGENT_NOT_WORKING') return t('agents.stop.notWorking');
    if (cause.code === 'STOP_NOT_ALLOWED') return t('agents.stop.notAllowed');
    if (cause.status === 403 || cause.status === 404) return t('agents.stop.cannotHere');
  }
  return t('agents.stop.failed');
}

// The same words for `app/WorkingAgent.tsx` (another batch), which reads this without `t`: they move with it, then this goes.
export function stopFailure(cause: unknown): string {
  if (cause instanceof NetworkError) return 'Flux can’t be reached right now. Nothing changed; try again in a moment.'; // i18n-skip: as above
  if (cause instanceof ApiError) {
    if (cause.code === 'AGENT_NOT_WORKING') return 'That agent was not working on this task any more.'; // i18n-skip: as above
    if (cause.code === 'STOP_NOT_ALLOWED') return 'Only a project manager, the agent’s owner or the task’s creator can stop it.'; // i18n-skip: as above
    if (cause.status === 403 || cause.status === 404) return 'You can’t stop this agent here.'; // i18n-skip: as above
  }
  return 'That didn’t work. Nothing changed; try again.'; // i18n-skip: as above
}

/** What a person is told when Hand back did not happen; nothing changed in any of these. */
function handBackFailure(t: T, cause: unknown): string {
  if (cause instanceof NetworkError) return t('agents.stop.offline');
  if (cause instanceof ApiError) {
    if (cause.code === 'VERSION_CONFLICT') return t('agents.stop.conflict');
    if (cause.code === 'OWNER_WITHOUT_ACCESS') return t('agents.stop.ownerNoAccess');
    if (cause.status === 403) return t('agents.stop.noAccess');
    if (cause.status === 404) return t('agents.stop.gone');
  }
  return t('agents.stop.failed');
}

/**
 * Stop for an external agent's work on one task (S13). One request at a time per agent and task; a retry after a lost
 * answer repeats its key, so the stop happens once. `onSettled` refetches whatever shows the work.
 */
export function useStopAgent(projectId: string, onSettled: () => void) {
  const t = useT('agents');
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const attempts = useRef(new Map<string, string>());
  /** Gives the task back to the agent (its owner's own agent only); the task is read first so its version is current. */
  const handBack = useCallback(async (agentId: string, task: StopTarget, agentName: string) => {
    try {
      const current = await getWork(task.id);
      // The agent is among the task's owners again, with whoever owns it now (#1669).
      await updateWork(current, { owners: withOwner(current.owners, { kind: 'agent', id: agentId }) }, crypto.randomUUID());
      toast({ message: t('agents.stop.handedBack', { number: task.number, agent: agentName }), tone: 'success' });
    } catch (cause) {
      toast({ message: handBackFailure(t, cause), tone: 'danger' });
    } finally {
      onSettled();
    }
  }, [toast, onSettled, t]);
  /** `offerHandBack` puts a Hand back action on the confirmation (not for a teammate's agent: its owner decides, P1-3). */
  const stop = useCallback(async (agentId: string, task: StopTarget, agentName: string, offerHandBack = false) => {
    const key = `${agentId}:${task.id}`;
    if (busy) return;
    if (!attempts.current.has(key)) attempts.current.set(key, crypto.randomUUID());
    setBusy(key);
    try {
      await stopAgent(projectId, { agentId, taskId: task.id }, attempts.current.get(key)!);
      attempts.current.delete(key);
      const inProgress = task.status === 'in_progress';
      toast({
        message: inProgress ? t('agents.stop.stopped', { agent: agentName, number: task.number }) : t('agents.stop.tookBack', { number: task.number, agent: agentName }), tone: 'success',
        // Hand back undoes the Stop: an Undo toast, with its 10 s and its place (#1424).
        action: offerHandBack ? { label: t('agents.stop.handBack'), undoes: true, onClick: () => { void handBack(agentId, task, agentName); } } : undefined,
      });
    } catch (cause) {
      if (cause instanceof ApiError) attempts.current.delete(key);
      toast({ message: stopMessage(t, cause), tone: 'danger' });
    } finally {
      setBusy(null);
      onSettled();
    }
  }, [busy, projectId, toast, onSettled, handBack, t]);
  return { stop, busy };
}

/**
 * Who stopped which agent's work here, newest first. Refetched when a stop happens anywhere (the event), on focus and
 * after this person's own Stop; a failed read keeps what is shown.
 */
export function useAgentStops(projectId: string, meId: string) {
  const [stops, setStops] = useState<AgentStop[]>([]);
  const reload = useRef<() => void>(() => { /* not mounted */ });
  useEffect(() => {
    let controller: AbortController | null = null;
    reload.current = () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      getAgentStops(projectId, current.signal).then((read) => { if (!current.signal.aborted) setStops(read.stops); }, () => { /* keep the last list */ });
    };
    reload.current();
    const onFocus = () => reload.current();
    window.addEventListener('focus', onFocus);
    return () => { controller?.abort(); window.removeEventListener('focus', onFocus); reload.current = () => { /* unmounted */ }; };
  }, [projectId]);
  useStreamEvents(meId, (event) => {
    if (event.kind === 'project.agent_stopped.v1' && event.objectId === projectId) reload.current();
  }, () => reload.current());
  return { stops, reload: useCallback(() => reload.current(), []) };
}

/** One Stop request with its own key per call; the sidebar card has no retry state of its own. */
export const stopAgentWork = (projectId: string, agentId: string, task: { id: string }) =>
  stopAgent(projectId, { agentId, taskId: task.id }, crypto.randomUUID());
