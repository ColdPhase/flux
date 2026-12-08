import { z } from 'zod';
import { AGENT_OPERATION_CLASSES, DOC_COMMENT_LIMITS, type AgentJsonValue } from '@flux/contracts';
import { NotFoundError, type Principal } from '@flux/core';
import { docCommentRows } from '@flux/db';
import type { Database } from '@flux/db';
import { docCommentsInEventSession } from '../doc-comments/adapters.js';
import { actionAnnotations as annotations, actionId as id, actionInput, nativeActionExecutor } from './action-execution.js';
import { clientMark } from './conversation-actions.js';
import type { AgentToolRegistry, ToolCall } from './tool-registry.js';
import { toolError, toolResult } from './tool-results.js';

const execution = actionInput();

/**
 * An answer in a comment thread on a Wiki page (C-85 (23), #1648). A local client posts it as its owner, marked "via" the client (LC-2), as
 * its reply in a space's conversation; a run posts nowhere (`RUN_NEVER_POSTS`, AG-3). It goes through the same change path: under Ask me first
 * it waits for the owner's OK. The thread is one of the page the command names, which `flux_get_doc` lists with its open threads.
 */
export function registerAgentDocCommentActions(tools: AgentToolRegistry, db: Database) {
  const execute = ({ claims }: ToolCall) => nativeActionExecutor(db, claims);
  const run = (handler: () => Promise<unknown>) => handler().then(toolResult, toolError);
  tools.forAccess('write', { operation: 'doc.comment.reply', classes: AGENT_OPERATION_CLASSES['doc.comment.reply'] }).registerTool('flux_reply_to_comment', {
    title: 'Answer a comment on a Wiki page',
    description: 'Add one message to a comment thread on a passage of a Wiki page (flux_get_doc lists the page\'s open threads). '
      + 'Everyone who can read the page reads it. The message is posted as your owner, marked "via" this client.',
    inputSchema: z.strictObject({ ...execution, docId: id.describe('The page, from flux_get_doc.'), commentId: id.describe('The thread, from the page\'s comments.'),
      body: z.string().min(1).max(DOC_COMMENT_LIMITS.body).describe('The message, plain text; `@Name` names a person, as in a message.') }), annotations,
  }, ({ docId, commentId, body, ...input }, call) => run(() => execute(call)(input, 'doc.comment.reply', docId, { docId, commentId, body } as unknown as AgentJsonValue,
    async ({ transaction, events, runtime }) => {
      const thread = await docCommentRows(transaction).find(commentId);
      if (!thread || thread.docId !== docId || thread.projectId !== input.projectId) throw new NotFoundError('Comment', 'COMMENT_NOT_FOUND');
      const owner: Principal = { kind: 'human', id: runtime.ownerUserId };
      const { messageId } = await docCommentsInEventSession(transaction, events).reply(owner, commentId, { body }, await clientMark(transaction, runtime.connectionId));
      return { value: { commentId, messageId }, postconditions: [{ kind: 'comment_message', id: messageId }], asOwner: true };
    })));
}
