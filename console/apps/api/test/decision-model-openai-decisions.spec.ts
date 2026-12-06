// The OpenAI Decisions adapter (E62.5, #1400): the contract against a recorded fake of the endpoint (the real adapter, the console's
// `OutboundHttp` port replaced in process), the decision port's conformance cases bound to the fake per scenario, the closed codes, the
// usage counted per call, the administrator's Test, and a secret-egress check: a planted key is in no log line, error, span attribute,
// usage row or returned value. The recorded pair is `test/fixtures/openai-decisions.recorded.json` (2026-12-06, synthetic page only).
import { Logger } from '@nestjs/common';
import { CONFORMANCE_QUESTIONS, decisionPortConformance, type DecisionBackendScenario } from '@marinoscar/hexactra-agent/testing';
import { readAnswer, type DecisionQuestion } from '@marinoscar/hexactra-agent';

import type { DecisionUsage, DecisionUsageEvent } from '../src/decision-model/decision-usage.service';
import { OPENAI_DECISIONS_ENDPOINT, OPENAI_DECISIONS_MODEL, OPENAI_DECISIONS_TIMEOUT_MS, OpenAIDecisionsAdapter, type DecisionKeyResolver } from '../src/decision-model/openai-decisions.adapter';
import { OPENAI_DECISIONS_TEST_QUESTION, OpenAIDecisionsTester } from '../src/decision-model/openai-decisions.tester';
import { DECISION_CALL_CODES, estimatedCostUsd, fromOpenAIDecisionsResponse, toOpenAIDecisionsRequest } from '../src/decision-model/openai-decisions.wire';
import { errorBody, FakeOpenAIDecisions, PROVIDER_TEXT, RECORDED } from './helpers/fake-openai-decisions';
import { installMemoryTracing, spanText } from './helpers/otel-memory';

const KEY = 'sk-planted-decisions-key-0123456789abcdef';
const STATE = RECORDED.request.input;
const ORG = '00000000-0000-4000-8000-00000000000a';
const USER = '00000000-0000-4000-8000-00000000000b';
const RUN = '00000000-0000-4000-8000-00000000000c';

/** Every line the Nest logger was asked to write, in this file. */
const logged: string[] = [];
const keyCalls: { provider: string; scope: unknown }[] = [];
const usage: DecisionUsageEvent[] = [];

function keys(answer: 'key' | 'none' = 'key'): DecisionKeyResolver {
  return {
    resolveForSystem: async (provider: string, scope?: { orgId?: string }) => {
      keyCalls.push({ provider, scope });
      if (answer === 'none') throw Object.assign(new Error(`AI_KEY_REQUIRED for ${KEY}`), { code: 'AI_KEY_REQUIRED' });
      return { apiKey: KEY, keySource: 'org' as const, tier: 'org' as const };
    },
  };
}

function make(http: FakeOpenAIDecisions, resolver: DecisionKeyResolver | null = keys()): OpenAIDecisionsAdapter {
  const sink = { record: async (e: DecisionUsageEvent) => void usage.push(e) } as unknown as DecisionUsage;
  const adapter = new OpenAIDecisionsAdapter(http, sink);
  adapter.keys = resolver;
  return adapter;
}

const who = { userId: USER, orgId: ORG, runId: RUN };
const signal = () => new AbortController().signal;

let tracing: ReturnType<typeof installMemoryTracing>;
beforeAll(() => {
  tracing = installMemoryTracing();
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(function (this: unknown, ...args: unknown[]) {
      logged.push(args.map((a) => (a instanceof Error ? `${a.name} ${a.message} ${a.stack}` : String(a))).join(' '));
    });
  }
});
afterAll(async () => {
  await tracing.uninstall();
  jest.restoreAllMocks();
});
beforeEach(() => {
  usage.length = 0;
  keyCalls.length = 0;
});

describe('the question mapping (recorded pair)', () => {
  it('maps choice (with allowNone), score and yes/no exactly as the recorded request', () => {
    expect(toOpenAIDecisionsRequest(OPENAI_DECISIONS_MODEL, STATE, CONFORMANCE_QUESTIONS)).toEqual(RECORDED.request);
  });

  it('adds "None of these" last only with allowNone, and sends prompts and labels as given', () => {
    const q: DecisionQuestion = { id: 'x', kind: 'choice', prompt: 'Pick', options: [{ id: '3', label: 'link "A"' }, { id: '9', label: 'button "B"' }] };
    expect(toOpenAIDecisionsRequest('m', 's', [q]).questions[0]).toEqual({ type: 'choice', name: 'q0', instructions: 'Pick', choices: [{ value: '3', description: 'link "A"' }, { value: '9', description: 'button "B"' }] });
    const withNone = toOpenAIDecisionsRequest('m', 's', [{ ...q, allowNone: true }]).questions[0] as { choices: { value: string }[] };
    expect(withNone.choices.map((c) => c.value)).toEqual(['3', '9', 'none']);
  });

  it('names wire questions by index, never by the port id', () => {
    const body = toOpenAIDecisionsRequest('m', 's', [{ id: 'next#a', kind: 'yesno', prompt: 'p' }, { id: 'next#b', kind: 'yesno', prompt: 'p' }]);
    expect(body.questions.map((q) => q.name)).toEqual(['q0', 'q1']);
  });
});

describe('the answer shapes', () => {
  it('reads the recorded reply: a choice and a score (probabilities), a predicate (probability), the model and the tokens', () => {
    const reply = fromOpenAIDecisionsResponse(JSON.stringify(RECORDED.response), CONFORMANCE_QUESTIONS);
    if (typeof reply === 'string') throw new Error(reply);
    expect(reply.model).toBe('gpt-6-luna');
    expect(reply.inputTokens).toBe((RECORDED.response.usage as { input_tokens: number }).input_tokens);
    const [next, progress, landed] = reply.answers;
    expect(next).toEqual({ id: 'next', value: '14', p: 1, dist: { '14': 1, '22': 0, scroll: 0, none: 0 } });
    expect(progress).toEqual({ id: 'progress', value: '0', p: 0.43, dist: { '0': 0.43, '1': 0.19, '2': 0.11, '3': 0.08, '4': 0.19 } });
    expect(landed!.id).toBe('landed');
    expect(landed!.value).toBe('no');
    expect(landed!.p).toBeCloseTo(0.9);
    expect(landed!.dist.yes).toBeCloseTo(0.1);
    for (const a of reply.answers) expect(readAnswer(CONFORMANCE_QUESTIONS.find((q) => q.id === a.id)!, a)).not.toBeNull();
  });

  it('a predicate at or above 0.5 is yes, with p its probability', () => {
    const reply = fromOpenAIDecisionsResponse(JSON.stringify({ answers: [{ type: 'predicate', name: 'q0', probability: 0.97 }] }), [{ id: 'l', kind: 'yesno', prompt: 'p' }]);
    expect(reply).toMatchObject({ answers: [{ id: 'l', value: 'yes', p: 0.97, dist: { yes: 0.97 } }], model: null, inputTokens: 0 });
  });

  it('reads probabilities given as an object, and takes the most probable when no choice is named', () => {
    const q: DecisionQuestion = { id: 'c', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'a' }, { id: '2', label: 'b' }] };
    const reply = fromOpenAIDecisionsResponse(JSON.stringify({ answers: [{ type: 'choice', name: 'q0', probabilities: { '1': 0.2, '2': 0.8 } }] }), [q]);
    expect(reply).toMatchObject({ answers: [{ id: 'c', value: '2', p: 0.8 }] });
  });

  it('accepts none only with allowNone', () => {
    const q: DecisionQuestion = { id: 'c', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'a' }] };
    const body = JSON.stringify({ answers: [{ type: 'choice', name: 'q0', choice: 'none', probabilities: [{ value: '1', probability: 0.1 }, { value: 'none', probability: 0.9 }] }] });
    expect(fromOpenAIDecisionsResponse(body, [{ ...q, allowNone: true }])).toMatchObject({ answers: [{ value: 'none', p: 0.9, dist: { '1': 0.1, none: 0.9 } }] });
    expect(fromOpenAIDecisionsResponse(body, [q])).toBe('bad_response');
  });

  it('drops a value outside the offered set, a name it was not sent, a repeat and a probability outside [0, 1]', () => {
    const qs: DecisionQuestion[] = [
      { id: 'a', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'x' }, { id: '2', label: 'y' }] },
      { id: 'b', kind: 'yesno', prompt: 'p' },
    ];
    const reply = fromOpenAIDecisionsResponse(
      JSON.stringify({
        answers: [
          { type: 'choice', name: 'q0', choice: '99', probabilities: [{ value: '99', probability: 1 }] },
          { type: 'predicate', name: 'q7', probability: 0.9 },
          { type: 'predicate', name: 'q1', probability: 1.5 },
          { type: 'predicate', name: 'next', probability: 0.9 },
          { type: 'predicate', name: 'q1', probability: 0.2 },
          { type: 'predicate', name: 'q1', probability: 0.9 },
        ],
      }),
      qs,
    );
    expect(reply).toMatchObject({ answers: [{ id: 'b', value: 'no', p: 0.8 }] });
    expect(typeof reply !== 'string' && reply.answers).toHaveLength(1);
  });

  it('a malformed body is bad_response; a refusal is refused', () => {
    expect(fromOpenAIDecisionsResponse('<html>oops</html>', CONFORMANCE_QUESTIONS)).toBe('bad_response');
    expect(fromOpenAIDecisionsResponse(JSON.stringify({ output: [] }), CONFORMANCE_QUESTIONS)).toBe('bad_response');
    expect(fromOpenAIDecisionsResponse(JSON.stringify({ answers: [] }), CONFORMANCE_QUESTIONS)).toBe('bad_response');
    expect(fromOpenAIDecisionsResponse(JSON.stringify({ answers: [{ name: 'q0', refusal: PROVIDER_TEXT }] }), CONFORMANCE_QUESTIONS)).toBe('refused');
    expect(fromOpenAIDecisionsResponse(JSON.stringify({ refusal: PROVIDER_TEXT, answers: [] }), CONFORMANCE_QUESTIONS)).toBe('refused');
  });
});

describe('the adapter against the recorded fake', () => {
  it('sends the mapped request to the endpoint with the key in the Authorization header, and returns the answers with the pinned version', async () => {
    const http = new FakeOpenAIDecisions(KEY);
    const out = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { modelVersion: 'gpt-6-luna-pin' });
    expect(http.requests).toHaveLength(1);
    const req = http.requests[0]!;
    expect(req).toMatchObject({ method: 'POST', url: OPENAI_DECISIONS_ENDPOINT, keyPresent: true, timeoutMs: OPENAI_DECISIONS_TIMEOUT_MS, body: RECORDED.request });
    expect(keyCalls).toEqual([{ provider: 'openai', scope: { orgId: ORG } }]);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    // The reply names its model: that is the version recorded. The configured pin is the fallback.
    expect(out.result).toMatchObject({ backend: 'openai', model: OPENAI_DECISIONS_MODEL, modelVersion: 'gpt-6-luna', inputTokens: 439 });
    expect(out.result.answers.map((a) => [a.id, a.value])).toEqual([['next', '14'], ['progress', '0'], ['landed', 'no']]);
  });

  it('falls back to the configured pin when the reply names no model, and logs the version on every call', async () => {
    const http = new FakeOpenAIDecisions(KEY);
    const { model: _m, ...noModel } = RECORDED.response;
    http.stub({ status: 200, body: noModel }).stub({ status: 503, body: errorBody('server_error', 'server_error') });
    const before = logged.length;
    const a = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { modelVersion: 'gpt-6-luna-2026-12' });
    const b = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { modelVersion: 'gpt-6-luna-2026-12' });
    expect(a.ok && a.result.modelVersion).toBe('gpt-6-luna-2026-12');
    expect(b).toMatchObject({ ok: false, code: 'unavailable', modelVersion: 'gpt-6-luna-2026-12' });
    const lines = logged.slice(before).filter((l) => l.startsWith('decision call'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('version=gpt-6-luna-2026-12 outcome=ok');
    expect(lines[1]).toContain('version=gpt-6-luna-2026-12 outcome=unavailable');
  });

  it.each([
    [{ status: 429, body: errorBody('rate_limit_exceeded', 'requests') }, 'rate_limited'],
    [{ status: 429, body: errorBody('insufficient_quota', 'insufficient_quota') }, 'rate_limited'],
    [{ status: 500, body: errorBody('server_error', 'server_error') }, 'unavailable'],
    [{ status: 502, body: 'Bad gateway' }, 'unavailable'],
    [{ status: 503, body: '' }, 'unavailable'],
    [{ status: 404, body: errorBody('model_not_found') }, 'unavailable'],
    [{ status: 401, body: errorBody('invalid_api_key') }, 'auth'],
    [{ status: 403, body: errorBody('unsupported_country_region_territory') }, 'auth'],
    [{ status: 400, body: errorBody('content_policy_violation') }, 'refused'],
    [{ status: 400, body: errorBody('invalid_type') }, 'refused'],
    [{ status: 200, body: 'not json at all' }, 'bad_response'],
    [{ status: 200, body: { answers: 'nope' } }, 'bad_response'],
    [{ error: 'timeout' as const }, 'timeout'],
    [{ error: 'network' as const }, 'unavailable'],
    [{ error: 'unresolvable' as const }, 'unavailable'],
    [{ error: 'too_large' as const }, 'bad_response'],
  ])('%j gives the closed code %s, and the port answers null', async (stub, code) => {
    const http = new FakeOpenAIDecisions(KEY).stub(stub).stub(stub);
    const adapter = make(http);
    const out = await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal());
    expect(out).toMatchObject({ ok: false, code });
    expect(await adapter.port(who).ask(STATE, CONFORMANCE_QUESTIONS, signal())).toBeNull();
    expect(DECISION_CALL_CODES).toContain(code);
    expect(JSON.stringify(out)).not.toContain(PROVIDER_TEXT);
  });

  it('a backend slower than the deadline is timeout (2 s by default; shortened here), and the call returns soon after it', async () => {
    const http = new FakeOpenAIDecisions(KEY).stub({ hang: true });
    const t0 = Date.now();
    const out = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { timeoutMs: 60 });
    expect(out).toMatchObject({ ok: false, code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('the caller\'s signal is merged with the deadline: an abort ends the call with timeout, uncounted', async () => {
    const http = new FakeOpenAIDecisions(KEY).stub({ hang: true });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const out = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, ac.signal);
    expect(out).toMatchObject({ ok: false, code: 'timeout' });
    expect(usage).toHaveLength(0);
  });

  it('no key: no request is sent, the code is no_key, nothing is counted', async () => {
    const http = new FakeOpenAIDecisions(KEY);
    expect(await make(http, keys('none')).call(who, STATE, CONFORMANCE_QUESTIONS, signal())).toMatchObject({ ok: false, code: 'no_key' });
    expect(await make(http, null).call(who, STATE, CONFORMANCE_QUESTIONS, signal())).toMatchObject({ ok: false, code: 'no_key' });
    expect(http.requests).toHaveLength(0);
    expect(usage).toHaveLength(0);
  });

  it('counts usage per call: input tokens and an estimated cost for an answer, a failure for a code, the run named', async () => {
    const http = new FakeOpenAIDecisions(KEY);
    http.stub({ status: 200, body: RECORDED.response }).stub({ status: 429, body: errorBody('rate_limit_exceeded') });
    const adapter = make(http);
    const ok = await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal());
    await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal());
    expect(ok.ok && ok.estimatedCostUsd).toBeCloseTo((439 * 0.1) / 1e6, 12);
    expect(usage).toEqual([
      { userId: USER, runId: RUN, backend: 'openai', modelVersion: 'gpt-6-luna', failed: false, inputTokens: 439, estimatedCostUsd: estimatedCostUsd(439, 0.1) },
      { userId: USER, runId: RUN, backend: 'openai', modelVersion: 'gpt-6-luna', failed: true, inputTokens: 0, estimatedCostUsd: 0 },
    ]);
  });

  it('a usage sink that throws changes nothing', async () => {
    const adapter = new OpenAIDecisionsAdapter(new FakeOpenAIDecisions(KEY), { record: async () => Promise.reject(new Error('db down')) } as unknown as DecisionUsage);
    adapter.keys = keys();
    expect((await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal())).ok).toBe(true);
  });

  it('label() names the backend and model, never a key or an address', () => {
    const label = make(new FakeOpenAIDecisions(KEY)).port(who).label();
    expect(label).toBe('OpenAI Decisions gpt-6-luna');
  });
});

describe('decision port conformance: the adapter bound to the fake per scenario', () => {
  const scenarios: Record<DecisionBackendScenario, (http: FakeOpenAIDecisions) => void> = {
    answers: () => undefined,
    error: (h) => (h.always = { status: 500, body: errorBody('server_error', 'server_error') }),
    malformed: (h) => (h.always = { status: 200, body: '{"answers": [ truncated' }),
    refusal: (h) => (h.always = { status: 400, body: errorBody('content_policy_violation') }),
    hang: (h) => (h.always = { hang: true }),
  };
  for (const c of decisionPortConformance((scenario) => {
    const http = new FakeOpenAIDecisions(KEY);
    scenarios[scenario](http);
    return make(http).port(who, { timeoutMs: 10_000 });
  })) {
    it(c.name, () => c.run());
  }
});

describe('the administrator\'s Test', () => {
  it('asks one synthetic question and answers ok with the latency, not counted in anyone\'s usage', async () => {
    const http = new FakeOpenAIDecisions(KEY).stub({ status: 200, body: { model: 'gpt-6-luna', answers: [{ type: 'choice', name: 'q0', choice: '2', probabilities: [{ value: '1', probability: 0 }, { value: '2', probability: 1 }, { value: '3', probability: 0 }, { value: 'none', probability: 0 }] }], usage: { input_tokens: 80 } } });
    const res = await new OpenAIDecisionsTester(make(http)).test({ backend: 'openai', model: 'gpt-6-luna', orgId: ORG, signal: signal() });
    expect(res).toEqual({ ok: true, code: 'ok', latencyMs: expect.any(Number) });
    expect((http.requests[0]!.body as { questions: unknown[]; input: string }).questions).toEqual([toOpenAIDecisionsRequest('m', '', [OPENAI_DECISIONS_TEST_QUESTION]).questions[0]]);
    expect(usage).toHaveLength(0);
  });

  it.each([
    [{ status: 401, body: errorBody('invalid_api_key') }, 'rejected', 'auth'],
    [{ status: 429, body: errorBody('rate_limit_exceeded') }, 'unavailable', 'rate_limited'],
    [{ status: 200, body: 'x' }, 'failed', 'bad_response'],
  ])('%j answers %s', async (stub, code, reason) => {
    const res = await new OpenAIDecisionsTester(make(new FakeOpenAIDecisions(KEY).stub(stub))).test({ backend: 'openai', model: 'gpt-6-luna', orgId: null, signal: signal() });
    expect(res).toMatchObject({ ok: false, code, reason });
  });

  it('no key, an unknown backend and a malformed model id are answered without a request', async () => {
    const http = new FakeOpenAIDecisions(KEY);
    expect(await new OpenAIDecisionsTester(make(http, keys('none'))).test({ backend: 'openai', model: 'gpt-6-luna', orgId: null, signal: signal() })).toMatchObject({ ok: false, code: 'no_key' });
    expect(await new OpenAIDecisionsTester(make(http)).test({ backend: 'clef', model: 'x', orgId: null, signal: signal() })).toEqual({ ok: false, code: 'unknown_backend' });
    expect(await new OpenAIDecisionsTester(make(http)).test({ backend: 'openai', model: 'a b/c', orgId: null, signal: signal() })).toEqual({ ok: false, code: 'unknown_model' });
    expect(http.requests).toHaveLength(0);
  });
});

describe('secret egress: the planted key', () => {
  it('reached the request header and nothing else: no log line, error, span attribute, usage row or returned value', async () => {
    tracing.reset();
    const outputs: unknown[] = [];
    const stubs = [
      { status: 200, body: RECORDED.response },
      { status: 401, body: { error: { message: `Incorrect API key provided: ${KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } } },
      { status: 429, body: errorBody('rate_limit_exceeded') },
      { status: 500, body: `upstream echoed ${KEY}` },
      { status: 200, body: `not json ${KEY}` },
      { error: 'network' as const },
    ];
    const http = new FakeOpenAIDecisions(KEY);
    for (const s of stubs) http.stub(s);
    const adapter = make(http);
    for (let i = 0; i < stubs.length; i++) outputs.push(await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal()));
    http.stub({ hang: true });
    outputs.push(await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { timeoutMs: 30 }));
    outputs.push(await make(http, keys('none')).call(who, STATE, CONFORMANCE_QUESTIONS, signal()));
    outputs.push(await adapter.port(who).ask(STATE, CONFORMANCE_QUESTIONS, signal()));
    outputs.push(await new OpenAIDecisionsTester(adapter).test({ backend: 'openai', model: 'gpt-6-luna', orgId: ORG, signal: signal() }));

    expect(http.requests.every((r) => r.keyPresent)).toBe(true);
    const spans = tracing.spans().filter((s) => s.name === 'decision_model.call');
    expect(spans.length).toBeGreaterThanOrEqual(stubs.length + 2);
    const everything = [JSON.stringify(outputs), JSON.stringify(usage), logged.join('\n'), spans.map(spanText).join('\n')].join('\n');
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(KEY.slice(-12));
    expect(everything).not.toContain(PROVIDER_TEXT);
    expect(everything).not.toContain('Incorrect API key');
    // The span carries the closed outcome, the version and the counts: no state, no prompt, no answer.
    expect(spans[0]!.attributes).toMatchObject({ 'decision_model.backend': 'openai', 'decision_model.outcome': 'ok', 'decision_model.model_version': 'gpt-6-luna', 'decision_model.input_tokens': 439 });
    expect(everything).not.toContain('billing.example.test');
  });
});
