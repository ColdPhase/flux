/**
 * The registry of encrypted workspaces (F-030, #655, S2a; docs/product/encrypted-workspaces.md#inventory). Every table
 * of the `public` schema has a class, and every text or jsonb column of a content table is either sealed (an envelope,
 * `SEALED_COLUMNS`) or visible metadata with a reason (`VISIBLE_COLUMNS`). `tests/app/encryption-registry.test.ts`
 * reads the live catalog after all migrations and fails on anything unlisted (default-deny), on a sealed table without
 * its plaintext backstop, and on a backstop whose column list differs from this file.
 */

/**
 * - `content`: workspace content; its text/jsonb columns are classified below.
 * - `account`: user, session, OAuth, push and preference data (not a workspace's content).
 * - `system`: schema version, queues, cursors, rate limits and the key tables of F-030 (wraps and MACs, no content).
 * - `ai`: empty for a sealed workspace (F-029 forced off; `a_sealed_workspace_no_ai` backstops each with a workspace path).
 * - `refused`: a feature not offered in a sealed workspace (GitHub, F-030 Inventory); `a_sealed_workspace_refused`
 *   backstops each table with a workspace path, so the table never holds a row of one.
 */
export type TableClass = 'content' | 'account' | 'system' | 'ai' | 'refused';

const ai = [
  'agent_chat_file_text', 'agent_chat_messages', 'agent_chat_reads', 'agent_command_receipts', 'agent_connections',
  'agent_memory_items', 'agent_oauth_bindings', 'agent_playbook_acknowledgments',
  'agent_proposals', 'agent_questions', 'agent_runtime_auth_admission', 'agent_runtime_auth_operations', 'agent_runtime_bindings',
  'agent_runtime_client_history', 'agent_runtime_connections', 'agent_runtime_connection_models', 'agent_runtime_console_nonces', 'agent_runtime_operator_statements',
  'agent_runtime_sessions', 'agent_runtime_slots', 'agent_stops', 'agents', 'assistant_background_notes',
  'assistant_changes', 'assistant_job_runs', 'assistant_jobs',
  'agent_task_taking',
  'api_key_checks', 'assistant_settings', 'background_compute_connections', 'cowork_checkpoints', 'cowork_connection_slots',
  'cowork_units', 'personal_run_cites', 'personal_run_pictures', 'personal_run_private_texts', 'personal_run_web_reads', 'personal_run_web_searches',
  'personal_runs',
  // C-69 (0103, #1557): the pages' pictures of a PDF without text, read only by agents (`flux_view_image`, the file read). The worker writes
  // them only for a file of a plain space (`fileTextRows.claim` and `store` skip `workspace_sealed`), so a sealed workspace has none. The table
  // has no workspace path of its own (it is keyed by file), so it carries no `sealed_workspace_no_ai` trigger.
  'file_page_pictures',
  // C-91 (0123, #1580): what each picture a model read for search cost on a key (the key, the model, a time and an amount); never a picture, its words or a
  // file. Written only for a file of a plain space whose AI is on, and counted in the key's daily budget like `api_key_checks`.
  'handwriting_reads',
] as const;
const account = [
  'auth_accounts', 'auth_email_claims', 'auth_identity_audit', 'auth_idp_standing', 'auth_link_intents', 'auth_logout_tokens',
  'auth_session_identities', 'auth_sessions', 'auth_users', 'person_photos', 'auth_verifications', 'oauth_access_token', 'oauth_client', 'oauth_client_assertion',
  'oauth_client_resource', 'oauth_consent', 'oauth_grant_authentication', 'oauth_refresh_token', 'oauth_resource', 'jwks', 'push_subscriptions',
  'notification_addresses', 'notification_address_tokens', 'notification_address_sends', 'notification_preferences', 'notification_verification_sends', 'github_credentials',
  'github_oauth_flows',
  // #1471: who made a password reset link for whom, how, and when it was used or stopped. A company-level account row (user ids, a hashed
  // identifier, times): no workspace path, no text a person wrote, never the token; a sealed workspace has no part in it.
  'password_reset_links',
] as const;
const system = [
  'flux_schema_version', 'outbox', 'file_garbage', 'notification_cursor', 'password_attempts', 'auth_rate_limits', 'auth_sign_in_throttle', 'encrypted_workspace_creations', 'samples', 'sample_results', 'live_access_fences',
  'live_webhook_events', 'sealed_job_waits', 'workspace_keys', 'workspace_holders', 'workspace_dek_wraps', 'workspace_key_versions',
  'workspace_unlocks', 'workspace_removed_holders', 'workspace_removals', 'workspace_rotation_progress', 'workspace_wrap_grants', 'idempotency_account_operations',
  'event_data_tokens', 'event_data_keys', 'agent_task_events',
  // F-042 (#1294): vectors of rows that may be embedded (never a sealed placeholder, never a space with AI off) and the queue of rows waiting for one.
  'search_vectors', 'search_vector_queue', 'search_vector_state',
  // C-63 (#1382): the files waiting for their text to be read; plain spaces only (an encrypted space's files get no job).
  'file_text_jobs',
  // C-96 (#1761): the videos waiting to be converted; plain places only (an encrypted space's videos get no job).
  'video_jobs',
  // #1465: the model price lists, public prices; nothing of any person or space.
  'ai_price_lists',
  // C-84 (#1586): the company's languages (language codes, who last changed them, the state of the index and the OCR packs): one row for the whole Flux
  // and the downloaded packs' states; no text of any person or space, and no workspace.
  'company_languages', 'ocr_language_packs',
  // C-91 (#1580): which of the owner's keys reads pictures OCR could not (one row for the whole Flux: a key's id, who chose it, what the worker can do and the last
  // problem): no text of any person or space, and no workspace. An encrypted company's files are never read this way (the file reader skips `workspace_sealed`).
  'company_handwriting',
] as const;
const refused = [
  'github_bindings', 'github_deliveries', 'github_processing', 'github_rule_defaults', 'github_task_links',
  'github_task_rule_changes', 'github_task_rules',
  // F-040: an encrypted space keeps its letter, so its icon is never stored.
  'space_icons',
] as const;
const content = [
  'workspaces', 'workspace_members', 'project_ai_policies', 'projects', 'project_grants', 'project_conversations',
  'project_messages', 'message_references', 'message_pins', 'doc_comments', 'doc_comment_messages', 'project_message_observations', 'dm_message_observations', 'dm_reads', 'return_points', 'space_order', 'dms', 'dm_participants', 'dm_ai_off', 'dm_messages',
  'project_materials', 'project_material_versions', 'project_work_items', 'project_work_owners', 'task_reminders', 'project_labels', 'project_work_labels', 'project_task_activity', 'project_task_updates', 'project_task_notices',
  'project_task_plan_intents', 'project_task_dependencies', 'project_task_discussions', 'project_decision_discussions', 'project_decision_resumptions', 'task_creation_undo_receipts', 'native_command_receipts',
  'project_decisions', 'project_object_links', 'sketches', 'sketch_thoughts',
  'sketch_links', 'project_files', 'doc_live_heads', 'doc_live_archives', 'doc_live_updates', 'doc_live_snapshots', 'doc_live_presence',
  'doc_live_replicas', 'map_live_presence', 'map_live_gestures', 'map_live_heads', 'map_live_journal', 'map_live_object_versions', 'map_live_undone',
  'live_editing_intents', 'notifications', 'notification_generation_failures', 'notification_emails', 'notification_mutes', 'notification_follows', 'needs_you_states',
  'events', 'event_audience', 'idempotency_keys', 'search_documents', 'search_changes', 'live_sessions', 'live_presentations', 'live_invitations',
  'live_admissions', 'workspace_invites', 'workspace_removed_people',
] as const;

export const TABLE_CLASSES: Readonly<Record<string, TableClass>> = Object.freeze(Object.fromEntries([
  ...ai.map((t) => [t, 'ai'] as const), ...account.map((t) => [t, 'account'] as const), ...system.map((t) => [t, 'system'] as const),
  ...refused.map((t) => [t, 'refused'] as const), ...content.map((t) => [t, 'content'] as const),
]));

/** `text`: the envelope string. `json`: a jsonb column holding `{"$sealed": envelope}` of the value's JSON. `digest`: a sealed SHA-256 hex. */
export type SealedKind = 'text' | 'json' | 'digest';

export interface SealedColumn {
  readonly kind: SealedKind;
  /** The registry field in the AAD; `table.column` unless SQL copies the value (only `doc_live.*`). */
  readonly field: string;
}

/** How the backstop finds a row's workspace: its own column, or through a parent table. */
export type WorkspacePath = 'workspace_id' | { readonly column: string; readonly table: string; readonly key: string };

export interface SealedTable {
  /** The row's identity in the AAD: its primary-key columns, in order. */
  readonly identity: readonly string[];
  readonly workspace: WorkspacePath;
  readonly columns: Readonly<Record<string, SealedColumn>>;
  /**
   * The slice whose repositories seal this table. Every sealed table has its plaintext backstop from S2a-1 on, so a
   * table whose repository does not seal yet refuses a sealed workspace's writes (fail closed) instead of storing text.
   */
  readonly sealedBy: 'S2a-1' | 'S2a-2' | 'S2b';
}

const text = (field: string): SealedColumn => ({ kind: 'text', field });
const json = (field: string): SealedColumn => ({ kind: 'json', field });
const digest = (field: string): SealedColumn => ({ kind: 'digest', field });
function table(name: string, identity: string[], columns: Record<string, SealedKind>, sealedBy: SealedTable['sealedBy'],
  workspace: WorkspacePath = 'workspace_id', fields: Record<string, string> = {}): [string, SealedTable] {
  const make = { text, json, digest };
  return [name, { identity, workspace, sealedBy,
    columns: Object.fromEntries(Object.entries(columns).map(([column, kind]) => [column, make[kind](fields[column] ?? `${name}.${column}`)])) }];
}
const viaDoc = { column: 'doc_id', table: 'project_materials', key: 'id' } as const;
const viaSketch = { column: 'sketch_id', table: 'sketches', key: 'id' } as const;

export const SEALED_COLUMNS: Readonly<Record<string, SealedTable>> = Object.freeze(Object.fromEntries([
  table('projects', ['id'], { name: 'text' }, 'S2a-1'),
  table('project_messages', ['id'], { body: 'text', request_fingerprint: 'digest' }, 'S2a-1'),
  table('dms', ['id'], { title: 'text' }, 'S2a-1'),
  table('dm_messages', ['id'], { body: 'text', request_fingerprint: 'digest' }, 'S2a-1'),
  table('project_decisions', ['id'], { title: 'text', rationale: 'text' }, 'S2a-1'),
  table('idempotency_keys', ['principal', 'operation', 'key'], { response_body: 'json', request_hash: 'digest' }, 'S2a-1'),
  table('project_work_items', ['id'], { title: 'text', outcome: 'text', blocker: 'text', criteria: 'json', creation_baseline: 'json', request_fingerprint: 'digest', came_of_it: 'text' }, 'S2a-2'),
  table('project_task_activity', ['id'], { detail: 'json' }, 'S2a-2'),
  // C-89 (0122, #1694): a label's name is content, sealed like a title; the colour is an enum.
  table('project_labels', ['id'], { name: 'text' }, 'S2a-2'),
  table('project_task_updates', ['id'], { reason: 'text' }, 'S2a-2'),
  table('project_decision_resumptions', ['decision_id', 'work_id'], { blocker: 'text' }, 'S2a-2'),
  // C-85 (0120, #1648): a comment thread's quoted words and its messages, sealed like a message's words.
  table('doc_comments', ['id'], { quote: 'text' }, 'S2a-2'),
  table('doc_comment_messages', ['id'], { body: 'text' }, 'S2a-2'),
  table('project_task_plan_intents', ['project_id', 'material_id', 'material_version', 'intent_key'], { creation_fingerprint: 'digest' }, 'S2a-2'),
  table('task_creation_undo_receipts', ['project_id', 'actor_kind', 'actor_id', 'client_command_id'], { request_fingerprint: 'digest' }, 'S2a-2'),
  table('native_command_receipts', ['project_id', 'actor_kind', 'actor_id', 'operation', 'client_command_id'], { request_fingerprint: 'digest' }, 'S2a-2'),
  table('project_material_versions', ['material_id', 'version'], { title: 'text', body: 'text', url: 'text', reason: 'text' }, 'S2a-2'),
  table('sketches', ['id'], { title: 'text' }, 'S2a-2'),
  table('sketch_thoughts', ['id'], { text: 'text' }, 'S2a-2'),
  table('sketch_links', ['id'], { label: 'text' }, 'S2a-2'),
  table('project_files', ['id'], { name: 'text', sha256: 'digest' }, 'S2a-2'),
  table('doc_live_heads', ['doc_id', 'generation'], { body: 'text', codec_state: 'json', hash: 'digest' }, 'S2b', 'workspace_id',
    { body: 'doc_live.body', codec_state: 'doc_live.codec_state', hash: 'doc_live.hash' }),
  table('doc_live_archives', ['doc_id', 'generation'], { body: 'text', codec_state: 'json', hash: 'digest' }, 'S2b', viaDoc,
    { body: 'doc_live.body', codec_state: 'doc_live.codec_state', hash: 'doc_live.hash' }),
  table('doc_live_updates', ['doc_id', 'generation', 'sequence'], { bytes: 'text', ledger: 'json', fingerprint: 'digest' }, 'S2b', viaDoc),
  table('doc_live_snapshots', ['doc_id', 'version'], { hash: 'digest' }, 'S2b'),
  table('live_editing_intents', ['actor_id', 'command_id'], { receipt: 'json', fingerprint: 'digest' }, 'S2b'),
  table('map_live_journal', ['sketch_id', 'generation', 'sequence'], { change: 'json', fingerprint: 'digest' }, 'S2b', viaSketch),
]));

/** Every text or jsonb column of a content table that stays visible, with why it carries no content. */
export const VISIBLE_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  workspaces: { name: 'shown to members while locked ("Garden club is waiting to be unlocked")', created_by: 'a user id' },
  workspace_members: { user_id: 'a user id', role: 'an enum', created_by: 'a user id' },
  workspace_removed_people: { user_id: 'a user id', removed_by: 'a user id', role: 'an enum (the role they had)',
    kept: 'the ids of the spaces and direct messages they were in, with an enum role, a held-admin flag and a time each (#1424 F), no content' },
  project_ai_policies: { state: 'an enum', changed_by: 'a user id' },
  workspace_invites: { role: 'an enum', email: 'the invited address, as visible as a member\'s account address (people are metadata)',
    token_hash: 'a SHA-256 of the link token, no content', created_by: 'a user id', revoked_by: 'a user id', accepted_by: 'a user id' },
  projects: { visibility: 'an enum', created_by: 'a user id' },
  project_grants: { user_id: 'a user id', role: 'an enum', created_by: 'a user id' },
  project_conversations: { created_by: 'a user id' },
  project_messages: { author_id: 'a user id', contribution_kind: 'an enum', source_deleted: 'a flag', via: 'the name of the agent whose answer the author posted, or of the local client that posted for them, as visible as an author\'s name (an agent name is metadata)', via_colour: 'an enum (the colour of that agent)' },
  message_references: { kind: 'an enum (thought or message)' },
  // C-74 (0112, #1615): which message is pinned, by whom and when; never its words.
  message_pins: { pinned_by: 'a user id', run_part: 'an enum (prompt or answer)' },
  // C-85 (0120, #1648): who started and resolved a comment thread and where its passage is: Yjs ids and an association, never its words.
  doc_comments: { author_id: 'a user id', resolved_by: 'a user id', anchor_start: 'a Yjs relative position (a client id, a clock and an association; no text)', anchor_end: 'a Yjs relative position (a client id, a clock and an association; no text)' },
  doc_comment_messages: { author_id: 'a user id', via: 'the name of the local client that posted for the author, as visible as a message\'s via (a client name is metadata)' },
  project_message_observations: { viewer_id: 'a user id' },
  dm_message_observations: { viewer_id: 'a user id' },
  dm_reads: { user_id: 'a user id' },
  return_points: { user_id: 'a user id', place_key: 'object ids and positions', place_type: 'an enum' },
  space_order: { user_id: 'a user id' },
  dms: { kind: 'an enum', pair_key: 'user ids', created_by: 'a user id' },
  dm_participants: { user_id: 'a user id' },
  dm_ai_off: { user_id: 'a user id' },
  dm_messages: { author_id: 'a user id', kind: 'an enum (text, ai_used, ai_off or ai_on)', via: 'the name of the agent whose answer the author posted, as visible as an author\'s name (an agent name is metadata)', via_colour: 'an enum (the colour of that agent)' },
  project_materials: { created_by: 'a user id' },
  project_material_versions: { author_id: 'a user id' },
  project_work_items: { status: 'an enum', created_by_kind: 'an enum', created_by_id: 'a principal id',
    creation_origin: 'an enum', creation_reverted_by_kind: 'an enum', creation_reverted_by_id: 'a principal id', waiting_for_user_id: 'a user id',
    // C-89 (0122, #1693): Urgent, High, Normal or Low.
    priority: 'an enum',
    // C-93 (0126, #1695): the task's place in its column, a key of letters and digits; it says nothing of the task.
    order_key: 'a place in the column (a key of letters and digits, no words)',
    // C-94 (0125, #1698): how a task repeats, `{unit, every, weekdays | monthDay}`: numbers and one of three words, never anything a person wrote, as visible as its due day.
    repeat: 'a repeat rule: a unit (day, week or month), a count, weekdays or a day of the month; no words', repeats_from: 'a task id' },
  // C-94 (0125, #1697): a person's own reminder on a task: who, which task and when; never any words.
  task_reminders: { user_id: 'a user id' },
  // C-76 (0121, #1669): who owns a task, as the task's one owner column said before; never content.
  project_work_owners: { user_id: 'a user id' },
  // C-89 (0122, #1694): a label's colour and who made it; its name is sealed. A task's labels are two ids.
  project_labels: { colour: 'an enum', created_by_kind: 'an enum', created_by_id: 'a principal id' },
  project_task_activity: { kind: 'an enum (status, owner, due, title, description, priority, repeat, labels, checklist, parent or subtask changed)', actor_kind: 'an enum', actor_id: 'a principal id' },
  project_task_updates: { kind: 'an enum', created_by_kind: 'an enum', created_by_id: 'a principal id', waiting_for_user_id: 'a user id' },
  project_task_notices: { kind: 'an enum', created_by_kind: 'an enum', created_by_id: 'a principal id', sources: 'object refs (types and ids)' },
  project_task_plan_intents: { intent_key: 'client-chosen opaque key; the web client sends random UUIDs (F-030 Client-chosen visible text)' },
  task_creation_undo_receipts: { actor_kind: 'an enum', actor_id: 'a principal id' },
  native_command_receipts: { actor_kind: 'an enum', actor_id: 'a principal id', operation: 'an operation name' },
  project_decisions: { status: 'an enum', proposed_by_kind: 'an enum', proposed_by_id: 'a principal id', decided_by: 'a user id' },
  project_object_links: { role: 'an enum', from_type: 'an enum', to_type: 'an enum', created_by_kind: 'an enum', created_by_id: 'a principal id' },
  sketches: { scope: 'an enum', created_by_user_id: 'a user id', edited_by: 'principal ids' },
  sketch_thoughts: { shape: 'an enum', created_by_user_id: 'a user id', edited_by: 'principal ids', source_author_id: 'a user id',
    source_author_name: 'a person\'s name (account data)' },
  sketch_links: { created_by_user_id: 'a user id' },
  project_files: { uploader_id: 'a user id', state: 'an enum', video_container: 'an enum (mp4, webm or mov): recorded only for a plain space, like the numbers read from the bytes',
    ocr_state: 'an enum (text or none, C-70): set only by the worker, which never reads a file of an encrypted space',
    handwriting_state: 'an enum (text or none, C-91): set only by the worker, which never sends a file of an encrypted space to a model',
    handwriting_model: 'the name of the model that wrote a picture\'s text down (C-91): set with handwriting_state, never for an encrypted space',
    ocr_languages: 'language codes (C-84) OCR read the file with: set only by the worker, which never reads a file of an encrypted space',
    video_state: 'an enum (preparing, ready or failed, C-96): set only for a video of a plain place, like video_container',
    video_copy: 'the object id of a video\'s converted copy (C-96): made only by the worker, which never reads a file of an encrypted space',
    video_copy_size: 'the byte size of that copy (C-96), never set in an encrypted space',
    video_copy_sha256: 'the SHA-256 of that copy (C-96), never set in an encrypted space',
    video_width: 'the pixel width of a video of a plain place, read by the worker\'s probe (C-96); never set in an encrypted space',
    video_height: 'the pixel height of a video of a plain place, read by the worker\'s probe (C-96); never set in an encrypted space' },
  doc_live_presence: { actor_id: 'a principal id', session_id: 'a session id', cursor: 'Yjs relative positions in a 5–30 s lease, no text' },
  doc_live_replicas: { owner_kind: 'an enum', actor_id: 'a principal id' },
  doc_live_updates: { actor_id: 'a principal id' },
  doc_live_snapshots: { contributors: 'people ids' },
  map_live_presence: { actor_id: 'a principal id', session_id: 'a session id', selected: 'thought ids', cursor: 'coordinates in a lease' },
  map_live_gestures: { actor_id: 'a principal id', session_id: 'a session id', thoughts: 'thought ids', positions: 'coordinates in a lease' },
  map_live_journal: { actor_kind: 'an enum', actor_id: 'a principal id' },
  map_live_object_versions: { kind: 'an enum' },
  live_editing_intents: { actor_id: 'a principal id', kind: 'an enum', operation: 'an operation name' },
  notifications: { user_id: 'a user id', source_type: 'an enum', title: 'content-free for a sealed workspace (backstopped)',
    body: 'empty for a sealed workspace (backstopped)', url: 'ids', reason: 'an enum', from_actor: 'an actor kind and id (who the title names), no content' },
  notification_generation_failures: { last_error: 'an error class and code only for a sealed workspace (error paths, S2a-2)' },
  notification_emails: { user_id: 'a user id', address_kind: 'an enum', address: 'an account e-mail address', status: 'an enum',
    skip_reason: 'a code only for a sealed workspace (error paths, S2a-2)', unsubscribe_hash: 'a token hash', last_error: 'an error class and code only for a sealed workspace (error paths, S2a-2)' },
  notification_mutes: { user_id: 'a user id', source_type: 'an enum' },
  notification_follows: { user_id: 'a user id' },
  needs_you_states: { user_id: 'a user id', item_key: 'object ids', state: 'an enum',
    restore: 'a task id, its version, the state it returns to, and the user or decision/task id it waited for; ids, numbers and enums only, no content' },
  events: { kind: 'an event kind', actor_id: 'a principal id', data: 'ids, versions and enums only (backstopped for a sealed workspace)' },
  event_audience: { recipient: 'a principal key' },
  idempotency_keys: { principal: 'a principal key', operation: 'an operation name', key: 'client-chosen; the web client sends random UUIDs',
    response_etag: 'a version tag' },
  search_documents: { doc_key: 'object ids', kind: 'an enum', audience_key: 'ids', object_id: 'an id', status: 'an enum',
    title: 'empty in a placeholder row of a sealed workspace', body: 'empty in a placeholder row of a sealed workspace', author_kind: 'an enum',
    author_id: 'a principal id', page: 'a number (a PDF page of a file row; a file of an encrypted space has only its placeholder name row, without one)', tsv: 'empty in a placeholder row of a sealed workspace',
    keys: 'hashed search keys, generated from title and body: empty in a placeholder row' },
  search_changes: { doc_key: 'object ids' },
  live_sessions: { created_by: 'a user id', state: 'an enum', room_id: 'a room id', joined_by: 'user ids' },
  live_presentations: { created_by: 'a user id', ref_type: 'an enum' },
  live_invitations: { inviter_id: 'a user id', recipient_id: 'a user id', response: 'an enum' },
  live_admissions: { id: 'an id', user_id: 'a user id', auth_session_id: 'a session id' },
});

/** The table whose rows a sealed table's backstop and the seal resolve the workspace through. */
export function sealedTable(name: string): SealedTable | null {
  return SEALED_COLUMNS[name] ?? null;
}
