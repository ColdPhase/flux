import { docCommentMessagesPath, docCommentResolvedPath, docCommentsPath, type DocComment, type DocComments, type StartDocComment } from '@flux/contracts';
import { request } from '../api/client';

// Comments on a passage of a Wiki page (C-85, #1648): the page's threads, starting one, answering and resolving. Each change answers the thread.

export const listComments = (docId: string, signal?: AbortSignal) => request<DocComments>(docCommentsPath(docId), { signal }).then((list) => list.comments);
export const startComment = (docId: string, command: StartDocComment) => request<DocComment>(docCommentsPath(docId), { method: 'POST', body: command });
export const replyToComment = (commentId: string, body: string) => request<DocComment>(docCommentMessagesPath(commentId), { method: 'POST', body: { body } });
export const resolveComment = (commentId: string, resolved: boolean) => request<DocComment>(docCommentResolvedPath(commentId), { method: 'PUT', body: { resolved } });
