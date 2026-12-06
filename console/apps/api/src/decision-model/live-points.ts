// Which decision points act in a run (E62.10, #1405; decision record console/docs/decisions/decision-model.md, "Shadow first",
// "Thresholds"). Resolved ONCE, at the run's first advance, into the policy snapshot's `decisionModel.live`; never from a page, a model, a
// task or the owner's text. A point is live only when ALL of these hold:
//   1. the run's agent mode is `decision_model` (Standard has no snapshot field at all; `compare` stays shadow until E62.12);
//   2. the point is in `LIVE_POINTS`, the server's list we extend point by point once its go rule is met on the benchmark (paper §10);
//   3. the administrator's backend and model have thresholds that are NOT provisional for that point (`isPointCalibrated`).
// Today `LIVE_POINTS` is D3 (the page type) and `judge` (D5, the Knowledge Graph replay), and the only thresholds row is provisional until
// E62.7 measures it on phase 1 data: so nothing acts live in production yet. The code path is complete and tested with test-only
// non-provisional thresholds. The gate checks the answering version's row again at every question (a reply naming another version has
// its own row, or none).
import { decisionThresholdsFor, isPointCalibrated, type DecisionPoint, type DecisionThresholdsLookup } from '@marinoscar/hexactra-agent';

import type { AgentMode } from './resolve-agent-mode';

/** The points that may act, after their go rule (E62.10: the low-risk ones, whose sub-goal is already fixed). D1 and D2 come with E62.11. */
export const LIVE_POINTS: readonly DecisionPoint[] = Object.freeze(['d3', 'judge'] as const);

export interface LivePointsInput {
  mode: AgentMode;
  /** The administrator's backend and model (the pinned version thresholds are stored with). */
  backend: string;
  model: string;
  /** For tests only: another server list or thresholds table. Never a setting. */
  livePoints?: readonly DecisionPoint[];
  thresholds?: DecisionThresholdsLookup;
}

/** The run's live points, in `LIVE_POINTS` order; empty for any mode but `decision_model`, or with no calibrated row. Never throws. */
export function resolveLivePoints(input: LivePointsInput): DecisionPoint[] {
  if (input.mode !== 'decision_model') return [];
  let row = null;
  try {
    row = (input.thresholds ?? decisionThresholdsFor)(input.backend, input.model) ?? null;
  } catch {
    row = null;
  }
  return (input.livePoints ?? LIVE_POINTS).filter((p) => isPointCalibrated(row, p));
}
