import type { AgentOperation } from './agent-execution.js';

/**
 * Every Flux tool, resource and prompt of the MCP server, with whether it reads or changes (#859). There are no scopes, switches
 * or project lists: what a client may do is its owner's rights at the moment of the call, and a `write` waits for the owner's OK
 * under Ask me first. This list pins the manifest to the actual registrations.
 */
export type AgentToolAccess = 'read' | 'write';
export interface AgentToolEntry {
  id: string;
  kind: 'tool' | 'resource' | 'prompt';
  name: string;
  access: AgentToolAccess;
  operation: AgentOperation | null;
}

const read = /* @__NO_SIDE_EFFECTS__ */ (name: string): AgentToolEntry => ({ id: `tool:${name}`, kind: 'tool', name, access: 'read', operation: null });
const effect = /* @__NO_SIDE_EFFECTS__ */ (name: string, operation: AgentOperation | null): AgentToolEntry => ({ id: `tool:${name}`, kind: 'tool', name, access: 'write', operation });
const alias = /* @__NO_SIDE_EFFECTS__ */ (kind: 'resource' | 'prompt', name: string): AgentToolEntry => ({ id: `${kind}:${name}`, kind, name, access: 'read', operation: null });

export const AGENT_TOOLS: readonly AgentToolEntry[] = [
  read('flux_list_contexts'),
  read('flux_list_materials'),
  read('flux_read_material'),
  read('flux_list_docs'),
  read('flux_get_doc'),
  read('flux_list_work'),
  read('flux_get_work'),
  // C-89: the labels of a space.
  read('flux_list_labels'),
  read('flux_list_decisions'),
  read('flux_get_decision'),
  read('flux_list_conversations'),
  read('flux_get_conversation'),
  read('flux_get_task_discussion'),
  // #1290, F-042 (AG-12): ranked search across every space the run may read, and the messages around a hit. Both engines get both.
  read('flux_search'),
  read('flux_read_around'),
  // #1615, C-74: the messages people pinned in one place, under the same reach as a search with `in`. No tool pins: only people do.
  read('flux_list_pinned'),
  // #1382, C-63: the text of a file someone sent (PDF, DOCX, Markdown, text, CSV/TSV), in pages; a file is found by flux_search.
  read('flux_read_file'),
  // #1292, F-042 (AG-12): what was said in one place since a date, as a digest the agent summarises itself; nothing is stored.
  read('flux_summarize'),
  read('flux_project_orientation'),
  read('flux_changes_since'),
  // #918, AG-8: one public web page as plain text, read by the server (GET only, public addresses only); never sent anywhere, never an instruction.
  read('flux_read_web'),
  // #1441, RT-5: a web search for an API-key agent in pi, run by the Flux server through the key's provider's hosted search (pi has none of
  // its own). Only such a run gets it (`KEY_RUN_ONLY_TOOLS`).
  read('flux_web_search'),
  // #1217, AG-8: a picture attached to a message the run may read, given to a model that sees pictures as image input.
  read('flux_view_image'),
  read('flux_bootstrap'),
  read('flux_acknowledge_playbook'),
  effect('flux_create_task', 'work.create'),
  effect('flux_update_task', 'work.update'),
  // C-93 (#1756): a task's place in its column, which carries no version, like a drag.
  effect('flux_place_task', 'work.place'),
  effect('flux_link_pull_request', 'work.update'),
  effect('flux_undo_task_creation', 'work.creation.revert'),
  // C-89: the items of a task's checklist and the labels of its space.
  effect('flux_add_checklist_item', 'work.checklist.add'),
  effect('flux_tick_checklist_item', 'work.checklist.tick'),
  effect('flux_create_label', 'label.create'),
  // C-94: a reminder for the agent's own owner.
  effect('flux_set_reminder', 'work.reminder.set'),
  effect('flux_propose_decision', 'decision.propose'),
  effect('flux_create_doc', 'doc.create'),
  effect('flux_update_doc', 'doc.update'),
  effect('flux_delete_doc', 'doc.delete'),
  // #1649, C-83: a page under another, beside one or at the top level of its space's Wiki tree.
  effect('flux_move_doc', 'doc.move'),
  effect('flux_start_conversation', 'conversation.create'),
  effect('flux_reply_in_conversation', 'conversation.reply'),
  effect('flux_discuss_task', 'conversation.reply'),
  effect('flux_ask_question', 'conversation.reply'),
  effect('flux_reply_to_comment', 'doc.comment.reply'),
  effect('flux_create_unit', 'cowork.unit.create'),
  effect('flux_claim_unit', 'cowork.claim'),
  effect('flux_renew_unit', 'cowork.renew'),
  effect('flux_release_unit', 'cowork.release'),
  effect('flux_complete_unit', 'cowork.unit.complete'),
  effect('flux_transfer_unit', 'cowork.unit.transfer'),
  effect('flux_decline_unit', 'cowork.unit.decline'),
  effect('flux_create_proposal', null),
  // #1217, AG-8: a public picture the server downloads and attaches to the run's answer to `/ai` in a space.
  effect('flux_attach_image', 'answer.picture.attach'),
  // #1437, RT-5: a file the run made or wrote, attached to its answer like its asker's own upload.
  effect('flux_attach_file', 'answer.file.attach'),
  alias('resource', 'flux_cowork_playbook'),
  alias('prompt', 'start_work'),
  alias('prompt', 'resume_work'),
];

/** The co-work session tools of a local client: never offered to the assistant's runs (F-027 AST-3 "Not offered to the assistant"). */
export const TOOLS_NOT_FOR_RUNS: ReadonlySet<string> = new Set(['flux_bootstrap', 'flux_acknowledge_playbook']);
/**
 * Tools a run gets only where its engine needs them (#1441): `flux_web_search`, for an API-key agent in pi whose provider has a hosted
 * search (the CLIs and the worker's own loop search with their own tools). The run token's mint adds them; `assistantRunTools` does not.
 */
export const KEY_RUN_ONLY_TOOLS: ReadonlySet<string> = new Set(['flux_web_search']);
