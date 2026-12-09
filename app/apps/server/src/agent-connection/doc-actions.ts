import { z } from 'zod';
import { AGENT_OPERATION_CLASSES, DOC_LIMITS, type AgentJsonValue, type AgentOperation } from '@flux/contracts';
import { assistantChangeRows, type DbExecutor, type Database, type Transaction } from '@flux/db';
import { RuleViolationError } from '@flux/core';
import { actionAnnotations as annotations, actionId as id, actionInput, actionVersion as version, nativeActionExecutor } from './action-execution.js';
import type { FluxMcpClaims } from './context.js';
import type { AgentToolRegistry, ToolCall } from './tool-registry.js';
import { toolError, toolResult } from './tool-results.js';

const execution = actionInput();
const title = z.string().min(1).max(DOC_LIMITS.title);
const body = z.string().max(DOC_LIMITS.body).describe('Markdown, the document only: a question to the people or what you will do next belongs in your answer, never in the page. '
  + 'A table row is one line. [label](flux:<type>/<id>) refers to an object of this project; anything else renders as not available.');
/**
 * A Wiki page is a document, not a turn of the chat (C-80, #1659): the result of a save says where the conversation goes on, so a closing
 * question ("Shall I prepare …?") stays out of the page.
 */
const SAVED = 'Saved. The page holds the document only: say anything for the people who asked (a question, what comes next) in your answer.';
const reason = z.string().max(DOC_LIMITS.reason).describe('Why this version was made; generated from the change when omitted.');

/**
 * Changes to the project wiki through the canonical doc commands (#112), in the same one-transaction
 * executor as the work actions. The agent is the real author of every version it saves. A doc is a project
 * object only: private drafts and notes are never a target, a source or a publication path.
 */
export function registerAgentDocActions(tools: AgentToolRegistry, db: Database) {
  const execute = ({ claims }: ToolCall) => nativeActionExecutor(db, claims);
  /** An assistant's version says whose request it was: "Asked by Ada: …" (F-027 AST-6 "Versioned"). An agent's reason is its own words. */
  const reasoned = async (claims: FluxMcpClaims, tx: Transaction, ownerUserId: string, given: string | undefined, fallback: string) => {
    if (!claims.run && !claims.approval?.runId) return given;
    const name = (await assistantChangeRows(tx as DbExecutor).names([ownerUserId])).get(ownerUserId) ?? 'their owner';
    return `Asked by ${name}: ${given?.trim() || fallback}`.slice(0, DOC_LIMITS.reason);
  };
  const register = (operation: AgentOperation) => tools.forAccess('write', { operation, classes: AGENT_OPERATION_CLASSES[operation] });
  const run = (handler: () => Promise<unknown>) => handler().then(toolResult, toolError);

  register('doc.create').registerTool('flux_create_doc', {
    title: 'Start a project wiki doc',
    description: 'Start one project doc (wiki page) as the agent, with a title and Markdown text: the document only, never a question to the people. '
      + 'With parentId it is a page under that page (after its last one); without, a top-level page (C-83). '
      + `Everyone with current project access can read it. Cited source revisions must still be current.`,
    inputSchema: z.strictObject({ ...execution, doc: z.strictObject({ title, body: body.optional(), reason: reason.optional(),
      parentId: id.optional().describe('A page of this project to put the new page under, from flux_list_docs.') }) }),
    annotations,
  }, ({ doc, ...input }, call) => run(() => execute(call)(input, 'doc.create', null, doc as unknown as AgentJsonValue, async ({ docs, agent, transaction, runtime }) => {
    const { reason: given, ...command } = doc;
    const created = await docs.createDoc(agent, input.projectId, command, await reasoned(call.claims, transaction, runtime.ownerUserId, given, 'started by their assistant'));
    return { value: { docId: created.id, version: created.version, note: SAVED },
      postconditions: [{ kind: 'doc', id: created.id, version: created.version }] };
  })));

  register('doc.update').registerTool('flux_update_doc', {
    title: 'Edit a project wiki doc',
    description: 'Save the next version of one project doc at the exact version you last read, like If-Match: a new title, '
      + 'the complete new Markdown text and a reason. Earlier versions are never rewritten. A doc changed since is '
      + 'VERSION_CONFLICT and nothing is saved: read it again with flux_get_doc. A change that alters nothing is '
      + 'DOC_UNCHANGED.',
    inputSchema: z.strictObject({ ...execution, docId: id.describe('A doc of this project, from flux_list_docs.'), expectedVersion: version,
      changes: z.strictObject({ title: title.optional(), body: body.optional(), reason: reason.optional() }) }),
    annotations,
  }, ({ docId, expectedVersion, changes, ...input }, call) => run(() => execute(call)(input, 'doc.update', docId, { expectedVersion, changes } as unknown as AgentJsonValue,
    async ({ docs, agent, transaction, runtime }) => {
      const { reason: given, ...command } = changes;
      const updated = await docs.updateDoc(agent, docId, command, expectedVersion, await reasoned(call.claims, transaction, runtime.ownerUserId, given, 'edited by their assistant'));
      // The canonical command saves no version for a change that alters nothing; such a call changes nothing.
      if (updated.version === expectedVersion) throw new RuleViolationError('The change alters nothing; no version was saved', 'DOC_UNCHANGED');
      return { value: { docId: updated.id, version: updated.version, note: SAVED },
        postconditions: [{ kind: 'doc', id: updated.id, version: updated.version }] };
    })));

  register('doc.move').registerTool('flux_move_doc', {
    title: 'Move a project wiki doc in the page tree',
    description: 'Move one wiki page in its project\'s page tree (C-83): under parentId (null: the top level), right after the page `after` '
      + '(null: first; omitted: after the last). Its text, title and versions do not change. A page cannot go under itself or under one of its '
      + 'own pages (PAGE_UNDER_ITSELF). Read the tree with flux_list_docs first.',
    inputSchema: z.strictObject({ ...execution, docId: id.describe('A doc of this project, from flux_list_docs.'),
      parentId: id.nullable().describe('The page to put it under, from flux_list_docs; null for the top level.'),
      after: id.nullable().optional().describe('A page under parentId that it goes right after; null puts it first, omitted puts it last.') }),
    annotations,
  }, ({ docId, parentId, after, ...input }, call) => run(() => execute(call)(input, 'doc.move', docId, { parentId, ...(after === undefined ? {} : { after }) } as unknown as AgentJsonValue,
    async ({ docs, agent }) => {
      const place = await docs.moveDoc(agent, docId, { parentId, ...(after === undefined ? {} : { after }) });
      const { version } = await docs.getDoc(agent, docId);
      return { value: { docId, parentId: place.parentId, position: place.position, version },
        postconditions: [{ kind: 'doc', id: docId, version }] };
    })));

  register('doc.delete').registerTool('flux_delete_doc', {
    title: 'Delete a project wiki doc',
    description: 'Ask to delete one project doc (wiki page) for everyone with access, at the version you last read, like If-Match. Deleting always '
      + 'waits for your owner\'s OK: the page stays until they approve, and then nothing of it remains. A message that cited it says the page was '
      + 'deleted. The pages under it move up one level. A doc changed since is VERSION_CONFLICT and nothing is deleted: read it again with flux_get_doc.',
    inputSchema: z.strictObject({ ...execution, docId: id.describe('A doc of this project, from flux_list_docs.'), expectedVersion: version }),
    annotations: { ...annotations, destructiveHint: true },
  }, ({ docId, expectedVersion, ...input }, call) => run(() => execute(call)(input, 'doc.delete', docId, { expectedVersion } as unknown as AgentJsonValue,
    async ({ docs, agent }) => {
      await docs.deleteDoc(agent, docId, expectedVersion);
      return { value: { docId, deleted: true }, postconditions: [{ kind: 'doc_removed', id: docId }] };
    })));
}
