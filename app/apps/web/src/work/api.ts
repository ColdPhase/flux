import {
  labelPath, projectLabelsPath, taskChecklistItemPath, taskChecklistPath, taskReminderPath,
  decisionAcceptPath, decisionUnacceptPath, decisionWithdrawPath, workspaceAgentsPath, taskActivityPath, projectDecisionsPath, projectWorkPath, workItemPath, workspaceAssignedWorkPath, workspaceGivenWorkPath, taskCreationUndoPath,
  type AddChecklistItemCommand, type PlaceTaskCommand, taskPlacePath, type ChangeChecklistItemCommand, type SetTaskReminderCommand, type TaskReminderResponse, type CreateLabelCommand, type SpaceLabel, type SpaceLabels, type UpdateLabelCommand,
  type CreateWorkCommand, type Decision, type Page,
  type ProposeDecisionCommand, type TaskActivityPage, type TaskActivityQuery, type UndoTaskCreationResult, type UpdateWorkCommand, type WorkItem, type Agent,
} from '@flux/contracts';
import { request } from '../api/client.js';
import { readAssignedAcross } from './assigned.js';

/**
 * Work the caller owns across these workspaces (#190 HOME-2): up to `cap` items in all, with the sum
 * of every workspace's total so a capped list can say how many it leaves out.
 */
export const listAssignedWork = (workspaceIds: string[], cap: number, signal?: AbortSignal) =>
  readAssignedAcross(workspaceIds, (workspaceId, limit, offset) =>
    request<Page<WorkItem>>(`${workspaceAssignedWorkPath(workspaceId)}?limit=${limit}&offset=${offset}`, { signal }), cap, signal);

/** The unfinished tasks the caller created for another person ("tasks I gave others", #1519), read across workspaces the same way. */
export const listGivenWork = (workspaceIds: string[], cap: number, signal?: AbortSignal) =>
  readAssignedAcross(workspaceIds, (workspaceId, limit, offset) =>
    request<Page<WorkItem>>(`${workspaceGivenWorkPath(workspaceId)}?limit=${limit}&offset=${offset}`, { signal }), cap, signal);

const key = (idempotencyKey: string) => ({ 'idempotency-key': idempotencyKey });
const ifMatch = (version: number) => ({ 'if-match': `"${version}"` });

export const getWork = (id: string, signal?: AbortSignal) => request<WorkItem>(workItemPath(id), { signal });
/** Create commands carry an Idempotency-Key that the caller reuses when retrying the same submission. */
export const createWork = (projectId: string, command: CreateWorkCommand, idempotencyKey: string) =>
  request<WorkItem>(projectWorkPath(projectId), { method: 'POST', body: { ...command, clientCommandId: command.clientCommandId ?? idempotencyKey }, headers: key(idempotencyKey) });
/** A change carries a stable command UUID that the caller reuses when it retries the same change (#154). */
export const updateWork = (item: Pick<WorkItem, 'id' | 'version'>, command: UpdateWorkCommand, clientCommandId: string) =>
  request<WorkItem>(workItemPath(item.id), { method: 'PATCH', body: { ...command, clientCommandId }, headers: ifMatch(item.version) });
export const proposeDecision = (projectId: string, command: ProposeDecisionCommand, idempotencyKey: string, keepalive = false) =>
  request<Decision>(projectDecisionsPath(projectId), { method: 'POST', body: command, headers: key(idempotencyKey), keepalive });
export const acceptDecision = (decision: Pick<Decision, 'id' | 'version'>, idempotencyKey: string, keepalive = false) =>
  request<Decision>(decisionAcceptPath(decision.id), { method: 'POST', body: {}, headers: { ...ifMatch(decision.version), ...key(idempotencyKey) }, keepalive });
/** Its accepter takes an acceptance back with Undo (#1424 round 8): the decision is proposed again, as before it was accepted. */
export const unacceptDecision = (decision: Pick<Decision, 'id' | 'version'>) =>
  request<Decision>(decisionUnacceptPath(decision.id), { method: 'POST', body: {}, headers: ifMatch(decision.version) });
/** Its proposer takes a proposal back (#1424 L): it is gone for everyone, with its notifications and Inbox items. */
export const withdrawDecision = (decision: Pick<Decision, 'id' | 'version'>) =>
  request<void>(decisionWithdrawPath(decision.id), { method: 'POST', body: {}, headers: ifMatch(decision.version) });
export const listAgents = (workspaceId: string, signal?: AbortSignal) => request<Agent[]>(workspaceAgentsPath(workspaceId), { signal });


export const undoTaskCreation = (item: Pick<WorkItem, 'id' | 'version'>, clientCommandId: string, signal?: AbortSignal) =>
  request<UndoTaskCreationResult>(taskCreationUndoPath(item.id), { method: 'POST', body: { clientCommandId, expectedVersion: item.version }, signal });

/** What changed on a task and who changed it, newest first (#488); a page at a time. */
export const getTaskActivity = (workId: string, options: TaskActivityQuery & { signal?: AbortSignal } = {}) => {
  const query = new URLSearchParams();
  if (options.limit) query.set('limit', String(options.limit));
  if (options.before) query.set('before', options.before);
  return request<TaskActivityPage>(`${taskActivityPath(workId)}${query.size ? `?${query}` : ''}`, { signal: options.signal });
};


/**
 * A task's checklist (#1692, C-89): each change is made on one item, as it is now, and carries no version, so two people ticking at once both
 * land. They answer with the task. `id` makes a retry of the same add add once.
 */
export const addChecklistItem = (workId: string, command: AddChecklistItemCommand) =>
  request<WorkItem>(taskChecklistPath(workId), { method: 'POST', body: command });
export const changeChecklistItem = (workId: string, itemId: string, command: ChangeChecklistItemCommand) =>
  request<WorkItem>(taskChecklistItemPath(workId, itemId), { method: 'PATCH', body: command });
export const removeChecklistItem = (workId: string, itemId: string) =>
  request<WorkItem>(taskChecklistItemPath(workId, itemId), { method: 'DELETE' });

/** A task's place in its column (C-93, #1695): above or below another task of the column, or at its top or bottom. It carries no version, so two drags at once both land. */
export const placeWork = (workId: string, placement: PlaceTaskCommand) => request<WorkItem>(taskPlacePath(workId), { method: 'POST', body: placement });

/** The labels of a space (#1694, C-89), each with how many tasks carry it; anyone in the space makes one, its admins rename and delete. */
export const listSpaceLabels = (projectId: string, signal?: AbortSignal) => request<SpaceLabels>(projectLabelsPath(projectId), { signal });
export const createSpaceLabel = (projectId: string, command: CreateLabelCommand) =>
  request<SpaceLabel>(projectLabelsPath(projectId), { method: 'POST', body: command });
export const updateSpaceLabel = (labelId: string, command: UpdateLabelCommand) => request<SpaceLabel>(labelPath(labelId), { method: 'PATCH', body: command });
export const deleteSpaceLabel = (labelId: string) => request<void>(labelPath(labelId), { method: 'DELETE' });

/**
 * A person's own reminder on a task (#1697, C-94): only theirs, never part of the task, so none of these changes what another read shows.
 * `at` is an ISO moment with its offset.
 */
export const getTaskReminder = (workId: string, signal?: AbortSignal) => request<TaskReminderResponse>(taskReminderPath(workId), { signal });
export const setTaskReminder = (workId: string, at: string) =>
  request<TaskReminderResponse>(taskReminderPath(workId), { method: 'PUT', body: { at } satisfies SetTaskReminderCommand, leavesReads: true });
export const clearTaskReminder = (workId: string) => request<TaskReminderResponse>(taskReminderPath(workId), { method: 'DELETE', leavesReads: true });
