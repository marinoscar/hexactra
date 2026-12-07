// E62.18 (#1471): a decision-model run acts on its row's τ before calibration; the raw table stays provisional.
import { decisionThresholdsFor, isPointCalibrated } from '@marinoscar/hexactra-agent';

import { ACTING_THRESHOLDS, actingThresholds } from '../src/decision-model/acting-thresholds';
import { resolveLivePoints } from '../src/decision-model/live-points';
import { decisionGateFor } from '../src/runner/host/decision-port';

describe('acting thresholds (E62.18)', () => {
  it("keeps the row's τ and reads it as calibrated for every point it has", () => {
    const raw = decisionThresholdsFor('openai', 'gpt-6-luna')!;
    expect(raw.provisional).toBe(true);
    const row = ACTING_THRESHOLDS('openai', 'gpt-6-luna')!;
    expect(row).toMatchObject({ d1: raw.d1, d3: raw.d3, judge: raw.judge, provisional: false });
    for (const p of ['d1', 'd2', 'd3', 'judge'] as const) expect(isPointCalibrated(row, p)).toBe(isPointCalibrated({ ...raw, provisional: false }, p));
    expect(isPointCalibrated(row, 'd1')).toBe(true);
  });

  it('has no row where the table has none, and never throws', () => {
    expect(ACTING_THRESHOLDS('cloudflare-clef', 'not-a-model')).toBeNull();
    expect(actingThresholds(() => { throw new Error('x'); })('openai', 'gpt-6-luna')).toBeNull();
  });

  it('makes a decision-model run live at every point by default; Standard and Compare get none', () => {
    expect(resolveLivePoints({ mode: 'decision_model', backend: 'openai', model: 'gpt-6-luna' })).toEqual(['d1', 'd2', 'd3', 'judge']);
    expect(resolveLivePoints({ mode: 'standard', backend: 'openai', model: 'gpt-6-luna' })).toEqual([]);
    expect(resolveLivePoints({ mode: 'compare', backend: 'openai', model: 'gpt-6-luna' })).toEqual([]);
  });

  it('gives the gate the same thresholds the live points were resolved with; a test binding still wins', async () => {
    const binding = { backendPort: () => ({ ask: async () => null }), identity: async () => undefined, enabled: async () => true, record: async () => undefined };
    const snapshot = { decisionModel: { mode: 'decision_model', source: 'policy', live: ['d1'] } };
    const who = { userId: 'u', orgId: null, runId: 'r' };
    const gate = await decisionGateFor({ decisionGate: binding as never }, snapshot as never, who as never);
    expect(gate!.thresholds).toBe(ACTING_THRESHOLDS);
    const test = () => null;
    const own = await decisionGateFor({ decisionGate: { ...binding, thresholds: test } as never }, snapshot as never, who as never);
    expect(own!.thresholds).toBe(test);
    expect(await decisionGateFor({ decisionGate: binding as never }, { decisionModel: undefined } as never, who as never)).toBeUndefined();
  });
});
