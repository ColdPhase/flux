import {
  LIVE_CAPABILITIES_PATH, LIVE_INVITATIONS_PATH, LIVE_SESSIONS_PATH, LIVE_SPACES_PATH, projectCallsPath, type LiveCallLinesResponse, projectLiveSessionsPath, liveInvitationReplyPath, liveInvitePath, liveJoinPath, liveLeavePath,
  liveFollowingPath, liveLinkPath, livePresentPath, livePresentationsPath, liveSessionPath, liveStopShowingPath,
  type LiveContextRef, type LiveJoinGrant, type LiveSpacesResponse, type LivePresentationPage, type LivePresentationRef, type LiveSession,
} from '@flux/contracts';
import { request } from '../api/client';

/**
 * The live-session API of #61 (issue #62 interface). Every call is authorized again on the
 * server; nothing here decides who may see a session. Media tokens are room grants only.
 */
export type LiveCapability = 'configured' | 'unavailable';

export interface LiveInvitationRow {
  id: string;
  sessionId: string;
  projectId: string;
  inviterId: string;
  recipientId: string;
  response: 'pending' | 'later' | 'text';
  createdAt: string;
  respondedAt: string | null;
}

export interface LiveInvitationReply {
  invitation: LiveInvitationRow;
  next: { kind: 'stay' } | { kind: 'open_project_conversation'; projectId: string; context: LiveContextRef };
}

export const liveCapability = (signal?: AbortSignal) =>
  request<{ status: LiveCapability }>(LIVE_CAPABILITIES_PATH, { signal }).then((body) => body.status);

export const startSession = (context: LiveContextRef, clientSessionId: string) =>
  request<LiveSession>(LIVE_SESSIONS_PATH, { method: 'POST', body: { context, clientSessionId } });

export const getSession = (id: string, signal?: AbortSignal) => request<LiveSession>(liveSessionPath(id), { signal });

export const joinSession = (id: string) => request<LiveJoinGrant>(liveJoinPath(id), { method: 'POST' });

export const leaveSession = (id: string) => request<void>(liveLeavePath(id), { method: 'POST' });

export const presentInSession = (id: string, ref: LivePresentationRef, clientEventId: string) =>
  request<void>(livePresentPath(id), { method: 'POST', body: { ref, clientEventId } });

/** C-79 (#1661): ends your Show for everyone in the call. */
export const stopShowingInSession = (id: string) => request<void>(liveStopShowingPath(id), { method: 'POST' });

/** C-87 (#1722): tells the call whom you follow (the presenter's id; null: nobody), so the presenter's line can name you. Nothing is stored. */
export const followInSession = (id: string, presenterId: string | null) =>
  request<void>(liveFollowingPath(id), { method: 'POST', body: { presenterId } });

/** C-88 (#1700): tells the call your link is weak (or no longer), so the others see the signal bars on your face. Nothing is stored. */
export const linkInSession = (id: string, weak: boolean) =>
  request<void>(liveLinkPath(id), { method: 'POST', body: { weak } });

export const listPresentations = (id: string, after: string | null, signal?: AbortSignal) =>
  request<LivePresentationPage>(`${livePresentationsPath(id)}?limit=50${after ? `&after=${after}` : ''}`, { signal });

// Shared: the header's Call, its cue and More's row read one space's calls together on the same event (#1175).
export const discoverSessions = (projectId: string, signal?: AbortSignal) =>
  request<{ items: LiveSession[]; nextBefore: string | null }>(`${projectLiveSessionsPath(projectId)}?limit=20`, { signal, share: true });

export const inviteToSession = (id: string, recipientId: string) =>
  request<LiveInvitationRow>(liveInvitePath(id), { method: 'POST', body: { recipientId } });

export const replyToInvitation = (id: string, choice: 'later' | 'text') =>
  request<LiveInvitationReply>(liveInvitationReplyPath(id), { method: 'POST', body: { choice } });

export const pendingInvitations = (signal?: AbortSignal) =>
  request<{ items: LiveInvitationRow[]; nextCursor: string | null }>(`${LIVE_INVITATIONS_PATH}?limit=50`, { signal });

/** The spaces where a call is on with someone in it (F-041): the call glyph in the sidebar and the Spaces list. */
export const liveSpaces = (signal?: AbortSignal) => request<LiveSpacesResponse>(LIVE_SPACES_PATH, { signal, share: true });

/** A space conversation's call lines, or a task discussion's with `taskId` (F-041 point 6). */
export const callLines = (projectId: string, taskId: string | null, signal?: AbortSignal) =>
  request<LiveCallLinesResponse>(`${projectCallsPath(projectId)}${taskId ? `?task=${taskId}` : ''}`, { signal, share: true });
