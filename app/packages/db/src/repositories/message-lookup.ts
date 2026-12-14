import { and, eq, isNull, ne } from 'drizzle-orm';
import * as schema from '../schema.js';
import { openField, openRows, sealOf } from '../sealing.js';
import type { DbExecutor } from './push.js';

/** What a located message is, before any reader's access is decided. Never returned to a caller without that decision. */
export type LocatedMessage =
  | { kind: 'project'; id: string; workspaceId: string; projectId: string; conversationId: string; projectName: string; body: string; attachmentCount: number; createdAt: Date;
    author: { kind: 'human' | 'agent'; id: string } }
  | { kind: 'dm'; id: string; workspaceId: string; dmId: string; body: string; createdAt: Date; author: { kind: 'human'; id: string } };

const actorOf = (userId: string | null, agentId: string | null) => userId !== null ? { kind: 'human' as const, id: userId } : agentId !== null ? { kind: 'agent' as const, id: agentId } : null;

/**
 * Plain location of a message by id, bounded by its workspace in SQL: an id of another workspace (locked and sealed included) is not found,
 * exactly as an id that does not exist, so no answer names it. It decides nothing about access: the server asks the one access policy next.
 * Opened here, never in SQL (F-030): a sealed workspace's message body and space name are read through its seal.
 */
export function messageLookupRows(db: DbExecutor) {
  return {
    /**
     * Whether an agent's message was written by an agent that runs on the server (#1136, C-30): one with a server setup, whatever else signed
     * in as it, or one with no local client. A local client writes as its person (LC-2). The same rule tells who an agent's line notifies.
     */
    async writtenOnServer(agentId: string): Promise<boolean> {
      const [server] = await db.select({ id: schema.assistantSettings.agentId }).from(schema.assistantSettings).where(eq(schema.assistantSettings.agentId, agentId)).limit(1);
      if (server) return true;
      const [client] = await db.select({ id: schema.agentConnections.id }).from(schema.agentConnections)
        .where(and(eq(schema.agentConnections.agentId, agentId), ne(schema.agentConnections.computeSource, 'owner_assistant'))).limit(1);
      return !client;
    },
    /** A project message or, failing that, a direct message with this id; null for any other id. */
    async message(id: string, workspaceId: string): Promise<LocatedMessage | null> {
      const m = schema.projectMessages;
      const [project] = await db.select({ id: m.id, workspaceId: m.workspaceId, projectId: m.projectId, conversationId: m.conversationId, projectName: schema.projects.name,
        body: m.body, attachmentCount: m.attachmentCount, createdAt: m.createdAt, userId: m.authorId, agentId: m.authorAgentId })
        .from(m).innerJoin(schema.projects, eq(schema.projects.id, m.projectId)).where(and(eq(m.id, id), eq(m.workspaceId, workspaceId), isNull(m.removedAt)));
      if (project) {
        const { userId, agentId, ...fields } = project;
        const [opened] = await openRows(db, 'project_messages', [{ id: fields.id, workspaceId: fields.workspaceId, body: fields.body }]);
        const seal = await sealOf(db, fields.workspaceId, { write: false });
        return { kind: 'project', ...fields, body: opened!.body, projectName: openField('projects', 'name', [fields.projectId], fields.projectName, seal)!, author: actorOf(userId, agentId)! };
      }
      const d = schema.dmMessages;
      const [dm] = await db.select({ id: d.id, workspaceId: d.workspaceId, dmId: d.dmId, body: d.body, createdAt: d.createdAt, userId: d.authorId }).from(d).where(and(eq(d.id, id), eq(d.workspaceId, workspaceId), isNull(d.removedAt)));
      if (!dm) return null;
      const { userId, ...fields } = dm;
      const [opened] = await openRows(db, 'dm_messages', [{ id: fields.id, workspaceId: fields.workspaceId, body: fields.body }]);
      return { kind: 'dm', ...fields, body: opened!.body, author: { kind: 'human', id: userId } };
    },
  };
}
