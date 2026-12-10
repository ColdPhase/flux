import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, test } from 'node:test';
import { listPrice, providerPriceList } from '@flux/contracts';
import { costMicros, handwritingHoldMicros, HANDWRITING_ASK, HANDWRITING_LIMITS, HANDWRITING_SYSTEM, shippedPriceList, transcribeWithKey, type HandwritingMeter, type PersonalConnection } from '@flux/core';
import { parsePrivateTargets, providerPersonalCompute } from '../../packages/agent-runtime/src/index.js';
import { png } from './support/pictures.js';

// C-91 (#1580): a picture goes to the owner's key through the REAL provider adapters, against the provider mock, in each wire format that can carry one
// (Anthropic Messages, OpenAI Responses, Gemini's compatible Chat Completions): one request with one picture and Flux's own words, no tool; held for the bound
// of one picture and charged what the provider reported; a key the provider refuses, a busy provider and a model that sees no pictures are each their own
// answer, and a request that is never sent is charged nothing.

const MOCK = process.env.FLUX_PROVIDER_MOCK_URL ?? 'http://providermock:8095';
const KEY = `sk-ant-api03-${'h'.repeat(40)}`;
const compute = providerPersonalCompute({ enabled: true, resolveKey: async () => KEY, policy: parsePrivateTargets(new URL(MOCK).hostname), timeoutMs: 5_000,
  // Gemini's compatible Chat Completions endpoint is a Chat Completions server like any other: the mock serves that wire at its /openai/v1.
  baseUrls: { anthropic: `${MOCK}/anthropic`, openai: `${MOCK}/openai/v1`, openrouter: `${MOCK}/openai/v1`, gemini: `${MOCK}/openai/v1` } });
const control = async (path: string, body?: unknown) => {
  const response = await fetch(`${MOCK}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return response.json() as Promise<{ requests?: { path: string; key: string | null; body: Record<string, unknown> }[] }>;
};
const sent = async () => (await control('/__requests')).requests!.filter((request) => !request.path.startsWith('/__'));
const picture = { mimeType: 'image/png', bytes: png(48, 32) };

function meter() {
  const seen = { held: [] as number[], settled: [] as number[] };
  const port: HandwritingMeter = {
    async hold(_connection, micros, budgetMicros) { seen.held.push(micros); return micros <= budgetMicros ? `read-${seen.held.length}` : null; },
    async settle(_id, charged) { seen.settled.push(charged); },
  };
  return { seen, port };
}
function connection(provider: PersonalConnection['provider'], model: string, dailyBudgetCents = 1_000): PersonalConnection {
  const price = listPrice(providerPriceList(shippedPriceList(), provider), model) ?? { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, source: 'owner' as const, checkedOn: null };
  return { id: randomUUID(), ownerUserId: randomUUID(), status: 'active', keyRef: 'ref', name: 'Key', provider, model, baseUrl: null, dailyBudgetCents, timeZone: 'UTC', price };
}

describe('a picture sent to the owner’s key through the real adapters (C-91, #1580)', () => {
  beforeEach(async () => { await control('/__reset', {}); });

  for (const [wire, provider, model] of [['anthropic', 'anthropic', 'claude-sonnet-5'], ['openai', 'openai', 'gpt-6.1-sol'], ['openai', 'gemini', 'gemini-3.8-flash']] as const) {
    test(`${provider}: one request, one picture in the wire format, Flux's words and no tool; held for the bound and charged what was reported`, async () => {
      const key = connection(provider, model);
      await control('/__script', { wire, mode: 'success', text: 'Order more sensors\nfor the north beds', usage: { input: 1_800, output: 40 } });
      const { seen, port } = meter();
      const outcome = await transcribeWithKey(compute, port, key, picture);
      const expected = costMicros({ inputTokens: 1_800, outputTokens: 40 }, key.price!);
      assert.deepEqual(outcome, { ok: true, text: 'Order more sensors\nfor the north beds', chargedMicros: expected });
      const requests = await sent();
      assert.equal(requests.length, 1, 'one request reached the provider');
      const body = requests[0]!.body;
      const data = Buffer.from(picture.bytes).toString('base64');
      const text = JSON.stringify(body);
      assert.ok(text.includes(data), 'the picture is in the request, as base64');
      assert.ok(text.includes(HANDWRITING_ASK) && text.includes(JSON.stringify(HANDWRITING_SYSTEM).slice(1, -1)), 'Flux’s own two sentences');
      assert.equal(text.split(data).length - 1, 1, 'once');
      assert.equal(body.tools, undefined, 'no tool');
      if (provider === 'anthropic') {
        const content = (body.messages as { content: Record<string, unknown>[] }[])[0]!.content;
        assert.deepEqual(content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, 'an image block first, then the words');
        assert.deepEqual(content[1], { type: 'text', text: HANDWRITING_ASK });
      } else if (provider === 'openai') {
        assert.ok(text.includes('"input_image"') && text.includes(`data:image/png;base64,${data}`));
      } else {
        assert.ok(text.includes('"image_url"') && text.includes(`data:image/png;base64,${data}`));
      }
      assert.equal(requests[0]!.key, KEY);
      assert.deepEqual([seen.held, seen.settled], [[handwritingHoldMicros(key.price!)], [expected]], 'held its bound, charged what the provider reported');
      assert.ok(expected < handwritingHoldMicros(key.price!));
    });
  }

  test('a model that finds no words (NONE, or nothing that is a letter) keeps nothing, and is still charged', async () => {
    const key = connection('anthropic', 'claude-sonnet-5');
    for (const answer of ['NONE', 'none.', '...', '']) {
      await control('/__reset', {});
      await control('/__script', { wire: 'anthropic', mode: 'success', text: answer || ' ', usage: { input: 1_500, output: 4 } });
      const { seen, port } = meter();
      const outcome = await transcribeWithKey(compute, port, key, picture);
      assert.deepEqual([outcome.ok && outcome.text, seen.settled.length], [null, 1], answer);
    }
  });

  test('a key the provider refuses, a busy provider, a provider with no credit left and any other error are each their own answer, charged by the rule of every request', async () => {
    const key = connection('anthropic', 'claude-sonnet-5');
    const hold = handwritingHoldMicros(key.price!);
    const credit = { errorMessage: 'Your credit balance is too low to access the Anthropic API.' };
    // A refused key never reached the model (free); an error the adapter cannot show was free keeps the whole hold; no credit is free (as for a search).
    for (const [script, reason, charged] of [[{ status: 401 }, 'key_refused', 0], [{ status: 429 }, 'rate_limited', hold], [{ status: 400, ...credit }, 'unavailable', 0],
      [{ status: 500 }, 'refused', hold]] as const) {
      await control('/__reset', {});
      await control('/__script', { wire: 'anthropic', mode: 'status', ...script });
      const { seen, port } = meter();
      const outcome = await transcribeWithKey(compute, port, key, picture);
      assert.deepEqual(outcome, { ok: false, reason }, JSON.stringify(script));
      assert.deepEqual(seen.settled, [charged], JSON.stringify(script));
    }
  });

  test('nothing is sent, held or charged when it cannot be: a model that sees no pictures, a price unknown, a picture over 5 MB, a budget below the hold', async () => {
    const calls = async (key: PersonalConnection, bytes = picture.bytes) => { const { seen, port } = meter(); const outcome = await transcribeWithKey(compute, port, key, { mimeType: 'image/png', bytes }); return { outcome, seen }; };
    const router = await calls(connection('openrouter', 'vendor/flux-test-model'));
    assert.deepEqual([router.outcome, router.seen.held], [{ ok: false, reason: 'unavailable' }, []], 'OpenRouter’s models are not known to see pictures');
    const unpriced = await calls({ ...connection('anthropic', 'claude-sonnet-5'), price: null });
    assert.deepEqual([unpriced.outcome, unpriced.seen.held], [{ ok: false, reason: 'price_unknown' }, []]);
    const big = await calls(connection('anthropic', 'claude-sonnet-5'), Buffer.alloc(HANDWRITING_LIMITS.pictureBytes + 1));
    assert.deepEqual([big.outcome, big.seen.held], [{ ok: true, text: null, chargedMicros: 0 }, []], 'over 5 MB is never sent');
    const poor = await calls(connection('anthropic', 'claude-sonnet-5', 1));
    assert.deepEqual([poor.outcome, poor.seen.settled], [{ ok: false, reason: 'budget' }, []], 'one cent is less than one picture’s hold');
    assert.equal((await sent()).length, 0, 'none of these reached a provider');
  });
});
