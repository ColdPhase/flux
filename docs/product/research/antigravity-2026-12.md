# Google Antigravity as a plan agent in the runtime (#1645)

**Status:** research for the founder direction of 2026-11-21 ([#1645](https://github.com/ColdPhase/flux/issues/1645)): "add
Google Antigravity in v0.2.3 so it works like the other subscription agents (Claude Code, Codex)". The rule is recorded as
[C-82](../decisions.md) and built (section 5); the founder's directions of 2026-12-08 answered the questions: build it, verify it
against an emulation of Google's plan path without any Google account (section 6), then let him sign in with his own account. **A real
Google sign-in has not been run**: everything about the plan path is verified against that emulation, built from the shipped binary
on 2026-12-08. Every statement
is labelled: **observed** (run or read by the agents on 2026-12-08, the CLI in Docker on this host), **vendor claim** (Google's
own terms, documentation or release notes), **third party** (forums, news) or **inference**. Evidence:
[`evidence/antigravity-2026-12/`](evidence/antigravity-2026-12/) (the probe, its mock and [`runs.txt`](evidence/antigravity-2026-12/runs.txt)).

## In short

- **Google's terms allow it since 2026-11-30.** Section 6 of the Antigravity Additional Terms permits "running the unmodified
  Antigravity harness through its supported interfaces", naming a third-party user interface over the Agent Client Protocol (ACP),
  calling it as a tool or subagent from another harness, and the CLI in headless mode (vendor claim, read 2026-12-08). Until about
  2026-12-01 the FAQ said wrapping `agy` in third-party applications was "not supported under consumer plans" (third party quoting
  it); the FAQ read on 2026-12-08 says the same as Section 6 (vendor claim). Still forbidden: using Antigravity's credentials or
  OAuth tokens outside the official runtime, modifying or bypassing the runtime or using it as a raw model proxy, and "sharing,
  pooling, or reselling individual entitlements across multiple users". Flux's plan model fits: the unmodified `agy`, its own
  sign-in in the person's own place, one person's plan for that person's agents (RT-2, RT-3).
- **It runs headless in Flux's runtime shape** (observed, `agy` 1.5.26, linux x64 musl, read-only root, no capabilities, no
  D-Bus, no network but a mock): it starts in 0.34 s with a largest process of 221 MB, its shell tool runs `bash -c` found on
  `PATH` (where Flux's sandbox shell already sits for Codex), a Flux agent definition cuts the tools the model gets to shell, read,
  write, edit, Google's own web search and the Flux MCP tools, the Flux MCP server is reached over streamable HTTP with a bearer
  header, and over ACP that header is passed in memory and Flux's brief can be appended to Google's system prompt. Blocked
  telemetry and a read-only install do not hang it.
- **Sign-in works without a browser on the server.** `agy acp --login` prints a Google sign-in link and reads back the code the
  person pastes (observed up to the link; finishing it needs a Google account). That is the Claude card of RT-6.
- **Five gaps against the capability contract**, each with a fix (section 3): the `init` event lists 60 tools whatever the agent
  definition allows, so the read-back preflight has to come from the flag contract test plus a stop on any other tool name; a
  `${VAR}` in `mcp_config.json` is sent literally, so the run token stays out of files only over ACP; `agy` writes and runs helpers
  from its own home (`bin/agentapi`, its bundled ripgrep); its file tools run in its own process and reach its home, where the
  Google login lives (the Codex case of RT-5); and each run listens on two loopback ports guarded by a token in its environment.
- **Flux cannot ship it in its image.** The CLI is proprietary (no licence in `google-antigravity/antigravity-cli`; Google's Terms
  of Service: "You may not copy, modify, distribute, sell, or lease any part of our services or software", vendor claim). So it
  comes like Claude Code: `runtime-install` downloads the pinned version and checks the sha512 Flux pins (the vendor's manifest is
  not signed). Downloads are 95–109 MB, the program 287 MB unpacked (observed).
- **It needs a database migration** (observed): three runtime tables allow only `claude_code` and `codex` in a CHECK constraint.
- **The agents cannot verify a real sign-in or a real run**: that needs a Google account with Antigravity, and the agents have
  none (the founder key file is Anthropic's).

## 1. Terms (sources read 2026-12-08)

| Source | What it says |
| --- | --- |
| [Antigravity Terms of Service](https://antigravity.google/terms), Section 6 (no date on the page) | Do not use "entitlements or credentials (such as OAuth tokens) provided by the Antigravity service" outside the official runtime, modify or bypass it, repurpose the harness as a raw model proxy, or share, pool or resell entitlements across users. Permitted: the unmodified harness through its supported interfaces (third-party UI via ACP, a tool or subagent of another harness, headless CLI, MCP servers, custom agents, skills, rules, hooks, plugins). Violations "may result in suspension of your Antigravity access" with an appeal, "no impact on your broader Google account" (vendor claim) |
| Same, Section 5 | Interactions are recorded; "Google employees and contractors may access, view, review and use Interactions"; a setting changes it (vendor claim) |
| Same, preamble | Business, Workspace and Google Cloud users are under the terms their administrator accepted (vendor claim) |
| [FAQ](https://antigravity.google/docs/faq) | Headless use of the unmodified CLI permitted; sharing or pooling entitlements not; personal Google accounts on any plan including the free tier; "Google Workspace plans don't currently include Antigravity plans, higher rate limits, or AI credits" (a starter quota only); a Gemini API key or a Google Cloud project as alternatives (vendor claim) |
| [Google Terms of Service](https://policies.google.com/terms), effective 2026-07-30 | "You may not copy, modify, distribute, sell, or lease any part of our services or software"; the software licence is "limited to the individual user" and not transferable (vendor claim) |
| [Sulat news, 2026-12-01](https://news.sulat.com/2026/12/01/antigravity-terms-update/); [antigravityban.com/terms](https://antigravityban.com/terms) | Section 6 rewritten 2026-11-30 (announced by Varun Mohan, Google DeepMind); Rody Davis (Google DevRel): integrations must not modify the binary, use only ACP or `agy -p`, no internal APIs, no pooled accounts; `agy -p "/usage"` is the supported way to read usage; the old FAQ line quoted (third party) |
| [Forum thread 183051](https://discuss.ai.google.dev/t/is-external-orchestration-of-antigravity-cli-headless-mode-supported-with-account-based-usage/183051) | 2026-09-15: launching the official binary headless with cached credentials "fully supported"; 2026-10-27: a consumer user cites the FAQ against it; no staff answer in the thread (third party) |

**Reading (inference).** Flux runs the unmodified `agy` through ACP or headless mode, never touches its tokens (they stay in the
person's directory, written by `agy` itself), never calls Google's endpoints itself, and each plan serves only its owner's agents.
That is inside Section 6. The residual is the one Flux already accepts for Claude ([accepted risk 2](../ai-modes.md#accepted-risks)):
an owner's agent answers in a task other people see, which a strict reader could call serving several users from one entitlement.
Flux mitigates it the same way (only the owner's own choice starts a run; the answer uses what the task's people can see). Unlike
Anthropic, Google states no hosted-product clause, so no operator statement is needed (inference from the absence of one). Section 5
(human review of Interactions) belongs in the words before sign-in, like RT-8's training line.

## 2. What was observed (agy 1.5.26, 2026-12-08)

The [probe](evidence/antigravity-2026-12/probe.sh) runs the CLI in the runtime's shape against [`mock_gemini.py`](evidence/antigravity-2026-12/mock_gemini.py),
a scripted Gemini API plus a one-tool MCP server behind a bearer token. A plan needs a Google sign-in, so the probe uses the CLI's
Gemini API-key mode (`modelProvider: gemini`, `GOOGLE_GEMINI_BASE_URL` at the mock); the agent engine is the same (vendor claim:
"Shared Core Agent Engine"), the backend is not (inference: a plan talks to Google's Code Assist service).

| Question | Answer |
| --- | --- |
| Builds | linux x64 and arm64, glibc and musl, version 1.5.26 from the installer's manifests (observed); sha512 in each manifest, no signature (observed in `install.sh`) |
| Size | 94.9 MB (arm64 musl) to 109.2 MB (x64) download; 287 MB static binary unpacked (observed) |
| Licence | None published; Google's terms forbid distribution (vendor claim) |
| Offline start in the runtime's shape | `--version` 0.07 s; a run 0.34 s wall, 221 MB largest RSS (observed) |
| Sign-in without a browser | `agy acp --login` and an unauthenticated `agy -p` print `accounts.google.com/o/oauth2/auth?…redirect_uri=https://antigravity.google/oauth-callback…` and read the pasted code or landing URL (observed); without a terminal `-p` waits 60 s then fails `authentication failed or timed out` (observed) |
| Where the login is kept | The OS keyring, or files when there is no D-Bus session bus, "headless hosts and containers" (vendor claim, release notes); the CLI logged "Using file-based secret storage at ~/.config/antigravity/plugin-secrets.json" for plugin secrets (observed); the OAuth token's own file is `~/.gemini/antigravity-cli/antigravity-oauth-token` against the emulation (observed, section 5); a real sign-in confirms it |
| Files it writes | `~/.gemini/config/` (`mcp_config.json`, projects, `config.json`), `~/.gemini/antigravity-cli/` (settings, conversations, logs, built-in skills and plugins, `bin/agentapi`), `~/.config/antigravity/` (observed) |
| Self-update | Skipped when its directory is not writable: "Directory /opt/agy is not fully accessible … skipping update" (observed); its updater host is `antigravity-cli-auto-updater-974169037036.us-central1.run.app` (observed in `install.sh`) |
| Telemetry | Posts to `play.googleapis.com/log` even on an API key; blocked, it logs an error and the run completes (observed); the sign-in asks for the `cclog` and `experimentsandconfigs` scopes (observed in the link); the opt-out is an account setting, not a file (vendor claim) |
| Headless output | `-p --output-format stream-json`: `init`, `step_update` (text deltas, tool calls with parameters and output, per-step usage), `result` (status, usage incl. cache reads, `finished_reason`) (observed); ACP: `session/update` notifications and a `session/prompt` result with usage (observed) |
| Default tools | `init` advertises 60 (browser control, subagents, `schedule`, `swarm`, `run_workflow`, `send_message`, `manage_inbox`, `generate_image`, `read_url_content`, `search_marketplace` …); the model was offered 15 (`read_file`, `run_command`, `manage_task`, `update_steps`, `send_message`, `schedule`, `invoke_subagent`, `define_subagent`, `manage_subagents`, `write_file`, `edit_file`, `search_web`, `run_workflow`, `swarm`, `ask_question`), 13.7k characters of system prompt and 25.8 kB of tool definitions (observed) |
| A pinned tool list | A custom agent (`agent-flux.md`, `tools:` run_command, read_file, write_file, edit_file, search_web) cut the model's tools to those five, the Flux MCP tool, `list_resources`, `read_resource` and `manage_task` (its own background commands), keeping Google's system prompt (6.9k characters) with the agent's text after it; with `excludeDefaultComponents: true` Google's prompt goes too (56 characters left) (observed). `init` still lists all 60 (observed) |
| Its shell | `run_command` runs `bash -c <command>` found on `PATH`, ignoring `SHELL` (observed); the command inherits the CLI's environment (the probe's key and token) plus `ANTIGRAVITY_CSRF_TOKEN` and `ANTIGRAVITY_LS_ADDRESS=localhost:<port>`, and `PATH` starts with `~/.gemini/antigravity-cli/bin` (observed) |
| Processes and ports | One `antigravity` process; it listens on two 127.0.0.1 ports during a run and wrote `~/.gemini/antigravity-cli/bin/agentapi`, a 52-byte script (observed) |
| Flux MCP tools | Streamable HTTP with a literal `Authorization` header in `mcp_config.json` works (observed); `"Bearer ${FLUX_MCP_TOKEN}"` there is sent literally and refused (observed); per-tool `"eager": true` exposes `mcp_flux_<tool>` directly, with one required argument `toolSummary` added (observed); without it the model gets `call_mcp_tool` and reads schemas from files (observed, vendor claim) |
| ACP | `initialize` reports `mcpCapabilities.http`, `_meta.antigravity.systemPrompt.append: true` and `authMethods` starting with `oauth-personal`; `session/new` took the Flux MCP server with its `Authorization` header in memory, and the bearer reached the MCP server (observed); per-session eager tools through `_meta.antigravity.eagerMcpServers` (vendor claim, 1.5.26 notes); 1.5.26 stopped saving client MCP headers into conversations (vendor claim) |
| Model hosts on a plan | `cloudcode-pa.googleapis.com` (and `daily-`), `oauth2.googleapis.com`, `www.googleapis.com` appear in the binary (observed strings); which it uses is unverified without a sign-in |

## 3. Fit against the Flux capability contract

| Contract item ([harness research §2](agent-harness-2026-11.md#2-what-the-same-capabilities-has-to-mean-the-flux-capability-contract), RT-1 to RT-9) | Antigravity | What Flux has to do |
| --- | --- | --- |
| Only the vendor's CLI for its plan, unmodified, its own login (RT-2) | Yes: `agy` is Google's; sign-in is `agy acp --login` | Nothing new |
| Tools: Flux MCP tools, shell/read/write/edit in the scratch, vendor web search; no sub-agents, schedulers, other MCP servers, page fetcher | A Flux agent definition pins run_command, read_file, write_file, edit_file, search_web (Google's own search, through the model host) plus the Flux tools (observed in API-key mode) | Write the agent definition into the person's place before each run; flag contract test asserts the exact declared tools per pinned version against the mock |
| Read-back preflight (RT-5) | `init` lists 60 tools whatever is allowed (observed), so it cannot be the preflight | The flag contract test is the preflight for the pinned version; at run time the supervisor stops the run on any tool name outside the list (as it kills Codex on a command outside the sandbox) |
| Run token only in the CLI's environment, never a file or argument (RT-1) | `mcp_config.json` does not expand variables (observed) | Run `agy acp` and pass the Flux MCP server with its header in `session/new` (observed working); `-p` would need the token in a file |
| Brief appended, never replacing the CLI's prompt (RT-1) | ACP `systemPrompt.append` (observed capability); the agent definition's text follows Google's prompt (observed) | Use the append; never `excludeDefaultComponents` |
| Every command through Flux's sandbox shell (RT-5) | `bash` from `PATH` (observed), like Codex | The sandbox first on `PATH`; but `agy` puts its own `bin` first, so that directory must stay without a `bash` (checked by the contract test) |
| The outer domain executes only the CLI and the sandbox (RT-5) | `agy` writes `bin/agentapi` and extracts its ripgrep into its home and runs them (observed, vendor claim) | `ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP=true` (vendor claim); what `agentapi` is for is unknown: the contract test must show a run works with nothing in its home executable |
| The CLI's login never leaves through Flux (RT-5, Codex) | `read_file`/`write_file`/`edit_file` run inside `agy` with its home in reach (inference from the Codex case; the token file's path is unknown) | The same login-value scan as Codex, on `agy`'s token file; reset what `agy` reads from its home (settings, `mcp_config.json`, agents, skills, plugins, hooks, rules) before and after each run, keeping only the login |
| No other process reaches the run (RT-3) | Two loopback ports per run, guarded by `ANTIGRAVITY_CSRF_TOKEN` in its environment, not on its command line (observed) | People share one network namespace (RT-3 accepts reachable loopback ports); the sandbox has no TCP. Record it as part of accepted risk 10 |
| Network (RT-4) | Model and sign-in hosts under `googleapis.com`; telemetry `play.googleapis.com`; updater on `run.app` | Allow the model and token hosts a real sign-in shows; leave telemetry and the updater blocked (no hang, observed) |
| Install pinned, nothing updates itself (RT-9) | Proprietary; self-update skipped on a read-only directory (observed) | `runtime-install` downloads the pinned version per architecture and checks Flux's pinned sha512, into the read-only tools volume |
| Events and usage (contract item 6) | ACP notifications and usage; stream-json events (observed) | A third event parser, like Codex's app-server one |
| Payer and data (RT-8) | Plan limits not visible to Flux; `agy usage --json` reads quota without a turn (vendor claim); Section 5 human review | Payer label "your Google AI plan (plan limits, not visible to Flux)"; the Section 5 line before sign-in |

Nothing in this table is a hard stop; three items (the token file, the model hosts, `agentapi`) can only be settled with a real
sign-in.

## 4. Proposed rule (C-82, recorded once the questions are answered)

1. **Antigravity is the third plan CLI.** A person signs in with their own Google account in Connect AI; their agents run in
   Google's unmodified `agy`, in their own place in the runtime, with the same Flux tools, sandbox, network limits and Ask me
   first as Claude Code and Codex. `antigravity` joins `FLUX_AGENT_RUNTIME`; it needs no operator statement.
2. **Engine:** `agy acp` per run, with a Flux agent definition that lists only shell, read, write, edit and Google's web search;
   the Flux MCP server and its run token passed in `session/new`, never in a file; the brief appended to Google's prompt. Not `-p`.
3. **Sign-in:** `agy acp --login`, drawn as the Claude card: "1. Open Google and approve. 2. Paste the code here". Status from
   `agy usage --json` (vendor claim); sign-out runs the CLI's own logout (ACP reports an `auth.logout` capability, observed) and
   deletes its files.
4. **Install:** downloaded by `runtime-install`, version and sha512 per architecture pinned in Flux, never bundled.
5. **Words before sign-in:** the RT-6 operator line, Section 5's human review of Interactions, and that a Google Workspace account
   has only a starter quota (a personal Google AI plan is what gives an agent room).
6. **Migration:** the three runtime CHECK constraints on `client` gain `antigravity`; existing rows do not change. An agent on the
   plan records provider `gemini`, which the provider constraints already allow (the code that reads a plan's CLI from its provider
   changes, the data does not). The plan-usage window (`five_hour`, `weekly`) may need another value once `agy usage` is seen on a
   real plan.

**Work (inference):** about the size of the Codex client: the supervisor's ACP engine and event parser, console card, status and
sign-out, the login scan and home reset, egress hosts, install pins, a fake `agy` for `scripts/check_cli_runtime.sh` (the #1125
pattern), the flag contract test against the Gemini mock, contracts/core/server/worker, Connect AI and Settings › AI, docs (RT-1,
RT-2, RT-4, RT-6, RT-8, RT-9, accepted risks, operator guide) and the migration. About 8–12 agent-days in two or three batches.

**Alternatives.** `agy -p` (one process per run, the simplest parser) puts the run token in `mcp_config.json`: rejected by RT-1.
A Gemini API key through `agy` instead of pi is architecture A's question for Google keys, not this issue's; Flux keeps Gemini
keys in pi (RT-1).

## 5. What was built (2026-12-08)

As section 4, with these choices made while building it (inference unless marked):

- **Engine:** one `agy acp --agent flux` per run (`apps/runtime/src/supervisor/acp.ts`, `antigravity.ts`). Over ACP, in memory:
  `session/new` with Flux's MCP server and the run token in its `Authorization` header, `systemPrompt.append` with Flux's brief,
  `session/set_model`, `session/prompt`. The token is in no file, argument or environment variable of the CLI, so the commands its
  shell runs never see it (observed against the emulation: the shell's `env` and `/proc/$PPID/environ` hold no `FLUX_RUN_TOKEN`).
- **Tools:** the agent definition lists only `run_command`, `read_file`, `write_file`, `edit_file` (with the sandbox) and `search_web`
  (with the web). `agy` adds `call_mcp_tool`, `list_resources`, `read_resource` and `manage_task` to any agent (observed). Since its own
  lists always name about 60 tools, the supervisor judges every tool call and permission request: anything else, a Flux tool outside the
  run's list, another MCP server, or a file tool whose path is outside the run's scratch ends the run (`local_tool`) before it happens.
  This is what keeps the login, which sits in the same home as `agy`'s own settings, out of its file tools.
- **Home:** the login file (`~/.gemini/antigravity-cli/antigravity-oauth-token`, observed with the emulation) is the only thing of its
  home that outlives a run; settings, agents, MCP servers, plugins, skills, rules, hooks, conversations and logs are removed before and
  after each run, so nothing a run writes reaches the next (the Codex home rule of RT-5).
- **Its two loopback ports:** the CLI's domain may connect anywhere the egress allows; the sandbox shell's domain has no TCP at all
  (Landlock ABI 4), so a command cannot reach them. Another person's CLI in the same network namespace could, but needs the
  `ANTIGRAVITY_CSRF_TOKEN` of that run's environment, which only that person's processes can read (RT-3, accepted risk 11).
- **Sign-in:** `agy acp --login` in the console; the supervisor reads only Google's link from its output (`googleSignInReader`), the
  person pastes the code into its prompt. After it ends, `agy usage --json` is the status: signed in, signed out, refused (an account
  Google does not let use Antigravity: the card says so and the login is deleted), or Google unreachable (neither confirmed nor lost).
- **A run while Google is unreachable:** `agy` opens the session with no models and refuses the run's model ("Unknown model ID"), and
  `agy usage` fails with "Eligibility check failed: Post …: EOF" (both observed against the emulation dropping Code Assist's
  connections). The supervisor reads a failed connection before any account words, so the run ends as Google not answering
  (`provider_failed`), and the sign-in and the chosen model stand.
- **Install:** `runtime-install` downloads `cli/<version>/<platform>.tar.gz` from `storage.googleapis.com` through the installer
  proxy, checks the sha512 Flux pins per architecture, accepts only an archive of one regular file `antigravity`, and links
  `/opt/flux-tools/antigravity/antigravity` to the verified version. A kept install is checked again by the binary's own sha512.
- **Operator:** `antigravity` in `FLUX_AGENT_RUNTIME`; `./flux up` and `./flux ai on` do not add it themselves while only the
  emulation has verified it.

## 6. The plan path's wire protocol, and the emulation (2026-12-08)

The founder had no Google account to verify with on 2026-12-08 ("Do NOT create or use any Google account"), so the plan path was
learnt from the pinned binary (`agy` 1.5.26, linux x64 musl, sha512 `5a4431a7…`, strings read offline) and from the open-source
Gemini CLI, whose Code Assist client the binary's names match ([`google-gemini/gemini-cli@47337ee`](https://github.com/google-gemini/gemini-cli/tree/47337ee/packages/core/src/code_assist),
`server.ts`, `setup.ts`, `types.ts`, `oauth2.ts`). An emulation of it ([`google-mock.ts`](../../../app/tests/app/support/google-mock.ts))
answers under Google's host names on the test runtime's network only, with a certificate of a CA made for each run that only the
test wrapper of `agy` trusts. The real `agy`, installed by Flux's installer, then signs in, runs, refreshes and signs out against it
through Flux's own UI paths (`scripts/check_cli_runtime_antigravity.sh`).

| Endpoint | What `agy` uses it for | Source | Standing |
| --- | --- | --- | --- |
| `GET https://accounts.google.com/o/oauth2/auth` | The sign-in page (client id, `redirect_uri=https://antigravity.google/oauth-callback`, PKCE S256, scopes, state) | binary; printed by `agy acp --login` | Observed (the link). The page is Google's and is not emulated: the check takes a code from the emulation instead |
| `POST https://oauth2.googleapis.com/token` (`authorization_code`) | Exchanges the pasted code with its PKCE verifier | binary; Gemini CLI `oauth2.ts`; emulation | Request observed; answer shape OAuth 2 (vendor claim) |
| `POST https://oauth2.googleapis.com/token` (`refresh_token`) | Refreshes the access token | binary; emulation | Request observed; answer shape OAuth 2 (vendor claim) |
| `GET https://www.googleapis.com/oauth2/v2/userinfo` | The account's address after the exchange | binary; emulation | Request observed; answer shape Google's documented userinfo (vendor claim) |
| `POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist` | The account's tier and project; `ineligibleTiers` refuses an account | binary; Gemini CLI `setup.ts`, `types.ts`; emulation | Request observed; answer shape inferred from the Gemini CLI |
| `…/v1internal:onboardUser` | Onboards an account without a tier (long-running operation) | binary; Gemini CLI `setup.ts`; emulation | Request observed; answer inferred |
| `…/v1internal:fetchUserInfo`, `fetchAdminControls`, `writeTrajectoryAcls` | Account facts, organisation controls (`{}` = none), after a run | binary; emulation | Requests observed; answers inferred (`{}` accepted) |
| `…/v1internal:listExperiments` | Feature flags | binary; emulation | Request observed. **Finding:** without the flags `enable-customization-kind-agent` and `enable-customization-kind-mcp` true, `agy` ignores the agent definition and the MCP server (observed). That Google sets them for real accounts is an inference the real sign-in has to confirm |
| `…/v1internal:fetchAvailableModels` | The account's models (`session/new` lists them) | binary; emulation | Request observed; answer shape from the binary's field names (inference) |
| `…/v1internal:retrieveUserQuotaSummary` | `agy usage --json`: remaining fraction and reset per bucket | binary; emulation | Request observed; answer shape from `agy usage`'s fields (inference) |
| `…/v1internal:streamGenerateContent?alt=sse` | The model turns (`requestType: custom_agent` with `--agent`) | binary; Gemini CLI `server.ts`; emulation | Request shape observed; answer shape from the Gemini CLI (inference). A 429 `RESOURCE_EXHAUSTED` is the plan limit (inference) |
| `POST https://play.googleapis.com/log` | Telemetry | observed before the runtime refused it | Not emulated; the egress refuses it |

`cloudcode-pa.googleapis.com` (the production name) and two sandbox hosts are named in the binary; 1.5.26 used `daily-cloudcode-pa`
against the emulation (observed). The binary names 65 `v1internal` methods; the rest (Cloud projects, code review, Firebase, Gemini
Code Assist IDE features) were not requested in any emulated run. `oauth2.googleapis.com/revoke` is emulated but `agy`'s logout did
not call it (observed): it only deletes its login, so Flux's sign-out also tells the person where to remove the access at Google.

**The drift check.** [`google-endpoints.json`](../../../app/tests/cli-runtime/google-endpoints.json) holds what the emulation implements
and the pinned binary's reading (`v1internal` methods, Code Assist hosts, OAuth endpoints and scopes, client ids;
[`agy-endpoints.mjs`](../../../app/tests/cli-runtime/agy-endpoints.mjs)). The check fails when a new pin names others, and when `agy`
asks the emulation for anything it does not implement. The OAuth client's secret embedded in the binary is never read out or stored.

**What only the real sign-in can show** (`~/flux-evidence/v023/AGV/real-signin.md` for the founder's check): Google's page and code
format, the real answers' shapes (the recorder keeps only key names, never values), whether the two experiment flags are set for
a real account, the account's models and quota buckets, the hosts a real run contacts, and what `bin/agentapi` does.

## Questions (answered 2026-12-08)

1. **An account to verify with.** Founder direction (Hubert, 2026-12-08): no Google account at first, so the plan path is emulated
   from the shipped binary (section 6) and "Do NOT create or use any Google account"; later the same day: he has one and will sign in
   himself on a stack the agents start. His credentials stay in the runtime's per-person store and are never printed, logged or
   copied into evidence.
2. **A migration number.** The coordinator gave 0116 (the three CHECK constraints on `client`, and `google_account` among the
   sign-in methods); existing rows do not change.
3. **Batches.** One PR, larger than 50 files; the coordinator's brief allows saying so.

## Revisit when

- Google changes Section 6 or the FAQ again (both changed between 2026-10 and 2026-12-01), or names hosted or server use.
- `mcp_config.json` expands variables in headers (then `-p` becomes an option), or `init` lists only the agent's tools.
- A real sign-in shows the token file, the model hosts and what `agentapi` does differently from the emulation (the comparison
  script prints only differences): update sections 3 and 6, the emulation and the egress.
- The drift check fails on a new pinned `agy`: a new endpoint is learnt and emulated before the pin moves.

## Sources (read 2026-12-08)

- Google: [Antigravity Terms of Service](https://antigravity.google/terms), [FAQ](https://antigravity.google/docs/faq),
  [Google Terms of Service](https://policies.google.com/terms), CLI docs ([headless](https://antigravity.google/docs/cli/headless/),
  [reference](https://antigravity.google/docs/cli/reference/), [ACP](https://antigravity.google/docs/cli/acp/),
  [installation and auth](https://antigravity.google/docs/cli/install), [MCP](https://antigravity.google/docs/mcp.md),
  [sandbox](https://antigravity.google/docs/sandbox.md)), [`install.sh`](https://antigravity.google/cli/install.sh) and its
  manifests (copies in `evidence/antigravity-2026-12/manifests/`), the release notes in
  [`google-antigravity/antigravity-cli` `CHANGELOG.md`](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)
  and its issue [#548](https://github.com/google-antigravity/antigravity-cli/issues/548) (`-p` ignoring `permissions.allow`,
  2026-07, Windows; later notes say headless honours them) (vendor claims).
- Third party: [Sulat, 2026-12-01](https://news.sulat.com/2026/12/01/antigravity-terms-update/),
  [antigravityban.com/terms](https://antigravityban.com/terms), Google AI Developers Forum
  [183051](https://discuss.ai.google.dev/t/is-external-orchestration-of-antigravity-cli-headless-mode-supported-with-account-based-usage/183051).
- Flux: `docs/product/ai-modes.md` (RT-1 to RT-9, accepted risks), `research/agent-harness-2026-11.md`,
  `app/packages/db/migrations/0001_v0_1_baseline.sql` (the CHECK constraints), `docker/Dockerfile` (the Codex pin pattern).
