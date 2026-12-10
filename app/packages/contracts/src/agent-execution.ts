
/** Exact operations; an adapter advertises only the ones it actually implements. */
export const AGENT_OPERATIONS = ['work.create', 'work.update', 'work.creation.revert', 'decision.propose',
  // C-89 (#1692, #1694): an item added to a task's checklist or ticked, and a label made for the space; people rename and delete the labels.
  'work.checklist.add', 'work.checklist.tick', 'label.create',
  // C-94 (#1697): a reminder on a task for the agent's own owner.
  'work.reminder.set',
  // C-93 (#1756): a task put above or below another in its column, like a person's drag.
  'work.place',
  'doc.create', 'doc.update', 'doc.delete', 'doc.move', 'conversation.create', 'conversation.reply',
  // C-85 (#1648): an answer in a comment thread on a page, posted as its owner by a local client (LC-2).
  'doc.comment.reply',
  'cowork.claim', 'cowork.renew', 'cowork.release',
  'cowork.unit.create', 'cowork.unit.complete', 'cowork.unit.transfer', 'cowork.unit.decline',
  // #1217: a picture the server downloads and attaches to the run's answer (AG-8, C-59).
  'answer.picture.attach',
  // #1437: a file the run made (its CLI's scratch) or wrote (its content), attached to the run's answer like the asker's own upload (RT-5).
  'answer.file.attach'] as const;
export type AgentOperation = typeof AGENT_OPERATIONS[number];
export const AGENT_PEER_REQUEST_CLASSES = ['execute', 'review', 'plan'] as const;
export type AgentPeerRequestClass = typeof AGENT_PEER_REQUEST_CLASSES[number];
/** The role of a co-work unit, which is the class of the coordination command acting on it. There are no standing grants: a
 * local client's authority is its owner's rights at the moment of the call (F-036 AG-3).
 * `cowork.unit.create` targets the native TASK; its class is the role of the unit it CREATES and gives the creator no claim on it.
 * `cowork.unit.complete` / `cowork.unit.transfer` are the current HOLDER's, under the unit's live claim.
 * `cowork.unit.decline` is the RECEIVING assignee's, for its own still-unclaimed transferred unit. */
export const AGENT_OPERATION_CLASSES: Record<AgentOperation, readonly AgentPeerRequestClass[]> = {
  'work.create': ['execute', 'plan'], 'work.update': ['execute', 'plan'], 'work.creation.revert': ['execute', 'plan'],
  'decision.propose': ['execute', 'plan'],
  'work.checklist.add': ['execute', 'plan'], 'work.checklist.tick': ['execute', 'plan'], 'label.create': ['execute', 'plan'], 'work.reminder.set': ['execute', 'plan'], 'work.place': ['execute', 'plan'],
  'doc.create': ['execute', 'plan'], 'doc.update': ['execute', 'plan'], 'doc.delete': ['execute', 'plan'], 'doc.move': ['execute', 'plan'],
  'conversation.create': ['execute', 'plan'], 'conversation.reply': ['execute', 'plan'], 'doc.comment.reply': ['execute', 'plan'],
  'cowork.claim': ['execute', 'review', 'plan'], 'cowork.renew': ['execute', 'review', 'plan'], 'cowork.release': ['execute', 'review', 'plan'],
  'cowork.unit.create': ['execute', 'review', 'plan'],
  'cowork.unit.complete': ['execute', 'review', 'plan'], 'cowork.unit.transfer': ['execute', 'review', 'plan'],
  'cowork.unit.decline': ['execute', 'review', 'plan'],
  'answer.picture.attach': ['execute', 'plan'],
  'answer.file.attach': ['execute', 'plan'],
};
export type AgentJsonValue = null | boolean | number | string | AgentJsonValue[] | { [key: string]: AgentJsonValue };

export const AGENT_CONNECTIONS_PATH = '/api/v1/agent-connections';
export const agentConnectionPath = (connectionId: string) => `${AGENT_CONNECTIONS_PATH}/${connectionId}`;
export const AGENT_OAUTH_CONSENT_CONTEXT_PATH = '/api/v1/agent-oauth/consent-context';
export interface AuthenticatedAgentRuntime {
  id: string;
  workspaceId: string;
  connectionId: string;
  ownerUserId: string;
  agentId: string;
  /** Actual AS-owned OAuth client; clientInfo and owner labels are separate. */
  clientId: string;
  grantReferenceId: string;
  bindingGeneration: number;
  createdAt: string;
  expiresAt: string;
}

/** Postconditions are read from canonical rows, never from MCP-reported metadata. */
export type AgentPostcondition =
  | { kind: 'work' | 'decision' | 'material' | 'doc'; id: string; version: number }
  /** A page that was deleted (#941): the produced post-state is that it is no longer in this project. */
  | { kind: 'doc_removed'; id: string }
  /** A project message is immutable: its identity is its whole produced post-state. */
  | { kind: 'message'; id: string }
  /** A message of a comment thread on a page (C-85): immutable too, on the page the command targeted. */
  | { kind: 'comment_message'; id: string }
  | { kind: 'cowork.claim_state'; workspaceId: string; projectId: string; connectionId: string;
      unitId: string; role: AgentPeerRequestClass; version: number; generation: number;
      state: 'pending' | 'claimed' | 'paused' | 'completed' | 'stopped'; leaseId: string | null;
      leaseSessionId: string | null; leaseExpiresAt: string | null; checkpointId: string | null }
  /** A unit created by `cowork.unit.create`: its task (the command target), canonical lineage/run, actual role (the
   * class) and assignment, which may be another connection; the receipt itself records the creating connection.
   * Also the unit a holder completed or transferred (`cowork.unit.complete`/`.transfer`; the unit is the target). */
  | { kind: 'cowork.unit_state'; workspaceId: string; projectId: string; unitId: string; taskId: string;
      lineageTaskId: string; runId: string; role: AgentPeerRequestClass; assignmentConnectionId: string; version: number;
      state: 'pending' | 'claimed' | 'paused' | 'completed' | 'stopped' };

export interface AgentExecutionCommand {
  runtimeSessionId: string;
  clientCommandId: string;
  projectId: string;
  operation: AgentOperation;
  peerRequestClass: AgentPeerRequestClass;
  audience: { kind: 'project'; projectId: string };
  objectId: string | null;
  sources: { materialId: string; version: number }[];
  payload: AgentJsonValue;
}
export interface AgentCommandReceipt {
  clientCommandId: string;
  runtimeSessionId: string;
  operation: AgentOperation;
  projectId: string;
  value: AgentJsonValue;
  postconditions: AgentPostcondition[];
  completedAt: string;
}
