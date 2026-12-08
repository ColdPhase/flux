-- Antigravity, Google's plan CLI, as the third plan client of the agent runtime (C-82, #1645). A person signs in to their own Google
-- account in Connect AI and their agents run in Google's unmodified `agy`, as they do in Claude Code and Codex.
--
-- Only CHECK constraints change; no row changes and no column is added. The three that name the plan clients widen to `antigravity`,
-- the list of sign-in methods widens to Antigravity's one (`google_account`), and a third per-client method CHECK joins Claude Code's
-- and Codex's. Existing rows keep their `claude_code` or `codex` and their methods, so every row of v0.2.0 to v0.2.2 still passes.
-- An agent on the Google plan records provider `gemini`, which `assistant_settings_provider_check` and `personal_runs_provider_check`
-- already allow; the code that reads a plan's CLI from its provider changes, the data does not.

ALTER TABLE public.agent_runtime_auth_operations DROP CONSTRAINT agent_runtime_auth_operations_client_check;
ALTER TABLE public.agent_runtime_auth_operations ADD CONSTRAINT agent_runtime_auth_operations_client_check
  CHECK (client = ANY (ARRAY['claude_code'::text, 'codex'::text, 'antigravity'::text]));

ALTER TABLE public.agent_runtime_client_history DROP CONSTRAINT agent_runtime_client_history_client_check;
ALTER TABLE public.agent_runtime_client_history ADD CONSTRAINT agent_runtime_client_history_client_check
  CHECK (client = ANY (ARRAY['claude_code'::text, 'codex'::text, 'antigravity'::text]));

ALTER TABLE public.agent_runtime_connections DROP CONSTRAINT agent_runtime_connections_client_check;
ALTER TABLE public.agent_runtime_connections ADD CONSTRAINT agent_runtime_connections_client_check
  CHECK (client = ANY (ARRAY['claude_code'::text, 'codex'::text, 'antigravity'::text]));

ALTER TABLE public.agent_runtime_connections DROP CONSTRAINT agent_runtime_connections_sign_in_method_check;
ALTER TABLE public.agent_runtime_connections ADD CONSTRAINT agent_runtime_connections_sign_in_method_check
  CHECK (sign_in_method = ANY (ARRAY['claude_account'::text, 'console'::text, 'sso'::text, 'device_code'::text, 'api_key'::text,
    'access_token'::text, 'google_account'::text]));
ALTER TABLE public.agent_runtime_connections ADD CONSTRAINT agent_runtime_connections_antigravity_method_check
  CHECK ((client <> 'antigravity'::text) OR (sign_in_method IS NULL) OR (sign_in_method = 'google_account'::text));
