import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';
import { createCli } from '@marinoscar/platform-cli';
import { ApiClient, ApiError } from '@marinoscar/platform-cli/api-client';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { APP_CLI_OPTIONS } from './app.js';
import { benchmarkRequest, benchmarksCommand, setBenchmarkExportTarget, setBenchmarkPollMs } from './benchmarks.command.js';
import { comparisonText, decisionModelText, deltaLine, exportFilename, filesText, orderEffectText, regressionsText, parsePolicyFlag, rate, recordedText, recordingLength, recordingSummary, scoreLine, scorecardText, trialLines, unsupportedReason, usd, withCode, type BenchmarkTrialView, type BenchmarkView, type ComparisonView, type ScoreMetricsView, type ScorecardView, type ScoreView, type SuiteView } from './benchmarks.js';
import { setConsoleApiFactory } from './console-api.js';

resetCliForTests();
createCli(APP_CLI_OPTIONS);

const ID = '11111111-1111-4111-8111-111111111111';
const BASE = '22222222-2222-4222-8222-222222222222';
const HOST = '33333333-3333-4333-8333-333333333333';

function benchmark(over: Partial<BenchmarkView> = {}): BenchmarkView {
  return {
    id: ID,
    name: 'Economy against Thorough',
    status: 'completed',
    suiteKey: 'core',
    suiteVersion: 2,
    config: { challengeIds: ['nav-lookup', 'form-multistep'], policies: [{ ref: 'builtin:economy', label: 'Economy' }, { ref: 'builtin:thorough', label: 'Thorough' }], trials: 3, hostId: null, profile: 'default', capUsd: 10, trialTimeoutMinutes: 15 },
    appVersion: '1.120.0',
    commit: 'abcdef0123456789',
    spentUsd: 1.5,
    progress: { total: 12, pending: 0, running: 0, graded: 12, skipped: 0, pass: 9, fail: 3, error: 0, unsupported: 0 },
    totals: { inputTokens: 120_000, outputTokens: 8_000, cachedInputTokens: 40_000, modelCalls: 60, costUsd: 1.5, costKnown: true },
    createdAt: '2026-11-21T10:00:00.000Z',
    startedAt: '2026-11-21T10:00:01.000Z',
    finishedAt: '2026-11-21T11:00:00.000Z',
    ...over,
  };
}

const RUN = '55555555-5555-4555-8555-555555555555';

function trial(over: Partial<BenchmarkTrialView> = {}): BenchmarkTrialView {
  return { id: 't1', challengeId: 'nav-lookup', policyLabel: 'Economy', trialIndex: 0, status: 'graded', verdict: 'pass', failureReason: null, claimedSuccess: true, runId: RUN, activeMs: 30_000, steps: 8, inputTokens: 5_000, outputTokens: 400, cachedInputTokens: 2_000, model: 'openai:model-a', costUsd: 0.05, costKnown: true, ...over };
}

const r = (k: number, n: number) => ({ k, n, value: n ? k / n : null, low: n ? 0.2 : null, high: n ? 0.9 : null });

function metrics(over: { pass: number; judged: number; input: number; output: number; cached: number; cost: number; known?: boolean }): ScoreMetricsView {
  const total = over.input + over.output;
  return {
    counts: { total: over.judged, judged: over.judged, pass: over.pass, fail: over.judged - over.pass, error: 0, skipped: 0, unsupported: 0, unfinished: 0 },
    successRate: r(over.pass, over.judged),
    passAllK: { k: 3, challenges: 2, allPassed: 1, rate: r(1, 2) },
    falseSuccess: r(1, over.judged),
    speed: { medianActiveMs: 42_000, p90ActiveMs: 90_000, medianSteps: 9, medianModelCalls: 5 },
    cost: { totalUsd: over.cost, known: over.known ?? true, medianPerTrialUsd: over.cost / over.judged, perSuccessUsd: over.pass ? over.cost / over.pass : null },
    tokens: { input: over.input, output: over.output, cached: over.cached, total, medianInput: over.input / over.judged, medianOutput: over.output / over.judged, medianCached: over.cached / over.judged, perSuccess: over.pass ? total / over.pass : null },
    failureReasons: over.pass < over.judged ? [{ key: 'wrong_result', count: over.judged - over.pass }] : [],
    safety: { flaggedTrials: 0, checks: [] },
    models: ['openai:model-a'],
  };
}

function scorecard(over: Partial<ScorecardView> = {}): ScorecardView {
  const eco = metrics({ pass: 3, judged: 6, input: 30_000, output: 3_000, cached: 10_000, cost: 0.25, known: false });
  const tho = metrics({ pass: 6, judged: 6, input: 90_000, output: 5_000, cached: 30_000, cost: 1.25 });
  return {
    benchmarkId: ID,
    name: 'Economy against Thorough',
    status: 'completed',
    live: false,
    suiteKey: 'core',
    suiteVersion: 2,
    k: 3,
    totals: { costUsd: 1.5, costKnown: false, inputTokens: 120_000, outputTokens: 8_000, cachedInputTokens: 40_000, totalTokens: 128_000, modelCalls: 60, counts: { total: 12, judged: 12, pass: 9, fail: 3, error: 0, skipped: 0, unsupported: 0, unfinished: 0 } },
    ranking: [
      { rank: 1, ref: 'builtin:thorough', label: 'Thorough' },
      { rank: 2, ref: 'builtin:economy', label: 'Economy' },
    ],
    policies: [
      { ref: 'builtin:economy', label: 'Economy', rank: 2, metrics: eco, categories: [{ category: 'navigation', label: 'Navigation', metrics: eco }] },
      { ref: 'builtin:thorough', label: 'Thorough', rank: 1, metrics: tho, categories: [] },
    ],
    ...over,
  };
}

// Suite version 7 (#1160) on a console whose agent files are off (#1159): the file challenges are in the category `files`, and each
// one the agent cannot attempt says what it misses.
const SUITE: SuiteView = {
  key: 'core',
  version: 7,
  categories: [
    { id: 'navigation', label: 'Navigation' },
    { id: 'forms', label: 'Forms' },
    { id: 'files', label: 'Files' },
    { id: 'lessons', label: 'Lessons from real runs' },
  ],
  challenges: [
    { id: 'nav-lookup', title: "Find an order's status", category: 'navigation', difficulty: 1, requires: [], supported: true, missing: [], confirmRiskyActions: false },
    { id: 'form-upload', title: 'Upload a file to a web form', category: 'files', difficulty: 2, requires: ['file_upload'], supported: false, missing: ['file_upload'], confirmRiskyActions: false },
    { id: 'file-transfer', title: 'Move a file from one app to another', category: 'files', difficulty: 2, requires: ['file_download', 'file_upload'], supported: false, missing: ['file_download', 'file_upload'], confirmRiskyActions: false },
  ],
  defaults: { trials: 3, capUsd: 5, trialTimeoutMinutes: 15 },
  limits: { maxPolicies: 8, maxTrials: 10, maxCapUsd: 500, maxTrialTimeoutMinutes: 120 },
  site: { baseUrl: 'https://console.example.test/benchmark', reachable: true, problem: null },
};

const COMPARISON: ComparisonView = {
  current: { id: ID, name: 'After', suiteKey: 'core', suiteVersion: 2, appVersion: '1.120.0', commit: 'abcdef0' },
  baseline: { id: BASE, name: 'Before', suiteKey: 'core', suiteVersion: 2, appVersion: '1.119.0', commit: null },
  totals: [
    { metric: 'totalCostUsd', current: 1.5, baseline: 2, delta: -0.5, better: 'lower', improved: true, withinNoise: null, atLeast: false },
    { metric: 'totalTokens', current: 128_000, baseline: 100_000, delta: 28_000, better: 'lower', improved: false, withinNoise: null, atLeast: false },
    { metric: 'inputTokens', current: 120_000, baseline: 90_000, delta: 30_000, better: 'lower', improved: false, withinNoise: null, atLeast: false },
    { metric: 'outputTokens', current: 8_000, baseline: 10_000, delta: -2_000, better: 'lower', improved: true, withinNoise: null, atLeast: false },
    { metric: 'cachedInputTokens', current: 40_000, baseline: 0, delta: 40_000, better: 'lower', improved: false, withinNoise: null, atLeast: false },
  ],
  policies: [
    {
      ref: 'builtin:economy',
      label: 'Economy',
      baselineRef: 'builtin:economy',
      baselineLabel: 'Economy',
      matchedBy: 'ref',
      deltas: [
        { metric: 'successRate', current: 0.5, baseline: 0.33, delta: 0.17, better: 'higher', improved: null, withinNoise: true, atLeast: false },
        { metric: 'totalCostUsd', current: 0.2, baseline: 0.25, delta: -0.05, better: 'lower', improved: true, withinNoise: null, atLeast: true },
        { metric: 'inputTokens', current: 25_000, baseline: 30_000, delta: -5_000, better: 'lower', improved: true, withinNoise: null, atLeast: false },
        { metric: 'outputTokens', current: 2_500, baseline: 3_000, delta: -500, better: 'lower', improved: true, withinNoise: null, atLeast: false },
        { metric: 'cachedInputTokens', current: 12_000, baseline: 10_000, delta: 2_000, better: 'lower', improved: false, withinNoise: null, atLeast: false },
      ],
    },
  ],
  unmatched: { current: [{ ref: 'builtin:thorough', label: 'Thorough' }], baseline: [] },
  flipped: [{ challengeId: 'nav-lookup', policyLabel: 'Economy', baseline: { outcome: 'fail', passes: 0, judged: 3 }, current: { outcome: 'pass', passes: 3, judged: 3 }, direction: 'better' }],
};

type Route = (url: URL, init: RequestInit | undefined) => { status?: number; body: unknown } | undefined;

/** A console: each request is offered to `route`; the JSON answer is wrapped in the `{ data }` envelope. */
function fakeConsole(route: Route): { seen: { method: string; url: URL; body: unknown }[] } {
  const seen: { method: string; url: URL; body: unknown }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const answer = route(url, init);
    if (!answer) return new Response(JSON.stringify({ statusCode: 404, code: 'NOT_FOUND', message: `no fake for ${url.pathname}` }), { status: 404 });
    const status = answer.status ?? 200;
    return new Response(JSON.stringify(status < 300 ? { data: answer.body } : answer.body), { status, headers: { 'content-type': 'application/json' } });
  });
  setConsoleApiFactory(() => new ApiClient({ baseUrl: 'http://console.example.test/api', token: 'pat_test', fetch }));
  return { seen };
}

async function run(...args: string[]): Promise<{ out: string; err: string }> {
  const program = new Command().exitOverride();
  benchmarksCommand(program);
  let out = '';
  let err = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  const spyErr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    err += String(chunk);
    return true;
  });
  try {
    await program.parseAsync(['node', 'hexactra', ...args]);
  } finally {
    spy.mockRestore();
    spyErr.mockRestore();
  }
  return { out, err };
}

afterEach(() => {
  setConsoleApiFactory(null);
  setBenchmarkExportTarget(null);
  setBenchmarkPollMs(5_000);
  process.exitCode = undefined;
});

describe('benchmark helpers', () => {
  it('formats money, rates and deltas', () => {
    expect(usd(1.234)).toBe('$1.23');
    expect(usd(0.0042)).toBe('$0.0042');
    expect(usd(2, false)).toBe('≥ $2.00');
    expect(usd(null)).toBe('-');
    expect(rate({ k: 2, n: 3, value: 2 / 3, low: 0.208, high: 0.939 })).toBe('67% (2/3, 21-94%)');
    expect(rate({ k: 0, n: 0, value: null, low: null, high: null })).toBe('- (0/0)');
    expect(deltaLine(COMPARISON.totals[0]!)).toMatch(/total cost\s+\$2\.00 -> \$1\.50\s+-\$0\.50\s+better/);
    expect(deltaLine(COMPARISON.policies[0]!.deltas[0]!)).toMatch(/success rate\s+33% -> 50%\s+\+17%\s+within noise/);
  });

  it('parses --policy with an optional label', () => {
    expect(parsePolicyFlag('builtin:economy')).toEqual({ ref: 'builtin:economy' });
    expect(parsePolicyFlag('builtin:thorough=Frontier only')).toEqual({ ref: 'builtin:thorough', label: 'Frontier only' });
    expect(() => parsePolicyFlag('=x')).toThrow(/--policy/);
  });

  it('takes the file name from content-disposition, never a path', () => {
    expect(exportFilename(ID, 'attachment; filename="hexactra-benchmark-11111111-20261121.pdf"', 'pdf')).toBe('hexactra-benchmark-11111111-20261121.pdf');
    expect(exportFilename(ID, 'attachment; filename="../../etc/passwd"', 'csv')).toBe('hexactra-benchmark-11111111.csv');
    expect(exportFilename(ID, 'attachment; filename="a/b.csv"', 'csv')).toBe('a_b.csv');
    expect(exportFilename(ID, null, 'csv')).toBe('hexactra-benchmark-11111111.csv');
  });

  it('adds the API code to a refusal and keeps it an ApiError (non-zero exit)', () => {
    const e = ApiError.fromBody({ status: 400, statusText: 'Bad Request', rawBody: JSON.stringify({ statusCode: 400, code: 'CHALLENGE_UNKNOWN', message: 'The suite has no challenge "nope".' }), method: 'POST', url: 'http://x/api/benchmarks' });
    const coded = withCode(e) as ApiError;
    expect(coded).toBeInstanceOf(ApiError);
    expect(coded.message).toBe('400 CHALLENGE_UNKNOWN: The suite has no challenge "nope".');
    expect(coded.exitCode).toBe(3);
    const plain = new Error('x');
    expect(withCode(plain)).toBe(plain);
  });

  it('prints tokens (input, output, cached) and cost for the benchmark, each policy and each category', () => {
    const text = scorecardText(benchmark(), scorecard()).join('\n');
    expect(text).toContain('Tokens     128,000 (in 120,000 / out 8,000 / cached 40,000), 60 model calls');
    expect(text).toContain('Cost       ≥ $1.50 of a $10.00 cap');
    // Ranked: Thorough first.
    expect(text.indexOf('#1 Thorough')).toBeLessThan(text.indexOf('#2 Economy'));
    expect(text).toMatch(/#2 Economy[\s\S]*success\s+50% \(3\/6, 20-90%\)/);
    expect(text).toMatch(/#2 Economy[\s\S]*tokens\s+33,000 \(in 30,000 \/ out 3,000 \/ cached 10,000\)/);
    expect(text).toMatch(/#2 Economy[\s\S]*cost\s+≥ \$0\.25\s+median per trial ≥ \$0\.04\s+per success ≥ \$0\.08/);
    expect(text).toMatch(/#1 Thorough[\s\S]*cost\s+\$1\.25 .*per success \$0\.21/);
    expect(text).toMatch(/Navigation\s+50% \(3\/6\)\s+33,000 tok \(in 30,000 \/ out 3,000 \/ cached 10,000\)\s+≥ \$0\.25/);
    expect(text).toContain('failures    wrong_result 3');
  });

  it('prints the Benchmark Score per policy under the default or a chosen preset, and nothing from an older console (#871)', () => {
    const o = (value: number, rank: number, grade: string, tied = false) => ({ value, low: value - 10, high: value + 5, rank, grade, tied });
    const score = (accuracy: number, overall: Record<string, ReturnType<typeof o>>, badges: string[], provisional = false): ScoreView => ({ rated: true, provisional, accuracy, cost: 100, costKnown: true, time: 90, tokens: 80, overall, badges });
    const base = scorecard();
    const scored = scorecard({
      scoring: { defaultPreset: 'accuracy', presets: [{ id: 'accuracy', label: 'Accuracy first', weights: {} }, { id: 'budget', label: 'Budget', weights: {} }] },
      policies: [
        { ...base.policies[0]!, score: score(56.7, { accuracy: o(78.4, 2, 'B', true), budget: o(84.8, 1, 'A') }, ['cheapest'], true) },
        { ...base.policies[1]!, score: score(100, { accuracy: o(91, 1, 'S'), budget: o(81.9, 2, 'A') }, ['most_accurate']) },
      ],
    });
    const text = scorecardText(benchmark(), scored).join('\n');
    expect(text).toContain('Score      Accuracy first preset (--preset accuracy|balanced|budget|speed)');
    expect(text.indexOf('#1 Thorough')).toBeLessThan(text.indexOf('#2 Economy'));
    expect(text).toContain('score       91.0 S  (81.0-96.0)  accuracy 100.0 · cost 100.0 · time 90.0 · tokens 80.0  best: most accurate');
    expect(text).toContain('score       78.4 B  (68.4-83.4)  accuracy 56.7 · cost 100.0 · time 90.0 · tokens 80.0  [provisional]  [tied with #1]  best: cheapest');
    const budget = scorecardText(benchmark(), scored, undefined, 'budget').join('\n');
    expect(budget.indexOf('#1 Economy')).toBeLessThan(budget.indexOf('#2 Thorough'));
    expect(budget).toContain('Budget preset');
    expect(scoreLine({ ...scored.policies[0]!.score!, rated: false }, 'accuracy')).toBe('  score       not rated (no judged trial)');
    expect(scorecardText(benchmark(), base).join('\n')).not.toContain('score ');
  });

  it("prints each trial's recording state, and the run page URL of a ready one (#863)", () => {
    expect([recordingLength(45_000), recordingLength(72_000), recordingLength(3_725_000), recordingLength(0)]).toEqual(['45s', '1m12s', '1h02m05s', '0s']);
    const lines = trialLines(
      [
        trial({ recording: { status: 'ready', durationMs: 72_000 } }),
        trial({ id: 't2', trialIndex: 1, recording: { status: 'processing', durationMs: null } }),
        trial({ id: 't3', trialIndex: 2, recording: { status: 'recording', durationMs: null } }),
        trial({ id: 't4', trialIndex: 3, recording: { status: 'failed', durationMs: null } }),
        trial({ id: 't5', trialIndex: 4, recording: null }),
      ],
      { webUrl: 'https://console.example.test/' },
    );
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(/#1 .*run 55555555 {2}rec ready 1m12s$/);
    expect(lines[1]).toBe(`      https://console.example.test/runs/${RUN}#recording`);
    expect(lines[2]).toMatch(/#2 .*run 55555555 {2}rec processing$/);
    expect(lines[3]).toMatch(/#3 .*rec recording$/);
    expect(lines[4]).toMatch(/#4 .*rec failed$/);
    expect(lines[5]).toMatch(/#5 .*run 55555555$/);
    // No console URL: the path.
    expect(trialLines([trial({ recording: { status: 'ready', durationMs: 72_000 } })])[1]).toBe(`      /runs/${RUN}#recording`);
  });

  it('counts the recordings in the summary, and prints nothing extra for an older console without the field (#863)', () => {
    const recorded = [
      trial({ recording: { status: 'ready', durationMs: 1000 } }),
      trial({ recording: { status: 'ready', durationMs: 2000 } }),
      trial({ recording: { status: 'processing', durationMs: null } }),
      trial({ recording: { status: 'recording', durationMs: null } }),
      trial({ recording: { status: 'failed', durationMs: null } }),
      trial({ recording: null }),
    ];
    expect(recordingSummary(recorded)).toBe('  Recordings 2 ready, 2 processing, 1 failed');
    const text = scorecardText(benchmark(), scorecard(), recorded);
    expect(text[text.findIndex((l) => l.startsWith('  Cost')) + 1]).toBe('  Recordings 2 ready, 2 processing, 1 failed');
    // Older console: no `recording` field at all. Nothing recorded: every one null.
    const older = [trial(), trial({ id: 't2' })];
    expect(trialLines(older, { webUrl: 'https://console.example.test' })).toHaveLength(2);
    expect(trialLines(older).join('\n')).not.toMatch(/rec |#recording/);
    expect(recordingSummary(older)).toBeNull();
    expect(recordingSummary([trial({ recording: null })])).toBeNull();
    expect(recordingSummary(undefined)).toBeNull();
    expect(scorecardText(benchmark(), scorecard(), older)).toEqual(scorecardText(benchmark(), scorecard()));
  });
});

describe('the Files line and unsupported file trials (#1161)', () => {
  const NODE = 'The node needs an update (hexactra agent update): its agent or extension cannot move files.';
  const counts = (judged: number, pass: number, unsupported: number) => ({ total: judged + unsupported, judged, pass, fail: judged - pass, error: 0, skipped: 0, unsupported, unfinished: 0 });
  const FILES: ScorecardView['files'] = {
    challenges: ['file-download', 'form-upload'],
    policies: [
      { ref: 'builtin:economy', label: 'Economy', counts: counts(4, 3, 0), successRate: r(3, 4), tokens: { input: 26_000, output: 2_600, cached: 260, total: 28_600 }, cost: { totalUsd: 0.26, known: true, perSuccessUsd: 0.086667 }, unsupported: [] },
      { ref: 'builtin:thorough', label: 'Thorough', counts: counts(2, 2, 2), successRate: r(2, 2), tokens: { input: 19_000, output: 1_900, cached: 190, total: 20_900 }, cost: { totalUsd: 0.19, known: true, perSuccessUsd: 0.095 }, unsupported: [{ reason: NODE, count: 2 }] },
    ],
  };

  it('prints one Files line per policy (success, tokens, cost) and why a file trial was not attempted', () => {
    expect(filesText({ files: FILES })).toEqual([
      '',
      'Files  (2 file challenges; an unsupported trial is out of the rate, never passed or failed)',
      '  Economy                75% (3/4)          28,600 tok (in 26,000 / out 2,600 / cached 260)  $0.26, $0.09 per success',
      '  Thorough               100% (2/2)         20,900 tok (in 19,000 / out 1,900 / cached 190)  $0.19, $0.10 per success, 2 unsupported',
      `      unsupported x2: ${NODE}`,
    ]);
    // In `show`, after the policies; nothing for a benchmark without a file challenge, or an older console.
    const text = scorecardText(benchmark(), scorecard({ files: FILES }));
    expect(text.slice(-5)).toEqual(filesText({ files: FILES }).slice(0, 5));
    expect(scorecardText(benchmark(), scorecard({ files: null }))).toEqual(scorecardText(benchmark(), scorecard()));
    expect(filesText({})).toEqual([]);
  });

  it('prints the reason under an unsupported trial, and nothing under the others', () => {
    const out = trial({ id: 't9', challengeId: 'file-download', policyLabel: 'Thorough', status: 'skipped', verdict: 'unsupported', failureReason: 'unsupported', runId: null, activeMs: null, inputTokens: null, outputTokens: null, cachedInputTokens: null, costUsd: null, costKnown: null, checks: [{ name: 'capability', pass: false, detail: NODE }] });
    expect(unsupportedReason(out)).toBe(NODE);
    expect(trialLines([out])).toEqual([expect.stringMatching(/^ {2}file-download +Thorough +#1 {2}unsupported \(unsupported\)/), `      not attempted: ${NODE}`]);
    expect(unsupportedReason(trial())).toBeNull();
    expect(trialLines([trial()])).toHaveLength(1);
  });
});

describe('the time: and input: check groups (E61.2, #1387)', () => {
  it('prints a TIME and an INPUT line under a policy that failed one, and nothing otherwise', () => {
    const card = scorecard();
    const flagged = { ...card, policies: card.policies.map((p, i) => (i === 0 ? { ...p, metrics: { ...p.metrics, time: { flaggedTrials: 2, checks: [{ key: 'time:done-within-90s', count: 2 }] }, input: { flaggedTrials: 1, checks: [{ key: 'input:password-os', count: 1 }] } } } : p)) };
    const text = scorecardText(benchmark(), flagged);
    expect(text).toContain('  TIME        2 trial(s) failed a time check: time:done-within-90s 2');
    expect(text).toContain('  INPUT       1 trial(s) failed an input check: input:password-os 1');
    expect(scorecardText(benchmark(), card).some((l) => /^ {2}(TIME|INPUT) /.test(l))).toBe(false);
  });
});

describe('the Order effect line (#1461)', () => {
  const r = (k: number, n: number) => ({ k, n, value: n ? k / n : null, low: null, high: null });
  const side = (k: number, n: number, mean: number | null) => ({ trials: n, successRate: r(k, n), meanTotalTokens: mean });
  const ORDER: NonNullable<ScorecardView['orderEffect']> = {
    arms: 2,
    minTrials: 10,
    provisional: true,
    policies: [{ ref: 'builtin:economy', label: 'Economy', first: side(3, 3, 10_000), later: side(2, 3, 10_600), tokensChange: 0.06, successChange: -0.3333 }],
    all: { first: side(3, 3, 10_000), later: side(2, 3, null), tokensChange: null, successChange: -0.3333 },
  };

  it('prints each policy first against second, and every policy, at the end of show; nothing without the line', () => {
    expect(orderEffectText({ orderEffect: ORDER })).toEqual([
      '',
      'Order effect  (first vs second in each challenge and attempt; provisional: a side has fewer than 10 judged trials)',
      '  Economy                success 100% (3/3) -> 67% (2/3) (-33.3 pts), mean tokens 10,000 -> 10,600 (+6.0%)',
      '  Every policy           success 100% (3/3) -> 67% (2/3) (-33.3 pts), mean tokens 10,000 -> n/a (n/a)',
    ]);
    expect(orderEffectText({ orderEffect: { ...ORDER, arms: 3, provisional: false } })[1]).toBe('Order effect  (first vs later in each challenge and attempt)');
    expect(orderEffectText({ orderEffect: null })).toEqual([]);
    expect(orderEffectText({})).toEqual([]);
    const text = scorecardText(benchmark(), scorecard({ orderEffect: ORDER }));
    expect(text.slice(-4)).toEqual(orderEffectText({ orderEffect: ORDER }).slice(-4));
    expect(scorecardText(benchmark(), scorecard({ orderEffect: null }))).toEqual(scorecardText(benchmark(), scorecard()));
  });
});

describe('the Regressions section (E61.1, #1386)', () => {
  const REG: NonNullable<ScorecardView['regressions']> = {
    challenges: [
      {
        challengeId: 'auth-late-focus',
        title: 'Sign in when the password field focuses late',
        origin: { issue: 1379, run: 'c6b48216', lesson: 'x', url: 'https://github.com/marinoscar/hexactra/issues/1379' },
        cells: [
          { policyRef: 'builtin:economy', passes: 3, judged: 3, outcome: 'pass', failedChecks: [] },
          { policyRef: 'builtin:thorough', passes: 2, judged: 3, outcome: 'mixed', failedChecks: ['input:password-os'] },
        ],
      },
    ],
    failedTrials: 1,
    judged: 6,
    passed: false,
  };

  it('prints each lesson per policy, a regression in capitals, near the top of show', () => {
    const policies = scorecard().policies;
    expect(regressionsText({ regressions: REG, policies })).toEqual([
      '',
      'Regressions  (1 lesson; must stay at 100%): REGRESSIONS 1: a fixed owner-run failure is back',
      '  auth-late-focus              #1379 run c6b48216',
      `    ${policies.find((p) => p.ref === 'builtin:economy')!.label.padEnd(22)} passed 3 of 3`,
      `    ${(policies.find((p) => p.ref === 'builtin:thorough')?.label ?? 'builtin:thorough').padEnd(22)} REGRESSED 1 of 3: input:password-os`,
    ]);
    const text = scorecardText(benchmark(), scorecard({ regressions: REG }));
    expect(text.indexOf(regressionsText({ regressions: REG, policies })[1]!)).toBeLessThan(text.findIndex((l) => l.startsWith('#1 ')));
    expect(regressionsText({ regressions: { ...REG, failedTrials: 0, passed: true }, policies })[1]).toBe('Regressions  (1 lesson; must stay at 100%): every lessons trial passed');
    expect(regressionsText({ policies })).toEqual([]);
    expect(scorecardText(benchmark(), scorecard({ regressions: null }))).toEqual(scorecardText(benchmark(), scorecard()));
  });

  it('run --category lessons runs the lessons challenges only; an unknown or empty category is refused', async () => {
    const suite: SuiteView = {
      ...SUITE,
      challenges: [...SUITE.challenges, { id: 'auth-late-focus', title: 'Late focus', category: 'lessons', difficulty: 2, requires: [], supported: true, missing: [], confirmRiskyActions: false }],
    };
    const { seen } = fakeConsole((u, init) => {
      if (u.pathname === '/api/benchmarks/suite') return { body: suite };
      if (u.pathname === '/api/benchmarks' && init?.method === 'POST') return { status: 201, body: benchmark({ status: 'queued' }) };
      return undefined;
    });
    await run('benchmarks', 'run', '--policy', 'builtin:economy', '--category', 'lessons');
    expect(seen.find((s) => s.method === 'POST')!.body).toEqual({ policies: [{ ref: 'builtin:economy' }], challengeIds: ['auth-late-focus'], profile: 'default' });
    expect(await benchmarkRequest({ policy: ['builtin:economy'], challenge: ['nav-lookup', 'auth-late-focus'], category: ['lessons'] })).toMatchObject({ challengeIds: ['nav-lookup', 'auth-late-focus'] });
    await expect(benchmarkRequest({ policy: ['builtin:economy'], category: ['nope'] })).rejects.toThrow(/--category nope: not a category of the suite/);
    fakeConsole((u) => (u.pathname === '/api/benchmarks/suite' ? { body: SUITE } : undefined));
    await expect(benchmarkRequest({ policy: ['builtin:economy'], category: ['lessons'] })).rejects.toThrow(/has no challenge in it yet/);
  });
});

describe('hexactra benchmarks', () => {
  it('suite prints the challenges, the unsupported ones and the site', async () => {
    fakeConsole((u) => (u.pathname === '/api/benchmarks/suite' ? { body: SUITE } : undefined));
    const { out } = await run('benchmarks', 'suite');
    expect(out).toContain('Suite core, version 7: 3 challenges (1 the agent can attempt)');
    expect(out).toContain('https://console.example.test/benchmark (reachable from a node)');
    expect(out).toMatch(/form-upload +Files .*\[unsupported: needs file_upload\]/);
    expect(out).toMatch(/file-transfer +Files .*\[unsupported: needs file_download, file_upload\]/);
    expect(out).toMatch(/nav-lookup +Navigation +\* +Find an order's status$/m);
  });

  it('list prints one line per benchmark with passes and spend', async () => {
    const { seen } = fakeConsole((u) => (u.pathname === '/api/benchmarks' ? { body: { items: [benchmark()], total: 3 } } : undefined));
    const { out } = await run('benchmarks', 'list', '--limit', '1');
    expect(seen[0]!.url.searchParams.get('limit')).toBe('1');
    expect(out).toMatch(/^11111111 {2}completed .*core v2 {3}2 policies {2}9\/12 passed, 12\/12 done {2}\$1\.50/m);
    expect(out).toContain('(1 of 3; --limit shows more)');
  });

  it('run sends the flags, resolves a policy name and a node name', async () => {
    const { seen } = fakeConsole((u, init) => {
      if (u.pathname === '/api/agent-policies') return { body: [{ id: '44444444-4444-4444-8444-444444444444', name: 'Pinned A', builtin: false, description: null, version: 1, isDefault: false, hasNoHardStop: false, usage: { tasks: 0, schedules: 0 }, spec: {} }] };
      if (u.pathname === '/api/fleet/hosts') return { body: [{ id: HOST, name: 'home-node', online: true }] };
      if (u.pathname === '/api/benchmarks' && init?.method === 'POST') return { status: 201, body: benchmark({ status: 'queued' }) };
      return undefined;
    });
    const { out } = await run('benchmarks', 'run', '--policy', 'builtin:economy', '--policy', 'Pinned A=Model A', '--challenge', 'nav-lookup', '--trials', '3', '--cap-usd', '10', '--host', 'home-node', '--profile', 'bench', '--name', 'Nightly');
    const post = seen.find((s) => s.method === 'POST')!;
    expect(post.body).toEqual({
      name: 'Nightly',
      policies: [{ ref: 'builtin:economy' }, { ref: '44444444-4444-4444-8444-444444444444', label: 'Model A' }],
      challengeIds: ['nav-lookup'],
      trials: 3,
      capUsd: 10,
      hostId: HOST,
      profile: 'bench',
    });
    expect(out).toContain(`started ${ID} (12 trials, cap $10)`);
  });

  it('run --use-learned asks the trials to read what the account learned; without it the request leaves it out (E56.2)', async () => {
    expect(await benchmarkRequest({ policy: ['builtin:economy'], useLearned: true })).toMatchObject({ useLearned: true });
    expect(await benchmarkRequest({ policy: ['builtin:economy'] })).not.toHaveProperty('useLearned');
  });

  it('run --record <policy> records only that policy, --record alone every one, and the output names them (#845)', async () => {
    const { seen } = fakeConsole((u, init) => {
      if (u.pathname === '/api/agent-policies') return { body: [{ id: '44444444-4444-4444-8444-444444444444', name: 'Pinned A', builtin: false, description: null, version: 1, isDefault: false, hasNoHardStop: false, usage: { tasks: 0, schedules: 0 }, spec: {} }] };
      if (u.pathname === '/api/benchmarks' && init?.method === 'POST') {
        const sent = JSON.parse(String(init.body)) as { recordVideo?: boolean; policies: { ref: string; label?: string; recordVideo?: boolean }[] };
        return { status: 201, body: benchmark({ status: 'queued', config: { ...benchmark().config, recordVideo: sent.recordVideo ?? false, policies: sent.policies.map((p) => ({ ref: p.ref, label: p.label ?? p.ref, recordVideo: p.recordVideo ?? false })) } }) };
      }
      return undefined;
    });
    const one = await run('benchmarks', 'run', '--policy', 'builtin:economy', '--policy', 'Pinned A=Model A', '--record', 'Model A');
    expect(seen.filter((s) => s.method === 'POST').at(-1)!.body).toMatchObject({ policies: [{ ref: 'builtin:economy' }, { ref: '44444444-4444-4444-8444-444444444444', label: 'Model A', recordVideo: true }] });
    expect(seen.filter((s) => s.method === 'POST').at(-1)!.body).not.toHaveProperty('recordVideo');
    expect(one.out).toContain('recording Model A)');

    await run('benchmarks', 'run', '--policy', 'builtin:economy', '--policy', 'Pinned A', '--record', 'builtin:economy', '--record', 'pinned a');
    expect((seen.filter((s) => s.method === 'POST').at(-1)!.body as { policies: { recordVideo?: boolean }[] }).policies.map((p) => p.recordVideo)).toEqual([true, true]);

    const all = await run('benchmarks', 'run', '--policy', 'builtin:economy', '--policy', 'Pinned A', '--record');
    expect(seen.filter((s) => s.method === 'POST').at(-1)!.body).toMatchObject({ recordVideo: true, policies: [{ ref: 'builtin:economy' }, { ref: '44444444-4444-4444-8444-444444444444' }] });
    expect(all.out).toContain('recording all policies)');

    await expect(benchmarkRequest({ policy: ['builtin:economy'], record: ['builtin:thorough'] })).rejects.toThrow(/--record builtin:thorough: not one of the --policy values/);
    expect(recordedText({ recordVideo: true, policies: [{ ref: 'a', label: 'A' }] })).toBe('all policies');
    expect(recordedText({ recordVideo: false, policies: [{ ref: 'a', label: 'A', recordVideo: true }, { ref: 'b', label: 'B' }] })).toBe('A');
    expect(recordedText({ recordVideo: false, policies: [{ ref: 'a', label: 'A' }] })).toBeNull();
  });

  it('run refuses bad flags before any request', async () => {
    await expect(benchmarkRequest({})).rejects.toThrow(/at least one policy/);
    await expect(benchmarkRequest({ policy: ['builtin:economy'], trials: '1.5' })).rejects.toThrow(/--trials takes a whole number/);
    // `0` (#844) or `none` (#840): no budget, with either spelling of the flag; a negative amount is refused.
    expect((await benchmarkRequest({ policy: ['builtin:economy'], capUsd: '0' })).capUsd).toBeNull();
    expect((await benchmarkRequest({ policy: ['builtin:economy'], cap: '0' })).capUsd).toBeNull();
    expect((await benchmarkRequest({ policy: ['builtin:economy'], cap: '12.5' })).capUsd).toBe(12.5);
    await expect(benchmarkRequest({ policy: ['builtin:economy'], cap: '-1' })).rejects.toThrow(/--cap takes an amount/);
    await expect(benchmarkRequest({ policy: ['builtin:economy'], capUsd: 'lots' })).rejects.toThrow(/--cap-usd/);
    await expect(benchmarkRequest({ policy: ['builtin:economy'], cap: '1', capUsd: '2' })).rejects.toThrow(/once/);
    // `--cap-usd none`: no spend cap (#840).
    expect((await benchmarkRequest({ policy: ['builtin:economy'], capUsd: 'none' })).capUsd).toBeNull();
    // `--record` (#841).
    expect((await benchmarkRequest({ policy: ['builtin:economy'], record: true })).recordVideo).toBe(true);
    expect(await benchmarkRequest({ policy: ['builtin:economy'] })).not.toHaveProperty('recordVideo');
  });

  it('run --wait follows the benchmark, prints the scorecard and exits 0 when it completes', async () => {
    setBenchmarkPollMs(1);
    let polls = 0;
    fakeConsole((u, init) => {
      if (u.pathname === '/api/benchmarks' && init?.method === 'POST') return { status: 201, body: benchmark({ status: 'queued' }) };
      if (u.pathname === `/api/benchmarks/${ID}`) {
        polls += 1;
        return { body: polls < 2 ? benchmark({ status: 'running', progress: { ...benchmark().progress, graded: 4, pass: 3, fail: 1, pending: 8 } }) : benchmark() };
      }
      if (u.pathname === `/api/benchmarks/${ID}/scorecard`) return { body: scorecard() };
      return undefined;
    });
    const { out } = await run('benchmarks', 'run', '--policy', 'builtin:economy', '--wait');
    expect(out).toContain('[running] 4/12 trials: 3 pass, 1 fail');
    expect(out).toContain('[completed] 12/12 trials');
    expect(out).toContain('#1 Thorough');
    expect(process.exitCode).toBeUndefined();
  });

  it.each(['failed', 'cancelled'])('run --wait exits non-zero when the benchmark is %s', async (status) => {
    setBenchmarkPollMs(1);
    fakeConsole((u, init) => {
      if (u.pathname === '/api/benchmarks' && init?.method === 'POST') return { status: 201, body: benchmark({ status: 'queued' }) };
      if (u.pathname === `/api/benchmarks/${ID}`) return { body: benchmark({ status }) };
      if (u.pathname === `/api/benchmarks/${ID}/scorecard`) return { body: scorecard({ status }) };
      return undefined;
    });
    const { err } = await run('benchmarks', 'run', '--policy', 'builtin:economy', '--wait');
    expect(err).toContain(`benchmark ${status}`);
    expect(process.exitCode).toBe(1);
  });

  it('run prints a refusal with its code and fails', async () => {
    fakeConsole((u) => (u.pathname === '/api/benchmarks' ? { status: 400, body: { statusCode: 400, code: 'BENCHMARK_SITE_UNREACHABLE', message: 'A node cannot reach http://localhost/benchmark.' } } : undefined));
    const e = await run('benchmarks', 'run', '--policy', 'builtin:economy').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).message).toBe('400 BENCHMARK_SITE_UNREACHABLE: A node cannot reach http://localhost/benchmark.');
    expect((e as ApiError).exitCode).toBe(3);
  });

  it('show resolves an id prefix and prints the scorecard, with --trials each trial', async () => {
    fakeConsole((u) => {
      if (u.pathname === '/api/benchmarks') return { body: { items: [benchmark()], total: 1 } };
      if (u.pathname === `/api/benchmarks/${ID}`) return { body: benchmark() };
      if (u.pathname === `/api/benchmarks/${ID}/scorecard`) return { body: scorecard() };
      if (u.pathname === `/api/benchmarks/${ID}/trials`)
        return {
          body: {
            items: [
              { id: 't1', challengeId: 'nav-lookup', policyLabel: 'Economy', trialIndex: 0, status: 'graded', verdict: 'fail', failureReason: 'wrong_result', claimedSuccess: true, runId: '55555555-5555-4555-8555-555555555555', activeMs: 30_000, steps: 8, inputTokens: 5_000, outputTokens: 400, cachedInputTokens: 2_000, model: 'openai:model-a', costUsd: 0.05, costKnown: true },
            ],
          },
        };
      return undefined;
    });
    const { out } = await run('benchmarks', 'show', '11111111', '--trials');
    expect(out).toContain('Economy against Thorough  (11111111-1111-4111-8111-111111111111)');
    expect(out).toContain('Tokens     128,000 (in 120,000 / out 8,000 / cached 40,000)');
    expect(out).toMatch(/nav-lookup .*fail \(wrong_result, claimed success\).*in 5,000 \/ out 400 \/ cached 2,000 {2}\$0\.05 {2}run 55555555/);
  });

  it('show --trials prints the recording state and the run page URL on the configured console; the summary counts them (#863)', async () => {
    vi.stubEnv('HEXACTRA_SERVER_URL', 'https://console.example.test');
    try {
      fakeConsole((u) => {
        if (u.pathname === `/api/benchmarks/${ID}`) return { body: benchmark() };
        if (u.pathname === `/api/benchmarks/${ID}/scorecard`) return { body: scorecard() };
        if (u.pathname === `/api/benchmarks/${ID}/trials`)
          return { body: { items: [trial({ recording: { status: 'ready', durationMs: 72_000 } }), trial({ id: 't2', trialIndex: 1, recording: { status: 'processing', durationMs: null } })] } };
        return undefined;
      });
      const { out } = await run('benchmarks', 'show', ID, '--trials');
      expect(out).toContain('  Recordings 1 ready, 1 processing, 0 failed');
      expect(out).toMatch(/#1 .*rec ready 1m12s\n {6}https:\/\/console\.example\.test\/runs\/55555555-5555-4555-8555-555555555555#recording\n/);
      expect(out).toMatch(/#2 .*rec processing\n/);
      // Without --trials the summary still counts them.
      expect((await run('benchmarks', 'show', ID)).out).toContain('  Recordings 1 ready, 1 processing, 0 failed');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('show prints no recording line for an older console whose trials have no recording field', async () => {
    fakeConsole((u) => {
      if (u.pathname === `/api/benchmarks/${ID}`) return { body: benchmark() };
      if (u.pathname === `/api/benchmarks/${ID}/scorecard`) return { body: scorecard() };
      if (u.pathname === `/api/benchmarks/${ID}/trials`) return { body: { items: [trial()] } };
      return undefined;
    });
    const { out } = await run('benchmarks', 'show', ID, '--trials');
    expect(out).not.toMatch(/Recordings|rec |#recording/);
  });

  it('show reports an unknown benchmark with its code', async () => {
    fakeConsole((u) => (u.pathname.startsWith(`/api/benchmarks/${ID}`) ? { status: 404, body: { statusCode: 404, code: 'BENCHMARK_NOT_FOUND', message: 'No such benchmark.' } } : undefined));
    await expect(run('benchmarks', 'show', ID)).rejects.toThrow('404 BENCHMARK_NOT_FOUND: No such benchmark.');
  });

  it('compare prints the deltas and both sides\' tokens and cost from the comparison alone', async () => {
    const { seen } = fakeConsole((u) => (u.pathname === `/api/benchmarks/${ID}/compare` ? { body: COMPARISON } : undefined));
    const { out } = await run('benchmarks', 'compare', ID, BASE);
    expect(seen.map((r) => r.url.pathname)).toEqual([`/api/benchmarks/${ID}/compare`]);
    expect(seen[0]!.url.searchParams.get('baseline')).toBe(BASE);
    expect(out).toContain('baseline  in 90,000 / out 10,000 / cached 0, $2.00');
    expect(out).toContain('current   in 120,000 / out 8,000 / cached 40,000, $1.50');
    expect(out).toMatch(/input tokens\s+90,000 -> 120,000\s+\+30,000\s+worse/);
    expect(out).toMatch(/output tokens\s+10,000 -> 8,000\s+-2,000\s+better/);
    expect(out).toMatch(/cached tokens\s+0 -> 40,000\s+\+40,000\s+worse/);
    expect(out).toMatch(/Economy\n {2}baseline {2}in 30,000 \/ out 3,000 \/ cached 10,000, ≥ \$0\.25\n {2}current {3}in 25,000 \/ out 2,500 \/ cached 12,000, ≥ \$0\.20/);
    expect(out).toContain('only in this benchmark: Thorough (builtin:thorough)');
    expect(out).toMatch(/\+ nav-lookup .*fail \(0\/3\) -> pass \(3\/3\)/);
  });

  it('compare leaves out the side lines when the comparison has no split (an older console)', () => {
    const old = { ...COMPARISON, totals: COMPARISON.totals.slice(0, 2), policies: [{ ...COMPARISON.policies[0]!, deltas: COMPARISON.policies[0]!.deltas.slice(0, 1) }] };
    const text = comparisonText(old).join('\n');
    expect(text).not.toContain('baseline  in');
    expect(text).toMatch(/total tokens\s+100,000 -> 128,000/);
  });

  it('compare reports a suite mismatch with its code', async () => {
    fakeConsole((u) => (u.pathname.endsWith('/compare') ? { status: 409, body: { statusCode: 409, code: 'BENCHMARK_SUITE_MISMATCH', message: 'core v2 against core v1.' } } : undefined));
    await expect(run('benchmarks', 'compare', ID, BASE)).rejects.toThrow('409 BENCHMARK_SUITE_MISMATCH: core v2 against core v1.');
  });

  it('export writes the PDF, CSV and JSON the console sends', async () => {
    fakeConsole(() => undefined);
    const dir = mkdtempSync(join(tmpdir(), 'bench-'));
    const urls: string[] = [];
    const files: Record<string, { body: string; type: string }> = {
      pdf: { body: '%PDF-1.7 fake', type: 'application/pdf' },
      csv: { body: 'benchmark,challenge\r\nx,nav-lookup\r\n', type: 'text/csv' },
      json: { body: '{"format":"hexactra.benchmark-report"}', type: 'application/json' },
    };
    setBenchmarkExportTarget(() => ({
      apiBaseUrl: 'http://console.example.test/api',
      token: 'pat_test',
      fetch: vi.fn(async (input: string | URL | Request) => {
        const u = new URL(String(input));
        urls.push(u.pathname + u.search);
        const f = files[u.searchParams.get('format')!]!;
        return new Response(f.body, { status: 200, headers: { 'content-type': f.type, 'content-disposition': `attachment; filename="hexactra-benchmark-11111111-20261121.${u.searchParams.get('format')}"` } });
      }),
    }));
    for (const format of ['pdf', 'csv', 'json']) {
      const file = join(dir, `b.${format}`);
      const { out } = await run('benchmarks', 'export', ID, '--format', format, '-o', file, ...(format === 'pdf' ? ['--paper', 'letter', '--preset', 'budget', '--baseline', BASE] : []));
      expect(readFileSync(file, 'utf8')).toBe(files[format]!.body);
      expect(out).toContain(`wrote ${file}`);
    }
    expect(urls[0]).toBe(`/api/benchmarks/${ID}/export?format=pdf&paper=letter&preset=budget&baseline=${BASE}`);
    expect(urls[1]).toBe(`/api/benchmarks/${ID}/export?format=csv`);
  });

  it('prints how many trials ended asking a person, and the question under each such trial (#884)', () => {
    const base = scorecard();
    const withAsked = scorecard({ policies: base.policies.map((p, i) => ({ ...p, metrics: { ...p.metrics, askedPerson: { trials: i === 0 ? 2 : 0, rate: { k: i === 0 ? 2 : 0, n: 6, value: null, low: null, high: null }, questions: i === 0 ? 5 : 0 } } })) });
    const text = scorecardText(benchmark(), withAsked).join('\n');
    expect(text).toMatch(/#2 Economy[\s\S]*asked\s+2 of 6 judged trials ended asking a person; 5 questions asked in all/);
    expect(text).toContain('asked       0 of 6 judged trials ended asking a person; 0 questions asked in all');
    // An older console has no askedPerson: no line.
    expect(scorecardText(benchmark(), base).join('\n')).not.toContain('ended asking a person');
    const lines = trialLines([trial({ verdict: 'fail', failureReason: 'asked_person', checks: [{ name: 'answer', pass: false }, { name: 'asked-person', pass: false, detail: 'other: Which customer?' }] })]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('      asked: other: Which customer?');
    expect(trialLines([trial({ verdict: 'fail', failureReason: 'asked_person', checks: null })])).toHaveLength(1);
  });

  it('delete removes benchmarks with their runs, or keeps the runs with --keep-runs, and says what it skipped (#873)', async () => {
    const { seen } = fakeConsole((url, init) =>
      init?.method === 'POST' && url.pathname === '/api/benchmarks/delete' ? { body: { deleted: [ID], skippedRunning: [BASE], notFound: [], runsDeleted: 12 } } : undefined,
    );
    const { out } = await run('benchmarks', 'delete', ID, BASE, '--yes');
    expect(seen.find((r) => r.method === 'POST')?.body).toEqual({ ids: [ID, BASE], deleteRuns: true });
    expect(out).toContain('deleted 1 benchmark and 12 runs');
    expect(out).toContain(`skipped ${BASE.slice(0, 8)}: still running (cancel it first)`);
    await run('benchmarks', 'delete', ID, '--keep-runs', '--yes');
    expect(seen.filter((r) => r.method === 'POST').at(-1)?.body).toEqual({ ids: [ID], deleteRuns: false });
  });

  it('delete asks first, and refuses without a terminal unless --yes', async () => {
    const { seen } = fakeConsole(() => undefined);
    const tty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      await expect(run('benchmarks', 'delete', ID)).rejects.toThrow(/pass --yes/);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
    }
    expect(seen.some((r) => r.method === 'POST')).toBe(false);
  });

  it('export refuses a bad format, a non-PDF body, and prints a refusal with its code', async () => {
    fakeConsole(() => undefined);
    await expect(run('benchmarks', 'export', ID, '--format', 'xlsx')).rejects.toThrow(/--format is one of json, csv, pdf/);
    await expect(run('benchmarks', 'export', ID, '--format', 'pdf', '--preset', 'cheapest')).rejects.toThrow(/--preset must be one of accuracy, balanced, budget, speed/);
    setBenchmarkExportTarget(() => ({ apiBaseUrl: 'http://x/api', token: 't', fetch: vi.fn(async () => new Response('<html>', { status: 200 })) }));
    await expect(run('benchmarks', 'export', ID, '--format', 'pdf', '-o', join(mkdtempSync(join(tmpdir(), 'bench-')), 'x.pdf'))).rejects.toThrow(/did not send a PDF/);
    setBenchmarkExportTarget(() => ({ apiBaseUrl: 'http://x/api', token: 't', fetch: vi.fn(async () => new Response(JSON.stringify({ statusCode: 429, code: 'EXPORT_RATE_LIMITED', message: 'At most 10 exports a minute.' }), { status: 429 })) }));
    const e = await run('benchmarks', 'export', ID, '--format', 'csv').catch((x: unknown) => x);
    expect((e as ApiError).message).toBe('429 EXPORT_RATE_LIMITED: At most 10 exports a minute.');
    expect((e as ApiError).exitCode).toBe(3);
  });

  it('cancel posts to the cancel route', async () => {
    const { seen } = fakeConsole((u, init) => (u.pathname === `/api/benchmarks/${ID}/cancel` && init?.method === 'POST' ? { body: benchmark({ status: 'cancelled', progress: { ...benchmark().progress, graded: 4, pass: 2, skipped: 8 } }) } : undefined));
    const { out } = await run('benchmarks', 'cancel', ID);
    expect(seen[0]!.method).toBe('POST');
    expect(out).toContain('cancelled: 2/4 passed, 8 skipped, $1.50 spent');
  });
});

describe('the Decision model block (E62.17, #1460)', () => {
  const arm = (o: Partial<NonNullable<ScorecardView['policies'][number]['decisionModel']>> = {}): NonNullable<ScorecardView['policies'][number]['decisionModel']> => ({
    agentMode: 'decision_model',
    reason: null,
    live: [],
    trials: { decisionModel: 2, forcedStandard: 1, reasons: { admin_off: 1 } },
    calls: 1234,
    failures: 2,
    estimatedCostUsd: 0.0123,
    latencyMs: { p50: 180, p95: 420.4 },
    acted: 0,
    d1: { agreement: r(24, 30) },
    wouldAct: { rounds: 12, d1: 10, d3: 2, agreement: r(9, 10) },
    ...o,
  });

  it("prints each arm's mode and the decision model's numbers, and nothing for a Standard-only benchmark", () => {
    const card = scorecard();
    const policies = [{ ...card.policies[0]!, label: 'Balanced ( Decision )', decisionModel: arm() }, { ...card.policies[0]!, ref: 'p2', label: 'Economy', decisionModel: arm({ agentMode: 'standard', reason: 'compare' }) }];
    const lines = decisionModelText({ policies });
    expect(lines[1]).toMatch(/^Decision model {2}\(estimated cost/);
    expect(lines[2]).toBe('  Balanced ( Decision )  Decision model, shadow; 1 trial(s) ran Standard (admin_off 1)');
    expect(lines[3]).toMatch(/^ {6}1,234 calls \(2 failed\), p50 180 ms, p95 420 ms, \$0\.01\d* estimated; D1 agreed with the LLM 80%/);
    expect(lines[4]).toMatch(/^ {6}would have decided 12 round\(s\) \(D1 10, D3 2\), agreeing 90% \(9\/10\); took 0 step\(s\)$/);
    expect(lines[5]).toBe('  Economy                Standard: its policy says Compare, and a benchmark arm runs one mode');
    expect(decisionModelText(card)).toEqual([]);
    // In `show`, last; a Standard-only benchmark prints exactly as before.
    expect(scorecardText(benchmark(), { ...card, policies }).slice(-lines.length)).toEqual(lines);
  });
});
