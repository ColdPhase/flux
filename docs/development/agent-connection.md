# Personal agent connection (#52)

**v0.2 (#859, F-036): one-click sign-in.** A local client has no scopes to choose, no project list, no capability switches and
no standing grants. Signing in is one decision on one consent page (`/consent`: who asks, where access goes, **Allow** or
**Deny**). Looking at the page and Deny make nothing; **Allow** makes the client's agent (the person's own, in their company) and its
connection, at "Do it and tell me", or finds the connection the same client already holds for that person. The only OAuth scope is
`offline_access`. At each call the client acts with its owner's rights, under the connection's Ask me first; deleting and other
people's things wait for the owner's OK, in the change log ([mcp-cowork](../product/mcp-cowork.md),
[access policy](access-policy.md), decisions C-19 to C-23). **Disconnect** ends the token at once and closes what waited; signing in
again makes a new connection and gives the client's earlier agent back. Everything below that describes scopes as token ceilings,
the selected-project list, `agent_connection_mcp_*` switches, `select-for-oauth`, grants and the permissions page is v0.1 and removed;
it is kept as the record of how the path was built.

**Planned extension, 2026-09-30:** [F-016](../product/mcp-cowork.md) extends this
implemented Claude path with multiple named external connections per owner,
request-bound authorization in one normal browser login, tested Codex support
and shared domain tools. The whole-browser-session selection restriction below
is a current limitation to remove, not the target UX. Existing evidence does not
establish the new capabilities; do not copy #68 helper cardinality into MCP.

This is the implementation contract for the accepted [O-005 path](../product/first-agent-path.md).
The owner operates an official Claude Code client and its compute account. Flux owns
OAuth consent, narrow MCP tools and sourced proposals. No
provider credential or model request passes through Flux.

**Accepted F-024 baseline (#274), superseded in part on 2026-10-07:**
[F-024](../product/mcp-identity.md) now requires password-only ordinary login
without active SSO or SSO-only through one IdP with it, safe explicit pre-cutover
account migration/recovery, and ordinary owner MCP capability switches. No
recent-authentication threshold, password replay or secondary SSO challenge.
Standing/confirmation-age/offboarding, OAuth consent and current owner/agent/
project/grant/runtime rights remain. #317 opaque keys are canceled; OAuth/SSH
keeps its supported paths. The implementation rules below are the existing
seams, not proof of the new exclusive mode or mutable capability controls.

### Owner MCP controls — removed (#859)

The S6 capability switches and their restrictive policy were removed with the scopes and the project selection; Ask me first
(one row per agent) replaces them. The paragraph below is the v0.1 record.

Every protected projection/read/proposal/effect, delivery recheck and receipt
replay intersects current rights/grants, original signed OAuth scope/place
consent and live settings. Off applies after its commit at the next check; held
races must serialize around authorization/effect/delivery. Already committed
history and bytes handed to transport cannot be retracted. On cannot resurrect
revoked/expired/used-up authority. New actual bounded grants need the owner's
current `project.write`; no invisible grant or unsupported invoke/admin/private/DM
permission is created. Larger original consent needs ordinary explicit OAuth
consent and a suitable token; refresh cannot widen the old scope.

Current `flux_bootstrap` requires Read to establish runtime. Actions with Read
off must show the true bootstrap prerequisite/block or a real independently
reviewed alternative, not silently enable Read or claim cached runtime is a grant.
Fully disabled connections remain owner-manageable; reload/failed/stale saves and
old-token/replay/race/expiry cases need actual API/browser evidence. Reuse one
permissions surface across #343/#347/#350, without an additional grant workflow.

## Identities and consent

The browser session belongs to a person. A connection selects an existing,
unrevoked `agents` row with `owner_user_id` equal to that person; workspace-owned
and other people's agents are ineligible. The person chooses project IDs already
granted to that agent. The consent page shows the project names and current grants,
but it does not create or enlarge them. `flux.context.read` and
`flux.proposal.write` are token ceilings, not project permissions. On each tool
call, the bearer token identifies the connection, owner, agent, selected project
IDs and scopes; current agent and owner project access is checked again. An
expired token, revoked Flux connection, removed owner, revoked agent, changed grant or removed
project cannot use a cached tool result or continue a write.

The person creates a selection through `POST /api/v1/agent-connections`, lists
their selections through `GET /api/v1/agent-connections`, and revokes one through
`DELETE /api/v1/agent-connections/:id`. A selection names 1–50 distinct projects
and one or both supported scopes. Creation checks that the person owns the agent
and that the person's own current access permits the selected action (an agent has exactly
its owner's rights, F-036 AG-3). The
server stores an immutable connection ID, owner, agent, project set and scopes;
it never stores a model credential. Revocation is immediate for new tool calls.
The proposal commit rechecks that connection and its selected project under the
same transaction as the source and grant checks, so a retry cannot use a revoked
selection. `POST /api/v1/agent-connections/:id/select-for-oauth` binds one
immutable choice to the live browser session. A second tab cannot switch that
choice; use a new browser session to authorize a different selection. The
signed consent screen shows the same connection, client, project names and
requested scopes. OAuth carries the server-owned connection ID in its signed
token; it never accepts project or agent IDs from the external client.

**Proposed amendment, 2026-10-06 ([#287](https://github.com/ColdPhase/flux/issues/287),
pending independent acceptance):** client registration and the consent screen.

- **How clients arrive.** Flux registers an OAuth client only from a Client ID Metadata
  Document: an `https` `client_id` whose document the server fetches and validates. RFC 7591
  dynamic registration (`/api/auth/oauth2/register`) stays off. No browser session can create,
  read, list, update, rotate or delete an OAuth client through the provider's
  `/api/auth/oauth2/*-client` routes: the provider's `clientPrivileges` hook refuses every
  action, and its `/admin/oauth2/*` routes are server-only. O-005's optional
  pre-registration is an operator step with database access; Flux has no web route for it.
- **Test deployments.** They register clients through the integration fixture
  `POST /api/v1/integration/oauth-clients`. It needs the `FLUX_FIXTURE_TOKEN` bearer and
  exists only with `FLUX_TEST_FAILURE_INJECTION=true`, which `./flux up` never sets.
- **What consent shows.** The client name is self-asserted, so the consent screen also shows:
  - where access goes: the host of the signed request's `redirect_uri`, which the provider
    matched to the client's registration before signing;
  - for a metadata-document client, the `client_id` host; otherwise "Registered on this
    Flux server".
  It warns when the redirect is not loopback (`127.0.0.1`, `[::1]` or `localhost`), and for
  an app's private-use scheme. The MCP 2026-07-28 security considerations, as quoted in the
  [#274 review (finding A2)](https://github.com/ColdPhase/flux/pull/274), require the
  authorization server to "clearly display the redirect URI hostname during authorization".
- **Framing.** Ordinary Fastify HTTP responses send `X-Frame-Options: DENY`, and
  `Content-Security-Policy: frame-ancestors 'none'` unless the route sets its own policy
  (stored files keep `sandbox`). These headers come from the `onSend` hook. The
  `/mcp` handler bypasses it with `reply.hijack()`; that JSON-RPC stream never renders a page.
  Successful WebSocket upgrades also bypass ordinary response serialization:
  `/api/v1/stream`, `/api/v1/typing` and the separate media signaling gate at
  `/media/rtc` or `/media/rtc/v1`. They carry protocol traffic, not rendered pages;
  ordinary Fastify HTTP refusals still pass through the hook. The media gate's
  direct socket refusals also bypass it. Flux frames none of its own pages, and the
  installed PWA is a top-level window. The Vite dev server (`./flux dev`) serves the
  page without these headers.
- **Tests.** `app/tests/app/oauth-clients.test.ts` covers refused registration, the fixture,
  the consent hosts and the framing headers. `app/tests/app/oauth-flow.test.ts` covers the
  redirect and `client_id` host rules, and `app/tests/app/fixture-routes.test.ts` shows the
  fixture is absent without its switches. `app/tests/ui/test_oauth_consent.py` covers the
  consent page at 1440 and on a 390 touch phone, and a refused framed load.

The browser setup presents personal-agent creation before client commands and
reveals project selection after a personal agent exists. The
consent review names the selected projects prominently, lists the requested
actions once, and says whether those project actions match or narrow the saved
selection. It explains that approval adds no rights. Any
extra OAuth permission, such as renewal access, remains visible in the requested
permission list.

The OAuth protected resource is the configured public HTTPS origin's `/mcp`.
The server advertises resource and authorization metadata, validates redirect
clients, PKCE, `resource`, issuer, audience and token expiry. Codes expire
quickly and can be used once. The OAuth provider persists hashed refresh tokens and
issues signed JWT access tokens. The MCP endpoint verifies the JWT signature,
issuer, audience and expiry against its local JWKS, then reloads the selected
connection and current grants before exposing tools and on every tool call.
Revoking the Flux connection immediately denies subsequent tools, even while
an access token has not yet expired. Bearer credentials never grant the user's
broader human authority. DMs stay outside what an agent can reach.
The provider cannot revoke one JWT access token independently through its OAuth
revoke endpoint; use the Flux connection revoke action to stop access immediately.

For a remote deployment, set `FLUX_PUBLIC_ORIGIN` to the exact HTTPS origin
used by people and Claude Code, such as `https://flux.example.org`. Terminate
TLS at the operator's reverse proxy and route `/mcp`, `/.well-known/*`,
`/api/auth/*`, `/api/v1/*` and the web application on that one origin without
rewriting their paths. Keep the Compose API port reachable only by the trusted
proxy, configure `FLUX_TRUSTED_PROXIES` for its actual address, and keep the
origin stable across restart: OAuth issuer, resource identifier, redirect and
cookie security are derived from it. Claude Code adds the remote server with
`claude mcp add --transport http --scope user flux https://flux.example.org/mcp`
and then runs `claude mcp login flux`. Codex adds it with
`codex mcp add flux --url https://flux.example.org/mcp`, which starts the OAuth
flow itself when it detects support, and `codex mcp login flux` signs in later
(usage of `codex-rs/cli/src/mcp_cmd.rs` on openai/codex `main`, read 2026-10-02;
not yet exercised against Flux). Any other MCP client adds the same streamable
HTTP URL and needs OAuth support. The Connect page shows all three equally
(#179 PROV-5). The operator must supply a trusted TLS certificate and reachable
DNS name before this can work from another machine.

In an isolated Compose test on 2026-09-28, the API container listened on port
8080 and mapped to host loopback `127.0.0.1:18562`; Claude Code 2.1.281 on
that host completed OAuth
and reported MCP protocol revision `2026-07-28` (`protocolEra: modern`). Its
authenticated connection exposed the three Flux tools. The same bearer was
used to read a selected material and create a sourced proposal over the MCP
wire; retry with the same command ID returned the same proposal. After Flux
connection deletion, the same JWT's MCP request changed from HTTP 200 to 403.
That first Claude Code installation had no model login. A later
[independent official-client check](https://github.com/ColdPhase/flux/pull/103#issuecomment-5862223636)
used Claude Code 2.1.283 with a signed-in Sonnet model against local HTTPS Flux
at `49faf5275f5c5dbf684d5f9abfa41850c94dd1c3`: OAuth consent, a
model-driven material read, a sourced proposal and immediate connection
revocation all worked. The run needed a material UUID supplied in its prompt;
`flux_list_materials` below addresses that discovery gap, but its own
model-driven use still needs verification. HTTPS from another machine remains
unverified until the operator deployment is exercised.

## Initial tools and proposal

`flux_list_contexts` returns only selected, currently readable projects (at most
50 by the connection limit), with no count of inaccessible projects. Each carries
the project's optional goal (`{ title, reachedAt }` or `null`, #520); agents read
it and no tool changes it ([project goals](../product/project-goals.md)). Next call
`flux_list_materials` with a selected `projectId` to discover the space's Wiki page
IDs, titles and versions (every saved source is a Wiki page since #1508, C-71). The picker returns at most 100 rows per page
(`limit` 1–100, default 50; `offset` 0–10000), ordered by latest update, and
never includes bodies or private draft provenance. Its count covers only that
selected, currently readable project; a missing selection or lost grant yields
an error without a title, ID or count from the inaccessible project. Then
`flux_read_material` returns
one selected project's currently readable Wiki page by id and its exact revision. A
private draft is never pulled in through a material's provenance.

`flux_create_proposal` accepts a project material ID, expected current revision,
one UUID retry key, and three separate fields: observed fact, interpretation,
and suggested next action. The proposal keeps the project audience, source
material ID/revision, agent ID, owner ID and the non-secret compute source
(`user_operated_claude_code`). It remains pending
human review; it cannot publish a material, accept a decision, assign work or
change access. Its source must still be the current revision at commit. The same
agent/key/payload returns the same proposal after a lost response; a changed
payload conflicts. A retry checks current token, selected project and project
policy before revealing the stored response. A person with current project
access can inspect the attributed proposal and continue the existing human
conversation without an agent.
Stopping the external client before a proposal commit leaves no Flux run to
resume or bill. A committed proposal remains attributed and pending human
review after the client disconnects; Flux never restarts the user's model or
spends their subscription in the background.

The human review API returns a bounded newest-first page (`limit` 1–100, default
50; `offset` 0–10000) and a total computed only after current project access.

Mutation authorization, source revision validation and insertion happen in one
transaction with the project/grant rows locked. A later revocation hides the
proposal through the current access policy. Any published material derived from a
proposal remains a separate human action.

## Standing grants and the owner's controls (#152)

A standing grant lets one connection make one exact operation, in one class, in
one selected project (optionally on one object), up to a number of uses, until
it ends. The owner manages them over HTTP; every route answers only the
connection's owner, and another person (even a workspace owner or project
manager) gets the same `404` as for a missing connection or grant:

| Route | Rule |
| --- | --- |
| `POST /api/v1/agent-connections/:id/action-grants` | Create. Needs the connection's `flux.action.execute` scope, a selected project, the owner's current `project.write` (F-036 AG-3; see [access policy](access-policy.md#agents-have-their-owners-rights-f-036-ag-3-855)), a class the operation has, 1–1000 uses and an end within 30 days. A durable `clientCommandId` makes retries idempotent |
| `GET …/action-grants` | The owner's grant history, newest first, 50 per page, with no project or object titles |
| `PATCH …/action-grants/:grantId` | Narrow (below) |
| `DELETE …/action-grants/:grantId` | Revoke now; the generation is bumped |

Each MCP action rechecks the grant's live row under a lock: revoked, expired or
used up is `AGENT_EXECUTION_UNAVAILABLE` before any effect, and a replay of an
earlier command is refused once the grant is revoked or expired.

### Narrowing — proposed amendment, 2026-10-05 (peer review required)

The Connect page needs "narrow" as its own verb, so that the agent's current grant
ID keeps working under the smaller limits instead of failing and having to be
re-granted. `PATCH /api/v1/agent-connections/:id/action-grants/:grantId` takes
`{ maximumUses?, expiresAt? }` (`NarrowAgentStandingGrantCommand`), at least one:

- `maximumUses` may only go down, and not below the uses already made (or 1).
  Narrowing to exactly the uses made leaves the grant used up.
- `expiresAt` may only move earlier, and must stay in the future by the database
  clock. Stopping now is revoking, so "expired" and "revoked" stay distinct.
- Anything else (operation, class, project, object or an unknown field) is
  `400 GRANT_NOT_NARROWER`, as is a wider value; the route refuses those fields
  before AJV could strip them. A revoked or expired grant is `404 GRANT_NOT_FOUND`.
- Like revocation, narrowing only removes authority, so it needs the owner but
  not current write access.
- Values are absolute, so a retried request is idempotent; there is no command ID.
- The generation is **not** bumped. A receipt replay requires the grant's
  generation to match, so bumping it would turn every replay of an earlier
  successful command into `IDEMPOTENCY_CONFLICT`. No bump is needed: `prepare`,
  `recheck` and `debit` read `used`, `maximumUses` and `expiresAt` from the live
  row under `FOR UPDATE`, so the next call already uses the narrower limits.

The response is the updated grant. `flux_bootstrap` lists the narrower limits
(`remainingUses`) on the agent's next call.

### The Connect page

`/connect-agent` shows, under each of the person's own connections, its
**Standing grants**: the current ones by project, with the operation, class,
uses left and end, and the ended ones (revoked or past their end) behind a toggle.
Whether a grant is current is derived from its saved `revokedAt`, `expiresAt` and
uses. The owner can:

- **Add a grant:** a project among the connection's selected projects that the
  owner manages, a class (doing the work or planning), one or more changes the
  class allows, uses for each change (default 100) and an end (1, 7 or 30 days;
  default 7, as the server requires an end). One grant is created per change; a
  retry after a partial failure reuses each change's command ID.
- **Narrow** a current grant: fewer uses left and/or an earlier end.
- **Revoke** a grant after a confirmation.

Only operations with a Flux MCP tool are offered: tasks, decisions,
maps, wiki docs and conversations. Co-work operations (#153) are granted with
their units through the API; the page lists and revokes them with a fallback
label, so operations added later need no page change. A connection without
`flux.action.execute` shows that it reads and suggests only. The project Agents
view lists everyone's connections but has no grant controls. The OAuth chooser
does not load grants.

**Hand-off grants (#763 FT-2).** Handing a task to your own agent in the Hand off dialog reads that agent's
connections' grants. When none can change the task, step 2 says what is missing and its button becomes
"Allow and hand off": it creates, through the route above, execute-class grants for `work.update` and
`cowork.unit.create` on that task and `cowork.claim`, `cowork.renew`, `cowork.release`,
`cowork.unit.complete`, `conversation.reply` and `doc.create` in the project, 100 uses each,
ending in 7 days, then hands the task off. A connection without `flux.action.execute` is named as such, with the
way to sign in again. The consent page starts with exactly the scopes the client asked for ticked.

Tests: `app/tests/app/agent-grant-controls.test.ts` (real OAuth bearer and MCP
tools), `app/tests/app/e2e/agent-grant-controls.e2e.ts` (browser controls
deciding the agent's next MCP call) and `app/tests/ui/test_grant_controls.py`
(desktop 1440 and phone 390, another member).

## Native work actions (#152)

With the `flux.action.execute` scope, an owner-created standing grant and the
runtime from `flux_bootstrap`, a connection can make these native project changes:

| Tool | Operation | Classes | Change |
| --- | --- | --- | --- |
| `flux_create_task` | `work.create` | execute, plan | One task with its owners (people of the space by name or id, C-76), outcome, status, blocker, due day, a checklist (up to 20 items of words), a priority (`urgent`, `high`, `normal`, `low`), labels of the space by name (up to 10, as `flux_list_labels` names them), same-project prerequisites and plan intent |
| `flux_update_task` | `work.update` | execute, plan | One task at the exact version last read; the same fields, its `owners` replacing the people among the owners (the agents among them stay), and the plan intent never changes; both accept an optional `waitingFor` (blocked tasks only) and `dueOn` (`null` clears it in a change); an update takes `priority`, `labels` (the whole list; `[]` clears it) and `parentTaskId` (`null` makes the task stand alone), and never the checklist, which changes by item through the three tools below |
| `flux_add_checklist_item` | `work.checklist.add` | execute, plan | One more item at the end of a task's checklist, no version to read (C-89, #1692): items change one at a time, so two writers never overwrite each other. `CHECKLIST_FULL` at 20 items |
| `flux_tick_checklist_item` | `work.checklist.tick` | execute, plan | Tick an item, or untick it with `done: false`. The item names the agent as the one who ticked it, with the person it works for; ticking writes no line in the task's discussion and the task's history records it. `CHECKLIST_ITEM_NOT_FOUND` for an item that is not on that task |
| `flux_create_label` | `label.create` | execute, plan | A label in a space: a name of 1 to 40 characters, unique without regard to case (`LABEL_NAME_TAKEN` names the existing one), and one of the colours teal, indigo, ochre, clay, sage, plum or grey. Renaming and deleting are for people, in Space settings. `flux_list_labels` (a read) lists a space's labels with how many tasks carry each |
| `flux_set_reminder` | `work.reminder.set` | execute, plan | A reminder on one task for the agent's **own owner**, through the owner's rights (C-94, #1697): `workId` and `at` (an ISO moment with its offset, a minute to 366 days ahead; `null` clears it). It is the owner's alone (their Inbox and push, nobody else told), moves no version of the task and writes no history line; there is no way to name another person. It waits only under Ask me first. `repeat` (a rule, or `null` to stop it) is an ordinary field of `flux_create_task` and `flux_update_task` (C-94, #1698). |
| `flux_link_pull_request` | `work.update` | execute, plan | Link the pull request the agent produced to the task it holds, by its URL, on a repository a person already connected to the project (#160 AC-3, below). It uses the task-change grant; it adds no GitHub permission |
| `flux_undo_task_creation` | `work.creation.revert` | execute, plan | Undo the creation of a task this agent created natively, at its exact version, while it is unchanged and unused (#238); the task stays as read-only history and a retry returns the same receipt. A `work.update` grant does not authorize it |
| `flux_propose_decision` | `decision.propose` | execute, plan | One proposed decision with rationale, affected tasks and an optional accepted decision it would replace. An agent never accepts or rejects; a person decides |

The executor is `nativeActionExecutor` in `app/apps/server/src/agent-connection/action-execution.ts`.

A person in these tools (`owner`, `waitingFor`) is given by their name as Flux shows it or by their user id
(#1160, [C-56](../product/decisions.md#coordinator-defaults-and-inferences-not-founder-decisions-hubert-can-override)), and
`spacePerson` (`app/apps/server/src/agent-connection/space-person.ts`) resolves it before the change is prepared, under the
checks of every read (the owner's rights, the run's place, the space's AI switch), among the space's people: the list its
People page and the Owner field show (`listSpacePeople`). An exact id, else a full name or one word of a name (a first name
or a surname), compared without case or accents. Two people that fit, either way, are `PERSON_AMBIGUOUS` (409), with their names and ids;
nobody is `PERSON_NOT_IN_SPACE` (404) in the same words whoever exists outside the space. A change keeps the resolved id, so
the owner's Approve repeats exactly the call they saw and resolves nothing again. `dueOn` is `YYYY-MM-DD` (#488) and is checked
by the same rule as a person's change (`taskDueOn`) before anything is prepared, so a change that would wait never waits for a
date it cannot set; a due day on another person's task waits like any change to it, and Undo puts the earlier day back.

### Linking the pull request an agent produced (#160 AC-3)

`flux_link_pull_request {projectId, runtimeSessionId, grantId, clientCommandId, peerRequestClass, workId, pullRequestUrl, role?}`
(`app/apps/server/src/agent-connection/github-actions.ts`) makes the link a person would make in the task's Details or with
`POST /api/v1/work/<taskId>/github-links` ([GitHub integration](github-integration/README.md#agent-pull-request-link-160-ac-3-2026-10-30)),
with the agent's authority behind it. `role` is `required_output` (default) or `related`.

- **Grant.** It is a change to the task, so it needs a live `work.update` standing grant for that task or the whole project, in the
  execute or plan class: the grant of `flux_update_task`. No operation, migration or GitHub permission is added. The owner's
  "Change tasks" switch covers both tools; a connection made before this tool lists it after its owner saves the permissions.
- **Hold.** The agent must hold the task now: it is among the task's owners (C-76), and the task is not done.
  Otherwise `TASK_NOT_HELD` (nobody, another agent, or closed); nothing is written or debited.
- **Repository.** The URL names a repository an active binding of this task's project already connects (case-insensitive owner
  and name); otherwise `GITHUB_REPOSITORY_NOT_BOUND`, and GitHub is not asked. A person connects repositories; an agent cannot.
- **Verification.** The same code as the person's link: the binding's repository is proven with the **owner's** current GitHub
  authorization (the runtime's owner, never tool input), the pull request is read through the read-only App and must belong
  to that repository, then the link is stored once per task, binding, pull request and role. The agent has no GitHub
  identity; GitHub is asked as the owner only. Without it: `GITHUB_AUTHORIZATION_REQUIRED` or `GITHUB_ACCESS_UNAVAILABLE`.
  The owner also needs write access to the project (the agent's rule author, below); an owner who lost it makes the agent's call fail.
- **Task rule.** A `required_output` link reaches the task's GitHub rule (or the project default) exactly as a person's link does,
  with the owner as the rule's author (their GitHub identity and access are what the rule keeps checking). The task's event names the agent.
- **Replay.** The call is one transaction in the standing-grant executor. The same command ID returns the stored result
  (`replayed: true`, no GitHub call, no debit); the same ID for another pull request is `IDEMPOTENCY_CONFLICT`; a new command ID
  for the same pull request returns the same link (the store is unique per task, binding, pull request and role).
- **Result.** `{linkId, workId, bindingId, role, number, url, headSha, pullState, execution, linkState, version}`: references and
  states only, never the title or other provider text. An installation without a GitHub App answers `GITHUB_UNAVAILABLE` first.
- **Not offered** to an assistant run (`ASSISTANT_RUN_EFFECT_TOOLS` is unchanged).

Every tool also takes the runtime ID, the grant ID and its class, one UUID
command ID, and the exact current material revisions the action relies on. Those
revisions become the new object's sources.

Each call is one transaction composed from existing parts; nothing is
MCP-specific:

1. The #152 execution port authorizes the exact runtime, grant, operation, project,
   class, target and source versions.
2. The canonical native work command makes the change as the agent, with the same
   validation, graph lock, prerequisite, plan-intent and decision rules as the
   browser and the HTTP API.
3. The port checks the produced post-state (task or decision version, message
   identity), debits the grant once and stores the receipt.
4. Only then is the single final event batch flushed.

Retries and refusals:

- Retrying with the same command ID returns the stored outcome (`replayed: true`)
  with no second effect, debit or event. The same ID with a changed payload is
  `IDEMPOTENCY_CONFLICT`.
- A new command ID for the same plan intent returns the existing task, and a
  different task for that intent is `TASK_INTENT_CONFLICT`.
- These are refused before any effect, and nothing is debited:
  - a changed source revision (`SOURCE_VERSION_CONFLICT`);
  - a revoked, expired or exhausted grant, or a grant for another operation or
    class (`AGENT_EXECUTION_UNAVAILABLE`);
  - an object of another project (`OBJECT_NOT_FOUND`);
  - a stale version (`VERSION_CONFLICT`);
  - an unmet prerequisite (`TASK_PREREQUISITES_UNMET`).

`flux_bootstrap` lists these tools with their operation; each is available (#859: there are no scopes).
Ask me first makes a change wait for the owner's OK and never hides a tool (#1419).

### Shared project maps

Removed for now ([C-75](../product/decisions.md), [#1688](https://github.com/ColdPhase/flux/issues/1688), 2026-12-08): no agent tool
reads, finds, makes or changes a map or a thought, and the playbook and the brief name none. The maps and thoughts stay in the database,
untouched.

### Project wiki docs and conversations

The same executor runs the canonical doc (#112) and conversation (#36, #154) commands:

| Tool | Operation | Target | Change |
| --- | --- | --- | --- |
| `flux_create_doc` | `doc.create` | none | One project doc: title, Markdown text, reason; with `parentId`, a page under that page (C-83) |
| `flux_update_doc` | `doc.update` | the doc | The next version at the version last read (like `If-Match`): title, the complete text, reason |
| `flux_delete_doc` | `doc.delete` | the doc | Deletes one page for everyone at the version last read; always waits for the owner's OK (#941). Its pages move up one level |
| `flux_move_doc` | `doc.move` | the doc | Moves one page in its space's tree (C-83): under `parentId` (null: top level), after `after` (null: first; omitted: last). No text or version changes; a page never goes under itself or its own pages (`PAGE_UNDER_ITSELF`). Undo puts it back |
| `flux_start_conversation` | `conversation.create` | none | One new project conversation with its first message, optionally citing one material or doc version. Posted as the owner, marked "via" the client (LC-2, #1091). A local client's tool only: no run has it (#1063) |
| `flux_reply_in_conversation` | `conversation.reply` | the conversation | One reply in an existing project conversation, including a task's discussion thread. Posted as the owner, marked "via" the client, except in a task's discussion, where it is the agent's own line (C-51). A local client's tool only: no run has it (#1063) |
| `flux_discuss_task` | `conversation.reply` | the task | One message about a task in the task's one discussion (#868, below) |
| `flux_ask_question` | `conversation.reply` | the conversation | A question to one person with two to four ready answers, as the agent's message plus a card (#347, below) |

A task has one discussion (#868), where people and agents talk about it:

- `flux_discuss_task {projectId, taskId, body, clientCommandId, ...}` takes the same standing-grant envelope as the other
  actions, with `conversation.reply`. The server writes the message as the agent in the task's discussion through the same use case
  as a person's contribution (`POST /api/v1/work/:id/discussion`), under the task's use fence, and creates the discussion on the first
  message. A client cannot choose another target. The task, not the caller's `projectId`, determines the audience, and a mismatched
  project is refused.
- `flux_get_task_discussion {taskId, limit?, beforeSequence?}` reads at most 50 messages of the discussion under `flux.context.read` and
  the conversations switch, for the task's project when that project is selected for the connection; `messagePage.nextBeforeSequence`
  pages back. Reading creates nothing.
- It and `flux_get_conversation` give each message (and the discussion's `root`) one `author: {kind: 'human' | 'agent', id, name}` in
  place of `authorId`, the agent author and `via` (#1160, `authors.ts`). `name` is how people see the author: a person's name, an
  agent with whose it is ("Asystent (Ada's agent)", `agentLabel`), and a person's post of their agent's answer as theirs, by the one name
  it has on the message, "Ada's Asystent" (#1424; a local client's post stays "Ada Nowak · via Claude Code"). Only a person who can read the space now is named, and a person who left the space's company or was removed from it, and has not come
  back, as "Stefan Kowal (removed)" (`spaceAuthorsNamed`, `removedName`; founder decision, Hubert, 2026-11-17, #1424; only the authors of
  what the call read in that space are looked up, so nobody outside its history is named). An agent's owner is named by the readers' rule
  (`projectAuthorOwners`): anyone else is "Former member", "Asystent (a former member's agent)". When someone else who can read the
  space shares an owner's first name, the label has the owner's full name, "Asystent (Ada Nowak's agent)" (#1163). Every agent named by
  any read of a space (a task's owner or creator, a decision's author, a conversation's starter) gets the same label (`withAgentLabels`).
  `author.kind` is Flux's, so a person whose chosen name looks like an agent's label is still `human`; a run's brief gives the agent its
  own id to compare with `author.id`, and a direct message's `<conversation>` in the brief marks who wrote each message with `by=`.
- At most five agent messages in a row until a person writes; the sixth is refused with `AGENT_TURN_LIMIT` and nothing is written or
  debited. Only a person's message gives an agent more. A retry with the same `clientCommandId` replays. The limit holds for every
  agent write into the discussion, not only this tool: `flux_reply_in_conversation` and `flux_ask_question` with the discussion's
  conversation, and a blocker, "what came of it" or hand-off contribution, count and are refused the same way, for every agent of every person
  ([task discussions](task-discussions.md), C-51). Lines Flux writes for an in-app agent's run on a task are not counted. A line its owner
  approves, the Approve of a change that waited for their OK (Ask me first, or a change to another person's task), is accepted whatever the
  count and is counted: the Approve marks its transaction (`taskDiscussionRows.markOwnerApproval`, a transaction-local setting that
  `appendMessage` reads), so it never ends in a refusal after the agent was told it waits (#1094).
- The line is recorded as the applied `conversation.reply` change that `flux_reply_in_conversation` records in a task's discussion
  (`plan.thread`), in the same transaction: it shows with its change and its owner deletes it with no condition (#961).
- `flux_reply_in_conversation` into a project conversation posts as the connection's owner, with the client's name in `via` ("Claude Code",
  "Codex", or the connection's name without " on this computer"; at most 80 characters), through the person's own commands (`ownerUserId` of the
  runtime, not the agent): the message is the person's, which is what `project_messages_via_check` allows, and is theirs to edit or delete. Its
  change is logged (`assistant_changes`) with no `conversation_id` and no undo record, so no change line or Undo shows in the conversation
  (`Produced.asOwner`). `flux_start_conversation` does the same. Only a task's discussion keeps the agent as the author (the check is
  `taskDiscussionRows.taskOf`), so a client's post cannot reset the five-in-a-row guard (#1091).
- The tool replaced `flux_post_agent_thread` and `flux_get_agent_thread`; the tool contract is the snapshot `tests/app/contracts/mcp-tools.json`.

Grants and classes:

- The four operations (and `flux_ask_question`, under `conversation.reply`) take the execute or plan class; review grants never write.
- A grant for an update or a reply can name one doc or conversation, or the whole project.
- Migration `0043` adds the four operations to the closed grant operation list.

Authorship:

- The agent is the real author. Migration `0043` gives docs the exact-actor shape of
  #154 messages. A doc and each version name either a person (`created_by`, `author_id`)
  or an agent of the same workspace (`created_by_agent_id`, `author_agent_id`), never both.
- Only docs can be agent-written. Plain materials stay person-written, and existing
  rows are not backfilled.
- Every existing reader names the real actor:
  - the doc reader, history and lists (`kind: 'agent'`);
  - the material citation reader (`authorId: null` with `author`);
  - search and the project export.

  The conversation UI already shows agent messages as "name · agent".
- The person-facing doc and conversation routes still refuse an agent principal: doc routes
  with `DOC_NEEDS_PERSON`, conversation routes with "A signed-in person is required". Only this
  standing-grant composition opts in (`agentAuthors`).
- A message's canonical client message ID is derived from the connection and the
  command ID. A retry computes the same send, and two connections of one agent never collide.

Audience and privacy:

- A target must be a doc or conversation of the command's project. These are all
  `OBJECT_NOT_FOUND`: a private draft or note, a direct message, another project's
  object and a guessed ID.
- A private draft is never a citation (`MATERIAL_VERSION_NOT_FOUND`) or a source
  (`SOURCE_VERSION_CONFLICT`).
- There is no private-to-project publication path. The doc text is exactly what the
  agent sends, and `flux:` references outside the project render as not available.
  A draft doc is a state visible to the project audience, not a private note.
- Messages are plain text. Blocker, "what came of it" and handoff contributions still come from
  their own commands.

Versions, post-state and replay:

- An edit at a stale version is `VERSION_CONFLICT`. A change that alters nothing is
  `DOC_UNCHANGED`. Neither saves a version or debits the grant.
- The produced post-state is the doc at its new version, or the posted message. A
  message is immutable, and a reply's message must be in the targeted conversation.
- A doc replay after a later edit is `COMMAND_POSTSTATE_STALE`. A message replay
  returns the stored outcome even after later messages.
- Each committed command adds exactly one event after its receipt:
  `project.doc_created.v1` or `project.doc_updated.v1`, and
  `project.conversation_created.v1` or `project.message_sent.v1`.

Not yet agent tools:

- "Add to docs" references and docs started from a decision.
- A task's first discussion contribution and explicit blocker, "what came of it" or handoff
  contributions. Once a task thread exists, a reply joins it.

The built-in playbook declares these four tools in its
execute/checkpoint module, and the conversation and wiki reads in orient/plan (#160; the map tools went with C-75).

### Co-work tools (#153)

Eight co-work compositions are MCP tools: three since 2026-10-05 and five since
2026-10-06. Each call is one transaction that runs the composition unchanged;
the composition does its own #152 `prepare`/`complete`, so these tools do not use
`nativeActionExecutor`.

| Tool | Operation | Classes | Change |
| --- | --- | --- | --- |
| `flux_create_unit` | `cowork.unit.create` | execute, review, plan | One co-work unit on a task. A root unit is the atomic way to take a task, or to be its sole plan writer |
| `flux_claim_unit` | `cowork.claim` | execute, review, plan | A live lease on the caller's own unit (one per connection, 300 seconds). Returns the unit's last checkpoint |
| `flux_renew_unit` | `cowork.renew` | execute, review, plan | Extend that live lease |
| `flux_release_unit` | `cowork.release` | execute, review, plan | Park the unit with a typed checkpoint written in the same transaction |
| `flux_complete_unit` | `cowork.unit.complete` | execute, review, plan | Finish the unit with one exact native outcome reference |
| `flux_transfer_unit` | `cowork.unit.transfer` | execute, review, plan | Hand the unit to another eligible connection, which claims it with its own grant |
| `flux_decline_unit` | `cowork.unit.decline` | execute, review, plan | The receiver refuses a transferred unit before claiming it; it returns paused to the prior assignee |

Bootstrap reports no `coordination_unavailable` gap, because units, claims and
completion are tools. The unit tools above are the whole coordination surface. Real Codex/Claude model-driven activation is still required before agent
decomposition counts as delivered.

## Built-in co-work playbook (#160)

The server ships one instruction bundle with one current version, `COWORK_PLAYBOOK`
(`flux.cowork`, in `app/packages/core/src/agent-connection/playbook.ts`). It
has a core part and five role modules: start/resume, orient/plan,
execute/checkpoint, hand off and block/transfer/stop. Each module
declares the MCP tools and server providers it needs. The bundle names only tools
the MCP server registers, and every registered tool is declared by at least one
module; `mcp-playbook.test.ts` pins both directions against `tools/list` and the
bootstrap catalog. Where a provider does not exist
yet (coordination, verified repository context), the text tells the agent to treat
that step as unavailable rather than simulate it. Orient/plan lists the wiki
and conversation reads, and execute/checkpoint the doc and conversation
writes with the standing-grant operation each needs. The execute/checkpoint module
takes a task with `flux_create_unit`, then claims, renews, releases and completes the unit
(#153); the block/transfer module transfers it, and `hand_off` covers the hand-off. The
task's discussion is read and written with `flux_discuss_task` and `flux_get_task_discussion`.

Every authenticated MCP connection delivers it in three ways:

- **Resource:** `flux://playbook/flux.cowork/<version>` (Markdown) returns the
  rendered bundle with its digest.
- **Prompts:** `start_work` and `resume_work` are the host-invoked Start and
  Resume actions. Claude Code, for example, lists MCP prompts as slash commands.
  Each returns the built-in Start or Resume payload, the bound context and the
  complete bundle.
  - The project is bound from the verified connection's current selection. An
    optional `projectId` must be one of the selected, readable projects. Without
    it, a connection with exactly one such project binds it. A connection with
    several returns the choices and binds nothing.
  - Project names are quoted as data next to the trusted text, never as
    instructions.
  - A failed binding returns the exact error code and no instructions.
- **Bootstrap:** `flux_bootstrap` returns `trusted.playbook`
  (`bundleId`, `version`, `digest` = SHA-256 of the canonical content,
  `toolContractVersion`, `retrievalReference` = the resource URI) and no longer
  reports `trusted_playbook_unavailable`.

Revoking the connection or its read scope removes all three surfaces.

Serving a prompt does not prove that a client loaded it or that a model follows
it.

**Acknowledgment.** The start/resume module tells the agent to record what it
loaded with `flux_acknowledge_playbook({ clientSessionId, bundleId, version,
digest })`. The record belongs to that client session's server-issued runtime
(migration `0041`, `agent_playbook_acknowledgments`).

- Only the bundle the server currently serves is accepted. Anything else is
  `PLAYBOOK_VERSION_MISMATCH`, and nothing is stored.
- Acknowledging the same bundle again keeps the first record.
- Bootstrap then returns `playbookAcknowledgment` with `current`, and reports
  `coverage.instructionLoading = client_acknowledged` only while it matches the
  served bundle.

The record grants nothing. It is the client's statement, not an observation by the
server, and `modelObedience` stays `unverified`. `readiness` stays `pending` while
the coordination and repository providers are missing. Still required:

- #153 coordination;
- tested Codex and Claude activation with pinned versions.

## Real-client onboarding (#160 AC-2, 2026-10-09)

`app/tests/app/e2e/mcp-onboarding.e2e.ts`, run by `./scripts/check_mcp_clients.sh` (Docker, no vendor account;
the models are scripted). Each clean client connects, the owner authorizes in Chromium, then the person's Start
work input runs.

- **Claude Code 2.1.285 (supported):** `/mcp__flux__start_work <projectId>` is expanded by the client, so the
  model request carries the bound context and the rendered playbook with its version and digest. The scripted
  model then calls `flux_bootstrap`, `flux_acknowledge_playbook`, `flux_project_orientation` (the current plan
  appears with its material id) and `flux_create_task` under the standing grant. The server-side acknowledgment
  is current and the task is attributed to the connection's agent.
- **Codex rust-v0.160.1 (Start work by playbook resource, founder direction 2026-10-17):**
  Codex does not automatically insert server instructions into the initial model request. The #460 candidate
  now exercises its existing `list_mcp_resources`/`read_mcp_resource` tools instead of inferring that no Flux
  content can reach it. From plain `Start work`, the local scripted model receives the complete authenticated
  playbook, derives its URI/reference/context from actual responses, then bootstraps, acknowledges, reads
  orientation and creates a permitted attributed task. The expected server render is used only for a
  post-delivery assertion; no bundle is copied into the model plan or initial request. This is actual client
  delivery/invocation evidence, not genuine model obedience, a new host bridge or completed Start/Resume.
  Both default and optional modern native modes pass that scenario. An additional fresh Codex setup uses
  ordinary native registration with no seeded client/pre-registered ID or flag on add/login and performs a
  permitted read. Built-in state/recovery and all remaining parent gates stay pending. Manual prompt files,
  copied workflows or skill installation remain unacceptable substitutes.
- **Not built:** Pause of a running agent (Stop was built later, #347; Pause was removed again, #985).
- **Not verified:** the resume path and changed-plan reanalysis of AC-1 (later work consuming changes), and the
  active-client adapter's scheduling/idle behaviour of AC-3 and AC-4. The native domain composition below exercises
  #153's inbox with sequential fresh client processes; it does not establish that adapter behaviour.

## Pinned real-client contract (#152 AC-4, 2026-10-09)

`./scripts/check_mcp_clients.sh` is an opt-in Docker check (not in `check_application.sh` or CI: it downloads
Claude Code at run time). It runs the real pinned clients, Codex `rust-v0.160.1` (checksummed release assets in the
`mcp-clients` image) and Claude Code 2.1.285 (`apps/runtime/src/install/pins.ts`, GPG-signed manifest), against the
test Flux instance with **no vendor account, key or spend**. Per client the test uses the client's own commands
(`codex mcp add/login/get/list`, `claude mcp add/login/list`), completes Flux's OAuth in Chromium as the person
(sign-in, the named connection choice and consent), then lets the client list and call tools:

- five personal connections of two owners: each owner has Codex and Claude Code; the first owner also has a second
  independent Codex connection for the same agent. Each has its own OAuth grant and selected projects;
- each client offers the same shared domain tool set (bootstrap, reads, task, decision, doc and
  conversation and co-work unit/request/inbox tools) and `flux_list_contexts` returns only that connection's projects;
- the first connection creates a task under an owner standing grant after `flux_bootstrap`; the bootstrap envelope the
  real client received carries the capability and playbook digest; the task is attributed to the connection's agent
  and the other four connections read it through `flux_list_work`;
- every connection creates, claims, quietly renews, checkpoints, reconnects and completes its own unit with a recorded outcome;
- Codex addresses a review to the other owner's Claude while Claude holds another task. Its inbox read and explicit
  `busy` / `after_step` deferral preserve that task's exact live lease and version. The third, unaddressed Codex
  connection sees no recipient inbox. At the boundary Claude records the observation and parks its busy unit before
  claiming the review. Two reviews resolve with native result evidence: findings on the original task version, then
  a fresh verdict after a native versioned task update. The old verdict becomes stale. Existing standing grants cover
  the fresh assessment. Command retries replay and a repeated intent creates no second request; counts and grant
  uses verify exactly two review requests and two verdicts;
- the peer owner revokes their Claude connection: its next tool call returns no project data while the other four keep working.

What is mocked: the models (a scripted local endpoint, `tests/app/support/client-model-mock.ts`, serving OpenAI
Responses and Anthropic Messages SSE) and the clients' vendor sign-in, which is never used. OAuth clients are
seeded rows used through each client's pre-registered client-id option; Client ID Metadata Document discovery
by the real clients is not exercised. A model does not choose the tools, so this does not show model obedience
or instruction loading (#160).

Historical findings recorded by the pre-#460 check (2026-10-09):

- Historical, before #460: Flux's MCP endpoint then spoke only protocol `2026-07-28`. The pinned Codex requested `2025-06-18` by default and failed the handshake (`-32022 Unsupported protocol version`); it worked only with Codex's under-development `mcp_2026_07_28` feature on (`codex --enable mcp_2026_07_28`). The #460 candidate (PR #467) admits `2025-06-18` beside `2026-07-28`; see the two-era section below.
  The [#460 research choice](../product/research/2026-10-10-codex-mcp-protocol-compatibility.md)
  proposes a bounded two-era architecture. Its [public admission contract](../product/mcp-protocol-compatibility.md) is accepted (PR #466, `ea2f13d2`). Built-in onboarding and the complete runtime gates remain pending.
- The pinned Codex runs MCP tool calls through its separate `codex-code-mode-host` release asset; the image pins it too.
- Claude Code's `mcp login` needs a terminal (the check gives it a pty) and prints the authorization URL as a
  terminal hyperlink.

Still open for #152/#160: integrated Start/Resume and project-orientation acceptance, model obedience to the trusted
playbook, an active client's safe-checkpoint scheduling and interruption behaviour, offline/idle adapter wake and
zero-idle-model-call evidence, and integrated acceptance. Sequential fresh native processes prove the domain effects
above, with real native transport/OAuth and scripted tool selection; they do not establish those remaining outcomes.

The [2026-10-18 native composition evidence](evidence/152-native-cowork/README.md) records the tested source heads,
both native/onboarding modes, affected API-era checks, initial failures and headless OAuth-store correction.

## Stop and questions (#347, F-026 S13 and S14)

The contract is [Stop and questions](https://github.com/ColdPhase/flux/blob/a82ee012d0dc0a33e9ab14925f8f400c96f31e60/docs/product/mcp-cowork.md#stop-and-questions--f-026-s13-and-s14). Migration `0065`
adds `agent_stops` and `agent_questions` (reversal: `migrations/reverse/0065_agent_stops_questions.down.sql`).

HTTP, all under `/api/v1`, `Idempotency-Key` accepted on the POSTs:

| Call | Who | Result |
| --- | --- | --- |
| `POST /projects/:projectId/agent-stops` `{ taskId, agentId }` | a project writer who is a manager, the agent's owner or the task's creator | `201 AgentStop`; `403 STOP_NOT_ALLOWED`; `409 AGENT_NOT_WORKING` (not held now, parked, or finished); `404` |
| `GET /projects/:projectId/agent-stops` | project readers | `{ projectId, stops }`, newest 20 |
| `GET /working-agents` | the signed-in person | their own agents working on a task now, in projects they can read (the sidebar card) |
| `GET /projects/:projectId/agent-questions` | project readers | `{ projectId, questions }`, newest 100, each with its options and answer |
| `POST /agent-questions/:questionId/answer` `{ optionIndex }` or `{ text }` | the person asked, while they can write in the project | `200 AgentQuestion`; the same answer again returns the stored one; `409 QUESTION_ANSWERED`; `403 QUESTION_NOT_FOR_YOU`; `400 QUESTION_ANSWER_SHAPE`/`QUESTION_OPTION` |

- A stop is one transaction: slots of the agent's connections (locked first, as claims lock them), then the task
  through the canonical update (`owners` without the agent, `in_progress` to `open`), then the agent's unfinished units set to
  `stopped`, then the `agent_stops` row and `project.agent_stopped.v1`.
- A person changing a task's Owner in Details (`PATCH /work/:id`, a human principal) away from an agent ends the hold the same way (#936,
  #985): the units of that agent's connections on the task become `stopped` and the agent's next call is told `COWORK_STOPPED`. The
  agent's connection slots are locked first, then the graph and the task, then the units, as a claim and a stop lock them. When a unit
  was ended, Stop's own record is kept (an `agent_stops` row and `project.agent_stopped.v1`), so "Stopped by Ada" reads the same
  whichever way the hold ended. Any project writer who may change the Owner may do this, which is more people than Stop allows
  (`STOP_NOT_ALLOWED`): the Owner field is theirs to change (AG-5). Changes that leave the Owner as it was, and an agent's own changes,
  leave the units alone.
- There is no Pause and Resume of an agent's work (#985): the route `POST /projects/:projectId/agent-pauses`, the `agent_pauses` table,
  `project.agent_paused.v1`, the `paused` field of `GET /working-agents`, the `pauses` of `GET /projects/:projectId/agent-stops` and the error
  code `COWORK_PAUSED` are removed. Stop is the one way a person ends an agent's work. A unit the agent itself releases
  with a checkpoint is still `paused`: that is the unit's state, not a person's pause.
- `GET /projects/:projectId/agents` (the project's connections with their state and last actions) is removed (#985): its one reader, the
  Hand-off dialog, was no longer shown (S12 has no hand-off window; the Owner field hands a task over), and it listed every connection of
  everyone who could read the space.
- The co-work tools answer a stopped unit with `COWORK_STOPPED` (claim, renew, release, complete, transfer, request
  admission and request claim/decline, child unit creation); the playbook names it.
- `flux_ask_question { conversationId, question, options, askUserId? }` posts the agent's message (the question, then the
  options as a numbered list) through the canonical conversation command, stores the options, and records
  `project.question_asked.v1`. A question notification goes to the person asked (default: the connection's owner) and to
  nobody else; an answer records `project.question_answered.v1` and posts the person's reply with a client message ID
  derived from the question, so it exists once.

## How the route builds its tools (#1144)

The route builds the tool definitions once per API process, when the first request of a kind arrives, and a request only gets its own
server (the SDK binds a server to one transport) with the tools it may use, bound to its verified claims. There are two kinds of
definitions: a local client's, and a personal run's (its change tools take a different input and description, and `flux_read_web` is
only a run's). `createFluxMcpTools` in `mcp-tools.ts` owns them, and `mcp-route.ts` creates it once per route, with the auth secret
as the search cursor key.

- **What is built once:** each tool's zod schema, its JSON Schema (`tool-schema.ts` converts it the first time the SDK asks and hands out
  the same frozen result after; zod still validates every call), the playbook's digest, the search cursor key, and the check that the
  registrations are exactly the tool list (`createMcpManifest`).
- **What a request does:** `new McpServer`, the playbook's resource and prompts for a client, and `AgentToolRegistry.bind`, which
  registers each tool the caller may use (all of them for a client, exactly the run's for a run) on that server. This still grows with the
  tools the caller may use, by one registration of an already built definition each (well under a microsecond), where it used to build
  every schema.
- **The rule for a tool:** a `register*` function in `agent-connection/` runs once, before any request exists, so it has no claims. A
  callback gets the request's as its second argument (`(input, { claims }) => …`), and everything per request (the principal, the run, the
  dispatch that records what the call touched, the executor made from them) comes from there. That is all the types enforce: a tool
  cannot read a request's principal or run where it is defined, because it is not given one. Nothing in the compiler or the lint stops a
  callback from keeping what it is handed in a variable of its `register*` function or of its module, which would hand one request's
  principal or run to the next. No tool does; review holds the rule, and `mcp-tool-catalog.test.ts` runs two principals, two runs and a
  client against the same definitions at once to catch a tool that does. A saved change's Approve (`assistant/changes.ts`) calls the same
  callbacks with the approval's claims.
- **A run with no tool here:** a run is bound only the tools it may use, and may have none that this server defines (a direct message's
  one tool, `flux_read_web`, while the operator has reading the web off). Its server still declares the `tools` capability, so its list is
  `[]`, not "Method not found" (#1155; the worker's `mcpToolHost`, which treated a failed list as a lost run, is no longer used by a run: the harness is the client now).

## Verification boundary

Docker integration covers two people, separate restricted projects and private
drafts, selected-project filtering, owner/agent grant loss, token expiry,
cross-project references, stale source, duplicate command and retry. A real
official Claude Code client must complete OAuth and call the tools against
the running self-hosted HTTPS instance before this path is documented as
supported. Provider plan usage and billing are observed only in the client's
account; Flux does not infer them from a successful tool call.

## Two-era candidate — #460

The [accepted PC-1–PC-5 contract](../product/mcp-protocol-compatibility.md) governs the
implementation candidate (PR #467). The production route now admits explicit legacy
`2025-06-18` and modern `2026-07-28` through the same verified bearer factory,
domain dispatch and delivery fences. Exact admission, version refusals (missing,
conflicting and modern-format claims), notification and batch/mixed-array refusals
are covered by real OAuth/HTTP tests in `app/tests/app/mcp-protocol.test.ts`.

Evidence: [dated author-run results](https://github.com/ColdPhase/flux/blob/b17ae9e357441e9a383eb275d1034e69ec50c98a/docs/development/evidence/460/results.json) are **recorded on an
earlier head, `2175d249`** (69 checks per era, 13 native checks per mode, two owners
and three independent connections). They are not regenerated for the current head.
On the current head `a281b9ed`, `scripts/check_mcp_clients.sh` passed on 2026-10-15:
72 maintained API/authority/extension tests in each era (`tests 72`, pass 72, for
`2026-07-28` and `2025-06-18`) and 21 native tests in each mode (default, and
`FLUX_TEST_CODEX_MODERN=1`), with pinned Codex and Claude Code and scripted models.
The native lanes do not record the negotiated protocol version per lane; the
legacy and modern paths are proven by the server-side wire tests. The foundation
unit suite (150 tests) also passes.

The Connect page shows the owner-private setup view (`ConnectionSetup.tsx`) for the
saved permissions. It states one of: Off, project access unavailable, authorization
needed, client session open (with its expiry), or authorization recorded. Each state
says how each client starts (Claude Code: Flux's Start work prompt; Codex: ask it to start
work on Flux, which reads Flux's playbook resource, 2026-10-17) and that no displayed fact
proves the client is online. The Connect guide also names the tested Codex (0.160.1) and
says that a client offering an MCP version Flux does not admit is refused with
"Unsupported protocol version" (API test `mcp-playbook`, wire tests `mcp-protocol`). Revoked connections stay in a "Revoked connections"
history on the page when no OAuth flow is in progress. Limits: the facts are
owner-private and derived from current records (an unexpired, unrevoked token and the
current binding generation); no native activation adapter is shipped
(`activation: 'pending'`), so the view never shows Start/Resume ready; the history
lists names and revocation only. Recovery is by reconsent or re-enrollment, not a
displayed live state. This candidate has no native launch bridge. Default/native resource delivery does not prove closed-client wake,
all platforms, resume/busy/restart/quiet-idle behavior or required cancellation
and progress. The legacy adapter refuses unsupported notifications; that is
not cancellation evidence. #460/#152/#160 remain open. Independent current-head
runtime evaluation, eligible approval and the normal protected merge gates are
required. Documentation PR #466 is merged (`ea2f13d2`, eligible approval 2026-10-11);
this candidate's merge still requires its own independent exact-head evaluation
and eligible approval; no self-approval or bypass.

## Where a suggestion appears (#661)

A suggestion made with `flux_create_proposal` is a "Needs you" item (`proposal:<id>`, a question from the
agent) for the person who connected the agent, while they can read the project and AI is allowed in its
workspace. The card shows the fact, the interpretation, the suggested action and the source with its
version. **Got it** and **Decline** only change that person's Inbox; the stored proposal stays attributable
in the project's `agent-proposals` list. A suggestion changes no project object by itself.
