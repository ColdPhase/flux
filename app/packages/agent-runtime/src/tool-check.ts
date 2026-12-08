import { maxRequestMicros } from '@flux/contracts';
import { boundedUsageMicros, conservativeTokenEstimate, type PersonalCompute, type PersonalComputeRequest, type PersonalTool, type ToolCheck, type ToolCheckProbe, type ToolCheckResult } from '@flux/core';
import { providerPersonalCompute, type ProviderRegistryOptions } from './registry.js';
import type { PersonalKeyResolver } from './limits.js';

// The one check that decides whether a model can be an agent (RT-1 rule 2, #1441): one small request on the model with one tool, `ping`, that
// the model is asked to call, the same for every provider (the adapter of its wire format writes it), asked once more when it did not pass.
// No table of models, no owner's switch.

/** The tool the model is asked to call. It takes nothing and does nothing: the call is the answer. */
export const PING_TOOL: PersonalTool = { name: 'ping', description: 'Answer the check. Call this tool once.', inputSchema: { type: 'object', properties: {} } };
const CHECK_SYSTEM = 'You are being checked by Flux. Call the ping tool now. Do not write anything else.';
const CHECK_INPUT = 'ping';
/** The output bound of the check: a call is a few tokens, so this is room for a little thinking and it bounds the check's largest cost. */
const CHECK_MAX_TOKENS = 256;
/**
 * What a provider adds to the input of a request that offers tools beyond its words (Anthropic's own tool-use prompt is about 350 tokens, the
 * chat templates of the others add some): room above the conservative estimate of the words, so a usage the provider reports within it is
 * charged as reported, and the most a check can cost is not below what the provider really bills.
 */
const PROVIDER_INPUT_OVERHEAD_TOKENS = 1_000;
/** The key reference of a key that is only being added: the check's own compute resolves it to that key, and to no other. */
const NEW_KEY_REF = 'key-being-added';
/** A check that waits longer than this is a failed one; it is also shorter than a database session may idle inside a transaction (60 s). */
export const TOOL_CHECK_TIMEOUT_MS = 30_000;
/** The pause before a check that did not pass is asked once more: a provider's moment of refusal (a rate limit, an overload) is over by then. */
export const TOOL_CHECK_RETRY_PAUSE_MS = 2_000;

/** The most input tokens a check may report: the estimate of its words and the provider's own overhead. */
const maxCheckInputTokens = () => conservativeTokenEstimate([CHECK_SYSTEM, CHECK_INPUT, JSON.stringify(PING_TOOL)]) + PROVIDER_INPUT_OVERHEAD_TOKENS;

/** The most one check can cost at `price` (PROV-3): what it is charged when its cost cannot be known. */
export const largestToolCheckMicros = (price: ToolCheckProbe['price']): number => maxRequestMicros(price, maxCheckInputTokens(), CHECK_MAX_TOKENS);

/**
 * Sends the check through `compute` and says whether the model called `ping`, and what the requests cost. A check that did not pass is asked
 * once more after a short pause, unless the key was refused or the check timed out: a provider refuses a request for a moment (a rate limit,
 * an overload, a dropped connection) and the model is not what failed; the model is accepted when it called `ping` either time, and both
 * requests are charged. A request that failed after it reached the model, twice, is a model that cannot be an agent; a 401 or 403 is the key
 * refused (`keyRefused`, #1594), which says nothing of the model.
 */
export async function checkToolCalling(compute: PersonalCompute, probe: ToolCheckProbe, signal: AbortSignal = AbortSignal.timeout(TOOL_CHECK_TIMEOUT_MS + 10_000),
  pauseMs = TOOL_CHECK_RETRY_PAUSE_MS): Promise<ToolCheckResult> {
  const first = await askOnce(compute, probe, signal);
  if (first.callsTools || first.keyRefused || first.timedOut || signal.aborted) return answered(first);
  const paused = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), pauseMs);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(false); }, { once: true });
  });
  if (!paused) return answered(first);
  const second = await askOnce(compute, probe, signal);
  return answered({ ...second, chargedMicros: first.chargedMicros + second.chargedMicros });
}

/** The check's answer, without whether its request timed out (which only decides whether it is asked again). */
const answered = ({ timedOut: _timedOut, ...checked }: ToolCheckResult & { timedOut?: boolean }): ToolCheckResult => { void _timedOut; return checked; };

/**
 * One request of the check: whether the model called `ping`, and what the request cost: the provider's usage at the model's price when the
 * answer came (never above the request's largest cost), nothing when the provider documents no charge for the failure (`billed: 'none'`),
 * else the most the request could have cost.
 */
async function askOnce(compute: PersonalCompute, probe: ToolCheckProbe, signal: AbortSignal): Promise<ToolCheckResult & { timedOut?: boolean }> {
  const keyRef = 'connectionId' in probe.key ? probe.key.connectionId : NEW_KEY_REF;
  const request: PersonalComputeRequest = {
    connection: { id: keyRef, keyRef, provider: probe.provider, baseUrl: probe.baseUrl },
    model: probe.model, maxTokens: CHECK_MAX_TOKENS, effort: 'low', system: CHECK_SYSTEM, input: CHECK_INPUT, tools: [PING_TOOL],
  };
  const largest = largestToolCheckMicros(probe.price);
  const result = await compute.dispatch(request, signal).catch((): null => null);
  if (!result) return { callsTools: false, chargedMicros: largest };
  if (result.kind === 'failed') return { callsTools: false, chargedMicros: result.billed === 'none' ? 0 : largest, ...(result.keyRefused ? { keyRefused: true as const } : {}),
    ...(result.reason === 'timeout' ? { timedOut: true } : {}) };
  const charged = boundedUsageMicros(probe.price, result.usage, { maxInputTokens: maxCheckInputTokens(), maxOutputTokens: CHECK_MAX_TOKENS, reservedMicros: largest }) ?? largest;
  return { callsTools: !!result.toolCalls?.some((call) => call.name === PING_TOOL.name), chargedMicros: charged };
}

/**
 * The server's check over the provider adapters: a key being added is opened by the closure of that one call and no other, a stored key by
 * `resolveStoredKey` (the sealed key of a connection, opened for this one request; absent: a stored key cannot be checked). The transport
 * and the endpoint policy are those of every adapter; `timeoutMs` bounds each request.
 */
export function providerToolCheck(options: Omit<ProviderRegistryOptions, 'timeoutMs'> & { resolveStoredKey?: PersonalKeyResolver | null; timeoutMs?: number;
  /** Test support: the pause before a check is asked once more. */
  retryPauseMs?: number }): ToolCheck {
  const { resolveStoredKey = null, timeoutMs = TOOL_CHECK_TIMEOUT_MS, retryPauseMs = TOOL_CHECK_RETRY_PAUSE_MS, ...registry } = options;
  const stored = providerPersonalCompute({ ...registry, timeoutMs, enabled: !!resolveStoredKey, resolveKey: resolveStoredKey ?? (async () => null) });
  return (probe) => {
    if ('connectionId' in probe.key) return checkToolCalling(stored, probe, undefined, retryPauseMs);
    const { apiKey } = probe.key;
    const own = providerPersonalCompute({ ...registry, timeoutMs, enabled: true, resolveKey: async (keyRef) => (keyRef === NEW_KEY_REF ? apiKey : null) });
    return checkToolCalling(own, probe, undefined, retryPauseMs);
  };
}
