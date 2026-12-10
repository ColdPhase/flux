import Anthropic from '@anthropic-ai/sdk';
import { AI_PROVIDERS, PROMPT_CACHE_RATES } from '@flux/contracts';
import { WebSearchRefusedError, type PersonalCompute, type PersonalComputeRequest, type PersonalComputeResult } from '@flux/core';
import { PUBLIC_ONLY, type AiEndpointPolicy } from './endpoint-policy.js';
import { endpointRefusal, guardedFetch } from './guarded-fetch.js';
import { checkRequestLimits, PersonalKeyUnavailableError, type PersonalKeyResolver } from './limits.js';
import { anthropicSearchRefusal } from './errors.js';
import { anthropicMessages, anthropicText, anthropicToolCalls, anthropicTools, anthropicWebSearch } from './tool-wire.js';

// The Anthropic Messages adapter behind core's `PersonalCompute` port (#68, O-008 §3–§4; F-020).
// One run is one Messages request on the connection's model with `max_tokens` 1500, low effort and
// no tools (with `request.tools`, F-027 AST-8, one turn of the worker's loop: the Flux tools in
// `tools`, the earlier turns and their `tool_result`s in `messages`, no `tool_choice` but `none` on a run's last request (#1410); with
// `request.cache`, #1410, the cache marks of `promptOf`; with `request.webSearch`, #954, also Anthropic's own
// `web_search` server tool); the optional preflight uses the token-counting endpoint, which may only raise the Flux
// estimate. The SDK's automatic retries are off, a stop aborts the HTTP request through the
// AbortSignal, the transport is the guarded fetch every adapter uses (which hands a streamed answer over as it arrives, #1248), and every failure maps to
// the port's closed set of reasons with a billing hint. The key is resolved from the connection's
// opaque `keyRef` only for the request at hand and is never logged, returned or kept.

export { PersonalKeyUnavailableError, type PersonalKeyResolver };

export interface AnthropicPersonalComputeOptions {
  /** The instance operator's provider switch (O-008 §6). */
  enabled: boolean;
  resolveKey: PersonalKeyResolver;
  /** Defaults to the public API. Set explicitly so an `ANTHROPIC_BASE_URL` in the environment never redirects keys. */
  baseURL?: string;
  /** Per request; timeouts are not retried. */
  timeoutMs?: number;
  /** The endpoint policy of the transport; public HTTPS only by default. */
  policy?: AiEndpointPolicy;
  maxResponseBytes?: number;
}

type StopReason = Extract<PersonalComputeResult, { kind: 'completed' }>['stopReason'];

function stopReason(value: Anthropic.StopReason | null): StopReason {
  switch (value) {
    // The context window ends the output early as the output limit does: shown as truncated.
    case 'max_tokens': case 'model_context_window_exceeded': return 'max_tokens';
    case 'stop_sequence': return 'stop_sequence';
    case 'refusal': return 'refusal';
    // `tool_use` is read by the caller, which checks that tools were offered and that a call is complete.
    case 'tool_use': return 'tool_use';
    // `pause_turn` belongs to the server tools: only the web search is ever offered (#954). Searches are not limited (#1113), so a request
    // that searches ten times in one turn pauses at the server's own loop limit. The run's loop sends the paused answer back to go on
    // (#1116); it is never the answer.
    case 'pause_turn': return 'pause_turn';
    default: return 'end_turn';
  }
}

/**
 * The failure of one dispatch. `billed: 'none'` only when nothing was sent: no usable key, an
 * endpoint the policy refused (and the O-008 limits, which throw before a key is resolved). Once a
 * request has reached the provider, no published guarantee says a rejected one is free (checked
 * 2026-09-30: the error and pricing references define 429/529/4xx but promise no billing outcome),
 * so every post-entry failure — 4xx, 429, 529/503, 5xx, timeouts, lost connections and aborts — is
 * `unknown` and the reservation stays counted against the owner's cap (O-008 §3). 503 and 529 are
 * `overloaded` on every wire format.
 */
export function failureOf(error: unknown, signal: AbortSignal): Extract<PersonalComputeResult, { kind: 'failed' }> {
  if (error instanceof PersonalKeyUnavailableError || endpointRefusal(error)) return { kind: 'failed', reason: 'provider_error', billed: 'none' };
  if (error instanceof Anthropic.APIUserAbortError || signal.aborted) return { kind: 'failed', reason: 'aborted', billed: 'unknown' };
  if (error instanceof Anthropic.APIConnectionTimeoutError) return { kind: 'failed', reason: 'timeout', billed: 'unknown' };
  if (error instanceof Anthropic.APIConnectionError) return { kind: 'failed', reason: 'provider_error', billed: 'unknown' };
  if (error instanceof Anthropic.RateLimitError) return { kind: 'failed', reason: 'rate_limited', billed: 'unknown' };
  // The key was refused, not the model (#1594).
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) return { kind: 'failed', reason: 'provider_error', billed: 'unknown', keyRefused: true };
  // The organization's API credits ran out, monthly plan credits included (CA-3): one line, and nothing switches.
  if (error instanceof Anthropic.BadRequestError && /credit balance/i.test(error.message)) return { kind: 'failed', reason: 'no_credits', billed: 'none' };
  if (error instanceof Anthropic.APIError && (error.status === 529 || error.status === 503)) return { kind: 'failed', reason: 'overloaded', billed: 'unknown' };
  return { kind: 'failed', reason: 'provider_error', billed: 'unknown' };
}

/**
 * Anthropic's own web search (#954, C-29): the basic `web_search_20250305`, which every Claude model and platform has (dynamic
 * filtering runs the search from code execution, needs Claude 4.6 or later and is not offered on every platform). An agent searches as much as
 * its question needs (founder direction 2026-11-09, #1113): each `flux_web_search` is one request of at most a few searches (`max_uses`,
 * #1441), held for that bound, and each search is charged as the response reports it.
 * No domain list and no location: the agent searches the whole web, like a person would.
 */
export const ANTHROPIC_WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search' } as const;

const EPHEMERAL = { type: 'ephemeral' } as const;

/**
 * The tools of a request on the wire: the Flux tools, and Anthropic's own web search when the run is offered it. A request that asks
 * for caching (#1410) marks the last Flux tool: the definitions are the same in every request of an agent's runs, so they are read
 * from the cache across runs too. The last request of a run offers none to call (`tool_choice: none`), but still carries them.
 */
const toolsOf = (request: PersonalComputeRequest) => {
  // `flux_web_search`'s request (#1441): the search alone, with its bound number of searches.
  const search = request.webSearch ? [{ ...ANTHROPIC_WEB_SEARCH_TOOL, ...(request.webSearchMaxUses ? { max_uses: request.webSearchMaxUses } : {}) }] : [];
  if (!request.tools?.length) return search.length ? { tools: search as unknown as Anthropic.Tool[] } : {};
  const flux = anthropicTools(request.tools);
  if (request.cache) flux[flux.length - 1] = { ...flux.at(-1)!, cache_control: EPHEMERAL };
  return { tools: [...flux, ...search] as unknown as Anthropic.Tool[],
    ...(request.answerNow ? { tool_choice: { type: 'none' } as const } : {}) };
};

/**
 * The brief, and with caching (#1410) the cache marks: one after the brief (the tool definitions and the brief stay the same in every
 * request of a run) and the top-level one that Anthropic moves to the end of the conversation as it grows, so each request reads all
 * that the one before it sent. Three of the four marks a request may carry.
 */
const promptOf = (request: PersonalComputeRequest) => ({
  system: request.cache ? [{ type: 'text' as const, text: request.system, cache_control: EPHEMERAL }] : request.system,
  messages: anthropicMessages(request.input, request.turns, request.answerNow, request.images) as unknown as Anthropic.MessageParam[],
  ...toolsOf(request),
  // A run's last request changes `tool_choice`, which Anthropic's messages cache does not survive, and no request reads after it: the
  // conversation is not written to the cache there (a write costs 1.25×), only the tools and the brief stay marked.
  ...(request.cache && !request.answerNow ? { cache_control: EPHEMERAL } : {}),
});

export function anthropicPersonalCompute({ enabled, resolveKey, baseURL = AI_PROVIDERS.anthropic.baseUrl!, timeoutMs = 120_000,
  policy = PUBLIC_ONLY, maxResponseBytes = 1_000_000 }: AnthropicPersonalComputeOptions): PersonalCompute {
  // The SDK's own timeout fires first and maps to `timeout`; the transport's is a backstop.
  const fetch = guardedFetch(policy, { timeoutMs: timeoutMs + 5_000, maxResponseBytes });
  async function client(keyRef: string) {
    const apiKey = await resolveKey(keyRef);
    if (!apiKey) throw new PersonalKeyUnavailableError();
    // One client per request: each run uses its owner's own key. Retries are off (O-008 §4).
    return new Anthropic({ apiKey, authToken: null, baseURL, maxRetries: 0, timeout: timeoutMs, fetch });
  }

  return {
    enabled,

    async countInputTokens(request) {
      checkRequestLimits(request, 'anthropic_messages');
      const api = await client(request.connection.keyRef);
      try {
        const { cache_control: _mark, ...prompt } = promptOf(request);
        void _mark;
        const counted = await api.messages.countTokens({ model: request.model, ...prompt });
        return counted.input_tokens;
      } catch (error) {
        // The count carries the search tool too, so an organization that turned search off refuses it here first (#954, the review of
        // #1073): the caller counts again without the search.
        if (request.webSearch && error instanceof Anthropic.BadRequestError && anthropicSearchRefusal(error.error)) throw new WebSearchRefusedError();
        throw error;
      }
    },

    async dispatch(request, signal, onText) {
      // A request outside the limits is never sent, so it costs nothing.
      try { checkRequestLimits(request, 'anthropic_messages'); } catch { return { kind: 'failed', reason: 'provider_error', billed: 'none' }; }
      try {
        const api = await client(request.connection.keyRef);
        const params = {
          model: request.model,
          max_tokens: request.maxTokens,
          ...promptOf(request),
          output_config: { effort: request.effort },
        };
        // With a reader of the words as they come (#1248) the same request is streamed: its final message is the same answer, with the
        // same usage, stop reason and blocks, so everything below reads it as it reads a whole one.
        const message = onText ? await (() => {
          const stream = api.messages.stream(params, { signal });
          stream.on('text', (delta) => { try { onText(delta); } catch { /* the view only */ } });
          return stream.finalMessage();
        })() : await api.messages.create(params, { signal });
        const text = anthropicText(message.content);
        // The whole prompt is the uncached input, what was written to the cache and what was read from it (#1410); the writes and the
        // reads are charged at their rates of the input price (`PROMPT_CACHE_RATES`). A request that asked for no caching is charged a
        // write at the write rate and a read at the full price, should the provider cache anyway.
        const usage = message.usage;
        const written = usage.cache_creation_input_tokens ?? 0;
        const read = usage.cache_read_input_tokens ?? 0;
        const inputTokens = usage.input_tokens + written + read;
        if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(usage.output_tokens) || !Number.isSafeInteger(written) || !Number.isSafeInteger(read)
          || written < 0 || read < 0) throw new Error('The provider reported no usable usage');
        const rates = PROMPT_CACHE_RATES.anthropic!;
        const cache = written || read ? { cache: { readTokens: read, writeTokens: written, readRate: request.cache ? rates.read : 1, writeRate: rates.write } } : {};
        // Each search is billed on top of the tokens (#954); a count that is not a whole number is no usable usage either.
        const webSearches = (usage as { server_tool_use?: { web_search_requests?: unknown } | null }).server_tool_use?.web_search_requests ?? 0;
        if (typeof webSearches !== 'number' || !Number.isSafeInteger(webSearches) || webSearches < 0) throw new Error('The provider reported no usable usage');
        const found = request.webSearch ? anthropicWebSearch(message.content) : undefined;
        // A call counts only when tools were offered and the answer stopped to use them: one cut off
        // by `max_tokens` can hold a partial `tool_use` block, which is never executable.
        const calls = request.tools?.length && message.stop_reason === 'tool_use' ? anthropicToolCalls(message.content) : [];
        // A paused turn is sent back whole to go on: only a request that offered the search can pause, and only with something to send.
        const paused = request.webSearch === true && message.stop_reason === 'pause_turn' && message.content.length > 0;
        const reason: StopReason = calls.length ? 'tool_use' : paused ? 'pause_turn' : message.stop_reason === 'tool_use' || message.stop_reason === 'pause_turn' ? 'end_turn' : stopReason(message.stop_reason);
        return { kind: 'completed', text, stopReason: reason, usage: { inputTokens, outputTokens: usage.output_tokens, ...(webSearches ? { webSearches } : {}), ...cache },
          ...(calls.length || paused ? { ...(calls.length ? { toolCalls: calls } : {}), replay: message.content } : {}), ...(found ? { webSearch: found } : {}) };
      } catch (error) {
        // An organization whose admin turned web search off refuses every request that offers it with a 400 (#954): not billed, and
        // the tool loop sends the request again without the search.
        if (request.webSearch && error instanceof Anthropic.BadRequestError && anthropicSearchRefusal(error.error))
          return { kind: 'failed', reason: 'provider_error', billed: 'none', searchRefused: true };
        return failureOf(error, signal);
      }
    },
  };
}
