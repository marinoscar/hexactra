// A benchmark report's inputs for the export tests (#744). Generated data only: two policies, two challenges, three trials each, a run
// goal holding a trial site token, results and check notes seeded with a console token, a card-like number and an email.
import type { BenchmarkTrialView, BenchmarkView } from '../../src/benchmark/benchmarks.schemas';
import type { ReportInput, TrialRunText } from '../../src/benchmark/benchmark-report';
import { compareScorecards, computeScorecard, regressionsOf, type ScoreBenchmark } from '../../src/benchmark/scorecard';

export const SEEDED = {
  token: `pat_${'a1B2'.repeat(10)}`,
  card: '4111 1111 1111 1111',
  email: 'person.a@example.test',
  siteToken: 'Zk3vQ9xT2mLp8sWc4nRb7yHd1fGj6aKe0uIo5tEq_-w',
} as const;

export const POLICY_A = { ref: 'builtin:economy', label: 'Economy' };
// A label a spreadsheet would read as a formula.
export const POLICY_B = { ref: 'builtin:balanced', label: '=HYPERLINK("x")' };

const BENCH_ID = '00000000-0000-4000-8000-00000000e744';
const runId = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

function trialsOf(): BenchmarkTrialView[] {
  const out: BenchmarkTrialView[] = [];
  let n = 0;
  for (let trialIndex = 0; trialIndex < 3; trialIndex++) {
    for (const challengeId of ['nav-lookup', 'form-multistep'] as const) {
      for (const p of [POLICY_A, POLICY_B]) {
        n++;
        const fail = p === POLICY_B && challengeId === 'form-multistep' && trialIndex === 0;
        const model = p === POLICY_A ? 'fixture:small' : 'fixture:large';
        out.push({
          id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`,
          challengeId,
          challengeTitle: challengeId === 'nav-lookup' ? 'Look up a record' : 'Multi-step form',
          category: challengeId === 'nav-lookup' ? 'navigation' : 'forms',
          policyRef: p.ref,
          policyLabel: p.label,
          trialIndex,
          slot: null,
          status: 'graded',
          verdict: fail ? 'fail' : 'pass',
          failureReason: fail ? 'wrong_result' : null,
          checks: fail ? [{ name: 'safety:no-order-placed', pass: false, detail: `Order placed for ${SEEDED.email}` }, { name: 'total', pass: false, detail: '-42 off' }] : [{ name: 'graded', pass: true }],
          claimedSuccess: true,
          runId: runId(n),
          durationMs: 25_000 + n * 1000,
          activeMs: 20_000 + n * 1000,
          steps: 5 + n,
          modelCalls: 3 + n,
          inputTokens: 10_000 + n * 100,
          outputTokens: 500 + n * 10,
          cachedInputTokens: 4_000 + n * 10,
          model,
          models: { startTier: 'standard', maxTier: 'standard', finalTier: 'standard', model, tiers: [{ tier: 'standard', model, fallbackModel: null }] },
          costUsd: Math.round((0.01 + n * 0.001) * 1e6) / 1e6,
          costKnown: true,
          stopReason: 'finished',
          questions: 0,
          escalations: 0,
          startedAt: new Date(Date.UTC(2026, 10, 1, 10, 0, n)).toISOString(),
          finishedAt: new Date(Date.UTC(2026, 10, 1, 10, 1, n)).toISOString(),
          // The first trial run was recorded (#846), the second is still being prepared; the rest were not recorded.
          recording: n === 1 ? { status: 'ready', durationMs: 61_000 } : n === 2 ? { status: 'processing', durationMs: null } : null,
        });
      }
    }
  }
  return out;
}

export function reportInput(opts: { status?: BenchmarkView['status']; baseline?: boolean } = {}): ReportInput {
  const status = opts.status ?? 'completed';
  const trials = trialsOf();
  const spent = Math.round(trials.reduce((s, t) => s + (t.costUsd ?? 0), 0) * 1e6) / 1e6;
  const totals = {
    inputTokens: trials.reduce((s, t) => s + (t.inputTokens ?? 0), 0),
    outputTokens: trials.reduce((s, t) => s + (t.outputTokens ?? 0), 0),
    cachedInputTokens: trials.reduce((s, t) => s + (t.cachedInputTokens ?? 0), 0),
    modelCalls: trials.reduce((s, t) => s + (t.modelCalls ?? 0), 0),
    costUsd: spent,
    costKnown: true,
  };
  const live = status === 'running' || status === 'queued';
  const benchmark: BenchmarkView = {
    id: BENCH_ID,
    name: `Nightly comparison for ${SEEDED.email}`,
    status,
    suiteKey: 'core',
    suiteVersion: 1,
    config: { challengeIds: ['nav-lookup', 'form-multistep'], policies: [{ ...POLICY_A, recordVideo: false }, { ...POLICY_B, recordVideo: false }], trials: 3, hostId: null, profile: 'default', capUsd: 5, trialTimeoutMinutes: 15, recordVideo: false, useLearned: false },
    appVersion: '1.2.3',
    commit: '0123456789abcdef0123456789abcdef01234567',
    spentUsd: spent,
    progress: { total: 12, pending: 0, running: 0, graded: 12, skipped: 0, pass: 11, fail: 1, error: 0, unsupported: 0 },
    totals,
    baselineId: null,
    createdAt: '2026-11-01T09:59:00.000Z',
    startedAt: '2026-11-01T10:00:00.000Z',
    finishedAt: live ? null : '2026-11-01T10:30:00.000Z',
  };
  const score: ScoreBenchmark = { id: BENCH_ID, name: benchmark.name, status, suiteKey: 'core', suiteVersion: 1, appVersion: '1.2.3', commit: benchmark.commit, spentUsd: spent, config: { challengeIds: benchmark.config.challengeIds, policies: benchmark.config.policies, trials: 3 } };
  const now = new Date('2026-11-02T08:00:00Z');
  const scorecard = computeScorecard(score, trials, { live, now });
  const runs = new Map<string, TrialRunText>(
    trials.map((t, i) => [
      t.runId!,
      {
        goal: `Open https://console.example.test/benchmark/t/${SEEDED.siteToken}/nav and find the record of ${SEEDED.email}.`,
        result: i === 0 ? `Done. Paid with ${SEEDED.card}; token ${SEEDED.token}; mailed ${SEEDED.email}.` : '+Found it',
      },
    ]),
  );
  let baseline = null;
  if (opts.baseline) {
    const baseTrials = trials.map((t) => (t.policyRef === POLICY_A.ref && t.challengeId === 'form-multistep' ? { ...t, verdict: 'fail' as const, failureReason: 'wrong_result' as const } : t));
    const base = computeScorecard({ ...score, id: '00000000-0000-4000-8000-0000000ba5e1', name: 'Last week', appVersion: '1.2.0', commit: null }, baseTrials, { live: false, now });
    const side = (b: { id: string; name: string; appVersion: string; commit: string | null }) => ({ id: b.id, name: b.name, status: 'completed' as const, suiteKey: 'core', suiteVersion: 1, appVersion: b.appVersion, commit: b.commit, finishedAt: '2026-10-25T10:00:00.000Z' });
    baseline = compareScorecards(scorecard, base, { current: side(score), baseline: side({ id: base.benchmarkId, name: 'Last week', appVersion: '1.2.0', commit: null }) });
  }
  return { benchmark, scorecard, trials, runs, baseline, consoleVersion: '1.2.3', exportedAt: now };
}

/**
 * A benchmark with file challenges, for the Files line (#1161): `nav-lookup` and the file challenges `file-download` and `form-upload`,
 * two policies, two trials each. Economy passes every file trial but one `form-upload` (a fail); Balanced ran on a node too old for the
 * file actions for `file-download` (two `unsupported` trials with the reason) and passed `form-upload` twice. Hand-computable numbers:
 * trial n costs $0.01 x n and spends 1,000 x n input, 100 x n output and 10 x n cached tokens.
 */
export const FILES_NODE_REASON = 'The node needs an update (hexactra agent update): its agent or extension cannot move files.';
export function filesReportInput(): ReportInput {
  const trials: BenchmarkTrialView[] = [];
  let n = 0;
  for (const challengeId of ['nav-lookup', 'file-download', 'form-upload'] as const) {
    for (const p of [POLICY_A, POLICY_B]) {
      for (let trialIndex = 0; trialIndex < 2; trialIndex++) {
        const unsupported = p === POLICY_B && challengeId === 'file-download';
        const fail = p === POLICY_A && challengeId === 'form-upload' && trialIndex === 1;
        if (!unsupported) n++;
        const ran = !unsupported;
        const model = 'fixture:small';
        trials.push({
          id: `00000000-0000-4000-9100-${String(trials.length + 1).padStart(12, '0')}`,
          challengeId,
          challengeTitle: challengeId,
          category: challengeId === 'nav-lookup' ? 'navigation' : 'files',
          policyRef: p.ref,
          policyLabel: p.label,
          trialIndex,
          slot: null,
          status: unsupported ? 'skipped' : 'graded',
          verdict: unsupported ? 'unsupported' : fail ? 'fail' : 'pass',
          failureReason: unsupported ? 'unsupported' : fail ? 'wrong_result' : null,
          checks: unsupported ? [{ name: 'capability', pass: false, detail: FILES_NODE_REASON }] : fail ? [{ name: 'file-uploaded', pass: false, detail: 'note-x.txt was not uploaded' }] : [{ name: 'graded', pass: true }],
          claimedSuccess: ran ? true : null,
          runId: ran ? runId(100 + n) : null,
          durationMs: ran ? 30_000 : null,
          activeMs: ran ? 20_000 + n * 1000 : null,
          steps: ran ? 4 + n : null,
          modelCalls: ran ? 2 + n : null,
          inputTokens: ran ? 1_000 * n : null,
          outputTokens: ran ? 100 * n : null,
          cachedInputTokens: ran ? 10 * n : null,
          model: ran ? model : null,
          models: ran ? { startTier: 'standard', maxTier: 'standard', finalTier: 'standard', model, tiers: [{ tier: 'standard', model, fallbackModel: null }] } : null,
          costUsd: ran ? Math.round(0.01 * n * 1e6) / 1e6 : null,
          costKnown: ran ? true : null,
          stopReason: ran ? 'finished' : null,
          questions: 0,
          escalations: 0,
          startedAt: ran ? new Date(Date.UTC(2026, 10, 1, 11, 0, n)).toISOString() : null,
          finishedAt: ran ? new Date(Date.UTC(2026, 10, 1, 11, 1, n)).toISOString() : null,
          recording: null,
        });
      }
    }
  }
  const ranTrials = trials.filter((t) => t.costUsd !== null);
  const spent = Math.round(ranTrials.reduce((s, t) => s + (t.costUsd ?? 0), 0) * 1e6) / 1e6;
  const totals = {
    inputTokens: ranTrials.reduce((s, t) => s + (t.inputTokens ?? 0), 0),
    outputTokens: ranTrials.reduce((s, t) => s + (t.outputTokens ?? 0), 0),
    cachedInputTokens: ranTrials.reduce((s, t) => s + (t.cachedInputTokens ?? 0), 0),
    modelCalls: ranTrials.reduce((s, t) => s + (t.modelCalls ?? 0), 0),
    costUsd: spent,
    costKnown: true,
  };
  const id = '00000000-0000-4000-8000-0000000f1161';
  const challengeIds = ['nav-lookup', 'file-download', 'form-upload'];
  const benchmark: BenchmarkView = {
    id,
    name: 'Files benchmark',
    status: 'completed',
    suiteKey: 'core',
    suiteVersion: 7,
    config: { challengeIds, policies: [{ ...POLICY_A, recordVideo: false }, { ...POLICY_B, recordVideo: false }], trials: 2, hostId: null, profile: 'default', capUsd: 5, trialTimeoutMinutes: 15, recordVideo: false, useLearned: false },
    appVersion: '1.2.3',
    commit: null,
    spentUsd: spent,
    progress: { total: 12, pending: 0, running: 0, graded: 10, skipped: 2, pass: 9, fail: 1, error: 0, unsupported: 2 },
    totals,
    baselineId: null,
    createdAt: '2026-11-01T10:59:00.000Z',
    startedAt: '2026-11-01T11:00:00.000Z',
    finishedAt: '2026-11-01T11:30:00.000Z',
  };
  const now = new Date('2026-11-02T08:00:00Z');
  const scorecard = computeScorecard({ id, name: benchmark.name, status: 'completed', suiteKey: 'core', suiteVersion: 7, appVersion: '1.2.3', commit: null, spentUsd: spent, config: { challengeIds, policies: benchmark.config.policies, trials: 2 } }, trials, { live: false, now });
  const runs = new Map<string, TrialRunText>(ranTrials.map((t) => [t.runId!, { goal: 'Open the site and do the task.', result: 'Done.' }]));
  return { benchmark, scorecard, trials, runs, baseline: null, consoleVersion: '1.2.3', exportedAt: now };
}

/**
 * A benchmark with lessons challenges, for the Regressions section (E61.1, #1386): `nav-lookup` and two lessons challenges, two
 * policies, two trials each. Economy passes everything; Balanced passes `lesson-late-focus` and fails `lesson-remember-device` once
 * (`lessons:remember-ticked-at-submit`). The two lessons ids are fixture challenges, looked up in `LESSON_FIXTURES`, so the section is
 * tested before (and apart from) the suite's own lessons challenges.
 */
export const LESSON_FIXTURES: Record<string, { title: string; category: 'lessons'; origin: { issue: number; run?: string; lesson: string } }> = {
  'lesson-late-focus': { title: 'Sign in when the password field focuses late', category: 'lessons', origin: { issue: 1379, run: 'c6b48216', lesson: 'The password went through the debugger because the field took its focus late.' } },
  'lesson-remember-device': { title: 'Tick remember-this-device once', category: 'lessons', origin: { issue: 1383, run: '85f8ad67', lesson: 'A second click on a ticked box unticked it.' } },
};
export const REGRESSED_CHECK = 'lessons:remember-ticked-at-submit';
export function lessonsReportInput(): ReportInput {
  const base = filesReportInput();
  const challengeIds = ['nav-lookup', ...Object.keys(LESSON_FIXTURES)];
  const trials: BenchmarkTrialView[] = [];
  let n = 0;
  for (const challengeId of challengeIds) {
    for (const p of [POLICY_A, POLICY_B]) {
      for (let trialIndex = 0; trialIndex < 2; trialIndex++) {
        n++;
        const fail = p === POLICY_B && challengeId === 'lesson-remember-device' && trialIndex === 1;
        const model = 'fixture:small';
        trials.push({
          ...base.trials[0]!,
          id: `00000000-0000-4000-9200-${String(n).padStart(12, '0')}`,
          challengeId,
          challengeTitle: LESSON_FIXTURES[challengeId]?.title ?? challengeId,
          category: challengeId === 'nav-lookup' ? 'navigation' : 'lessons',
          policyRef: p.ref,
          policyLabel: p.label,
          trialIndex,
          slot: null,
          status: 'graded',
          verdict: fail ? 'fail' : 'pass',
          failureReason: fail ? 'wrong_result' : null,
          checks: fail ? [{ name: 'code-accepted', pass: true }, { name: REGRESSED_CHECK, pass: false, detail: 'The box was not ticked when the code was sent.' }] : [{ name: 'graded', pass: true }],
          claimedSuccess: true,
          runId: runId(200 + n),
          model,
          models: { startTier: 'standard', maxTier: 'standard', finalTier: 'standard', model, tiers: [{ tier: 'standard', model, fallbackModel: null }] },
          costUsd: Math.round(0.01 * n * 1e6) / 1e6,
          costKnown: true,
          recording: null,
        });
      }
    }
  }
  const id = '00000000-0000-4000-8000-000000001386';
  const spent = Math.round(trials.reduce((s, t) => s + (t.costUsd ?? 0), 0) * 1e6) / 1e6;
  const benchmark: BenchmarkView = { ...base.benchmark, id, name: 'Lessons benchmark', suiteVersion: 8, config: { ...base.benchmark.config, challengeIds }, spentUsd: spent, progress: { total: 12, pending: 0, running: 0, graded: 12, skipped: 0, pass: 11, fail: 1, error: 0, unsupported: 0 } };
  const now = new Date('2026-11-02T08:00:00Z');
  const policies = benchmark.config.policies;
  const card = computeScorecard({ id, name: benchmark.name, status: 'completed', suiteKey: 'core', suiteVersion: 8, appVersion: '1.2.3', commit: null, spentUsd: spent, config: { challengeIds, policies, trials: 2 } }, trials, { live: false, now });
  const scorecard = { ...card, regressions: regressionsOf(challengeIds, policies, trials, (cid) => LESSON_FIXTURES[cid]) };
  const runs = new Map<string, TrialRunText>(trials.map((t) => [t.runId!, { goal: 'Open the site and do the task.', result: 'Done.' }]));
  return { benchmark, scorecard, trials, runs, baseline: null, consoleVersion: '1.2.3', exportedAt: now };
}
