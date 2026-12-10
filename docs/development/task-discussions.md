# Task notices and genuine discussions (#154)

Recorded 2026-09-30 before implementation. This implements the accepted
UI116-3 contract, now drawn as rule P5 of the [final design](../design/final/README.md#5-behaviour), under the delegated independent
[design assessment](task-discussions/2026-09-30-design-review.md). The issue's
AC-1–AC-5 remain required; this design record does not establish delivery.

## Identity and audience

Task creation writes one work item and one durable `task.created` notice in the
same transaction. The notice carries the exact task, trusted creator, time and
source references. It is a separate project activity projection, never a fake
human opening message. Merely opening a task shows an empty discussion.

The first actual contribution lazily creates one canonical project conversation
and its sequence-1 message under a lock on the task. An explicit unique binding
retains those identities. Subsequent contributions use the same flat sequence.
Source conversations stay in place; source links never imply a binding. Reads
expose the exact root ID even when its body is outside the newest message window.

All discussion content has the task's current project audience. Existing helper
in-flight views retain their owner scope; existing committed project answers
retain their actual project audience. Neither becomes a task contribution merely
by being viewed.

## Shared commands and atomicity

Browser, API, helper and MCP adapters call the same core use cases through ports.
New creation/contribution commands carry a stable UUID and normalized fingerprint.
Their durable receipt is scoped to current principal, project and operation and
does not expire with the 24-hour HTTP response cache. Changed payloads conflict.
Replays recheck current project access and, for MCP, current connection/operation
grants. Older no-key creation remains compatible and atomic, but cannot promise
deduplication of indistinguishable retries. Browser clients always supply a key.

The common lock order is current access rows, durable command identity, sorted
task IDs, then conversation sequence. Writes, explicit binding, associated task
changes and stream events commit together. Simultaneous first sends
serialize on the task: one root, then sequence 2, with each actual actor/content.
No client-supplied author or creation time is accepted.

Explicit nonempty blocker saves are authored contributions; clearing a blocker
and ordinary status/owner changes are not comments. The one line at Done ("what came of it") is one. A public handoff instruction is a contribution;
heartbeats, acknowledgments, private helper exchanges and execution logs are not.
#153 consumes this shared primitive with its own authority/generation fencing.

Agent actors remain agents. Additive nullable agent author/creator columns have
exactly-one-actor checks and workspace-scoped FKs. Existing human fields/times
are preserved. Search, export, helper context, notifications and UI must handle
the actor discriminant before agent discussion writes are considered complete.

## Files, drafts and undo

Attachment-only contributions require real stored bytes. A bounded privately
staged object has an immutable server-selected ID, digest, size and ready state.
Publication validates current uploader/project rights and byte readiness inside
the message transaction; downloads reauthorize. Empty body is allowed only with
valid committed files. Failed saves retain staged private files and draft text;
no public file/root/result/notification may partially commit.

Conversation/Tasks/Map/Agents consume one account/project/task-scoped draft with
body, staged file IDs, references and command UUID. Pane changes and failures
retain it; successful confirmed publication clears it. The final design (#343, #344) supplies the shared
shell, #152 the current MCP grants/tools and real-client evidence. Per-view form
state or an alternative shell cannot satisfy those integration criteria.

Safe unused AI-task undo retains the task ID as a read-only tombstone and adds
`task.creation_reverted` history. It never deletes the creation notice or revives
the task on a receipt replay. Current authority, trusted AI origin, expected
version and absence of persisted use are required under the same task lock.
Discussion/result/ownership/status/decision/dependency/handoff use prevents undo.
Delayed notifications must not deliver a fresh assignment for reverted work.

## Migration and acceptance

Reserve migration 0033; #58 owns pending 0026–0032. The #118 exact manifest permits
an isolated sparse 0025→0033 path, but both composition orders need real tests.
Never edit old migrations or infer/backfill notices, authors, roots, timestamps
or source bindings. Preserve old nonempty threads and placeholders with replies.

Schema reversal must refuse unrepresentable new actor/file content rather than
silently destroy it. Before new-feature use, verify a guarded lossless reversal.
After use, preserve the upgraded DB/files and test operational recovery from a
paired pre-upgrade backup and matching image; that recovery does not claim to
retain post-backup writes. Lossless downgrade after such writes remains an
explicit acceptance question, not a completed or weakened AC-4. An old binary
cannot run on the upgraded exact ledger, and manual ledger edits are forbidden.

Acceptance needs Docker API/UI/persistence/race/failure evidence, historical
fixtures and rollback/restore evidence, real authorized agent entry paths, shared
draft/root identity in the integrated final-design views (#343, #344) and a separate neutral visual
review. Missing file/MCP/import/shell or migration checks remain unverified.

## Canonical text implementation and historical human checkpoint

The current text slice uses `GET/POST /api/v1/work/:workId/discussion`. Its pure
core use case checks current project access under a transaction, then the shared
conversation command lock, task-row lock and conversation sequence. Normal
conversation sends and task text contributions share the same database append
primitive. A task-specific operation fingerprint prevents reusing an unrelated
conversation command receipt. The binding's composite foreign keys require the
exact sequence-1 root in the same scoped conversation. Reads return the explicit
root even outside the bounded newest-message window and never create content.

The initial human checkpoint supports authenticated human text and exact
material-version citations. Its evidence remains pinned to that historical source.
The later actor checkpoint implements genuine trusted agent text and the affected
conversation/list/root, helper context, Search, export, notification, Return/digest
and browser consumers using the correlated variants below. No agent is represented
by a human user. Actual authenticated MCP operation/grant/runtime composition and
supported local clients remain integration requirements under #152/#153.

Attachments, unused-AI undo, integrated shared drafts and the complete compatible
migration reversal remain required; the blocker, result and public-handoff effects
are implemented in [the next section](#explicit-native-effects-on-the-canonical-thread). The current
[source-pinned actor and layout evidence](https://github.com/ColdPhase/flux/blob/b17ae9e357441e9a383eb275d1034e69ec50c98a/docs/agents/evidence/154-task-notices/actors-and-layout/README.md)
is incremental verification, not a reduction of AC-1–AC-5 or whole-task acceptance.

## Accepted actor compatibility delta

The independent [actor design assessment](task-discussions/2026-09-30-actor-design-review.md)
accepts two correlated wire variants: unchanged human `authorId`/`createdBy` strings,
or null human field with required explicit `{kind:'agent',id}` actor. Apply creator
identity to both conversation and list summary. Internally every author is a
mandatory actor reference; no fabricated user or opaque agent string enters a
human field. Friendly agent names are display metadata and always retain an agent
marker. Human-only DMs/material authors remain human. Mixed-conversation support
requires the current actor-aware browser; arbitrary old clients are not certified.

Actor storage uses exactly-one human/agent checks, restrictive workspace-scoped
agent FKs and separate per-agent durable retry uniqueness with kind-scoped locks.
Revocation preserves historical authorship. Existing owner-account deletion can
be refused by restrictive authored-agent history; no message deletion substitutes
for an account-erasure policy. Reads of past messages do not require the old author
to retain present access. Search/export/helper/notifications/return digests and
browser author actions must preserve the actor before agent writes are enabled.

The optional current-project owner display projection described in
[conversations](conversations.md#project-capture-and-conversation-backend-36) also
applies to the canonical root and bounded task message window. It is read-only;
contribution receipts and exact retries retain their original author JSON.

Migration0033 is frozen at the implemented human-root source. Reserve **0037 for
this #154 actor extension**, after0034/#152,0035/#153 and0036/#74 agreed on the
coordination issue. No old migration or historical author/time/source is rewritten.
Guarded pre-use reversal and refusal after unrepresentable agent/file use remain
required migration acceptance, not an implied completed rollback.

## Transaction-bound co-work composition

The #153 composition root prepares a `taskDiscussionInTransaction(tx)` session
inside its actual open exported core `Transaction`. The trusted use cases return
canonical contribution IDs and collect immutable actor/workspace/project/kind
event intents; they acquire no stream-sequence lock during preparation. The
session opens no transaction and commits nothing itself. The caller establishes
current authenticated connection/runtime/action-grant authority and locks it
before command identity and sorted domain task/conversation locks. It then writes
its fenced control-request resolution, use debit, durable receipt and outgoing
intent before awaiting `flushEvents()` as its final domain operation. A receipt,
claim ACK, client payload or display name never supplies that authority.

The flush resolves **all** queued audiences before the first event insert takes
the stream-sequence lock. Only final event storage and its derived audience/outbox
rows follow that lock. A loop of the old inline recorder is insufficient because
it would evaluate later audiences while already holding the lock. The session
closes when flush begins, rejects later commands and returns the same flush promise
on repeat; a replay queues no event. Any preparation or flush failure must escape
and roll back the caller's transaction. There is no asynchronous/post-commit flush.
Ordinary HTTP keeps one transaction and automatically awaits final flush after its
action completes. Actual #153 receipt/generation/claim recovery remains a separate
integration obligation, not proved by this adapter's rollback fixture.

The independently accepted [native work/result composition](task-discussions/2026-10-01-native-event-composition-review.md)
provides `nativeWorkInTransaction(tx)` for work/result/decision and discussion
commands sharing one collector and final flush. Use this one session when combining
domains; do not flush a separate discussion-only session mid-composition. Ordinary
work and helper proposal acceptance prepare their response/domain writes before
one awaited final batch. The collector snapshots nested canonical data and tracks
every admitted action. These primitives supply no connection/runtime/grant, quota,
receipt or coordination authority; #152/#153 retain their own current FIRST fence.

### Read-only root seam for alias consumers

`getDiscussion` returns the root plus a bounded message window under the access-row
lock and always returns exactly the declared `TaskDiscussion` keys (never the stored
binding row). A consumer that needs only the task's canonical identity, such as the
#153/#155 task-to-conversation alias, uses the pure read beside it, on
`taskDiscussionUseCases(db)`, `taskDiscussionInTransaction(tx)` and
`nativeWorkInTransaction(tx)`:

```ts
getDiscussionRoot(principal: Principal, workId: string): Promise<TaskDiscussionRoot | null>
type TaskDiscussionRoot = { workId; workspaceId; projectId; conversationId; rootMessageId }
```

It validates the UUID like the other operations and needs current `project.read`
without the access-row lock. A task in a project the caller cannot see, and an
unknown task, are the same `WORK_NOT_FOUND` 404 (`getDiscussion` and `contribute`
share this mapping, so the error never reveals that a task exists). `null` means
only that a visible task has no genuine contribution yet. Otherwise the exact
sequence-1 root is checked as in `getDiscussion` and its identity returned; later
messages never move it. It creates no conversation, message, binding, name, event,
outbox or other row. Inside a caller transaction it queues no event intent and is
rejected after that session's `flushEvents()`. It supplies no connection, runtime
or grant authority; there is no HTTP route for it.

## Explicit native effects on the canonical thread

First part of the [2026-10-01 contract](task-discussions/2026-10-01-contribution-effects-and-files.md)
(files and attachment-only contributions are not part of it). Its
[independent assessment](task-discussions/2026-10-01-contribution-effects-and-files-review.md) corrections on
effects, atomicity, hooks and lock order apply; the file corrections remain for that part.

- **Meaning.** A nonempty explicitly saved blocker contributes its exact saved text; clearing it or changing only
  status/owner/title/outcome contributes nothing; creation with a blocker keeps only its creation notice. An explicit public handoff is
  `POST /api/v1/work/:workId/discussion` with `kind: "handoff"` through the same primitive as text; blocker and
  "what came of it" kinds cannot be requested directly, the generic conversation entry takes no kind, and heartbeats,
  acknowledgments and private logs never contribute. The one line at Done, "what came of it" (#868, migration
  0035), is the second such effect (there was a result kind until #1054): `PATCH { status: 'done', cameOfIt }` with a nonempty line contributes it, marker
  `came_of_it`, by the same command identity as a blocker (an Undo's `restore` writes nothing).
- **Wire.** A message of an explicit effect carries `contribution`: `{ kind: 'blocker' | 'handoff' | 'came_of_it' }`. Ordinary text omits it, so human JSON is unchanged; genuine agent authors keep the
  tagged `author` variant. Conversation, task-discussion root/window, the browser and `getDiscussionRoot` agree.
- **Storage (migration 0040).** `project_messages.contribution_kind` (default `text`, so historical rows are
  truthfully plain text and nothing is inferred); `native_command_receipts`, one row per real actor, project,
  operation (`work.update`) and client UUID with fingerprint, produced task version and the contribution message ids. These
  tables are part of the v0.1 schema baseline (#779), which has no reversal.
- **Mandatory hook.** `WorkPorts.contributions` (`WorkContributions`) is required by type. Every work adapter composes
  it (`createWorkContributions`) over the same transaction and event session as the discussion use cases: ordinary
  HTTP, `nativeWorkInTransaction` (same-transaction agent execution) and the tests'
  failure injections. It opens no unit of work, commits nothing and never flushes.
- **Order.** Current project write access, then the command's durable identity (the native receipt, then every
  derived message identity, sorted), then the project task-graph lock when the command starts or finishes a task
  or replaces prerequisites ([native plan order](agent-connection/2026-10-01-native-plan-contract.md); a plan
  material row, only on creation, precedes the identity), then the complete sorted task set (a finishing task
  locks the tasks waiting for it and its prerequisites in ONE ascending pass), then the domain writes and
  canonical appends, then the receipt, then ONE final all-audience event batch owned by the caller's unit of work. The
  handle enforces `prepare` → `lockTasks` → `append` once each. A generic reply to a task-bound conversation
  discovers the binding without locking and takes the task row before the conversation sequence, like every
  contribution. Message identities are deterministic from the stable command plus the
  exact task.
- **Retries.** `clientCommandId` on `PATCH /api/v1/work/:id`; semantics in
  [work and decisions](work-decisions.md#contributions-to-the-task-conversation-154).
- **Consumers.** Search, notifications, Return and helper context needed no code change: each reads the real
  authored body and actor, which is what the contribution is. Their output legitimately changes: the Return view and
  "Since you left" count the opening of a task thread like any new conversation, and the
  Conversation tab's default (the project's newest conversation) can now be a task thread. Both are interim
  behavior for the final design shell (#340, #341) to settle, not a decision made here. Portable export carries the marker
  additively.
- **Not in this part.** Stored files and attachment-only messages, shared drafts, unused-AI undo, #152/#153 tools
  and import.

## In the project stream (web, 2026-10-03)

The [one project stream](conversations.md#one-stream-of-roots) shows the task announcement
and its real discussion under [P5](../design/final/README.md#5-behaviour):

- **Announcements.** The conversation route reads `GET /api/v1/projects/:id/task-notices` (newest first) beside
  the newest roots. Each announcement is one compact line, merged with the roots by time (an announcement first at
  the same instant): "New task · creator", then the task's current title, which opens exactly that task in Details.
  It has no replies, actions or avatar. While earlier roots are not loaded, announcements older than the first
  loaded root stay hidden with them; loading those roots shows them in their place, and older announcement pages
  are read as far back as the loaded roots reach. A refresh that skipped past the loaded announcements reads
  forward until it meets them. Reading never creates an announcement, task or root.
- **Decisions (#694).** A decision proposed or accepted is announced like a task
  ([P5](../design/final/README.md#5-behaviour)). `GET /api/v1/projects/:id/object-notices` (newest first, the same
  `limit`/`offset` page and the same project audience: 404 for anyone who cannot read the project) is derived from the
  objects, so each decision has a `decision.proposed` line at its creation and a `decision.accepted` line at its acceptance
  (a result had a `result.recorded` line until #1054). A line carries the object's id, its **current** title and state
  (`status` of the decision), who did it (`by`), the object's `source` links and `conversationId`, the
  conversation of its first message source. The stream merges them with the roots by time; an open thread shows the lines whose
  `conversationId` is that thread (or whose source is one of its messages) among its replies. A thread's composer
  `/decide` and `/task` carry the thread's opening message as the source, so what is typed there is traceable to it.
  The live stream carries only `project.decision_proposed.v1`, `project.decision_accepted.v1`
  and `project.work_created.v1` with the project as the object and the decision or task id in the stored data; the
  open conversation reads again when one arrives, so no title or text travels on the stream.
- **The task's discussion is not a root (#868).** `GET /api/v1/projects/:id/conversation-roots` lists the project's conversations that
  are not a task's discussion: a task's first contribution and its replies are read and written in the task's Details (below), and the
  stream shows one line for each task event (the announcement, a decision). A root carries no `task` field. The discussion is
  still a conversation of the project, so `GET /api/v1/conversations/:id` opens it, with the task it belongs to, for a link to one of its
  messages (a search result, a notification, "Open in Conversation"). Agents write in it with the same contribution, as themselves
  (`flux_discuss_task`, [agent connection](agent-connection.md#project-wiki-docs-and-conversations)). At most five agent messages in a
  row are accepted until a person writes (`AGENT_TURN_LIMIT`, C-51), whichever tool or path wrote them and whichever agents they were:
  `flux_discuss_task`, `flux_reply_in_conversation` or `flux_ask_question` with the discussion's conversation, and a blocker, "what came of it" or
  hand-off contribution all count and are refused alike. The check is in the one append every message of a space goes through
  (`appendMessage` in `packages/core/src/task-discussions/service.ts`, used by the task's own writes and by the conversation store's
  start and reply), after the task's row lock that every writer of the discussion takes, so parallel writers cannot pass it together.
  A line Flux itself writes for an in-app agent (its run report, its question to another agent, the answer, and status lines such as
  "Stopped by Maja" or "This needs a person") is marked `by_flux` (migration 0040): the run and TA-3's exchange limit bound it, so the
  limit neither counts nor refuses it, and it does not end a run of agent messages either. A line the agent's owner approves (the Approve
  of a change that waited for their OK) is a person's decision: it is accepted whatever the count and counts, so it gives no other line a
  turn (#1094). A local client's post in a space's conversation is its owner's own message, not an agent line, so it is outside this limit
  (LC-2, #1091); only a task's discussion keeps the client an agent. A deleted message keeps its author, so a delete gives no turn back.
  Opening a link to a message of a task's discussion (`/projects/:id/conversations/:conversationId#message-…`) opens its thread at once;
  the stream does not read back through its older roots looking for it, since the discussion is not one of them.

- **Details of a task (#488).** The panel's discussion is one timeline, oldest first with the newest at the bottom above the composer
  (founder decision, Hubert, 2026-11-15, round 8, #1424: every discussion lists oldest first; "Show earlier" at its top): the task's creation, its recorded
  changes (`GET /api/v1/work/:id/activity`: state, owner, due day and title, each with its author and time) and the
  messages of its discussion (`GET /api/v1/work/:id/discussion`), with "Open in Conversation" into the thread. The
  composer is at the bottom of the panel. Before anyone has written, a person who can write starts the discussion
  there with `POST /api/v1/work/:id/discussion` (`kind: 'text'`); the message then shows in the timeline. Its draft and
  retry id are the task's own, `task:<id>` and `task:<id>:pending` in the browser's draft store, so a lost answer retried from
  anywhere stores the message once. **The discussion is live** (persona round 10, README S23): while the panel is open, a message
  written, edited or deleted there by anyone shows without a reload. The stream carries identifiers only, so the panel reads its
  discussion again on the space's message events (`project.message_sent.v1`, `…_edited`, `…_removed`, `project.conversation_created.v1`),
  as an open thread does, never reading words from the event. Each of these writes in a task's discussion (the first line, a reply, an edit, a
  delete) also records `project.work_discussed.v1` (`{ workId }`, beside the message event, as `project.decision_discussed.v1` does for a decision), so the
  board and the List read again and a card's message count follows the discussion without a reload (#1801); it reaches the task's readers only. A reader at the end sees the newest arrive; a reader above it is not moved,
  and what arrived is counted in **↓ N new** over the foot of the panel (a click, a tap or End goes to the end).

Still open in #154: unused-AI undo and real #152/#153 clients. The shared composer and stored-file UI slice below
requires its own commit-specific functional and visual evaluation before delivery.

## Stored files and attachment-only messages (#154, migration0045)

The file slice follows the [accepted contract and independent corrections](task-discussions/2026-10-01-contribution-effects-and-files.md).
Human HTTP uploads stage private files through `POST /api/v1/projects/:id/files`
with `application/octet-stream`, stable `uploadId` and display `name` query fields.
Responses expose measured size and SHA-256. `attachmentIds` on conversation start,
ordinary reply and task discussion append publish the uploader's ready files in
one transaction with the authored message. Raw `body` remains empty for files-only
messages; optional message `files` carries ordered id/name/size metadata. Empty
body without files is rejected. Bound task replies use command → sorted file →
sorted task → conversation locks. Exact command replay retains the original
relationship after current policy checks.

`FileStorage` uses private `attachments/tmp` and immutable
`attachments/objects/<first two UUID characters>/<UUID>` under `FLUX_FILES_DIR`.
File bytes are synced outside SQL; the short uploader-locked finalization checks
the live reservation, renames and syncs directories before ready SQL; paths never use client
names or follow symlinks. Limits are5MiB per file,10files/20MiB per message and
100MiB staged per uploader/project. Receiving reservations expire in15minutes;
ready unpublished files in7days. Ready-UUID replay uses a bounded digest-only
stream and a zero-byte serialization marker, so an uncertain response can be
recovered at the full quota. A10-minute bounded cleaner retires at most50expired
rows, and durable `file_garbage` tombstones retry unlink and directory sync. It
never deletes published files. An uncertain finalization first reads the actual
row under the admission lock and retains possibly committed bytes.

Download rechecks current project access, uploader ownership for private staging,
expiry and actual byte integrity. Responses are generic attachment octet streams
with encoded display names, `nosniff`, private `no-store` and sandbox CSP.
Notifications, Return and conversation labels use a system attachment-count
preview without inventing authored text. Helper context includes filename/size/id
and actual contribution/result identity; it does not feed file bytes to a model.
Search preserves the actor and raw body. [Portable export](../operations/export.md)
includes exact bytes and manifests through both HTTP and the operator CLI.

The schema (since #779 the v0.1 baseline) holds scoped file/message identity, optional relationship metadata
and the body-or-attachments invariant. Operational recovery uses paired DB/files
backup. Shared composer drafts and rendered UI acceptance remain the separate
final-design integration (#343); #152/#153 must compose real grant checks before agent file writes
can be enabled. Real client and mobile evidence is still required for release.

## Shared structured composer slice (#154/#136, 2026-10-03)

The accepted Files/drafts contract above applies to one browser record per signed-in
account, project and task, shared by Conversation, Tasks/Map Details and Agents.
The record holds body, ordered private upload metadata/staged IDs, exact material
reference, command UUID and unconfirmed state. Ordinary conversations and new
project roots retain their own scope. Private helper prompts use a separate scope;
public body/files/references never become helper input through a view switch.
Human DMs and authenticated agent file operations retain #225's unavailable status.

A send captures its original scope and immutable command. Every task-bound composer
uses `POST /api/v1/work/:id/discussion` with `kind: 'text'`, so a lost-response retry
from another view retains `task.contribute` and the exact work ID in its durable
fingerprint. Since #264 (2026-10-06) a send moves the draft's body, files,
reference and command into the record's queue (`pending`) and empties the field;
the queued message shows in every view of that task as "Sending…", "Uploading…",
"Waiting to send" or "Not sent", and keeps its command until it is
confirmed or removed ([instant sending](conversations.md#instant-sending-and-the-offline-queue-264-2026-10-06)).
An uncertain send therefore stays queued with its command rather than in the
field; a send the server refuses for good (`400/401/403/404/409/413/422`) returns
its entire draft, command and unconfirmed state to an empty field. Delayed A
results cannot clear B or navigate a person away from their new work. Selection order is publication order.
Successful sign-out clears current and legacy private composer records and selected
bytes from this browser visit. It retires outstanding upload/send callbacks before
clearing storage, so their late results cannot restore a signed-out draft or affect
a later session. Confirmed device sign-out also retires the other same-origin tabs:
they clear their visit-local stores and return to sign-in, so another account cannot
inherit an editable old-account composer. A storage marker and a content-free browser
channel carry only the retirement identity. Failed sign-out preserves the complete record.
Local file/count/total checks retain existing text/files/references; server checks
remain authoritative. Unconfirmed uploads retain their upload UUID; bytes stay in
visit memory, and after reload recovery explicitly asks for the same file. Draft
storage refusal keeps the current visit's newest copy and visibly describes its
limit. Ready private files expire under #225's policy and failed publication does
not silently discard them. An expired staging timestamp is shown truthfully; an
unconfirmed send keeps its original command because published files survive that
timestamp. The server resolves a retry against current access and durable receipt.
If an unpublished file is unavailable, the person explicitly removes and selects
it again; that payload change receives a new command UUID while text and reference
remain. A revoked or unavailable file/source response does not falsely imply that
the person's text was sent or erased. Because send `404` deliberately also hides
unavailable file/source identity, the composer confirms actual project access
through the existing authorized project read before hiding the conversation UI.

Agents task selection freezes the previous composer at navigation start, before
another input can reach it. While the next task/project route is loading, its
textarea, file controls and send are disabled, with a visible opening status.
The selected destination is shown, but only the committed, authorized task's
mounted composer can edit or send. Cancellation restores the original scope;
loader failure shows the route error and preserves both complete records. The
navigation requests the documented [synchronous DOM update](https://reactrouter.com/api/hooks/useNavigate)
and uses the [DOM RouterProvider](https://reactrouter.com/api/data-routers/RouterProvider)
that supplies it (React Router 8.4, checked 2026-10-03).

**Additive wire delta, independently agreed by the coordinator before mapping:**
`ConversationFields.task?: { workId, title }` has the same identity and current title
as `ConversationRoot.task` (the root also carries the task number, #367). After ordinary current project authorization, the
conversation GET reads the exact binding scoped to the same workspace, project,
conversation and genuine canonical sequence-1 root. Every bounded message window
carries this identity, even when neither its root nor the stream's old root is
loaded. Ordinary conversations omit it. This avoids routing a deep-linked task
reply through a competing generic-operation fingerprint. Reads write no domain
rows, new endpoint or migration; no legacy relationship is inferred or rewritten.

Validation for this slice includes full/bounded GET binding and non-task absence,
real authenticated two-person file-only roots/replies and exact downloads, lost
response replay across views, failed/revoked/conflicting/expired upload retention,
held async A→B→A and account/project changes, reload/storage refusal, keyboard/focus
and rendered 320/390-phone and 1440-desktop evidence. These checks and separate
visual/functional review remain required; this record does not certify them.

## Map thought images (#252, migration 0051)

Recorded before implementation, 2026-10-05. A stored file can instead be
published once as the image of one map thought. `fileId` on
`POST /api/v1/sketches/:id/thoughts` of a **project** sketch publishes the
creator's own ready, unexpired, unpublished file of that same project inside the
thought transaction: sketch write lock, then the file row lock with the checks of
message attachments (uploader, project, ready, expiry, bytes present with exact
size and SHA-256), then an image signature check of the stored bytes (PNG, JPEG,
GIF or WebP; never SVG), else `400 UNSUPPORTED_IMAGE` and the file stays staged.
A private map answers `422 IMAGES_NEED_A_PROJECT`; an agent
`403 AGENT_FILES_UNAVAILABLE`.

Publication sets `project_files.thought_id`, `published_at` and clears the
expiry. A file is published when `message_id` or `thought_id` is set, never both,
so every staging, quota, cleanup and download rule above reads “unpublished” as
both empty. After publication anyone who can read the project downloads it
(the download rechecks current project access). Like a placement, `thought_id`
has no foreign key: removing the thought neither unpublishes nor deletes the
file. Re-creating that same thought ID with the same file (Undo) is accepted;
any other reuse is `409 ATTACHMENT_ALREADY_PUBLISHED`, and a published thought
image cannot be attached to a message. Project sketch thoughts carry
`file { id, name, size }` when they have an image. Portable export format 1 leaves
these images out (listed in its exclusions); full backups keep them.
Migration 0051 takes the next number after the 0046–0050 numbers reserved by
open branches.
