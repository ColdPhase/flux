import type { LoaderFunctionArgs } from 'react-router';
import type { Conversation, ConversationRootWindow, ObjectNotice, Page, Project, TaskCreationNotice, WorkspaceMember } from '@flux/contracts';
import { spaceOf } from '../project/data';
import { afterMotionStarts } from '../ui';
import { getConversation, getConversationView } from './api';

/** The project's one conversation (UI116-1): the newest roots and task announcements (UI116-3), and the thread a URL opens. */
export interface ProjectData {
  project: Project; roots: ConversationRootWindow; notices: Page<TaskCreationNotice>; objectNotices: Page<ObjectNotice>; members: WorkspaceMember[]; conversation: Conversation | null;
}
/** What the conversation's own route reads: everything of `ProjectData` but the open thread, which its child route reads. */
export type ProjectViewData = Omit<ProjectData, 'conversation'>;
export async function projectConversationLoader({ params, request }: LoaderFunctionArgs): Promise<ProjectViewData> {
  const projectId = params.projectId!;
  // What the conversation shows comes in one read (#1109); the space is the one its frame is reading, or the kept one.
  const [project, view] = await Promise.all([spaceOf(projectId, request.signal), getConversationView(projectId, request.signal)]);
  return { project, roots: view.roots, notices: view.taskNotices, objectNotices: view.objectNotices,
    // The company's people come with the view (#1429); a guest, who may not read them, gets none.
    members: view.members ?? [] };
}
/** The thread a URL opens (`conversations/:conversationId`), read by itself: opening or closing it reads nothing of the stream under it (#1689). */
export async function projectThreadLoader({ params, request }: LoaderFunctionArgs): Promise<Conversation> {
  // Opened in the app, its sheet or panel starts to move first, with its loading rows, and the read goes out after (#1689).
  await afterMotionStarts();
  const conversation = await getConversation(params.conversationId!, request.signal);
  if (conversation.projectId !== params.projectId) throw new Response('Not found', { status: 404 }); // i18n-skip: the body of a 404 response; the error page reads its status
  return conversation;
}
export const PROJECT_THREAD_ROUTE = 'project-thread';
