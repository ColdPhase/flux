import type { AgentOperation } from '@flux/contracts';

/**
 * The kind of the exact project object a change targets, or null for a create. Command targets name native containers: the
 * task, the doc, or the project conversation a reply joins. Private and direct-message objects are never project objects.
 */
export function agentOperationTarget(operation: AgentOperation): 'work' | 'doc' | 'conversation' | null {
  // #153: a unit is created for an exact native task of this project. #238: an agent undoes its own unused task.
  if (operation === 'work.update' || operation === 'cowork.unit.create' || operation === 'work.creation.revert' || operation === 'work.checklist.add' || operation === 'work.checklist.tick' || operation === 'work.reminder.set' || operation === 'work.place') return 'work';
  if (operation === 'doc.update' || operation === 'doc.delete' || operation === 'doc.move' || operation === 'doc.comment.reply') return 'doc';
  return operation === 'conversation.reply' ? 'conversation' : null;
}
