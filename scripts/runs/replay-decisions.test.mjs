// The offline replay of a decision backend (E62.4, #1399): `node --test scripts/runs/replay-decisions.test.mjs`.
// Needs the console's agent packages built (`cd console && npm ci && npm run build:packages`): the questions come from the shared module.
// The fake backend and a stubbed fetch only: no network call.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { httpBackend, jevRequest, openaiRequest, readReply, statusCode } from './decision-backends.mjs';
import { acts, d1Truth, ece, fitTemperature, loadPackages, percentiles, replay, replayTablesOf, splitRuns, summaryLines, THRESHOLDS, withTemperature } from './replay-decisions.mjs';

const SCRIPT = fileURLToPath(new URL('./replay-decisions.mjs', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/decision-replay.dataset.json', import.meta.url));
const dataset = () => JSON.parse(readFileSync(FIXTURE, 'utf8'));
const pkgs = loadPackages();

test('the fake backend on the fixture: the same seed gives the same report, to the last digit', async () => {
  const a = await replay(dataset(), { backend: 'fake', seed: 7, pkgs });
  const b = await replay(dataset(), { backend: 'fake', seed: 7, pkgs });
  assert.deepEqual(a, b);
  const c = await replay(dataset(), { backend: 'fake', seed: 8, pkgs });
  assert.notDeepEqual(c.d1.curve, a.d1.curve, 'another seed gives other answers');
});

test('the fake backend on the fixture: the pinned numbers', async () => {
  const r = await replay(dataset(), { backend: 'fake', seed: 7, pkgs });
  assert.deepEqual(r.dataset, { runs: 6, rounds: 22, steps: 23, roundsReplayed: 22, evaluatedRounds: 21, failedLlmStepRounds: 1 });
  assert.equal(r.d1.asked, 22);
  assert.equal(r.d1.orderDisagreementRate, 0.0909);
  assert.deepEqual(r.d1.curve[0], { threshold: 0.5, acted: 18, agreed: 12, coverage: 0.8571, agreement: 0.6667 });
  assert.deepEqual(r.calibration.d1_next, { train: 14, test: 7, temperature: 2.5, eceBefore: 0.4682, eceAfter: 0.5964 });
  assert.deepEqual({ p50: r.latency.p50Ms, p95: r.latency.p95Ms, answered: r.latency.answered }, { p50: 214, p95: 320, answered: 22 });
  assert.equal(r.cost.inputTokens, 17510);
  assert.deepEqual(r.goRule, { tau: null, agreement97Reachable: false, coverageAtTau: false, p50: true, p95: true, ece: false, go: false });
});

test('the report holds the fields of paper §10 go rule', async () => {
  const r = await replay(dataset(), { backend: 'fake', seed: 7, pkgs });
  assert.deepEqual(r.d1.curve.map((c) => c.threshold), THRESHOLDS);
  assert.equal(THRESHOLDS[0], 0.5);
  assert.equal(THRESHOLDS.at(-1), 0.99);
  for (const c of r.d1.curve) for (const k of ['threshold', 'acted', 'agreed', 'coverage', 'agreement']) assert.ok(k in c, k);
  assert.ok('tauFor97' in r.d1 && 'orderDisagreementRate' in r.d1);
  assert.deepEqual(Object.keys(r.calibration).sort(), ['d1_fits', 'd1_next', 'd2_landed']);
  for (const c of Object.values(r.calibration)) for (const k of ['temperature', 'eceBefore', 'eceAfter', 'train', 'test']) assert.ok(k in c, k);
  assert.ok('p50Ms' in r.latency && 'p95Ms' in r.latency);
  assert.match(r.cost.note, /estimate/i);
  assert.deepEqual(Object.keys(r.goRule).sort(), ['agreement97Reachable', 'coverageAtTau', 'ece', 'go', 'p50', 'p95', 'tau']);
  assert.deepEqual(r.thresholds, { coverage: 0.5, agreement: 0.97, p50Ms: 300, p95Ms: 800, ece: 0.05 });
  const text = summaryLines(r).join('\n');
  assert.match(text, /Go rule \(paper §10\)/);
  assert.match(text, /Cost \(estimate\)/);
});

test('the report holds no page text, plan item or mark list', async () => {
  const r = JSON.stringify(await replay(dataset(), { backend: 'fake', seed: 7, pkgs }));
  for (const s of ['ATTENTION', 'Billing', 'statement', 'example-carrier', 'Marks']) assert.ok(!r.includes(s), s);
});

test('the round questions go out in one call per round: D1 twice (shuffled), the companion, D2 when there was an action, D3', async () => {
  const calls = [];
  const backend = { label: () => 'spy', stats: {}, ask: async (state, qs) => (calls.push({ state, ids: qs.map((q) => q.id), qs }), null) };
  const { replayRounds } = await import('./replay-decisions.mjs');
  await replayRounds(replayTablesOf(dataset()), backend, pkgs, { seed: 1, limit: 2 });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].ids, ['d1_next#a', 'd1_next#b', 'd1_fits', 'd3_page_type']);
  assert.deepEqual(calls[1].ids, ['d1_next#a', 'd1_next#b', 'd1_fits', 'd2_landed', 'd3_page_type']);
  const [a, b] = calls[0].qs;
  assert.notDeepEqual(a.options.map((o) => o.id), b.options.map((o) => o.id), 'two orders');
  assert.deepEqual([...a.options.map((o) => o.id)].sort(), [...b.options.map((o) => o.id)].sort());
  // The state carries the last action's target; never its outcome (D2 asks it).
  assert.match(calls[1].state, /The last action[^\n]*\n- click_at on \[6\] link "Billing & statements"/);
  assert.ok(!/Recent steps[^]*click_at: succeeded[^]*The last action/.test(calls[1].state));
});

test("D1's truth: the LLM's click by centre or selector, scroll, wait, and none for anything else or a mark not offered", () => {
  const marks = [{ n: 2, x: 100, y: 50, selector: '#a' }, { n: 3, x: 300, y: 50, selector: '#pay' }];
  const offered = new Set(['2', 'scroll', 'wait']);
  assert.equal(d1Truth({ kind: 'action', action: 'click_at', args: '{"x":100,"y":50}' }, marks, offered), '2');
  assert.equal(d1Truth({ kind: 'action', action: 'click', args: { selector: '#a' } }, marks, offered), '2');
  assert.equal(d1Truth({ kind: 'action', action: 'click_at', args: { x: 300, y: 50 } }, marks, offered), 'none');
  assert.equal(d1Truth({ kind: 'action', action: 'scroll', args: {} }, marks, offered), 'scroll');
  assert.equal(d1Truth({ kind: 'action', action: 'wait_for', args: {} }, marks, offered), 'wait');
  assert.equal(d1Truth({ kind: 'action', action: 'type_text', args: {} }, marks, offered), 'none');
  assert.equal(d1Truth(null, marks, offered), null);
});

test('acting needs both orders to agree, p ≥ τ, not none, and the companion yes ≥ 0.7', () => {
  const base = { d1: { value: '2', p: 0.95, agree: true }, fits: { yes: 0.9 } };
  assert.equal(acts(base, 0.9, 0.7), true);
  assert.equal(acts({ ...base, d1: { ...base.d1, agree: false } }, 0.9, 0.7), false);
  assert.equal(acts({ ...base, d1: { ...base.d1, value: 'none' } }, 0.9, 0.7), false);
  assert.equal(acts(base, 0.97, 0.7), false);
  assert.equal(acts({ ...base, fits: { yes: 0.6 } }, 0.9, 0.7), false);
});

test('statistics: percentiles, ECE, the fitted temperature and the split by run', () => {
  assert.deepEqual(percentiles([100, 200, 300, 400]), { n: 4, p50: 250, p95: 400 });
  assert.deepEqual(percentiles([]), { n: 0, p50: null, p95: null });
  // Always right at p = 0.9: ECE 0.1; always wrong at 0.9: ECE 0.9.
  assert.equal(Math.round(ece(Array(10).fill({ dist: { yes: 0.9, no: 0.1 }, truth: 'yes' })) * 1000) / 1000, 0.1);
  assert.equal(Math.round(ece(Array(10).fill({ dist: { yes: 0.9, no: 0.1 }, truth: 'no' })) * 1000) / 1000, 0.9);
  assert.equal(ece([]), null);
  // Overconfident (right 60% of the time at 0.99): the fitted temperature softens it, and ECE drops.
  const over = [...Array(6).fill({ dist: { yes: 0.99, no: 0.01 }, truth: 'yes' }), ...Array(4).fill({ dist: { yes: 0.99, no: 0.01 }, truth: 'no' })];
  const T = fitTemperature(over);
  assert.ok(T > 1, `T = ${T}`);
  assert.ok(ece(over, T) < ece(over, 1));
  assert.equal(withTemperature({ a: 0.5, b: 0.5 }, 3).a, 0.5);
  const { train, test } = splitRuns(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'], 7);
  assert.equal(train.size, 7);
  assert.equal(test.size, 3);
  assert.deepEqual(splitRuns(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'], 7), { train, test });
});

test('refuses a dataset without steps or without round states', () => {
  const d = dataset();
  delete d.datasets.round_states;
  assert.throws(() => replayTablesOf(d), /no round_states/);
  const e = dataset();
  delete e.datasets.steps;
  assert.throws(() => replayTablesOf(e), /no steps/);
  assert.throws(() => replayTablesOf({ runs: [] }), /Not a run dataset/);
});

// ---------------------------------------------------------------------------------------------------------------------------------------
// The HTTP backends, on a stubbed fetch

const { harness, templates } = pkgs;
const QS = () => [templates.d1NextMarkQuestion([{ n: 4, selector: '#a', role: 'link', text: 'Statements', x: 0, y: 0, w: 10, h: 10 }], 'Open statements'), templates.fitsQuestion(), templates.d3PageTypeQuestion()];

test('OpenAI Decisions: the request names questions q<i>, adds "none", and the reply is read back by name', async () => {
  const body = openaiRequest('gpt-6-luna', 'STATE', QS(), harness.optionsWithNone);
  assert.equal(body.input, 'STATE');
  assert.deepEqual(body.questions.map((q) => [q.type, q.name]), [['choice', 'q0'], ['predicate', 'q1'], ['choice', 'q2']]);
  assert.deepEqual(body.questions[0].choices.map((c) => c.value), ['4', 'scroll', 'wait', 'none']);
  const reply = readReply(JSON.stringify({ model: 'gpt-6-luna', answers: [{ type: 'choice', name: 'q0', choice: '4', probabilities: [{ value: '4', probability: 0.97 }, { value: 'none', probability: 0.03 }] }, { type: 'predicate', name: 'q1', probability: 0.2 }, { type: 'choice', name: 'q2', choice: 'hacked', probabilities: [{ value: 'hacked', probability: 1 }] }], usage: { input_tokens: 812 } }), QS(), harness.optionsWithNone);
  assert.deepEqual(reply.answers.map((a) => [a.id, a.value, a.p]), [['d1_next', '4', 0.97], ['d1_fits', 'no', 0.8]]);
  assert.equal(reply.inputTokens, 812);
  assert.equal(readReply('not json', QS(), harness.optionsWithNone).code, 'bad_response');
  assert.equal(readReply(JSON.stringify({ refusal: 'no' }), QS(), harness.optionsWithNone).code, 'refused');
});

test('the Jev format: state, a questions map with noul and criteria; a reply as a map', () => {
  const body = jevRequest('jev-1', 'STATE', QS(), harness.optionsWithNone);
  assert.equal(body.state, 'STATE');
  assert.equal(body.questions.q1.type, 'noul');
  assert.deepEqual(body.questions.q0.criteria.map((c) => c.value), ['4', 'scroll', 'wait', 'none']);
  const reply = readReply(JSON.stringify({ answers: { q0: { choice: '4', probabilities: { 4: 0.9, none: 0.1 } }, q1: { probability: 0.8 } } }), QS(), harness.optionsWithNone);
  assert.deepEqual(reply.answers.map((a) => [a.id, a.value]), [['d1_next', '4'], ['d1_fits', 'yes']]);
});

test('closed error codes; the key goes only into the Authorization header', async () => {
  assert.deepEqual([401, 403, 429, 404, 500, 400].map(statusCode), ['auth', 'auth', 'rate_limited', 'unavailable', 'unavailable', 'refused']);
  const env = { OPENAI_API_KEY: 'sk-test-secret' };
  const seen = [];
  const reply = (status, text) => async (url, init) => (seen.push({ url, init }), { ok: status === 200, status, text: async () => text });
  const ask = (fetchImpl, extra = {}) => {
    const b = httpBackend({ kind: 'openai', model: 'gpt-6-luna', optionsWithNone: harness.optionsWithNone, env, fetchImpl, ...extra });
    return b.ask('STATE', QS(), new AbortController().signal).then((r) => ({ r, code: b.stats.lastError, label: b.label() }));
  };
  const okBody = JSON.stringify({ answers: [{ name: 'q1', probability: 0.9 }], usage: { input_tokens: 10 } });
  const good = await ask(reply(200, okBody));
  assert.equal(good.r.answers[0].id, 'd1_fits');
  assert.equal(seen[0].url, 'https://api.openai.com/v1/decisions');
  assert.equal(seen[0].init.headers.authorization, 'Bearer sk-test-secret');
  assert.ok(!seen[0].init.body.includes('sk-test-secret'));
  assert.ok(!good.label.includes('sk-test'));
  assert.equal((await ask(reply(500, 'oops'))).code, 'unavailable');
  assert.equal((await ask(reply(429, ''))).code, 'rate_limited');
  assert.equal((await ask(reply(200, '{}'))).code, 'bad_response');
  assert.equal((await ask(async () => { throw new Error('ECONNRESET'); })).code, 'network');
  const hang = (_url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const slow = await ask(hang, { timeoutMs: 30 });
  assert.equal(slow.r, null);
  assert.equal(slow.code, 'timeout');
  const noKey = httpBackend({ kind: 'openai', model: 'm', optionsWithNone: harness.optionsWithNone, env: {}, fetchImpl: reply(200, okBody) });
  assert.equal(await noKey.ask('S', QS(), new AbortController().signal), null);
  assert.equal(noKey.stats.lastError, 'no_key');
  assert.throws(() => httpBackend({ kind: 'jev', model: 'm', optionsWithNone: harness.optionsWithNone, env }), /--base-url is required/);
});

test('the CLI writes the JSON report and prints the summary', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'replay-')), 'report.json');
  const text = execFileSync(process.execPath, [SCRIPT, FIXTURE, '--backend', 'fake', '--seed', '7', '--out', out], { encoding: 'utf8' });
  assert.match(text, /^Backend: fake decision model \(seeded\)/);
  assert.match(text, /Go rule \(paper §10\).*NO GO/);
  const report = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(report.d1.curve.length, THRESHOLDS.length);
  const limited = JSON.parse(execFileSync(process.execPath, [SCRIPT, FIXTURE, '--backend', 'fake', '--limit', '5', '--json'], { encoding: 'utf8' }));
  assert.equal(limited.dataset.roundsReplayed, 5);
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, FIXTURE], { encoding: 'utf8', stdio: 'pipe' }), /Usage/);
});
