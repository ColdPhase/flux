import { createDocCommentUseCases, enforce, evaluateProject, NotFoundError, recordEvent, type DocCommentPorts, type DocCommentUnitOfWork } from '@flux/core';
import { accessReader, docCommentRows, docRows, type Database, type Transaction } from '@flux/db';
import { eventPorts } from '../events.js';
import type { TransactionEventSession } from '../work/transaction-events.js';
import { presentAnchor, validAnchor } from './anchors.js';

// Adapters of comments on a passage (C-85, #1648): the access policy decides who reads and edits the page's space, exactly as for the page
// itself (`project.read`, `project.write`), Yjs reads the page's shared text, and `@flux/db` keeps the rows.

export function docCommentPorts(tx: Transaction): DocCommentPorts {
  const reader = accessReader(tx);
  const rows = docCommentRows(tx);
  return {
    access: {
      async page(principal, docId, { lock }) {
        // The same order as every change of a page (the docs use cases): the space's access rows first, then the page's row, then its shared text.
        // Taking the page's row before the access rows ordered this against a save of the page the other way round (a deadlock in waiting, and in
        // an encrypted space a row held while queuing for the key gate, F-030 S2c).
        const located = await docRows(tx).locate(docId);
        if (!located) throw new NotFoundError('Doc', 'DOC_NOT_FOUND');
        const read = await evaluateProject(principal, 'project.read', located.projectId, reader, { lock });
        if (!read.visible) throw new NotFoundError('Doc', 'DOC_NOT_FOUND');
        enforce(read, 'project');
        const write = await evaluateProject(principal, 'project.write', located.projectId, reader, { lock });
        const page = await rows.page(docId, { lock });
        if (!page || page.projectId !== located.projectId) throw new NotFoundError('Doc', 'DOC_NOT_FOUND');
        return { id: page.id, workspaceId: page.workspaceId, projectId: page.projectId, currentVersion: page.currentVersion, title: page.title, canEdit: write.allowed };
      },
    },
    comments: {
      head: (docId, options) => rows.head(docId, options),
      list: (docId, limit) => rows.list(docId, limit),
      find: (commentId) => rows.find(commentId),
      start: (input) => rows.start(input),
      reply: (thread, message) => rows.reply(thread, message),
      resolve: (commentId, by) => rows.resolve(commentId, by),
    },
    anchors: { valid: validAnchor, present: (docId, place, head) => presentAnchor(tx, docId, place, head) },
    events: { record: async (principal, workspaceId, kind, objectId, data) => { await recordEvent(eventPorts(tx), principal, workspaceId, kind, objectId, data); } },
  };
}

/** One transaction per use case. */
export function docCommentUnitOfWork(db: Database): DocCommentUnitOfWork {
  return { run: (work) => db.transaction((tx) => work(docCommentPorts(tx))) };
}

export const docCommentUseCases = (db: Database) => createDocCommentUseCases(docCommentUnitOfWork(db));

/** The same use cases inside an agent change's transaction, with its one final event batch (a local client's answer, LC-2). */
export function docCommentsInEventSession(tx: Transaction, session: TransactionEventSession) {
  const ports: DocCommentPorts = { ...docCommentPorts(tx), events: session };
  return createDocCommentUseCases({ run: (work) => session.run(() => work(ports)) });
}
