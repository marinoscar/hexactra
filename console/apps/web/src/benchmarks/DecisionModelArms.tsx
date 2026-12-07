import { Paper, Stack, Typography } from '@mui/material';

import type { DecisionArm, Scorecard } from '../types/benchmarks';

// E62.17 (#1460): each arm's agent mode and the decision model's numbers. Shown only when an arm's policy asked for the decision model
// when the benchmark was created; a benchmark whose arms are all Standard shows nothing here. The words match the report's PDF
// (`apps/api/src/benchmark/decision-arm-text.ts`).

const REASONS: Record<NonNullable<DecisionArm['reason']>, string> = {
  admin_off: 'the administrator had turned the decision model off',
  no_key: 'the decision backend had no key',
  user_off: 'your own decision model switch was off',
  compare: 'its policy says Compare, and a benchmark arm runs one mode',
};

const pct = (v: number | null): string => (v === null ? '-' : `${Math.round(v * 1000) / 10}%`);
const ms = (v: number | null): string => (v === null ? '-' : `${Math.round(v)} ms`);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Agent mode: Decision model, shadow" / "…, live points: d3" / "Agent mode: Standard (why)". */
export function agentModeText(a: DecisionArm): string {
  if (a.agentMode === 'standard') return `Agent mode: Standard (${a.reason ? REASONS[a.reason] : 'its policy says Standard'})`;
  const reasons = Object.entries(a.trials.reasons)
    .map(([r, n]) => `${REASONS[r as 'admin_off' | 'no_key']}: ${n}`)
    .join(', ');
  const forced = a.trials.forcedStandard ? `; ${plural(a.trials.forcedStandard, 'trial')} ran Standard (${reasons})` : '';
  return `Agent mode: Decision model, ${a.live.length ? `live points: ${a.live.join(', ')}` : 'shadow'}${forced}`;
}

/** The decision model's numbers, one line each; empty for an arm that ran Standard. */
export function decisionArmLines(a: DecisionArm): string[] {
  if (a.agentMode !== 'decision_model') return [];
  const agreement = a.d1.agreement.n ? `${pct(a.d1.agreement.value)} (${a.d1.agreement.k} of ${a.d1.agreement.n} rounds)` : 'no comparable round yet';
  const would = a.wouldAct.agreement.n ? `, agreeing with the LLM in ${pct(a.wouldAct.agreement.value)}` : '';
  return [
    `${plural(a.calls, 'decision call')} (${a.failures} failed) · latency p50 ${ms(a.latencyMs.p50)}, p95 ${ms(a.latencyMs.p95)} · estimated cost $${a.estimatedCostUsd.toFixed(4)}`,
    `D1 agreed with the LLM in ${agreement}`,
    `Would have decided ${plural(a.wouldAct.rounds, 'round')} (D1 ${a.wouldAct.d1}, D3 ${a.wouldAct.d3})${would} · took ${plural(a.acted, 'step')}`,
  ];
}

export function DecisionModelArms({ scorecard }: { scorecard: Scorecard }) {
  const arms = scorecard.policies.filter((p) => p.decisionModel);
  if (!arms.length) return null;
  return (
    <Paper variant="outlined" component="section" aria-label="Decision model" sx={{ p: { xs: 1.5, sm: 2 } }} data-testid="decision-model-arms">
      <Typography variant="h6" component="h2" sx={{ mb: 0.5 }}>
        Decision model
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        Its cost is an estimate from the backend&apos;s published price and is not in the cost above. Agreement compares its D1 pick with the LLM&apos;s own step in the same round.
      </Typography>
      <Stack spacing={1}>
        {arms.map((p) => (
          <div key={p.ref} data-testid="decision-model-arm">
            <Typography variant="subtitle2" sx={{ overflowWrap: 'anywhere' }}>
              {p.label}
            </Typography>
            {[agentModeText(p.decisionModel!), ...decisionArmLines(p.decisionModel!)].map((line) => (
              <Typography key={line} variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                {line}
              </Typography>
            ))}
          </div>
        ))}
      </Stack>
    </Paper>
  );
}
