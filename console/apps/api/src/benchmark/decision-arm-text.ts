// A benchmark arm's agent mode and decision-model numbers in words (E62.17, #1460), for the report's PDF. The web page has the same words
// (`apps/web/src/benchmarks/DecisionModelArms.tsx`). Only an arm with a `decisionModel` block has a line.
import type { DecisionArm } from './decision-arm.schemas';

const REASONS: Record<NonNullable<DecisionArm['reason']>, string> = {
  admin_off: 'the administrator had turned the decision model off',
  no_key: 'the decision backend had no key',
  user_off: 'your own decision model switch was off',
  compare: 'its policy says Compare, and a benchmark arm runs one mode',
};

const pct = (v: number | null): string => (v === null ? '-' : `${Math.round(v * 1000) / 10}%`);
const ms = (v: number | null): string => (v === null ? '-' : `${Math.round(v)} ms`);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Agent mode: Decision model, shadow" / "Agent mode: Decision model, live points: d3" / "Agent mode: Standard (why)". */
export function agentModeLine(a: DecisionArm): string {
  if (a.agentMode === 'standard') return `Agent mode: Standard (${a.reason ? REASONS[a.reason] : 'its policy says Standard'})`;
  const reasons = Object.entries(a.trials.reasons)
    .map(([r, n]) => `${REASONS[r as 'admin_off' | 'no_key']}: ${n}`)
    .join(', ');
  const forced = a.trials.forcedStandard ? `; ${plural(a.trials.forcedStandard, 'trial')} ran Standard (${reasons})` : '';
  return `Agent mode: Decision model, ${a.live.length ? `live points: ${a.live.join(', ')}` : 'shadow'}${forced}`;
}

/** The arm's decision-model numbers in one line; null for an arm that ran Standard. */
export function decisionArmLine(a: DecisionArm): string | null {
  if (a.agentMode !== 'decision_model') return null;
  const agreement = a.d1.agreement.n ? `${pct(a.d1.agreement.value)} (${a.d1.agreement.k} of ${a.d1.agreement.n})` : 'no comparable round';
  const would = a.wouldAct.agreement.n ? `, agreeing with the LLM in ${pct(a.wouldAct.agreement.value)}` : '';
  return (
    `${plural(a.calls, 'decision call')} (${a.failures} failed), latency p50 ${ms(a.latencyMs.p50)} / p95 ${ms(a.latencyMs.p95)}, estimated cost $${a.estimatedCostUsd.toFixed(4)}; ` +
    `D1 agreed with the LLM in ${agreement}; would have decided ${plural(a.wouldAct.rounds, 'round')} (D1 ${a.wouldAct.d1}, D3 ${a.wouldAct.d3})${would}; took ${plural(a.acted, 'step')}`
  );
}
