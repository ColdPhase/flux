# Modules a space turns on, and plugins people or their AI build

**Status:** research memo, stage 0 of the platform plan ([#1537](https://github.com/ColdPhase/flux/issues/1537)), task
[#1571](https://github.com/ColdPhase/flux/issues/1571) (founder direction, Hubert, 2026-11-20: research only, no platform code). Written
2026-12-08 against `main` at `9aa364398`. **No decision is recorded here.** The recommendation needs the answers in
[Questions for the founder](#questions-for-the-founder) first, and an independent review before it goes to the founder. New input since the
issue was filed: on 2026-12-08 Hubert removed the map from Flux, "it comes later as a plugin or something"
([#1688](https://github.com/ColdPhase/flux/issues/1688)); its rows stay in the database. The memo uses the map as its first worked example
([section 6](#6-worked-example-the-map-as-a-returning-module)).

Every statement is labelled: **observed** (read or measured by me on 2026-12-08, in this repository or in a primary source's code or
documentation), **vendor claim** (a vendor's own words about itself), **search excerpt** (a page I could only see through a search
result's excerpt, so weaker than a page read), or **inference** (my reasoning). Web pages were read through a fetch tool that returns an
extract of the page, so a quoted sentence is from that extract. What I could not establish is listed under
[Gaps](#gaps-in-the-evidence). Nothing here is a product test or an interview.

## In short

- **One concept is enough: a module.** A module is what a space turns on. Wiki and Tasks are built-in modules; a CRM an agent wrote is an
  installed one. They share one contract and differ only in where they come from. "Plugin" stays an informal word for an installed module,
  so nobody has to learn two things (the direction of [F-038](../decisions.md), "a simpler Flux"). (inference)
- **Flux has no seam today, and the map proves it.** The map is 439 files that mention a sketch or a thought (230 source, 187 test, 22
  migrations), about 9,600 lines in files named for it, nine tables, 10 of the 52 MCP tools, and a value in at least six closed lists in the
  shared contracts (search kinds, object link kinds, live presentation kinds, live editing kinds, the space shell and the export schema)
  (observed, [section 2](#2-what-flux-has-today-observed-at-9aa364398)). Removing it is the cost of the missing seam; bringing it back as it
  is would cost as much again.
- **Comparable products split into three trust models** ([section 4](#4-how-comparable-products-do-it)): code in the host's own process
  and trust (Obsidian, Nextcloud PHP apps, Baserow, DeepSeek Harness), code in its own process or sandbox with declared permissions
  (Rocket.Chat on Deno, Directus sandboxed extensions, Notion Workers in microVMs, Nextcloud ExApps in containers, iframes for MCP Apps and
  Matrix widgets), and no foreign code at all, only data, API calls and host-rendered UI (Notion integrations, Linear and Slack apps, Slack
  Block Kit). Every product that runs foreign code unsandboxed says so itself and relies on review, signing and admin trust. None that I
  read publishes a measured security result for AI-written plugins; all claims about them are vendor claims.
- **A declarative module is enough for the "simple CRM an agent can generate" of the epic**, and not for the map
  ([sections 5 and 6](#5-declarative-modules-and-an-ai-built-crm-end-to-end)). A data schema, views composed from Flux's own components, tools
  for agents and search cover lists, boards, record pages, tools and roll-ups. Integrations such as mail sync are done by the person's agent
  calling the module's tools, which needs no plugin code. A canvas with live gestures, cursors, undo and Follow in a call is code, not
  declaration.
- **Recommendation: build the seam first, then declarative modules, and code modules only on evidence.** v0.3 builds one module contract
  behind which Wiki and Tasks register (tools, search, object links, export, view), a per-space module state, the dormant-data rule, a
  module-owned database schema with its own migration ledger, and the contract's public schema. The first installable modules (declarative,
  authored by an agent, approved by the company admin) follow in the same release train only if the seam lands cleanly. No third-party code
  runs inside Flux's server or web process at any stage. The map is not re-built now; it is the first candidate for the code stage.
- **Real data is the hard part.** A module's tables live in a PostgreSQL schema of their own with a forward-only ledger run by
  `./flux upgrade`; a module that a release cannot run is turned off with its data kept and a visible reason, never left half upgraded.
  Removing a module is an explicit second step that drops its schema, its search rows and its links, after an export is offered.
- **Cost (inference, same agent-day unit as the [harness memo](agent-harness-2026-11.md)):** stage 1 (the seam) 30 to 45, stage 2
  (declarative modules with the approval flow) 30 to 45, stage 3 (code modules) 60 or more and conditional.
- **Nine questions need the founder** ([list](#questions-for-the-founder)); the ones that change the build most are who installs, whether a
  space can switch Tasks and Wiki off, what "off" does to data, whether encrypted spaces get modules, and whether Flux promises the module
  contract for a fixed time.

## 1. Question, persona, uncertainty

**Question.** Should Flux let a space switch parts of itself on and off, and let people or their own AI add parts that Flux was not built
with, and if so in what order and under what trust?

**Personas and situations** (the epic's own, plus the operator):

1. A company admin whose team wants a lightweight CRM, a hiring tracker or an asset list inside the Flux they already use, without
   another tool and another set of accounts. They expect it to look and behave like the rest of Flux.
2. A member whose own agent (Claude Code, Codex or an API-key agent in Flux's runtime) can write that CRM in an afternoon. They expect to
   say what they want, see a proposal, and have the admin approve it.
3. The operator of a self-hosted instance on a 2 vCPU / 4 GB VPS, who must upgrade, back up and export it without secret knowledge
   (foundation 8.16) and cannot be asked to run a second platform next to Flux.
4. An agent in a space, which must see a module's tools only when the module is on there, under the same Ask me first and Undo rules as
   every other change ([AG-3](../assistant.md#ag-3--rights-ask-me-first-approvals-and-undo)).

**What would change the answer.** (a) Demand: if nobody asks for anything Flux does not ship before the core is "good and used"
(#1537's own timing risk), stage 1 alone still pays by making removals like #1688 cheap, and the rest waits. (b) Whether a declarative
module covers what people actually want; section 5 argues it does for CRM-class needs, but that is an argument, not a test. (c) Whether a
self-hostable sandbox for code exists that fits a 4 GB VPS without Docker Desktop restrictions; section 7 finds none that is both
strong and cheap. (d) The founder's appetite for a public contract that must keep working for years, which Flux does not have today
([EXT-D5](../extension-contracts.md#deferred-scope-record-for-249)).

## 2. What Flux has today (observed at `9aa364398`)

**Recorded positions** (the foundation is written in Polish; its quotes here are my translation). Foundation F7 and 8.13 promise "public extension contracts" and "an extension that does not rework the core on every
update", and ask research for "extension permissions and version compatibility"; 11.3 says "code delivered by an extension or run by an
agent needs a trust boundary matching its capabilities". The architecture's extension seam
([O-002](../application-architecture.md#agent-and-extension-seam)) lets extensions start as separately versioned HTTP or webhook consumers,
forbids direct database writes and a second owner of project truth, and says an in-process plugin API "requires a sandbox and trust decision
and a migration contract". [EXT-D5](../extension-contracts.md#deferred-scope-record-for-249) defers "in-process plugins and UI extension
slots" until a need that MCP and export cannot meet and an accepted sandbox decision exist. This memo is the research for that decision; it
changes none of these records.

**What a space is.** One company per Flux ([F-037](../decisions.md)); a space has people, its own AI switch (one row, on by default) and its
own encryption chosen at creation. A new space "starts with Conversation, Tasks, Map and Wiki" (F-037); #1688 changes that to Conversation, Tasks and Wiki when it lands. There is no per-space switch for a view today; the only per-space switches are AI and encryption.

**Where the product is closed to a newcomer.** Each row is an observed place where adding one more kind of thing needs a change in shared
code, and for the rows marked SQL, a migration of a core table.

| Surface | Observed today | What a module would need |
| --- | --- | --- |
| Space frame | `SpaceShell` in `packages/contracts/src/views.ts` names its parts: `people`, `sketches`, `docs`, `workSummary`, `pins`; the web router lists the views | An open list of views a module contributes, read once per screen (#1109) |
| Search | `SearchKind` is a closed union; `SEARCH_SOURCES: Record<SearchKind, SearchSource>` (`core/src/search/sources.ts`); `search_documents.kind` is a SQL `CHECK` list (migration 0107: `... sketch, thought ...`) that `schema-in-use.test.ts` requires to equal the keys of `SEARCH_SOURCES` | A registered source with its own title, snippet, access and open target; an encrypted space's in-RAM index still applies (SQL) |
| Object links | `project_object_links.to_type` is a SQL `CHECK` list (`message, thought, material, work, decision, doc, sketch`); migration 0044 had to drop and re-add the constraint to remove "result" | An open link kind a module registers, without altering a core table (SQL) |
| Live presentation | `live_presentations.ref_type` is a SQL `CHECK` (`message, material, work, sketch`) | A presentable-kind registry so Show this and Follow can name a module's object (SQL) |
| Inbox | `NEEDS_YOU_KINDS` is five fixed kinds (`contracts/src/needs-you.ts`); the queue is computed from core rows | A module may contribute an item kind computed by its own reader under the same access rule, or an approval item for an admin |
| Live editing | `kind: 'wiki' \| 'map'` in `contracts/src/editing.ts`; map editing has its own authority, journal, undo and presence (`server/src/editing/map-*`) | A live editing kind a module registers, with the engine's recovery and fan-out |
| MCP tools | 52 `flux_*` tools in the pinned snapshot `tests/app/contracts/mcp-tools.json` (about 130 KB as pinned, about 80 KB as compact JSON); one registry per capability (`agent-connection/*-actions.ts`); each tool carries an operation class that Ask me first and Undo use | Per-run tool lists that include a module's tools only where it is on, generated from the manifest or registered by code, with the same operation classes |
| Export | `flux.project-export` with a closed JSON Schema ([EXT-2](../extension-contracts.md)); backup is a whole-database dump | An open `modules` section per module, and the module's schema inside the backup |
| Permissions | one choke point, `authorize` and `visibleFilter` in `core/src/access`; per-object rules for sketches (`sketch-access.ts`) | A module's rows belong to a space and use the space's rule; no second policy module |
| Schema | `public` only; `schema-in-use.test.ts` fails on any table or column the code does not name unless it is on `KEPT`; an upgraded database must equal a fresh one (rules 7 and 8 in [upgrade compatibility](../../development/upgrade-compatibility.md)) | A module-owned schema outside `public`, with its own ledger |
| Upgrade | forward-only, immutable released migrations, plain SQL, tested on v0.2.0 data and the newest release | Module migrations under the same rules, run by `./flux upgrade` |

**The map as a measured case** (observed, `git grep -l -E '[Ss]ketch|[Tt]hought' -- app` at `9aa364398`; "map" means sketches, thoughts
and links):

| Part | Size |
| --- | --- |
| Files that mention a sketch or a thought | 439: 230 source, 187 test, 22 migrations; by area web 91, db 50 (22 of them migrations), core 46, server 41, contracts 22 |
| Files named for the map (web `sketch/`, server `sketches/` and `editing/map-*`, core `sketches/` and `editing/map-*`, db repositories, contracts `sketch.ts`, `map-actions.ts`) | 46 files, about 9,600 lines |
| Tables | nine: `sketches`, `sketch_thoughts`, `sketch_links` and six `map_live_*` (heads, journal, object versions, undone, gestures, presence) |
| Sealing inventory | all nine tables are listed in `packages/db/src/sealed-columns.ts`, a hand-kept list of what an encrypted space seals |
| Rows in shared tables | task-to-thought links in `project_object_links`; `live_sessions.sketch_id`; `live_presentations.ref_type = 'sketch'`; `personal_runs.target_sketch_id` and the run kind `map_thought` (a SQL `CHECK` value); `search_documents` rows of kind `sketch` and `thought` |
| MCP tools | 10 of 52 (`flux_create_map`, `flux_list_maps`, `flux_get_map`, `flux_rename_map`, and the thought tools) |
| Dedicated tests | test files named for the map: 16 in `tests/app` (plus one AI-brief snapshot), 18 in `tests/ui` |

**Inference.** The map was built as part of the core, so it reaches into most of the shared lists above (not the Inbox). A module contract is the set of those lists
made open. The same reaches exist for Tasks (Inbox kinds, agent task rules AG-5 and AG-6, the board) and for the Wiki (live editing,
decision cards, search, export), which is why section 3 treats switching them off as a question and not a default.

**The conflict already visible in #1688.** Two founder directions meet here. [C-68](../decisions.md) (Hubert, 2026-11-19,
[#1552](https://github.com/ColdPhase/flux/issues/1552)), written as rule 8 of the [upgrade rules](../../development/upgrade-compatibility.md),
says a redesign removes its old tables, columns and check values "and their rows" in the same pull request, and
`app/tests/app/schema-in-use.test.ts` enforces it by failing on any table, column or function that the application's code no longer names.
#1688 (Hubert, 2026-12-08) keeps the nine tables and all rows on purpose, for a later plugin. The test's only way to keep something is its
`KEPT` list, "kept on purpose" with a reason per line (observed). So until a rule for dormant module data exists, every map table and
column that no remaining code names needs its own `KEPT` line (code that stays, such as the project export that #1688 keeps or the sealing
inventory, may still name some of them), and the same test ties the `search_documents.kind` `CHECK` to `SEARCH_SOURCES`, so taking
`sketch` and `thought` out of search also means deleting their search rows, which are derived and can be rebuilt (inference from the test's
code). That is the module question "what happens to a module's data when it is switched off" in miniature, and it is first answered by a
workaround.

## 3. The module contract: what a module gets from Flux

A module is declared in one manifest (id, version, the contract version it needs, title, icon from Flux's own set) and contributes only
through the items below. Flux, not the module, owns every item's enforcement. This table is the proposed contract (inference); the "Today"
column is observed.

| A module gets | Contract | Today |
| --- | --- | --- |
| **People and permissions** | A module's records belong to a space. Read and write follow the space's membership through the one `authorize` path; guests follow the guest rules. No per-record ACL in v0.3, no module-defined roles, no private-to-a-person scope (the map's My map is the only such case today and is gone). | `evaluateSketch` is a second, map-specific evaluator; the module contract removes the need for one |
| **Switch** | Company admin installs a module once for the Flux; a space admin turns it on per space in Space settings, off by default for installed modules. Built-ins keep today's default (on). State is one row per space and module. | Only the AI switch exists |
| **Events** | Every change a module makes emits a space event of a registered kind, so the stream, replay and the audience rule work as for any object. Outbound webhooks stay deferred (EXT-D1). | Events are internal and unversioned (EXT-D3) |
| **Inbox and notifications** | A module may raise a notification for a person under the existing reasons (mention, question, assigned), and may register an item kind that its own reader computes under the access rule. It cannot push to anyone outside the space. | Closed kinds |
| **Search** | A module registers sources: which table and fields are searched, how a hit is titled and opened. Results respect the space access and, in an encrypted space, the in-RAM index. | Closed `SearchKind` |
| **Links** | A module registers its object kinds so tasks, wiki pages and messages can link to them, and may link out to Flux objects. Links live in a module-aware link table, not a `CHECK` list. | SQL `CHECK` lists |
| **AI tools (MCP)** | A module's tools join `tools/list` only in spaces where it is on, are classed by operation (read, create, update, delete) so Ask me first and Undo apply, take `clientCommandId` and `expectedVersion` like every write tool ([EXT-1](../extension-contracts.md)), and are capped: at most 6 tools and 600 characters of brief per module, because every tool definition is sent on every turn (inference; the cap is a default for the founder to change). | One fixed list, snapshot-pinned |
| **Live and calls** | Opt-in kinds: a module may register a live editing kind and a presentable kind. Without them it has no Show this or Follow; it cannot reach the call's media. | Wiki and map only |
| **Encryption** | An encrypted space gets only modules that declare, and are tested for, sealing every content column, file and search row into the space's key inventory ([F-030](../encrypted-workspaces.md)); in v0.3 that is Wiki and Tasks and nothing installed, the same single rule as "an encrypted space never has AI". | Sealing inventory is hand-kept |
| **Export and backup** | The module's schema is inside the backup; the project export gets a `modules.<id>` section whose JSON Schema the module ships; removal offers an export first. | Closed export schema |
| **Upgrade** | Forward-only module migrations plus a `requires.flux` range and a contract version; see [section 8](#8-real-data-and-upgrades). | Core only |
| **UI** | Views composed from Flux components only (list, board, record page, count tiles, form), at the design system's tokens; a code module's own UI is a separate, later tier. | Hand-built per view |

**What happens to a module's data when it is switched off** (the part #1571 asks for):

1. **Off in a space** hides the view and tab, removes the module's tools from the space's agents, stops creating, keeps every row, keeps
   search results out, and keeps the rows in the export. Turning it on again shows everything as it was. One sentence for the person:
   "Switched off. Nothing is deleted."
2. **Off for the company** (admin turns the module off or a release cannot run it) is the same, everywhere.
3. **Remove** is a separate admin action, irreversible, that offers the export first, then drops the module's schema, search rows, links
   and tool registrations in one transaction, so nothing of it remains (the epic's "uninstall that leaves no data behind"). Outline's
   plugins carry an `Uninstall` hook for the same reason (observed in `server/utils/PluginManager.ts`).
4. **Dormant data** is what remains when a module's code is gone but its schema is kept (the map today). The operator sees it in
   `./flux modules` with sizes, and it is the only case where rows exist without a module able to read them.

**Wiki and Tasks as built-in modules.** They would register through the same contract (tools, search source, link kinds, export section,
view) so that the contract is proven on real, large modules; that is the stage 1 work. Whether a space may switch them off is a founder
question: Tasks feed the Inbox ("blocked", "task"), agents' work (AG-5, AG-6) and the board's numbers; the Wiki carries decision cards and
live editing. Switching them off is mechanically the same as for any module (rule 1 above) but changes what an agent may be asked to do in
that space, and F-038 asks for a simpler Flux, not more choices.

## 4. How comparable products do it

Sources read on 2026-12-08 unless noted; each product's link is in [Sources](#sources). Product versions and dates are given where the
source gave them. "Isolation" means what the source says about where third-party code runs.

### 4.1 Packaging, trust and isolation

| Product | Packaging and contract | Where code runs, isolation | Permissions | Review and distribution |
| --- | --- | --- | --- | --- |
| **DeepSeek Harness (Cordis)**, MIT, created 2026-08-13, latest tag `dsh-v0.2.3-alpha.4` (2026-12-05), commit `da0d984` (observed) | Plugin = a function or `Service` with optional `inject` and `apply(ctx)`; a context is a registry of services; typed events with five dispatch modes; every registration is a reversible effect (`docs/cordis-primer.md`). Distributed as a bundle: an npm package with a `dsh` field, stacked in a profile with a patch file | Same process as the harness. Dynamic definitions' host halves run in a `node:vm` realm bounded only for synchronous time (`vmTimeoutMs`, 5000 ms), which the host-runner README calls a "cooperative trust stance"; Node's own documentation says `node:vm` "is not a security mechanism" (observed). `SAFETY.md`: "has not undergone a security audit and must not be treated as secure or production-ready"; it "can execute model-generated code and commands, load third-party plugins" | The `plugin_manager` tool needs danger-full-access permission or approval per call; installation "can execute allowed build scripts" and each script needs the user's explicit approval; `engines.dsh` is checked and a mismatch is blocked unless the user grants an exemption for that exact `package@version` and runtime version (observed) | No store. A plugin index is a JSON file anyone can host; "Indexes are third-party content... DSH checks the file format but not those claims" (observed) |
| **Mattermost**, server plugin plus web app bundle | `plugin.json` manifest: `id`, `version`, `min_server_version`, per-platform `server.executables`, `webapp.bundle_path`, `settings_schema` (observed) | Server plugins are "subprocesses invoked by the server that communicate with Mattermost using remote procedure calls"; the page says nothing on what the process can reach or on crash handling (observed, gap) | None declared in the manifest; the admin console holds settings. `RequirePluginSignature` default false, on = no uploads; Marketplace plugins are always signature-checked at download (observed) | Marketplace with signing. A search excerpt of an advisory (GHSA-gq3r-5833-5532) describes a path traversal that let a restricted admin install unauthorized plugins, bypassing signature enforcement: the install path is itself a privilege boundary. The Apps framework, a webhook-based model, is "deprecated for new installs" (docs) and unsupported from v10 (forum notice, search excerpt) |
| **Rocket.Chat Apps-Engine** | `app.json` manifest with a `permissions` list; zip package (observed) | A Deno subprocess since PR #665, merged 2024-06-13 into `alpha`, replacing the VM2 sandbox "discontinued due to vulnerabilities" (observed). Reports of Deno-runtime failures on 8.4.x on a user forum (search excerpt) | Each Apps-Engine feature maps to a permission (`message.read`, `room.write`, `networking`, `scheduler`, `ui.interact` ...); an undeclared feature is blocked; the installer reviews the permissions for a Marketplace or zip install and may deny (observed). Declaring a list replaces the defaults | Marketplace; zip upload by an admin |
| **Nextcloud**, PHP apps | `appinfo/info.xml`; migrations in `lib/Migration` (pre-schema, schema, post-schema), run by the updater; "you shouldn't modify an existing migration"; `occ migrations:preview` (observed) | In the server's PHP process; the signing page says nothing about sandboxing (observed absence). Signing: per-app certificate chained to a Nextcloud root, `signature.json` with SHA-512 of every file; core integrity failures warn but do not stop the server (observed) | None beyond what the server process has | App store; signing required for Featured apps |
| **Nextcloud**, ExApps (AppAPI) | An ExApp is "a microservice": a Docker image named in `info.xml`, any language; its front end is a Vue app loaded for a top-menu entry through the AppAPI proxy; a Docker volume `nc_app_<id>_data` holds its storage (observed) | A container the deployment daemon manages; what the container can reach is not on the pages I read (gap) | Not on the pages read (gap) | Same store |
| **Obsidian** community plugins | JS bundle, manifest with a minimum app version | In the app, with the app's access: "Obsidian cannot reliably restrict plugins to specific permissions or access levels"; Restricted Mode is on by default and ignores installed plugins (observed) | None | "Obsidian automatically scans every plugin version for security vulnerabilities, code quality issues, and malware"; manual review for popular, featured and flagged plugins; a safety scorecard on each page (observed). The guidelines are recommendations (observed) |
| **Outline** | `plugins/<id>/plugin.json` (`id`, `name`, `priority`, `description`) with `server`, `client`, `shared` folders; hooks for `API`, `AuthProvider`, `Processor`, `SearchProvider`, `Task`, `UnfurlProvider`, `Uninstall` and others (observed in the repository) | First-party, compiled into the product; I found no documented third-party installation | Not applicable | In-repository review |
| **AFFiNE** and **BlockSuite** | BlockSuite composes editors from block specs, widgets and "fragments" (observed docs); the AFFiNE repository has no plugin package among `packages/frontend` and `packages/common` (observed listing, 2026-12-08); third-party pages say the plugin system is "under heavy development" (search excerpt, weak) | Composition of block specs; whether that happens at build or at run time, and any sandbox, are not stated | n/a | n/a |
| **AppFlowy** | Official plugins are Flutter editor add-ons (code block, link preview, video block); a "dynamic plugin" document is a work-in-progress proposal about over-the-air updates (search excerpt, weak) | In the app | n/a | n/a |
| **Directus**, extensions | App extensions (interfaces, displays, layouts, panels, **modules**, which "are top-level areas of the Data Studio", themes) and API extensions (hooks, endpoints, operations); extensions "run within the same environment as the main application" (observed) | Sandboxed extensions run in isolates with only JavaScript built-ins; they must request internal and external permissions that the project grants; `MARKETPLACE_TRUST` is `sandbox` by default, so unsandboxed API extensions are not installable from the Marketplace unless the operator sets `all`; the marketplace and sandbox SDK are beta (search excerpt of the docs; the page itself returned 404, so not fully read) | Declared and granted per project (as above) | Marketplace |
| **Baserow** | A Python module pip-installed into the backend plus a Vue front end; can add field types, view types and formula functions; the boilerplate is marked outdated and "compatible with 2.0.6 and lower", and the docs say the structure "might change" (search excerpt) | In the application's process | none | Not covered |
| **Notion**, integrations | Four credential kinds (personal token, internal connection, OAuth integration, public integration); capabilities per connection; content access by sharing pages or databases with it ("permission to update pages does not grant access to every page"); webhooks; public listing "subject to review" (observed) | Outside Notion: calls the API | Capabilities plus per-page sharing | Optional Marketplace |
| **Notion Workers**, public beta since 2026-05-13 (Business and Enterprise) | A single TypeScript file exporting a `Worker`; `ntn workers deploy`; capabilities: syncs (default every 30 minutes), tools that Custom Agents call, webhooks (observed) | "A sandboxed Node.js environment" (observed). Vercel's case study, a partner's claim: an ephemeral Firecracker microVM per execution with its own kernel, secrets injected by a proxy so they "never enter the execution environment", egress policy changeable at runtime; no benchmarks or audit (vendor claim) | Secrets as environment variables set by CLI, OAuth for third parties; a tool without a read-only hint is treated as a write tool and the Custom Agent asks the user before running it (search excerpt of the tools guide) | Human review of agent actions is the stated starting point; no marketplace for Workers read |
| **Slack** | Manifest-defined features and scopes; Block Kit is JSON: blocks, block elements and composition objects, up to 50 blocks in a message and 100 in a modal or App Home (observed). CLI scaffolds agents with Claude Agent SDK, OpenAI Agents SDK and Pydantic AI starters (observed) | Outside Slack; Slack renders the blocks, the app cannot style them (the page does not say so; inference from the JSON-only model) | Scopes; admins approve apps, and "MCP connections go through the standard Slack app approval process, so admins stay in control" (observed) | Marketplace review criteria not read (gap) |
| **Linear** | OAuth with `actor=app` installs an app user; scopes `app:assignable` and `app:mentionable`; agent sessions arrive by webhook; assigning sets the agent as `delegate`, not the assignee, "so humans maintain ownership while agents act on their behalf" (observed) | Outside Linear | "The team access available to your app can be changed or revoked at any time by workspace admins"; agents "do not count as billable users" (observed) | Directory submission to distribute |
| **Matrix** | Application services: a registration file in the homeserver's config; registration over HTTP "was removed as it was seen as a security risk. A compromised application service could re-register for a global `*` regex and sniff all traffic on the homeserver"; exclusive namespaces; transactions with ids and retry backoff (observed, spec v1.19). Widgets: iframes talking through a Widget API that is "not yet in the Matrix spec" (observed) | Appservices run outside; widgets in iframes | "The homeserver needs to give the application service full control over its namespace, both for users and for room aliases", and it uses "a more powerful version of the client-server API" (observed): with its token it can act as any user in its namespaces | Admin edits config |
| **MCP Apps** (first official MCP extension, announced 2026-01-26, search excerpt) | A tool carries `_meta.ui.resourceUri` to a `ui://` HTML resource; the host renders it in a sandboxed iframe; JSON-RPC over `postMessage`; `_meta.ui.csp` and `permissions` ask for more; the host controls which tools the app may call (observed docs) | Host-controlled sandboxed iframe: no parent DOM, cookies or storage; supported by Claude, Claude Desktop, VS Code Copilot, Microsoft 365 Copilot, Goose, Postman (observed) | Declared CSP and permissions; the host decides | Per host |
| **Airtable Omni** | An agent that builds tables, interfaces and automations from a description (vendor claim); AI-generated custom elements left beta on 2026-04-14 (community announcement, search excerpt) | The result is the platform's own objects and components, "fully auditable" and using the requester's permissions (vendor claim) | The requester's | Not stated |

### 4.2 UI slots, data and upgrades

| Product | UI slots | Data storage | Upgrades and removal |
| --- | --- | --- | --- |
| DeepSeek Harness | Browser client plugins mounted by the host; a "personalized pages" Creator places a page in one of three placements chosen by the user | Plugin-owned; sessions are the host's log | `engines.dsh` range plus per-version exemptions; README: "there will be compatibility-breaking changes"; Undo uninstalls and keeps the files, Restore reinstalls |
| Mattermost | Channel header, sidebars, main menu, custom post types, a root component; plugin REST endpoints through `ServeHTTP` | RPC data API, and a property system for "typed data on existing objects without managing your own tables" | `min_server_version`; no data rules on the pages read |
| Rocket.Chat | Slash commands, UI Kit surfaces, endpoints, settings, scheduler | Persistence API keyed by associations (not read in this pass, gap) | Not read |
| Nextcloud | Top menu, files actions, settings | The app's own tables created by migrations | Forward-only migrations; what happens to tables on removal is not on the pages read |
| Obsidian | Commands, ribbon, views, status bar | Vault files and the plugin's own data file (not read in this pass) | `minAppVersion`; no data rules |
| Directus | **Modules** as top-level areas of the app, plus panels, interfaces, layouts | Collections the extension uses through the host's services | npm packages; sandbox beta |
| Notion | None on the integration pages read; Workers sync into Notion databases, so data is the host's | Notion databases | Beta |
| Slack, Linear | Block Kit surfaces, App Home; Linear shows the app user in mention and filter menus | The host's objects; the app keeps its own | Admin revokes |
| MCP Apps | An iframe inside the conversation | The MCP server's | Per server |

### 4.3 What the comparison says (findings)

1. **Foreign code is either trusted or isolated, and the isolated cases I found are recent and declare permissions.** Rocket.Chat left
   VM2 for Deno because VM2 was "discontinued due to vulnerabilities"; Directus gates unsandboxed code behind an operator setting; Notion
   runs Workers in microVMs (a partner's claim). Obsidian, DeepSeek Harness and
   Mattermost state their position plainly: no reliable restriction, review and trust instead. (observed, vendor claim where marked)
2. **`node:vm` is not an option for AI-written code.** Node's documentation says so in one line; DeepSeek's own host-runner uses it only for
   dynamic definitions with a synchronous time limit and says the toolset is cooperative. Flux must not run module code in its API or worker
   process. (observed, then inference)
3. **The one-look products are the declarative ones.** Slack's Block Kit and Notion's databases give the host the UI, so a foreign app never
   looks foreign; iframe approaches (MCP Apps, Matrix widgets) give isolation with a foreign look. Flux's rule of one look for one element
   points to host-rendered views for the common case and an iframe only where a canvas is unavoidable. (inference)
4. **Contracts do not survive their first years unchanged.** The Mattermost Apps framework is deprecated; the Baserow boilerplate is outdated
   within releases; DeepSeek warns of breaking changes; Notion Workers are in beta; AFFiNE's plugin system is "under development". What
   lasted are host-owned things: Nextcloud's forward-only migrations, Notion's databases, Block Kit's JSON. A manifest that Flux interprets can
   be migrated by Flux; plugin code cannot. (observed, then inference)
5. **Host-owned data makes upgrade, export and removal the host's job.** Mattermost's property system, Notion's synced databases and
   Directus collections all keep module data in structures the host understands; Matrix's appservice and Nextcloud's ExApp volumes keep
   it outside. The first is what lets `./flux upgrade`, backup and "remove leaves nothing" work. (inference)
6. **Install is the privilege boundary.** Mattermost's advisory about unauthorized plugin installs, DeepSeek's approval for `plugin_manager`,
   Matrix's config-only registration and Slack's admin approval for MCP connections all put one human decision at the install step, and
   several made install-time review a product screen (Rocket.Chat's permission prompt, Linear's revocable access). With no marketplace, the
   owner's approval is Flux's only review (observed for each, inference for Flux).
7. **AI-built plugins are built by the user's own agent and approved by a human, and nobody reports an outcome.** Notion and Slack point
   coding agents at their CLIs; DeepSeek's Creator shows a card, runs a background builder after a click, validates only the package identity
   and an insert-only patch, and says the teardown rules "are model obligations, not static package checks"; Airtable builds platform objects
   rather than code. No source I read reports a measured rate of insecure or broken AI-written plugins (gap). Whatever Flux promises must hold
   without trusting the model's output, which favours a manifest that Flux validates over code. (observed, then inference)
8. **Agents already are the integration layer.** Linear adds agents as app users and Notion has External Agents in private beta; Flux's agents already read and write
   through `flux_*` tools under the owner's rights ([AG-3](../assistant.md#ag-3--rights-ask-me-first-approvals-and-undo)). An integration
   that would be a plugin elsewhere (mail sync, calendar, CSV import) is, in Flux, an agent calling a module's tools. (inference)

### 4.4 DeepSeek Harness and Cordis, read for the questions in #1537

The epic says secondary sources disagree on how far self-modification goes, so I read the repository directly (commit `da0d984`,
2026-12-05, files `README.md`, `SAFETY.md`, `docs/architecture.md`, `docs/cordis-primer.md`, `docs/tool-catalog.md`, the README of
`packages/extensions/cordis-host-runner`, `.../tool-cordis`, `.../creation-recommendations`, `packages/boot/plugin-manager` and
`docs/user/guide/plugin-market.md`).

- **What it is** (observed): an agent harness whose parts (model adapter, tool registry, session log, agent loop) are all plugins on the
  Cordis framework ("There is no privileged core to patch"). A running harness is a plugin tree composed at boot from a profile's ordered
  bundles and a user patch file. MIT, developer preview.
- **How an agent writes and loads a plugin** (observed). There is no model tool that evaluates new code: the host-runner README says "no
  model tool creates dynamic definitions". The agent can inspect runtime APIs with one read-only tool, `cordis_inspect` (the only `cordis_*`
  tool in the catalog at this commit). The shipped "Creator" path works through a card: the main agent offers a creation card at the end of a
  turn; the user chooses where the page goes and clicks Create; a background Creator subagent writes a package under
  `.dsh-created-plugins/<id>`; the host validates the package identity and an insert-only YAML or JSON patch (only the new package's rows;
  custom YAML tags, aliases and includes are rejected; each row must resolve to a built entry), copies it to the profile and installs it
  through the plugin manager. The Creator inherits the session's sandbox mode and is refused in a read-only session. Undo uninstalls and
  keeps the files; Restore revalidates and reinstalls.
- **What it does not do** (observed): it does not isolate the plugin once installed. Installed bundles mount in the harness process with its
  privileges. Its own safety page says sandboxing and approvals "can reduce risk, but do not guarantee isolation".
- **What transfers to Flux** (inference): the proposal-then-human-click shape (Flux's own rule that a proposal and an accepted change mean
  different things, foundation 11.3), Undo that keeps the work so a mistake costs nothing, the insert-only validated patch as the only thing
  the model's output may be, a version-range check with a visible refusal, and a read-only inspection tool before writing. What does not
  transfer: running the result in the host's own process.
- **Condition to recheck**: the project is at `0.2.3-alpha.4` and says its compatibility will break; reread its sandbox statement before
  quoting it in any promise.

## 5. Declarative modules and an AI-built CRM, end to end

**Claim to test** (#1571): a data schema, views composed from Flux components and MCP tools are enough for a CRM an agent can generate.

**The manifest an agent would write** (a sketch, not a schema; names are illustrative):

```json
{
  "module": "crm", "version": "1.0.0", "contract": 1, "requires": { "flux": ">=0.3 <0.4" },
  "title": "CRM", "icon": "briefcase",
  "tables": {
    "account": { "fields": {
      "name": { "type": "text", "required": true, "search": true },
      "status": { "type": "choice", "options": ["lead", "customer", "churned"], "default": "lead" },
      "owner": { "type": "person" }, "site": { "type": "url" } } },
    "contact": { "fields": {
      "name": { "type": "text", "required": true, "search": true }, "email": { "type": "email" },
      "account": { "type": "ref", "to": "account" } } },
    "deal": { "fields": {
      "title": { "type": "text", "required": true, "search": true },
      "account": { "type": "ref", "to": "account" },
      "stage": { "type": "choice", "options": ["new", "talking", "offer", "won", "lost"], "default": "new" },
      "value": { "type": "money" }, "close": { "type": "date" },
      "next": { "type": "link", "kinds": ["task"] } } },
    "activity": { "fields": {
      "account": { "type": "ref", "to": "account" }, "note": { "type": "text" }, "at": { "type": "datetime" } } }
  },
  "views": [
    { "id": "pipeline", "kind": "board", "table": "deal", "groupBy": "stage", "card": ["title", "account", "value"], "total": { "sum": "value" } },
    { "id": "accounts", "kind": "list", "table": "account", "columns": ["name", "status", "owner"], "sort": "name" },
    { "id": "account", "kind": "record", "table": "account",
      "sections": [{ "related": "contact" }, { "related": "deal" }, { "timeline": "activity" }, { "links": ["task", "doc", "message"] }] }
  ],
  "tools": [
    { "name": "crm_add_contact", "does": "create", "table": "contact" },
    { "name": "crm_move_deal", "does": "update", "table": "deal", "fields": ["stage"] },
    { "name": "crm_log_activity", "does": "create", "table": "activity" },
    { "name": "crm_find", "does": "query", "tables": ["account", "contact", "deal"] }
  ],
  "brief": "CRM of this space: accounts, contacts, deals by stage, and a timeline of activity. Use the crm_* tools.",
  "permissions": { "linksTo": ["task", "doc", "message"], "notifies": false, "network": false }
}
```

**The walk, one step at a time** (inference; it is the acceptance test for stage 2):

1. **Ask.** A member tells their agent "build us a simple CRM in Flux". The agent (Flux's own runtime, or Claude Code or Codex over MCP) reads
   the module contract through an inspection tool and the playbook section, writes the manifest in its scratch and calls
   `flux_validate_module`. Flux answers with every violation in plain words (unknown field type, a tool name that is taken, a description
   over the cap).
2. **Propose.** The agent calls `flux_propose_module`. Nothing is installed. The company admin gets an approval item in the Inbox ("Needs
   you"): what it is, who and which agent built it, the tables and fields, the views, each tool with its full description and operation
   class, and the declared permissions. On a new version, the item shows the diff.
3. **Approve.** The admin approves. Flux creates the module's schema from the manifest, registers its views, search source, link kinds and
   tools, and records provenance (author, agent, model, date, the manifest's digest). Declining or ignoring it changes nothing. Approval is
   Undo-able until the first record is written.
4. **Turn on.** A space admin turns it on in Space settings. The space shows a CRM tab in the view switch, in the same style as Tasks and
   Wiki; the phone shows it in the same menu.
5. **Use.** People add accounts and deals in the views. The agent in that space sees four `crm_*` tools (and no others), and its writes wait
   under Ask me first and show Undo, exactly like a task change.
6. **Connect.** A deal's `next` links to a Flux task; a message can cite an account; search finds accounts, contacts and deals the person
   may see; the Inbox shows "Needs you" only for what Flux already knows (a mention, an assigned task).
7. **Integrate.** Mail sync is not a module feature. The member's agent reads the mail it is allowed to read through its own connector and
   calls `crm_log_activity`. A weekly "stale deals" nudge is an agent schedule ([AG-9](../assistant.md#ag-9--schedules)) that calls `crm_find`.
8. **Change.** A month later the agent proposes version 1.1 that adds a `source` field. The migration is computed by Flux from the two
   manifests (add a field with a default), shown in the approval item with the row count it touches, and applied by the same path as a
   release's migrations.
9. **Leave.** The admin exports it ("modules.crm" in the project export), turns it off, and later removes it. Remove drops the schema, the
   search rows, the links and the tools; nothing of it is left in the database.

**Is it enough?**

| What a CRM-class module needs | Declarative? |
| --- | --- |
| Lists, a board by stage, a record page with related rows and a timeline | Yes: four view kinds (list, board, record, count tiles) cover it |
| Roll-ups: sum of deal value per stage, count per account | Yes, as a closed set of aggregates (count, sum, min, max) in a view |
| Links to tasks, wiki pages and messages | Yes, through the contract's link registry |
| Agent tools and search | Yes, generated from the manifest |
| Custom fields and stages over time | Yes, as a new manifest version with a computed migration |
| Import from CSV | Yes, as a bulk-create tool the agent calls from a file in its scratch |
| Email, calendar and chat sync | Not as a module; the user's agent does it through the tools |
| Reminders and follow-ups | Not as a module; agent schedules |
| A funnel chart | Partly: a `chart` view kind (count or sum by group) would be one more host-rendered kind, to be added when asked |
| Per-record permissions, public forms, outbound webhooks | No: space-level access only; webhooks are EXT-D1 |
| A canvas, a rich editor, a call surface | No: that is the code tier |

The list shows where the line falls: **everything whose shape is rows, groups, links and text is declarative; anything that is a
live, spatial or media surface is code.** That matches Directus (which separates data-shaped interfaces from modules) and Notion (databases
are the host's; Workers are code). (inference)

**Why not a plain "views are HTML" plugin?** Because it forfeits the one look, the phone behaviour, the accessibility work and the
host's ability to upgrade or remove the module without reading its code. MCP Apps shows the cost-benefit: it gives isolation and a foreign
look, which is right for an external tool inside a conversation and wrong for a space's own tab.

## 6. Worked example: the map as a returning module

The map is the first module that returns, and the hardest. The table asks, for each thing a returning module needs, what the map has today
(observed at `9aa364398`, before #1688 lands), what the contract has to offer, and whether a manifest can carry it.

| A module needs | The map today | What the contract must offer | Declarative? |
| --- | --- | --- | --- |
| **Its own view tab** | A space view `Map`, My map in the sidebar and phone menus, a Create tab "Thought", a Linked thoughts list in the task panel | A view slot in the space header and phone menu; a Create entry; a slot in a task's panel for "linked objects" | Tab and Create entry yes; the canvas no |
| **Data tables or a store** | Nine tables; three are the content (`sketches`, `sketch_thoughts`, `sketch_links`), six are the live journal | A module-owned schema, with the live journal as part of it | Content tables yes; the journal is engine state |
| **Live editing** | A separate authority, controller, undo stack, journal and gesture lease for the map (`server/src/editing/map-*` and `native-map-journal`, about 950 lines), its own presence table and cursor labels | A live editing kind with the engine's transport, recovery, per-object journal, undo and presence; the module supplies the document type and its merge rules | No: a document type is code |
| **Agent tools** | 10 tools (`flux_create_map`, `flux_add_thought`, `flux_link_thoughts`, `flux_move_thoughts` ...), one executor that records post-state for retries | Tool registration with operation classes, per-space lists and the playbook text; 10 tools are above the proposed cap of 6 per module (section 3), so a returning map merges some | Simple create, update, query tools yes; "move thoughts" with positions is a typed shape the manifest can express, but the map's collision and layout rules are not |
| **Show this and Follow in calls** | `live_presentations.ref_type = 'sketch'`; map cursors and presence in a call | A presentable-kind registry; a view-state contract for Follow (what a follower reproduces) | No: Follow of a pan and zoom is the module's own state |
| **Search** | Thought and map search adapters; `SearchKind` has `sketch` and `thought` | A search source | Yes |
| **Export** | Maps and thoughts are in the project export schema | A `modules.map` section with a JSON Schema | Yes |
| **Permissions** | A per-map scope (private, project, direct message) and `evaluateSketch` | The space's rule; no private scope in v0.3 | Yes, if "My map" stays gone |
| **Links to other things** | Task to thought links in `project_object_links`; a thought's "Make a task" | A link registry and a "make a task from this" action that a module may expose | Yes |
| **Upgrade** | Core migrations (22 of them mention sketches or thoughts) | The module's own forward-only ledger, starting with a baseline that adopts the nine tables and their data | Needs a baseline migration written by hand |
| **Removal and dormancy** | After #1688: no code, rows kept, tables to be listed in `KEPT` | Dormant data rule: listed, sized, exported, not deleted until the admin removes it; adopted by the module when it returns | Yes |
| **Encryption** | The map's columns are in the sealing inventory ([F-030](../encrypted-workspaces.md)); the map journals are sealed | A module declares its sealed columns, or the space refuses the module | Declared, tested by hand |
| **Phone** | A map on a phone was the source of #1631, #1632, #1639, #1640 (all closed by #1688) | A phone layout of the module, designed once | No: canvas gestures on a phone are the cost that closed those issues |

**What this says.** Of thirteen needs, eight are met by a declarative manifest plus the contract (tab, content tables, search, export,
permissions, links, removal, upgrade baseline by hand), and the five that make the map a map (live document, Follow and presentation, move
and layout tools, encryption sealing, phone canvas) are code or hand work. So the map returns either **as a first-party module** whose code ships with
Flux and is off by default (the cheapest honest way: the code reviewed like Flux's own, no sandbox needed) or **as a stage 3 code module**
in a sandbox, with its UI in an isolated iframe and its server logic in a container. The second costs a bridge for live editing, cursors and
Follow across an iframe, which is more than the map ever cost inside the core. (inference)

**What the map teaches the contract.**

1. The contract's first proof should be Wiki and Tasks, not the map. They are used daily; the map is gone from the product.
2. The seam shows its value even if no module is ever installed: with it, #1688 would have been "turn the map off and list its tables as
   dormant" rather than a 439-file change.
3. The dormant-data rule is needed now: #1688 already leaves nine tables with no code. Written as one rule (section 3) it replaces a
   `KEPT` line per unnamed table and column with one mechanism.
4. "A returning module adopts existing tables" is a real requirement: a module's first migration may be a baseline over a schema that
   exists, not a `CREATE`.

## 7. Security of AI-written modules

**Threats, and what answers them** (inference from the sources and the foundation's rule that code from an extension needs a trust boundary
matching its capabilities):

| Threat | Declarative module (stage 2) | Code module (stage 3) |
| --- | --- | --- |
| The model writes something harmful or wrong | There is no code to run. The manifest is validated against the schema; the worst outcome is a bad table or view, removed by Undo or Remove | Code runs in a container with no database credentials, no Docker socket and no route to anything but Flux's module API and a declared egress list |
| A tool description tries to steer other agents (prompt injection through tool text) | Descriptions are capped in length, shown in full in the approval item, and carry the module's name in the tool name; the approval screen is where a human reads them | Same, plus the module cannot add tools after approval |
| Over-reach: a module reads or writes what it should not | A module's rows belong to a space and use `authorize`; it names the Flux object kinds it may link to; it cannot read other modules' tables or core tables | The module API checks the invoking person's rights on each call, never the module's own |
| Impersonation (the Matrix appservice problem) | A module has no identity of its own; writes are made by a person or by their agent under AG-3 | A module identity acts only as the module, with the invoking person's rights; it can never act as another user |
| Exfiltration | `network: false`; no outbound calls exist in a manifest | Egress denied by default, an allowlist declared in the manifest and enforced by a proxy, as the runtime's egress already does for the CLIs ([RT-4](../ai-modes.md#rt-4--network)) |
| Plaintext of encrypted spaces | An encrypted space accepts only modules that declare sealing, and in v0.3 only built-ins | Never available in an encrypted space |
| Resource exhaustion | Row, byte and view caps per module and per space; the registry has a global cap on tools | Memory, CPU and pid limits like [RT-3](../ai-modes.md#rt-3--isolation-and-capacity) |
| A hostile or sloppy update | A new version is a new approval with a diff; an update that adds a permission needs a second approval | Same, plus a content digest of the code |
| Supply chain | No dependencies; the manifest is JSON | Dependencies are bundled and listed in the approval; no install-time scripts |
| The install path is the attack | Install is by the company admin only, in the app, logged; no upload route for a non-admin | Same |
| Leftovers | Remove deletes the schema, rows, search, links, tools and registrations in one transaction | Plus the container and its volume |

**Sandbox options for a stage 3 code tier** (the only place a sandbox is needed):

| Option | What the sources say | Fit for a self-hosted Flux |
| --- | --- | --- |
| `node:vm` in Flux's process | Node: "not a security mechanism" (observed) | Rejected |
| V8 isolates in the Flux process (the Directus approach) | Isolates with only JavaScript built-ins and granted permissions (search excerpt) | Strong for small functions; a bug in the isolate library is a bug in Flux's own process; not for a live editor |
| Deno subprocess with permission flags (Rocket.Chat) | Declared app permissions map to Deno permissions; `--allow-all` turns the sandbox off; `--allow-run` is a known gap (search excerpt of Deno's docs) | Cheap; weaker than a container because the kernel is shared |
| A container per module, like the agent runtime | [RT-3](../ai-modes.md#rt-3--isolation-and-capacity) and [RT-4](../ai-modes.md#rt-4--network): read-only root, no new privileges, per-person ids, internal network, an egress proxy, memory and pid limits. Needs Linux Docker with Yama `ptrace_scope` at least 1 and is not supported on Docker Desktop; the runtime is off by default (RT-9). RT-3 also says no Flux service has a Docker or Podman API (observed) | The pattern already exists and is reviewed; the cost is that the runtime requirement moves from "AI needs it" to "code modules need it". Because Flux cannot start containers itself (RT-3), a code module's container is started by the operator on the host (a `./flux` step, like the runtime), or a new trust decision gives a service a Docker API, as Nextcloud's ExApp daemon does (inference) |
| A microVM per execution (Notion Workers on Firecracker) | A partner's claim of a kernel per execution and secrets injected by a proxy (vendor claim) | Strongest; needs KVM and a vendor-grade operations layer; unrealistic on a 4 GB VPS or a shared host |
| A sandboxed iframe for the UI (MCP Apps, Matrix widgets) | No parent DOM, cookies or storage; `postMessage` only (observed) | Right for a module's own canvas; every Flux service the canvas needs (live editing, presence, Follow) must cross a bridge |

**Recommended rules** (inference; each is a single rule, not a mode):

1. **No third-party code runs in Flux's API, worker or web process, at any stage.**
2. **Stage 2 modules are data.** What the model writes is a manifest Flux validates and interprets. There is nothing to sandbox.
3. **Stage 3 code runs only in the container pattern of the agent runtime**, with the module API as its only door and a declared egress
   allowlist, and only where the runtime is on. A Flux without the runtime has declarative modules only; it is one sentence, not a fallback.
4. **Install, update and permission growth need the company admin's approval screen**, which shows what the module is, who and which agent
   built it, its tools in full, and what changed. An agent can propose; it cannot install ([foundation 11.3](../FLUX-FOUNDATION.md), "a
   proposal and an accepted change have different meanings").
5. **No module in an encrypted space** until a module can prove sealing; one rule, the same as for AI.
6. **Provenance on every module and version** (author, agent, model, date, digest), shown in the module's page.
7. **A reviewing agent is not a reviewer.** Flux may offer a "check this manifest" tool, but the approval is human. No source I read shows
   that an AI review of AI-written plugins is reliable (gap).

## 8. Real data and upgrades

Since v0.2.1 installs hold real data, and the rule is that "an instance installed from any release from v0.2.0 on upgrades to any later
release" ([upgrade compatibility](../../development/upgrade-compatibility.md)).

- **Where a module's data lives.** Built-in modules keep their tables in `public`. An installed module's tables live in a PostgreSQL
  schema `m_<id>`, which `schema-in-use` and the "upgraded equals fresh" snapshot cover for core only. A module has its own ledger table
  (`flux_module_migrations`: module, version, applied at) so the core ledger is not mixed with modules.
- **Who runs the migrations.** `./flux upgrade` runs core migrations first, then each module's pending ones in version order, each in its
  own transaction, after the backup it already takes. A declarative module's migration is computed by Flux from its two manifests with a
  closed set of safe operations (add table, add field with a default, add a choice option, rename with an explicit `renamedFrom`); a drop
  is declared and archived first, never inferred. A code module ships plain SQL under the same rules as core's (immutable, forward-only,
  no application code).
- **Compatibility with Flux.** A manifest says `requires.flux` and a contract version. The check runs at install, at every `./flux upgrade`
  and at start. A module whose requirement is not met is **turned off with its data kept and the reason shown to the admin**, never half
  upgraded and never blocking the upgrade. DeepSeek (`engines.dsh`), Mattermost (`min_server_version`), Nextcloud (min and max versions) and
  Obsidian (`minAppVersion`) all gate on a version range (observed); only DeepSeek lets the user grant a per-version exemption, and Flux
  should not.
- **The module contract is a public surface with its own version**, separate from the internal API, which stays free to change in place
  (the repository's rule against compatibility shims). It would be [EXT-3](../extension-contracts.md) in the contract-test machinery: a
  manifest JSON Schema and the module API's snapshot pinned by `extension-contracts.test.ts`. Promising it for a fixed time (for example "a
  module built for contract N works on the next two minor releases") is a cost the founder must choose (question 8).
- **Tests.** The upgrade matrix gets a fixture module (a tiny declarative one) installed on v0.2.0, v0.2.1 and v0.2.2 data, upgraded to the
  new release, with row counts compared before and after, then removed; and a module whose requirement fails after the upgrade.
- **Backup and export.** `./flux backup` already dumps the whole database, so module schemas are inside it; the project export adds
  `modules.<id>` sections whose schema the module ships. Re-import stays out of scope (EXT-D6).
- **Dormant data** (the map): listed by `./flux modules` with sizes, included in backup and export, never deleted until Remove.

## 9. Staging and cost

Costs are inference in the unit of the harness memo (one agent working a day on one slice of a PR) and are to be revised after stage 1
shows how much of the closed lists was easy to open. The basis: the map's reach (230 source files), the harness memo's 20 to 30 agent-days
for a comparable cross-cutting change, and the fixture-heavy upgrade rules.

| Stage | What | Why this order | Cost | Exit test |
| --- | --- | --- | --- | --- |
| 0 | This memo, founder answers, independent review | No platform code before the questions are answered | done | Answers recorded as decisions |
| 1, v0.3 | **The seam.** Module registry in core; Wiki and Tasks register through it (tools, search, link kinds, presentable kinds, export section, view); closed enums become registry-derived; per-space module state; dormant-data rule and `./flux modules`; module-owned schema and ledger in `./flux upgrade`; the manifest JSON Schema and module-API contract in `@flux/contracts` (Apache-2.0) as EXT-3 | It pays without any installed module, and makes the next removal cheap. It is the only stage that touches the core's shape | 30 to 45 agent-days, about six batches | Nothing a person sees changes; the full UI, live and API suites are green; a throwaway fixture module turns on and off with its tools, search and export; the upgrade matrix passes; the map's nine tables are adopted as dormant data by the rule, with no `KEPT` line for them |
| 2, v0.3 or v0.3.x | **Declarative modules.** The manifest interpreter (tables, four view kinds, record page, tools, search, links); validation and proposal tools (`flux_validate_module`, `flux_propose_module`) and the playbook section; the approval item in the company admin's Inbox with diffs; Space settings "Modules"; install and remove; the fixture CRM | It proves the contract with something a person wants, and it needs no sandbox | 30 to 45 agent-days | The nine-step walk in section 5, run with a real model (founder key file) 3 of 3 times from one prompt; phone and computer screenshots in light and dark; removal leaves no table, row, search hit or tool |
| 3, only on evidence | **Code modules** (the map is the candidate). Container per module, started by the operator because no Flux service has a Docker API (RT-3); a module API; UI in a sandboxed iframe over a bridge (MCP Apps-compatible) for live editing, presence and Follow | The only stage with a sandbox and a bridge; do it when stage 2 hits a wall that data cannot cross | 60 or more agent-days, and the runtime requirement | A real module cannot be declarative; the egress and isolation checks of RT-3 and RT-4 run against a hostile fixture module; the bridge carries live editing with recovery |

**What v0.3 should build first** is stage 1's registry, the dormant-data rule and the module-owned schema with its ledger, in that order:
the registry because every other piece reads it; dormancy because #1688 needs it now; the schema and ledger because real data forbids
learning this on a customer's database later. The Space settings "Modules" screen is stage 2, so that Prostota is not asked to show a
switch for a choice nobody has.

**Options not recommended.**

- *Webhooks and a REST API only* (EXT-D1, EXT-D2): the right door for outside systems, but it gives no per-space switch, no UI and no
  agent tools. It stays on the list for external integrations and is not this plan.
- *Agent tools without views* ("tools as plugins", founder direction 2026-11-13): a module with no tables and no views is the smallest
  module and is allowed by the contract; the contract subsumes it.
- *JavaScript plugins in the Flux process* (the Obsidian, Baserow and Nextcloud-PHP model): rejected by finding 2 and the foundation's
  trust-boundary rule; AI-written code beside company data is the case that rule exists for.
- *Resurrect the map as built-in code now*: it re-adds about 9,600 lines and a canvas for a feature the founder judged not worth keeping
  today. It stays the first candidate for stage 3.
- *No platform; ship features*: honest, and the map shows its price (a 439-file removal). Reconsider if stage 1 is judged too large for
  what it returns.

**Conditions to reconsider.** If stage 1 costs more than twice its estimate; if the first outside contributor needs a UI slot that
neither a manifest nor MCP can give; if a self-hostable microVM sandbox becomes cheap enough for a 4 GB VPS; if Anthropic, OpenAI or
Microsoft host MCP Apps in a way that lets Flux's module views render in their clients (a bonus, not a plan); or if the founder wants a
public marketplace, which changes the review model entirely.

## Questions for the founder

Each has my recommended default. They are the only things blocking a stage 1 task contract.

1. **One word.** Flux says "module" for everything a space can turn on, built in or installed, and does not introduce "plugin" in the
   product. Yes? *Recommended: yes.*
2. **Who installs, who turns on.** The company admin installs and approves a module; a space admin turns it on for a space (off by default
   for installed modules). *Recommended: yes.* Alternative: space admins install for their own space only.
3. **No foreign code in Flux's process.** At every stage, modules are data that Flux interprets, or code in an isolated container; v0.3
   ships data only. Is that the boundary you want, including the cost that a canvas-like module waits for stage 3? *Recommended: yes.*
4. **The map.** Does it stay gone until you ask, return as a built-in module that is off by default, or wait for stage 3 as a code module?
   *Recommended: stay gone until you ask; stage 1 adopts its nine tables as dormant data; the first candidate for stage 3.*
5. **Wiki and Tasks switches.** May a space switch off Tasks or the Wiki? It changes what agents can be asked, and Inbox items for blocked
   or assigned tasks. *Recommended: not in v0.3; they register through the contract but have no switch until a space needs one.*
6. **What "off" means for data.** Off keeps every row, hides the module, removes its tools and keeps it in export; Remove is a separate,
   irreversible admin action with the export offered first. This conflicts with "Undo instead of confirmations", because a removed schema
   cannot be undone. Keeping a switched-off or dormant module's rows is also a stated exception to C-68's "nothing unused stays" (rule 8 of
   the upgrade rules), which #1688 already needs for the map. *Recommended: off keeps; Remove asks for the module's name typed and says it
   cannot be undone.*
7. **Encrypted spaces.** No installed modules in an encrypted space, as for AI, until a module can prove sealing? *Recommended: yes.*
8. **A promise to module authors.** Flux keeps the module contract working for a stated time (for example the next two minor releases) and
   turns off, never breaks, a module it cannot run. This is the first public compatibility promise since EXT-D5 deferred plugins, and it
   sits beside the rule that the internal API has no compatibility shims. *Recommended: yes, two minor releases, for the manifest and
   module API only.*
9. **Licence of what people build.** The manifest schema and the module API contract go into the Apache-2.0 `@flux/contracts` package so
   authors can license their modules as they wish; a stage 3 code module is a separate program talking to Flux over the network, and
   its licence is its author's (a legal check is a release item, as in [licensing](../licensing.md)). *Recommended: yes.*

If these are accepted, the records that change are [EXT-D5](../extension-contracts.md) (an accepted sandbox and trust decision, and a
migration contract), the O-002 extension seam, the F-037 and F-038 lines about a space's views, C-68 and rule 8 of the
[upgrade rules](../../development/upgrade-compatibility.md) (dormant module data is kept on purpose), and a new decision row; the map records
are already being changed by #1688. This memo edits none of them.

## Gaps in the evidence

- Mattermost: what a server plugin process can reach, and how crashes are handled, are not stated on the pages I read; the KV store and
  the Marketplace review criteria were not covered. The "same privileges as the server" statement is not confirmed by any page.
- Rocket.Chat: the persistence API and the app review process were not read; the Deno runtime's exact permission flags are in an ADR
  (`adr.rocket.chat/0055`) that I did not open.
- Nextcloud: the ExApp authentication flow, lifecycle and what removal does to the volume, and the PHP apps' data on removal.
- Slack: Marketplace review criteria and data-access limits for non-Marketplace apps.
- Notion: how Workers are versioned and removed, and the limits numbers.
- Directus: the sandbox page itself returned 404 after a redirect; the facts are from search excerpts of it.
- AFFiNE, AppFlowy and Baserow: official pages were thin or unavailable; the claims are from search excerpts, weak.
- AI-written plugins: no source reports measured defect or vulnerability rates; every claim about safety of AI-built extensions is a
  vendor's own.
- Flux: the cost figures are my estimates; nobody has tried a registry refactor of the closed lists, and the stage 1 estimate is the
  largest uncertainty.

## Sources

All retrieved 2026-12-08 unless a date is given. "Read" means the page or file itself; "excerpt" means a search result's excerpt only.

**Flux (this repository at `9aa364398`).** `docs/product/FLUX-FOUNDATION.md` (F7, 8.13, 8.16, 11.2, 11.3); `docs/product/extension-contracts.md`
(EXT-1, EXT-2, EXT-D1 to D7); `docs/product/application-architecture.md` (O-002 seam); `docs/development/upgrade-compatibility.md`;
`docs/development/architecture.md`; `docs/product/ai-modes.md` (RT-3, RT-4); `docs/product/assistant.md` (AG-3, AG-5, AG-6, AG-9);
`docs/product/encrypted-workspaces.md`; `docs/product/decisions.md` (F-037, F-038); `docs/development/needs-you.md`;
`docs/product/licensing.md`; issues #1537, #1571, #1688; code and tests named in section 2, counted with `git grep` and a JSON parse of
`app/tests/app/contracts/mcp-tools.json`.

**DeepSeek Harness.** Repository metadata, tags and files through the GitHub API, commit `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`
(2026-12-05): [`github.com/deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) (README, `SAFETY.md`,
`docs/architecture.md`, `docs/cordis-primer.md`, `docs/tool-catalog.md`, `docs/user/guide/plugin-market.md`,
`packages/extensions/{cordis-host-runner,tool-cordis,creation-recommendations}/README.md`, `packages/boot/plugin-manager/README.md`); read.
[Node.js `vm` documentation](https://nodejs.org/api/vm.html), the first 100,000 characters; read.

**Peer products.**
Mattermost: [plugins landing](https://docs.mattermost.com/developers/integrate/plugins),
[server plugins](https://docs.mattermost.com/developers/integrate/plugins/components/server),
[manifest reference](https://docs.mattermost.com/developers/integrate/plugins/manifest-reference),
[plugin settings](https://docs.mattermost.com/administration-guide/configure/plugins-configuration-settings); read. Apps framework
deprecation and the advisory GHSA-gq3r-5833-5532: excerpts.
Rocket.Chat: [app permission system](https://developer.rocket.chat/docs/app-permission-system) and
[Apps-Engine PR 665](https://github.com/RocketChat/Rocket.Chat.Apps-engine/pull/665); read. Deno permission pages and forum threads: excerpts.
Nextcloud: [code signing](https://docs.nextcloud.com/server/latest/developer_manual/app_publishing_maintenance/code_signing.html),
[migrations](https://docs.nextcloud.com/server/latest/developer_manual/basics/storage/migrations.html),
[ExApp overview](https://docs.nextcloud.com/server/latest/developer_manual/exapp_development/development_overview/ExAppOverview.html); read.
Obsidian: [plugin security](https://obsidian.md/help/plugin-security) (no date on the page) and
[plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines); read.
Outline: `server/utils/PluginManager.ts` and `plugins/*/plugin.json` in [`github.com/outline/outline`](https://github.com/outline/outline); read.
AFFiNE and BlockSuite: [BlockSuite components overview](https://blocksuite.io/components/overview); read; the AFFiNE package tree through the
GitHub API; AppFlowy and the AFFiNE third-party pages: excerpts.
Directus: [extensions overview](https://directus.com/docs/guides/extensions/overview) read; sandbox and Marketplace pages: excerpts.
Baserow: [plugin docs](https://baserow.io/docs/plugins/introduction): excerpts.
Notion: [getting started](https://developers.notion.com/docs/getting-started),
[Workers overview](https://developers.notion.com/workers/get-started/overview.md),
[developer platform announcement, 2026-05-13](https://www.notion.com/blog/introducing-developer-platform); read.
[Vercel case study](https://vercel.com/customers/notion-workers-vercel-sandbox): read, a partner's marketing page.
Slack: [developer docs home](https://docs.slack.dev/) and [Block Kit](https://docs.slack.dev/block-kit/); read.
Linear: [agents](https://linear.app/developers/agents); read.
Matrix: [application service API, v1.19](https://spec.matrix.org/latest/application-service-api/) and the
[Widget API](https://github.com/matrix-org/matrix-widget-api); read.
MCP Apps: [overview](https://modelcontextprotocol.io/extensions/apps/overview) read; the 2026-01-26 announcement and the specification
revision: excerpts.
Airtable Omni: [newsroom](https://www.airtable.com/newsroom/introducing-the-ai-native-airtable) and the community announcement of
2026-04-14: excerpts.
