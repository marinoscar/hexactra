// E62.12 (#1407): the pure rules of a comparison. Alternate flips per run (A, B, A, B); a paired comparison takes the other order from
// the last one; a run's arm is read from the comparison's own ids; and `compare` never becomes a snapshot's mode.
import { alternateNext, armMode, comparisonArmOf, nextPairedOrder, otherMode, readOrder } from '../src/decision-model/comparisons';
import { readSnapshotDecisionModel, snapshotDecisionModelOf } from '../src/decision-model/run-agent-mode.service';

describe('comparison rules', () => {
  it('alternate flips per run, across comparisons: Standard, Decision model, Standard, Decision model', () => {
    let last: { order: string; status: string; secondRunId: string | null } | null = null;
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      const next = alternateNext(last);
      seen.push(next.mode);
      last = next.arm === 'first' ? { order: next.order, status: 'open', secondRunId: null } : { ...last!, status: 'done', secondRunId: `run-${i}` };
    }
    expect(seen).toEqual(['standard', 'decision_model', 'standard', 'decision_model', 'standard', 'decision_model']);
  });

  it('a paired comparison alternates its order; the first is Standard first', () => {
    expect(nextPairedOrder(null)).toBe('standard_first');
    expect(nextPairedOrder({ order: 'standard_first' })).toBe('decision_model_first');
    expect(nextPairedOrder({ order: 'decision_model_first' })).toBe('standard_first');
    expect(armMode('decision_model_first', 'first')).toBe('decision_model');
    expect(armMode('decision_model_first', 'second')).toBe('standard');
    expect(armMode('junk', 'first')).toBe('standard');
    expect(readOrder('junk')).toBe('standard_first');
    expect(otherMode('standard')).toBe('decision_model');
  });

  it("a run's arm comes from the comparison's ids only", () => {
    const c = { firstRunId: 'a', secondRunId: 'b' };
    expect(comparisonArmOf(c, 'a')).toBe('first');
    expect(comparisonArmOf(c, 'b')).toBe('second');
    expect(comparisonArmOf(c, 'c')).toBeNull();
  });

  it('compare never reaches the runner: no snapshot field is written for it, and a stray one reads as Standard', () => {
    expect(snapshotDecisionModelOf({ mode: 'compare', source: 'task' })).toBeUndefined();
    expect(snapshotDecisionModelOf({ mode: 'standard', source: 'task' })).toBeUndefined();
    expect(readSnapshotDecisionModel({ decisionModel: { mode: 'compare', source: 'task' } })).toBeNull();
    const id = '00000000-0000-4000-8000-000000000001';
    // The Standard arm of a comparison has no field at all; the Decision-model arm carries its comparison and arm.
    expect(snapshotDecisionModelOf({ mode: 'standard', source: 'run', comparison: { id, kind: 'paired', arm: 'first' } } as never)).toBeUndefined();
    expect(snapshotDecisionModelOf({ mode: 'decision_model', source: 'run', comparison: { id, kind: 'paired', arm: 'second' } } as never)).toEqual({ mode: 'decision_model', source: 'run', comparisonId: id, arm: 'second' });
    expect(readSnapshotDecisionModel({ decisionModel: { mode: 'decision_model', source: 'run', comparisonId: id, arm: 'second' } })).toEqual({ mode: 'decision_model', source: 'run', comparisonId: id, arm: 'second' });
    expect(readSnapshotDecisionModel({ decisionModel: { mode: 'decision_model', source: 'run', comparisonId: 'not-a-uuid', arm: 'third' } })).toEqual({ mode: 'decision_model', source: 'run' });
  });
});
