import { randomUUID } from 'node:crypto';
import {
  DOC_LIMITS,
  docFileIds,
  removedName,
  decisionAppPath,
  type AddDocSectionCommand,
  type CreateDocCommand,
  type Doc,
  type DocMention,
  type DocPreview,
  type DocPreviewCommand,
  type DocChangeCause,
  type DocSectionSource,
  type DocSummary,
  type DocVersion,
  type DocVersionSummary,
  type NamedPrincipal,
  type ObjectRef,
  type Page,
  type PageQuery,
  type UpdateDocCommand,
  type SaveLiveDocCommand,
  type MoveDocCommand,
  type DocPlace,
  compareWikiPages,
  wikiTreeOrder,
} from '@flux/contracts';
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError, RuleViolationError, VersionConflictError } from '../access/errors.js';
import type { Principal } from '../principal.js';
import { linkReader } from '../work/service.js';
import * as valid from '../work/validation.js';
import type { ActorRef } from '../work/ports.js';
import type { DocPorts, DocTaskUseFence, DocTreeRecord, DocUnitOfWork, DocVersionRecord, DocWithCurrent, NewDocVersion } from './ports.js';
import * as text from './text.js';

// Project doc use cases (issue #112). Each runs in one unit of work: it asks the access port
// first (reads: project read; changes: project write with the access rows locked), then checks
// the expected version under the doc's row lock, appends an immutable version, rewrites the
// doc's `mentions` links from the new text and records exactly one project event, so the
// decision, the change and the stream event commit together. People write docs; agents with a
// project grant can read them. An agent writes a doc only through the #152 standing-grant
// composition, which opts in with `agentAuthors` and adds its own grant, runtime and receipt checks.

const iso = (date: Date) => date.toISOString();
const notFound = () => new NotFoundError('Doc', 'DOC_NOT_FOUND');
const versionNotFound = () => new NotFoundError('Doc version', 'DOC_VERSION_NOT_FOUND');

/** The real author of a change: the person, or an agent where the composition explicitly allows agent authors. */
function authorOf(principal: Principal, agentAuthors: boolean): ActorRef {
  if (principal.kind === 'agent') {
    if (!agentAuthors) throw new ForbiddenError('People write docs here; an agent writes them only under a standing grant', 'DOC_NEEDS_PERSON');
    return { kind: 'agent', id: valid.id(principal.id, 'agentId') };
  }
  if (principal.kind !== 'human' || !principal.id) throw new InvalidInputError('A signed-in person is required');
  return { kind: 'human', id: principal.id };
}

/** App path of a mentioned object, from where it lives in the project. */
function pathOf(projectId: string, type: DocMention['type'], id: string, found: { conversationId?: string; sketchId?: string }) {
  switch (type) {
    case 'doc': return `/projects/${projectId}/docs/${id}`;
    case 'message': return found.conversationId ? `/projects/${projectId}/conversations/${found.conversationId}#message-${id}` : null;
    // C-75 (#1688): the map was removed, so an older mention of a thought or a map is its title alone.
    case 'thought': case 'sketch': return null;
    case 'decision': return decisionAppPath(projectId, id);
    default: return `/projects/${projectId}/tasks?open=${type}:${id}`;
  }
}

/** How much of a line the excerpt reads: far more than its words need, and the link pattern below is quadratic in what it reads. */
const EXCERPT_READ = 4096;

/**
 * The first words of a Markdown text without its markup, for lists. A page may be 100,000 characters, and one line of `[` made the link
 * pattern take 5 seconds (v0.2.1 audit #1270), so only the first {@link EXCERPT_READ} characters of the line are read.
 */
export function excerpt(markdown: string, max = 160): string {
  // A callout's head line (`> [!NOTE]`, C-85) is the page's drawing, not its words: the excerpt is the first line of words.
  const line = (markdown.split('\n').map((item) => item.trim()).find((item) => item && !/^(#{1,6}\s|```|~~~|---|\*\*\*|\||>\s*\[!(NOTE|WARNING)\]\s*$)/i.test(item)) ?? '').slice(0, EXCERPT_READ);
  const plain = line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^(>|[-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s+/, '').replace(/[*_`~\\]/g, '').trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

async function resolve(ports: DocPorts, projectId: string, markdown: string, self?: string) {
  const references = ports.renderer.references(markdown);
  const unique = [...new Map(references.map((ref) => [`${ref.type}:${ref.id}`, ref])).values()];
  if (unique.length > DOC_LIMITS.mentions) throw new InvalidInputError(`A doc can refer to at most ${DOC_LIMITS.mentions} objects`, 'TOO_MANY_MENTIONS');
  const titles = unique.length ? await ports.work.titles(projectId, unique as ObjectRef[]) : new Map();
  const map = new Map<string, DocMention>();
  for (const ref of unique) {
    const found = titles.get(`${ref.type}:${ref.id}`);
    map.set(`${ref.type}:${ref.id}`, { type: ref.type, id: ref.id, title: found?.title ?? '', path: found ? pathOf(projectId, ref.type, ref.id, found) : null });
  }
  const mentions = [...map.values()];
  // Links point at what exists in this project; the doc itself is not its own backlink.
  const targets = mentions.filter((item) => item.path && !(item.type === 'doc' && item.id === self)).map((item) => ({ type: item.type, id: item.id }) as ObjectRef);
  return { mentions, map, targets };
}

/**
 * #238: a saved doc version that mentions (or stops mentioning) a task is a persisted use of that task. The doc row is
 * already locked; this prepares the shared graph/task fence over the previous and the new references before any link
 * changes. Each body is parsed once; the same raw identities are re-resolved after the graph wait, so a dangling
 * reference that becomes a task meanwhile refuses (TASK_TARGET_SET_CHANGED) instead of escaping the fence.
 */
async function prepareDocBodyTaskUse(ports: DocPorts, row: DocWithCurrent, bodies: readonly string[], extra: readonly ObjectRef[] = [], artifactVersion: number|undefined=row.doc.currentVersion+1): Promise<DocTaskUseFence> {
  const parsed = bodies.map((body) => [...new Map(ports.renderer.references(body).map((ref) => [`${ref.type}:${ref.id}`, ref])).values()]);
  const targets = async () => {
    const refs: ObjectRef[] = [...extra];
    for (const unique of parsed) for (const ref of unique) {
      if (ref.type === 'doc' && ref.id === row.doc.id) continue;
      if (await ports.work.targetExists(row.doc.projectId, ref as ObjectRef)) refs.push(ref as ObjectRef);
    }
    return refs;
  };
  const fence = await ports.docs.prepareTaskUse({ workspaceId: row.doc.workspaceId, projectId: row.doc.projectId }, row.doc.id, await targets(), artifactVersion);
  await ports.docs.assertTaskUse(row.doc.id, await targets(), fence);
  return fence;
}

/** Who wrote a page or a version: a person who left the company of `workspaceId` or was removed is "Tomek Nowak (removed)" (#1424, 2026-11-17). */
async function names(ports: DocPorts, actors: ActorRef[], workspaceId: string | null = null) {
  const unique = [...new Map(actors.map((actor) => [`${actor.kind}:${actor.id}`, actor])).values()];
  const { names: found, gone } = workspaceId && ports.work.namesIn ? await ports.work.namesIn(unique, workspaceId) : { names: await ports.work.names(unique), gone: new Set<string>() };
  return (actor: ActorRef): NamedPrincipal => {
    const name = found.get(`${actor.kind}:${actor.id}`);
    return { kind: actor.kind, id: actor.id,
      name: name === undefined ? (actor.kind === 'agent' ? 'Agent' : 'Former member') : gone.has(`${actor.kind}:${actor.id}`) ? removedName(name) : name };
  };
}

function summaryOf(version: DocVersionRecord, named: (actor: ActorRef) => NamedPrincipal): DocVersionSummary {
  return { docId: version.docId, version: version.version, title: version.title, reason: version.reason, author: named(version.author), createdAt: iso(version.createdAt),
    ...(version.contributors ? { contributors: version.contributors.map(named), liveSnapshot: version.liveSnapshot } : {}) };
}

async function presentVersion(ports: DocPorts, version: DocVersionRecord, workspaceId: string | null = null): Promise<DocVersion> {
  const [{ mentions, map }, named, files] = await Promise.all([resolve(ports, version.projectId, version.body), names(ports, [version.author, ...(version.contributors ?? [])], workspaceId),
    filesOf(ports, version.projectId, version.body)]);
  return { ...summaryOf(version, named), projectId: version.projectId, body: version.body, url: version.url, html: ports.renderer.render(version.body, map), mentions, files };
}

/** The pictures and files a text refers to that are files of its space now (C-85); any other reference is drawn as “Not available”. */
const filesOf = (ports: DocPorts, projectId: string, body: string) => ports.files.spaceFiles(projectId, docFileIds(body));

async function present(ports: DocPorts, row: DocWithCurrent): Promise<Doc> {
  const [view, linksOf, named] = await Promise.all([presentVersion(ports, row.current, row.doc.workspaceId), linkReader(ports.work, [row.doc.id]), names(ports, [row.doc.createdBy], row.doc.workspaceId)]);
  return {
    ...view, id: row.doc.id, workspaceId: row.doc.workspaceId, audience: { kind: 'project', projectId: row.doc.projectId },
    createdBy: named(row.doc.createdBy), startedAt: iso(row.doc.createdAt), links: linksOf(row.doc.id), parentId: row.doc.parentId, position: row.doc.position,
  };
}

async function summaries(ports: DocPorts, rows: DocWithCurrent[]): Promise<DocSummary[]> {
  const named = await names(ports, rows.map((row) => row.current.author), rows[0]?.doc.workspaceId ?? null);
  return rows.map(({ doc, current, projectName }) => ({
    id: doc.id, projectId: doc.projectId, projectName, workspaceId: doc.workspaceId, title: current.title,
    version: current.version, updatedBy: named(current.author), updatedAt: iso(current.createdAt), reason: current.reason, excerpt: excerpt(current.body),
    parentId: doc.parentId, position: doc.position,
  }));
}

/** Finds the doc's project and asks the policy; an invisible doc reads exactly like a missing one. */
async function authorized(ports: DocPorts, principal: Principal, docId: unknown, action: 'read' | 'write') {
  if (!valid.isId(docId)) throw notFound();
  const located = await ports.docs.locate(docId.toLowerCase());
  if (!located) throw notFound();
  try {
    const { workspaceId } = await ports.access.requireProject(principal, action, located.projectId, { lock: action === 'write' });
    return { id: docId.toLowerCase(), projectId: located.projectId, workspaceId };
  } catch (error) {
    if (error instanceof NotFoundError) throw notFound();
    throw error;
  }
}

/**
 * What "Add to docs" writes for a decision of the project: one reference line (F-034), which the reader shows as the live card.
 * A proposed decision is refused.
 */
async function composeSection(ports: DocPorts, projectId: string, source: DocSectionSource) {
  const decision = await ports.work.findDecision(source.id);
  if (!decision || decision.projectId !== projectId) throw new RuleViolationError(`The ${source.type} is not part of this space`, 'LINK_TARGET_NOT_FOUND');
  // F-034: a proposed decision stays out of the Wiki until it is accepted.
  if (decision.status === 'proposed') throw new RuleViolationError('Accept the decision before adding it to the Wiki', 'DECISION_NOT_ACCEPTED');
  return { title: decision.title, label: 'decision' };
}

/** Writes what {@link composeSection} made into a doc text: the decision's one reference line. */
function place(body: string, source: DocSectionSource, composed: { title: string }, under?: string) {
  return text.placeDecisionReference(body, source.id, composed.title, under);
}

const notInSpace = () => new RuleViolationError('The page to put it under is not a page of this space', 'PARENT_NOT_FOUND');

/** The page `parentId` names, a page of the space's tree; an unknown or malformed one is refused. */
function parentIn(pages: readonly DocTreeRecord[], parentId: unknown): string | null {
  if (parentId === null || parentId === undefined) return null;
  if (!valid.isId(parentId)) throw new InvalidInputError('parentId must be a page id or null', 'INVALID_PARENT');
  const id = parentId.toLowerCase();
  if (!pages.some((page) => page.id === id)) throw notInSpace();
  return id;
}

/** True when `candidate` is `docId` or one of the pages under it (C-83): a page never goes under itself or its own pages. */
function underItself(pages: readonly DocTreeRecord[], docId: string, candidate: string | null): boolean {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const seen = new Set<string>();
  for (let at = candidate; at && !seen.has(at); at = byId.get(at)?.parentId ?? null) {
    if (at === docId) return true;
    seen.add(at);
  }
  return false;
}

/** The pages under `parentId` in the tree's order, without `except`. */
const siblingsOf = (pages: readonly DocTreeRecord[], parentId: string | null, except?: string) =>
  pages.filter((page) => page.parentId === parentId && page.id !== except).sort(compareWikiPages).map((page) => page.id);

export interface DocUseCaseOptions {
  /**
   * Accept an agent principal as the author of a change. Only the #152 standing-grant composition sets it; the
   * person-facing entry points keep refusing an agent (`DOC_NEEDS_PERSON`).
   */
  agentAuthors?: boolean;
}

export function createDocUseCases(uow: DocUnitOfWork, options: DocUseCaseOptions = {}) {
  const agentAuthors = options.agentAuthors === true;
  async function fenceLegacy(ports: DocPorts, row: DocWithCurrent) {
    const head = await ports.live.lock(row.doc.id);
    if (head && (head.savedVersion !== row.doc.currentVersion || head.body !== row.current.body)) {
      throw new ConflictError('The shared working copy changed. Save its version before this operation.', 'DOC_LIVE_WORKING_COPY_CHANGED');
    }
  }
  /** Stores the next version, rewrites mentions and records one event; returns the doc as its readers see it. */
  async function commit(ports: DocPorts, principal: Principal, scope: { workspaceId: string; projectId: string }, row: DocWithCurrent, created: boolean, retained: DocTaskUseFence) {
    const { targets } = await resolve(ports, scope.projectId, row.current.body, row.doc.id);
    await ports.docs.replaceMentions(scope, row.doc.id, targets, row.current.author, retained);
    const view = await present(ports, row);
    await ports.events.record(principal, scope.workspaceId, created ? 'project.doc_created.v1' : 'project.doc_updated.v1', scope.projectId,
      { docId: row.doc.id, version: row.current.version });
    return view;
  }

  /** Under the graph lock `prepareDocBodyTaskUse` took: the decision this doc is started from is still there (the assistant's Undo may have taken it back meanwhile, #68). */
  async function requireSourceStill(ports: DocPorts, projectId: string, source: DocSectionSource) {
    if (!(await ports.work.targetExists(projectId, { type: source.type, id: source.id } as ObjectRef)))
      throw new RuleViolationError(`The ${source.type} is not part of this space`, 'LINK_TARGET_NOT_FOUND');
  }

  function linkSource(ports: DocPorts, scope: { workspaceId: string; projectId: string }, docId: string, source: DocSectionSource, by: ActorRef) {
    return ports.work.insertLinks([{ id: randomUUID(), ...scope, role: 'source', from: { type: 'doc', id: docId }, to: { type: source.type, id: source.id }, createdBy: by }]);
  }

  /**
   * The sentence for a person's save: the server's own words for a cause it checked against the page, or the empty string
   * when the change describes itself ("Edited the text"). Every sentence says only what happened (#1021):
   * - `restore` names a version that exists, and is worded only when the saved title and text are that version's;
   * - `keep_mine` and `page_left` name the version the save replaces, the page's head, whichever version the request named;
   *   keeping one's own text over one's own version replaces nobody's.
   * A request that names a version the page does not have is refused.
   */
  async function causeSentence(ports: DocPorts, docId: string, by: ActorRef, given: DocChangeCause | undefined, head: number,
    next?: { title: string; body: string }): Promise<string> {
    if (!given) return '';
    if (given.kind === 'import') return text.causeSentence(given, null);
    if (given.version > head) throw new InvalidInputError('cause.version is a version this page does not have');
    const named = await ports.docs.version(docId, given.version);
    if (!named) throw versionNotFound();
    if (given.kind === 'restore') return next && named.title === next.title && named.body === next.body ? text.causeSentence(given, null) : '';
    if (given.kind === 'page_left') return text.causeSentence({ kind: 'page_left', version: head }, null);
    const replaced = given.version === head ? named : await ports.docs.version(docId, head);
    if (!replaced) throw versionNotFound();
    if (replaced.author.kind === by.kind && replaced.author.id === by.id) return '';
    return text.causeSentence({ kind: 'keep_mine', version: head }, (await names(ports, [replaced.author]))(replaced.author).name);
  }

  return {
    /** Docs of a project, the most recently changed first. */
    async listProjectDocs(principal: Principal, projectId: string, query?: PageQuery): Promise<Page<DocSummary>> {
      const window = valid.page(query);
      const project = valid.id(projectId, 'projectId');
      return uow.run(async (ports) => {
        await ports.access.requireProject(principal, 'read', project);
        const { items, total } = await ports.docs.list(project, window);
        return { items: await summaries(ports, items), total, ...window };
      });
    },

    /**
     * Every page of a space in the tree's order (C-83), each with its depth: what an agent reads as the tree (`flux_list_docs`). Paged by the
     * caller's window over that order.
     */
    async listTree(principal: Principal, projectId: string, query?: PageQuery): Promise<Page<DocSummary & { depth: number }>> {
      const window = valid.page(query);
      const project = valid.id(projectId, 'projectId');
      return uow.run(async (ports) => {
        await ports.access.requireProject(principal, 'read', project);
        const order = wikiTreeOrder(await ports.docs.tree(project));
        const shown = order.slice(window.offset, window.offset + window.limit);
        const rows = (await Promise.all(shown.map((row) => ports.docs.find(row.page.id)))).filter((row): row is DocWithCurrent => row !== null);
        const listed = await summaries(ports, rows);
        const depth = new Map(shown.map((row) => [row.page.id, row.depth]));
        return { items: listed.map((item) => ({ ...item, depth: depth.get(item.id) ?? 0 })), total: order.length, ...window };
      });
    },

    getDoc: (principal: Principal, docId: string) => uow.run(async (ports) => {
      const { id } = await authorized(ports, principal, docId, 'read');
      // A delete can commit between locating the page and reading it (#941): it is gone, as for a caller who came a moment later.
      const found = await ports.docs.find(id);
      if (!found) throw notFound();
      return present(ports, found);
    }),

    /** Every version, newest first; each is an immutable statement with its author, time and reason. */
    async listVersions(principal: Principal, docId: string, query?: PageQuery): Promise<Page<DocVersionSummary>> {
      const window = valid.page(query);
      return uow.run(async (ports) => {
        const { id, workspaceId } = await authorized(ports, principal, docId, 'read');
        const { items, total } = await ports.docs.versions(id, window);
        const named = await names(ports, items.flatMap((item) => [item.author, ...(item.contributors ?? [])]), workspaceId);
        return { items: items.map((item) => summaryOf(item, named)), total, ...window };
      });
    },

    getVersion: (principal: Principal, docId: string, version: unknown) => uow.run(async (ports) => {
      const { id, workspaceId } = await authorized(ports, principal, docId, 'read');
      const number = typeof version === 'string' && /^[1-9][0-9]{0,9}$/.test(version) ? Number(version) : version;
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) throw versionNotFound();
      const record = await ports.docs.version(id, number);
      if (!record) throw versionNotFound();
      return presentVersion(ports, record, workspaceId);
    }),

    /** Renders text exactly as a saved version would render for this project's readers. */
    async preview(principal: Principal, projectId: string, command: DocPreviewCommand): Promise<DocPreview> {
      const project = valid.id(projectId, 'projectId');
      const markdown = text.body(command?.body);
      return uow.run(async (ports) => {
        await ports.access.requireProject(principal, 'read', project);
        const [{ mentions, map }, files] = await Promise.all([resolve(ports, project, markdown), filesOf(ports, project, markdown)]);
        return { html: ports.renderer.render(markdown, map), mentions, files };
      });
    },

    /** Exact committed shared text: never normalize it or rewrite native mention links while rendering. */
    async previewShared(principal: Principal, docId: string, body: string): Promise<DocPreview> {
      if (typeof body !== 'string' || body.length > DOC_LIMITS.body) throw new InvalidInputError('The shared text exceeds the doc limit');
      return uow.run(async (ports) => {
        const { projectId, id } = await authorized(ports, principal, docId, 'read');
        const [{ mentions, map }, files] = await Promise.all([resolve(ports, projectId, body, id), filesOf(ports, projectId, body)]);
        return { html: ports.renderer.render(body, map), mentions, files };
      });
    },

    /** `note` is a sentence a server-side caller wrote for the first version; the routes never pass one. */
    async createDoc(principal: Principal, projectId: string, command: CreateDocCommand, note?: string): Promise<Doc> {
      const by = authorOf(principal, agentAuthors);
      if (!command || typeof command !== 'object') throw new InvalidInputError('Doc is required');
      const project = valid.id(projectId, 'projectId');
      const title = text.title(command.title);
      const initial = text.body(command.body);
      const given = text.sentence(note);
      const cause = text.cause(command.cause, ['import']);
      const from = command.from === undefined ? null : text.sectionSource(command.from);
      return uow.run(async (ports) => {
        const { workspaceId } = await ports.access.requireProject(principal, 'write', project, { lock: true });
        const scope = { workspaceId, projectId: project };
        // A page under another (C-83) waits for the space's tree, so its parent cannot be deleted or moved away meanwhile.
        await ports.docs.lockTree(project);
        const parentId = command.parentId === undefined ? null : parentIn(await ports.docs.tree(project), command.parentId);
        let body = initial;
        const caused = await causeSentence(ports, '', by, cause, 0);
        let reason = given || caused || 'Started the page';
        if (from) {
          const composed = await composeSection(ports, project, from);
          body = place(initial, from, composed).body;
          reason = given || caused || `Started from the ${composed.label} “${composed.title}”`;
        }
        if (body.length > DOC_LIMITS.body) throw new InvalidInputError(`body must be at most ${DOC_LIMITS.body} characters`);
        const first: NewDocVersion = { title, body, reason, author: by };
        const row = await ports.docs.insert({ id: randomUUID(), workspaceId, projectId: project, createdBy: by, parentId }, first);
        const taskFence = await prepareDocBodyTaskUse(ports, row, [body], from ? [from] : [], 1);
        if (from) { await requireSourceStill(ports, project, from); await linkSource(ports, scope, row.doc.id, from, by); }
        return commit(ports, principal, scope, row, true, taskFence);
      });
    },

    /**
     * An edit creates the next version and never rewrites earlier ones. It needs the version the
     * editor started from: a stale one is 409 VERSION_CONFLICT with the latest doc, never a
     * silent overwrite. Saving without a change returns the doc as it is.
     */
    async updateDoc(principal: Principal, docId: string, command: UpdateDocCommand, expected: number | undefined, note?: string): Promise<Doc> {
      const by = authorOf(principal, agentAuthors);
      if (!command || typeof command !== 'object') throw new InvalidInputError('Change is required');
      const version = valid.expectedVersion(expected);
      const title = command.title === undefined ? undefined : text.title(command.title);
      const body = command.body === undefined ? undefined : text.body(command.body);
      const given = text.sentence(note);
      const cause = text.cause(command.cause, ['restore', 'keep_mine', 'page_left']);
      if (title === undefined && body === undefined) throw new InvalidInputError('Nothing to change');
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, docId, 'write');
        const current = await ports.docs.find(id, { lock: true });
        if (!current) throw notFound();
        await fenceLegacy(ports, current);
        if (current.doc.currentVersion !== version) throw new VersionConflictError(current.doc.currentVersion, await present(ports, current));
        const next = { title: title ?? current.current.title, body: body ?? current.current.body };
        const change = text.describeChange(current.current, next);
        if (!change) return present(ports, current);
        const caused = await causeSentence(ports, id, by, cause, current.doc.currentVersion, next);
        const taskFence = await prepareDocBodyTaskUse(ports, current, [current.current.body, next.body]);
        const row = await ports.docs.append(id, { ...next, reason: given || caused || change, author: by });
        await ports.live.rebindSaved(row, randomUUID());
        return commit(ports, principal, { workspaceId, projectId }, row, false, taskFence);
      });
    },

    /**
     * Deletes a page for everyone with access (#941). It needs the version the caller saw, like an edit: a page that was
     * edited meanwhile is 409 VERSION_CONFLICT with the latest doc, so nobody deletes text they have not seen. Nothing of the
     * page remains to read; a message that cited it says "page deleted". The event carries ids only.
     */
    async deleteDoc(principal: Principal, docId: string, expected: number | undefined): Promise<{ docId: string; projectId: string; version: number }> {
      authorOf(principal, agentAuthors);
      const version = valid.expectedVersion(expected);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, docId, 'write');
        // The tree before the page's row, as a move takes them (C-83).
        await ports.docs.lockTree(projectId);
        const current = await ports.docs.find(id, { lock: true });
        if (!current) throw notFound();
        // The shared text's row is locked after the page's, as every writer does; whatever is typed there unsaved goes with the page.
        await ports.live.lock(id);
        if (current.doc.currentVersion !== version) throw new VersionConflictError(current.doc.currentVersion, await present(ports, current));
        // Its pages move up one level, into its place among its siblings (C-83): nothing else goes with it.
        const pages = await ports.docs.tree(projectId);
        const under = siblingsOf(pages, id);
        if (under.length) {
          const parent = current.doc.parentId;
          await ports.docs.arrange(projectId, parent, siblingsOf(pages, parent).flatMap((sibling) => (sibling === id ? under : [sibling])));
        }
        await ports.docs.remove({ workspaceId, projectId }, id);
        await ports.events.record(principal, workspaceId, 'project.doc_deleted.v1', projectId, { docId: id, version });
        return { docId: id, projectId, version };
      });
    },

    /**
     * Moves a page in its space's tree (C-83, #1649): under `parentId` (null: the top level), right after `after` (null: first; absent, or a
     * page no longer under that parent: last). Whoever may edit the space's pages may move them. A page never goes under itself or its own
     * pages (`PAGE_UNDER_ITSELF`). Only the places change: no text, no version, and one event with ids only. A move to where the page already
     * is changes nothing and records nothing.
     */
    async moveDoc(principal: Principal, docId: string, command: MoveDocCommand): Promise<DocPlace> {
      authorOf(principal, agentAuthors);
      if (!command || typeof command !== 'object' || !('parentId' in command)) throw new InvalidInputError('parentId is required (null for the top level)');
      const after = command.after;
      if (after !== undefined && after !== null && !valid.isId(after)) throw new InvalidInputError('after must be a page id or null', 'INVALID_AFTER');
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, docId, 'write');
        await ports.docs.lockTree(projectId);
        const pages = await ports.docs.tree(projectId);
        const page = pages.find((item) => item.id === id);
        if (!page) throw notFound();
        const parentId = parentIn(pages, command.parentId);
        if (underItself(pages, id, parentId)) throw new RuleViolationError('A page cannot go under itself or under one of its own pages', 'PAGE_UNDER_ITSELF');
        const siblings = siblingsOf(pages, parentId, id);
        const at = after === null ? 0 : after === undefined ? siblings.length : siblings.indexOf(after.toLowerCase()) + 1 || siblings.length;
        const ordered = [...siblings.slice(0, at), id, ...siblings.slice(at)];
        const before = siblingsOf(pages, page.parentId);
        const unchanged = page.parentId === parentId && before.length === ordered.length && before.every((sibling, index) => sibling === ordered[index]);
        if (!unchanged) {
          await ports.docs.arrange(projectId, parentId, ordered);
          await ports.events.record(principal, workspaceId, 'project.doc_moved.v1', projectId, { docId: id });
        }
        return { docId: id, projectId, parentId, position: unchanged ? page.position : at };
      });
    },

    /**
     * "Add to docs": writes the reference line of a decision into the doc, as a new version that says what changed. The
     * earlier text stays in the earlier version, and the doc links to its source.
     */
    async addSection(principal: Principal, docId: string, command: AddDocSectionCommand, expected: number | undefined): Promise<Doc> {
      const by = authorOf(principal, agentAuthors);
      const version = valid.expectedVersion(expected);
      const from = text.sectionSource(command?.from);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, docId, 'write');
        const current = await ports.docs.find(id, { lock: true });
        if (!current) throw notFound();
        await fenceLegacy(ports, current);
        if (current.doc.currentVersion !== version) throw new VersionConflictError(current.doc.currentVersion, await present(ports, current));
        const composed = await composeSection(ports, projectId, from);
        const { body } = place(current.current.body, from, composed, typeof command?.under === 'string' ? command.under : undefined);
        const scope = { workspaceId, projectId };
        const taskFence = await prepareDocBodyTaskUse(ports, current, [current.current.body, body], [from]);
        await requireSourceStill(ports, projectId, from);
        const existing = (await ports.work.links([id])).some((link) => link.role === 'source' && link.fromType === 'doc'
          && link.fromId === id && link.toType === from.type && link.toId === from.id);
        await linkSource(ports, scope, id, from, by);
        if (body === current.current.body) {
          // A new source link alone is a saved use; an exact existing one is an observation.
          if (!existing) { await taskFence.mark(); await ports.events.record(principal, workspaceId, 'project.doc_updated.v1', projectId, { docId: id, version }); }
          return present(ports, current);
        }
        if (body.length > DOC_LIMITS.body) throw new RuleViolationError('The doc would become too long; start a new doc for this', 'DOC_TOO_LONG');
        const reason = `Added the ${composed.label} “${composed.title}”`;
        const row = await ports.docs.append(id, { title: current.current.title, body, reason, author: by });
        await ports.live.rebindSaved(row, randomUUID());
        return commit(ports, principal, scope, row, false, taskFence);
      });
    },

    /** A deliberate immutable version of one confirmed live head; never a client-supplied body. */
    async saveLiveVersion(principal: Principal, docId: string, command: SaveLiveDocCommand, expected: number | undefined): Promise<Doc> {
      if (principal.kind !== 'human') throw new ForbiddenError('People save the shared working copy', 'DOC_LIVE_NEEDS_PERSON');
      const by = authorOf(principal, false);
      const version = valid.expectedVersion(expected);
      if (!command || !valid.isId(command.generation) || !Number.isSafeInteger(command.headSequence) || command.headSequence < 0
        || typeof command.headHash !== 'string' || !/^[a-f0-9]{64}$/.test(command.headHash)) throw new InvalidInputError('An acknowledged shared head is required');
      const title = command.title === undefined ? undefined : text.title(command.title);
      const cause = text.cause(command.cause, ['restore', 'keep_mine', 'page_left']);
      return uow.run(async (ports) => {
        const { id, projectId, workspaceId } = await authorized(ports, principal, docId, 'write');
        const current = await ports.docs.find(id, { lock: true });
        if (!current) throw notFound();
        // A rolled-back live refusal carries no protected postimage beyond its held fence.
        if (current.doc.currentVersion !== version) throw new ConflictError('The saved version changed. Read the current shared head before saving.', 'VERSION_CONFLICT');
        const head = await ports.live.lock(id);
        if (!head || head.generation !== command.generation || head.sequence !== command.headSequence || head.hash !== command.headHash
          || head.savedVersion !== current.doc.currentVersion) {
          throw new ConflictError('The shared head changed. Synchronize before saving its version.', 'DOC_LIVE_HEAD_CHANGED');
        }
        // A snapshot is byte-for-byte the acknowledged body; never normalize it on this path.
        if (typeof head.body !== 'string' || head.body.length > DOC_LIMITS.body) throw new RuleViolationError('The shared text exceeds the doc limit', 'DOC_TOO_LONG');
        const next = { title: title ?? current.current.title, body: head.body };
        const change = text.describeChange(current.current, next);
        if (!change) return present(ports, current);
        const caused = await causeSentence(ports, id, by, cause, current.doc.currentVersion, next);
        const taskFence = await prepareDocBodyTaskUse(ports, current, [current.current.body, next.body]);
        const row = await ports.docs.append(id, { ...next, reason: caused || change, author: by });
        const snapshot = await ports.live.bindSnapshot(row, head);
        return commit(ports, principal, { workspaceId, projectId }, snapshot, false, taskFence);
      });
    },
  };
}
