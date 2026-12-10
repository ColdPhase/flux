import { AI_PROVIDERS, OPENROUTER_WEB_PLUGIN, type AiProviderKind } from '@flux/contracts';
import type { PersonalTool, PersonalToolCall, PersonalTurn, WebSearchFound } from '@flux/core';
import { MalformedResponseError } from './errors.js';
import { endpointRefusal, ResponseTooLargeError, type GuardedFetch } from './guarded-fetch.js';
import { chatMessages, chatToolCalls, chatTools } from './tool-wire.js';

// The OpenAI-compatible Chat Completions wire format (F-020): OpenRouter, Gemini's (OpenAI itself speaks the Responses API since #954)
// OpenAI-compatible endpoint and self-hosted servers (Ollama, vLLM, LM Studio, gateways). A small
// fetch client instead of a vendor SDK: one POST per request with no retries, an explicit base URL
// (no environment variable is read, so none can redirect a key), the guarded transport, and a
// closed mapping of every outcome. Error bodies are never read into errors or logs.

/**
 * The output bound's field name. OpenAI's reasoning models accept only `max_completion_tokens`
 * (which includes reasoning tokens); the other compatible servers document `max_tokens`.
 */
const MAX_TOKENS_FIELD: Record<Exclude<AiProviderKind, 'anthropic'>, 'max_tokens' | 'max_completion_tokens'> = {
  openai: 'max_completion_tokens', openrouter: 'max_tokens', gemini: 'max_tokens', openai_compatible: 'max_tokens',
};

/** A provider answer outside 2xx (including a redirect, which is never followed). The body is not kept. */
export class ProviderHttpError extends Error {
  constructor(readonly status: number) {
    super(`The provider answered HTTP ${status}`);
    this.name = 'ProviderHttpError';
  }
}

export { MalformedResponseError };

/** Where a Chat Completions request goes: the owner's URL for a compatible endpoint, else the provider's fixed URL. */
export function chatBaseUrl(provider: AiProviderKind, connectionBaseUrl: string | null, overrides: Partial<Record<AiProviderKind, string>> = {}): string | null {
  if (AI_PROVIDERS[provider].wire !== 'openai_chat_completions') return null;
  if (provider === 'openai_compatible') return connectionBaseUrl;
  return overrides[provider] ?? AI_PROVIDERS[provider].baseUrl;
}

export interface ChatRequest {
  provider: AiProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  user: string;
  maxTokens: number;
  /** A JSON schema the answer must follow (the comparison's structured answer); plain text otherwise. */
  schema?: { name: string; schema: unknown };
  /** The Flux tools of a run with a tool loop (F-027 AST-8), and the earlier turns with their results. Resent on every request. */
  tools?: readonly PersonalTool[];
  turns?: readonly PersonalTurn[];
  /** A run's last request (#1410): no tool may be called (`tool_choice: none`), and Flux's words follow the last results. */
  answerNow?: string;
  /** The request's own pictures (C-91, #1580), as `image_url` parts of its user message. */
  images?: Parameters<typeof chatMessages>[4];
  /**
   * OpenRouter's web search (#1585, C-72): `flux_web_search`'s one request carries OpenRouter's `web` plugin (`OPENROUTER_WEB_PLUGIN`), which
   * searches once before the model answers and returns its sources as `url_citation` annotations. Only OpenRouter, and never with tools.
   */
  webSearch?: boolean;
  signal: AbortSignal;
}

export type ChatStopReason = 'end_turn' | 'max_tokens' | 'refusal' | 'tool_use';

export interface ChatResult {
  text: string;
  stopReason: ChatStopReason;
  usage: { inputTokens: number; outputTokens: number; reportedCostMicros?: number; webSearches?: number };
  /** Only with `stopReason: 'tool_use'`. `replay` is the provider's assistant message, sent back unchanged with the results. */
  toolCalls?: PersonalToolCall[];
  replay?: unknown;
  /** What OpenRouter's search found: the addresses of its `url_citation` annotations, each a result the answer cites. */
  webSearch?: WebSearchFound;
}

/** The addresses of a message's `url_citation` annotations (OpenRouter's documented shape: `{ type, url_citation: { url, title, content } }`). */
function citedAddresses(message: unknown): string[] {
  const annotations = message && typeof message === 'object' ? (message as { annotations?: unknown }).annotations : null;
  if (!Array.isArray(annotations)) return [];
  return annotations.flatMap((annotation) => {
    const cited = annotation && typeof annotation === 'object' && (annotation as { type?: unknown }).type === 'url_citation'
      ? (annotation as { url_citation?: { url?: unknown } }).url_citation : null;
    return typeof cited?.url === 'string' ? [cited.url] : [];
  });
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  // Some servers return content parts; only text parts are an answer.
  if (Array.isArray(content)) return content.flatMap((part) => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
    && typeof (part as { text?: unknown }).text === 'string' ? [(part as { text: string }).text] : [])).join('\n').trim();
  return '';
}

const tokens = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** Sends one Chat Completions request and maps its answer. Throws the typed errors above. */
export async function chatCompletion(fetch: GuardedFetch, request: ChatRequest): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: chatMessages(request.system, request.user, request.turns, request.answerNow, request.images),
    ...(request.tools?.length ? { tools: chatTools(request.tools), ...(request.answerNow ? { tool_choice: 'none' } : {}) } : {}),
    [MAX_TOKENS_FIELD[request.provider as Exclude<AiProviderKind, 'anthropic'>] ?? 'max_tokens']: request.maxTokens,
  };
  if (request.schema) body.response_format = { type: 'json_schema', json_schema: { name: request.schema.name, strict: true, schema: request.schema.schema } };
  // OpenRouter reports each response's cost in `usage.cost` (its usage accounting).
  if (AI_PROVIDERS[request.provider].reportsCost) body.usage = { include: true };
  const search = request.webSearch === true;
  if (search) {
    if (request.provider !== 'openrouter' || request.tools?.length) throw new Error('Web search on Chat Completions is OpenRouter\'s, alone');
    body.plugins = [OPENROUTER_WEB_PLUGIN];
  }
  // The trailing slashes of the base go without a regular expression (no backtracking on a long run of them).
  let base = request.baseUrl;
  while (base.endsWith('/')) base = base.slice(0, -1);
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST', signal: request.signal,
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${request.apiKey}` },
    body: JSON.stringify(body),
  });
  if (response.status < 200 || response.status > 299) throw new ProviderHttpError(response.status);
  let parsed: { choices?: unknown; usage?: Record<string, unknown> };
  try { parsed = await response.json() as typeof parsed; } catch { throw new MalformedResponseError('not JSON'); }
  const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] as { message?: { content?: unknown; refusal?: unknown; tool_calls?: unknown }; finish_reason?: unknown } | undefined : undefined;
  const inputTokens = tokens(parsed?.usage?.prompt_tokens);
  const outputTokens = tokens(parsed?.usage?.completion_tokens);
  if (!choice || inputTokens === null || outputTokens === null) throw new MalformedResponseError('no choice or usage');
  const refused = (typeof choice.message?.refusal === 'string' && choice.message.refusal.trim() !== '') || choice.finish_reason === 'content_filter';
  const cutOff = choice.finish_reason === 'length';
  // Tool calls count only when tools were offered and the answer was neither refused nor cut off: a
  // partial call (its arguments may be cut mid-string) is never executable. Many compatible servers
  // end such an answer with `stop`, so any complete list of calls counts, not only `tool_calls`.
  const toolCalls = request.tools?.length && !refused && !cutOff ? chatToolCalls(choice.message) : [];
  const stopReason: ChatStopReason = refused ? 'refusal' : cutOff ? 'max_tokens' : toolCalls.length ? 'tool_use' : 'end_turn';
  const cost = parsed.usage?.cost;
  const reportedCostMicros = AI_PROVIDERS[request.provider].reportsCost && typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
    ? Math.ceil(cost * 1_000_000) : undefined;
  // The plugin searches once for each request that carries it, and OpenRouter charges that search whatever it found.
  const cited = search ? citedAddresses(choice.message) : [];
  return { text: refused ? '' : textOf(choice.message?.content), stopReason,
    usage: { inputTokens, outputTokens, ...(reportedCostMicros !== undefined ? { reportedCostMicros } : {}), ...(search ? { webSearches: 1 } : {}) },
    ...(stopReason === 'tool_use' ? { toolCalls, replay: choice.message } : {}),
    ...(search ? { webSearch: { queries: [], results: cited, cited } } : {}) };
}

export type ChatFailureReason = 'rate_limited' | 'overloaded' | 'provider_error' | 'timeout' | 'aborted';

/**
 * The closed failure set of the wire format, with the same billing hints as the Anthropic adapter:
 * `none` only when nothing was sent (a refused endpoint); every failure after the request may have
 * reached the provider is `unknown`.
 */
export function chatFailureOf(error: unknown, signal: AbortSignal): { reason: ChatFailureReason; billed: 'none' | 'unknown'; keyRefused?: true } {
  if (endpointRefusal(error)) return { reason: 'provider_error', billed: 'none' };
  if (signal.aborted) return { reason: 'aborted', billed: 'unknown' };
  if (error instanceof DOMException && error.name === 'TimeoutError') return { reason: 'timeout', billed: 'unknown' };
  if (error instanceof ProviderHttpError) {
    // The key was refused, not the model (#1594): a 401 or 403 is the provider's answer before any model is asked.
    if (error.status === 401 || error.status === 403) return { reason: 'provider_error', billed: 'unknown', keyRefused: true };
    if (error.status === 429) return { reason: 'rate_limited', billed: 'unknown' };
    if (error.status === 503 || error.status === 529) return { reason: 'overloaded', billed: 'unknown' };
  }
  if (error instanceof ResponseTooLargeError || error instanceof MalformedResponseError) return { reason: 'provider_error', billed: 'unknown' };
  return { reason: 'provider_error', billed: 'unknown' };
}
