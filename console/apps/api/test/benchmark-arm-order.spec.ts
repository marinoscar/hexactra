// The benchmark's arm order (#1461): a seeded, balanced order of the policies within each challenge and attempt, so neither policy always
// runs first, reproducible from the seed stored with the benchmark; the runner follows the stored slots; and the scorecard's Order
// effect line compares each policy first against later. A benchmark started before slots keeps its order and its scorecard.
import { ARM_ORDER_METHOD, armOrderFor, armSlots, newArmOrder, seededShuffle, williamsRows } from '../src/benchmark/arm-order';
import { inRunOrder } from '../src/benchmark/benchmark-config';
import { buildBenchmarkReport, benchmarkReportCsv, CSV_COLUMNS } from '../src/benchmark/benchmark-report';
import { BENCHMARK_REPORT_SECTIONS, buildBenchmarkReportDefinition } from '../src/benchmark/benchmark-report.pdf';
import { benchmarkReportSchema } from '../src/benchmark/benchmark-report.schemas';
import { ORDER_EFFECT_MIN_TRIALS, computeScorecard, orderEffectOf, type ScoreBenchmark, type ScoreTrial } from '../src/benchmark/scorecard';
import { scorecardSchema } from '../src/benchmark/scorecard.schemas';
import { readSummary } from '../src/benchmark/scorecard.service';
import { SUITE } from '../src/benchmark/suite/registry';
import { reportInput } from './helpers/benchmark-report-fixture';
import { parseCsv } from './helpers/csv-parse';

const SEED = '0123456789abcdef0123456789abcdef';
const CHALLENGES = SUITE.challenges.slice(0, 50).map((c) => c.id);
const TWO = ['builtin:balanced', 'builtin:economy'];

/** How often each arm runs first, over the given challenges and attempts. */
function firsts(seed: string, challenges: readonly string[], arms: readonly string[], trials: number, only?: string): Map<string, number> {
  const out = new Map(arms.map((a) => [a, 0]));
  for (const c of only ? [only] : challenges) for (let t = 0; t < trials; t++) {
    const first = armOrderFor({ seed }, challenges, arms, c, t)[0]!;
    out.set(first, out.get(first)! + 1);
  }
  return out;
}

describe('the arm order (#1461)', () => {
  it('a new order is a fresh 32-hex seed with its method', () => {
    const [a, b] = [newArmOrder(), newArmOrder()];
    expect(a).toEqual({ method: ARM_ORDER_METHOD, seed: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(a.seed).not.toBe(b.seed);
  });

  it('is a Williams square: every arm in every slot once per n rows, and with an even n each arm follows every other once', () => {
    expect(williamsRows(1)).toEqual([[0]]);
    expect(williamsRows(2)).toEqual([[0, 1], [1, 0]]);
    expect(williamsRows(4)[0]).toEqual([0, 1, 3, 2]);
    expect(williamsRows(3)).toHaveLength(6);
    for (const n of [2, 3, 4, 5, 6, 8]) {
      const rows = williamsRows(n);
      for (let start = 0; start < rows.length; start += n) {
        const block = rows.slice(start, start + n);
        for (let slot = 0; slot < n; slot++) expect(new Set(block.map((r) => r[slot])).size).toBe(n);
      }
      // Carry-over: how often arm b runs right after arm a, over all the rows.
      const after = new Map<string, number>();
      for (const r of rows) for (let i = 1; i < n; i++) after.set(`${r[i - 1]}>${r[i]}`, (after.get(`${r[i - 1]}>${r[i]}`) ?? 0) + 1);
      expect(after.size).toBe(n * (n - 1));
      expect(new Set(after.values()).size).toBe(1);
    }
  });

  it('with 2 arms, each runs first in half of each challenge\'s pairs (± 1), and in half of all of them (± 1)', () => {
    for (const seed of [SEED, 'ffffffffffffffffffffffffffffffff', newArmOrder().seed]) {
      for (const trials of [1, 2, 3, 4, 5]) {
        for (const c of CHALLENGES) {
          const per = firsts(seed, CHALLENGES, TWO, trials, c);
          expect(Math.abs(per.get(TWO[0]!)! - per.get(TWO[1]!)!)).toBeLessThanOrEqual(1);
        }
        const all = firsts(seed, CHALLENGES, TWO, trials);
        expect(all.get(TWO[0]!)! + all.get(TWO[1]!)!).toBe(CHALLENGES.length * trials);
        expect(Math.abs(all.get(TWO[0]!)! - all.get(TWO[1]!)!)).toBeLessThanOrEqual(1);
      }
    }
    // The owner's shape (#1461): 50 challenges x 3 attempts. Before, the first policy ran first all 150 times.
    const owner = firsts(SEED, CHALLENGES, TWO, 3);
    expect([...owner.values()].sort()).toEqual([75, 75]);
  });

  it('with N arms, each attempt rotates the order: every arm takes every slot once in N attempts of a challenge', () => {
    const arms = ['builtin:economy', 'builtin:balanced', 'builtin:thorough', 'x-own-policy'];
    for (const c of CHALLENGES.slice(0, 10)) {
      const orders = Array.from({ length: arms.length }, (_, t) => armOrderFor({ seed: SEED }, CHALLENGES, arms, c, t));
      for (const o of orders) expect([...o].sort()).toEqual([...arms].sort());
      for (let slot = 0; slot < arms.length; slot++) expect(new Set(orders.map((o) => o[slot])).size).toBe(arms.length);
    }
    const three = arms.slice(0, 3);
    const counts = firsts(SEED, CHALLENGES.slice(0, 12), three, 3);
    expect([...counts.values()]).toEqual([12, 12, 12]);
  });

  it('is reproducible from its seed, differs with another, and does not depend on the order the arms or challenges are listed in', () => {
    const a = CHALLENGES.map((c) => armOrderFor({ seed: SEED }, CHALLENGES, TWO, c, 0).join());
    expect(CHALLENGES.map((c) => armOrderFor({ seed: SEED }, CHALLENGES, TWO, c, 0).join())).toEqual(a);
    expect(CHALLENGES.map((c) => armOrderFor({ seed: SEED }, [...CHALLENGES].reverse(), [...TWO].reverse(), c, 0).join())).toEqual(a);
    expect(CHALLENGES.map((c) => armOrderFor({ seed: 'f'.repeat(32) }, CHALLENGES, TWO, c, 0).join())).not.toEqual(a);
    expect(seededShuffle(SEED, 'arms', ['a', 'b', 'c'])).toEqual(seededShuffle(SEED, 'arms', ['c', 'a', 'b']));
  });

  it('gives every trial its slot, the same as the order; one policy is always slot 0; an unknown challenge or policy has none', () => {
    const slotOf = armSlots({ seed: SEED }, CHALLENGES, TWO);
    for (const c of CHALLENGES.slice(0, 5)) for (let t = 0; t < 3; t++) {
      const order = armOrderFor({ seed: SEED }, CHALLENGES, TWO, c, t);
      for (const p of TWO) expect(slotOf(c, t, p)).toBe(order.indexOf(p));
    }
    expect(armSlots({ seed: SEED }, CHALLENGES, ['builtin:balanced'])(CHALLENGES[0]!, 2, 'builtin:balanced')).toBe(0);
    expect(slotOf('no-such-challenge', 0, TWO[0]!)).toBeNull();
    expect(slotOf(CHALLENGES[0]!, 0, 'builtin:nobody')).toBeNull();
  });

  it('the runner follows the stored slots; a benchmark without slots keeps the policies\' listed order', () => {
    const config = { challengeIds: ['nav-lookup', 'nav-spa'], policies: [{ ref: 'builtin:economy' }, { ref: 'builtin:thorough' }] };
    const slotOf = armSlots({ seed: SEED }, config.challengeIds, config.policies.map((p) => p.ref));
    const cells = [1, 0].flatMap((trialIndex) => ['builtin:thorough', 'builtin:economy'].flatMap((policyRef) => ['nav-spa', 'nav-lookup'].map((challengeId) => ({ challengeId, policyRef, trialIndex }))));
    const slotted = inRunOrder(config, cells.map((t) => ({ ...t, slot: slotOf(t.challengeId, t.trialIndex, t.policyRef) })));
    expect(slotted.map((t) => `${t.trialIndex} ${t.challengeId}`)).toEqual(['0 nav-lookup', '0 nav-lookup', '0 nav-spa', '0 nav-spa', '1 nav-lookup', '1 nav-lookup', '1 nav-spa', '1 nav-spa']);
    expect(slotted.map((t) => t.slot)).toEqual([0, 1, 0, 1, 0, 1, 0, 1]);
    for (let i = 0; i < 8; i += 2) expect(slotted[i]!.policyRef).toBe(armOrderFor({ seed: SEED }, config.challengeIds, config.policies.map((p) => p.ref), slotted[i]!.challengeId, slotted[i]!.trialIndex)[0]);
    // Each policy goes first in one of the two attempts of each challenge.
    expect(new Set([slotted[0]!.policyRef, slotted[4]!.policyRef]).size).toBe(2);
    // Slots null (an older benchmark): the listed order, exactly as before.
    expect(inRunOrder(config, cells.map((t) => ({ ...t, slot: null }))).map((t) => `${t.trialIndex} ${t.challengeId} ${t.policyRef.slice(8)}`)).toEqual([
      '0 nav-lookup economy', '0 nav-lookup thorough', '0 nav-spa economy', '0 nav-spa thorough',
      '1 nav-lookup economy', '1 nav-lookup thorough', '1 nav-spa economy', '1 nav-spa thorough',
    ]);
  });
});

// ---- The Order effect line ----

const A = { ref: 'builtin:economy', label: 'Economy' };
const B = { ref: 'builtin:balanced', label: 'Standard' };

function trial(p: { ref: string; label: string }, slot: number | null, verdict: 'pass' | 'fail', inputTokens: number, extra: Partial<ScoreTrial> = {}): ScoreTrial {
  return {
    challengeId: 'nav-lookup',
    challengeTitle: 'Look up a record',
    category: 'navigation',
    policyRef: p.ref,
    policyLabel: p.label,
    trialIndex: 0,
    slot,
    status: 'graded',
    verdict,
    failureReason: verdict === 'fail' ? 'wrong_result' : null,
    checks: [],
    claimedSuccess: true,
    activeMs: 1000,
    steps: 3,
    modelCalls: 2,
    inputTokens,
    outputTokens: 100,
    cachedInputTokens: 0,
    costUsd: 0.01,
    costKnown: true,
    stopReason: 'finished',
    models: null,
    questions: 0,
    ...extra,
  };
}

describe('the Order effect line (#1461)', () => {
  it('per policy: success and tokens when it ran first against when it ran second, by hand', () => {
    const trials = [
      trial(A, 0, 'pass', 1000), trial(A, 0, 'pass', 1200), trial(A, 1, 'pass', 1300), trial(A, 1, 'fail', 1500),
      trial(B, 1, 'pass', 2100), trial(B, 1, 'pass', 2300), trial(B, 0, 'pass', 1900), trial(B, 0, 'pass', 1900),
    ];
    const o = orderEffectOf([A, B], trials)!;
    expect(o).toMatchObject({ arms: 2, minTrials: ORDER_EFFECT_MIN_TRIALS, provisional: true });
    const [a, b] = o.policies;
    expect(a).toMatchObject({ ref: A.ref, label: 'Economy', first: { trials: 2, meanInputTokens: 1100, meanTotalTokens: 1200, medianTotalTokens: 1200 }, later: { trials: 2, meanInputTokens: 1400, meanTotalTokens: 1500 }, tokensChange: 0.25, successChange: -0.5 });
    expect([a!.first.successRate.k, a!.first.successRate.n, a!.later.successRate.k, a!.later.successRate.n]).toEqual([2, 2, 1, 2]);
    expect(b).toMatchObject({ first: { meanTotalTokens: 2000 }, later: { meanTotalTokens: 2300 }, tokensChange: 0.15, successChange: 0 });
    // Every policy together: the mean of the four trials on each side (input + 100 output tokens each).
    expect(o.all.first.meanTotalTokens).toBe((1100 + 1300 + 2000 + 2000) / 4);
    expect(o.all.later.meanTotalTokens).toBe((1400 + 1600 + 2200 + 2400) / 4);
  });

  it('is provisional below the threshold and not above it; error and skipped trials are out of the success rate', () => {
    const many = (p: typeof A, slot: number) => Array.from({ length: ORDER_EFFECT_MIN_TRIALS }, () => trial(p, slot, 'pass', 1000));
    const full = [...many(A, 0), ...many(A, 1), ...many(B, 0), ...many(B, 1)];
    expect(orderEffectOf([A, B], full)!.provisional).toBe(false);
    expect(orderEffectOf([A, B], full.slice(1))!.provisional).toBe(true);
    const withError = [...full, trial(A, 0, 'pass', 5000, { verdict: 'error', failureReason: 'error' })];
    const o = orderEffectOf([A, B], withError)!;
    expect(o.policies[0]!.first.successRate.n).toBe(ORDER_EFFECT_MIN_TRIALS);
    // Its tokens were spent, so they count in the tokens.
    expect(o.policies[0]!.first.trials).toBe(ORDER_EFFECT_MIN_TRIALS + 1);
  });

  it('is absent with one policy, and for a benchmark without slots (an older one); a side with nothing has null changes', () => {
    expect(orderEffectOf([A], [trial(A, 0, 'pass', 1)])).toBeNull();
    expect(orderEffectOf([A, B], [trial(A, null, 'pass', 1), trial(B, null, 'pass', 1)])).toBeNull();
    const half = orderEffectOf([A, B], [trial(A, 0, 'pass', 1000)])!;
    expect(half.policies[0]).toMatchObject({ tokensChange: null, successChange: null, later: { trials: 0, meanTotalTokens: null, medianTotalTokens: null } });
    expect(half.policies[1]).toMatchObject({ first: { trials: 0 }, later: { trials: 0 } });
  });

  it('is in the scorecard of a benchmark with slots; an older benchmark\'s scorecard has it null, and a cached one stays as it was', () => {
    const bench: ScoreBenchmark = { id: 'b', name: 'B', status: 'completed', suiteKey: SUITE.key, suiteVersion: SUITE.version, appVersion: '1.0.0', commit: null, spentUsd: 0.08, config: { challengeIds: ['nav-lookup'], policies: [A, B], trials: 2 } };
    const slotted = [trial(A, 0, 'pass', 1000), trial(B, 1, 'pass', 1100), trial(A, 1, 'pass', 1000, { trialIndex: 1 }), trial(B, 0, 'pass', 1000, { trialIndex: 1 })];
    const card = computeScorecard(bench, slotted, { live: false, now: new Date(0) });
    expect(scorecardSchema.parse(card)).toEqual(card);
    expect(card.orderEffect).toMatchObject({ arms: 2, provisional: true });
    const old = computeScorecard(bench, slotted.map((t) => ({ ...t, slot: null })), { live: false, now: new Date(0) });
    expect(old.orderEffect).toBeNull();
    // Nothing else of the scorecard depends on the slots.
    const { orderEffect: _a, ...withSlots } = card;
    const { orderEffect: _b, ...withoutSlots } = old;
    expect(withSlots).toEqual(withoutSlots);
    // A summary cached before #1461 has no `orderEffect`: it is still read as it was, not recomputed.
    const { orderEffect: _c, ...cached } = old;
    expect(readSummary(cached)).toEqual(cached);
  });
});

describe('the report and the exports carry the slot and the Order effect line (#1461)', () => {
  const slotted = () => {
    const input = reportInput();
    const trials = input.trials.map((t, i) => ({ ...t, slot: i % 2 === (t.trialIndex % 2) ? 0 : 1 }));
    const bench: ScoreBenchmark = { ...input.benchmark, config: input.benchmark.config };
    const scorecard = computeScorecard(bench, trials, { live: false, now: new Date('2026-11-01T11:00:00Z') });
    return { ...input, benchmark: { ...input.benchmark, config: { ...input.benchmark.config, armOrder: { method: ARM_ORDER_METHOD, seed: SEED } } }, trials, scorecard };
  };

  it('the JSON has each trial\'s slot and the line; the CSV a slot column; the PDF an Order effect section', () => {
    const report = buildBenchmarkReport(slotted());
    expect(benchmarkReportSchema.parse(report)).toEqual(report);
    expect(report.trials.map((t) => t.slot)).toEqual([0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1]);
    expect(report.scorecard.orderEffect!.policies).toHaveLength(2);
    expect(report.benchmark.config.armOrder).toEqual({ method: ARM_ORDER_METHOD, seed: SEED });

    const [header, ...rows] = parseCsv(benchmarkReportCsv(report));
    expect(header).toEqual([...CSV_COLUMNS]);
    expect(rows.map((r) => r[CSV_COLUMNS.indexOf('slot')])).toEqual(report.trials.map((t) => String(t.slot)));

    const flat = JSON.stringify(buildBenchmarkReportDefinition(report).content);
    expect(flat).toContain(`"${BENCHMARK_REPORT_SECTIONS.orderEffect}"`);
    expect(flat).toContain('Success second (n)');
    expect(flat).toContain('seeded, balanced order');
  });

  it('an older benchmark\'s report has no slot, an empty slot column and no Order effect section', () => {
    const report = buildBenchmarkReport(reportInput());
    expect(report.trials.every((t) => t.slot === null)).toBe(true);
    expect(report.scorecard.orderEffect).toBeNull();
    const [, ...rows] = parseCsv(benchmarkReportCsv(report));
    expect(rows.every((r) => r[CSV_COLUMNS.indexOf('slot')] === '')).toBe(true);
    const flat = JSON.stringify(buildBenchmarkReportDefinition(report).content);
    expect(flat).not.toContain(`"${BENCHMARK_REPORT_SECTIONS.orderEffect}"`);
    expect(flat).not.toContain('seeded, balanced order');
  });
});
