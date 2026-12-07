// E62.17 (#1460): a benchmark arm's agent mode and the decision model's numbers on the benchmark page. Nothing for a benchmark whose arms
// are all Standard; the mode in words for each arm that asked for the decision model; the numbers for an arm that ran it.
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DecisionModelArms, agentModeText, decisionArmLines } from '../benchmarks/DecisionModelArms';
import type { DecisionArm, PolicyScore, Scorecard } from '../types/benchmarks';

const rate = (k: number, n: number) => ({ k, n, value: n ? k / n : null, low: null, high: null });
const arm = (o: Partial<DecisionArm> = {}): DecisionArm => ({
  agentMode: 'decision_model',
  source: 'policy',
  reason: null,
  live: [],
  trials: { decisionModel: 3, forcedStandard: 0, reasons: {} },
  calls: 42,
  failures: 1,
  inputTokens: 90_000,
  estimatedCostUsd: 0.0123,
  latencyMs: { n: 41, p50: 180, p95: 420 },
  rounds: 41,
  acted: 0,
  d1: { asked: 40, answered: 30, agreement: rate(24, 30) },
  wouldAct: { rounds: 12, d1: 10, d3: 2, agreement: rate(9, 10) },
  ...o,
});
const card = (policies: Partial<PolicyScore>[]) => ({ policies: policies.map((p, i) => ({ ref: `p${i}`, label: `Policy ${i}`, ...p })) }) as unknown as Scorecard;

describe('the decision model on a benchmark page', () => {
  it('shows nothing when every arm is plain Standard', () => {
    const { container } = render(<DecisionModelArms scorecard={card([{}, {}])} />);
    expect(container.innerHTML).toBe('');
    expect(screen.queryByTestId('decision-model-arms')).toBeNull();
  });

  it("shows each decision-model arm's mode and numbers, and nothing for a Standard arm", () => {
    render(<DecisionModelArms scorecard={card([{ label: 'Balanced ( Improved )' }, { label: 'Balanced ( Decision )', decisionModel: arm() }])} />);
    expect(screen.getAllByTestId('decision-model-arm')).toHaveLength(1);
    expect(screen.getByText('Balanced ( Decision )')).toBeTruthy();
    expect(screen.queryByText('Balanced ( Improved )')).toBeNull();
    expect(screen.getByText('Agent mode: Decision model, shadow')).toBeTruthy();
    expect(screen.getByText('42 decision calls (1 failed) · latency p50 180 ms, p95 420 ms · estimated cost $0.0123')).toBeTruthy();
    expect(screen.getByText('D1 agreed with the LLM in 80% (24 of 30 rounds)')).toBeTruthy();
    expect(screen.getByText('Would have decided 12 rounds (D1 10, D3 2), agreeing with the LLM in 90% · took 0 steps')).toBeTruthy();
  });

  it('says why an arm ran Standard, and how many trials a switch turned to Standard', () => {
    expect(agentModeText(arm({ agentMode: 'standard', source: 'forced_standard', reason: 'admin_off' }))).toBe('Agent mode: Standard (the administrator had turned the decision model off)');
    expect(agentModeText(arm({ agentMode: 'standard', reason: 'compare' }))).toBe('Agent mode: Standard (its policy says Compare, and a benchmark arm runs one mode)');
    expect(decisionArmLines(arm({ agentMode: 'standard', reason: 'no_key' }))).toEqual([]);
    expect(agentModeText(arm({ live: ['d3'], trials: { decisionModel: 2, forcedStandard: 1, reasons: { no_key: 1 } } }))).toBe('Agent mode: Decision model, live points: d3; 1 trial ran Standard (the decision backend had no key: 1)');
    expect(decisionArmLines(arm({ d1: { asked: 0, answered: 0, agreement: rate(0, 0) } }))[1]).toBe('D1 agreed with the LLM in no comparable round yet');
  });
});
