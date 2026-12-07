// E62.18 (#1471): the thresholds every decision-model run acts on. A row of the calibrated table is provisional until E62.7 measures it on
// recorded rounds, and the gate lets a provisional point only watch (shadow: asked and recorded, the LLM decides). The owner's decision
// (2026-12-07): a run whose agent mode is the decision model ACTS, in benchmarks and in the owner's runs alike; switching it On is what
// says so. The τ is unchanged (the row's own); `provisional` only says it is not yet measured, and E62.7 replaces it with a measured one.
//
// What still holds, in the gate and not in a threshold: a decision acts only at p ≥ τ with both orders agreeing and the companion's yes ≥
// 0.7; never a commit-class action; at most DECISION_STREAK_MAX steps in a row; every action through `executeTool` (Stop, Pause, the gates);
// the administrator's kill switch read every round; and the run's agent mode (Standard runs bind no gate at all).
import { decisionThresholdsFor, type DecisionThresholdsLookup } from '@marinoscar/hexactra-agent';

/** The calibrated table's row with `provisional` read as false (τ unchanged); null where the table has no row. Never throws. */
export function actingThresholds(lookup: DecisionThresholdsLookup = decisionThresholdsFor): DecisionThresholdsLookup {
  return (backend, modelVersion) => {
    let row;
    try {
      row = lookup(backend, modelVersion);
    } catch {
      return null;
    }
    if (!row) return null;
    return { ...row, provisional: false, source: `${row.source}; acts before calibration (E62.18)` };
  };
}

/** The lookup every decision-model run resolves its live points with and its gate reads (E62.18). */
export const ACTING_THRESHOLDS: DecisionThresholdsLookup = actingThresholds();
