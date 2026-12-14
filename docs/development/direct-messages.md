# Direct messages (#107)

A direct message (DM) is a private conversation between people of one workspace. It does not
belong to any project. Its audience is exactly its **current participants**. Workspace owners and
admins who are not in a DM cannot read it, count it or learn that it exists. Agents take part only
through an explicit participant grant, which is not part of this slice, so agents see no DMs.
This follows the "DMs and growing an idea" requirement in
[#44](https://github.com/ColdPhase/flux/issues/44) and the design rule that every place shows its
audience ([final design](../design/final/README.md#1-principles)).

## Model

Migration `0010_direct_messages.sql` adds three tables.

| Table | Meaning |
| --- | --- |
| `dms` | One conversation: `kind` is `pair` (1:1) or `group`, with an optional group `title`, a `version`, the next message sequence and the last activity time. |
| `dm_participants` | The audience. One row per current participant. |
| `dm_messages` | The #36 message shape: a per-DM `sequence`, author, body, `client_message_id` and the request fingerprint. |

- **One 1:1 DM per pair.** A pair DM stores the two user ids, sorted, as `pair_key`, and
  `UNIQUE (workspace_id, pair_key)` rejects a second one. Creation also takes a transaction
  advisory lock on the pair, so concurrent first opens return the same DM.
- **Participants are workspace members.** `(workspace_id, user_id)` references
  `workspace_members` with `ON DELETE CASCADE`. Removing a membership therefore deletes that
  person's participant rows in the same statement. Joining the workspace again does not
  restore them.
- **Composite keys keep everything in one workspace**, as in the other collaborative tables.
- **Message reuse.** Messages follow the [#36 model](conversations.md): the same
  `ConversationMessage` wire type, `normalizeMessage` (body, `clientMessageId` and fingerprint),
  `normalizeConversationWindow` (newest window, `beforeSequence` paging) and consecutive
  sequences under concurrency. DM rows live in their own table because the project message
  tables enforce the project audience with composite foreign keys. Merging them would weaken
  those keys. `app/apps/server/src/conversation` is unchanged.
- **Files** (founder direction, Hubert, 2026-11-13, [#1438](https://github.com/ColdPhase/flux/issues/1438) point 10). A direct message carries files,
  photos and videos like a space's message: `POST /api/v1/dms/:dmId/files` stages one (the same limits, names, picture decoding and video rules as
  `POST /api/v1/projects/:projectId/files`), `attachmentIds` on a send or a reply attaches up to ten, and a message may be files alone. A file is a row of
  `project_files` that belongs to the conversation (`dm_id`, migration 0076) instead of a project, so no space's query, export or search sees it (its search rows have the conversation's own audience). Its
  bytes come from `GET /api/v1/files/:fileId` (`/video`, `/preview`) under `dm.read`, checked on every request: only the conversation's current people;
  a person who left, and anyone else in the company, get 404. A staged file is its sender's alone and goes after 7 days unsent; deleting a message
  deletes its files (C-48). A direct message's files are found by name and by the text inside them, by the conversation's people only, and read by `/ai` in that conversation (C-64 point 3, #1590; migration 0109): their search rows have the audience `dm:<id>` of the conversation's messages.
- **Citations.** A DM message cannot cite project material yet (`422 DM_SOURCE_UNSUPPORTED`).
  Every participant would first need to be able to read the cited version.
- **Maps.** A DM holds no maps (#866, #947; the maps are gone, C-75, #1841). Copying a message excerpt into a space's task is the one way out of a DM.

## Access policy

`dm` is a resource type in `app/packages/core/src/access/policy.ts`. It has no second policy module
(see [access policy](access-policy.md#one-choke-point)).

| Action | Rule |
| --- | --- |
| `dm.create` (workspace) | An active owner, admin or member. Guests can take part when someone adds them, but cannot start a DM (`403`). |
| `dm.read`, `dm.write` | An active person in the DM's workspace who is a current participant. Roles add nothing. |

- `visibleDmsSql` / `visibleFilter(..., 'dm')` (both in `@flux/db`, `repositories/access.ts`) puts `EXISTS (participant row for the caller)` into
  both the list and its count. Invisible DMs therefore never reach counts or pages.
- `evaluateDm` with `{ lock: true }` locks the caller's membership (`loadActor`), then the DM
  row `FOR NO KEY UPDATE`, then the caller's participant row `FOR SHARE`. A concurrent leave,
  which deletes that row, or a membership removal, which locks the membership row and then
  cascades, either commits first and is seen, or waits until the send commits.
- An invisible DM answers `404 DM_NOT_FOUND`, including for owners and admins.
- A new participant must be active in the workspace. Otherwise the answer is
  `422 DM_PARTICIPANT_UNAVAILABLE`.

## Events and the stream

Every change records exactly one event in its transaction: `dm.created.v1`,
`dm.message_sent.v1`, `dm.message_edited.v1`, `dm.message_removed.v1` (#1006) or `dm.changed.v1` (rename, leave, rejoin, `ai_used`, `ai_off` or `ai_on`, with `data.op`). The object is
the DM id, and the data never contains message text. The event type is `dm`, so `authorizeEvent`
checks `dm.read`. `recordEvent` then writes `event_audience` rows for exactly the participants at
that moment. Delivery and replay check the current participant row again, so:

- a leave is recorded after the participant row is deleted, and the person who left gets no
  frame for it or for any later event;
- after a membership removal, nothing more about the workspace's DMs reaches that person;
- replay from an older cursor skips events of DMs the person has left.

## HTTP API

Routes are in `app/apps/server/src/direct-messages/routes.ts` and wire types in
`app/packages/contracts/src/direct-message.ts`. Every route needs a live session. POST and PATCH
accept `Idempotency-Key` through `app/apps/server/src/http/commands.ts`. A replay first checks
`dm.read` on the stored DM again.

| Method and path | Use |
| --- | --- |
| `GET /api/v1/workspaces/:workspaceId/dms?limit&offset` | The caller's DMs, latest activity first, with participants and the last message. |
| `POST /api/v1/workspaces/:workspaceId/dms` | `{ participantIds, title? }`. One other person opens the pair's 1:1 DM: `201` when it is created, `200` when it already exists, and the caller joins again if they had left. `409 DM_RECIPIENT_LEFT` / `DM_RECIPIENT_UNAVAILABLE` when the other person no longer takes part (see below). Two or more people create a new group (up to 8 people). Retry with the same `Idempotency-Key`. |
| `GET /api/v1/dms/:dmId?limit&beforeSequence` | The DM with its newest message window (`ETag: "<version>"`). `people` also names former participants who wrote in the window; someone who left the company or was removed, there and as a 1:1's `counterpart`, is "Stefan Kowal (removed)" (#1424, 2026-11-17). |
| `PATCH /api/v1/dms/:dmId` | Rename a group: `{ title }` with `If-Match` or `expectedVersion` (`428` when missing, `409 VERSION_CONFLICT` when stale). A 1:1 DM has no title (`422`). |
| `POST /api/v1/dms/:dmId/messages` | `{ body, clientMessageId }` returns `201`. A retry with the same `clientMessageId` returns the original message. When the message answers what its author was asked or mentioned in this conversation, the answer also names the Inbox items it took out (`answered`, `note:<id>` keys; [needs you](needs-you.md), #1249). The same id with other content returns `409 IDEMPOTENCY_CONFLICT`. A 1:1 whose other person is gone answers `409 DM_RECIPIENT_LEFT` / `DM_RECIPIENT_UNAVAILABLE`. |
| `POST /api/v1/dms/:dmId/leave` | `204`. Access ends on the next request. Leaving again answers `404`, because the DM is invisible by then. |
| `PUT` / `DELETE /api/v1/dms/:dmId/ai-off` | `200` with the DM summary. The caller turns AI off here, or withdraws their own choice ([C-73](../product/decisions.md), #1591): `aiOff` lists who keeps it off, each change posts an `ai_off` / `ai_on` line and records `dm.changed.v1` (`op` `ai_off` / `ai_on`); turning off stops the runs that read the conversation. Repeating the current choice changes nothing. `409 WORKSPACE_ENCRYPTED_AI_OFF` in an encrypted company. |

Leaving a group is final unless someone starts a new conversation with the person. Participants
cannot be added to an existing group in this slice, so a new person never sees earlier messages.

**When the other person of a 1:1 is gone** (decided by the evaluator on #111), nobody is re-added
on their behalf and no message goes to an audience of one:

- Opening the pair's DM ("Message Kai") while Kai has left answers `409 DM_RECIPIENT_LEFT`
  ("Kai left this conversation. They can reopen it by messaging you."). If Kai was removed from
  the workspace the code is `409 DM_RECIPIENT_UNAVAILABLE`. No thread is returned, nothing is
  written and no event is recorded.
- Posting into such a DM answers the same `409`. The remaining person can still read its history.
- Only Kai can reopen it, by opening the 1:1 with the other person; that restores both
  participants. A person removed from the workspace and added back must also reopen it themselves
  (their participant row went with the membership, so the answer is then `DM_RECIPIENT_LEFT`).
- If both people left, whoever opens it first takes their own place back, and still cannot send
  until the other reopens it.
- `counterpart` in DM responses names the other person of a 1:1 even after they left, so the UI
  can explain the state. `GET /api/v1/dms/:dmId` also says why they no longer take part (`counterpartGone`): `conversation` when
  they left it ("Kai left this conversation. They can reopen it by messaging you."), `company` when they are no longer in the
  company ("Kai is no longer in the company, so this conversation has nobody to send to.", with no offer to reopen, personas-30).

## Web

- **Sidebar and rail.** The rail's Direct messages place lists the caller's DMs, loaded for every
  workspace in the shell loader, and has a **New message** entry. On the phone they sit in the
  navigation drawer. The shell refreshes the list on `dm.*` stream events.
- **Starting a DM.** `/dm/new` lists people in the space, with search. Choosing one person opens
  the 1:1 DM, and choosing a few starts a group with an optional name. The audience ("Only you and
  Kai") is shown before sending. A person's name in a project conversation links to
  `/dm/new?workspace=…&with=…`, which opens the 1:1 DM directly.
- **The DM view.** `/dm/:dmId` shows a reading column with the people and the audience, day lines
  and the messages, plus the shared composer. The composer reads "Only you and Kai · direct
  message". The header topic and Details show the same audience. The view refetches on its own
  stream events and when the tab regains focus. Sending is instant, with the shared
  composer queue ([conversations](conversations.md#instant-sending-and-the-offline-queue-264-2026-10-06)):
  the message shows at once as "Sending…", a failed one stays as "Not sent" with **Retry** and
  **Remove**, and messages written offline wait and go when the connection is back. The queue
  and its `clientMessageId`s stay in session storage, so **Retry** never duplicates. A `409
  DM_RECIPIENT_LEFT` / `DM_RECIPIENT_UNAVAILABLE` stored nothing: the text returns to the field
  and the notice below explains why. **Leave** asks for
  confirmation first. A DM that is no longer visible shows one quiet line and no old content.
- **When the other person left.** Choosing them (in New message or from their name) shows the
  server's calm explanation instead of a thread. An open 1:1 whose other person left keeps its
  history, shows a quiet notice above the composer, and disables sending.

## Edit and delete your own message (#1006)

`PATCH /api/v1/dms/:dmId/messages/:messageId` with `{ body }` and `DELETE` on the same address, for a root and a reply alike; the answer
is the message as it now stands. Migration `0029` adds `dm_messages.edited_at` and
`dm_messages.removed_at`. The rules are the space's (see [conversations](conversations.md#edit-and-delete-your-own-message-1006)):

- **Who.** The author only, and only while they are a current participant (`dm.write`, the DM locked first). Another participant gets
  `403 MESSAGE_NOT_YOURS`; anyone who is not a participant, the company's owner and admin included, gets `404 DM_NOT_FOUND`; a message
  of another DM is `404`. A 1:1 whose other person left still lets its author edit or delete their own words (only sending is closed).
- **Edit** overwrites the words and stamps `editedAt`; **Delete** replaces them with the marker `Message removed`, stamps `removedAt`
  and removes the message's citations, its notices (`/dm/<id>#message-<id>`), its search row (trigger) and the author's stored
  `Idempotency-Key` answers for message sends, which held the words. A root with replies keeps them and its reply count. A removed
  message cannot be copied to a task or edited again. The list's last-message line shows the marker.
- **A send retried after its message was deleted (#1052).** The delete replaces the request fingerprint with a random value, so a
  retry (same author and `clientMessageId`, with or without an `Idempotency-Key`) finds the deleted message and answers `201` with the
  marker instead of `409 IDEMPOTENCY_CONFLICT`; the web outbox then ends the send and the deleted words do not return to the composer.
  The `409` stays for the same id used as another kind of message (a root, a reply, or a reply to another root) and, for a message
  that is not deleted, for other words.
- **Events.** `dm.message_edited.v1` and `dm.message_removed.v1`, object the DM, `data` `{ messageId }` plus `rootId` for a reply.
  The participants' open conversation reads again, as for any `dm.*` event.

Tests: `app/tests/app/message-edit-delete.test.ts` (the DM section) and `app/tests/ui/test_message_edit_delete.py`.

## Reply threads, receipts and task copies (#536, #534, #537)

Migration `0103_message_receipts_dm_threads.sql` (numbered 0103; the coordinator renumbers at merge).

- **Threads (#536).** `dm_messages.thread_root_id` names a root of the same DM (composite key
  `(dm_id, thread_root_id)`; a trigger refuses a reply to a reply). Every existing message stays a root.
  The conversation window returns roots only, each with `replyCount`. `GET /api/v1/dms/:dmId/threads/:rootId`
  (newest window, `beforeSequence`) and `POST .../threads/:rootId/replies` use the same `dm.read`/`dm.write`
  check and locks as the DM, the same `clientMessageId` retry (the fingerprint includes the root) and the
  1:1 recipient-left `409`. A foreign, unknown or reply root is `404 DM_MESSAGE_NOT_FOUND`. The reply event is
  `dm.message_sent.v1` with `{ messageId, rootId }`; audience and replay are the DM's.
- **Receipts (#534).** An observation is a row in `dm_message_observations` (or
  `project_message_observations`) for the session's person and one message of that DM or project; the body
  never names a viewer. `POST .../observations` needs current access (the DM row locked) and refuses the whole
  request if any id is not a message of it. The client observes another person's message only after it has
  been at least 60% visible for 700 ms while the page is visible and focused. `POST .../receipts` takes runs
  of the caller's own consecutive messages of one level (roots, or one thread's replies); the server checks
  each run against the stored messages (one author, nothing skipped) and answers the CURRENT participants
  (project: current readers) other than the author who observed every message of the run. Those who left or
  lost access are never named. The client omits a run that starts at the first loaded message while earlier
  ones exist, or that is still being sent. New observations record `dm.observed.v1` (no data). The project
  conversation records `project.messages_observed.v1` for the authors of the observed messages (#862); its
  receipts are read again on that event and on focus, and on an 8 s timer only while the live stream is down.
- **Unread (#1424 decision 10, migration 0084; the same migration adds `notifications.answer` for decision 1, see [needs-you](needs-you.md)).** A direct message is unread for a participant while a root message by someone else
  (text, not deleted) comes after where they left off: the newest root they observed (the receipts above, the same viewing as the New
  divider of S23), their own newest root, and their read mark in `dm_reads` (`dm_id`, `user_id`, `read_through` sequence), the greatest of
  the three. `GET /api/v1/workspaces/:id/dms` answers `unread` on each summary: how many such messages, at most 99 (0 when read). Only
  "Mark all as read" (`POST /api/v1/me/read-all`, #1250) writes `dm_reads`: every unread DM of the person's readable workspaces is read
  through its newest sequence, and the undo answer carries `{ dmId, before, now }` for each, so `POST /api/v1/me/read-all/undo` puts a
  mark back only while it still stands at `now`. The New divider (`unreadFrom`) honours the mark too. The state is the server's, so every
  device and tab agrees: the shell lists it, the open DM counts as read, and a tab reads the list again (at most once every 4 s) on
  `dm.message_sent.v1` and `dm.observed.v1` of a DM it holds, on focus and after leaving a DM. `dm_reads` holds ids and a position only
  (class `content`, `user_id` visible); its rows go with the DM, the workspace and the account.
- **Faces under a message (#1231).** The receipt is drawn as small faces ([design](../design/final/README.md#time-and-who-has-read-it)),
  so it answers a count and a few readers, never the audience. `POST .../receipts` takes the runs oldest first and
  answers, for each, `{ messageIds, count, readers }`: `count` is every current reader who observed every message of
  the run and `readers` the newest `RECEIPT_LIMITS.faces` (3) of them, each with `at`, the time they finished the run.
  A reader is placed once, in the newest run of the request that they observed whole (later is newer), so the faces move
  down the conversation as people read on. `POST .../receipts/readers` (DMs and projects alike) takes the same `runs`
  and the index `run` of one of them, and answers `{ count, readers, next }`: a page of `RECEIPT_LIMITS.listPage` (20)
  readers, newest first, `next` being the `after` of the following page (a cursor on the time and id of the last
  reader, so a reader arriving meanwhile repeats or skips nobody). The client asks for it only when a person opens
  the list, and for later pages when its end is scrolled into view. Both answers are computed from the same current
  audience, so a person who left is in neither. An author's open page reads its receipts at most once every 1.5 s
  because of events, however many people read in that time. Tests: `app/tests/app/message-receipt-faces.test.ts`
  (500 readers: count, 3 faces, paging, placement), `dm-threads-receipts.test.ts` and `app/tests/ui/test_receipt_faces.py`.
- **Task copy (#537).** `POST .../task-copy/preview` (changes nothing) returns the excerpt (a substring of the
  message, default all of it), the destination, the projects the caller can change and the destination's
  audience; `POST .../task-copies` carries the preview `token` (caller, DM, message version, excerpt, project,
  every reader). It locks workspace and project, then the caller's membership and the DM, rechecks, and
  creates the task through the work use case; a changed audience answers `409 TASK_COPY_CHANGED` with a fresh
  preview. The task holds the excerpt only; who copied it and when are its creator and creation time. It
  keeps no source link, no author, DM or message id, and records no DM event.

## Accepted follow-up boundaries (#503)

The [message follow-up contract](message-presentation-followups.md) still governs these capabilities.

## Not yet connected

The "since you left" return view (#106) summarizes project and sketch events only. Showing DM
activity there ("Kai wrote to you", audience = participants) needs a DM place in its place
resolution and wording, and is a follow-up.

## Tests

- `app/tests/app/direct-messages.test.ts` (in `./scripts/check_application.sh`) covers idempotent and
  concurrent 1:1 creation; `404` for the owner, the admin, a non-participant member, a guest and
  another tenant, with lists and counts excluding the DM; agent exclusion through `authorize`;
  message retries, `Idempotency-Key` replay, concurrent sequences and paging; group DMs with
  `If-Match` renames; leaving; workspace removal; and stream and replay audiences. It also covers
  opening or posting to a 1:1 after the other person left or was removed (409, nothing stored, no
  event), removal followed by readdition, and the other person reopening it with delivery to both.
- `app/tests/ui/test_direct_messages.py` (in `./scripts/check_ui.sh`) signs up three people. It covers
  starting a DM from the sidebar, a reply from a second browser that arrives live, a lost response
  retried without a duplicate, an outsider being refused, the phone layout, and a group DM with
  Details and leaving, and clicking a person's name after they left (a notice, then a disabled
  composer until they reopen it). Screenshots are in [`docs/design/direct-messages/`](../design/direct-messages/).
- `./flux demo` seeds a 1:1 DM between the two demo accounts through the public API, and
  `scripts/check_flux_cli.sh` reads it back as the partner.
