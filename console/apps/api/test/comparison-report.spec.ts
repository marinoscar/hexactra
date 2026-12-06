// E62.13 (#1408): the comparison view's pure rules: who decided a step, hand-backs per round, a stall step, outputs equal or different,
// and the benchmark's reading of a change (better, worse, same, within noise; never a win on one run).
import { compareOutputs, deciderOf, handBacksOf, isStallStep, modesOf, procedureSeqsOf, spreadOf, verdictOf, type ModeRun } from '../src/decision-model/comparison-report';

describe('comparison report rules', () => {
  it('names a decider only for steps that decide something, the decision model before a procedure', () => {
    const dm = new Set([3]);
    const proc = procedureSeqsOf([1, 3, 'x', -1, 2.5]);
    expect([...proc]).toEqual([1, 3]);
    expect(deciderOf({ seq: 1, kind: 'action' }, dm, proc)).toBe('procedure');
    expect(deciderOf({ seq: 3, kind: 'action' }, dm, proc)).toBe('decision_model');
    expect(deciderOf({ seq: 4, kind: 'finish' }, dm, proc)).toBe('llm');
    expect(deciderOf({ seq: 5, kind: 'note' }, dm, proc)).toBeNull();
    expect(deciderOf({ seq: 6, kind: 'routing' }, dm, proc)).toBeNull();
  });

  it('counts a hand-back once per round, never for a round that acted', () => {
    expect(
      handBacksOf([
        { round: 1, acted: false, handBack: 'low_p' },
        { round: 1, acted: false, handBack: 'low_p' },
        { round: 2, acted: true, handBack: null },
        { round: 3, acted: false, handBack: 'shadow' },
      ]),
    ).toEqual([
      { reason: 'low_p', count: 1 },
      { reason: 'shadow', count: 1 },
    ]);
  });

  it('reads a stall from the harness notes and an escalation', () => {
    expect(isStallStep({ kind: 'note', summary: 'Stalled: x. Nudged.' })).toBe(true);
    expect(isStallStep({ kind: 'note', summary: 'Something else' })).toBe(false);
    expect(isStallStep({ kind: 'routing', args: { kind: 'escalate' } })).toBe(true);
    expect(isStallStep({ kind: 'routing', args: { kind: 'deescalate' } })).toBe(false);
  });

  it('compares outputs per key without returning a value', () => {
    const spec = [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }];
    expect(compareOutputs(spec, { a: { value: { x: 1, y: 2 } }, b: { value: 1 } }, { a: { value: { y: 2, x: 1 } }, b: { value: 1 } })).toEqual({ declared: true, equal: true, keys: [{ key: 'a', label: 'A', equal: true }, { key: 'b', label: 'B', equal: true }] });
    expect(compareOutputs(spec, { a: { value: 1 } }, null).equal).toBeNull();
    expect(compareOutputs(null, {}, {})).toEqual({ declared: false, equal: null, keys: [] });
  });

  it('reads a change by the benchmark rule', () => {
    expect(verdictOf('lower', 10, 20, [{ low: 8, high: 12 }, { low: 18, high: 22 }])).toEqual({ delta: -10, verdict: 'better' });
    expect(verdictOf('lower', 30, 20, [{ low: 28, high: 32 }, { low: 18, high: 22 }])).toEqual({ delta: 10, verdict: 'worse' });
    expect(verdictOf('lower', 19, 20, [{ low: 15, high: 21 }, { low: 18, high: 22 }]).verdict).toBe('within_noise');
    expect(verdictOf('higher', 1, 0, [{ low: null, high: null }, { low: null, high: null }]).verdict).toBe('within_noise');
    expect(verdictOf('lower', 5, 5, [{ low: 5, high: 5 }, { low: 5, high: 5 }]).verdict).toBe('same');
    expect(verdictOf('lower', null, 5, [{ low: null, high: null }, { low: 5, high: 5 }]).verdict).toBeNull();
  });

  it('has no spread for one run, so one pair is never a win', () => {
    expect(spreadOf([7])).toEqual({ n: 1, median: 7, low: null, high: null });
    const run = (mode: ModeRun['mode'], workingMs: number): ModeRun => ({ mode, status: 'succeeded', workingMs, modelMs: 0, modelCalls: 0, totalTokens: 0, costUsd: 0, costKnown: true, decisionModelCostUsd: 0, steps: 0, stalls: 0, escalations: 0, questions: 0, takeovers: 0, deciders: { llm: 0, decision_model: 0, procedure: 0 } });
    const m = modesOf([run('standard', 100_000), run('decision_model', 1_000)]);
    expect(m.deltas.find((d) => d.measure === 'workingMs')!.verdict).toBe('within_noise');
  });
});
