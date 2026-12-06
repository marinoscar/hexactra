// A LIVE check of the OpenAI Decisions adapter (E62.5, #1400): skipped unless `DECISIONS_LIVE=1`. Synthetic data only (the conformance
// questions about an invented page); the real transport (`PinnedOutboundHttp`) to api.openai.com. The key is `OPENAI_API_KEY` (a dummy
// value works where a proxy injects the real key); it is never printed. Not run by CI.
//
//   DECISIONS_LIVE=1 OPENAI_API_KEY=... npx jest --config ./test/jest.config.js decision-model-openai-live
//
// Behind an HTTPS proxy that the console's pinned transport does not use (a cloud session whose proxy injects the key), set
// `DECISIONS_LIVE_TRANSPORT=fetch` and `NODE_USE_ENV_PROXY=1`: the adapter's code is the same, only the socket goes through Node's fetch.
import { readAnswer } from '@marinoscar/hexactra-agent';
import { CONFORMANCE_QUESTIONS } from '@marinoscar/hexactra-agent/testing';

import { OutboundHttp, PinnedOutboundHttp, type OutboundRequest, type OutboundResponse } from '../src/oauth-client/outbound-http';
import { OpenAIDecisionsAdapter } from '../src/decision-model/openai-decisions.adapter';
import { OpenAIDecisionsTester } from '../src/decision-model/openai-decisions.tester';
import { RECORDED } from './helpers/fake-openai-decisions';

const live = process.env.DECISIONS_LIVE === '1';

/** Node's fetch as the transport (test only): it honours HTTPS_PROXY with NODE_USE_ENV_PROXY=1. */
class FetchOutboundHttp extends OutboundHttp {
  async check(): Promise<void> {}
  async send(req: OutboundRequest): Promise<OutboundResponse> {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: req.signal });
    const body = await res.text();
    return { status: res.status, headers: Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v])), body };
  }
}

(live ? describe : describe.skip)('OpenAI Decisions, live (DECISIONS_LIVE=1)', () => {
  const adapter = new OpenAIDecisionsAdapter(process.env.DECISIONS_LIVE_TRANSPORT === 'fetch' ? new FetchOutboundHttp() : new PinnedOutboundHttp());
  adapter.keys = { resolveForSystem: async () => ({ apiKey: process.env.OPENAI_API_KEY || 'sk-dummy-the-proxy-injects-the-key', keySource: 'org' as const, tier: 'org' as const }) };

  it('answers the conformance questions with offered values, a model version and tokens, inside the deadline', async () => {
    const out = await adapter.call({ userId: null, orgId: null }, RECORDED.request.input, CONFORMANCE_QUESTIONS, new AbortController().signal, { timeoutMs: 5_000 });
    if (!out.ok) throw new Error(`live call failed with ${out.code} after ${out.latencyMs} ms`);
    for (const a of out.result.answers) expect(readAnswer(CONFORMANCE_QUESTIONS.find((q) => q.id === a.id)!, a)).not.toBeNull();
    expect(out.result.answers.map((a) => a.id).sort()).toEqual(['landed', 'next', 'progress']);
    expect(out.result.answers.find((a) => a.id === 'next')!.value).toBe('14');
    expect(out.result.inputTokens).toBeGreaterThan(0);
    process.stdout.write(`live: version=${out.result.modelVersion} latencyMs=${out.result.latencyMs} inputTokens=${out.result.inputTokens} next=${out.result.answers.find((a) => a.id === 'next')!.value}\n`);
  });

  it('the Test passes', async () => {
    const res = await new OpenAIDecisionsTester(adapter).test({ backend: 'openai', model: 'gpt-6-luna', orgId: null, signal: new AbortController().signal });
    process.stdout.write(`live test: ${JSON.stringify(res)}\n`);
    expect(res).toMatchObject({ ok: true, code: 'ok' });
  });
});
