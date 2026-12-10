import { readRepeat } from '../repeat.js';
import { fileRows } from './files.js';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import * as schema from '../schema.js';
import type { DbExecutor } from './push.js';
import { openRows } from '../sealing.js';
import { docCommentRows } from './doc-comments.js';
import { workColumns } from './work.js';
import { taskLabelRows } from './task-labels.js';
import { readChecklist } from '../checklist.js';

/**
 * Read rows of one project for the export (issue #123), already in the wire shape of
 * `packages/contracts/src/export.ts`. They satisfy the `ProjectExportRows` port of
 * `packages/core/src/export/ports.ts` structurally and make no access decisions: the core use
 * case asks the policy for `project.manage` first. Every query is scoped to the project, and the
 * selections leave out what an export never contains: private sketches, client mutation ids and fingerprints.
 */

type Actor = { kind: 'human' | 'agent'; id: string };
const human = (id: string): Actor => ({ kind: 'human', id });
const iso = (value: Date) => value.toISOString();

const c = schema.projectConversations;
const msg = schema.projectMessages;
const m = schema.projectMaterials;
const v = schema.projectMaterialVersions;
const s = schema.sketches;
const t = schema.sketchThoughts;
const sl = schema.sketchLinks;
const w = schema.projectWorkItems;
const d = schema.projectDecisions;
const l = schema.projectObjectLinks;

function groupBy<T, K>(rows: T[], keyOf: (row: T) => K) {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  return groups;
}

function creator(userId: string | null, agentId: string | null): Actor {
  return userId ? human(userId) : { kind: 'agent', id: agentId! };
}

export function projectExportRows(db: DbExecutor) {
  async function versioned(projectId: string) {
    const materials = await db.select().from(m).where(eq(m.projectId, projectId)).orderBy(asc(m.createdAt), asc(m.id));
    if (!materials.length) return [];
    // F-030: an encrypted workspace's export opens every sealed field (a deliberate copy to the person who asked).
    const versions = groupBy(await openRows(db, 'project_material_versions', await db.select({
      materialId: v.materialId, workspaceId: v.workspaceId, version: v.version, title: v.title, body: v.body, url: v.url, reason: v.reason,
      authorId: v.authorId, authorAgentId: v.authorAgentId, createdAt: v.createdAt,
    }).from(v).where(and(eq(v.projectId, projectId), inArray(v.materialId, materials.map((row) => row.id)))).orderBy(asc(v.materialId), asc(v.version))), (row) => row.materialId);
    return materials.map((row) => ({ row, versions: versions.get(row.id) ?? [] }));
  }

  async function conversations(projectId: string) {
      const conversations = await db.select().from(c).where(eq(c.projectId, projectId)).orderBy(asc(c.createdAt), asc(c.id));
      if (!conversations.length) return [];
      const messageRows = await openRows(db, 'project_messages', await db.select().from(msg).where(and(eq(msg.projectId, projectId), inArray(msg.conversationId, conversations.map(row => row.id))))
        .orderBy(asc(msg.conversationId), asc(msg.sequence)));
      const messages = groupBy(messageRows, (row) => row.conversationId);
      const files = await fileRows(db).messageFiles(messageRows.map(row => row.id));
      // C-74 (#1615): who pinned a message, and when.
      const pins = new Map((await db.select({ id: schema.messagePins.projectMessageId, by: schema.messagePins.pinnedBy, at: schema.messagePins.pinnedAt }).from(schema.messagePins)
        .where(eq(schema.messagePins.projectId, projectId))).map((pin) => [pin.id!, pin]));
      // A pin outlives whoever pinned it: `by` is null once that person is deleted.
      const pinned = (id: string) => {
        const pin = pins.get(id);
        return pin ? { pinned: { by: pin.by === null ? null : human(pin.by), at: iso(pin.at) } } : {};
      };
      return conversations.map((row) => ({
        id: row.id, createdBy: creator(row.createdBy, row.createdByAgentId), createdAt: iso(row.createdAt),
        messages: (messages.get(row.id) ?? []).map((message) => ({
          ...(files.get(message.id)?.length ? { files: files.get(message.id) } : {}),
          id: message.id, sequence: message.sequence, author: creator(message.authorId, message.authorAgentId), body: message.body,
          ...(message.via ? { via: message.via } : {}),
          source: message.sourceMaterialId && message.sourceMaterialVersion ? { materialId: message.sourceMaterialId, version: message.sourceMaterialVersion } : null,
          // Only an explicit native effect carries a marker, so every ordinary message exports exactly as before.
          ...(message.contributionKind !== 'text' ? { contribution: { kind: message.contributionKind } } : {}),
          ...pinned(message.id),
          createdAt: iso(message.createdAt),
        })),
      }));
  }

  return {
    async files(projectId: string) {
      const read = await db.select({ file: schema.projectFiles, conversationId: msg.conversationId }).from(schema.projectFiles)
        .innerJoin(msg, eq(msg.id, schema.projectFiles.messageId))
        .where(and(eq(schema.projectFiles.projectId, projectId), sql`${schema.projectFiles.messageId} IS NOT NULL`, sql`${schema.projectFiles.posterOf} IS NULL`))
        .orderBy(asc(schema.projectFiles.id));
      const opened = await openRows(db, 'project_files', read.map((row) => row.file));
      const rows = read.map((row, index) => ({ ...row, file: opened[index]! }));
      const sent = rows.map(({ file, conversationId }) => ({ id: file.id, name: file.name, size: file.size!, sha256: file.sha256!,
        messageId: file.messageId!, conversationId, position: file.position!, path: `files/${file.id}` }));
      // A Wiki page's pictures and files (C-85), with their page: its Markdown keeps `flux:file/<id>`, which finds the bytes here by id.
      const paged = await openRows(db, 'project_files', await db.select().from(schema.projectFiles)
        .where(and(eq(schema.projectFiles.projectId, projectId), sql`${schema.projectFiles.docId} IS NOT NULL`, sql`${schema.projectFiles.publishedAt} IS NOT NULL`))
        .orderBy(asc(schema.projectFiles.id)));
      const pages = paged.map((file) => ({ id: file.id, name: file.name, size: file.size!, sha256: file.sha256!, docId: file.docId!, path: `files/${file.id}` }));
      return [...sent, ...pages].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    async project(projectId: string) {
      const [row] = await db.select({ project: schema.projects, workspaceName: schema.workspaces.name }).from(schema.projects)
        .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.projects.workspaceId)).where(eq(schema.projects.id, projectId));
      if (!row) return null;
      const [project] = await openRows(db, 'projects', [row.project]);
      if (!project) return null;
      return { id: project.id, name: project.name, visibility: project.visibility, createdAt: iso(project.createdAt), workspace: { id: project.workspaceId, name: row.workspaceName } };
    },

    async grants(projectId: string) {
      const rows = await db.select().from(schema.projectGrants).where(eq(schema.projectGrants.projectId, projectId)).orderBy(asc(schema.projectGrants.createdAt), asc(schema.projectGrants.id));
      return rows.map((row) => ({ principal: creator(row.userId, null), role: row.role, createdAt: iso(row.createdAt) }));
    },

    async workspaceRoles(workspaceId: string) {
      return db.select({ userId: schema.workspaceMembers.userId, role: schema.workspaceMembers.role }).from(schema.workspaceMembers)
        .where(eq(schema.workspaceMembers.workspaceId, workspaceId));
    },

    conversations,

    async docs(projectId: string) {
      // C-85 (#1648): a page carries its comment threads, only when it has any (every other page exports exactly as before).
      const comments = await docCommentRows(db).ofProject(projectId);
      const person = (id: string | null) => (id === null ? null : human(id));
      return (await versioned(projectId)).map(({ row, versions }) => ({
        // A doc and its versions may be agent-written under a standing grant (#152, migration 0043).
        id: row.id, createdBy: creator(row.createdBy, row.createdByAgentId), createdAt: iso(row.createdAt), currentVersion: row.currentVersion,
        parentId: row.parentId, position: row.position,
        versions: versions.map((version) => ({
          version: version.version, title: version.title, body: version.body, url: version.url, reason: version.reason,
          author: creator(version.authorId, version.authorAgentId), createdAt: iso(version.createdAt),
        })),
        ...(comments.get(row.id)?.length ? { comments: comments.get(row.id)!.map((thread) => ({
          id: thread.id, quote: thread.quote, startedOnVersion: thread.startedVersion, removed: thread.removed, author: person(thread.authorId),
          createdAt: iso(thread.createdAt), resolved: thread.resolved ? { by: person(thread.resolved.by), at: iso(thread.resolved.at) } : null,
          messages: thread.messages.map((message) => ({ id: message.id, author: person(message.authorId), body: message.body,
            ...(message.via ? { via: message.via } : {}), createdAt: iso(message.createdAt) })),
        })) } : {}),
      }));
    },

    /** Project sketches only; a private sketch is never selected. */
    async sketches(projectId: string) {
      const sketches = await openRows(db, 'sketches', await db.select().from(s).where(and(eq(s.projectId, projectId), eq(s.scope, 'project'))).orderBy(asc(s.createdAt), asc(s.id)));
      if (!sketches.length) return [];
      const ids = sketches.map((row) => row.id);
      const thoughts = groupBy(await openRows(db, 'sketch_thoughts', await db.select({
        id: t.id, workspaceId: t.workspaceId, sketchId: t.sketchId, text: t.text, x: t.x, y: t.y, width: t.width, height: t.height, shape: t.shape,
        createdByUserId: t.createdByUserId, createdByAgentId: t.createdByAgentId, version: t.version, createdAt: t.createdAt,
      }).from(t).where(inArray(t.sketchId, ids)).orderBy(asc(t.createdAt), asc(t.id))), (row) => row.sketchId);
      const links = groupBy(await openRows(db, 'sketch_links', await db.select().from(sl).where(inArray(sl.sketchId, ids)).orderBy(asc(sl.createdAt), asc(sl.id))), (row) => row.sketchId);
      return sketches.map((row) => ({
        id: row.id, title: row.title, createdBy: creator(row.createdByUserId, row.createdByAgentId), version: row.version,
        createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
        thoughts: (thoughts.get(row.id) ?? []).map((thought) => ({
          id: thought.id, text: thought.text, x: thought.x, y: thought.y, width: thought.width, height: thought.height, shape: thought.shape,
          createdBy: creator(thought.createdByUserId, thought.createdByAgentId), version: thought.version, createdAt: iso(thought.createdAt),
        })),
        links: (links.get(row.id) ?? []).map((link) => ({ id: link.id, fromId: link.fromId, toId: link.toId, label: link.label, createdAt: iso(link.createdAt) })),
      }));
    },

    async work(projectId: string) {
      const rows = await openRows(db, 'project_work_items', await db.select(workColumns).from(w).where(eq(w.projectId, projectId)).orderBy(asc(w.createdAt), asc(w.id)));
      const notices = rows.length ? await db.select().from(schema.projectTaskNotices).where(eq(schema.projectTaskNotices.projectId, projectId))
        .orderBy(asc(schema.projectTaskNotices.createdAt), asc(schema.projectTaskNotices.id)) : [];
      const labelIds = await taskLabelRows(db).labelsOf(rows.map((row) => row.id));
      return rows.map((row) => ({
        lifecycle: row.creationRevertedAt && row.creationRevertedByKind && row.creationRevertedById && row.creationReversionNoticeId
          ? { state: 'creation_reverted' as const, noticeId: row.creationReversionNoticeId, revertedAt: iso(row.creationRevertedAt), revertedBy: { kind: row.creationRevertedByKind, id: row.creationRevertedById } }
          : { state: 'active' as const },
        creationHistory: { origin: row.creationOrigin, baselineVersion: row.creationBaselineVersion, baseline: row.creationBaseline,
          // No task is made from a background suggestion any more; the v1 export contract keeps the field.
          proposalId: null, firstPersistedUseAt: row.firstPersistedUseAt ? iso(row.firstPersistedUseAt) : null,
          notices: notices.filter((notice) => notice.workId === row.id).map((notice) => ({ id: notice.id, kind: notice.kind,
            createdBy: { kind: notice.createdByKind, id: notice.createdById }, sources: notice.sources, createdAt: iso(notice.createdAt) })) },
        id: row.id, number: row.number, title: row.title, outcome: row.outcome, status: row.status, blocker: row.blocker, dropped: row.dropped, cameOfIt: row.cameOfIt,
        owners: row.owners.map((owner) => owner.kind === 'human' ? human(owner.id) : { kind: 'agent' as const, id: owner.id }),
        priority: row.priority, orderKey: row.orderKey, dueOn: row.dueOn, repeat: readRepeat(row.repeat), repeatsFrom: row.repeatsFrom,
        checklist: readChecklist(row.id, row.criteria).map((item) => ({ id: item.id, text: item.text, done: item.done, doneAt: item.doneAt,
          doneBy: item.doneBy ? (item.doneBy.kind === 'human' ? human(item.doneBy.id) : { kind: 'agent' as const, id: item.doneBy.id }) : null })),
        labelIds: (labelIds.get(row.id) ?? []).map((label) => label.id),
        createdBy: { kind: row.createdByKind, id: row.createdById }, version: row.version, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
      }));
    },

    /** The space's labels (#1694), in the order they were made. */
    async labels(projectId: string) {
      return (await taskLabelRows(db).listLabels(projectId)).map((label) => ({ id: label.id, name: label.name, colour: label.colour,
        createdBy: { kind: label.createdBy.kind, id: label.createdBy.id }, createdAt: iso(label.createdAt) }));
    },

    async decisions(projectId: string) {
      const rows = await openRows(db, 'project_decisions', await db.select().from(d).where(eq(d.projectId, projectId)).orderBy(asc(d.createdAt), asc(d.id)));
      return rows.map((row) => ({
        id: row.id, title: row.title, rationale: row.rationale, status: row.status, proposedBy: { kind: row.proposedByKind, id: row.proposedById },
        decidedBy: row.decidedBy ? human(row.decidedBy) : null, decidedAt: row.decidedAt ? iso(row.decidedAt) : null,
        supersedesId: row.supersedesId, supersededById: row.supersededById, version: row.version, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
      }));
    },

    async githubSources(projectId: string) {
      // Bindings are never read: repository identity needs the exporter's own current GitHub authority (core/github/service.ts).
      const [rules, [defaults]] = await Promise.all([
        db.select().from(schema.githubTaskRules).where(eq(schema.githubTaskRules.projectId, projectId)).orderBy(asc(schema.githubTaskRules.taskId)),
        db.select().from(schema.githubRuleDefaults).where(eq(schema.githubRuleDefaults.projectId, projectId)),
      ]);
      const defaultMode = defaults?.mode ?? null;
      if (!rules.length && !defaultMode) return null;
      // The rule's intent only: no repository, installation, App, author, generation or expected-state columns.
      return {
        dormant: true as const, defaultMode,
        rules: rules.map((row) => ({ taskId: row.taskId, mode: row.mode, recordedState: row.state, enabled: false as const })),
      };
    },

    async links(projectId: string) {
      const rows = await db.select().from(l).where(eq(l.projectId, projectId)).orderBy(asc(l.createdAt), asc(l.id));
      return rows.map((row) => ({
        id: row.id, role: row.role, from: { type: row.fromType, id: row.fromId },
        to: row.toType === 'material' ? { type: 'material' as const, id: row.toId, version: row.toVersion ?? 1 } : { type: row.toType, id: row.toId },
        createdBy: { kind: row.createdByKind, id: row.createdById }, createdAt: iso(row.createdAt),
      }));
    },

    async names(actors: Actor[]) {
      const names = new Map<string, string>();
      const users = [...new Set(actors.filter((actor) => actor.kind === 'human').map((actor) => actor.id))];
      const agents = [...new Set(actors.filter((actor) => actor.kind === 'agent').map((actor) => actor.id))];
      if (users.length) {
        for (const row of await db.select({ id: schema.authUsers.id, name: schema.authUsers.name }).from(schema.authUsers).where(inArray(schema.authUsers.id, users)))
          names.set(`human:${row.id}`, row.name);
      }
      if (agents.length) {
        for (const row of await db.select({ id: schema.agents.id, name: schema.agents.name }).from(schema.agents).where(inArray(schema.agents.id, agents)))
          names.set(`agent:${row.id}`, row.name);
      }
      return names;
    },
  };
}

/**
 * Operator lookups for `./flux export` (issue #123): which project a command-line argument names
 * and which account the export acts as. The export itself still runs through the core use case,
 * so the policy decides whether that account may manage the project.
 */
export function exportOperatorRows(db: DbExecutor) {
  return {
    /** Projects whose id or exact name is `value`. */
    async findProjects(value: string) {
      const byId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? eq(schema.projects.id, value) : undefined;
      return db.select({ id: schema.projects.id, name: schema.projects.name, workspaceId: schema.projects.workspaceId }).from(schema.projects)
        .where(byId ? or(byId, eq(schema.projects.name, value)) : eq(schema.projects.name, value));
    },
    async findUserByEmail(email: string) {
      const [row] = await db.select({ id: schema.authUsers.id }).from(schema.authUsers).where(sql`lower(${schema.authUsers.email}) = lower(${email})`);
      return row?.id ?? null;
    },
    /** The earliest owner of the workspace. */
    async workspaceOwner(workspaceId: string) {
      const [row] = await db.select({ userId: schema.workspaceMembers.userId }).from(schema.workspaceMembers)
        .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.role, 'owner')))
        .orderBy(asc(schema.workspaceMembers.createdAt)).limit(1);
      return row?.userId ?? null;
    },
  };
}
