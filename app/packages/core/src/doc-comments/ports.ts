import type { DocCommentAnchor, DocCommentAuthor } from '@flux/contracts';
import type { Principal } from '../principal.js';

/**
 * Ports of comments on a passage of a Wiki page (C-85, #1648). Core states what it needs; the server implements them with the access policy,
 * Yjs and the `@flux/db` rows (`apps/server/src/doc-comments/adapters.ts`).
 */

/** Where a thread's passage is stored: two relative positions, two offsets into a generation's first text, or nothing (removed). */
export type CommentPlace = { generation: string; start: string; end: string } | { generation: string; from: number; to: number } | null;

export interface CommentThreadRecord {
  id: string; workspaceId: string; projectId: string; docId: string; authorId: string | null; author: DocCommentAuthor; quote: string;
  startedVersion: number; anchor: CommentPlace; resolvedAt: Date | null; resolvedBy: { id: string; name: string } | null; createdAt: Date;
  messages: { id: string; author: DocCommentAuthor; body: string; createdAt: Date }[];
}

export interface CommentPage { id: string; workspaceId: string; projectId: string; currentVersion: number; title: string }

export interface DocCommentAccess {
  /**
   * The page when the principal may read it now; with `lock` its access rows are held while the change is made, so someone removed
   * meanwhile changes nothing. `canEdit`: they may also write in its space. Throws the policy's 404 (`DOC_NOT_FOUND`) otherwise.
   */
  page(principal: Principal, docId: string, options: { lock: boolean }): Promise<CommentPage & { canEdit: boolean }>;
}

export interface DocCommentRepository {
  /** The page's shared text now; `share` holds it until the transaction ends, so a native write's new generation waits (or this waits). */
  head(docId: string, options?: { share?: boolean }): Promise<{ generation: string; initialized: boolean } | null>;
  list(docId: string, limit: number): Promise<CommentThreadRecord[]>;
  find(commentId: string): Promise<CommentThreadRecord | null>;
  start(input: { id: string; workspaceId: string; projectId: string; docId: string; authorId: string; quote: string; startedVersion: number;
    anchor: Exclude<CommentPlace, null>; message: { id: string; body: string; via: string | null } }): Promise<void>;
  reply(thread: { id: string; workspaceId: string; projectId: string; docId: string }, message: { id: string; authorId: string; body: string; via: string | null }): Promise<void>;
  resolve(commentId: string, by: string | null): Promise<boolean>;
}

/** The page's shared text (Yjs), which core does not read: the server's adapter does. */
export interface DocCommentAnchors {
  /** Whether `encoded` is one Yjs relative position (base64, at most `DOC_COMMENT_LIMITS.anchor` bytes). */
  valid(encoded: string): boolean;
  /** The stored place as the open page reads it now, or null when it has none (removed, or a generation that has not opened yet). */
  present(docId: string, place: CommentPlace, head: { generation: string; initialized: boolean } | null): Promise<DocCommentAnchor | null>;
}

export interface DocCommentPorts {
  access: DocCommentAccess;
  comments: DocCommentRepository;
  anchors: DocCommentAnchors;
  events: { record(principal: Principal, workspaceId: string, kind: string, objectId: string, data: Record<string, unknown>): Promise<void> };
}

export interface DocCommentUnitOfWork { run<T>(work: (ports: DocCommentPorts) => Promise<T>): Promise<T> }
