import { aiModelSeesPictures } from '@flux/contracts';
import type { HandwritingProblem } from '@flux/contracts';
import type { PersonalCompute, PersonalConnection, PersonalComputeUsage } from '../personal-runs/ports.js';
import { centsToMicros, costMicros } from '../personal-runs/validation.js';
import { HANDWRITING_ASK, HANDWRITING_LIMITS, HANDWRITING_SYSTEM, handwritingHoldMicros } from './limits.js';

// The one request that reads a picture OCR could not (C-91, #1580), on the key the company's owner chose. It is held against the key's daily budget
// before it is sent and charged what the provider reported after it, by the rule of the model gateway and of `flux_web_search` (CA-3, RT-4): a request
// never sent, and an error answer the provider documents as free (`billed: 'none'`), are charged nothing; any other failure, a lost answer or one without
// usable usage, the whole hold.

/**
 * How the request meets the key's budget (a row of `handwriting_reads`, written under the key's lock): `hold` writes the whole hold as charged if it
 * fits in what is left of the key's day and returns the row's id, or null when it does not; `settle` sets what the request really cost.
 */
export interface HandwritingMeter {
  hold(connection: PersonalConnection, micros: number, budgetMicros: number): Promise<string | null>;
  settle(id: string, chargedMicros: number): Promise<void>;
}

/**
 * `text`: what the model wrote, or null when it found nothing to copy (it said NONE, refused, or wrote nothing). A failure is the key's (`key_refused`,
 * `rate_limited`, `unavailable`, `price_unknown`, `budget`: the next picture waits) or the picture's own (`refused`: counted as a try of that file).
 */
export type HandwritingOutcome =
  | { ok: true; text: string | null; chargedMicros: number }
  | { ok: false; reason: Exclude<HandwritingProblem, 'owner_gone'> | 'refused' };

/** What the model answered, cleaned of its own wrapping: null when there is no text in it (NONE, or nothing that is a letter or a digit). */
export function transcriptOf(answer: string): string | null {
  const text = answer.trim();
  if (!text || /^NONE\.?$/i.test(text) || !/[\p{L}\p{N}]/u.test(text)) return null;
  return text;
}

/** What the request cost: its tokens at the key's price, or the cost the provider itself reported if that is larger (OpenRouter's `usage.cost`). */
function chargeMicros(connection: Pick<PersonalConnection, 'price'>, usage: PersonalComputeUsage): number | null {
  if (!connection.price) return null;
  const { reportedCostMicros, webSearches: _searches, ...tokens } = usage;
  void _searches;
  const counted = costMicros(tokens, connection.price);
  return typeof reportedCostMicros === 'number' && Number.isSafeInteger(reportedCostMicros) && reportedCostMicros >= 0 ? Math.max(counted, reportedCostMicros) : counted;
}

/** One picture (PNG, JPEG, WebP or GIF, at most `HANDWRITING_LIMITS.pictureBytes`) sent to the key's model. `connection` is the key as the owner's checks resolved it. */
export async function transcribeWithKey(compute: PersonalCompute, meter: HandwritingMeter, connection: PersonalConnection,
  picture: { mimeType: string; bytes: Uint8Array }, signal?: AbortSignal): Promise<HandwritingOutcome> {
  if (!compute.enabled || connection.status !== 'active') return { ok: false, reason: 'unavailable' };
  // The setting offers only a key whose model sees pictures; it is asked again here because the table of models that do not changes with a release.
  if (!aiModelSeesPictures(connection.provider, connection.model)) return { ok: false, reason: 'unavailable' };
  if (!connection.price) return { ok: false, reason: 'price_unknown' };
  if (picture.bytes.byteLength > HANDWRITING_LIMITS.pictureBytes) return { ok: true, text: null, chargedMicros: 0 };
  const held = handwritingHoldMicros(connection.price);
  const id = await meter.hold(connection, held, centsToMicros(connection.dailyBudgetCents));
  if (id === null) return { ok: false, reason: 'budget' };
  // Until the provider's complete answer says otherwise, the request is charged all it held.
  let charged = held;
  try {
    const result = await compute.dispatch({
      connection: { id: connection.id, keyRef: connection.keyRef, provider: connection.provider, baseUrl: connection.baseUrl },
      model: connection.model, maxTokens: HANDWRITING_LIMITS.outputTokens, effort: 'low', system: HANDWRITING_SYSTEM, input: HANDWRITING_ASK,
      images: [{ mimeType: picture.mimeType, data: Buffer.from(picture.bytes).toString('base64') }],
    }, signal ?? AbortSignal.timeout(HANDWRITING_LIMITS.timeoutMs));
    if (result.kind === 'failed') {
      // A key the provider refused never reached the model: nothing was charged, whatever the adapter could not tell of the rest.
      if (result.billed === 'none' || result.keyRefused) charged = 0;
      if (result.keyRefused) return { ok: false, reason: 'key_refused' };
      if (result.reason === 'rate_limited' || result.reason === 'overloaded') return { ok: false, reason: 'rate_limited' };
      if (result.reason === 'timeout' || result.reason === 'aborted' || result.reason === 'no_credits' || result.billed === 'none') return { ok: false, reason: 'unavailable' };
      return { ok: false, reason: 'refused' };
    }
    const cost = chargeMicros(connection, result.usage);
    // What the provider reported is recorded as it is, never cut to the hold (as for a search, security review of #1453, P2-2).
    if (cost !== null && Number.isSafeInteger(cost) && cost >= 0) charged = cost;
    // A model that refused the picture wrote nothing to keep; a truncated answer is kept as far as it went.
    return { ok: true, text: result.stopReason === 'refusal' ? null : transcriptOf(result.text), chargedMicros: charged };
  } catch {
    return { ok: false, reason: 'unavailable' };
  } finally {
    await meter.settle(id, charged);
  }
}
