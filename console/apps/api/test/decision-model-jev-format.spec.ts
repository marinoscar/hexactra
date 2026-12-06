// The Jev-format adapter (E62.6, #1401): the same contract suite as OpenAI Decisions' (E62.5) against a Jev-format fake (the real
// adapter, the console's `OutboundHttp` port replaced in process): the question mapping, the answer shapes, the three endpoints
// (TypeSafe Jev, Cloudflare Clef on Workers AI, a self-hosted service), the closed codes, the deadline, usage, the decision port's
// conformance cases per backend, the Test and its dispatcher, the port factory; a cross-adapter check (both adapters, each against its own
// fake scripted with equivalent answers, return the same question ids and answer shapes); and a secret-egress check: a planted key is in no
// log line, error, span attribute, usage row or returned value.
import { Logger } from '@nestjs/common';
import { CONFORMANCE_QUESTIONS, decisionPortConformance, type DecisionBackendScenario } from '@marinoscar/hexactra-agent/testing';
import { readAnswer, type DecisionAnswer, type DecisionQuestion } from '@marinoscar/hexactra-agent';

import { SecretBytes } from '../src/secrets/secrets-provider.port';
import type { ServiceCredentialRef } from '../src/service-credentials/service-credential.port';
import { CLOUDFLARE_CLEF_BACKEND_ID, DECISION_BACKENDS, JEV_SELF_HOSTED_BACKEND_ID, TYPESAFE_JEV_BACKEND_ID } from '../src/decision-model/backends';
import { DecisionBackendTesterDispatcher } from '../src/decision-model/decision-backend-tester.dispatcher';
import { DecisionPortFactory, UNAVAILABLE_DECISION_PORT } from '../src/decision-model/decision-port.factory';
import type { DecisionUsage, DecisionUsageEvent } from '../src/decision-model/decision-usage.service';
import { JEV_TIMEOUT_MS, JevFormatAdapter, type JevCallOptions, type JevKeyResolver } from '../src/decision-model/jev-format.adapter';
import { JevFormatTester } from '../src/decision-model/jev-format.tester';
import { DECISION_CALL_CODES, fromJevResponse, jevEndpoint, jevRequestJson, jevRequestProblem, toJevRequest, TYPESAFE_JEV_ENDPOINT } from '../src/decision-model/jev-format.wire';
import { OpenAIDecisionsAdapter, type DecisionKeyResolver } from '../src/decision-model/openai-decisions.adapter';
import { OpenAIDecisionsTester, OPENAI_DECISIONS_TEST_QUESTION } from '../src/decision-model/openai-decisions.tester';
import type { AgentModeService } from '../src/decision-model/resolve-agent-mode';
import { cloudflareEnvelope, cloudflareError, FakeJevFormat, JEV_PROVIDER_TEXT, JEV_REPLY, typesafeError } from './helpers/fake-jev-format';
import { FakeOpenAIDecisions, RECORDED } from './helpers/fake-openai-decisions';
import { installMemoryTracing, spanText } from './helpers/otel-memory';

const KEY = 'jev-planted-decision-key-0123456789abcdef';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const STATE = RECORDED.request.input;
const ORG = '00000000-0000-4000-8000-00000000000a';
const USER = '00000000-0000-4000-8000-00000000000b';
const RUN = '00000000-0000-4000-8000-00000000000c';

const logged: string[] = [];
const keyCalls: { ref: ServiceCredentialRef; who: unknown; opts: unknown }[] = [];
const usage: DecisionUsageEvent[] = [];

function keys(answer: 'key' | 'none' | 'throws' = 'key'): JevKeyResolver {
  return {
    resolveDetailed: async (ref, who, opts) => {
      keyCalls.push({ ref, who, opts });
      if (answer === 'throws') throw new Error(`credential store down for ${KEY}`);
      if (answer === 'none') return { found: null, reason: 'NONE' };
      return { found: { tier: 'organization', value: SecretBytes.from(KEY) } };
    },
  };
}

const sink = () => ({ record: async (e: DecisionUsageEvent) => void usage.push(e) }) as unknown as DecisionUsage;

function make(http: FakeJevFormat, resolver: JevKeyResolver | null = keys()): JevFormatAdapter {
  const adapter = new JevFormatAdapter(http, sink());
  adapter.keys = resolver;
  return adapter;
}

const who = { userId: USER, orgId: ORG, runId: RUN };
const signal = () => new AbortController().signal;
const TS: JevCallOptions = { backend: TYPESAFE_JEV_BACKEND_ID };
const CF: JevCallOptions = { backend: CLOUDFLARE_CLEF_BACKEND_ID, settings: { cloudflareAccountId: ACCOUNT } };
const SELF: JevCallOptions = { backend: JEV_SELF_HOSTED_BACKEND_ID, settings: { selfHostedBaseUrl: 'https://decide.example.test/jev/' } };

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

describe('the catalog', () => {
  it('has the three Jev-format backends after OpenAI Decisions, keyed by service credential, with pinned models', () => {
    expect(DECISION_BACKENDS.map((b) => [b.id, b.family, b.keySource, b.defaultModel])).toEqual([
      ['openai', 'openai', 'ai_provider', 'gpt-6-luna'],
      ['cloudflare-clef', 'jev', 'service_credential', 'clef-flash'],
      ['typesafe-jev', 'jev', 'service_credential', 'jev-1.14.0'],
      ['jev-self-hosted', 'jev', 'service_credential', 'clef-flash'],
    ]);
    // A moving alias is never offered.
    for (const b of DECISION_BACKENDS) for (const m of b.models) expect(m.id).not.toMatch(/latest|preview/);
  });
});

describe('the question mapping (Jev format)', () => {
  it('maps choice (criteria, with none last), score (ordered criteria) and yes/no (noul), with the state as `state`', () => {
    expect(toJevRequest('jev-1.14.0', STATE, CONFORMANCE_QUESTIONS)).toEqual({
      model: 'jev-1.14.0',
      state: STATE,
      questions: {
        q0: { type: 'choice', instructions: CONFORMANCE_QUESTIONS[0]!.prompt, criteria: { '14': 'Billing', '22': 'Help', scroll: 'Scroll down', none: 'None of these' } },
        q1: { type: 'score', instructions: CONFORMANCE_QUESTIONS[1]!.prompt, criteria: ['0', '1', '2', '3', '4'] },
        q2: { type: 'noul', instructions: CONFORMANCE_QUESTIONS[2]!.prompt },
      },
    });
  });

  it('is the OpenAI request mapped mechanically: predicate ↔ noul, choices ↔ criteria, input ↔ state', () => {
    const jev = toJevRequest('m', STATE, CONFORMANCE_QUESTIONS);
    const openai = RECORDED.request as { input: string; questions: { type: string; name: string; instructions: string; choices?: { value: string; description: string }[]; levels?: { label: string }[] }[] };
    expect(jev.state).toBe(openai.input);
    for (const q of openai.questions) {
      const j = jev.questions[q.name] as { type: string; instructions: string; criteria?: unknown };
      expect(j.type).toBe(q.type === 'predicate' ? 'noul' : q.type);
      expect(j.instructions).toBe(q.instructions);
      if (q.choices) expect(j.criteria).toEqual(Object.fromEntries(q.choices.map((c) => [c.value, c.description])));
      if (q.levels) expect(j.criteria).toEqual(q.levels.map((l) => l.label));
    }
  });

  it('keeps the offered option order in the bytes sent, numeric mark ids included (a JS object would sort them)', () => {
    const q: DecisionQuestion = { id: 'x', kind: 'choice', prompt: 'Pick', options: [{ id: '22', label: 'Help' }, { id: 'scroll', label: 'Scroll' }, { id: '14', label: 'Billing' }], allowNone: true };
    const raw = jevRequestJson('m', 's', [q]);
    expect(raw).toContain('"criteria":{"22":"Help","scroll":"Scroll","14":"Billing","none":"None of these"}');
    expect(JSON.parse(raw)).toBeTruthy();
  });

  it('escapes the state, prompts and labels as JSON, and names wire questions by index, never by the port id', () => {
    const raw = jevRequestJson('m', 'line "one"\n\\two', [{ id: 'next#a', kind: 'yesno', prompt: 'say "yes"' }, { id: 'next#b', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'a "b"' }, { id: '2', label: ' ' }] }]);
    const parsed = JSON.parse(raw) as { state: string; questions: Record<string, { instructions: string; criteria?: Record<string, string> }> };
    expect(parsed.state).toBe('line "one"\n\\two');
    expect(Object.keys(parsed.questions)).toEqual(['q0', 'q1']);
    expect(parsed.questions.q0!.instructions).toBe('say "yes"');
    expect(parsed.questions.q1!.criteria).toEqual({ '1': 'a "b"', '2': ' ' });
  });

  it('refuses, before any request, what the format cannot carry', () => {
    expect(jevRequestProblem(CONFORMANCE_QUESTIONS)).toBeNull();
    expect(jevRequestProblem([])).toBe('bad_question');
    expect(jevRequestProblem(Array.from({ length: 65 }, (_, i) => ({ id: `y${i}`, kind: 'yesno' as const, prompt: 'p' })))).toBe('too_many_questions');
    expect(jevRequestProblem([{ id: 'c', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'a' }] }])).toBe('bad_question');
    expect(jevRequestProblem([{ id: 'c', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'a' }, { id: '1', label: 'b' }] }])).toBe('bad_question');
    expect(jevRequestProblem([{ id: 's', kind: 'score', prompt: 'p', levels: Array.from({ length: 11 }, (_, i) => String(i)) }])).toBe('bad_question');
  });
});

describe('the endpoints', () => {
  it('TypeSafe is fixed; Cloudflare is Workers AI\'s run route under the account; self-hosted is <address>/v1/systemone', () => {
    expect(jevEndpoint(TYPESAFE_JEV_BACKEND_ID, 'jev-1.14.0', {})).toEqual({ url: 'https://api.typesafe.ai/v1/systemone', host: 'api.typesafe.ai', allowedHosts: [], allowInsecureHttp: false });
    expect(jevEndpoint(CLOUDFLARE_CLEF_BACKEND_ID, 'clef-flash', { cloudflareAccountId: ACCOUNT })).toEqual({ url: `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/@cf/cloudflare/clef-flash`, host: 'api.cloudflare.com', allowedHosts: [], allowInsecureHttp: false });
    expect(jevEndpoint(JEV_SELF_HOSTED_BACKEND_ID, 'clef-flash', { selfHostedBaseUrl: 'https://decide.example.test/jev/' })).toEqual({ url: 'https://decide.example.test/jev/v1/systemone', host: 'decide.example.test', allowedHosts: [], allowInsecureHttp: false });
  });

  it('a self-hosted service on a private network may use http, for its own host only', () => {
    expect(jevEndpoint(JEV_SELF_HOSTED_BACKEND_ID, 'clef', { selfHostedBaseUrl: 'http://10.0.0.5:8080' })).toBeNull();
    expect(jevEndpoint(JEV_SELF_HOSTED_BACKEND_ID, 'clef', { selfHostedBaseUrl: 'http://10.0.0.5:8080', selfHostedPrivate: true })).toEqual({ url: 'http://10.0.0.5:8080/v1/systemone', host: '10.0.0.5', allowedHosts: ['10.0.0.5'], allowInsecureHttp: true });
  });

  it('missing or malformed settings give no endpoint', () => {
    expect(jevEndpoint(CLOUDFLARE_CLEF_BACKEND_ID, 'clef-flash', {})).toBeNull();
    expect(jevEndpoint(CLOUDFLARE_CLEF_BACKEND_ID, 'clef-flash', { cloudflareAccountId: '../../evil' })).toBeNull();
    expect(jevEndpoint(CLOUDFLARE_CLEF_BACKEND_ID, '../x', { cloudflareAccountId: ACCOUNT })).toBeNull();
    expect(jevEndpoint(JEV_SELF_HOSTED_BACKEND_ID, 'clef', { selfHostedBaseUrl: 'https://u:p@decide.example.test' })).toBeNull();
    expect(jevEndpoint(JEV_SELF_HOSTED_BACKEND_ID, 'clef', { selfHostedBaseUrl: 'ftp://decide.example.test' })).toBeNull();
    expect(jevEndpoint('openai', 'gpt-6-luna', {})).toBeNull();
  });
});

describe('the answer shapes', () => {
  it('reads the Jev reply: a choice and a score (probabilities by key), a noul (P(yes)), the versioned model and the tokens', () => {
    const reply = fromJevResponse(JSON.stringify(JEV_REPLY), CONFORMANCE_QUESTIONS);
    if (typeof reply === 'string') throw new Error(reply);
    expect(reply.model).toBe('jev-1.14.0');
    expect(reply.inputTokens).toBe(412);
    const [next, progress, landed] = reply.answers;
    expect(next).toEqual({ id: 'next', value: '14', p: 1, dist: { '14': 1, '22': 0, scroll: 0, none: 0 } });
    expect(progress).toEqual({ id: 'progress', value: '0', p: 0.43, dist: { '0': 0.43, '1': 0.19, '2': 0.11, '3': 0.08, '4': 0.19 } });
    expect(landed!.value).toBe('no');
    expect(landed!.p).toBeCloseTo(0.9);
    for (const a of reply.answers) expect(readAnswer(CONFORMANCE_QUESTIONS.find((q) => q.id === a.id)!, a)).not.toBeNull();
  });

  it('opens Workers AI\'s envelope; success: false is refused', () => {
    expect(fromJevResponse(JSON.stringify(cloudflareEnvelope(JEV_REPLY)), CONFORMANCE_QUESTIONS)).toMatchObject({ model: 'jev-1.14.0', answers: [{ id: 'next' }, { id: 'progress' }, { id: 'landed' }] });
    expect(fromJevResponse(JSON.stringify(cloudflareError(5006)), CONFORMANCE_QUESTIONS)).toBe('refused');
  });

  it('reads score levels by legend index, and by level text; takes the most probable choice when none is named', () => {
    const qs: DecisionQuestion[] = [
      { id: 's', kind: 'score', prompt: 'p', levels: ['low', 'mid', 'high'] },
      { id: 'c', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'a' }, { id: '2', label: 'b' }] },
    ];
    const byIndex = fromJevResponse(JSON.stringify({ answers: { q0: { type: 'score', probabilities: { '0': 0.1, '1': 0.2, '2': 0.7 } }, q1: { type: 'choice', probabilities: { '1': 0.3, '2': 0.7 } } } }), qs);
    expect(byIndex).toMatchObject({ answers: [{ id: 's', value: 'high', p: 0.7, dist: { low: 0.1, mid: 0.2, high: 0.7 } }, { id: 'c', value: '2', p: 0.7 }], model: null, inputTokens: 0 });
    expect(fromJevResponse(JSON.stringify({ answers: { q0: { type: 'score', probabilities: { low: 0.6, mid: 0.3, high: 0.1 } } } }), qs)).toMatchObject({ answers: [{ id: 's', value: 'low', p: 0.6 }] });
  });

  it('accepts none only with allowNone', () => {
    const q: DecisionQuestion = { id: 'c', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'a' }] };
    const body = JSON.stringify({ answers: { q0: { type: 'choice', choice: 'none', probabilities: { '1': 0.1, none: 0.9 } } } });
    expect(fromJevResponse(body, [{ ...q, allowNone: true }])).toMatchObject({ answers: [{ value: 'none', p: 0.9, dist: { '1': 0.1, none: 0.9 } }] });
    expect(fromJevResponse(body, [q])).toBe('bad_response');
  });

  it('drops a value outside the offered set, a key it was not sent, a wrong type and a probability outside [0, 1]', () => {
    const qs: DecisionQuestion[] = [
      { id: 'a', kind: 'choice', prompt: 'p', options: [{ id: '1', label: 'x' }, { id: '2', label: 'y' }] },
      { id: 'b', kind: 'yesno', prompt: 'p' },
      { id: 'c', kind: 'yesno', prompt: 'p' },
    ];
    const reply = fromJevResponse(
      JSON.stringify({ answers: { q0: { type: 'choice', choice: '99', probabilities: { '99': 1 } }, q7: { type: 'noul', noul: 0.9 }, q1: { type: 'noul', noul: 0.2 }, q2: { type: 'noul', noul: 1.5 }, next: { type: 'noul', noul: 0.9 }, 'q1 ': { type: 'choice', choice: '1' } } }),
      qs,
    );
    expect(reply).toMatchObject({ answers: [{ id: 'b', value: 'no', p: 0.8 }] });
    expect(typeof reply !== 'string' && reply.answers).toHaveLength(1);
    expect(fromJevResponse(JSON.stringify({ answers: { q0: { type: 'choice', choice: '1', probabilities: { '1': 0.9, '2': 0.1 } }, q1: { type: 'score', noul: 0.4 } } }), qs)).toMatchObject({ answers: [{ id: 'a' }] });
  });

  it('a malformed body is bad_response', () => {
    expect(fromJevResponse('<html>oops</html>', CONFORMANCE_QUESTIONS)).toBe('bad_response');
    expect(fromJevResponse(JSON.stringify({ answers: [] }), CONFORMANCE_QUESTIONS)).toBe('bad_response');
    expect(fromJevResponse(JSON.stringify({ answers: {} }), CONFORMANCE_QUESTIONS)).toBe('bad_response');
    expect(fromJevResponse(JSON.stringify({ result: { answers: 'x' }, success: true }), CONFORMANCE_QUESTIONS)).toBe('bad_response');
  });
});

describe('the adapter against the Jev-format fake', () => {
  it.each([
    ['TypeSafe Jev', TS, TYPESAFE_JEV_ENDPOINT, JEV_REPLY, 'jev-1.14.0'],
    ['Cloudflare Clef', CF, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/@cf/cloudflare/clef-flash`, cloudflareEnvelope({ ...JEV_REPLY, model: 'clef-flash' }), 'clef-flash'],
    ['self-hosted', SELF, 'https://decide.example.test/jev/v1/systemone', { ...JEV_REPLY, model: 'clef-flash' }, 'clef-flash'],
  ])('%s: sends the mapped request with the key in the Authorization header and returns the answers with the version', async (_name, opts, url, reply, model) => {
    const http = new FakeJevFormat(KEY).stub({ status: 200, body: reply });
    const out = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), opts);
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]).toMatchObject({ method: 'POST', url, keyPresent: true, timeoutMs: JEV_TIMEOUT_MS, body: toJevRequest(model, STATE, CONFORMANCE_QUESTIONS) });
    expect(keyCalls[0]).toMatchObject({ ref: { service: 'decision_model' }, who: { orgId: ORG }, opts: { allowTiers: ['organization', 'system'] } });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.result).toMatchObject({ backend: opts.backend, model, inputTokens: 412 });
    expect(out.result.answers.map((a) => [a.id, a.value])).toEqual([['next', '14'], ['progress', '0'], ['landed', 'no']]);
  });

  it('a self-hosted service with no stored key is called without an Authorization header; Cloudflare and TypeSafe without one are no_key', async () => {
    const http = new FakeJevFormat(null);
    expect((await make(http, keys('none')).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), SELF)).ok).toBe(true);
    expect(http.requests[0]!.authorizationSent).toBe(false);
    for (const opts of [TS, CF]) {
      expect(await make(http, keys('none')).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), opts)).toMatchObject({ ok: false, code: 'no_key' });
      expect(await make(http, keys('throws')).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), opts)).toMatchObject({ ok: false, code: 'no_key' });
      expect(await make(http, null).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), opts)).toMatchObject({ ok: false, code: 'no_key' });
    }
    expect(http.requests).toHaveLength(1);
    expect(usage).toHaveLength(1);
  });

  it('a private self-hosted service asks the address check for its own host only', async () => {
    const http = new FakeJevFormat(KEY);
    await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { backend: JEV_SELF_HOSTED_BACKEND_ID, settings: { selfHostedBaseUrl: 'http://10.0.0.5:8080', selfHostedPrivate: true } });
    expect(http.requests[0]).toMatchObject({ url: 'http://10.0.0.5:8080/v1/systemone', allowedHosts: ['10.0.0.5'], allowInsecureHttp: true });
    await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), TS);
    expect(http.requests[1]).toMatchObject({ allowedHosts: undefined, allowInsecureHttp: undefined });
  });

  it('an unconfigured backend, an unknown backend and a question set the format cannot carry send nothing and count nothing', async () => {
    const http = new FakeJevFormat(KEY);
    expect(await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { backend: CLOUDFLARE_CLEF_BACKEND_ID })).toMatchObject({ ok: false, code: 'unavailable' });
    expect(await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { backend: 'openai' })).toMatchObject({ ok: false, code: 'unavailable' });
    expect(await make(http).call(who, STATE, [], signal(), TS)).toMatchObject({ ok: false, code: 'bad_response' });
    expect(http.requests).toHaveLength(0);
    expect(usage).toHaveLength(0);
  });

  it('falls back to the configured pin when the reply names no model, and logs the version on every call', async () => {
    const http = new FakeJevFormat(KEY);
    const { model: _m, ...noModel } = JEV_REPLY;
    http.stub({ status: 200, body: noModel }).stub({ status: 503, body: typesafeError() });
    const before = logged.length;
    const a = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { ...TS, modelVersion: 'jev-1.14.0-pin' });
    const b = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { ...TS, modelVersion: 'jev-1.14.0-pin' });
    expect(a.ok && a.result.modelVersion).toBe('jev-1.14.0-pin');
    expect(b).toMatchObject({ ok: false, code: 'unavailable', modelVersion: 'jev-1.14.0-pin' });
    const lines = logged.slice(before).filter((l) => l.startsWith('decision call'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('backend=typesafe-jev model=jev-1.14.0 version=jev-1.14.0-pin outcome=ok');
    expect(lines[1]).toContain('version=jev-1.14.0-pin outcome=unavailable');
  });

  it.each([
    [{ status: 429, body: typesafeError('rate limited') }, 'rate_limited'],
    [{ status: 429, body: cloudflareError(3040) }, 'rate_limited'],
    [{ status: 500, body: typesafeError() }, 'unavailable'],
    [{ status: 502, body: 'Bad gateway' }, 'unavailable'],
    [{ status: 503, body: '' }, 'unavailable'],
    [{ status: 404, body: cloudflareError(7003) }, 'unavailable'],
    [{ status: 401, body: typesafeError('Invalid API key') }, 'auth'],
    [{ status: 403, body: cloudflareError(10000) }, 'auth'],
    [{ status: 400, body: cloudflareError(10000) }, 'auth'],
    [{ status: 400, body: typesafeError() }, 'refused'],
    [{ status: 422, body: typesafeError([{ loc: ['body', 'questions'], msg: JEV_PROVIDER_TEXT, type: 'value_error' }]) }, 'refused'],
    [{ status: 400, body: cloudflareError(5006) }, 'refused'],
    [{ status: 200, body: cloudflareError(5006) }, 'refused'],
    [{ status: 200, body: 'not json at all' }, 'bad_response'],
    [{ status: 200, body: { answers: 'nope' } }, 'bad_response'],
    [{ error: 'timeout' as const }, 'timeout'],
    [{ error: 'network' as const }, 'unavailable'],
    [{ error: 'private_target' as const }, 'unavailable'],
    [{ error: 'too_large' as const }, 'bad_response'],
  ])('%j gives the closed code %s, and the port answers null', async (stub, code) => {
    const http = new FakeJevFormat(KEY).stub(stub).stub(stub);
    const adapter = make(http);
    const out = await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), TS);
    expect(out).toMatchObject({ ok: false, code });
    expect(await adapter.port(who, TS).ask(STATE, CONFORMANCE_QUESTIONS, signal())).toBeNull();
    expect(DECISION_CALL_CODES).toContain(code);
    expect(JSON.stringify(out)).not.toContain(JEV_PROVIDER_TEXT);
  });

  it('a backend slower than the deadline is timeout (2 s by default; shortened here), and the call returns soon after it', async () => {
    expect(JEV_TIMEOUT_MS).toBe(2_000);
    const http = new FakeJevFormat(KEY).stub({ hang: true });
    const t0 = Date.now();
    const out = await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { ...CF, timeoutMs: 60 });
    expect(out).toMatchObject({ ok: false, code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("the caller's signal is merged with the deadline: an abort ends the call with timeout, uncounted", async () => {
    const http = new FakeJevFormat(KEY).stub({ hang: true });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    expect(await make(http).call(who, STATE, CONFORMANCE_QUESTIONS, ac.signal, TS)).toMatchObject({ ok: false, code: 'timeout' });
    expect(usage).toHaveLength(0);
  });

  it('counts usage per call under the backend id: input tokens and an estimated cost for an answer, a failure for a code', async () => {
    const http = new FakeJevFormat(KEY);
    http.stub({ status: 200, body: JEV_REPLY }).stub({ status: 429, body: typesafeError() }).stub({ status: 200, body: { ...JEV_REPLY, model: 'mine' } });
    const adapter = make(http);
    const ok = await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), TS);
    await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), TS);
    await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), SELF);
    expect(ok.ok && ok.estimatedCostUsd).toBeCloseTo((412 * 0.042) / 1e6, 12);
    expect(usage).toEqual([
      { userId: USER, runId: RUN, backend: 'typesafe-jev', modelVersion: 'jev-1.14.0', failed: false, inputTokens: 412, estimatedCostUsd: (412 * 0.042) / 1e6 },
      { userId: USER, runId: RUN, backend: 'typesafe-jev', modelVersion: 'jev-1.14.0', failed: true, inputTokens: 0, estimatedCostUsd: 0 },
      { userId: USER, runId: RUN, backend: 'jev-self-hosted', modelVersion: 'mine', failed: false, inputTokens: 412, estimatedCostUsd: 0 },
    ]);
  });

  it('a usage sink that throws changes nothing', async () => {
    const adapter = new JevFormatAdapter(new FakeJevFormat(KEY), { record: async () => Promise.reject(new Error('db down')) } as unknown as DecisionUsage);
    adapter.keys = keys();
    expect((await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), TS)).ok).toBe(true);
  });

  it('label() names the backend and model, never a key, an account or an address', () => {
    const adapter = make(new FakeJevFormat(KEY));
    expect(adapter.port(who, TS).label()).toBe('TypeSafe Jev jev-1.14.0');
    expect(adapter.port(who, { ...CF, model: 'clef' }).label()).toBe('Cloudflare Clef (Workers AI) clef');
    expect(adapter.port(who, SELF).label()).toBe('Self-hosted (Jev format) clef-flash');
  });
});

describe('decision port conformance: the adapter bound to the Jev-format fake per scenario', () => {
  const scenarios: Record<DecisionBackendScenario, (http: FakeJevFormat) => void> = {
    answers: () => undefined,
    error: (h) => (h.always = { status: 500, body: typesafeError() }),
    malformed: (h) => (h.always = { status: 200, body: '{"answers": { truncated' }),
    refusal: (h) => (h.always = { status: 400, body: cloudflareError(5006) }),
    hang: (h) => (h.always = { hang: true }),
  };
  for (const [name, opts] of [['TypeSafe Jev', TS], ['Cloudflare Clef', CF], ['self-hosted', SELF]] as const) {
    describe(name, () => {
      for (const c of decisionPortConformance((scenario) => {
        const http = new FakeJevFormat(KEY);
        if (opts === CF) http.always = { status: 200, body: cloudflareEnvelope(JEV_REPLY) };
        scenarios[scenario](http);
        return make(http).port(who, { ...opts, timeoutMs: 10_000 });
      })) {
        it(c.name, () => c.run());
      }
    });
  }
});

describe('cross-adapter: the same states and questions, equivalent scripted answers', () => {
  // One truth per question: the value and the full distribution. Each fake answers it in its own format.
  type Truth = { dist: Record<string, number> };
  const CASES: { state: string; questions: DecisionQuestion[]; truths: Truth[] }[] = [
    { state: STATE, questions: CONFORMANCE_QUESTIONS, truths: [{ dist: { '14': 0.97, '22': 0.01, scroll: 0.01, none: 0.01 } }, { dist: { '0': 0.1, '1': 0.2, '2': 0.4, '3': 0.2, '4': 0.1 } }, { dist: { yes: 0.8, no: 0.2 } }] },
    {
      state: 'Page: shop.example.test/cart\nMarks:\n[3] button "Accept cookies"\n[9] link "Checkout"\n[41] button "Close banner"\nPlan item: close the cookie banner',
      questions: [
        { id: 'next#a', kind: 'choice', prompt: 'To close the cookie banner, what is the next action?', options: [{ id: '41', label: 'button "Close banner"' }, { id: '3', label: 'button "Accept cookies"' }, { id: '9', label: 'link "Checkout"' }], allowNone: true },
        { id: 'covered', kind: 'yesno', prompt: 'Does a banner cover the page?' },
      ],
      truths: [{ dist: { '41': 0.62, '3': 0.35, '9': 0.02, none: 0.01 } }, { dist: { yes: 0.3, no: 0.7 } }],
    },
    {
      state: 'Page: mail.example.test/inbox\nMarks:\n[7] link "Statements"\nPlan item: open the newest statement',
      questions: [
        { id: 'sure', kind: 'score', prompt: 'How sure is it that the page shows the statements?', levels: ['no', 'maybe', 'yes'] },
        { id: 'next', kind: 'choice', prompt: 'Which mark?', options: [{ id: '7', label: 'link "Statements"' }, { id: 'scroll', label: 'Scroll down' }] },
      ],
      truths: [{ dist: { no: 0.05, maybe: 0.15, yes: 0.8 } }, { dist: { '7': 0.4, scroll: 0.6 } }],
    },
  ];

  const top = (dist: Record<string, number>) => Object.entries(dist).reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  function openaiReply(qs: DecisionQuestion[], truths: Truth[]) {
    return {
      model: 'gpt-6-luna',
      answers: qs.map((q, i) => {
        const d = truths[i]!.dist;
        if (q.kind === 'yesno') return { type: 'predicate', name: `q${i}`, probability: d.yes };
        if (q.kind === 'score') return { type: 'score', name: `q${i}`, probabilities: q.levels.map((l, k) => ({ value: k, label: l, probability: d[l] })), confidence: 0.5 };
        return { type: 'choice', name: `q${i}`, choice: top(d), probabilities: Object.entries(d).map(([value, probability]) => ({ value, probability })), confidence: 0.5 };
      }),
      usage: { input_tokens: 100 },
    };
  }
  function jevReply(qs: DecisionQuestion[], truths: Truth[]) {
    return {
      model: 'jev-1.14.0',
      answers: Object.fromEntries(
        qs.map((q, i) => {
          const d = truths[i]!.dist;
          if (q.kind === 'yesno') return [`q${i}`, { type: 'noul', noul: d.yes }];
          if (q.kind === 'score') return [`q${i}`, { type: 'score', score: 1, confidence: 0.5, legend: Object.fromEntries(q.levels.map((l, k) => [String(k), l])), probabilities: Object.fromEntries(q.levels.map((l, k) => [String(k), d[l]])) }];
          return [`q${i}`, { type: 'choice', choice: top(d), confidence: 0.5, probabilities: d }];
        }),
      ),
      usage: { input_tokens: 100, output_tokens: 0 },
    };
  }
  const shape = (answers: DecisionAnswer[]) => answers.map((a) => ({ id: a.id, value: a.value, p: Math.round(a.p * 1e9) / 1e9, dist: Object.fromEntries(Object.entries(a.dist).map(([k, v]) => [k, Math.round(v * 1e9) / 1e9])) }));

  it.each(CASES.map((c, i) => [i, c] as const))('state %i: both adapters answer the same question ids with the same values and distributions', async (_i, c) => {
    const openaiHttp = new FakeOpenAIDecisions(KEY).stub({ status: 200, body: openaiReply(c.questions, c.truths) });
    const openai = new OpenAIDecisionsAdapter(openaiHttp, sink());
    openai.keys = { resolveForSystem: async () => ({ apiKey: KEY, keySource: 'org' as const, tier: 'org' as const }) } as DecisionKeyResolver;
    const jevHttp = new FakeJevFormat(KEY).stub({ status: 200, body: jevReply(c.questions, c.truths) });
    const a = await openai.port(who).ask(c.state, c.questions, signal());
    const b = await make(jevHttp).port(who, TS).ask(c.state, c.questions, signal());
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.answers.map((x) => x.id)).toEqual(c.questions.map((q) => q.id));
    expect(shape(b!.answers)).toEqual(shape(a!.answers));
    for (const ans of b!.answers) expect(readAnswer(c.questions.find((q) => q.id === ans.id)!, ans)).not.toBeNull();
    // The same state reached both backends, under each format's own field.
    expect((openaiHttp.requests[0]!.body as { input: string }).input).toBe(c.state);
    expect((jevHttp.requests[0]!.body as { state: string }).state).toBe(c.state);
  });
});

describe("the administrator's Test", () => {
  it('asks the synthetic question and answers ok with the latency, not counted in anyone\'s usage', async () => {
    const http = new FakeJevFormat(KEY).stub({ status: 200, body: { model: 'jev-1.14.0', answers: { q0: { type: 'choice', choice: '2', confidence: 1, probabilities: { '1': 0, '2': 1, '3': 0, none: 0 } } }, usage: { input_tokens: 80, output_tokens: 0 } } });
    const res = await new JevFormatTester(make(http)).test({ backend: 'typesafe-jev', model: 'jev-1.14.0', orgId: ORG, signal: signal() });
    expect(res).toEqual({ ok: true, code: 'ok', latencyMs: expect.any(Number) });
    expect((http.requests[0]!.body as { questions: Record<string, unknown> }).questions).toEqual(toJevRequest('m', '', [OPENAI_DECISIONS_TEST_QUESTION]).questions);
    expect(usage).toHaveLength(0);
  });

  it.each([
    [{ status: 401, body: typesafeError() }, 'rejected', 'auth'],
    [{ status: 429, body: typesafeError() }, 'unavailable', 'rate_limited'],
    [{ status: 200, body: 'x' }, 'failed', 'bad_response'],
  ])('%j answers %s', async (stub, code, reason) => {
    const res = await new JevFormatTester(make(new FakeJevFormat(KEY).stub(stub))).test({ backend: 'cloudflare-clef', model: 'clef', orgId: null, signal: signal(), settings: { cloudflareAccountId: ACCOUNT } });
    expect(res).toMatchObject({ ok: false, code, reason });
  });

  it('an unknown backend or model, missing settings and no key are answered without a request', async () => {
    const http = new FakeJevFormat(KEY);
    const t = new JevFormatTester(make(http));
    expect(await t.test({ backend: 'openai', model: 'gpt-6-luna', orgId: null, signal: signal() })).toEqual({ ok: false, code: 'unknown_backend' });
    expect(await t.test({ backend: 'typesafe-jev', model: 'jev-latest', orgId: null, signal: signal() })).toEqual({ ok: false, code: 'unknown_model' });
    expect(await t.test({ backend: 'cloudflare-clef', model: 'clef-flash', orgId: null, signal: signal() })).toEqual({ ok: false, code: 'not_configured' });
    expect(await t.test({ backend: 'jev-self-hosted', model: 'clef', orgId: null, signal: signal(), settings: { selfHostedBaseUrl: 'http://10.0.0.5' } })).toEqual({ ok: false, code: 'not_configured' });
    expect(await new JevFormatTester(make(http, keys('none'))).test({ backend: 'typesafe-jev', model: 'jev-1.14.0', orgId: null, signal: signal() })).toMatchObject({ ok: false, code: 'no_key' });
    expect(http.requests).toHaveLength(0);
  });
});

describe('the Test dispatcher', () => {
  it('routes openai to OpenAI Decisions\' tester and each Jev-format backend to the Jev tester, dropping the adapter\'s reason', async () => {
    const openai = { test: jest.fn(async () => ({ ok: true, code: 'ok' as const, latencyMs: 5 })) };
    const jev = { test: jest.fn(async () => ({ ok: false, code: 'rejected' as const, latencyMs: 9, reason: 'auth' as const })) };
    const d = new DecisionBackendTesterDispatcher(openai as unknown as OpenAIDecisionsTester, jev as unknown as JevFormatTester);
    expect(await d.test({ backend: 'openai', model: 'gpt-6-luna', orgId: null, signal: signal() })).toEqual({ ok: true, code: 'ok', latencyMs: 5 });
    for (const backend of ['cloudflare-clef', 'typesafe-jev', 'jev-self-hosted']) {
      expect(await d.test({ backend, model: 'm', orgId: null, signal: signal() })).toEqual({ ok: false, code: 'rejected', latencyMs: 9 });
    }
    expect(await d.test({ backend: 'https://evil.example.test', model: 'm', orgId: null, signal: signal() })).toEqual({ ok: false, code: 'unknown_backend' });
    expect(openai.test).toHaveBeenCalledTimes(1);
    expect(jev.test.mock.calls.map((c) => (c as unknown as [{ backend: string }])[0].backend)).toEqual(['cloudflare-clef', 'typesafe-jev', 'jev-self-hosted']);
  });
});

describe('the backend port factory', () => {
  const admin = { enabled: true, backend: 'cloudflare-clef', model: 'clef', cloudflareAccountId: ACCOUNT, selfHostedBaseUrl: 'https://decide.example.test', selfHostedPrivate: false };
  function factory(jevHttp: FakeJevFormat, openaiHttp: FakeOpenAIDecisions) {
    const modes = { adminSettings: async () => admin } as unknown as AgentModeService;
    const openai = new OpenAIDecisionsAdapter(openaiHttp, sink());
    openai.keys = { resolveForSystem: async () => ({ apiKey: KEY, keySource: 'org' as const, tier: 'org' as const }) } as DecisionKeyResolver;
    return new DecisionPortFactory(modes, openai, make(jevHttp));
  }

  it("gives each backend's port with the administrator's model and settings, a default model for another backend, null for an unknown one", async () => {
    const jevHttp = new FakeJevFormat(KEY).stub({ status: 200, body: cloudflareEnvelope(JEV_REPLY) }).stub({ status: 200, body: JEV_REPLY }).stub({ status: 200, body: JEV_REPLY });
    const openaiHttp = new FakeOpenAIDecisions(KEY);
    const f = factory(jevHttp, openaiHttp);
    const cf = await f.decisionBackendPort('cloudflare-clef', who);
    expect(cf.label()).toBe('Cloudflare Clef (Workers AI) clef');
    expect(await cf.ask(STATE, CONFORMANCE_QUESTIONS, signal())).toMatchObject({ backend: 'cloudflare-clef', model: 'clef' });
    expect(jevHttp.requests[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/@cf/cloudflare/clef`);
    expect(await (await f.decisionBackendPort('typesafe-jev', who)).ask(STATE, CONFORMANCE_QUESTIONS, signal())).toMatchObject({ model: 'jev-1.14.0' });
    expect(await (await f.decisionBackendPort('jev-self-hosted', who, { model: 'clef' })).ask(STATE, CONFORMANCE_QUESTIONS, signal())).toMatchObject({ backend: 'jev-self-hosted', model: 'clef' });
    expect(jevHttp.requests[2]!.url).toBe('https://decide.example.test/v1/systemone');
    expect(await (await f.decisionBackendPort('openai', who)).ask(STATE, CONFORMANCE_QUESTIONS, signal())).toMatchObject({ backend: 'openai', model: 'gpt-6-luna' });
    expect(await f.decisionBackendPort('nope', who)).toBe(UNAVAILABLE_DECISION_PORT);
    expect(await UNAVAILABLE_DECISION_PORT.ask(STATE, CONFORMANCE_QUESTIONS, signal())).toBeNull();
    expect((await f.chosenDecisionPort(who)).label()).toBe('Cloudflare Clef (Workers AI) clef');
  });
});

describe('secret egress: the planted Jev key', () => {
  it('reached the request header and nothing else: no log line, error, span attribute, usage row or returned value', async () => {
    tracing.reset();
    const outputs: unknown[] = [];
    const stubs = [
      { status: 200, body: cloudflareEnvelope(JEV_REPLY) },
      { status: 401, body: { detail: `Invalid API key: ${KEY}` } },
      { status: 400, body: { result: null, success: false, errors: [{ code: 10000, message: `Authentication error for ${KEY}` }] } },
      { status: 429, body: typesafeError() },
      { status: 500, body: `upstream echoed ${KEY}` },
      { status: 200, body: `not json ${KEY}` },
      { error: 'network' as const },
    ];
    const http = new FakeJevFormat(KEY);
    for (const s of stubs) http.stub(s);
    const adapter = make(http);
    for (let i = 0; i < stubs.length; i++) outputs.push(await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), CF));
    http.stub({ hang: true });
    outputs.push(await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), { ...TS, timeoutMs: 30 }));
    outputs.push(await make(http, keys('throws')).call(who, STATE, CONFORMANCE_QUESTIONS, signal(), TS));
    outputs.push(await adapter.port(who, SELF).ask(STATE, CONFORMANCE_QUESTIONS, signal()));
    outputs.push(await new JevFormatTester(adapter).test({ backend: 'cloudflare-clef', model: 'clef-flash', orgId: ORG, signal: signal(), settings: { cloudflareAccountId: ACCOUNT } }));

    expect(http.requests.every((r) => r.keyPresent)).toBe(true);
    const spans = tracing.spans().filter((s) => s.name === 'decision_model.call');
    expect(spans.length).toBeGreaterThanOrEqual(stubs.length + 3);
    const everything = [JSON.stringify(outputs), JSON.stringify(usage), logged.join('\n'), spans.map(spanText).join('\n')].join('\n');
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(KEY.slice(-12));
    expect(everything).not.toContain(JEV_PROVIDER_TEXT);
    expect(everything).not.toContain('Invalid API key');
    expect(everything).not.toContain('Authentication error');
    // The account id is in the address only: never in a span, a log line or a result.
    expect(everything).not.toContain(ACCOUNT);
    expect(spans[0]!.attributes).toMatchObject({ 'decision_model.backend': 'cloudflare-clef', 'decision_model.outcome': 'ok', 'decision_model.model_version': 'jev-1.14.0', 'server.address': 'api.cloudflare.com', 'decision_model.input_tokens': 412 });
    expect(everything).not.toContain('billing.example.test');
  });

  it('wipes the resolved key after every request', async () => {
    const values: SecretBytes[] = [];
    const resolver: JevKeyResolver = { resolveDetailed: async () => { const v = SecretBytes.from(KEY); values.push(v); return { found: { tier: 'system', value: v } }; } };
    const http = new FakeJevFormat(KEY).stub({ status: 200, body: JEV_REPLY }).stub({ status: 500, body: '' }).stub({ error: 'network' });
    const adapter = make(http, resolver);
    for (let i = 0; i < 3; i++) await adapter.call(who, STATE, CONFORMANCE_QUESTIONS, signal(), TS);
    expect(values).toHaveLength(3);
    expect(values.every((v) => v.wiped)).toBe(true);
  });
});
