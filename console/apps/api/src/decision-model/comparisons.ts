// Comparing the two agent modes on the owner's own task (E62.12, #1407; decision record `console/docs/decisions/decision-model.md`,
// "Comparing the modes"; threat model `console/docs/security-decision-model.md`, "Paired comparison acts twice"). The pure rules: which
// mode a run of a comparison takes, which arm a run is, and the order of the next comparison. No I/O.

/** `alternate`: a task in Compare mode, each run the other mode. `paired`: Compare now, two runs back to back. */
export type ComparisonKind = 'alternate' | 'paired';
/** The run's place in its comparison. */
export type ComparisonArm = 'first' | 'second';
/** A mode a run actually runs: `compare` is never one. */
export type ConcreteMode = 'standard' | 'decision_model';
/** Which mode runs first. */
export type ComparisonOrder = 'standard_first' | 'decision_model_first';

export const COMPARISON_KINDS = ['alternate', 'paired'] as const satisfies readonly ComparisonKind[];
export const COMPARISON_ORDERS = ['standard_first', 'decision_model_first'] as const satisfies readonly ComparisonOrder[];
/** A paired comparison's statuses: the first run live (the second queued), the second live, both ended, ended early, never started. */
export const PAIRED_STATUSES = ['first_running', 'second_running', 'done', 'stopped', 'failed'] as const;
export type PairedStatus = (typeof PAIRED_STATUSES)[number];
/** An alternate comparison: one run so far (`open`) or two (`done`). */
export const ALTERNATE_STATUSES = ['open', 'done'] as const;
export type ComparisonStatus = PairedStatus | (typeof ALTERNATE_STATUSES)[number];
/** A paired comparison that may still start or run a run. */
export const LIVE_PAIRED_STATUSES = ['first_running', 'second_running'] as const satisfies readonly PairedStatus[];
/** Why a paired comparison ended early. */
export type ComparisonStopReason = 'owner_stopped' | 'unknown_outcome' | 'task_deleted' | 'start_failed';

export function otherMode(mode: ConcreteMode): ConcreteMode {
  return mode === 'standard' ? 'decision_model' : 'standard';
}

/** A stored order; a value this build does not know reads as `standard_first`. */
export function readOrder(raw: unknown): ComparisonOrder {
  return raw === 'decision_model_first' ? 'decision_model_first' : 'standard_first';
}

/** The mode an arm runs under an order. */
export function armMode(order: unknown, arm: ComparisonArm): ConcreteMode {
  const first: ConcreteMode = readOrder(order) === 'decision_model_first' ? 'decision_model' : 'standard';
  return arm === 'first' ? first : otherMode(first);
}

/** Which arm of the comparison the run is; null when it is neither. */
export function comparisonArmOf(c: { firstRunId: string | null; secondRunId: string | null }, runId: string): ComparisonArm | null {
  if (c.firstRunId === runId) return 'first';
  if (c.secondRunId === runId) return 'second';
  return null;
}

/**
 * The next alternate run's turn, from the task's last alternate comparison: the second arm of an open one (the other mode), else the first
 * arm of a new one, which repeats the last first mode so the runs go A, B, A, B. The first ever runs Standard.
 */
export function alternateNext(last: { order: string; status: string; secondRunId: string | null } | null): { arm: ComparisonArm; order: ComparisonOrder; mode: ConcreteMode } {
  if (!last) return { arm: 'first', order: 'standard_first', mode: 'standard' };
  const order = readOrder(last.order);
  if (last.status === 'open' && last.secondRunId === null) return { arm: 'second', order, mode: armMode(order, 'second') };
  return { arm: 'first', order, mode: armMode(order, 'first') };
}

/** A paired comparison's order: the other one from the task's last paired comparison (the order alternates); the first ever is Standard first. */
export function nextPairedOrder(last: { order: string } | null): ComparisonOrder {
  if (!last) return 'standard_first';
  return readOrder(last.order) === 'standard_first' ? 'decision_model_first' : 'standard_first';
}
