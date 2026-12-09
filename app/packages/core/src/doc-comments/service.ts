import { DOC_COMMENT_EVENTS, DOC_COMMENT_LIMITS, type DocComment, type DocComments, type StartDocComment } from '@flux/contracts';
import { randomUUID } from 'node:crypto';
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from '../access/errors.js';
import type { Principal } from '../principal.js';
import type { CommentThreadRecord, DocCommentPorts, DocCommentUnitOfWork } from './ports.js';

// Comments on a passage of a Wiki page (C-85, #1648; founder decision, Hubert, 2026-12-08).
//
// - Everyone who may read the page starts a thread and answers in one (a guest who reads the space too). The thread's author and anyone who may
//   edit the page resolve and reopen it. Someone who cannot read the page is told it is not there, whatever they ask.
// - A thread never changes the page's text and never makes a version: it records the version the page had when it started.
// - The passage is where the open page's shared text says (two Yjs relative positions of its current generation). A thread can start only
//   on the generation the page has now; a page whose text a native write just replaced answers 409 and the editor starts again on the new one.
// - Each message records one event (ids only) to the space: the open pages read their threads again, and the notices are made from it.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notThere = () => new NotFoundError('Doc', 'DOC_NOT_FOUND');
const threadNotThere = () => new NotFoundError('Comment', 'COMMENT_NOT_FOUND');

function words(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new InvalidInputError('Write a message', 'COMMENT_EMPTY');
  if (value.length > DOC_COMMENT_LIMITS.body) throw new InvalidInputError(`A message has at most ${DOC_COMMENT_LIMITS.body} characters`, 'COMMENT_TOO_LONG');
  return value.trim();
}

function person(principal: Principal) {
  if (principal.kind !== 'human') throw new ForbiddenError('A person writes a comment', 'COMMENT_NOT_ALLOWED');
  return principal.id;
}

export function createDocCommentUseCases(unit: DocCommentUnitOfWork) {
  async function present(ports: DocCommentPorts, thread: CommentThreadRecord, canEdit: boolean, viewer: string, head: Awaited<ReturnType<DocCommentPorts['comments']['head']>>): Promise<DocComment> {
    return { id: thread.id, docId: thread.docId, projectId: thread.projectId, quote: thread.quote,
      anchor: await ports.anchors.present(thread.docId, thread.anchor, head), removed: thread.anchor === null,
      startedOnVersion: thread.startedVersion, createdAt: thread.createdAt.toISOString(), author: thread.author,
      resolved: thread.resolvedAt ? { by: thread.resolvedBy, at: thread.resolvedAt.toISOString() } : null,
      messages: thread.messages.map((message) => ({ id: message.id, author: message.author, body: message.body, createdAt: message.createdAt.toISOString() })),
      canResolve: canEdit || (thread.authorId !== null && thread.authorId === viewer) };
  }

  async function one(ports: DocCommentPorts, commentId: string, canEdit: boolean, viewer: string): Promise<DocComment> {
    const thread = await ports.comments.find(commentId);
    if (!thread) throw threadNotThere();
    return present(ports, thread, canEdit, viewer, await ports.comments.head(thread.docId));
  }

  /** The thread and its page when the principal may read the page now (its access rows held), else not there. */
  async function threadOf(ports: DocCommentPorts, principal: Principal, commentId: unknown) {
    if (typeof commentId !== 'string' || !UUID.test(commentId)) throw threadNotThere();
    const thread = await ports.comments.find(commentId.toLowerCase());
    if (!thread) throw threadNotThere();
    try {
      return { thread, page: await ports.access.page(principal, thread.docId, { lock: true }) };
    } catch (error) {
      if (error instanceof NotFoundError) throw threadNotThere();
      throw error;
    }
  }

  return {
    /** The page's threads, newest first, for whoever may read it now. */
    async list(principal: Principal, docId: unknown): Promise<DocComments> {
      if (typeof docId !== 'string' || !UUID.test(docId)) throw notThere();
      return unit.run(async (ports) => {
        const page = await ports.access.page(principal, docId.toLowerCase(), { lock: false });
        const head = await ports.comments.head(page.id);
        const threads = await ports.comments.list(page.id, DOC_COMMENT_LIMITS.threads);
        return { comments: await Promise.all(threads.map((thread) => present(ports, thread, page.canEdit, principal.id, head))) };
      });
    },

    /** Starts a thread on the passage with its first message. `via`: the local client that posts for its owner (LC-2). */
    async start(principal: Principal, docId: unknown, input: StartDocComment, via: string | null = null): Promise<DocComment> {
      const authorId = person(principal);
      if (typeof docId !== 'string' || !UUID.test(docId)) throw notThere();
      const body = words(input?.body);
      const quote = typeof input?.quote === 'string' ? input.quote : '';
      if (!quote.trim() || quote.length > DOC_COMMENT_LIMITS.quote) throw new InvalidInputError(`Select up to ${DOC_COMMENT_LIMITS.quote} characters of the page`, 'COMMENT_PASSAGE_INVALID');
      const anchor = input?.anchor;
      if (!anchor || typeof anchor.generation !== 'string' || !UUID.test(anchor.generation) || typeof anchor.start !== 'string' || typeof anchor.end !== 'string'
        || !shortBase64(anchor.start) || !shortBase64(anchor.end)) throw new InvalidInputError('The passage is not one of this page', 'COMMENT_PASSAGE_INVALID');
      return unit.run(async (ports) => {
        if (!ports.anchors.valid(anchor.start) || !ports.anchors.valid(anchor.end)) throw new InvalidInputError('The passage is not one of this page', 'COMMENT_PASSAGE_INVALID');
        const page = await ports.access.page(principal, docId.toLowerCase(), { lock: true });
        const head = await ports.comments.head(page.id, { share: true });
        if (!head?.initialized || head.generation !== anchor.generation.toLowerCase()) {
          throw new ConflictError('The page changed; select the words again', 'DOC_LIVE_GENERATION_CHANGED');
        }
        const id = randomUUID(), messageId = randomUUID();
        await ports.comments.start({ id, workspaceId: page.workspaceId, projectId: page.projectId, docId: page.id, authorId, quote,
          startedVersion: page.currentVersion, anchor: { generation: head.generation, start: anchor.start, end: anchor.end }, message: { id: messageId, body, via } });
        const made = await one(ports, id, page.canEdit, authorId);
        // Last: recording an event takes the stream's sequence lock.
        await ports.events.record(principal, page.workspaceId, DOC_COMMENT_EVENTS.posted, page.projectId, { docId: page.id, commentId: id, messageId });
        return made;
      });
    },

    /** Answers in the thread: the thread as it is now and the new message's id. `via`: the local client that posts for its owner (LC-2). */
    async reply(principal: Principal, commentId: unknown, input: { body?: unknown }, via: string | null = null): Promise<{ thread: DocComment; messageId: string }> {
      const authorId = person(principal);
      const body = words(input?.body);
      return unit.run(async (ports) => {
        const { thread, page } = await threadOf(ports, principal, commentId);
        const messageId = randomUUID();
        await ports.comments.reply(thread, { id: messageId, authorId, body, via });
        const answer = await one(ports, thread.id, page.canEdit, authorId);
        await ports.events.record(principal, page.workspaceId, DOC_COMMENT_EVENTS.posted, page.projectId, { docId: page.id, commentId: thread.id, messageId });
        return { thread: answer, messageId };
      });
    },

    /** Resolves or reopens the thread: its author, or someone who may edit the page. Doing what is already done changes nothing. */
    async resolve(principal: Principal, commentId: unknown, input: { resolved?: unknown }): Promise<DocComment> {
      const by = person(principal);
      if (typeof input?.resolved !== 'boolean') throw new InvalidInputError('resolved is true or false');
      const resolved = input.resolved;
      return unit.run(async (ports) => {
        const { thread, page } = await threadOf(ports, principal, commentId);
        if (!page.canEdit && thread.authorId !== by) throw new ForbiddenError('Only who started this thread, or someone who can edit the page, can resolve it', 'COMMENT_RESOLVE_FORBIDDEN');
        const changed = await ports.comments.resolve(thread.id, resolved ? by : null);
        const answer = await one(ports, thread.id, page.canEdit, by);
        if (changed) await ports.events.record(principal, page.workspaceId, DOC_COMMENT_EVENTS.resolved, page.projectId, { docId: page.id, commentId: thread.id });
        return answer;
      });
    },
  };
}

/** A base64 text short enough to be one relative position; the adapter decodes it. */
function shortBase64(encoded: string) {
  return encoded.length > 0 && encoded.length <= Math.ceil(DOC_COMMENT_LIMITS.anchor / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded);
}
