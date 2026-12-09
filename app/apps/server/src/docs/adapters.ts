import { docLiveVersions, docRows, fileRows, type DbExecutor, type Database, type Transaction } from '@flux/db';
import { createDocUseCases, recordEvent, type DocPorts, type DocRepository, type DocUnitOfWork } from '@flux/core';
import { policyWorkAccess, workRepository } from '../work/adapters.js';
import type { TransactionEventSession } from '../work/transaction-events.js';
import { markdownRenderer } from './markdown.js';
import { eventPorts } from '../events.js';
import { withTaskUseErrors } from '../work/task-use-errors.js';
import { carryComments } from '../doc-comments/anchors.js';

// Adapters that connect the core doc use cases (#112) to the access policy, the Drizzle rows,
// the #101 link rows, the event log and the Markdown renderer. Core defines the ports (#46).

export function docRepository(tx: DbExecutor): DocRepository {
  return docRows(tx);
}

export function docPorts(tx: DbExecutor, events?: DocPorts['events']): DocPorts {
  return {
    access: policyWorkAccess(tx),
    docs: docRepository(tx),
    live: commentCarrying(tx, docLiveVersions(tx)),
    work: workRepository(tx),
    events: events ?? { record: async (principal, workspaceId, kind, projectId, data) => { await recordEvent(eventPorts(tx), principal, workspaceId, kind, projectId, data); } },
    renderer: markdownRenderer,
    files: fileRows(tx),
  };
}

/** A native write's new generation of the page's shared text takes the comments' passages with it (C-85 (18)), in the same transaction. */
function commentCarrying(tx: DbExecutor, live: ReturnType<typeof docLiveVersions>): ReturnType<typeof docLiveVersions> {
  return { ...live, async rebindSaved(row, generation) {
    await carryComments(tx, row.doc.id, row.current.body, generation);
    await live.rebindSaved(row, generation);
  } };
}

/** One transaction per use case; on an open transaction (an idempotency scope) it nests as a savepoint. */
export function docUnitOfWork(db: Database): DocUnitOfWork {
  return { run: (work) => withTaskUseErrors(() => db.transaction((tx) => work(docPorts(tx)))) };
}

export const docUseCases = (db: Database) => createDocUseCases(docUnitOfWork(db));

/**
 * The same doc commands inside a #152 standing-grant execution: the caller's transaction, its single final event
 * batch, and the agent as the real author. Only that composition accepts an agent principal.
 */
export function nativeDocsInEventSession(tx: Transaction, session: TransactionEventSession) {
  const ports = docPorts(tx, session);
  return createDocUseCases({ run: (action) => session.run(() => action(ports)) }, { agentAuthors: true });
}
