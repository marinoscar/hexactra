// E62.17 (#1460), the pure parts: a benchmark arm's mode, read when the benchmark is created; the trial context that carries it; the
// scorecard block's formulas (decision calls, D1 agreement with the LLM's own step, latency, estimated cost, what it would have decided);
// and the words the report and the page show. A benchmark whose arms are all Standard stores, reads and draws nothing new.
import { benchmarkArmMode, type BenchmarkArmMode } from '../src/decision-model/benchmark-arm-mode';
import { armModeOf, publicConfig, readBenchmarkConfig, type StoredBenchmarkConfig } from '../src/benchmark/benchmark-config';
import { agentModeLine, decisionArmLine } from '../src/benchmark/decision-arm-text';
import { d1TruthOf, decisionArmOf, readDecisionArms, type ArmDecisionRow, type ArmFacts } from '../src/benchmark/decision-arms';
import { decisionArmSchema } from '../src/benchmark/decision-arm.schemas';
import { benchmarkAgentMode, benchmarkCapturesRounds, benchmarkIsolated, benchmarkRunContext } from '../src/runner/host/run-limits';

const switches = (o: { admin?: boolean; key?: boolean; user?: boolean; defaultMode?: 'standard' | 'decision_model' | 'compare' } = {}) =>
  ({
    admin: { enabled: o.admin ?? true, keyPresent: o.key ?? true },
    user: { enabled: o.user ?? true, defaultMode: o.defaultMode ?? 'standard' },
  }) as never;

describe("a benchmark arm's mode, frozen when the benchmark is created", () => {
  it('is nothing for an arm whose policy asks for Standard, so an all-Standard benchmark stores nothing', () => {
    expect(benchmarkArmMode('builtin:balanced', switches(), null)).toBeNull();
    expect(benchmarkArmMode('builtin:balanced', switches(), 'default')).toBeNull();
    expect(benchmarkArmMode('builtin:balanced', switches(), 'standard')).toBeNull();
    // A switch that is off changes nothing for an arm that asked for Standard: no note.
    expect(benchmarkArmMode('builtin:balanced', switches({ admin: false }), 'standard')).toBeNull();
    expect(benchmarkArmMode('builtin:balanced', switches({ admin: false, defaultMode: 'standard' }), 'default')).toBeNull();
  });

  it("is the decision model from the policy's setting, or from the user's default when the policy says Use my default", () => {
    expect(benchmarkArmMode('builtin:balanced', switches(), 'decision_model')).toEqual({ ref: 'builtin:balanced', agentMode: 'decision_model', source: 'policy' });
    expect(benchmarkArmMode('p1', switches({ defaultMode: 'decision_model' }), 'default')).toEqual({ ref: 'p1', agentMode: 'decision_model', source: 'user' });
    expect(benchmarkArmMode('p1', switches({ defaultMode: 'decision_model' }), null)).toEqual({ ref: 'p1', agentMode: 'decision_model', source: 'user' });
  });

  it('runs Standard with the reason when a switch forced it, or when the policy says Compare', () => {
    expect(benchmarkArmMode('b', switches({ admin: false }), 'decision_model')).toEqual({ ref: 'b', agentMode: 'standard', source: 'forced_standard', reason: 'admin_off' });
    expect(benchmarkArmMode('b', switches({ key: false }), 'decision_model')).toEqual({ ref: 'b', agentMode: 'standard', source: 'forced_standard', reason: 'no_key' });
    expect(benchmarkArmMode('b', switches({ user: false }), 'decision_model')).toEqual({ ref: 'b', agentMode: 'standard', source: 'forced_standard', reason: 'user_off' });
    expect(benchmarkArmMode('b', switches(), 'compare')).toEqual({ ref: 'b', agentMode: 'standard', source: 'policy', reason: 'compare' });
    expect(benchmarkArmMode('b', switches({ defaultMode: 'compare' }), 'default')).toEqual({ ref: 'b', agentMode: 'standard', source: 'user', reason: 'compare' });
  });
});

describe('the stored config and the trial context', () => {
  const base: StoredBenchmarkConfig = readBenchmarkConfig({ challengeIds: ['nav-lookup'], policies: [{ ref: 'builtin:balanced', label: 'Balanced' }], trials: 1, hostId: null, profile: 'default', capUsd: null, trialTimeoutMinutes: 15 });

  it('keeps the arm modes in the stored config only: the API config is unchanged', () => {
    const arm: BenchmarkArmMode = { ref: 'builtin:balanced', agentMode: 'decision_model', source: 'policy' };
    const stored = readBenchmarkConfig({ ...base, agentModes: [arm] });
    expect(stored.agentModes).toEqual([arm]);
    expect(armModeOf(stored, 'builtin:balanced')).toEqual(arm);
    expect(armModeOf(stored, 'builtin:economy')).toBeNull();
    expect(publicConfig(stored)).toEqual(publicConfig(base));
    expect('agentModes' in publicConfig(stored)).toBe(false);
    // A benchmark stored before E62.17 reads with no arm mode.
    expect(base.agentModes).toBeUndefined();
    expect(armModeOf(base, 'builtin:balanced')).toBeNull();
  });

  it('writes the agent mode into a trial context only when asked; a Standard trial carries the same context as before', () => {
    const plain = benchmarkRunContext({ benchmarkId: 'b', trialId: 't', allowedDomains: ['bench.example.test'], confirmRiskyActions: false });
    expect(plain).toEqual({ benchmark: { benchmarkId: 'b', trialId: 't', allowedDomains: ['bench.example.test'], confirmRiskyActions: false } });
    expect(benchmarkAgentMode({ trigger: 'benchmark', context: plain })).toBeNull();

    const dm = benchmarkRunContext({ benchmarkId: 'b', trialId: 't', allowedDomains: ['bench.example.test'], confirmRiskyActions: false, captureRounds: true, agentMode: { mode: 'decision_model', source: 'user' } });
    expect(dm.benchmark.agentMode).toEqual({ mode: 'decision_model', source: 'user' });
    expect(benchmarkAgentMode({ trigger: 'benchmark', context: dm })).toEqual({ mode: 'decision_model', source: 'user' });
    expect(benchmarkCapturesRounds({ trigger: 'benchmark', context: dm })).toBe(true);
    // The trial stays isolated: the one rule is unchanged.
    expect(benchmarkIsolated({ trigger: 'benchmark' })).toBe(true);
  });

  it('reads an agent mode only for a server-created benchmark trial, and only the decision model', () => {
    const ctx = { benchmark: { agentMode: { mode: 'decision_model', source: 'policy' } } };
    expect(benchmarkAgentMode({ trigger: 'manual', context: ctx })).toBeNull();
    expect(benchmarkAgentMode({ trigger: 'benchmark', context: { benchmark: { agentMode: { mode: 'compare' } } } })).toBeNull();
    expect(benchmarkAgentMode({ trigger: 'benchmark', context: { benchmark: { agentMode: 'decision_model' } } })).toBeNull();
    expect(benchmarkAgentMode({ trigger: 'benchmark', context: null })).toBeNull();
    // An unknown source reads as the policy's.
    expect(benchmarkAgentMode({ trigger: 'benchmark', context: { benchmark: { agentMode: { mode: 'decision_model', source: 'run' } } } })).toEqual({ mode: 'decision_model', source: 'policy' });
  });
});

const MARKS = ['Marks:', '[1] link "Bills" at 100,200 — a#bills', '[2] link "Help" at 100,240 — a#help', '[3] button "Show more" at 300,500 — button#more'].join('\n');

describe("D1 against the LLM's own step (the replay's d1Truth)", () => {
  const offered = new Set(['1', '2', '3', 'scroll', 'wait']);
  const marks = [
    { n: 1, x: 100, y: 200, selector: 'a#bills' },
    { n: 2, x: 100, y: 240, selector: 'a#help' },
  ] as never;
  it('reads the mark the LLM clicked by its centre or its selector, a scroll, a wait, or none', () => {
    expect(d1TruthOf({ action: 'click_at', kind: 'action', args: { x: 100, y: 240 } }, marks, offered)).toBe('2');
    expect(d1TruthOf({ action: 'click_at', kind: 'action', args: { x: 101, y: 199 } }, marks, offered)).toBe('1');
    expect(d1TruthOf({ action: 'click', kind: 'action', args: { selector: 'a#bills' } }, marks, offered)).toBe('1');
    expect(d1TruthOf({ action: 'scroll', kind: 'action', args: { dy: 400 } }, marks, offered)).toBe('scroll');
    expect(d1TruthOf({ action: 'wait_for', kind: 'action', args: {} }, marks, offered)).toBe('wait');
    expect(d1TruthOf({ action: 'type', kind: 'action', args: { text_length: 4 } }, marks, offered)).toBe('none');
    expect(d1TruthOf({ action: 'click_at', kind: 'action', args: { x: 9, y: 9 } }, marks, offered)).toBe('none');
    // A click with no kept mark list cannot be told.
    expect(d1TruthOf({ action: 'click_at', kind: 'action', args: { x: 100, y: 240 } }, null, offered)).toBeNull();
    expect(d1TruthOf(null, marks, offered)).toBeNull();
  });
});

describe("an arm's scorecard block", () => {
  const arm: BenchmarkArmMode = { ref: 'builtin:balanced', agentMode: 'decision_model', source: 'policy' };
  const row = (o: Partial<ArmDecisionRow>): ArmDecisionRow => ({ runId: 'r1', round: 1, seq: 1, point: 'd1', answer: null, acted: false, handBack: 'shadow', tool: null, latencyMs: 200, ...o });
  const facts = (o: Partial<ArmFacts> = {}): ArmFacts => ({
    runIds: ['r1', 'r2'],
    modes: new Map([
      ['r1', { agentMode: 'decision_model', source: 'policy', reason: null }],
      ['r2', { agentMode: 'standard', source: 'forced_standard', reason: 'admin_off' }],
    ]),
    usage: { calls: 3, failures: 1, inputTokens: 4200, estimatedCostUsd: 0.000123456789 },
    decisions: [
      // Round 1: D1 would click mark 1 (every rule passed, shadow); the LLM clicked mark 1.
      row({ round: 1, seq: 1, point: 'd1', answer: '1', tool: 'click_mark', latencyMs: 180 }),
      row({ round: 1, seq: 1, point: 'fits', answer: 'yes', latencyMs: 180 }),
      row({ round: 1, seq: 1, point: 'd3', answer: 'content', latencyMs: 180 }),
      // Round 2: D1 picked mark 2 but its p was low (handed back); the LLM scrolled.
      row({ round: 2, seq: 2, point: 'd1', answer: '2', handBack: 'low_p', latencyMs: 400 }),
      row({ round: 2, seq: 2, point: 'd3', answer: 'content', handBack: 'low_p', latencyMs: 400 }),
      // Round 3: a stall row: nothing was asked.
      row({ round: 3, seq: 3, point: 'd1', handBack: 'stall', latencyMs: 0 }),
    ],
    rounds: [
      { runId: 'r1', round: 1, seq: 1, marks: MARKS, planItem: 'Open the bills page' },
      { runId: 'r1', round: 2, seq: 2, marks: MARKS, planItem: 'Open the bills page' },
      { runId: 'r1', round: 3, seq: 3, marks: MARKS, planItem: 'Open the bills page' },
    ],
    steps: [
      { runId: 'r1', seq: 1, kind: 'action', action: 'click_at', args: { x: 100, y: 200 }, ok: true },
      { runId: 'r1', seq: 2, kind: 'action', action: 'scroll', args: { dy: 400 }, ok: true },
      { runId: 'r1', seq: 3, kind: 'finish', action: null, args: null, ok: true },
    ],
    live: [],
    ...o,
  });

  it('counts the calls, their latency and estimated cost, D1 agreement with the LLM and what it would have decided', () => {
    const b = decisionArmOf(arm, facts());
    expect(decisionArmSchema.parse(b)).toEqual(b);
    expect(b).toMatchObject({
      agentMode: 'decision_model',
      source: 'policy',
      reason: null,
      live: [],
      trials: { decisionModel: 1, forcedStandard: 1, reasons: { admin_off: 1 } },
      calls: 3,
      failures: 1,
      inputTokens: 4200,
      estimatedCostUsd: 0.00012346,
      latencyMs: { n: 2, p50: 180, p95: 400 },
      rounds: 2,
      acted: 0,
      d1: { asked: 2, answered: 2 },
      wouldAct: { rounds: 1, d1: 1, d3: 0 },
    });
    expect(b.d1.agreement).toMatchObject({ k: 1, n: 2, value: 0.5 });
    expect(b.wouldAct.agreement).toMatchObject({ k: 1, n: 1, value: 1 });
  });

  it("leaves out a step the decision model took, a failed LLM step and a round with no kept mark list", () => {
    const b = decisionArmOf(
      arm,
      facts({
        decisions: [row({ round: 1, seq: 1, answer: '1', acted: true, handBack: null, tool: 'click_mark' }), row({ round: 2, seq: 2, answer: 'scroll' })],
        steps: [
          { runId: 'r1', seq: 1, kind: 'action', action: 'click_at', args: { x: 100, y: 200 }, ok: true },
          { runId: 'r1', seq: 2, kind: 'action', action: 'scroll', args: {}, ok: false },
        ],
      }),
    );
    expect(b.acted).toBe(1);
    expect(b.d1.agreement.n).toBe(0);
    const noMarks = decisionArmOf(arm, facts({ rounds: [] }));
    expect(noMarks.d1.agreement.n).toBe(0);
    expect(noMarks.calls).toBe(3);
  });

  it('reads nothing at all for a benchmark with no arm mode', async () => {
    const db = new Proxy({}, { get: () => { throw new Error('read'); } });
    expect((await readDecisionArms(db, db, 'u', undefined, [{ policyRef: 'p', runId: 'r', trialIndex: 0 }])).size).toBe(0);
    expect((await readDecisionArms(db, db, 'u', [], [{ policyRef: 'p', runId: 'r', trialIndex: 0 }])).size).toBe(0);
  });

  it('says the mode and the numbers in words', () => {
    const b = decisionArmOf(arm, facts());
    expect(agentModeLine(b)).toBe('Agent mode: Decision model, shadow; 1 trial ran Standard (the administrator had turned the decision model off: 1)');
    expect(agentModeLine({ ...b, live: ['d3'], trials: { decisionModel: 2, forcedStandard: 0, reasons: {} } })).toBe('Agent mode: Decision model, live points: d3');
    expect(decisionArmLine(b)).toBe(
      '3 decision calls (1 failed), latency p50 180 ms / p95 400 ms, estimated cost $0.0001; D1 agreed with the LLM in 50% (1 of 2); would have decided 1 round (D1 1, D3 0), agreeing with the LLM in 100%; took 0 steps',
    );
    const forced = decisionArmOf({ ref: 'b', agentMode: 'standard', source: 'forced_standard', reason: 'no_key' }, facts({ runIds: [], decisions: [], usage: { calls: 0, failures: 0, inputTokens: 0, estimatedCostUsd: 0 } }));
    expect(agentModeLine(forced)).toBe('Agent mode: Standard (the decision backend had no key)');
    expect(decisionArmLine(forced)).toBeNull();
    expect(agentModeLine({ ...forced, source: 'policy', reason: 'compare' })).toBe('Agent mode: Standard (its policy says Compare, and a benchmark arm runs one mode)');
  });
});
