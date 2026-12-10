import { z } from 'zod';
import { AGENT_OPERATION_CLASSES, CHECKLIST_LIMITS, LABEL_COLOURS, LABEL_LIMITS, labelKey, TASK_PRIORITIES, WORK_LIMITS, WORK_STATUSES, type AgentJsonValue, type AgentOperation,
  type CreateWorkCommand, type PlaceTaskCommand, type ProposeDecisionCommand, type UpdateWorkCommand } from '@flux/contracts';
import { workRows, type Database, type DbExecutor } from '@flux/db';
import { actionAnnotations as annotations, actionId as id, actionInput as execution, actionVersion as version, materialSources, nativeActionExecutor,
  type ActionInput } from './action-execution.js';
import type { AgentToolRegistry, ToolCall } from './tool-registry.js';
import { DomainError, InvalidInputError, taskDueOn } from '@flux/core';
import { spacePerson } from './space-person.js';
import { toolError, toolResult } from './tool-results.js';
import { withAgentConnection } from './context.js';

const text = (maximum: number) => z.string().min(1).max(maximum);
const ids = z.array(id).max(WORK_LIMITS.links);
/** The words of a new task's checklist items (C-89), at most 20 of 1 to 1,000 characters. */
const checklist = z.array(text(CHECKLIST_LIMITS.text)).max(CHECKLIST_LIMITS.items);
const priority = z.enum(TASK_PRIORITIES);
/** The labels of a task by their names in its space (an id also fits, as the change keeps ids); at most 10. */
const labels = z.array(text(Math.max(LABEL_LIMITS.name, 36))).max(LABEL_LIMITS.perTask);
const dependencyIds = z.array(id).max(WORK_LIMITS.dependencies);

/** Native work actions through the shared one-transaction executor (`action-execution.ts`): the owner's rights, Ask me first and the change log. */
const waitingOnDecisionId = id.describe('Optional: the one decision (of this project, still proposed) a blocked task waits for. When it is accepted the task goes back to Doing by itself. Blocked tasks only; a task waits for one thing.');
const waitingOnTaskId = id.describe('Optional: the one other task (of this project, not done) a blocked task waits for. When it is done the task goes back to Doing by itself. Blocked tasks only; a task waits for one thing.');
/** The one thing a task waits for besides a person (#868), from the two ids a tool takes; `undefined` leaves it, `null` clears it. */
function waitingOnOf(decision: string | null | undefined, task: string | null | undefined): { kind: 'decision' | 'task'; id: string } | null | undefined {
  if (decision && task) throw new InvalidInputError('A task waits for one thing: give a decision or a task, not both');
  if (decision) return { kind: 'decision', id: decision };
  if (task) return { kind: 'task', id: task };
  return decision === null || task === null ? null : undefined;
}
/** A person of the space by name or user id (#1160), resolved by `spacePerson` before the change is prepared. */
const person = z.string().min(1).max(200);
/** The people who own a task (#1669): everyone who is to do it, each by name or user id. */
const owners = z.array(person).max(WORK_LIMITS.owners);
const waitingFor = person.describe('Optional: the one person a blocked task waits for, a person of this space by their name as Flux shows it or their user id. They get an Inbox item. Blocked tasks only.');
/** The day a task is due (#488), as a person sets it: checked by the same rule (a real calendar day, 1970-9999). */
const dueOn = z.string().max(10).describe('Optional: the day the task is due, as YYYY-MM-DD.');
/** How a task repeats (#1698, C-94): every N days, weeks (on weekdays 1 Monday to 7 Sunday) or months (on a day of the month). */
const everyN = z.number().int().min(1).max(99);
const repeat = z.discriminatedUnion('unit', [
  z.strictObject({ unit: z.literal('day'), every: everyN }),
  z.strictObject({ unit: z.literal('week'), every: everyN, weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7) }),
  z.strictObject({ unit: z.literal('month'), every: everyN, monthDay: z.number().int().min(1).max(31) }),
]).describe('Optional: how the task repeats. {unit: "day", every: 1} is every day; {unit: "week", every: 1, weekdays: [1,2,3,4,5]} every weekday and {unit: "week", every: 2, weekdays: [5]} every 2 weeks on Friday '
  + '(1 Monday to 7 Sunday); {unit: "month", every: 1, monthDay: 31} every month on the 31st (the last day of a shorter month). When the task is finished (not dropped) the next one appears in To do, due on the next day of the rule, with '
  + 'the same words, owners, labels and priority and an unticked checklist. A repeating task has a due day: without dueOn it gets today. null (when changing) stops the repeat.');

/**
 * A task change's fields as the change keeps them: the people it names as ids (#1160), a name resolved among the people of the space now, so
 * the call the owner's Approve repeats is the one they saw (an Approve resolves nothing again), and its due day checked (#1161).
 */
async function people<T extends Record<string, unknown>>(db: Database, call: ToolCall, projectId: string, fields: T, keys: readonly (keyof T & string)[]): Promise<T> {
  // A due day is checked as a person's is (#488) before anything is prepared, so a change that would wait never waits for a date it cannot set.
  if (fields.dueOn !== undefined) taskDueOn(fields.dueOn);
  if (call.claims.approval) return fields;
  const resolved: Record<string, unknown> = { ...fields };
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === 'string') resolved[key] = await spacePerson(db, call.claims, projectId, value);
    else if (Array.isArray(value)) {
      const ids: string[] = [];
      for (const one of value as string[]) ids.push(await spacePerson(db, call.claims, projectId, one));
      resolved[key] = [...new Set(ids)];
    }
  }
  return resolved as T;
}
/**
 * The ids of the labels a tool names (#1694): a label of the space by its name, whatever its case, or by its id. A name no label has is
 * refused in words that say what to do, whether or not such a label exists in another space. The change keeps the ids (like a person's),
 * so the call its owner's Approve repeats is the one they saw; an Approve resolves nothing again.
 */
export async function labelIdsOf(db: Database, call: ToolCall, projectId: string, given: readonly string[]): Promise<string[]> {
  if (call.claims.approval) return [...given];
  return withAgentConnection(db, call.claims, 'read', projectId, async ({ tx }) => {
    const known = await workRows(tx as unknown as DbExecutor).listLabels(projectId);
    const ids: string[] = [];
    for (const one of given) {
      const label = known.find((item) => item.id === one.trim().toLowerCase()) ?? known.find((item) => labelKey(item.name) === labelKey(one));
      if (!label) throw new DomainError(404, 'LABEL_NOT_IN_SPACE', `This space has no label "${one}". Read its labels with flux_list_labels, or make one with flux_create_label first`);
      ids.push(label.id);
    }
    return [...new Set(ids)];
  });
}
const human = (id: string) => ({ kind: 'human' as const, id });
/** The input with the people it names as ids, and the call the change keeps with them (`assistantCall`, set by the change tool's wrapper). */
function withPeople(input: ActionInput, part: 'task' | 'changes', fields: Record<string, unknown>): ActionInput {
  const call = input.assistantCall;
  return call ? { ...input, assistantCall: { ...call, args: { ...call.args, [part]: { ...(call.args[part] as Record<string, unknown>), ...fields } } } } : input;
}

export function registerAgentWorkActions(tools: AgentToolRegistry, db: Database) {
  const execute = ({ claims }: ToolCall) => nativeActionExecutor(db, claims);
  const register = (operation: AgentOperation) => tools.forAccess('write', { operation, classes: AGENT_OPERATION_CLASSES[operation] });

  register('work.create').registerTool('flux_create_task', {
    title: 'Create a project task',
    description: 'Create one native Flux task with its owners (the people of this space who are to do it, by name or user id), due day, a checklist (the words of its items, '
      + 'which people and agents tick), how it repeats (repeat: every day, weekday, week, 2 weeks, month or custom), a priority (urgent, high, normal or low; normal when left out), labels (names of labels of this space; read them with flux_list_labels), '
      + 'same-project prerequisites and, only for a task made from an item of a plan page you read, a plan intent. A plan intent names one exact current '
      + 'plan material revision and a key: repeating the same task for it returns the existing task instead of a duplicate. Leave it out otherwise. '
      + 'The cited source material revisions are linked to the task and must still be current.',
    inputSchema: z.strictObject({ ...execution(), task: z.strictObject({
      title: text(WORK_LIMITS.title), outcome: z.string().max(WORK_LIMITS.outcome).optional(),
      status: z.enum(WORK_STATUSES).optional(), blocker: z.string().max(WORK_LIMITS.blocker).optional(),
      owners: owners.describe('Optional: everyone who is to do it, each a person of this space by their name as Flux shows it ("Bogdan Wiśniewski", or "Bogdan" '
        + 'when nobody else there is called that) or their user id: your owner, or the people the conversation gives the task to; name several when several '
        + 'people are to do it. It is made at once and they are told.').optional(),
      waitingFor: waitingFor.optional(), waitingOnDecisionId: waitingOnDecisionId.optional(), waitingOnTaskId: waitingOnTaskId.optional(),
      dueOn: dueOn.optional(), repeat: repeat.optional(), checklist: checklist.optional(), priority: priority.optional(), labels: labels.optional(), dependencyIds: dependencyIds.optional(),
      parentTaskId: id.describe('Optional: make this a subtask of this task of the project.').optional(),
      sourceMessageId: id.describe('Optional: the message of this project this task was made from. It is kept as the task\'s source, so the task opens it in context and the message shows the task.').optional(),
      // A real local model (Qwen3.8-27B, 2026-11-20) filled a field it was told nothing about with a zero id and repeated the refused call: say when.
      planIntent: z.strictObject({ materialId: id, version, intentKey: text(WORK_LIMITS.intentKey) })
        .describe('Only for a task made from an item of a plan page (a Wiki material) you read: its materialId and version, and a key for the item. Leave it out for any other task.').optional(),
    }) }),
    annotations,
  }, async ({ task: { waitingOnDecisionId: onDecision, waitingOnTaskId: onTask, sourceMessageId, parentTaskId, ...named }, ...called }, call) => {
    try {
      const { owners: owning, waitingFor: waiting, labels: labelNames, ...task } = await people(db, call, called.projectId, named, ['owners', 'waitingFor']);
      const labelIds = labelNames ? await labelIdsOf(db, call, called.projectId, labelNames) : undefined;
      const input = withPeople(called, 'task', { ...(owning ? { owners: owning } : {}), ...(waiting ? { waitingFor: waiting } : {}), ...(labelIds ? { labels: labelIds } : {}) });
      const waitingOn = waitingOnOf(onDecision, onTask);
      // #844: a task made from a message keeps it as its source, for people and agents alike (the message must be in this project).
      const sources = [...(materialSources(input).sources ?? []), ...(sourceMessageId ? [{ type: 'message' as const, id: sourceMessageId }] : [])];
      const created: CreateWorkCommand = { ...task, ...(labelIds?.length ? { labelIds } : {}), ...(owning ? { owners: owning.map(human) } : {}),
        ...(waiting ? { waitingFor: { kind: 'human', id: waiting } } : {}), ...(waitingOn ? { waitingOn } : {}), ...(sources.length ? { sources } : {}), ...(parentTaskId ? { parentId: parentTaskId } : {}) };
      return toolResult(await execute(call)(input, 'work.create', null, created as unknown as AgentJsonValue, async ({ work: native, agent }) => {
        const work = await native.createWork(agent, input.projectId, created);
        return { value: { workId: work.id, number: work.number, version: work.version }, postconditions: [{ kind: 'work', id: work.id, version: work.version }] };
      }));
    } catch (error) { return toolError(error); }
  });

  register('work.update').registerTool('flux_update_task', {
    title: 'Change a project task',
    description: 'Change one existing native Flux task at the exact version you last read: title, outcome, status, blocker, who it waits for (waitingFor, a person of this space by name or user id, or waitingOnDecisionId / waitingOnTaskId; blocked tasks only, one thing: the task goes back to Doing by itself when it is resolved), '
      + 'its due day (dueOn, YYYY-MM-DD; null clears it, and a repeating task needs one), how it repeats (repeat; null stops it), finishing it with an optional one-line cameOfIt (dropped: true when it was dropped, not finished), '
      + 'the people who own it (owners: everyone who is to do it, replacing the people among its owners; the agents among them stay), '
      + 'its priority (urgent, high, normal or low), its labels (names of labels of this space, replacing the task\'s; [] takes them all off), what it is part of '
      + '(parentTaskId, a task of the project or null to make it a task of its own, within your owner\'s rights) or prerequisites (replaces the set). '
      + 'The checklist changes with flux_add_checklist_item and flux_tick_checklist_item, not here. '
      + 'A changed task is a version conflict; read it again. '
      + 'Starting or finishing requires every prerequisite to be done. A plan intent cannot be changed.',
    inputSchema: z.strictObject({ ...execution(), workId: id, expectedVersion: version, changes: z.strictObject({
      title: text(WORK_LIMITS.title).optional(), outcome: z.string().max(WORK_LIMITS.outcome).optional(),
      status: z.enum(WORK_STATUSES).optional(), blocker: z.string().max(WORK_LIMITS.blocker).nullable().optional(),
      waitingFor: waitingFor.nullable().optional(), waitingOnDecisionId: waitingOnDecisionId.nullable().optional(), waitingOnTaskId: waitingOnTaskId.nullable().optional(),
      dueOn: dueOn.nullable().optional(), repeat: repeat.nullable().optional(),
      owners: owners.describe('Optional: everyone who is to do it, each a person of this space by name or user id. It replaces the people who own the '
        + 'task; [] leaves it to nobody. On your owner\'s task a person you add is told at once; on anyone else\'s the change waits for your owner\'s OK.').optional(),
      dropped: z.boolean().optional().describe('With status done: the task was dropped, not finished.'),
      cameOfIt: z.string().max(WORK_LIMITS.cameOfIt).nullable().optional().describe('With status done: one line, what came of it. It is also written in the task\'s discussion.'),
      priority: priority.optional(), labels: labels.optional(),
      parentTaskId: id.nullable().optional().describe('Optional: the task of this project this one is part of (a subtask); null makes it a task of its own. A subtask cannot have subtasks.'),
      dependencyIds: dependencyIds.optional(),
    }) }),
    annotations,
  }, async ({ workId, expectedVersion, changes: named, ...called }, call) => {
    try {
      const changes = await people(db, call, called.projectId, named, ['waitingFor', 'owners']);
      const labelIds = changes.labels ? await labelIdsOf(db, call, called.projectId, changes.labels) : undefined;
      const input = withPeople(called, 'changes', { ...(changes.waitingFor ? { waitingFor: changes.waitingFor } : {}), ...(changes.owners ? { owners: changes.owners } : {}),
        ...(labelIds ? { labels: labelIds } : {}) });
      const { waitingFor: waiting, waitingOnDecisionId: onDecision, waitingOnTaskId: onTask, owners: owning, labels: _names, parentTaskId, ...rest } = changes;
      void _names;
      const waitingOn = waitingOnOf(onDecision, onTask);
      const update: UpdateWorkCommand = { ...rest, ...(labelIds ? { labelIds } : {}), ...(parentTaskId === undefined ? {} : { parentId: parentTaskId }),
        ...(waiting === undefined ? {} : { waitingFor: waiting === null ? null : { kind: 'human', id: waiting } }),
        ...(waitingOn === undefined ? {} : { waitingOn }), ...(owning ? { owners: owning.map(human) } : {}) };
      return toolResult(await execute(call)(input, 'work.update', workId, { expectedVersion, changes: update } as unknown as AgentJsonValue,
        async ({ work: native, agent }) => {
          // The tool names people only: the agents among the task's owners keep their place (#1669).
          const agents = update.owners ? (await native.getWork(agent, workId)).owners.filter((owner) => owner.kind === 'agent').map((owner) => ({ kind: owner.kind, id: owner.id })) : [];
          const work = await native.updateWork(agent, workId, update.owners ? { ...update, owners: [...update.owners, ...agents] } : update, expectedVersion);
          return { value: { workId: work.id, number: work.number, version: work.version }, postconditions: [{ kind: 'work', id: work.id, version: work.version }] };
        }));
    } catch (error) { return toolError(error); }
  });

  // C-93 (#1756): a task's place in its column is the space's, put by the same command as a person's drag (`placeTask`: the same write check, no version,
  // the space's order lock). The task itself does not change, so there is no version to read first and nothing to Undo.
  register('work.place').registerTool('flux_place_task', {
    title: 'Put a task above or below another',
    description: 'Put one task above (before) or below (after) another task of its column, one with the same status, or at the top or the bottom of it (edge). Give exactly one of before, after or edge. '
      + 'The order is shared by everyone in the space, like a drag on the board; the task itself does not change and needs no version. Read the order with flux_list_work, which lists each column from top to bottom. '
      + 'A task that left the column meanwhile is TASK_ORDER_TARGET_MOVED: read the list again.',
    inputSchema: z.strictObject({ ...execution(), workId: id, before: id.optional().describe('Put the task right above this one.'), after: id.optional().describe('Put the task right below this one.'),
      edge: z.enum(['top', 'bottom']).optional().describe('Put the task first or last of its column.') }),
    annotations,
  }, async ({ workId, before, after, edge, ...input }, call) => {
    try {
      const given = [before, after, edge].filter((one) => one !== undefined).length;
      if (given !== 1) throw new InvalidInputError('Give exactly one of before, after or edge');
      const command: PlaceTaskCommand = before ? { before } : after ? { after } : { edge: edge! };
      return toolResult(await execute(call)(input, 'work.place', workId, command as unknown as AgentJsonValue, async ({ work: native, agent }) => {
        const work = await native.placeTask(agent, workId, command);
        return { value: { workId: work.id, number: work.number, status: work.status, version: work.version }, postconditions: [] };
      }));
    } catch (error) { return toolError(error); }
  });

  // C-89: the items of a task's checklist. They carry no version: each is made on the list as it is, so two ticks at once both land.
  register('work.checklist.add').registerTool('flux_add_checklist_item', {
    title: 'Add an item to a task\'s checklist',
    description: 'Add one item (1 to 1,000 characters) at the end of a task\'s checklist, which has at most 20 items. People and agents tick the items; the task is not finished '
      + 'by ticking them. Read the items with flux_get_work. You cannot edit or delete an item: people do.',
    inputSchema: z.strictObject({ ...execution(), workId: id, text: text(CHECKLIST_LIMITS.text) }),
    annotations,
  }, async ({ workId, text: words, ...input }, call) => {
    try {
      return toolResult(await execute(call)(input, 'work.checklist.add', workId, { text: words }, async ({ work: native, agent }) => {
        const work = await native.addChecklistItem(agent, workId, { text: words });
        return { value: { workId: work.id, number: work.number, version: work.version, itemId: work.checklist.at(-1)?.id ?? null },
          postconditions: [{ kind: 'work', id: work.id, version: work.version }] };
      }));
    } catch (error) { return toolError(error); }
  });

  register('work.checklist.tick').registerTool('flux_tick_checklist_item', {
    title: 'Tick an item of a task\'s checklist',
    description: 'Tick one item of a task\'s checklist (done true, the default) or untick it (done false). The tick names you, as your owner\'s agent, and the time; it writes no '
      + 'message in the task\'s discussion, so say in it what you want people to read. Ticking every item does not finish the task.',
    inputSchema: z.strictObject({ ...execution(), workId: id, itemId: id, done: z.boolean().optional() }),
    annotations,
  }, async ({ workId, itemId, done, ...input }, call) => {
    try {
      return toolResult(await execute(call)(input, 'work.checklist.tick', workId, { itemId, done: done ?? true }, async ({ work: native, agent }) => {
        const work = await native.changeChecklistItem(agent, workId, itemId, { done: done ?? true });
        return { value: { workId: work.id, number: work.number, version: work.version, itemId, done: work.checklist.find((item) => item.id === itemId)?.done ?? false },
          postconditions: [{ kind: 'work', id: work.id, version: work.version }] };
      }));
    } catch (error) { return toolError(error); }
  });

  // C-94 (#1697): a reminder is a person's own. The agent sets its OWNER's, through the owner's rights, never another person's.
  register('work.reminder.set').registerTool('flux_set_reminder', {
    title: 'Remind your owner of a task',
    description: 'Set a reminder for your owner on one task they can read: at a moment with its offset (such as 2026-12-11T09:00:00+01:00, at least a minute and at most a year ahead). '
      + 'At that time it is an item in their Inbox, "Reminder · #1 …", and a push if their notifications allow it. It is only theirs: nobody else sees or is told it, and it changes nothing '
      + 'of the task. Setting it again moves it; at null clears it. You cannot remind anyone else.',
    inputSchema: z.strictObject({ ...execution(), workId: id, at: z.string().max(40).nullable() }),
    annotations,
  }, async ({ workId, at, ...input }, call) => {
    try {
      return toolResult(await execute(call)(input, 'work.reminder.set', workId, { at }, async ({ work: native }) => {
        const owner = { kind: 'human' as const, id: call.claims.ownerUserId };
        const reminder = at === null ? await native.clearReminder(owner, workId) : await native.setReminder(owner, workId, { at });
        return { value: { workId, reminderAt: reminder.reminder?.at ?? null }, postconditions: [] };
      }));
    } catch (error) { return toolError(error); }
  });

  // C-89: a label for the space. Anyone who can change its tasks makes one; renaming and deleting are people's, in Space settings.
  register('label.create').registerTool('flux_create_label', {
    title: 'Create a label of the space',
    description: 'Make one label of this space: a name (1 to 40 characters, unique in the space whatever its case) and a colour (teal, indigo, ochre, clay, sage, plum or grey). '
      + 'Read the space\'s labels first with flux_list_labels. Then give it to a task by its name with flux_create_task or flux_update_task. You cannot rename or delete a label: people do.',
    inputSchema: z.strictObject({ ...execution(), name: text(LABEL_LIMITS.name), colour: z.enum(LABEL_COLOURS) }),
    annotations,
  }, async ({ name, colour, ...input }, call) => {
    try {
      return toolResult(await execute(call)(input, 'label.create', null, { name, colour }, async ({ work: native, agent }) => {
        const label = await native.createLabel(agent, input.projectId, { name, colour });
        return { value: { labelId: label.id, name: label.name, colour: label.colour }, postconditions: [] };
      }));
    } catch (error) { return toolError(error); }
  });

  register('work.creation.revert').registerTool('flux_undo_task_creation', {
    title: 'Undo your unused task creation',
    description: 'Undo only a native task you created, while its complete creation baseline is unchanged and no persisted use exists. '
      + 'Needs the current task version. Taking a task back is a deletion, so it waits for your owner\'s OK. '
      + 'The task remains as read-only history with a creation-undone notice; repeating the same command returns its receipt.',
    inputSchema: z.strictObject({ ...execution(), workId: id, expectedVersion: version }),
    annotations: { ...annotations, destructiveHint: true },
  }, async ({ workId, expectedVersion, ...input }, call) => {
    try {
      return toolResult(await execute(call)(input, 'work.creation.revert', workId, { expectedVersion }, async ({ work: native, agent }) => {
        const reverted = await native.undoTaskCreation(agent, workId, { clientCommandId: input.clientCommandId, expectedVersion });
        return { value: { workId, number: reverted.work.number, noticeId: reverted.noticeId, clientCommandId: reverted.clientCommandId, version: reverted.work.version },
          postconditions: [{ kind: 'work', id: workId, version: reverted.work.version }] };
      }));
    } catch (error) { return toolError(error); }
  });

  register('decision.propose').registerTool('flux_propose_decision', {
    title: 'Propose a project decision',
    description: 'Propose one decision with its rationale, the tasks it affects and, optionally, the accepted decision it would '
      + 'replace. It stays proposed: an agent can never accept or reject a decision; a person with write access decides. The cited source material revisions are linked and must '
      + 'still be current.',
    inputSchema: z.strictObject({ ...execution(), decision: z.strictObject({
      title: text(WORK_LIMITS.title), rationale: z.string().max(WORK_LIMITS.rationale).optional(),
      supersedes: id.optional(), affects: ids.optional(),
    }) }),
    annotations,
  }, async ({ decision, ...input }, call) => {
    try {
      const proposed: ProposeDecisionCommand = { ...decision, ...materialSources(input) };
      return toolResult(await execute(call)(input, 'decision.propose', null, proposed as unknown as AgentJsonValue, async ({ work: native, agent }) => {
        const created = await native.proposeDecision(agent, input.projectId, proposed);
        return { value: { decisionId: created.id, version: created.version },
          postconditions: [{ kind: 'decision', id: created.id, version: created.version }] };
      }));
    } catch (error) { return toolError(error); }
  });
}
