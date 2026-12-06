// `hexactra deploy update --lessons` (E61.8, #1393): the lessons pack after a deploy, against a fake console.
import { createCli } from '@marinoscar/platform-cli';
import { ApiClient } from '@marinoscar/platform-cli/api-client';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { APP_CLI_OPTIONS } from './app.js';
import { setConsoleApiFactory } from './console-api.js';
import { LESSONS_OFFER, lessonsLine, pickNode, pickPolicy, runLessonsAfterDeploy, takeLessonsFlag } from './deploy-lessons.js';
import { fakeApi } from './fake-api.test-support.js';
import type { FleetHost } from './fleet.js';
import { consoleApi } from './console-api.js';

const host = (over: Partial<FleetHost> = {}): FleetHost => ({
  id: 'host-1',
  name: 'home-node',
  version: '0.9.0',
  online: true,
  browserConnected: true,
  onDemand: false,
  draining: false,
  viewerUrl: null,
  mode: 'unattended',
  desktop: true,
  profiles: [],
  node: { level: 12, build: 'b', requiredLevel: 12, latestLevel: 12, autoUpdate: 'on', lastResult: 'current', lastAt: null, updating: false, status: 'current' },
  lastSeen: '2026-12-06T10:00:00Z',
  ...over,
});
const suite = {
  key: 'core',
  version: 8,
  categories: [{ id: 'lessons', label: 'Lessons from real runs' }],
  challenges: [
    { id: 'auth-late-focus', category: 'lessons' },
    { id: 'auth-remember-device', category: 'lessons' },
    { id: 'nav-menu', category: 'navigation' },
  ],
};
const policies = [
  { id: 'p-economy', name: 'Economy', isDefault: false },
  { id: 'p-mine', name: 'My everyday', isDefault: true },
];
const cell = (passes: number, judged: number, failedChecks: string[] = []) => ({ policyRef: 'p-mine', passes, judged, outcome: (passes === judged ? 'pass' : 'fail') as 'pass' | 'fail', failedChecks });
const scorecard = (rows: { id: string; issue: number; cell: ReturnType<typeof cell> }[]) => ({
  benchmarkId: 'bench-1234567890',
  totals: { costUsd: 0.4213, costKnown: true, inputTokens: 120_000, outputTokens: 8_000, cachedInputTokens: 40_000, totalTokens: 128_000, modelCalls: 30, counts: {} },
  policies: [{ ref: 'p-mine', label: 'My everyday' }],
  regressions: {
    challenges: rows.map((r) => ({ challengeId: r.id, title: r.id, origin: { issue: r.issue, lesson: '…', url: `https://github.com/x/y/issues/${r.issue}` }, cells: [r.cell] })),
    failedTrials: rows.filter((r) => r.cell.passes < r.cell.judged).length,
    judged: rows.length,
    passed: rows.every((r) => r.cell.judged > 0 && r.cell.passes === r.cell.judged),
  },
});

function run(routes: Record<string, unknown>) {
  const calls = fakeApi(routes);
  const lines: string[] = [];
  return { calls, lines, go: () => runLessonsAfterDeploy({ api: consoleApi(), webUrl: 'https://console.example.test', pollMs: 1, log: (l) => lines.push(l) }) };
}

beforeAll(() => {
  resetCliForTests();
  createCli(APP_CLI_OPTIONS);
});
afterAll(() => resetCliForTests());
afterEach(() => setConsoleApiFactory(null));

describe('the --lessons flag of deploy update', () => {
  it('is taken off `deploy update` only', () => {
    expect(takeLessonsFlag(['deploy', 'update', '--lessons', '--yes'])).toEqual({ argv: ['deploy', 'update', '--yes'], lessons: true, deployUpdate: true });
    expect(takeLessonsFlag(['deploy', 'update'])).toEqual({ argv: ['deploy', 'update'], lessons: false, deployUpdate: true });
    // Another command keeps its line: its own parser answers an unknown flag, as before.
    expect(takeLessonsFlag(['deploy', 'install', '--lessons'])).toEqual({ argv: ['deploy', 'install', '--lessons'], lessons: false, deployUpdate: false });
    expect(takeLessonsFlag(['benchmarks', 'run', '--lessons'])).toMatchObject({ argv: ['benchmarks', 'run', '--lessons'], lessons: false });
  });

  it('offers the lessons in one line when it is not given', () => {
    expect(LESSONS_OFFER).toBe('Lessons: not run. Check that no fixed owner-run failure came back: hexactra deploy update --lessons next time, or hexactra benchmarks run --category lessons --policy <default> --wait');
  });
});

describe('hexactra deploy update --lessons', () => {
  it('runs the lessons on the node under the default policy and prints "Lessons: 2/2 passed", the cost and the scorecard', async () => {
    const r = run({
      'GET /fleet/hosts': [host({ id: 'attended', name: 'laptop', mode: 'attended' }), host()],
      'GET /agent-policies': policies,
      'GET /benchmarks/suite': suite,
      'POST /benchmarks': { id: 'bench-1234567890', status: 'queued' },
      'GET /benchmarks/bench-1234567890': { id: 'bench-1234567890', status: 'completed' },
      'GET /benchmarks/bench-1234567890/scorecard': scorecard([
        { id: 'auth-late-focus', issue: 1379, cell: cell(1, 1) },
        { id: 'auth-remember-device', issue: 1383, cell: cell(1, 1) },
      ]),
    });
    await expect(r.go()).resolves.toBe('passed');
    expect(r.calls.find((c) => c.method === 'POST')!.body).toEqual({ name: 'Lessons after deploy', policies: [{ ref: 'p-mine' }], challengeIds: ['auth-late-focus', 'auth-remember-device'], trials: 1, hostId: 'host-1' });
    expect(r.lines).toEqual([
      'Lessons: running 2 on home-node under My everyday…',
      'Lessons: 2/2 passed',
      "  cost: $0.42 estimated from the run's tokens (in 120,000 / out 8,000 / cached 40,000)",
      '  scorecard: https://console.example.test/admin/settings/benchmarks/bench-1234567890',
    ]);
  });

  it('names the lesson that regressed, its failed check and its issue', async () => {
    const r = run({
      'GET /fleet/hosts': [host()],
      'GET /agent-policies': [],
      'GET /benchmarks/suite': suite,
      'POST /benchmarks': { id: 'bench-1234567890', status: 'running' },
      'GET /benchmarks/bench-1234567890': { id: 'bench-1234567890', status: 'completed' },
      'GET /benchmarks/bench-1234567890/scorecard': scorecard([
        { id: 'auth-late-focus', issue: 1379, cell: cell(1, 1) },
        { id: 'auth-remember-device', issue: 1383, cell: cell(0, 1, ['remember-ticked-at-submit']) },
      ]),
    });
    await expect(r.go()).resolves.toBe('regressed');
    // No default of the owner's: the built-in balanced policy.
    expect(r.calls.find((c) => c.method === 'POST')!.body).toMatchObject({ policies: [{ ref: 'builtin:balanced' }] });
    expect(r.lines[1]).toBe('Lessons: 1/2 — auth-remember-device failed (remember-ticked-at-submit; #1383)');
  });

  it('skips, and never starts a benchmark, when no node is online', async () => {
    const r = run({ 'GET /fleet/hosts': [host({ online: false }), host({ id: 'h2', draining: true })], 'GET /agent-policies': policies, 'GET /benchmarks/suite': suite });
    await expect(r.go()).resolves.toBe('skipped');
    expect(r.lines).toEqual(['Lessons: skipped — no node online']);
    expect(r.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('says "node update pending" when the node is older than this console needs', async () => {
    const old = host({ node: { ...host().node!, level: 10, status: 'outdated' } });
    const r = run({ 'GET /fleet/hosts': [old], 'GET /agent-policies': policies, 'GET /benchmarks/suite': suite });
    await expect(r.go()).resolves.toBe('skipped');
    expect(r.lines).toEqual(['Lessons: skipped — node update pending (home-node: older than this console needs; hexactra agent update)']);
    expect(r.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('never throws: a refused request is a skipped line', async () => {
    const calls = fakeApi({ 'GET /agent-policies': policies, 'GET /benchmarks/suite': suite }, { 'GET /fleet/hosts': { status: 403, body: { message: 'Forbidden' } } });
    const lines: string[] = [];
    await expect(runLessonsAfterDeploy({ api: consoleApi(), webUrl: null, pollMs: 1, log: (l) => lines.push(l) })).resolves.toBe('skipped');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Lessons: skipped — /);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    // The console unreachable: the same.
    const offline = new ApiClient({ baseUrl: 'http://console.example.test/api', token: 'pat', fetch: (async () => { throw new Error('offline'); }) as never });
    const more: string[] = [];
    await expect(runLessonsAfterDeploy({ api: offline, webUrl: null, pollMs: 1, log: (l) => more.push(l) })).resolves.toBe('skipped');
    expect(more[0]).toMatch(/^Lessons: skipped — /);
  });
});

describe('the line', () => {
  it('counts a lesson never judged as not passed', () => {
    expect(lessonsLine(scorecard([{ id: 'auth-late-focus', issue: 1379, cell: cell(0, 0) }]))).toBe('Lessons: 0/1 — auth-late-focus not judged (#1379)');
    expect(lessonsLine({ regressions: null })).toBe('Lessons: no lessons challenge was judged');
  });

  it('prefers a node that types with its own keyboard, and the owner\'s default policy', () => {
    expect(pickNode([host({ id: 'a', mode: 'attended' }), host({ id: 'u' })])).toMatchObject({ host: { id: 'u' } });
    expect(pickNode([host({ id: 'a', mode: 'attended' })])).toMatchObject({ host: { id: 'a' } });
    expect(pickPolicy(policies as never)).toEqual({ ref: 'p-mine', name: 'My everyday' });
  });
});
