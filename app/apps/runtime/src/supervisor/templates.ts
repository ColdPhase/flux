import type { RuntimeClient, RuntimeLoginMethod, RunCaps } from '@flux/runtime-protocol';

// The fixed command templates of the runtime (F-022 "Sign-in as in a terminal", "Run" and "Hardening").
// The supervisor builds every CLI command here and nowhere else; a request only fills in data that was
// already checked against the protocol's patterns. The flag contract check (contract/check-flags.ts)
// reads the same templates, so a flag Flux uses cannot drift from what the pinned CLI documents.

/**
 * Claude Code and Antigravity come from the tools volume (never in an image: their licences forbid it, C-82); Codex is in the runtime
 * image.
 */
export const CLI_PATHS: Record<RuntimeClient, string> = {
  claude_code: '/opt/flux-tools/claude/bin/claude',
  codex: '/opt/flux-runtime/codex/bin/codex',
  antigravity: '/opt/flux-tools/antigravity/antigravity',
};

/**
 * The CLI's own home inside a binding directory (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`; Antigravity's whole `HOME`, since it keeps everything
 * under `~/.gemini` and `~/.config/antigravity` and has no variable to move them, observed with 1.5.26 on 2026-12-08).
 */
export const CLIENT_DIRS: Record<RuntimeClient, string> = { claude_code: 'claude', codex: 'codex', antigravity: 'antigravity' };
/**
 * The credential file each CLI writes in its home; checked by `stat` only, and read only by credentials.ts (its values, to keep them from
 * leaving a run) and, for Antigravity, by status.ts for the account's address (`id_token_email`, C-82).
 */
export const CREDENTIAL_FILES: Record<RuntimeClient, string> = { claude_code: '.credentials.json', codex: 'auth.json',
  antigravity: '.gemini/antigravity-cli/antigravity-oauth-token' };

export const CODEX_FILE_STORE = ['-c', 'cli_auth_credentials_store=file'] as const;

/**
 * Antigravity has no status command (1.5.26): `agy usage --json` is the CLI's own read of the signed-in account (its plan's quota), and
 * it refuses without a usable login ("Please sign in", exit 1) or for an account Google does not let use Antigravity ("Eligibility check
 * failed", exit 1), observed against the plan-path emulation on 2026-12-08.
 */
export const STATUS_TEMPLATES: Record<RuntimeClient, readonly string[]> = {
  claude_code: ['auth', 'status'],
  codex: [...CODEX_FILE_STORE, 'login', 'status'],
  antigravity: ['usage', '--json'],
};

/** Antigravity's own sign-out is its ACP server's `logout` method (antigravity.ts); it has no logout command. */
export const LOGOUT_TEMPLATES: Record<Exclude<RuntimeClient, 'antigravity'>, readonly string[]> = {
  claude_code: ['auth', 'logout'],
  codex: [...CODEX_FILE_STORE, 'logout'],
};

/**
 * Antigravity's ACP server (C-82): a run, its model list and its sign-out. `--agent flux` is the agent definition each run writes into its
 * working directory (antigravity.ts), which lists the only built-in tools the model gets.
 */
export const ANTIGRAVITY_ACP: readonly string[] = ['acp'];
export const ANTIGRAVITY_RUN: readonly string[] = ['acp', '--agent', 'flux'];

export const LOGIN_TEMPLATES: { [C in RuntimeClient]: Record<string, readonly string[]> } = {
  claude_code: {
    claude_account: ['auth', 'login'],
    console: ['auth', 'login', '--console'],
    sso: ['auth', 'login', '--sso'],
  },
  codex: {
    device_code: [...CODEX_FILE_STORE, 'login', '--device-auth'],
    api_key: [...CODEX_FILE_STORE, 'login', '--with-api-key'],
    access_token: [...CODEX_FILE_STORE, 'login', '--with-access-token'],
  },
  // C-82: prints Google's sign-in link and reads the code the person pastes back (observed with 1.5.26, 2026-12-08).
  antigravity: { google_account: ['acp', '--login'] },
};

/**
 * Every option the pinned `claude auth login --help` lists, and what the console does with it (F-022:
 * the console offers every method of the CLI's own login command). Claude Code 2.1.285 (2026-10-06)
 * lists `--claudeai` ("Use Claude subscription (default)": the Claude account method, which runs
 * without a flag as the decision's table says), `--console`, `--sso`, `--email` (pre-fills an address
 * on the vendor's page; not a method) and `-h, --help`. The opt-in contract check fails on any other
 * option, so a new method cannot appear without the console offering it.
 */
export const CLAUDE_LOGIN_HELP_OPTIONS: Record<string, { method: RuntimeLoginMethod | null; note: string }> = {
  '--claudeai': { method: 'claude_account', note: 'the default method; the console runs it as `claude auth login`' },
  '--console': { method: 'console', note: 'offered' },
  '--sso': { method: 'sso', note: 'offered' },
  '--email': { method: null, note: 'pre-fills an address on the sign-in page; not a sign-in method' },
  '--help': { method: null, note: 'help' },
  '-h': { method: null, note: 'help' },
};

/** The options a CLI help text lists (lines that start with a flag; `-h, --help` gives both). */
export function helpOptions(text: string): string[] {
  return [...text.matchAll(/^\s+(-[A-Za-z0-9-]+(?:,\s*-[A-Za-z0-9-]+)*)/gm)].flatMap((match) => match[1]!.split(/,\s*/));
}

/** Options of `claude auth login --help` that the console neither offers nor knows to be a non-method. */
export const unofferedLoginOptions = (text: string) => helpOptions(text).filter((option) => !Object.hasOwn(CLAUDE_LOGIN_HELP_OPTIONS, option));

export function loginArgv(client: RuntimeClient, method: RuntimeLoginMethod): readonly string[] {
  const argv = LOGIN_TEMPLATES[client][method];
  if (!argv) throw new Error('No login template for this client and method');
  return argv;
}

/** Inputs of a run command; every value was checked by the protocol before it reaches a template. */
/**
 * `model` is the assistant's chosen model (F-027 AST-11): an id the protocol checked against `MODEL_ID` (it starts with a
 * letter or digit, so it is never a flag). Claude Code takes it as `--model <alias>`, Codex as `-m <id>`; absent, the CLI
 * uses its account's default, as it did before the assistant had a choice.
 */
/**
 * `webSearch` (#1065, C-29: the operator's web switch is on): Claude Code keeps exactly one built-in tool, its own `WebSearch`, which
 * searches at Anthropic through the Messages API it already uses (`WebFetch`, which would open pages from the runtime, is never kept);
 * Codex searches with its own search on OpenAI's cached index (`codexRunOverrides`). Pages are opened only by `flux_read_web` on the Flux
 * server (RT-4).
 */
export interface RunTemplateInput {
  tools: readonly string[]; caps: RunCaps; mcpConfigPath: string; mcpUrl: string; brief: string; model?: string | undefined; webSearch?: boolean;
  /** The CLI keeps its own shell and file tools (#1437, RT-5): only where the runtime has Flux's sandbox (sandbox.ts). */
  ownTools?: boolean;
  /** Codex only: this run's model catalog, the reviewed one cut down to what the account offers (#1332); default: the image's whole copy. */
  catalog?: string;
}

/** Claude Code's own web search tool (#1065). */
export const CLAUDE_WEB_SEARCH_TOOL = 'WebSearch';

/**
 * Claude Code's own shell and file tools a run keeps where the runtime has Flux's sandbox (#1437, RT-5). `--restricted` keeps the file
 * tools in the working directory, the run's scratch (observed with 2.1.285, 2026-11-13); `Bash` runs every command in Flux's sandbox
 * shell (`CLAUDE_CODE_SHELL`). Never `WebFetch`, `Task` or any other.
 */
export const CLAUDE_OWN_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep'] as const;
/** What `--allowedTools` lets them do without a prompt: any command (it runs sandboxed) and reading and editing in the working directory. */
export const CLAUDE_OWN_ALLOWED = ['Bash', 'Read(./**)', 'Edit(./**)'] as const;

export const RUN_TEMPLATES: { [C in RuntimeClient]: (input: RunTemplateInput) => string[] } = {
  claude_code: ({ tools, caps, mcpConfigPath, brief, model, webSearch, ownTools }) => [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--restricted', '--tools', [...(ownTools ? CLAUDE_OWN_TOOLS : []), ...(webSearch ? [CLAUDE_WEB_SEARCH_TOOL] : [])].join(','), '--disable-slash-commands',
    '--strict-mcp-config', '--mcp-config', mcpConfigPath,
    '--allowedTools', ...tools.map((tool) => `mcp__flux__${tool}`), ...(ownTools ? CLAUDE_OWN_ALLOWED : []), ...(webSearch ? [CLAUDE_WEB_SEARCH_TOOL] : []),
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--no-session-persistence', '--max-turns', String(caps.maxTurns), ...(model ? ['--model', model] : []), '--append-system-prompt', brief,
  ],
  // Codex (T6 #281): every default-on feature of the pinned version that is not reviewed as harmless is off
  // (CODEX_FEATURE_REVIEW), web search is on OpenAI's cached index with the web on and disabled with it off (#1065), analytics is off (so no telemetry host is needed), and
  // Flux is the only MCP server, required, with the exact non-empty tool list. The prompt is read from stdin
  // (`-`); Flux's brief is a developer message, so Codex keeps its own instructions.
  // With its own tools (#1437): Codex's own sandbox needs bubblewrap, which this container cannot run (observed with 0.160.1, 2026-11-13:
  // `workspace-write` fails every command and patch), so it runs `danger-full-access` inside Flux's sandbox (RT-5).
  codex: ({ tools, mcpUrl, brief, model, webSearch, catalog, ownTools }) => [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--sandbox', ownTools ? 'danger-full-access' : 'read-only', '--skip-git-repo-check',
    ...(model ? ['-m', model] : []), ...CODEX_FILE_STORE, ...codexRunOverrides(tools, mcpUrl, brief, webSearch, catalog, ownTools), '-',
  ],
  // Antigravity (C-82): everything else of a run (the Flux server and its token, the brief, the model, the prompt) goes over ACP, in memory.
  antigravity: () => [...ANTIGRAVITY_RUN],
};

/**
 * Claude Code's headless initialization, to read the models its account offers (#1332, F-022 amended): `--input-format stream-json` makes it
 * wait for control requests on standard input instead of a prompt, and its answer to one `initialize` request carries `models` (alias, resolved
 * model, display name, description), observed with 2.1.285 on 2026-11-12, without a model call. The supervisor sends that request, reads the
 * answer and ends the process. Built-in tools, slash commands and MCP servers stay off, as in a run; nothing is persisted.
 */
export const CLAUDE_MODELS_TEMPLATE: readonly string[] = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--restricted', '--tools', '',
  '--disable-slash-commands', '--strict-mcp-config', '--no-session-persistence',
];

/**
 * The pinned Codex's default-on features (codex-rs/features/src/lib.rs at rust-v0.160.1, c3e23d4, read
 * 2026-10-16) and what Flux does with each: `off` is passed as `-c features.<key>=false`; `kept` names why
 * it gives the run no tool, file, shell, network or sub-agent. `memories` is default-off and switched off
 * anyway (F-022). The contract test fails on a default-on feature this table does not name, so a new one
 * needs review before a new pin. `secret_auth_storage` is on only on Windows; the runtime is Linux. Features
 * the pinned `codex features list` shows as `removed` are not live and need no review. Checked against the
 * real pinned binary offline on 2026-10-16 (contract/check-codex.ts): every `off` feature is off except
 * `unified_exec` (`staysOn`), and `config/read` reflects the overrides.
 */
export const CODEX_FEATURE_REVIEW: Record<string, { action: 'off'; staysOn?: string } | { action: 'kept'; why: string } | { action: 'own_tools'; why: string }> = {
  daemon_auto_start: { action: 'off' }, view_image: { action: 'off' }, sleep_tool: { action: 'off' },
  shell_tool: { action: 'own_tools', why: 'on where the runtime has Flux\'s sandbox (#1437, RT-5): every command starts in its sandbox shell; off elsewhere' },
  unified_exec: { action: 'off', staysOn: 'the pinned Codex keeps it on whatever -c says (only managed requirements disable it: codex-rs core/src/tools/spec_plan.rs); '
    + 'with shell_tool off no command tool is registered at all (same function); with the run\'s own tools (#1437) its `exec_command` is the shell, '
    + 'which starts every command in Flux\'s sandbox shell, and the JSONL check stops a command that did not' },
  unified_exec_tty: { action: 'off' }, shell_snapshot: { action: 'off' }, code_mode_host: { action: 'off' },
  write_stdin_approval: { action: 'off' }, hooks: { action: 'off' }, worktrees: { action: 'off' }, multi_agent: { action: 'off' },
  apps: { action: 'off' }, tool_suggest: { action: 'off' }, plugins: { action: 'off' }, in_app_browser: { action: 'off' },
  in_app_chat: { action: 'off' }, in_app_dictation: { action: 'off' }, in_app_local_automation: { action: 'off' }, in_app_updates: { action: 'off' },
  browser_use: { action: 'off' }, browser_use_full_cdp_access: { action: 'off' }, browser_use_external: { action: 'off' }, computer_use: { action: 'off' },
  remote_plugin: { action: 'off' }, plugin_sharing: { action: 'off' }, image_generation: { action: 'off' }, skill_mcp_dependency_install: { action: 'off' },
  skill_search: { action: 'off' }, mentions_v2: { action: 'off' }, guardian_approval: { action: 'off' }, goals: { action: 'off' },
  tool_call_mcp_elicitation: { action: 'off' }, auth_elicitation: { action: 'off' }, fast_mode: { action: 'off' }, realtime_conversation: { action: 'off' },
  workspace_dependencies: { action: 'off' }, memories: { action: 'off' },
  content_item_kinds: { action: 'kept', why: 'how message content is encoded for the model; no tool' },
  enable_request_compression: { action: 'kept', why: 'compresses requests to the vendor; no tool' },
  unbounded_connection_retries: { action: 'kept', why: 'retry policy only; the slot\'s no-event and wall-clock timeouts bound the run' },
  system_proxy_fallback: { action: 'kept', why: 'proxy discovery only; the slot sets HTTPS_PROXY to runtime-egress, its only route' },
  compaction_image_budget: { action: 'kept', why: 'context compaction budget; no tool' },
  guardian_reuse_parent_compaction: { action: 'kept', why: 'applies only to guardian reviews, which guardian_approval=false turns off' },
};

/**
 * Flux's copy of the pinned Codex's model catalog, in the runtime image (docker/Dockerfile `codex-catalog`); every Codex run passes a cut of
 * it as `model_catalog_json` (#1127), cut down to the models the account offers (#1332, `catalogForAccount`), so it offers none the account lacks. The pinned catalog (codex-rs `models-manager/models.json` at rust-v0.160.1, sha256 fd219bd9…,
 * read 2026-11-09) gives every model Flux offers `tool_mode: "code_mode_only"`: Codex then offers MCP tools only inside its code mode
 * `exec` tool, which needs the code-mode host Flux keeps off (RT-5: no code execution), so a run had no Flux tool at all and its first
 * JSONL item was an `error`. `requested_tool_mode` (codex-rs core/src/tools/mod.rs) takes the catalog's `tool_mode` before any
 * feature, and nothing but a catalog sets it; a configured catalog is authoritative, so ChatGPT's live catalog cannot replace it
 * (model-provider/src/provider.rs `create_models_manager`: a `StaticModelsManager`).
 */
export const CODEX_MODEL_CATALOG = '/opt/flux-runtime/codex/models.json';

/**
 * What Flux sets in every entry of that catalog, and why (#1127). Everything else (instructions, context window, reasoning levels)
 * stays the vendor's. Checked against the real pinned CLI (scripts/check_cli_runtime.sh): the model is offered exactly the run's Flux
 * tools in the `mcp__flux` namespace plus Codex's own MCP resource readers, which no catalog key or setting removes. Their calls reach
 * only Flux's run server, which has no resources, and the run reader lets them through (#1165, RT-5: `codexResourceReader`).
 */
export const CODEX_MODEL_REVIEW = {
  /** Flux's MCP tools as plain function tools, not inside code mode's `exec` (codex-rs core/src/tools/spec_plan.rs). */
  tool_mode: 'direct',
  /** `v2` offers the `collaboration` tools (spawn_agent, send_message, …) whatever `features.multi_agent` says: no sub-agents. */
  multi_agent_version: null, multi_agent_reasoning_effort: null,
  /** `send_user_message_async` and `clock`. */
  experimental_supported_tools: [],
  /** No tool search. Web search is the run's own switch (`web_search`, #1065): cached with the web on. The shell and `apply_patch` stay the vendor's: a run without its own tools turns them off in its own catalog (`CODEX_NO_OWN_TOOLS`, #1437). */
  supports_search_tool: false,
} as const;

/** What a run's catalog sets where the runtime has no sandbox (#1437): no shell and no file edits, as before. */
export const CODEX_NO_OWN_TOOLS = { apply_patch_tool_type: null, shell_type: 'disabled' } as const;

/** The vendor catalog with Flux's review applied to every model; anything that is not a catalog is refused. */
export function fluxCodexCatalog(vendor: unknown): { models: Record<string, unknown>[] } {
  const full = fluxCodexCatalogShape(vendor);
  return { ...full, models: full.models.map((model) => ({ ...model, ...CODEX_MODEL_REVIEW })) };
}

/**
 * The reviewed catalog cut down to the models the account offers (#1332): a run's catalog is authoritative (a configured one replaces the
 * account's own), so it must hold no model the account lacks. Null when none of the account's models is in it.
 */
export function catalogForAccount(catalog: unknown, accountModels: readonly string[], ownTools = false): { models: Record<string, unknown>[] } | null {
  const full = fluxCodexCatalogShape(catalog);
  const offered = new Set(accountModels);
  const kept = full.models.filter((model) => offered.has(model.slug as string)).map((model) => (ownTools ? model : { ...model, ...CODEX_NO_OWN_TOOLS }));
  return kept.length ? { ...full, models: kept } : null;
}

function fluxCodexCatalogShape(value: unknown): { models: Record<string, unknown>[] } {
  const models = typeof value === 'object' && value !== null && Array.isArray((value as { models?: unknown }).models) ? (value as { models: unknown[] }).models : null;
  if (!models?.length || !models.every((model) => typeof model === 'object' && model !== null && typeof (model as { slug?: unknown }).slug === 'string')) {
    throw new Error('Not a Codex model catalog');
  }
  return { ...(value as object), models: models as Record<string, unknown>[] };
}

/**
 * Codex's own web search with the web on (#1065, RT-5): on OpenAI's cached index (`web_search="cached"`: `external_web_access` false, no
 * live page request), at OpenAI through the host the CLI already uses. With the web off it is disabled. The JSONL check accepts its
 * `web_search` items only then.
 */
export const CODEX_WEB_SEARCH_ON = ['web_search="cached"'] as const;

/** The reviewed features off, no web search, no analytics and no update check: what every Codex process of Flux (a run, a read) is started with. */
function codexBaseValues(webSearch: boolean, ownTools = false): string[] {
  const features = Object.entries(CODEX_FEATURE_REVIEW).filter(([, review]) => review.action !== 'kept')
    .map(([key, review]) => `features.${key}=${review.action === 'own_tools' && ownTools}`);
  return [...features, ...(webSearch ? CODEX_WEB_SEARCH_ON : ['web_search="disabled"']), 'analytics.enabled=false', 'check_for_update_on_startup=false'];
}

/**
 * The `-c` overrides of the app-server that lists the account's models (#1332): the reviewed features off like a run's, and no catalog, so
 * `model/list` is the account's own and not Flux's copy (a configured catalog is authoritative: it would answer with Flux's own).
 */
export const codexListOverrides = (): string[] => codexBaseValues(false).flatMap((value) => ['-c', value]);

/**
 * The `-c` overrides of a Codex run, in order. Values are TOML: strings as JSON strings, the tool list as an array. `catalog` is the run's model
 * catalog (#1332): the reviewed copy cut down to the account's models; the image's whole copy where a check has no account.
 */
export function codexRunOverrides(tools: readonly string[], mcpUrl: string, brief: string, webSearch = false, catalog: string = CODEX_MODEL_CATALOG, ownTools = false): string[] {
  if (!tools.length) throw new Error('A Codex run needs a non-empty tool list');
  return [
    ...codexBaseValues(webSearch, ownTools),
    // #1127: Flux's reviewed catalog (direct tools, no sub-agents), and no `request_user_input` (nobody answers a run's questions).
    `model_catalog_json=${JSON.stringify(catalog)}`,
    'tools.experimental_request_user_input.enabled=false',
    `developer_instructions=${JSON.stringify(brief)}`,
    `mcp_servers.flux.url=${JSON.stringify(mcpUrl)}`,
    'mcp_servers.flux.bearer_token_env_var="FLUX_RUN_TOKEN"',
    'mcp_servers.flux.required=true',
    `mcp_servers.flux.enabled_tools=${JSON.stringify(tools)}`,
    // Flux decides what waits for the owner (F-036 AG-3), as Claude Code's `--permission-mode dontAsk` with `--allowedTools` leaves it to
    // Flux: without this, `codex exec` (approval policy never) refuses every Flux tool that is not read-only (codex-rs
    // core/src/mcp_tool_call.rs `request_mcp_tool_user_approval`).
    'mcp_servers.flux.default_tools_approval_mode="approve"',
  ].flatMap((value) => ['-c', value]);
}

/** Every flag (and the subcommand whose help lists it) that a template passes; for the contract check. */
export const TEMPLATE_FLAGS: { client: RuntimeClient; help: readonly string[]; flags: readonly string[]; optional?: readonly string[] }[] = [
  { client: 'claude_code', help: ['--help'], flags: ['--print', '--output-format', '--verbose', '--include-partial-messages', '--restricted', '--tools',
    '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', '--allowedTools', '--permission-mode', '--permission-prompts',
    '--no-session-persistence', '--max-turns', '--append-system-prompt', '--model', '--input-format'] },
  { client: 'claude_code', help: ['auth', 'login', '--help'], flags: ['--console', '--sso'] },
  { client: 'claude_code', help: ['auth', '--help'], flags: ['login', 'logout', 'status'] },
  { client: 'codex', help: ['exec', '--help'], flags: ['--json', '--ephemeral', '--ignore-user-config', '--sandbox', '--skip-git-repo-check', '--config', '--model'] },
  { client: 'codex', help: ['login', '--help'], flags: ['--device-auth', '--with-api-key', 'status'], optional: ['--with-access-token'] },
  { client: 'codex', help: ['--help'], flags: ['login', 'logout', 'exec', 'app-server', 'features', '--config'] },
  { client: 'antigravity', help: ['--help'], flags: ['--agent', 'acp', 'usage'] },
];

/**
 * The CLI's whole environment: built here, never inherited. The supervisor's own variables (its slot
 * secret among them) never reach a CLI; nor does anything from a request except, for a run, the run
 * token in `FLUX_RUN_TOKEN` (T5).
 */
/**
 * What a run with its own tools adds to the CLI's environment (#1437): the scratch as its `TMPDIR` (Claude Code's `Bash` writes its working
 * directory there after every command, which the sandbox shell may only do in the scratch) and as the sandbox's `FLUX_SANDBOX_DIR`, and the
 * sandbox shell as the CLI's shell: Claude Code's `CLAUDE_CODE_SHELL`, the first `bash` on Codex's `PATH` (codex-rs `shell_detect.rs`: a user
 * id without a passwd entry gets the first `bash` on `PATH`).
 */
export function sandboxEnvironment(client: RuntimeClient, scratch: string, sandbox: { shell: string; bin: string }, brokerSocket: string): Record<string, string> {
  // The broker's socket (#1437): the sandbox under the name bash hands each command to it, since the CLI's domain may start no shell itself.
  const base = { FLUX_SANDBOX_DIR: scratch, TMPDIR: scratch, FLUX_SANDBOX_BROKER: brokerSocket };
  if (client === 'claude_code') return { ...base, CLAUDE_CODE_SHELL: sandbox.shell };
  // Antigravity's `run_command` runs `bash -c` from `PATH` as Codex does (observed with 1.5.26, 2026-12-08). It puts its own
  // `~/.gemini/antigravity-cli/bin` first, which holds only its `agentapi` script and is never executable in its domain.
  return { ...base, PATH: `${sandbox.bin}:${client === 'codex' ? '/opt/flux-runtime/codex/bin' : '/opt/flux-tools/antigravity'}:/usr/local/bin:/usr/bin:/bin` };
}

export function cliEnvironment(client: RuntimeClient, bindingDir: string, egressHost: string, extra: Record<string, string> = {}): Record<string, string> {
  const proxy = `http://${egressHost}:3128`;
  const base: Record<string, string> = {
    PATH: '/opt/flux-tools/claude/bin:/opt/flux-runtime/codex/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: `${bindingDir}/home`,
    LANG: 'C.UTF-8',
    TMPDIR: `${bindingDir}/tmp`,
    HTTPS_PROXY: proxy, https_proxy: proxy,
    NO_PROXY: egressHost, no_proxy: egressHost,
  };
  const own: Record<RuntimeClient, Record<string, string>> = {
    claude_code: {
      CLAUDE_CONFIG_DIR: `${bindingDir}/${CLIENT_DIRS.claude_code}`,
      DISABLE_UPDATES: '1', DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    },
    codex: { CODEX_HOME: `${bindingDir}/${CLIENT_DIRS.codex}` },
    // C-82: its own home is its HOME; its embedded ripgrep, which it would unpack into that home and run, stays off (the home is never
    // executable in its domain); no colour codes in what the console relays.
    antigravity: { HOME: `${bindingDir}/${CLIENT_DIRS.antigravity}`, ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP: 'true', NO_COLOR: '1' },
  };
  return { ...base, ...own[client], ...extra };
}
