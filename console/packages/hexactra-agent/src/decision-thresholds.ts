// The decision gate's thresholds (E62.9, #1404; decision record console/docs/decisions/decision-model.md, "Thresholds", "Pinned versions";
// threat model "Model drift"). Calibrated constants per backend and pinned model version, never an owner knob. A version with no entry here
// is never live: the gate asks and records it in shadow only. A version change re-runs the offline replay (E62.4) before a row ships.

/** τ per question type, for one backend and model version. */
export interface DecisionThresholds {
  /** D1: the lower probability of the two shuffled orders must be at least this to act. */
  d1: number;
  /** D3: the page type's probability must be at least this to route (a `loading` page to the wait). */
  d3: number;
  /** True until the calibration issue (E62.7) replaces the row with measured values. */
  provisional: boolean;
  /** Where the numbers come from. */
  source: string;
}

/**
 * The table, keyed `<backend>/<model version>` exactly as the adapter reports them (`DecisionResult.backend`, `.modelVersion`). A reply
 * naming another version (a dated snapshot of the model) has no row, so it runs in shadow until its row is added.
 */
export const DECISION_THRESHOLDS: Readonly<Record<string, DecisionThresholds>> = Object.freeze({
  'openai/gpt-6-luna': { d1: 0.91, d3: 0.91, provisional: true, source: 'E62.4 smoke replay (conservative); replaced by E62.7' },
});

/** The yes/no band (white paper §7.6, TypeSafe's bands): a `yes` at or above this is yes; anything else (the 0.3–0.7 band too) hands back. */
export const DECISION_YES_MIN = 0.7;

/** The τ used to EVALUATE an uncalibrated version in shadow (what it would have done). It never makes a version live. */
export const DECISION_SHADOW_TAU = 0.91;

/** The row for a backend's model version, or null: then the gate never acts on it. */
export function decisionThresholdsFor(backend: string, modelVersion: string): DecisionThresholds | null {
  return Object.prototype.hasOwnProperty.call(DECISION_THRESHOLDS, `${backend}/${modelVersion}`) ? DECISION_THRESHOLDS[`${backend}/${modelVersion}`]! : null;
}
