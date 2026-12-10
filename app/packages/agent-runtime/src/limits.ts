import { AI_PROVIDERS, PERSONAL_RUN_LIMITS, type AiWireFormat } from '@flux/contracts';
import { HANDWRITING_LIMITS, validModelId, type PersonalComputeRequest } from '@flux/core';

/** Turns a connection's `keyRef` into its key, or null when it cannot be used (#124 custody). */
export type PersonalKeyResolver = (keyRef: string) => Promise<string | null>;

/** The key could not be resolved: nothing was sent. */
export class PersonalKeyUnavailableError extends Error {
  constructor() {
    super('The personal connection has no usable key');
    this.name = 'PersonalKeyUnavailableError';
  }
}

/** A tool name both wire formats accept (Anthropic allows 128, OpenAI 64: the shorter bound serves both). */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** More tools than this are never offered: the definitions are part of every request's input. */
const MAX_TOOLS = 64;

function checkTools(request: PersonalComputeRequest) {
  const { tools, turns } = request;
  if (!tools?.length) {
    // Earlier turns without tools would be a conversation the provider cannot continue.
    if (turns?.length) throw new Error('Earlier turns need the tools they used');
    return;
  }
  if (tools.length > MAX_TOOLS) throw new Error('Too many tools');
  const names = new Set<string>();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name) || names.has(tool.name)) throw new Error('A tool name is invalid or repeated');
    names.add(tool.name);
    if (typeof tool.description !== 'string' || typeof tool.inputSchema !== 'object' || tool.inputSchema === null
      || Array.isArray(tool.inputSchema) || tool.inputSchema.type !== 'object') throw new Error('A tool definition is invalid');
  }
  if ((turns?.length ?? 0) > PERSONAL_RUN_LIMITS.maxTurns - 1) throw new Error('Too many turns');
  for (const turn of turns ?? []) {
    // A turn the provider paused (#1116) has no call and no result: only its own answer, sent back to go on.
    if (!turn.calls.length && !turn.results.length && Array.isArray(turn.replay) && turn.replay.length) continue;
    const called = new Set(turn.calls.map((call) => call.id));
    const answered = new Set(turn.results.map((result) => result.callId));
    if (!turn.calls.length || called.size !== turn.calls.length || called.size !== answered.size || turn.results.length !== answered.size
      || [...called].some((id) => !answered.has(id))) throw new Error('Every tool call of a turn needs exactly one result');
  }
}

/**
 * Refuses anything outside the O-008 request limits before a key is even resolved: the same
 * limits for every adapter (F-020 PROV-2). The model is the connection's own choice within the
 * bounded id format; the output bound and effort are fixed.
 */
export function checkRequestLimits(request: PersonalComputeRequest, wire: AiWireFormat) {
  if (AI_PROVIDERS[request.connection.provider]?.wire !== wire) throw new Error('The request was routed to another wire format');
  if (!validModelId(request.connection.provider, request.model)) throw new Error('The model id is outside the allowed format');
  if (request.maxTokens > PERSONAL_RUN_LIMITS.maxOutputTokens || request.maxTokens < 1) throw new Error('max_tokens exceeds the O-008 limit');
  if (request.effort !== PERSONAL_RUN_LIMITS.effort) throw new Error('Only low effort is allowed');
  checkTools(request);
  // The request's own picture (C-91, #1580): the one request that reads a picture OCR could not, alone: no tools, no turns, one picture of a type
  // a browser shows, within the bytes a provider accepts.
  if (request.images?.length) {
    if (request.tools?.length || request.turns?.length || request.webSearch) throw new Error('A picture goes alone');
    if (request.images.length > HANDWRITING_LIMITS.pictures) throw new Error('Too many pictures');
    for (const image of request.images)
      if (!/^image\/(png|jpeg|webp|gif)$/.test(image.mimeType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) || image.data.length > Math.ceil(HANDWRITING_LIMITS.pictureBytes / 3) * 4) throw new Error('The picture is outside the allowed bounds');
  }
  // The provider's own web search (#954) goes only to a provider that has one: with the Flux tools (Anthropic, OpenAI), or alone as
  // `flux_web_search`'s one search request (#1441), whose number of searches is bounded.
  if (request.webSearch && !AI_PROVIDERS[request.connection.provider].searchesWeb) throw new Error('Web search is not offered on this request');
  // Gemini's and OpenRouter's search (#1585, C-72) is only `flux_web_search`'s one request: never beside the Flux tools.
  if (request.webSearch && wire === 'openai_chat_completions' && request.tools?.length) throw new Error('Web search goes alone on this wire format');
  if (request.webSearchMaxUses !== undefined && (!request.webSearch || !Number.isSafeInteger(request.webSearchMaxUses) || request.webSearchMaxUses < 1
    || request.webSearchMaxUses > 10)) throw new Error('The searches of a request are bounded from 1 to 10');
}
