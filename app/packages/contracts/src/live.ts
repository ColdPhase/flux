/** Human live collaboration at an existing project object (issues #59/#61). */
export const LIVE_SESSIONS_PATH = '/api/v1/live-sessions';
export const liveSessionPath = (id: string) => `${LIVE_SESSIONS_PATH}/${id}`;
export const LIVE_CAPABILITIES_PATH = `${LIVE_SESSIONS_PATH}/capabilities`;
/** The spaces you can open where a call is on with someone in it (F-041): the call glyph in the sidebar and the Spaces list. */
export const LIVE_SPACES_PATH = `${LIVE_SESSIONS_PATH}/spaces`;
export interface LiveSpacesResponse { projectIds: string[] }

/**
 * A member's notice of a call about the same place, and the invitation of the same person to it, is sent once in this many minutes (F-041,
 * #1347): a call that ends and is started again, or an invitation sent again, within it makes no new Inbox item, push or chime. The call
 * itself still starts and still shows its Join in the space.
 */
export const CALL_NOTICE_PAUSE_MINUTES = 5;

/** The calls of a space's conversation, or of one task's discussion with `?task=<id>` (F-041 point 6): the conversation's call lines. */
export const projectCallsPath = (projectId: string) => `/api/v1/projects/${projectId}/calls`;

/**
 * One call as its line in the conversation (F-041): who started it and when, who has been in it, and while it is on who is in it now.
 * Identifiers and times only: never a recap of what was said, also in an encrypted space. It is an event, not a message.
 */
export interface LiveCallLine {
  id: string;
  context: LiveContextRef;
  startedBy: string;
  startedAt: string;
  /** Null while the call is on. */
  endedAt: string | null;
  /** Who has been in it, first join first (the starter among them once connected). */
  joinedBy: string[];
  /** While it is on: who is in it now, as the media server says; null when that cannot be read or once it ended. */
  inCall: string[] | null;
  /**
   * The people of this line who left the company or were removed, and have not come back, by id: "Stefan Kowal (removed)" (founder decision,
   * Hubert, 2026-11-17, #1424). They are no longer among the space's people, so the reader's list of names cannot name them. Absent when none.
   */
  removed?: Record<string, string>;
}
export interface LiveCallLinesResponse { items: LiveCallLine[] }
export const projectLiveSessionsPath = (projectId: string) => `/api/v1/projects/${projectId}/live-sessions`;
export const liveJoinPath = (id: string) => `${liveSessionPath(id)}/join`;
export const liveLeavePath = (id: string) => `${liveSessionPath(id)}/leave`;
export const livePresentPath = (id: string) => `${liveSessionPath(id)}/present`;
export const livePresentationsPath = (id: string) => `${liveSessionPath(id)}/presentations`;
/** C-79 (#1661): the presenter stops their Show for everyone in the call. */
export const liveStopShowingPath = (id: string) => `${liveSessionPath(id)}/stop-showing`;
/** C-87 (#1722): who the caller follows in the call (the presenter's id), or nobody (null); the presenter's line reads it. */
export const liveFollowingPath = (id: string) => `${liveSessionPath(id)}/following`;
export interface SetLiveFollowingCommand { presenterId: string | null }
/** The media participant attribute that carries it: written by Flux's server only, read by the room (C-87, #1722). */
export const LIVE_FOLLOWING_ATTRIBUTE = 'following';
/**
 * C-88 (#1700): the caller's own link is weak (Flux's measure of loss and round-trip time from the WebRTC statistics of the caller's browser) or
 * no longer is. The room's people read it as the signal bars on the caller's face.
 */
export const liveLinkPath = (id: string) => `${liveSessionPath(id)}/link`;
export interface SetLiveLinkCommand { weak: boolean }
/** The media participant attribute that carries it ("weak", or absent): written by Flux's server only, read by the room (C-88, #1700). */
export const LIVE_LINK_ATTRIBUTE = 'link';
export const LIVE_LINK_WEAK = 'weak';
export const liveInvitePath = (id: string) => `${liveSessionPath(id)}/invitations`;
export const LIVE_INVITATIONS_PATH = '/api/v1/live-invitations';
/** Every kind of place a call can belong to. */
export const LIVE_CONTEXT_TYPES = ['space', 'conversation', 'work', 'doc'] as const satisfies readonly LiveContextRef['type'][];
export const liveInvitationReplyPath = (id: string) => `${LIVE_INVITATIONS_PATH}/${id}/reply`;

/**
 * The anchor is an existing object; a live session does not duplicate its saved work. `space` is a call of the space itself, started from
 * its conversation ("Call in <space>", F-041); its id is the space's (project) id.
 */
export type LiveContextRef =
  | { type: 'space'; id: string }
  | { type: 'conversation'; id: string }
  | { type: 'work'; id: string }
  | { type: 'doc'; id: string };

/**
 * Identifiers only. Receivers load text through the normal authorized Flux API.
 * A Wiki page (`material`) with `section` is the live page (C-79, #1662), opened at its `section-N` heading (0: its top); without it,
 * that saved version of the page (shown from History).
 */
export type LivePresentationRef =
  | { type: 'message'; id: string; version: number }
  | { type: 'material'; id: string; version: number; section?: number }
  | { type: 'work'; id: string; version: number };

export interface StartLiveSessionCommand {
  context: LiveContextRef;
  /** Caller-chosen UUID permits retry after a lost response. */
  clientSessionId: string;
}

/** The highest heading number a Show names (`section-999`), as C-62's `#section-N` addresses. */
export const LIVE_SECTION_MAX = 999;

export interface PresentLiveContextCommand {
  ref: LivePresentationRef;
  /** Caller-chosen UUID deduplicates a presentation retry. */
  clientEventId: string;
}

/** Committed references only; the object body is loaded through its own authorized API. */
export interface LivePresentation {
  id: string;
  generation: number;
  createdBy: string;
  ref: LivePresentationRef;
  createdAt: string;
}

export interface LivePresentationPage {
  items: LivePresentation[];
  /** ID of the last visible item, or null when there is no further visible item. */
  nextAfter: string | null;
}

/** The recipient is an opaque Flux user ID, not necessarily a UUID. */
export interface InviteLiveSessionCommand { recipientId: string }
export interface ReplyLiveInvitationCommand { choice: 'later' | 'text' }

export interface LiveSession {
  id: string;
  projectId: string;
  context: LiveContextRef;
  /** `rotating` and `ending` both deny admission while the old room is retired. */
  state: 'available' | 'rotating' | 'ending' | 'ended';
  generation: number;
  createdBy: string;
  createdAt: string;
  /** Who has been in the call, first join first (F-041): with `createdBy` alone, nobody else has joined it yet. */
  joinedBy: string[];
  /** Connected people from the SFU, never from token issuance; null when it cannot be queried. */
  participants: { userId: string; joinedAt: string }[] | null;
}

export interface LiveJoinGrant {
  session: LiveSession;
  /** Operator-provided WSS endpoint. Never inferred from an untrusted request header. */
  mediaUrl: string;
  /** Short-lived room-scoped LiveKit token. This is not a Flux API token. */
  token: string;
  expiresAt: string;
}
