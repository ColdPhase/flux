import type { Doc, DocMention, SaveLiveDocCommand } from './docs.js';
import type { MessageFile } from './files.js';
import type { NamedPrincipal } from './work.js';

/** #228 integration seam. The production operator control is FLUX_LIVE_EDITING. */
export const EDITING_SOCKET_PATH = '/api/v1/editing';
/** The process's live Wiki capability. Clients mount live editors only when it is `configured`;
 * otherwise the Wiki behaves exactly as without #228 (#239 review). The map's live editing was removed with the map (C-75). */
export const EDITING_CAPABILITIES_PATH = '/api/v1/live-editing/capabilities';
export type EditingCapability = 'configured' | 'unavailable';
export const liveDocPath = (id: string) => `/api/v1/docs/${id}/live`;
export const liveDocEnrollPath = (id: string) => `${liveDocPath(id)}/enroll`;
export const liveDocSavePath = (id: string) => `${liveDocPath(id)}/save`;
export const liveDocReceiptPath = (id: string, commandId: string) => `${liveDocPath(id)}/receipts/${commandId}`;

export const EDITING_LIMITS = {
  frameBytes: 65_536, chunkBytes: 61_440, assemblyBytes: 8 * 1024 * 1024,
  chunks: 144, assemblyTimeoutMs: 10_000, outputWindowBytes: 1024 * 1024,
  bodyUnits: 100_000,
} as const;

export interface LiveHead {
  workspaceId: string;
  resourceId: string;
  generation: string;
  sequence: number;
  hash: string;
}
export interface LiveDocBootstrap extends LiveHead {
  kind: 'wiki';
  savedVersion: number;
  savedSequence: number;
  body: string;
  html: string;
  mentions: DocMention[];
  /** The text's references that are files of the space now (C-85). */
  files: MessageFile[];
  /** Bounded public Yjs v1 update/state-vector, base64; never a private recovery draft. */
  checkpoint: string;
  stateVector: string;
  canWrite: boolean;
  actor: NamedPrincipal;
}
export interface EnrollLiveDoc {
  generation: string;
  replicaId: number;
  /** Only the same surviving Y.Doc may renew its previously issued instance. */
  instanceId?: string;
}
export interface EnrolledLiveDoc {
  generation: string;
  replicaId: number;
  instanceId: string;
  expiresAt: string;
}

/** Immutable persistent intent; actor/scope are checked against server identity, never trusted from this input. */
export interface WikiTextEnvelope {
  workspace: string;
  kind: 'wiki';
  room: string;
  generation: string;
  actor: string;
  operation: 'text';
  uuid: string;
  replica: number;
  parameters: null;
}
/** Binary: four-byte big-endian UTF-8 JSON header length, header, then exact Yjs update chunk. */
export interface WikiTextChunk extends WikiTextEnvelope { index: number; count: number }
export interface LiveUpdateChunk {
  type: 'update';
  deliveryId: string;
  generation: string;
  sequence: number;
  hash: string;
  commandId: string;
  actor: NamedPrincipal;
  index: number;
  count: number;
}

/** Bounded binary UTF-8 JSON `{html, mentions}` for sanitized live readers, including the 100k boundary. */
export interface LivePreviewChunk {
  type: 'preview'; deliveryId: string; generation: string; sequence: number; hash: string; index: number; count: number;
}

export interface LiveCursor {
  /** Base64 public encoded Yjs relative positions; each is bounded and validated against the current head. */
  anchor: string;
  head: string;
}
export type EditingClientMessage =
  | { type: 'subscribe'; generation: string; afterSequence: number }
  | { type: 'received'; deliveryId: string; index: number }
  | { type: 'cursor'; generation: string; cursor: LiveCursor | null };

export interface LiveReceipt extends LiveHead {
  commandId: string;
  operation: 'text' | 'save';
  fingerprint: string;
  /** Exact known duplicates receive a receipt but do not acquire a new contribution sequence. */
  changed: boolean;
  savedDoc?: Doc;
}
export type EditingServerMessage =
  | ({ type: 'head'; kind: 'wiki'; canWrite: boolean; actor: NamedPrincipal; savedVersion?: number } & LiveHead)
  | ({ type: 'ack' } & LiveReceipt)
  | { type: 'preview'; generation: string; sequence: number; hash: string; html: string; mentions: DocMention[] }
  | { type: 'presence'; generation: string; connectionId: string; actor: NamedPrincipal; cursor: LiveCursor | null; slot: number; expiresAt: string }
  /** `title`: the saved version's title, so an open page follows a rename without reading the page (#950). */
  | { type: 'saved'; generation: string; sequence: number; hash: string; savedVersion: number; savedSequence: number; title: string }
  | { type: 'resync'; reason: 'gap' | 'generation' | 'backpressure'; generation: string }
  | { type: 'error'; code: string; commandId?: string; outcome: 'refused' | 'unknown'; retryable: boolean }
  | { type: 'revoked' };

export interface SaveSharedDoc extends SaveLiveDocCommand {
  clientCommandId: string;
  expectedVersion: number;
}
