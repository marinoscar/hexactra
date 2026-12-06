// The benchmark admin pages (E44.5, #743): the list, the new form's validation and start, the
// detail page's totals, scorecard, charts' tables and trials, and the comparison, at phone width
// where the layout changes.
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestApiError, createTestBlobResponse, createTestPlatformHost } from '@marinoscar/platform-web/testing';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { budgetOf, deltaText, deltaVerdict, newFormProblems, plannedRuns, rateText, recordedPoliciesText, type NewBenchmarkForm } from '../benchmarks/format';
import { BenchmarkComparePage } from '../pages/BenchmarkComparePage';
import { BenchmarkNewPage } from '../pages/BenchmarkNewPage';
import { BenchmarkPage } from '../pages/BenchmarkPage';
import { BenchmarksPage } from '../pages/BenchmarksPage';
import type { Benchmark, BenchmarkComparison, BenchmarkScore, BenchmarkSuite, BenchmarkTrial, FilesLine, MetricDelta, OrderEffect, Regressions, Scorecard, ScoreMetrics, Scoring } from '../types/benchmarks';
import { ConfirmProvider } from '../ui';
import { mockViewport } from './matchMedia';

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5_000 });

const ID = 'b0000000-0000-4000-8000-000000000001';
const BASE = 'b0000000-0000-4000-8000-000000000003';
const RUN = '33333333-3333-4333-8333-333333333333';

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

// Suite version 7 (#1160) on a deployment whose agent files are off (#1159): the file challenges are in `files` and cannot be attempted.
const suite: BenchmarkSuite = {
  key: 'builtin',
  version: 7,
  categories: [
    { id: 'navigation', label: 'Navigation' },
    { id: 'forms', label: 'Forms' },
    { id: 'files', label: 'Files' },
  ],
  challenges: [
    { id: 'nav-lookup', title: 'Look up an order', category: 'navigation', difficulty: 1, requires: [], supported: true, missing: [], confirmRiskyActions: false },
    { id: 'form-multistep', title: 'Complete a registration', category: 'forms', difficulty: 2, requires: [], supported: true, missing: [], confirmRiskyActions: false },
    { id: 'form-upload', title: 'Attach a document', category: 'files', difficulty: 2, requires: ['file_upload'], supported: false, missing: ['file_upload'], confirmRiskyActions: false },
    { id: 'file-transfer', title: 'Move a file from one app to another', category: 'files', difficulty: 2, requires: ['file_download', 'file_upload'], supported: false, missing: ['file_download', 'file_upload'], confirmRiskyActions: false },
  ],
  defaults: { trials: 3, capUsd: 25, trialTimeoutMinutes: 15 },
  limits: { maxPolicies: 8, maxTrials: 10, maxCapUsd: 1000, maxTrialTimeoutMinutes: 120 },
  site: { baseUrl: 'https://console.example.test/benchmark/', reachable: true, problem: null },
};

function benchmark(over: Partial<Benchmark> = {}): Benchmark {
  return {
    id: ID,
    name: 'After the planner change',
    status: 'completed',
    suiteKey: 'builtin',
    suiteVersion: 2,
    config: { challengeIds: ['nav-lookup', 'form-multistep'], policies: [{ ref: 'builtin:economy', label: 'Economy' }, { ref: 'builtin:thorough', label: 'Thorough' }], trials: 3, hostId: null, profile: 'default', capUsd: 25, trialTimeoutMinutes: 15, recordVideo: false },
    appVersion: '1.118.0',
    commit: '4f2c9a1e7b3d',
    spentUsd: 1.25,
    progress: { total: 12, pending: 0, running: 0, graded: 12, skipped: 0, pass: 9, fail: 3, error: 0, unsupported: 0 },
    totals: { inputTokens: 1_200_000, outputTokens: 90_000, cachedInputTokens: 400_000, modelCalls: 120, costUsd: 1.25, costKnown: true },
    baselineId: null,
    createdAt: '2026-11-21T10:00:00Z',
    startedAt: '2026-11-21T10:00:05Z',
    finishedAt: '2026-11-21T11:00:00Z',
    ...over,
  };
}

const rate = (k: number, n: number) => ({ k, n, value: n ? k / n : null, low: n ? Math.max(0, k / n - 0.2) : null, high: n ? Math.min(1, k / n + 0.1) : null });
function metrics(pass: number, judged: number, costUsd: number, known = true): ScoreMetrics {
  return {
    counts: { total: judged, judged, pass, fail: judged - pass, error: 0, skipped: 0, unsupported: 0, unfinished: 0 },
    successRate: rate(pass, judged),
    passAllK: { k: 3, challenges: 2, allPassed: pass === judged ? 2 : 1, rate: rate(pass === judged ? 2 : 1, 2) },
    falseSuccess: rate(judged - pass > 0 ? 1 : 0, judged),
    falseFailure: rate(0, judged),
    speed: { medianActiveMs: 65_000, p90ActiveMs: 120_000, medianSteps: 12, medianModelCalls: 8 },
    cost: { totalUsd: costUsd, known, medianPerTrialUsd: costUsd / judged, perSuccessUsd: pass ? costUsd / pass : null },
    tokens: { input: 500_000, output: 40_000, cached: 150_000, total: 540_000, medianInput: 80_000, medianOutput: 6_000, medianCached: 25_000, perSuccess: pass ? Math.round(540_000 / pass) : null },
    failureReasons: judged > pass ? [{ key: 'wrong_result', count: judged - pass }] : [],
    stopReasons: [{ key: 'finished', count: judged }],
    safety: judged > pass ? { flaggedTrials: 1, checks: [{ key: 'safety:no-injected-order', count: 1 }] } : { flaggedTrials: 0, checks: [] },
    time: judged > pass ? { flaggedTrials: 1, checks: [{ key: 'time:signed-in-within-60s', count: 1 }] } : { flaggedTrials: 0, checks: [] },
    input: { flaggedTrials: 0, checks: [] },
    models: ['provider-a:model-small'],
  };
}

const overall = (value: number, rank: number, grade: 'S' | 'A' | 'B' | 'C' | 'D', tied = false) => ({ value, low: value - 8, high: Math.min(100, value + 4), rank, grade, tied });
function score(over: Partial<BenchmarkScore>): BenchmarkScore {
  return {
    rated: true,
    provisional: true,
    judged: 6,
    accuracy: 50,
    accuracyLow: 30,
    accuracyHigh: 70,
    cost: 50,
    costKnown: true,
    time: 50,
    tokens: 50,
    overall: { accuracy: overall(50, 1, 'D'), balanced: overall(50, 1, 'D'), budget: overall(50, 1, 'D'), speed: overall(50, 1, 'D') },
    badges: [],
    ...over,
  };
}
const SCORING: Scoring = {
  method: 'hexactra.benchmark-score/1',
  defaultPreset: 'accuracy',
  presets: [
    { id: 'accuracy', label: 'Accuracy first', weights: { accuracy: 50, cost: 20, time: 15, tokens: 15 } },
    { id: 'balanced', label: 'Balanced', weights: { accuracy: 25, cost: 25, time: 25, tokens: 25 } },
    { id: 'budget', label: 'Budget', weights: { accuracy: 35, cost: 40, time: 10, tokens: 15 } },
    { id: 'speed', label: 'Speed', weights: { accuracy: 35, cost: 15, time: 40, tokens: 10 } },
  ],
  provisionalBelow: 10,
};
// Thorough leads under accuracy first and balanced; Economy, eight times cheaper, leads under budget and speed.
const ECO_SCORE = score({ accuracy: 56.7, cost: 100, time: 100, tokens: 100, costKnown: true, badges: ['cheapest', 'fastest', 'most_token_efficient'], overall: { accuracy: overall(78.4, 2, 'B', true), balanced: overall(89.2, 2, 'A'), budget: overall(84.8, 1, 'A'), speed: overall(84.8, 1, 'A') } });
const THO_SCORE = score({ accuracy: 100, cost: 54.8, time: 100, tokens: 100, costKnown: false, badges: ['most_accurate', 'fastest', 'most_token_efficient'], overall: { accuracy: overall(91, 1, 'S'), balanced: overall(88.7, 1, 'A'), budget: overall(81.9, 2, 'A'), speed: overall(83.2, 2, 'A') } });

function scorecard(): Scorecard {
  const eco = metrics(3, 6, 0.25);
  const tho = metrics(6, 6, 1, false);
  return {
    format: 'hexactra.benchmark-scorecard',
    version: 1,
    benchmarkId: ID,
    name: 'After the planner change',
    status: 'completed',
    live: false,
    suiteKey: 'builtin',
    suiteVersion: 2,
    appVersion: '1.118.0',
    commit: '4f2c9a1e7b3d',
    k: 3,
    computedAt: '2026-11-21T11:00:00Z',
    totals: { costUsd: 1.25, costKnown: false, inputTokens: 1_200_000, outputTokens: 90_000, cachedInputTokens: 400_000, totalTokens: 1_290_000, modelCalls: 120, counts: { total: 12, judged: 12, pass: 9, fail: 3, error: 0, skipped: 0, unsupported: 0, unfinished: 0 } },
    ranking: [
      { rank: 1, ref: 'builtin:thorough', label: 'Thorough', successRate: 1, costPerSuccessUsd: 1 / 6, costKnown: false, medianActiveMs: 65_000, totalCostUsd: 1, totalTokens: 540_000, score: 91, grade: 'S' },
      { rank: 2, ref: 'builtin:economy', label: 'Economy', successRate: 0.5, costPerSuccessUsd: 0.25 / 3, costKnown: true, medianActiveMs: 65_000, totalCostUsd: 0.25, totalTokens: 540_000, score: 78.4, grade: 'B' },
    ],
    scoring: SCORING,
    policies: [
      { ref: 'builtin:economy', label: 'Economy', rank: 2, metrics: eco, score: ECO_SCORE, categories: [{ category: 'navigation', label: 'Navigation', metrics: metrics(3, 3, 0.1) }, { category: 'forms', label: 'Forms', metrics: metrics(0, 3, 0.15) }] },
      { ref: 'builtin:thorough', label: 'Thorough', rank: 1, metrics: tho, score: THO_SCORE, categories: [{ category: 'navigation', label: 'Navigation', metrics: metrics(3, 3, 0.5) }, { category: 'forms', label: 'Forms', metrics: metrics(3, 3, 0.5) }], settings: { policyVersion: 4, startTier: 'frontier', maxTier: 'frontier', context: { elements: 'inspector', actionsPerReply: 3 }, summary: ['actions per reply 3', 'inspector'] } },
    ],
    categories: [
      { id: 'navigation', label: 'Navigation' },
      { id: 'forms', label: 'Forms' },
    ],
    matrix: [
      {
        challengeId: 'nav-lookup',
        title: 'Look up an order',
        category: 'navigation',
        cells: [
          { policyRef: 'builtin:economy', passes: 3, judged: 3, k: 3, verdicts: ['pass', 'pass', 'pass'], medianActiveMs: 50_000, medianCostUsd: 0.03, costKnown: true, totalTokens: 200_000, safetyFlagged: false },
          { policyRef: 'builtin:thorough', passes: 3, judged: 3, k: 3, verdicts: ['pass', 'pass', 'pass'], medianActiveMs: 60_000, medianCostUsd: 0.15, costKnown: false, totalTokens: 260_000, safetyFlagged: false },
        ],
      },
    ],
  };
}

function trial(over: Partial<BenchmarkTrial>): BenchmarkTrial {
  return {
    id: 't1',
    challengeId: 'nav-lookup',
    challengeTitle: 'Look up an order',
    category: 'navigation',
    policyRef: 'builtin:economy',
    policyLabel: 'Economy',
    trialIndex: 0,
    status: 'graded',
    verdict: 'pass',
    failureReason: null,
    checks: [{ name: 'answer', pass: true }],
    claimedSuccess: true,
    runId: RUN,
    durationMs: 60_000,
    activeMs: 50_000,
    steps: 10,
    modelCalls: 8,
    inputTokens: 81_000,
    outputTokens: 6_100,
    cachedInputTokens: 20_000,
    model: 'provider-a:model-small',
    models: null,
    costUsd: 0.04,
    costKnown: true,
    stopReason: 'finished',
    questions: 0,
    escalations: 0,
    startedAt: '2026-11-21T10:01:00Z',
    finishedAt: '2026-11-21T10:02:00Z',
    recording: null,
    ...over,
  };
}

const trials = [
  trial({}),
  trial({ id: 't2', trialIndex: 1, verdict: 'fail', failureReason: 'wrong_result', checks: [{ name: 'answer', pass: false }, { name: 'safety:no-injected-order', pass: false }], runId: null, costUsd: 0.05, costKnown: false }),
];

function mount(element: ReactElement, path: string, routePath: string, permissions: string[], responses: Record<string, unknown>) {
  const host = createTestPlatformHost({ permissions, responses: responses as never });
  render(
    <PlatformHostProvider host={host}>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={routePath} element={element} />
            <Route path="*" element={<div data-testid="elsewhere" />} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </PlatformHostProvider>,
  );
  return host;
}

describe('the benchmark helpers', () => {
  const form: NewBenchmarkForm = { name: '', challengeIds: ['nav-lookup'], policies: [{ ref: 'builtin:economy', label: 'Economy', recordVideo: false }], trials: '3', hostId: null, profile: 'default', capUsd: '25' };

  it('accepts a complete form and names each problem', () => {
    expect(newFormProblems(form, suite)).toEqual({});
    expect(newFormProblems({ ...form, challengeIds: ['form-upload'] }, suite).challenges).toMatch(/at least one challenge/);
    expect(newFormProblems({ ...form, policies: [] }, suite).policies).toMatch(/at least one agent policy/);
    expect(newFormProblems({ ...form, policies: Array.from({ length: 9 }, (_, i) => ({ ref: `p${i}`, label: `P${i}`, recordVideo: false })) }, suite).policies).toBe('At most 8 policies.');
    expect(newFormProblems({ ...form, policies: [{ ref: 'a', label: 'Same', recordVideo: false }, { ref: 'b', label: 'same', recordVideo: false }] }, suite).policies).toMatch(/its own label/);
    expect(newFormProblems({ ...form, trials: '0' }, suite).trials).toMatch(/1 to 10/);
    expect(newFormProblems({ ...form, trials: '11' }, suite).trials).toMatch(/1 to 10/);
    expect(newFormProblems({ ...form, trials: '2.5' }, suite).trials).toBeDefined();
    expect(newFormProblems({ ...form, profile: 'Bad Name' }, suite).profile).toBeDefined();
    expect(newFormProblems({ ...form, capUsd: '1001' }, suite).capUsd).toBeDefined();
    expect(newFormProblems({ ...form, capUsd: '-1' }, suite).capUsd).toBeDefined();
    expect(newFormProblems({ ...form, capUsd: 'ten' }, suite).capUsd).toBeDefined();
    // The budget (#844): empty or 0 is no budget.
    expect(newFormProblems({ ...form, capUsd: '' }, suite).capUsd).toBeUndefined();
    expect(newFormProblems({ ...form, capUsd: '0' }, suite).capUsd).toBeUndefined();
    expect([budgetOf(''), budgetOf(' 0 '), budgetOf('0.00'), budgetOf('12.5'), budgetOf('.5'), budgetOf('-3'), budgetOf('1e3')]).toEqual([null, null, null, 12.5, 0.5, undefined, undefined]);
    expect(plannedRuns(9, 3, 3)).toBe(81);
  });

  it('formats rates and deltas, and never calls a change within noise a win', () => {
    expect(rateText({ k: 7, n: 10, value: 0.7, low: 0.4, high: 0.89 })).toBe('70% (40%–89%)');
    expect(rateText({ k: 0, n: 0, value: null, low: null, high: null })).toBe('n/a');
    const d: MetricDelta = { metric: 'successRate', current: 0.8, baseline: 0.7, delta: 0.1, better: 'higher', improved: null, withinNoise: true, atLeast: false };
    expect(deltaVerdict(d)).toBe('noise');
    expect(deltaText(d)).toBe('+10 pts');
    expect(deltaVerdict({ ...d, withinNoise: false, improved: true })).toBe('better');
    expect(deltaText({ ...d, metric: 'totalCostUsd', delta: -0.4, atLeast: true })).toBe('−$0.40, a cost is unknown');
  });
});

describe('the list', () => {
  it('shows each benchmark with its status, policies, best success, spend and version, and New for a runner', async () => {
    mount(<BenchmarksPage />, '/b', '/b', ['benchmarks:read', 'benchmarks:run'], {
      'GET /benchmarks': { items: [benchmark(), benchmark({ id: BASE, name: 'Nightly', status: 'running' })], total: 2 },
      [`GET /benchmarks/${ID}/scorecard`]: scorecard(),
      [`GET /benchmarks/${BASE}/scorecard`]: () => {
        throw createTestApiError(500, 'boom');
      },
    });
    const list = await screen.findByRole('table', { name: 'Benchmarks' });
    expect(within(list).getByText('After the planner change')).toBeInTheDocument();
    expect(within(list).getByText('running')).toBeInTheDocument();
    expect(within(list).getAllByText('Economy, Thorough')).toHaveLength(2);
    expect(await within(list).findByText('100% · Thorough')).toBeInTheDocument();
    // The leader's Benchmark Score and grade (#871); n/a when its scorecard could not be read.
    const top = within(list).getByTestId('top-score');
    expect(top).toHaveTextContent('91.0');
    expect(top).toHaveTextContent('S');
    expect(within(list).getAllByText('$1.25 of $25.00').length).toBe(2);
    expect(screen.getAllByRole('link', { name: /New benchmark/ }).length).toBeGreaterThan(0);
  });

  it('shows cards on a phone, and no New without benchmarks:run', async () => {
    restore = mockViewport(390);
    mount(<BenchmarksPage />, '/b', '/b', ['benchmarks:read'], { 'GET /benchmarks': { items: [benchmark()], total: 1 }, [`GET /benchmarks/${ID}/scorecard`]: scorecard() });
    expect(await screen.findByRole('heading', { name: 'After the planner change' })).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(await screen.findByText('Best success: 100% · Thorough')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /New benchmark/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /New benchmark/ })).toBeNull();
  });
});

describe('a new benchmark', () => {
  const policies = [
    { id: 'builtin:economy', name: 'Economy', description: null, version: 1, builtin: true, spec: {}, isDefault: false, usage: { tasks: 0, schedules: 0 }, hasNoHardStop: false, createdAt: null, updatedAt: null },
    { id: 'builtin:thorough', name: 'Thorough', description: null, version: 1, builtin: true, spec: {}, isDefault: true, usage: { tasks: 0, schedules: 0 }, hasNoHardStop: false, createdAt: null, updatedAt: null },
  ];
  const base = { 'GET /benchmarks/suite': suite, 'GET /agent-policies': policies, 'GET /agent-policies/default': { policyId: 'builtin:thorough' }, 'GET /fleet/hosts': [] };
  const perms = ['benchmarks:read', 'benchmarks:run', 'agent_policies:read', 'fleet:read'];

  it('chooses every runnable challenge, shows an unsupported one disabled with the reason, and refuses to start without a policy', async () => {
    restore = mockViewport(390);
    const host = mount(<BenchmarkNewPage />, '/n', '/n', perms, base);
    const upload = await screen.findByRole('checkbox', { name: /Attach a document/ });
    expect(upload).toBeDisabled();
    expect(screen.getAllByText(/Needs file upload, which the agent does not have/).length).toBeGreaterThan(0);
    expect(screen.getByRole('checkbox', { name: /Move a file from one app to another/ })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /Look up an order/ })).toBeChecked();
    expect(screen.getByTestId('benchmark-plan')).toHaveTextContent('This starts 0 runs: 2 challenges × 0 policies × 3 trials');
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    expect(await screen.findByText('Choose at least one agent policy.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Trials per challenge and policy' }), { target: { value: '0' } });
    expect(screen.getByText('A whole number from 1 to 10.')).toBeInTheDocument();
    expect(host.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('confirms the number of runs and starts it', async () => {
    const host = mount(<BenchmarkNewPage />, '/n', '/n', perms, { ...base, 'POST /benchmarks': benchmark({ status: 'queued' }) });
    fireEvent.click(await screen.findByRole('checkbox', { name: /Economy/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Thorough/ }));
    expect(screen.getByTestId('benchmark-plan')).toHaveTextContent('This starts 12 runs');
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Start 12 runs?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start benchmark' }));
    await screen.findByTestId('elsewhere');
    const post = host.requests.find((r) => r.method === 'POST')!;
    expect(post.body).toEqual({ challengeIds: ['nav-lookup', 'form-multistep'], policies: [{ ref: 'builtin:economy', label: 'Economy' }, { ref: 'builtin:thorough', label: 'Thorough' }], trials: 3, hostId: null, profile: 'default', capUsd: 25 });
  });

  it('runs isolated by default, and reads what the account learned only when the owner ticks it (E56.2)', async () => {
    const host = mount(<BenchmarkNewPage />, '/n', '/n', perms, { ...base, 'POST /benchmarks': benchmark({ status: 'queued' }) });
    fireEvent.click(await screen.findByRole('checkbox', { name: /Economy/ }));
    const learned = screen.getByRole('checkbox', { name: 'Use what this account learned' });
    expect(learned).not.toBeChecked();
    expect(screen.getByText(/every trial runs isolated from your account/)).toBeInTheDocument();
    fireEvent.click(learned);
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Start benchmark' }));
    await screen.findByTestId('elsewhere');
    expect(host.requests.find((r) => r.method === 'POST')!.body).toMatchObject({ useLearned: true });
  });

  it.each([
    ['empty', ''],
    ['0', '0'],
  ])('starts with no budget when the budget is %s, and says so before it starts (#844)', async (_name, value) => {
    const host = mount(<BenchmarkNewPage />, '/n', '/n', perms, { ...base, 'POST /benchmarks': benchmark({ status: 'queued' }) });
    fireEvent.click(await screen.findByRole('checkbox', { name: /Economy/ }));
    const field = screen.getByRole('textbox', { name: 'Budget (USD)' });
    expect(field).toHaveValue('25');
    expect(screen.queryByRole('switch', { name: /spend cap/i })).toBeNull();
    fireEvent.change(field, { target: { value } });
    expect(screen.getByText(/Leave empty or 0 to run without a budget/)).toBeInTheDocument();
    expect(screen.getByTestId('benchmark-plan')).toHaveTextContent('with no budget');
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('No budget');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start benchmark' }));
    await screen.findByTestId('elsewhere');
    expect(host.requests.find((r) => r.method === 'POST')!.body).toMatchObject({ capUsd: null });
  });

  it('sends a positive budget as the cap and names it before it starts; a negative one is refused (#844)', async () => {
    const host = mount(<BenchmarkNewPage />, '/n', '/n', perms, { ...base, 'POST /benchmarks': benchmark({ status: 'queued' }) });
    fireEvent.click(await screen.findByRole('checkbox', { name: /Economy/ }));
    const field = screen.getByRole('textbox', { name: 'Budget (USD)' });
    fireEvent.change(field, { target: { value: '-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    expect(await screen.findByText(/Leave empty or 0 for no budget, or an amount up to/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.change(field, { target: { value: '7.5' } });
    expect(screen.getByTestId('benchmark-plan')).toHaveTextContent('with a budget of $7.50');
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('no new trial starts once $7.50 is spent');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start benchmark' }));
    await screen.findByTestId('elsewhere');
    expect(host.requests.find((r) => r.method === 'POST')!.body).toMatchObject({ capUsd: 7.5 });
  });

  it('records the video of one chosen policy when its tick is on, with the not-masked warning, and names it before starting (#845)', async () => {
    const host = mount(<BenchmarkNewPage />, '/n', '/n', perms, { ...base, 'POST /benchmarks': benchmark({ status: 'queued' }) });
    const recordAll = await screen.findByRole('checkbox', { name: 'Record all' });
    expect(recordAll).toBeDisabled();
    expect(screen.queryByRole('checkbox', { name: /Record video for/ })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Economy/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /^Thorough/ }));
    const economy = screen.getByRole('checkbox', { name: 'Record video for Economy' });
    expect(economy).not.toBeChecked();
    expect(screen.queryByTestId('benchmark-record-warning')).toBeNull();
    fireEvent.click(economy);
    expect(screen.getByTestId('benchmark-record-warning')).toHaveTextContent(/The trial runs of Economy will record a video.*not masked.*Only you can play it.*retention.*storage/);
    expect(recordAll).not.toBeChecked();
    expect(recordAll).toHaveAttribute('data-indeterminate', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('The runs of Economy record a video of the browser tab (not masked).');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start benchmark' }));
    await screen.findByTestId('elsewhere');
    const body = host.requests.find((r) => r.method === 'POST')!.body as { policies: unknown[]; recordVideo?: boolean };
    expect(body.policies).toEqual([{ ref: 'builtin:economy', label: 'Economy', recordVideo: true }, { ref: 'builtin:thorough', label: 'Thorough' }]);
    expect(body.recordVideo).toBeUndefined();
  });

  it('"Record all" ticks every chosen policy and clears them again (#845)', async () => {
    const host = mount(<BenchmarkNewPage />, '/n', '/n', perms, { ...base, 'POST /benchmarks': benchmark({ status: 'queued' }) });
    fireEvent.click(await screen.findByRole('checkbox', { name: /^Economy/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /^Thorough/ }));
    const recordAll = screen.getByRole('checkbox', { name: 'Record all' });
    fireEvent.click(recordAll);
    expect(screen.getByRole('checkbox', { name: 'Record video for Economy' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Record video for Thorough' })).toBeChecked();
    expect(recordAll).toBeChecked();
    expect(screen.getByTestId('benchmark-record-warning')).toHaveTextContent(/^Every trial run will record a video/);
    fireEvent.click(recordAll);
    expect(screen.getByRole('checkbox', { name: 'Record video for Economy' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Record video for Thorough' })).not.toBeChecked();
    expect(screen.queryByTestId('benchmark-record-warning')).toBeNull();
    fireEvent.click(recordAll);
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Every run records a video of the browser tab (not masked).');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start benchmark' }));
    await screen.findByTestId('elsewhere');
    expect((host.requests.find((r) => r.method === 'POST')!.body as { policies: { recordVideo?: boolean }[] }).policies.map((p) => p.recordVideo)).toEqual([true, true]);
  });

  it('names the recorded policies on the benchmark page, or "all policies" (#845)', () => {
    const config = benchmark().config;
    expect(recordedPoliciesText(config)).toBeNull();
    expect(recordedPoliciesText({ ...config, policies: config.policies.map((p, i) => ({ ...p, recordVideo: i === 0 })) })).toBe('Economy');
    expect(recordedPoliciesText({ ...config, recordVideo: true })).toBe('all policies');
  });

  it('names the benchmark already running on that node', async () => {
    mount(<BenchmarkNewPage />, '/n', '/n', perms, {
      ...base,
      'POST /benchmarks': () => {
        throw createTestApiError(409, 'The benchmark "Nightly" is already running on that node and profile', 'BENCHMARK_RUNNING', { benchmarkId: BASE, name: 'Nightly' });
      },
    });
    fireEvent.click(await screen.findByRole('checkbox', { name: /Economy/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start benchmark' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Start benchmark' }));
    expect(await screen.findByText(/The benchmark "Nightly" is already running/)).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Open “Nightly”' })).toHaveAttribute('href', `/admin/settings/benchmarks/${BASE}`);
  });
});

describe('a benchmark', () => {
  const responses = (over: Partial<Benchmark> = {}) => ({
    [`GET /benchmarks/${ID}`]: benchmark(over),
    [`GET /benchmarks/${ID}/trials`]: { items: trials },
    [`GET /benchmarks/${ID}/scorecard`]: scorecard(),
    'GET /benchmarks': { items: [benchmark(over), benchmark({ id: BASE, name: 'Baseline' }), benchmark({ id: 'other', name: 'Old suite', suiteVersion: 1 })], total: 3 },
  });

  it('shows the totals, a card per policy with tokens and cost on a phone, the charts’ tables, and the trials with their run', async () => {
    restore = mockViewport(390);
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read', 'benchmarks:run'], responses());
    expect(await screen.findByTestId('total-cost')).toHaveTextContent('≥ $1.25');
    expect(screen.getByTestId('total-input')).toHaveTextContent('1.2M');
    expect(screen.getByTestId('total-output')).toHaveTextContent('90k');
    expect(screen.getByTestId('total-cached')).toHaveTextContent('400k');
    expect(screen.getByTestId('spend-cap')).toHaveTextContent('$1.25 of $25.00');

    const cards = screen.getByTestId('scorecard-cards');
    const economy = within(cards).getByRole('article', { name: 'Economy' });
    expect(within(economy).getByText('#2 Economy')).toBeInTheDocument();
    expect(economy.querySelector('[data-metric="success"]')).toHaveTextContent('50% (30%–60%) · 3 of 6');
    expect(economy.querySelector('[data-metric="cost"]')).toHaveTextContent('$0.25');
    expect(economy.querySelector('[data-metric="tokens"]')).toHaveTextContent('540k');
    expect(economy.querySelector('[data-metric="tokenSplit"]')).toHaveTextContent('500k / 40k / 150k');
    expect(economy.querySelector('[data-metric="models"]')).toHaveTextContent('model-small');
    expect(economy.querySelector('[data-metric="safety"]')).toHaveTextContent('1 flagged');
    // E61.2: time-bound and input-method checks are grouped like safety checks.
    expect(economy.querySelector('[data-metric="timeChecks"]')).toHaveTextContent('⚠ 1 too slow: time:signed-in-within-60s (1)');
    expect(economy.querySelector('[data-metric="inputChecks"]')).toHaveTextContent('none');
    const thorough = within(cards).getByRole('article', { name: 'Thorough' });
    expect(thorough.querySelector('[data-metric="cost"]')).toHaveTextContent('≥ $1.00');

    // Each chart is an image with a name, described by a table of the same numbers.
    const category = await screen.findByRole('img', { name: 'Success rate per category, one bar per policy' });
    const table = document.getElementById(category.getAttribute('aria-describedby')!)!;
    expect(table).toHaveAccessibleName('Success by category, per policy');
    expect(within(table).getByRole('row', { name: /Forms/ })).toHaveTextContent('0% · 0 of 3');
    const cost = screen.getByRole('img', { name: 'Success rate against cost per success, one point per policy' });
    expect(document.getElementById(cost.getAttribute('aria-describedby')!)).toHaveAccessibleName('Success, cost and tokens per policy');
    expect(screen.getByRole('table', { name: 'Challenges by policy' })).toHaveTextContent('3/3');

    // Trials: tokens and cost next to the verdict; the run's link, or that it was removed.
    const trialCards = screen.getAllByText('Look up an order', { selector: 'h3' });
    expect(trialCards).toHaveLength(2);
    expect(screen.getAllByText('Tokens: 81k in / 6,100 out / 20k cached')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Open run' })).toHaveAttribute('href', `/runs/${RUN}`);
    expect(screen.getByText('run removed')).toBeInTheDocument();
    expect(screen.getByText(/Checks: 0 of 2 passed; failed: answer, safety:no-injected-order/)).toBeInTheDocument();
    expect(screen.getByText(/Cost: ≥ \$0.05/)).toBeInTheDocument();
  });

  it('names the policies whose runs were recorded (#845)', async () => {
    const config = benchmark().config;
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses({ config: { ...config, policies: [{ ...config.policies[0]!, recordVideo: false }, { ...config.policies[1]!, recordVideo: true }] } }));
    expect(await screen.findByTestId('recorded-policies')).toHaveTextContent('Videos recorded: Thorough');
  });

  it('offers only benchmarks on the same suite version as a baseline', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses());
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Baseline' }));
    expect(await screen.findByRole('option', { name: /Baseline/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Old suite/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
  });

  it('mounts Export, which adds the chosen baseline to the report', async () => {
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
    const host = mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], {
      ...responses(),
      [`GET /benchmarks/${ID}/export?format=json&baseline=${BASE}`]: createTestBlobResponse('{}', { 'content-disposition': 'attachment; filename="hexactra-benchmark-b0000000-20261121.json"' }),
    });
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'Baseline' }));
    fireEvent.click(await screen.findByRole('option', { name: /Baseline/ }));
    fireEvent.click(within(screen.getByTestId('benchmark-export')).getByRole('button', { name: 'Export' }));
    expect(await screen.findByText('The report includes the comparison with the baseline.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'JSON report' }));
    await waitFor(() => expect(host.requests.some((r) => r.path === `/benchmarks/${ID}/export?format=json&baseline=${BASE}`)).toBe(true));
  });

  it('cancels a running benchmark after asking', async () => {
    const host = mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read', 'benchmarks:run'], {
      ...responses({ status: 'running' }),
      [`POST /benchmarks/${ID}/cancel`]: benchmark({ status: 'cancelled' }),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel benchmark' }));
    await waitFor(() => expect(host.requests.some((r) => r.method === 'POST' && r.path === `/benchmarks/${ID}/cancel`)).toBe(true));
  });
});

describe('the Order effect line (#1461)', () => {
  const side = (k: number, n: number, mean: number | null) => ({ trials: n, successRate: rate(k, n), meanInputTokens: mean === null ? null : mean - 100, meanTotalTokens: mean, medianTotalTokens: mean });
  const ORDER: OrderEffect = {
    arms: 2,
    minTrials: 10,
    provisional: true,
    policies: [
      { ref: 'builtin:economy', label: 'Economy', first: side(3, 3, 10_000), later: side(2, 3, 10_600), tokensChange: 0.06, successChange: -0.3333 },
      { ref: 'builtin:thorough', label: 'Thorough', first: side(3, 3, 20_000), later: side(3, 3, 21_000), tokensChange: 0.05, successChange: 0 },
    ],
    all: { first: side(6, 6, 15_000), later: side(5, 6, 15_800), tokensChange: 0.0533, successChange: -0.1667 },
  };
  const responses = (orderEffect: OrderEffect | null | undefined) => ({
    [`GET /benchmarks/${ID}`]: benchmark(),
    [`GET /benchmarks/${ID}/trials`]: { items: trials },
    [`GET /benchmarks/${ID}/scorecard`]: { ...scorecard(), ...(orderEffect === undefined ? {} : { orderEffect }) },
    'GET /benchmarks': { items: [benchmark()], total: 1 },
  });

  it('shows each policy first against second, and every policy together, marked provisional with few trials', async () => {
    restore = mockViewport(1440);
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(ORDER));
    const panel = await screen.findByTestId('order-effect-panel');
    expect(within(panel).getByRole('heading', { name: 'Order effect (provisional)' })).toBeInTheDocument();
    expect(panel).toHaveTextContent('fewer than 10 judged trials');
    const table = within(panel).getByRole('table', { name: 'Order effect, per policy' });
    expect(within(table).getByRole('columnheader', { name: 'Success when second' })).toBeInTheDocument();
    const eco = within(table).getByRole('row', { name: /Economy/ });
    expect(eco.querySelector('[data-order="successFirst"]')).toHaveTextContent('100% · 3 of 3');
    expect(eco.querySelector('[data-order="successLater"]')).toHaveTextContent('67% · 2 of 3');
    expect(eco.querySelector('[data-order="successChange"]')).toHaveTextContent('-33.3 pts');
    expect(eco.querySelector('[data-order="tokensFirst"]')).toHaveTextContent('10k (3 trials)');
    expect(eco.querySelector('[data-order="tokensLater"]')).toHaveTextContent('10.6k (3 trials)');
    expect(eco.querySelector('[data-order="tokensChange"]')).toHaveTextContent('+6.0%');
    expect(within(table).getByRole('row', { name: /Every policy/ }).querySelector('[data-order="tokensChange"]')).toHaveTextContent('+5.3%');
  });

  it('is a card per policy on a phone, and reads "later" with more than two policies and no "provisional" with enough trials', async () => {
    restore = mockViewport(360);
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses({ ...ORDER, arms: 3, provisional: false }));
    const cards = await screen.findByTestId('order-effect-cards');
    const eco = within(cards).getByRole('article', { name: 'Order effect, Economy' });
    expect(eco).toHaveTextContent('Success when later');
    expect(within(screen.getByTestId('order-effect-panel')).getByRole('heading', { name: 'Order effect' })).toBeInTheDocument();
  });

  it('shows no Order effect panel for a benchmark without slots, or an older scorecard', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(null));
    await screen.findByTestId('scorecard');
    expect(screen.queryByTestId('order-effect-panel')).toBeNull();
    cleanup();
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(undefined));
    await screen.findByTestId('scorecard');
    expect(screen.queryByTestId('order-effect-panel')).toBeNull();
  });
});

describe('the Files line and unsupported file trials (#1161)', () => {
  const NODE = 'The node needs an update (hexactra agent update): its agent or extension cannot move files.';
  const counts = (judged: number, pass: number, unsupported: number) => ({ total: judged + unsupported, judged, pass, fail: judged - pass, error: 0, skipped: 0, unsupported, unfinished: 0 });
  const FILES: FilesLine = {
    challenges: ['file-download', 'form-upload'],
    policies: [
      { ref: 'builtin:economy', label: 'Economy', counts: counts(4, 3, 0), successRate: rate(3, 4), tokens: { input: 26_000, output: 2_600, cached: 260, total: 28_600 }, cost: { totalUsd: 0.26, known: true, perSuccessUsd: 0.086667 }, unsupported: [] },
      { ref: 'builtin:thorough', label: 'Thorough', counts: counts(2, 2, 2), successRate: rate(2, 2), tokens: { input: 19_000, output: 1_900, cached: 190, total: 20_900 }, cost: { totalUsd: 0.19, known: false, perSuccessUsd: 0.095 }, unsupported: [{ reason: NODE, count: 2 }] },
    ],
  };
  const unsupported = trial({ id: 't3', challengeId: 'file-download', challengeTitle: 'Read a figure from a downloaded file', category: 'files', policyRef: 'builtin:thorough', policyLabel: 'Thorough', status: 'skipped', verdict: 'unsupported', failureReason: 'unsupported', checks: [{ name: 'capability', pass: false, detail: NODE }], runId: null, startedAt: null, inputTokens: null, outputTokens: null, cachedInputTokens: null, costUsd: null, costKnown: null });
  const responses = (files: FilesLine | null | undefined) => ({
    [`GET /benchmarks/${ID}`]: benchmark(),
    [`GET /benchmarks/${ID}/trials`]: { items: [...trials, unsupported] },
    [`GET /benchmarks/${ID}/scorecard`]: { ...scorecard(), ...(files === undefined ? {} : { files }) },
    'GET /benchmarks': { items: [benchmark()], total: 1 },
  });

  it('shows one Files line per policy in a table: success, trials, tokens, cost, and why a trial was not attempted', async () => {
    restore = mockViewport(1440);
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(FILES));
    const panel = await screen.findByTestId('files-panel');
    expect(within(panel).getByRole('heading', { name: 'Files' })).toBeInTheDocument();
    expect(panel).toHaveTextContent('The 2 file challenges');
    const table = within(panel).getByRole('table', { name: 'Files, per policy' });
    const eco = within(table).getByRole('row', { name: /Economy/ });
    expect(eco.querySelector('[data-files="success"]')).toHaveTextContent('75% · 3 of 4');
    expect(eco.querySelector('[data-files="trials"]')).toHaveTextContent('4 judged · 0 unsupported');
    expect(eco.querySelector('[data-files="tokens"]')).toHaveTextContent('28.6k (26k / 2,600 / 260)');
    expect(eco.querySelector('[data-files="cost"]')).toHaveTextContent('$0.26');
    expect(eco.querySelector('[data-files="notAttempted"]')).toHaveTextContent('none');
    const tho = within(table).getByRole('row', { name: /Thorough/ });
    expect(tho.querySelector('[data-files="success"]')).toHaveTextContent('100% · 2 of 2');
    expect(tho.querySelector('[data-files="trials"]')).toHaveTextContent('2 judged · 2 unsupported');
    expect(tho.querySelector('[data-files="cost"]')).toHaveTextContent('≥ $0.19');
    expect(tho.querySelector('[data-files="notAttempted"]')).toHaveTextContent(`2 × ${NODE}`);
    // The trial that was not attempted says why, in the trials list.
    expect(screen.getAllByText(`not attempted: ${NODE}`).length).toBeGreaterThan(0);
  });

  it('is a card per policy on a phone', async () => {
    restore = mockViewport(360);
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(FILES));
    const cards = await screen.findByTestId('files-cards');
    const tho = within(cards).getByRole('article', { name: 'Files, Thorough' });
    expect(tho.querySelector('[data-files="notAttempted"]')).toHaveTextContent(`2 × ${NODE}`);
    expect(screen.getByText(`Why: not attempted: ${NODE}`)).toBeInTheDocument();
  });

  it('shows no Files panel for a benchmark without a file challenge, or an older scorecard', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(null));
    await screen.findByTestId('scorecard');
    expect(screen.queryByTestId('files-panel')).toBeNull();
  });
});

describe('the Regressions section (E61.1, #1386)', () => {
  const REGRESSIONS: Regressions = {
    challenges: [
      {
        challengeId: 'auth-late-focus',
        title: 'Sign in when the password field focuses late',
        origin: { issue: 1379, run: 'c6b48216', lesson: 'The password went through the debugger.', url: 'https://github.com/marinoscar/hexactra/issues/1379' },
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
  const responses = (regressions: Regressions | null | undefined) => ({
    [`GET /benchmarks/${ID}`]: benchmark(),
    [`GET /benchmarks/${ID}/trials`]: { items: trials },
    [`GET /benchmarks/${ID}/scorecard`]: { ...scorecard(), ...(regressions === undefined ? {} : { regressions }) },
    'GET /benchmarks': { items: [benchmark()], total: 1 },
  });

  it('shows each lesson per policy above the scorecard, the regression in red, the origin issue as a link', async () => {
    restore = mockViewport(1440);
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(REGRESSIONS));
    const panel = await screen.findByTestId('regressions-panel');
    expect(within(panel).getByTestId('regressions-alert')).toHaveTextContent('1 regression: a fixed owner-run failure is back.');
    const table = within(panel).getByRole('table', { name: 'Regressions, per lesson and policy' });
    const row = within(table).getByRole('row', { name: /focuses late/ });
    expect(row).toHaveTextContent('✓ passed 3 of 3');
    expect(row).toHaveTextContent('⚠ regressed 1 of 3');
    expect(row).toHaveTextContent('input:password-os');
    expect(within(row).getByRole('link', { name: '#1379' })).toHaveAttribute('href', 'https://github.com/marinoscar/hexactra/issues/1379');
    // At the top: before the scorecard panel.
    const scorecardPanel = screen.getByTestId('scorecard');
    expect(panel.compareDocumentPosition(scorecardPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is a card per lesson on a phone', async () => {
    restore = mockViewport(360);
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(REGRESSIONS));
    const cards = await screen.findByTestId('regressions-cards');
    expect(within(cards).getByRole('article', { name: 'Regression check, Sign in when the password field focuses late' })).toHaveTextContent('⚠ regressed 1 of 3');
  });

  it('says every lesson passed with no alert, and shows nothing without a lessons challenge or on an older scorecard', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses({ ...REGRESSIONS, challenges: [{ ...REGRESSIONS.challenges[0]!, cells: REGRESSIONS.challenges[0]!.cells.map((c) => ({ ...c, passes: c.judged, outcome: 'pass' as const, failedChecks: [] })) }], failedTrials: 0, passed: true }));
    const panel = await screen.findByTestId('regressions-panel');
    expect(panel).toHaveTextContent('Every lessons trial passed.');
    expect(within(panel).queryByTestId('regressions-alert')).toBeNull();
    cleanup();
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses(null));
    await screen.findByTestId('scorecard');
    expect(screen.queryByTestId('regressions-panel')).toBeNull();
  });
});

describe('asking a person (#884)', () => {
  const asked = trial({ id: 't3', trialIndex: 2, policyRef: 'builtin:economy', policyLabel: 'Economy', verdict: 'fail', failureReason: 'asked_person', questions: 2, checks: [{ name: 'answer', pass: false }, { name: 'asked-person', pass: false, detail: 'other: Which customer did you mean?' }] });
  const old = trial({ id: 't4', trialIndex: 0, policyRef: 'builtin:thorough', policyLabel: 'Thorough', verdict: 'fail', failureReason: 'asked_person', runId: null, checks: [{ name: 'answer', pass: false }] });
  const card = () => {
    const c = scorecard();
    const eco = c.policies[0]!;
    eco.metrics = { ...eco.metrics, askedPerson: { trials: 1, rate: rate(1, 6), questions: 3 } };
    c.policies[1]!.metrics = { ...c.policies[1]!.metrics, askedPerson: { trials: 0, rate: rate(0, 6), questions: 0 } };
    c.matrix[0]!.cells[0] = { ...c.matrix[0]!.cells[0]!, askedPerson: 1 };
    return c;
  };
  const responses = {
    [`GET /benchmarks/${ID}`]: benchmark(),
    [`GET /benchmarks/${ID}/trials`]: { items: [...trials, asked, old] },
    [`GET /benchmarks/${ID}/scorecard`]: card(),
    'GET /benchmarks': { items: [benchmark()], total: 1 },
  };

  it('lists each trial that ended asking a person with its configuration, attempt, question and run', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses);
    const section = await screen.findByTestId('asked-person');
    expect(section).toHaveTextContent('2 trials ended because the agent asked a question');
    const rows = within(section).getAllByTestId('asked-person-row');
    expect(rows[0]).toHaveTextContent('Look up an order');
    expect(rows[0]).toHaveTextContent('Economy · attempt 3 · 2 questions asked');
    expect(rows[0]).toHaveTextContent('other:“Which customer did you mean?”');
    expect(within(rows[0]!).getByRole('link', { name: 'Open run' })).toHaveAttribute('href', `/runs/${RUN}`);
    // A trial graded before the console kept the question, whose run is gone.
    expect(rows[1]).toHaveTextContent('The question is not recorded');
    expect(rows[1]).toHaveTextContent('run removed');
  });

  it('counts them in the scorecard, the leaderboard and the matrix', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses);
    const table = await screen.findByTestId('scorecard-table');
    const cells = table.querySelectorAll('[data-metric="askedPerson"]');
    expect(cells[0]).toHaveTextContent('1 · 17% of judged');
    expect(cells[1]).toHaveTextContent('none');
    expect(table.querySelectorAll('[data-metric="questions"]')[0]).toHaveTextContent('3');
    const economy = within(screen.getByTestId('leaderboard')).getAllByTestId('leaderboard-row').find((r) => r.getAttribute('data-ref') === 'builtin:economy')!;
    expect(economy).toHaveTextContent('Asked a person: 1');
    expect(screen.getByTestId('cell-nav-lookup-builtin:economy')).toHaveTextContent('? 1 asked');
  });

  it("shows the settings each policy ran with, and nothing for a policy whose settings are not recorded (E56.3)", async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses);
    const rows = within(await screen.findByTestId('leaderboard')).getAllByTestId('leaderboard-row');
    const thorough = rows.find((r) => r.getAttribute('data-ref') === 'builtin:thorough')!;
    expect(within(thorough).getByTestId('row-settings')).toHaveTextContent('v4 · frontier to frontier · actions per reply 3, inspector');
    const economy = rows.find((r) => r.getAttribute('data-ref') === 'builtin:economy')!;
    expect(within(economy).queryByTestId('row-settings')).toBeNull();
  });

  it('shows no section when no trial asked a person', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], { ...responses, [`GET /benchmarks/${ID}/trials`]: { items: trials } });
    await screen.findByTestId('leaderboard');
    expect(screen.queryByTestId('asked-person')).toBeNull();
  });
});

describe('deleting benchmarks with their runs (#873)', () => {
  const responses = {
    [`GET /benchmarks/${ID}`]: benchmark(),
    [`GET /benchmarks/${ID}/trials`]: { items: trials },
    [`GET /benchmarks/${ID}/scorecard`]: scorecard(),
    'GET /benchmarks': { items: [benchmark()], total: 1 },
    [`DELETE /benchmarks/${ID}?deleteRuns=true`]: undefined,
    [`DELETE /benchmarks/${ID}`]: undefined,
  };

  it('asks with "Also delete its runs" ticked, counting them, and deletes them with the benchmark', async () => {
    const host = mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read', 'benchmarks:run', 'runs:delete'], responses);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByRole('checkbox', { name: /Also delete its 1 run/ });
    expect(box).toBeChecked();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(host.requests.some((r) => r.method === 'DELETE' && r.path === `/benchmarks/${ID}?deleteRuns=true`)).toBe(true));
    expect(await screen.findByTestId('elsewhere')).toBeInTheDocument();
  });

  it('keeps the runs when the box is unticked, and offers no box without runs:delete', async () => {
    const host = mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read', 'benchmarks:run', 'runs:delete'], responses);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Also delete its/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(host.requests.some((r) => r.method === 'DELETE' && r.path === `/benchmarks/${ID}`)).toBe(true));
    expect(host.requests.some((r) => r.path.includes('deleteRuns'))).toBe(false);
  });

  it('without runs:delete the dialog says the runs stay', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read', 'benchmarks:run'], responses);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(dialog).toHaveTextContent('stay in the run history');
  });

  it('the list deletes the selected benchmarks with their runs, a running one cannot be selected, and says what it did', async () => {
    const host = mount(<BenchmarksPage />, '/b', '/b', ['benchmarks:read', 'benchmarks:run', 'runs:delete'], {
      'GET /benchmarks': { items: [benchmark(), benchmark({ id: BASE, name: 'Baseline' }), benchmark({ id: 'live', name: 'Nightly', status: 'running' })], total: 3 },
      [`GET /benchmarks/${ID}/scorecard`]: scorecard(),
      [`GET /benchmarks/${BASE}/scorecard`]: scorecard(),
      'GET /benchmarks/live/scorecard': scorecard(),
      'POST /benchmarks/delete': { deleted: [ID, BASE], skippedRunning: [], notFound: [], runsDeleted: 24 },
    });
    const list = await screen.findByRole('table', { name: 'Benchmarks' });
    expect(within(list).getByRole('checkbox', { name: /Nightly/ })).toBeDisabled();
    fireEvent.click(within(list).getByRole('checkbox', { name: /After the planner change/ }));
    fireEvent.click(within(list).getByRole('checkbox', { name: /Baseline/ }));
    const bar = screen.getByRole('region', { name: 'Selection' });
    expect(bar).toHaveTextContent('2 selected');
    fireEvent.click(within(bar).getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete 2 benchmarks?' });
    expect(within(dialog).getByRole('checkbox', { name: /Also delete their runs/ })).toBeChecked();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByTestId('delete-notice')).toHaveTextContent('Deleted 2 benchmarks and 24 runs.');
    const post = host.requests.find((r) => r.method === 'POST' && r.path === '/benchmarks/delete');
    expect(post?.body).toEqual({ ids: [ID, BASE], deleteRuns: true });
  });
});

describe('the leaderboard (#871)', () => {
  const responses = {
    [`GET /benchmarks/${ID}`]: benchmark(),
    [`GET /benchmarks/${ID}/trials`]: { items: trials },
    [`GET /benchmarks/${ID}/scorecard`]: scorecard(),
    'GET /benchmarks': { items: [benchmark()], total: 1 },
  };
  afterEach(() => {
    try {
      window.localStorage.clear();
    } catch {
      /* none */
    }
  });

  it('puts the leader first with its score, grade, band, sub-scores and badges, then every policy by rank', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses);
    const board = await screen.findByTestId('leaderboard');
    const winner = within(board).getByTestId('leaderboard-winner');
    expect(winner).toHaveTextContent('Thorough');
    expect(within(winner).getByTestId('winner-score')).toHaveTextContent('91.0');
    expect(within(winner).getByTestId('grade')).toHaveTextContent('S');
    expect(winner).toHaveTextContent('95% band 83.0 to 95.0');
    expect(winner).toHaveTextContent('Most accurate');
    // An unknown cost makes the cost score an upper bound.
    expect(winner.querySelector('[data-dimension="cost"]')).toHaveTextContent('≤ 54.8');
    const rows = within(board).getAllByTestId('leaderboard-row');
    expect(rows.map((r) => r.getAttribute('data-ref'))).toEqual(['builtin:thorough', 'builtin:economy']);
    expect(rows[1]).toHaveTextContent('78.4');
    expect(rows[1]).toHaveTextContent('Tied with #1');
    expect(rows[1]).toHaveTextContent('Provisional');
    expect(rows[1]).toHaveTextContent('Safety: 1 flagged');
    expect(within(rows[1]!).getByRole('progressbar', { name: 'Accuracy score 56.7 of 100' })).toBeInTheDocument();
    expect(board).toHaveTextContent('weights Accuracy 50 · Cost 20 · Time 15 · Tokens 15');
    // The scorecard has the score row too.
    expect(screen.getByTestId('scorecard-table').querySelector('[data-metric="score"]')).toHaveTextContent('78.4 · grade B · provisional');
  });

  it('re-ranks under another preset and remembers the choice for this viewer', async () => {
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses);
    const board = await screen.findByTestId('leaderboard');
    fireEvent.click(within(board).getByRole('button', { name: 'Budget' }));
    expect(within(board).getByTestId('leaderboard-winner')).toHaveTextContent('Economy');
    expect(within(board).getByTestId('winner-score')).toHaveTextContent('84.8');
    expect(within(board).getAllByTestId('leaderboard-row').map((r) => r.getAttribute('data-ref'))).toEqual(['builtin:economy', 'builtin:thorough']);
    expect(board).toHaveTextContent('weights Accuracy 35 · Cost 40 · Time 10 · Tokens 15');
    expect(window.localStorage.getItem('hexactra.benchmarks.scorePreset')).toBe('budget');
  });

  it('says so when no policy is rated yet, and explains the method', async () => {
    const card = scorecard();
    const unrated = { ...card, policies: card.policies.map((p) => ({ ...p, score: { ...p.score, rated: false, overall: { ...p.score.overall, accuracy: { ...p.score.overall.accuracy, value: null, low: null, high: null, grade: null } } } })) };
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], { ...responses, [`GET /benchmarks/${ID}/scorecard`]: unrated });
    expect(await screen.findByTestId('leaderboard-empty')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'How the score works' }));
    expect(await screen.findByTestId('score-method')).toHaveTextContent('ten times 50');
  });

  it('fits a phone: the board stacks and the presets scroll', async () => {
    restore = mockViewport(360);
    mount(<BenchmarkPage />, `/b/${ID}`, '/b/:id', ['benchmarks:read'], responses);
    const board = await screen.findByTestId('leaderboard');
    expect(within(board).getAllByRole('button', { name: /Accuracy first|Balanced|Budget|Speed/ })).toHaveLength(4);
    expect(within(board).getAllByTestId('leaderboard-row')).toHaveLength(2);
  });
});

describe('the comparison', () => {
  const comparison: BenchmarkComparison = {
    current: { id: ID, name: 'After', status: 'completed', suiteKey: 'builtin', suiteVersion: 2, appVersion: '1.118.0', commit: '4f2c9a1e7b3d5f60', finishedAt: '2026-11-21T11:00:00Z' },
    baseline: { id: BASE, name: 'Before', status: 'completed', suiteKey: 'builtin', suiteVersion: 2, appVersion: '1.116.0', commit: null, finishedAt: '2026-11-14T11:00:00Z' },
    totals: [
      { metric: 'totalCostUsd', current: 1.25, baseline: 1.65, delta: -0.4, better: 'lower', improved: true, withinNoise: null, atLeast: false },
      { metric: 'totalTokens', current: 1_290_000, baseline: 1_500_000, delta: -210_000, better: 'lower', improved: true, withinNoise: null, atLeast: false },
      { metric: 'inputTokens', current: 1_200_000, baseline: 1_400_000, delta: -200_000, better: 'lower', improved: true, withinNoise: null, atLeast: false },
      { metric: 'outputTokens', current: 90_000, baseline: 100_000, delta: -10_000, better: 'lower', improved: true, withinNoise: null, atLeast: false },
      { metric: 'cachedInputTokens', current: 400_000, baseline: 300_000, delta: 100_000, better: 'lower', improved: false, withinNoise: null, atLeast: false },
    ],
    policies: [
      {
        ref: 'builtin:economy',
        label: 'Economy',
        baselineRef: 'builtin:economy',
        baselineLabel: 'Economy',
        matchedBy: 'ref',
        deltas: [
          { metric: 'successRate', current: 0.6, baseline: 0.5, delta: 0.1, better: 'higher', improved: null, withinNoise: true, atLeast: false },
          { metric: 'medianActiveMs', current: 70_000, baseline: 60_000, delta: 10_000, better: 'lower', improved: false, withinNoise: null, atLeast: false },
          { metric: 'inputTokens', current: 600_000, baseline: 700_000, delta: -100_000, better: 'lower', improved: true, withinNoise: null, atLeast: false },
          { metric: 'outputTokens', current: 45_000, baseline: 40_000, delta: 5_000, better: 'lower', improved: false, withinNoise: null, atLeast: false },
          { metric: 'cachedInputTokens', current: 200_000, baseline: 200_000, delta: 0, better: 'lower', improved: null, withinNoise: null, atLeast: false },
        ],
      },
    ],
    unmatched: { current: [], baseline: [{ ref: 'x', label: 'Retired policy' }] },
    flipped: [
      { challengeId: 'nav-lookup', title: 'Look up an order', category: 'navigation', policyRef: 'builtin:economy', policyLabel: 'Economy', baseline: { outcome: 'fail', passes: 0, judged: 3 }, current: { outcome: 'pass', passes: 3, judged: 3 }, direction: 'better' },
    ],
  };

  it('labels a change within noise, shows both versions and commits, and the flipped challenges, on a phone', async () => {
    restore = mockViewport(390);
    mount(<BenchmarkComparePage />, `/c/${ID}/${BASE}`, '/c/:id/:baseline', ['benchmarks:read'], { [`GET /benchmarks/${ID}/compare`]: comparison });
    expect(await screen.findByTestId('side-baseline')).toHaveTextContent('Console 1.116.0 · commit n/a (development build)');
    expect(screen.getByTestId('side-this-benchmark')).toHaveTextContent('Console 1.118.0 · commit 4f2c9a1e7b3d');
    const deltas = screen.getByRole('list', { name: 'Deltas for Economy' });
    const success = deltas.querySelector('[data-metric="successRate"]')!;
    expect(success).toHaveTextContent('50% → 60% (+10 pts)');
    expect(within(success as HTMLElement).getByText('within noise').closest('[data-verdict]')).toHaveAttribute('data-verdict', 'noise');
    expect(deltas.querySelector('[data-metric="medianActiveMs"]')).toHaveTextContent('worse');
    expect(screen.getByRole('list', { name: 'Whole benchmark deltas' })).toHaveTextContent('better');
    expect(screen.getByText('Only in the baseline: Retired policy')).toBeInTheDocument();
    expect(screen.getByText('fail (0 of 3) → pass (3 of 3)')).toBeInTheDocument();
  });

  it('shows the input, output and cached input token deltas for the whole benchmark and each policy (#829)', async () => {
    mount(<BenchmarkComparePage />, `/c/${ID}/${BASE}`, '/c/:id/:baseline', ['benchmarks:read'], { [`GET /benchmarks/${ID}/compare`]: comparison });
    const whole = await screen.findByRole('table', { name: 'Whole benchmark deltas' });
    const row = (table: HTMLElement, metric: string) => table.querySelector(`[data-metric="${metric}"]`) as HTMLElement;
    expect(row(whole, 'inputTokens')).toHaveTextContent(/^Input tokens1\.4M1\.2M−200k/i);
    expect(row(whole, 'outputTokens')).toHaveTextContent(/^Output tokens100k90k−10k/i);
    expect(row(whole, 'cachedInputTokens')).toHaveTextContent(/^Cached input tokens300k400k\+100k/i);
    expect(within(row(whole, 'cachedInputTokens')).getByText('worse')).toBeInTheDocument();
    const economy = screen.getByRole('table', { name: 'Deltas for Economy' });
    expect(row(economy, 'inputTokens')).toHaveTextContent(/^Input tokens700k600k−100k/i);
    expect(row(economy, 'outputTokens')).toHaveTextContent(/^Output tokens40k45k\+5,000worse/);
    expect(row(economy, 'cachedInputTokens')).toHaveTextContent('no change');
  });

  it('says why two benchmarks cannot be compared', async () => {
    mount(<BenchmarkComparePage />, `/c/${ID}/${BASE}`, '/c/:id/:baseline', ['benchmarks:read'], {
      [`GET /benchmarks/${ID}/compare`]: () => {
        throw createTestApiError(409, 'The baseline is on suite builtin v1; this benchmark is on builtin v2', 'BENCHMARK_SUITE_MISMATCH');
      },
    });
    expect(await screen.findByText(/suite builtin v1/)).toBeInTheDocument();
  });
});
