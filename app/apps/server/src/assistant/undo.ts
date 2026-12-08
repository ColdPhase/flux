import { randomUUID } from 'node:crypto';
import { accessReader, assistantChangeRows, assistantRemovalRows, fileRows, taskGraphRows, type AssistantChangeRow, type DbExecutor, type Removal, type Database } from '@flux/db';
import type { UpdateWorkCommand } from '@flux/contracts';
import { DomainError, requireSpaceAi, restorableFields, SpaceAiOffError, type Principal, type UndoRecord } from '@flux/core';
import { cancelOwnerAssistantUnitInTransaction } from '../co-work/assistant-units.js';
import { nativeDocsInEventSession } from '../docs/adapters.js';
import { nativeWorkInEventSession } from '../work/adapters.js';
import { transactionEventSession } from '../work/transaction-events.js';

// Undo of one applied assistant change (F-027 AST-6, A4 #404): a compensating, versioned write by the owner
// through the same native commands a person uses, only where the fields the assistant changed are untouched
// since. Anything else changes nothing and says "Changed since. Open it". Nothing is rolled back in place: the
// earlier text or value becomes a new version, so the history keeps both.

export interface UndoResult { done: boolean; message: string | null }
export const CHANGED_SINCE = 'Changed since. Open it';
export const NOT_UNDOABLE = 'This one can’t be undone';
/** The changes whose Undo removes something no person can remove (#68), or a page (#1021, which a person deletes after an OK): they follow the space's AI switch (AG-10), as the assistant's work does. */
export const REMOVAL_OPERATIONS: ReadonlySet<string> = new Set(['doc.create', 'decision.propose', 'conversation.create', 'conversation.reply']);
export const requireAiOn = (db: Database, projectId: string) => db.transaction(async (tx) => { await requireSpaceAi(accessReader(tx as DbExecutor), projectId); });
class Since extends Error { constructor(readonly message: string = CHANGED_SINCE) { super(message); } }


/**
 * Restores one change inside one transaction; a refusal rolls the whole transaction back and writes nothing. `by` is whoever
 * undoes it, the owner or anyone who may edit the object, and every write is theirs, under their own rights (AST-6 "Undo").
 */
export async function undoChange(db: Database, row: AssistantChangeRow, by: Principal, byName: string, ownerName: string): Promise<UndoResult> {
  const owner = by;
  const record = (row.receipt as { undo?: UndoRecord } | null)?.undo;
  if (!record || (row.state !== 'applied' && row.state !== 'applied_after_wait')) return { done: false, message: NOT_UNDOABLE };
  try {
    await db.transaction(async (tx) => {
      const rows = assistantChangeRows(tx as DbExecutor);
      const session = transactionEventSession(tx);
      const locked = await rows.lock(row.id);
      if (!locked || (locked.state !== 'applied' && locked.state !== 'applied_after_wait')) throw new Since('Already undone');
      const work = nativeWorkInEventSession(tx, session);
      const docs = nativeDocsInEventSession(tx, session);
      const { plan } = record;
      let removal: Removal | null = null;
      let restoredVersion: number | null = null;
      const id = row.objectId;
      // "Ada undid their assistant's change", or "Jonas undid Ada's assistant's change" when someone else takes it back.
      const reason = `Undo: ${byName} undid ${by.id === row.ownerUserId ? 'their' : `${ownerName}'s`} assistant's change`;
      const gone = (value: unknown) => { if (!value) throw new Since('Already gone'); return value as NonNullable<typeof value>; };
      if (!id) throw new Since(NOT_UNDOABLE);
      switch (row.operation) {
        case 'work.create': {
          const current = gone(await rows.work(id!)) as { version: number };
          await work.undoTaskCreation(owner, id!, { clientCommandId: randomUUID(), expectedVersion: current.version });
          break;
        }
        case 'work.update': {
          if (plan.kind !== 'fields') throw new Since(NOT_UNDOABLE);
          const task = gone(await rows.work(id!)) as NonNullable<Awaited<ReturnType<typeof rows.work>>>;
          const current = { ...task, waitingFor: task.waitingForUserId } as unknown as Record<string, unknown> & { version: number };
          const { restore, changedSince } = restorableFields(plan.fields, current);
          if (changedSince.length) throw new Since();
          // `restore` puts back what was there: it posts no blocker again and tells nobody they are waited for again (#550).
          const { waitingFor, waitingOn, ...rest } = restore;
          const [waitKind, waitId] = typeof waitingOn === 'string' ? waitingOn.split(':') : [];
          await work.updateWork(owner, id!, { ...rest, ...(waitingFor === undefined ? {} : { waitingFor: waitingFor ? { kind: 'human' as const, id: String(waitingFor) } : null }),
            ...(waitingOn === undefined ? {} : { waitingOn: waitKind && waitId ? { kind: waitKind as 'decision' | 'task', id: waitId } : null }),
            restore: true } as UpdateWorkCommand, current.version);
          break;
        }
        case 'doc.update': {
          if (plan.kind !== 'doc' || !row.beforeVersion || !row.afterVersion) throw new Since(NOT_UNDOABLE);
          const [current, before, after] = [gone(await rows.doc(id!)) as Record<string, unknown> & { version: number },
            gone(await rows.docVersion(id!, row.beforeVersion)) as Record<string, unknown>, gone(await rows.docVersion(id!, row.afterVersion)) as Record<string, unknown>];
          const fields = Object.fromEntries(plan.fields.map((key) => [key, { before: before[key], after: after[key] }]));
          const { restore, changedSince } = restorableFields(fields, current);
          if (changedSince.length) throw new Since();
          // The version this Undo writes is kept in the receipt: the Undo of the page's creation counts it as the assistant's own (#1021).
          // Only a version newer than the one it started from is this Undo's: a save that changes nothing returns the page as it is.
          const restored = (await docs.updateDoc(owner, id!, restore, current.version, reason)).version;
          if (restored > current.version) restoredVersion = restored;
          break;
        }
        case 'doc.move': {
          // Back where it was (C-83), while it is still where the agent put it and the page it was under is still there.
          if (plan.kind !== 'place') throw new Since(NOT_UNDOABLE);
          const page = gone(await rows.doc(id!)) as { parentId: string | null };
          if ((page.parentId ?? null) !== plan.parentId) throw new Since();
          if (plan.from.parentId && !await rows.doc(plan.from.parentId)) throw new Since('Already gone');
          await docs.moveDoc(owner, id!, { parentId: plan.from.parentId, after: plan.from.after });
          break;
        }
        case 'cowork.unit.create': {
          if (plan.kind !== 'handoff') throw new Since(NOT_UNDOABLE);
          const cancelled = await cancelOwnerAssistantUnitInTransaction(tx, by, { workspaceId: row.workspaceId, projectId: row.projectId,
            assistantConnectionId: String((row.receipt as { assistantConnectionId?: string } | null)?.assistantConnectionId ?? ''), taskId: plan.taskId,
            unitId: plan.unitId, creationVersion: plan.creationVersion });
          if (cancelled.result === 'started') throw new Since(`Your ${cancelled.recipient} already started. Open the task`);
          if (cancelled.result !== 'cancelled') throw new Since();
          break;
        }
        case 'doc.create': {
          // A page the assistant started (#1021): deleted through the page delete (#941) while only this agent has written it and nothing uses it.
          if (plan.kind !== 'removal' || !id) throw new Since(NOT_UNDOABLE);
          await requireSpaceAi(accessReader(tx as DbExecutor), row.projectId, { lock: true });
          // The page's row, then its shared copy, as every writer takes them; the task graph is taken by the delete itself, after the page.
          const page = await assistantRemovalRows(tx as DbExecutor).untouchedDoc({ docId: id, agentId: row.agentId, ownerUserId: row.ownerUserId });
          if (!page.ok) throw new Since(page.why === 'foreign' ? NOT_UNDOABLE : page.reason);
          await docs.deleteDoc(owner, id, page.version);
          await session.record(by, row.workspaceId, 'project.assistant_change_undone.v1', row.projectId,
            { changeId: row.id, objectType: row.objectType, objectId: id });
          removal = { ok: true, snapshot: { projectId: row.projectId, version: page.version } };
          break;
        }
        case 'decision.propose': case 'conversation.create': case 'conversation.reply': {
          // The things no person can remove (#68 closeout): taken back only if the assistant made it in this run and nobody has used it.
          if (plan.kind !== 'removal' || !id) throw new Since(NOT_UNDOABLE);
          // AG-10 and F-030: with AI off in the space (every encrypted one) nothing of the assistant's is touched; the policy row is held while it happens.
          await requireSpaceAi(accessReader(tx as DbExecutor), row.projectId, { lock: true });
          // The project's task graph first, as every work path takes it (a reply in a task's discussion, a task being written, a
          // decision being accepted): then the object, its thread and the task are locked in their order, never the reverse, and what a
          // person cites at the same moment is either already committed when "used since" is read or waits for this Undo.
          await taskGraphRows(tx as DbExecutor).lockTaskGraphs([row.projectId]);
          const removals = assistantRemovalRows(tx as DbExecutor);
          const taken: Removal = row.operation === 'decision.propose' ? await removals.removeDecision({ decisionId: id, agentId: row.agentId, version: plan.version ?? null })
            : await removals.removeMessage({ messageId: id, agentId: row.agentId, byOwner: plan.thread === true });
          if (!taken.ok) throw new Since(taken.why === 'foreign' ? NOT_UNDOABLE : taken.reason);
          await session.record(by, row.workspaceId, 'project.assistant_change_undone.v1', row.projectId,
            { changeId: row.id, objectType: row.objectType, objectId: id });
          removal = taken;
          break;
        }
        case 'answer.picture.attach': case 'answer.file.attach': {
          // A picture on an answer (#1217, C-59): the asker's staged file, removed while the answer is still theirs alone. Shown, it is an
          // attachment of the asker's own message, which they edit or delete; nobody else ever saw the private answer to take it back.
          if (by.id !== row.ownerUserId) throw new Since(NOT_UNDOABLE);
          const files = fileRows(tx as DbExecutor);
          const [file] = await files.lockFiles([id!]);
          if (!file) throw new Since('Already gone');
          if (file.messageId !== null) throw new Since('Already posted with Show everyone. Delete or edit that message instead');
          // A file an agent put in a Wiki page (C-85) is the page's: History may show it, so it stays while the page does.
          if (file.docId) throw new Since('It is part of the page now. Remove it from the page\'s text instead');
          if (!await files.removeUnpublished(id!)) throw new Since('Already gone');
          break;
        }
        default: throw new Since(NOT_UNDOABLE);
      }
      const decidedAt = new Date();
      // What was taken back leaves nothing of its text behind in the log: a message loses its excerpt too (the hash and length stay).
      const scrubbed = removal?.ok ? { preparedCommand: null,
        ...(row.operation.startsWith('conversation.') ? { objectTitle: '', receipt: { ...(locked.receipt ?? {}), undo: { ...record, after: null } } } : {}) } : {};
      await rows.update(row.id, { state: 'undone', decidedBy: owner.id, decidedAt, ...scrubbed,
        receipt: { ...((scrubbed as { receipt?: Record<string, unknown> }).receipt ?? locked.receipt ?? {}), undone: { by: owner.id, at: decidedAt.toISOString(), ...(removal?.ok ? { removed: removal.snapshot } : {}), ...(restoredVersion ? { version: restoredVersion } : {}) } } as never });
      await session.flushEvents();
    });
    return { done: true, message: null };
  } catch (error) {
    if (error instanceof Since) return { done: false, message: error.message };
    if (error instanceof SpaceAiOffError) throw error;
    // A domain refusal (a task already in use, a page someone else holds) is the same truth: it changed.
    if (error instanceof DomainError || (error instanceof Error && 'status' in error)) return { done: false, message: CHANGED_SINCE };
    throw error;
  }
}
