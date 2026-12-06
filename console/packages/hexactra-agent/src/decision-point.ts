// A decision point asked outside the loop's gate (E62.10, #1405; decision record console/docs/decisions/decision-model.md, "When it acts",
// "Shadow first"): D5, the Knowledge Graph replay's `judge` step, its re-find and the class of a mismatch, which the replay asks while it
// walks a procedure. Only with the host's `ports.decision` bound (a run whose snapshot says `decision_model` or `compare`): without it
// nothing here asks or records, and the caller does exactly what it did before. The kill switch is read before every question, Stop and
// Pause cut the call short, and a failure is null (the caller's own path decides). A point acts only when the snapshot lists it as live AND
// the answering model version's thresholds are calibrated for it (`isPointCalibrated`); otherwise the answer is recorded in shadow.
import type { DecisionQuestion, DecisionResult } from './ports/decision';
import { DECISION_ASK_TIMEOUT_MS, type DecisionGatePort, type DecisionPoint, type DecisionRecord } from './ports/decision-gate';
import { safeAsk } from './decision';
import { DECISION_SHADOW_TAU, decisionThresholdsFor, isPointCalibrated, pointThreshold } from './decision-thresholds';
import { decisionMemory } from './decision-gate';
import type { AnyContext } from './run-context';
import type { HarnessMemory } from './types';

/** What one out-of-loop decision-model call gave. */
export interface DecisionPointAnswer {
  /** The answers, or null (the call failed, timed out, was refused or was cut short): the caller's own path decides. */
  result: DecisionResult | null;
  /** Whether an answer may be acted on: the point is live for the run and calibrated for the answering version. False: shadow. */
  live: boolean;
  /** Whether the answering version's thresholds are calibrated for the point (false with the point listed: `not_calibrated`). */
  calibrated: boolean;
  /** The τ an answer must reach (the version's own, or the shadow τ to evaluate an uncalibrated version). */
  tau: number;
  latencyMs: number;
}

/** Whether the run asks the decision model at all (the port bound). Standard: false, and nothing else here is reached. */
export function decisionPointsBound(ctx: AnyContext): boolean {
  return Boolean(ctx.ports.decision);
}

/**
 * Asks one call for `point`. Null without the port, after Stop or Pause, or with the administrator's kill switch off: then nothing is
 * asked or recorded. Never throws.
 */
export async function askDecisionPoint(ctx: AnyContext, point: DecisionPoint, state: string, questions: DecisionQuestion[]): Promise<DecisionPointAnswer | null> {
  const gate: DecisionGatePort | undefined = ctx.ports.decision;
  if (!gate || questions.length === 0) return null;
  try {
    const { control } = ctx.ports;
    if (control.requested || control.pauseRequested) return null;
    if ((await gate.enabled().catch(() => false)) !== true) return null;
    const signal = AbortSignal.any([control.haltSignal, AbortSignal.timeout(gate.timeoutMs ?? DECISION_ASK_TIMEOUT_MS)]);
    const startedAt = ctx.ports.clock.now();
    const result = await safeAsk(gate.port, state, questions, signal);
    const latencyMs = result ? result.latencyMs : Math.max(0, ctx.ports.clock.now() - startedAt);
    if (control.requested || control.pauseRequested) return null;
    if (!result) decisionMemory(ctx).errors += 1;
    let row = null;
    try {
      row = result ? ((gate.thresholds ?? decisionThresholdsFor)(result.backend, result.modelVersion) ?? null) : null;
    } catch {
      row = null;
    }
    const calibrated = isPointCalibrated(row, point);
    return { result, live: gate.live.includes(point) && calibrated, calibrated, tau: pointThreshold(row, point) ?? DECISION_SHADOW_TAU, latencyMs };
  } catch {
    return null;
  }
}

/** One row of an out-of-loop question, without the fields {@link recordDecisionPoint} fills. */
export type DecisionPointRow = Pick<DecisionRecord, 'point' | 'answer' | 'p' | 'acted' | 'handBack' | 'tool'> & Partial<Pick<DecisionRecord, 'agree'>>;

/** Keeps the rows of one out-of-loop call (the round, the next step's `seq`, the backend and the latency filled in). Never throws. */
export async function recordDecisionPoint(ctx: AnyContext, answer: DecisionPointAnswer, rows: readonly DecisionPointRow[]): Promise<void> {
  const gate = ctx.ports.decision;
  if (!gate || rows.length === 0) return;
  const id = answer.result ?? { backend: gate.identity?.backend ?? 'unknown', model: gate.identity?.model ?? 'unknown', modelVersion: gate.identity?.modelVersion ?? 'unknown' };
  const base = { round: (ctx.memory as HarnessMemory).chunks ?? 0, seq: ctx.state.seq + 1, backend: id.backend, model: id.model, modelVersion: id.modelVersion, latencyMs: Math.round(answer.latencyMs), live: answer.live };
  try {
    await gate.record(rows.map((r) => ({ ...base, agree: null, ...r, handBack: r.acted ? null : r.handBack })));
  } catch {
    // The record is a side channel: a store that is down never changes the run.
  }
}
