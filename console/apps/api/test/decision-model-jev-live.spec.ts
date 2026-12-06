// A LIVE check of the Jev-format adapter (E62.6, #1401): skipped unless `JEV_LIVE=1`. No Cloudflare or TypeSafe account was available when
// it was written, so it has never run against a real backend: the contract is proven against the Jev-format fake
// (decision-model-jev-format.spec.ts). Synthetic data only (the conformance questions about an invented page); the real transport
// (`PinnedOutboundHttp`). The key is never printed. Not run by CI.
//
//   JEV_LIVE=1 JEV_LIVE_BACKEND=typesafe-jev JEV_LIVE_KEY=... npx jest --config ./test/jest.config.js decision-model-jev-live
//   JEV_LIVE=1 JEV_LIVE_BACKEND=cloudflare-clef JEV_LIVE_KEY=<API token> JEV_LIVE_CLOUDFLARE_ACCOUNT=<account id> [JEV_LIVE_MODEL=clef] ...
//   JEV_LIVE=1 JEV_LIVE_BACKEND=jev-self-hosted JEV_LIVE_BASE_URL=https://decide.example [JEV_LIVE_PRIVATE=1] [JEV_LIVE_KEY=...] ...
//
// Behind an HTTPS proxy the pinned transport does not use (a cloud session whose proxy injects the key), set `JEV_LIVE_TRANSPORT=fetch`
// and `NODE_USE_ENV_PROXY=1`: the adapter's code is the same, only the socket goes through Node's fetch.
import { readAnswer } from '@marinoscar/hexactra-agent';
import { CONFORMANCE_QUESTIONS } from '@marinoscar/hexactra-agent/testing';

import { decisionBackendOf } from '../src/decision-model/backends';
import { JevFormatAdapter } from '../src/decision-model/jev-format.adapter';
import { JevFormatTester } from '../src/decision-model/jev-format.tester';
import { OutboundHttp, PinnedOutboundHttp, type OutboundRequest, type OutboundResponse } from '../src/oauth-client/outbound-http';
import { SecretBytes } from '../src/secrets/secrets-provider.port';
import { RECORDED } from './helpers/fake-openai-decisions';

const live = process.env.JEV_LIVE === '1';
const backendId = process.env.JEV_LIVE_BACKEND ?? 'typesafe-jev';
const backend = decisionBackendOf(backendId);
const model = process.env.JEV_LIVE_MODEL ?? backend?.defaultModel ?? '';
const settings = { cloudflareAccountId: process.env.JEV_LIVE_CLOUDFLARE_ACCOUNT ?? '', selfHostedBaseUrl: process.env.JEV_LIVE_BASE_URL ?? '', selfHostedPrivate: process.env.JEV_LIVE_PRIVATE === '1' };

/** Node's fetch as the transport (test only): it honours HTTPS_PROXY with NODE_USE_ENV_PROXY=1. */
class FetchOutboundHttp extends OutboundHttp {
  async check(): Promise<void> {}
  async send(req: OutboundRequest): Promise<OutboundResponse> {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: req.signal });
    const body = await res.text();
    return { status: res.status, headers: Object.fromEntries([...res.headers].map(([k, v]) => [k.toLowerCase(), v])), body };
  }
}

(live ? describe : describe.skip)(`Jev format, live (JEV_LIVE=1, ${backendId})`, () => {
  const adapter = new JevFormatAdapter(process.env.JEV_LIVE_TRANSPORT === 'fetch' ? new FetchOutboundHttp() : new PinnedOutboundHttp());
  adapter.keys = {
    resolveDetailed: async () => (process.env.JEV_LIVE_KEY || backend?.keyRequired ? { found: { tier: 'system' as const, value: SecretBytes.from(process.env.JEV_LIVE_KEY || 'dummy-the-proxy-injects-the-key') } } : { found: null, reason: 'NONE' as const }),
  };

  it('answers the conformance questions with offered values, a model version and tokens, inside the deadline', async () => {
    const out = await adapter.call({ userId: null, orgId: null }, RECORDED.request.input, CONFORMANCE_QUESTIONS, new AbortController().signal, { backend: backendId, model, settings, timeoutMs: 5_000 });
    if (!out.ok) throw new Error(`live call failed with ${out.code} after ${out.latencyMs} ms`);
    for (const a of out.result.answers) expect(readAnswer(CONFORMANCE_QUESTIONS.find((q) => q.id === a.id)!, a)).not.toBeNull();
    expect(out.result.answers.map((a) => a.id).sort()).toEqual(['landed', 'next', 'progress']);
    expect(out.result.answers.find((a) => a.id === 'next')!.value).toBe('14');
    process.stdout.write(`live: backend=${backendId} version=${out.result.modelVersion} latencyMs=${out.result.latencyMs} inputTokens=${out.result.inputTokens}\n`);
  });

  it('the Test passes', async () => {
    const res = await new JevFormatTester(adapter).test({ backend: backendId, model, orgId: null, signal: new AbortController().signal, settings });
    process.stdout.write(`live test: ${JSON.stringify(res)}\n`);
    expect(res).toMatchObject({ ok: true, code: 'ok' });
  });
});
