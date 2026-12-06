// The decision gate's thresholds (E62.9, #1404; decision record console/docs/decisions/decision-model.md, "Thresholds", "Pinned versions";
// threat model "Model drift"). Calibrated constants per backend and pinned model version, never an owner knob. A version with no entry here
// is never live: the gate asks and records it in shadow only. A version change re-runs the offline replay (E62.4) before a row ships.
// E62.10 (#1405): a point acts only on a row that is NOT provisional for it (`isPointCalibrated`); a provisional row is evaluated in shadow.
import type { DecisionPoint } from './ports/decision-gate';

/** τ per question type, for one backend and model version. */
export interface DecisionThresholds {
  /** D1: the lower probability of the two shuffled orders must be at least this to act. */
  d1: number;
  /** D3: the page type's probability must be at least this to route (a `loading` page to the wait, a banner to its close control). */
  d3: number;
  /** D5, the Knowledge Graph (E62.10): a replay's `judge` answer, a re-found mark and a mismatch's class must be at least this. Absent: never live. */
  judge?: number;
  /**
   * True until the calibration issue (E62.7) replaces the row with measured values: then no point of the row acts (shadow only). A list
   * names the points still provisional (the others were measured). False: every point with a τ is calibrated.
   */
  provisional: boolean | readonly DecisionPoint[];
  /** Where the numbers come from. */
  source: string;
}

/**
 * The table, keyed `<backend>/<model version>` exactly as the adapter reports them (`DecisionResult.backend`, `.modelVersion`). A reply
 * naming another version (a dated snapshot of the model) has no row, so it runs in shadow until its row is added.
 */
export const DECISION_THRESHOLDS: Readonly<Record<string, DecisionThresholds>> = Object.freeze({
  'openai/gpt-6-luna': { d1: 0.91, d3: 0.91, judge: 0.91, provisional: true, source: 'E62.4 smoke replay (conservative); replaced by E62.7' },
});

/** The yes/no band (white paper §7.6, TypeSafe's bands): a `yes` at or above this is yes; anything else (the 0.3–0.7 band too) hands back. */
export const DECISION_YES_MIN = 0.7;

/** The τ used to EVALUATE an uncalibrated version in shadow (what it would have done). It never makes a version live. */
export const DECISION_SHADOW_TAU = 0.91;

/** The row for a backend's model version, or null: then the gate never acts on it. */
export function decisionThresholdsFor(backend: string, modelVersion: string): DecisionThresholds | null {
  return Object.prototype.hasOwnProperty.call(DECISION_THRESHOLDS, `${backend}/${modelVersion}`) ? DECISION_THRESHOLDS[`${backend}/${modelVersion}`]! : null;
}

/** How a gate finds a version's row: {@link decisionThresholdsFor} in production; a test passes its own (never a setting). */
export type DecisionThresholdsLookup = (backend: string, modelVersion: string) => DecisionThresholds | null;

/** A point's τ in a row: D1's, D3's, D5's (`judge`); D2 is the yes band. Null when the row has none for it. */
export function pointThreshold(row: DecisionThresholds | null, point: DecisionPoint): number | null {
  if (!row) return null;
  const t = point === 'd1' ? row.d1 : point === 'd3' ? row.d3 : point === 'judge' ? row.judge : DECISION_YES_MIN;
  return typeof t === 'number' && Number.isFinite(t) ? t : null;
}

/** Whether a row may make `point` act: it has a τ for it and is not provisional for it. A provisional row is shadow only. */
export function isPointCalibrated(row: DecisionThresholds | null, point: DecisionPoint | null): boolean {
  if (!row || point === null || pointThreshold(row, point) === null) return false;
  if (row.provisional === true) return false;
  return !(Array.isArray(row.provisional) && (row.provisional as readonly DecisionPoint[]).includes(point));
}
