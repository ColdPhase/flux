import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { WORK_LIMITS } from '@flux/contracts';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';

/** One scalar batch for selected rows. Full task plans belong only to own-object detail. */
export async function nativePrerequisiteCounts(db: DbExecutor, projectId: string, taskIds: readonly string[]) {
  if (taskIds.length > 100) throw new Error('Native prerequisite count window exceeds its bound');
  const counts = new Map<string, { total: number; unmet: number }>();
  if (!taskIds.length) return counts;
  const task = schema.projectWorkItems, edge = schema.projectTaskDependencies;
  const prerequisite = alias(task, 'bounded_prerequisite');
  const rows = await db.select({ id: task.id,
    total: sql<number>`count(${edge.prerequisiteId})::integer`,
    unmet: sql<number>`count(${edge.prerequisiteId}) FILTER (WHERE ${prerequisite.id} IS NULL OR ${prerequisite.status} <> 'done')::integer`,
    invalid: sql<number>`count(${edge.prerequisiteId}) FILTER (WHERE ${edge.workspaceId} <> ${task.workspaceId} OR ${edge.projectId} <> ${task.projectId} OR ${prerequisite.id} IS NULL)::integer`,
  }).from(task).leftJoin(edge, eq(edge.taskId, task.id))
    .leftJoin(prerequisite, and(eq(prerequisite.id, edge.prerequisiteId), eq(prerequisite.workspaceId, task.workspaceId), eq(prerequisite.projectId, task.projectId)))
    .where(and(eq(task.projectId, projectId), inArray(task.id, [...taskIds]))).groupBy(task.id);
  for (const row of rows) {
    if (row.invalid || row.total > WORK_LIMITS.dependencies || row.unmet > row.total)
      throw new Error('Invalid native prerequisite observation');
    counts.set(row.id, { total: row.total, unmet: row.unmet });
  }
  if (counts.size !== new Set(taskIds).size) throw new Error('Missing native prerequisite task');
  return counts;
}

/**
 * What a card and a List row count besides the task's own fields (#1696): its subtasks Done of all and the messages of its discussion. One read for
 * the whole page: the two counts are grouped sub-selects the page's tasks join, so a page of 100 tasks costs one query, not 100 or 200.
 */
export async function nativeCardCounts(db: DbExecutor, projectId: string, taskIds: readonly string[]) {
  if (taskIds.length > 100) throw new Error('Native card count window exceeds its bound');
  const counts = new Map<string, { subtasks: { done: number; total: number }; messages: number }>();
  if (!taskIds.length) return counts;
  const task = schema.projectWorkItems, link = schema.projectObjectLinks, discussion = schema.projectTaskDiscussions, message = schema.projectMessages;
  const subtask = alias(task, 'card_subtask');
  const ids = [...taskIds];
  const subtasks = db.select({ parentId: link.toId,
    total: sql<number>`count(*)::integer`.as('subtask_total'),
    done: sql<number>`(count(*) FILTER (WHERE ${subtask.status} = 'done'))::integer`.as('subtask_done'),
  }).from(link).innerJoin(subtask, eq(subtask.id, link.fromId))
    .where(and(eq(link.projectId, projectId), eq(link.role, 'part_of'), eq(link.fromType, 'work'), eq(link.toType, 'work'), inArray(link.toId, ids), isNull(subtask.creationRevertedAt)))
    .groupBy(link.toId).as('card_subtask_counts');
  const messages = db.select({ workId: discussion.workId, total: sql<number>`count(*)::integer`.as('message_total') })
    .from(discussion).innerJoin(message, eq(message.conversationId, discussion.conversationId))
    .where(and(eq(discussion.projectId, projectId), inArray(discussion.workId, ids), isNull(message.removedAt)))
    .groupBy(discussion.workId).as('card_message_counts');
  const rows = await db.select({ id: task.id, subtaskTotal: subtasks.total, subtaskDone: subtasks.done, messageTotal: messages.total })
    .from(task).leftJoin(subtasks, eq(subtasks.parentId, task.id)).leftJoin(messages, eq(messages.workId, task.id))
    .where(and(eq(task.projectId, projectId), inArray(task.id, ids)));
  for (const row of rows) counts.set(row.id, { subtasks: { done: row.subtaskDone ?? 0, total: row.subtaskTotal ?? 0 }, messages: row.messageTotal ?? 0 });
  if (counts.size !== new Set(taskIds).size) throw new Error('Missing native card count task');
  return counts;
}
