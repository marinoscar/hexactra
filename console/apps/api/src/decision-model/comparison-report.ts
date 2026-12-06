// The comparison view's numbers (E62.13, #1408; white paper §7.5, "The comparison view"; decision record
// `console/docs/decisions/decision-model.md`). Pure functions over server rows: the run rows (`runs`), their step rows (`run_steps`),
// the decision gate's record (`dm_decisions`), the decision model's usage (`dm_run_usage`, an ESTIMATE), the questions asked of the owner
// (`questions`) and the Knowledge Graph's replayed step numbers (`runs.transcript.kgraphStepSeqs`). Never `reasoning`, never a model: every
// number is a count or a sum of recorded facts. The I/O is `comparison-report.service.ts`.
import { overlaps, percentile, wilson } from '../benchmark/scorecard';
import type { Rate } from '../benchmark/scorecard.schemas';
import { STEP_DECIDERS, type DeciderCounts } from './step-decider';

export * from './step-decider';

/**
 * Hand-backs to the LLM by reason: one per round the decision model was asked and did not act (every row of a round carries the same
 * code, so a round counts once). Sorted by count, then by reason.
 */
export function handBacksOf(rows: readonly { round: number; acted: boolean; handBack: string | null }[]): { reason: string; count: number }[] {
  const byRound = new Map<number, string>();
  const acted = new Set<number>();
  for (const r of rows) {
    if (r.acted) acted.add(r.round);
    else if (r.handBack && !byRound.has(r.round)) byRound.set(r.round, r.handBack);
  }
  const tally = new Map<string, number>();
  for (const [round, reason] of byRound) if (!acted.has(round)) tally.set(reason, (tally.get(reason) ?? 0) + 1);
  return [...tally.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/** A stall the harness answered: its own "Stalled: …" note (a nudge, a question or the end), or an escalation's routing step. */
export function isStallStep(s: { kind: string; summary?: string | null; args?: unknown }): boolean {
  if (s.kind === 'note') return typeof s.summary === 'string' && s.summary.startsWith('Stalled:');
  if (s.kind === 'routing') return !!s.args && typeof s.args === 'object' && (s.args as { kind?: unknown }).kind === 'escalate';
  return false;
}

/** Whether two stored values are the same value (key order of an object does not matter). */
function sameValue(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}
function canonical(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v as object)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

export interface OutputsComparison {
  /** Whether the runs had outputs to compare (the first run's definitions, as it started). */
  declared: boolean;
  /** True when every output has the same stored value in both runs; null when either run has not stored its outputs. */
  equal: boolean | null;
  /** Per output: its key and label, and whether the values are equal (null when either is missing). Never a value. */
  keys: { key: string; label: string; equal: boolean | null }[];
}

/** The task outputs of two runs, equal or different, per definition of the first run (values are compared on the server and never returned). */
export function compareOutputs(spec: unknown, a: unknown, b: unknown): OutputsComparison {
  const defs = Array.isArray(spec) ? (spec as { key?: unknown; label?: unknown }[]).filter((d) => typeof d?.key === 'string') : [];
  if (defs.length === 0) return { declared: false, equal: null, keys: [] };
  const stored = (raw: unknown): Record<string, { value?: unknown }> | null => (raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, { value?: unknown }>) : null);
  const sa = stored(a);
  const sb = stored(b);
  const keys = defs.map((d) => {
    const key = d.key as string;
    const label = typeof d.label === 'string' ? d.label : key;
    const va = sa?.[key];
    const vb = sb?.[key];
    return { key, label, equal: !va || !vb ? null : sameValue(va.value, vb.value) };
  });
  const equal = !sa || !sb ? null : keys.every((k) => k.equal === true);
  return { declared: true, equal, keys };
}

// ---- The Modes tab: each measure per mode, read as better, worse or within noise ----

/** The measures the Modes tab compares, and which way is better. */
export const MODE_MEASURES = {
  successRate: 'higher',
  workingMs: 'lower',
  modelMs: 'lower',
  modelCalls: 'lower',
  totalTokens: 'lower',
  costUsd: 'lower',
  decisionModelCostUsd: 'lower',
  steps: 'lower',
  stalls: 'lower',
  escalations: 'lower',
  questions: 'lower',
  takeovers: 'lower',
} as const satisfies Record<string, 'higher' | 'lower'>;
export type ModeMeasure = keyof typeof MODE_MEASURES;
export const MODE_MEASURE_KEYS = Object.keys(MODE_MEASURES) as ModeMeasure[];

/** better | worse | same (no change) | within_noise (the spreads overlap) | null (a side has no run). The benchmark's words. */
export type ModeVerdict = 'better' | 'worse' | 'same' | 'within_noise' | null;

/** One finished run of a task, as the Modes tab reads it. */
export interface ModeRun {
  mode: 'standard' | 'decision_model';
  status: string;
  workingMs: number;
  modelMs: number;
  modelCalls: number;
  totalTokens: number;
  costUsd: number;
  costKnown: boolean;
  decisionModelCostUsd: number;
  steps: number;
  stalls: number;
  escalations: number;
  questions: number;
  takeovers: number;
  deciders: DeciderCounts;
}

/** A measure over one mode's runs: the median and its spread (the 25th to 75th percentile, by nearest rank). */
export interface MeasureSpread {
  n: number;
  median: number | null;
  low: number | null;
  high: number | null;
}

export interface ModeSide {
  runs: number;
  succeeded: number;
  /** The success rate and its Wilson 95% interval, as the benchmark reads it. */
  successRate: Rate;
  costKnown: boolean;
  measures: Record<Exclude<ModeMeasure, 'successRate'>, MeasureSpread>;
  deciders: DeciderCounts;
}

export interface ModeDelta {
  measure: ModeMeasure;
  better: 'higher' | 'lower';
  standard: number | null;
  decisionModel: number | null;
  /** decision model − standard. */
  delta: number | null;
  verdict: ModeVerdict;
}

const round = (v: number, usd: boolean) => (usd ? Math.round(v * 1e6) / 1e6 : Math.round(v * 1e3) / 1e3);

/** The median as the benchmark computes it (`median`: the mean of the two middle values of an even list). */
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function spreadOf(values: readonly number[], usd = false): MeasureSpread {
  const med = medianOf(values);
  // One run has no spread: its interval is unknown, so nothing is read from it alone (never a win on one pair).
  const lo = values.length >= 2 ? percentile(values, 0.25) : null;
  const hi = values.length >= 2 ? percentile(values, 0.75) : null;
  return { n: values.length, median: med === null ? null : round(med, usd), low: lo === null ? null : round(lo, usd), high: hi === null ? null : round(hi, usd) };
}

export function modeSideOf(runs: readonly ModeRun[]): ModeSide {
  const succeeded = runs.filter((r) => r.status === 'succeeded').length;
  const col = (pick: (r: ModeRun) => number) => runs.map(pick);
  const deciders: DeciderCounts = { llm: 0, decision_model: 0, procedure: 0 };
  for (const r of runs) for (const d of STEP_DECIDERS) deciders[d] += r.deciders[d];
  return {
    runs: runs.length,
    succeeded,
    successRate: wilson(succeeded, runs.length),
    costKnown: runs.every((r) => r.costKnown),
    measures: {
      workingMs: spreadOf(col((r) => r.workingMs)),
      modelMs: spreadOf(col((r) => r.modelMs)),
      modelCalls: spreadOf(col((r) => r.modelCalls)),
      totalTokens: spreadOf(col((r) => r.totalTokens)),
      costUsd: spreadOf(col((r) => r.costUsd), true),
      decisionModelCostUsd: spreadOf(col((r) => r.decisionModelCostUsd), true),
      steps: spreadOf(col((r) => r.steps)),
      stalls: spreadOf(col((r) => r.stalls)),
      escalations: spreadOf(col((r) => r.escalations)),
      questions: spreadOf(col((r) => r.questions)),
      takeovers: spreadOf(col((r) => r.takeovers)),
    },
    deciders,
  };
}

/**
 * The benchmark's rule (`deltaOf` and `overlaps`, `benchmark/scorecard.ts`; console docs/benchmark.md, "Comparing with a baseline"): a
 * change whose two intervals overlap is within noise, and is never read as better or worse; otherwise it is better or worse by which
 * way the measure is better; no change is `same`. A rate's interval is its Wilson 95% interval; a median's is the spread of its runs
 * (25th to 75th percentile). A median over fewer than 2 runs has no interval and reads as within noise: nothing is called a win on one pair.
 */
export function verdictOf(better: 'higher' | 'lower', current: number | null, baseline: number | null, intervals: [Pick<Rate, 'low' | 'high'>, Pick<Rate, 'low' | 'high'>]): { delta: number | null; verdict: ModeVerdict } {
  if (current === null || baseline === null) return { delta: null, verdict: null };
  const delta = Math.round((current - baseline) * 1e9) / 1e9;
  if (delta === 0) return { delta, verdict: 'same' };
  const noise = overlaps(intervals[0] as Rate, intervals[1] as Rate);
  if (noise !== false) return { delta, verdict: 'within_noise' };
  const improved = better === 'higher' ? delta > 0 : delta < 0;
  return { delta, verdict: improved ? 'better' : 'worse' };
}

export interface ModesView {
  standard: ModeSide;
  decisionModel: ModeSide;
  deltas: ModeDelta[];
}

/** Each measure per mode over a task's finished runs, and the decision model's change against Standard, read by the benchmark's rule. */
export function modesOf(runs: readonly ModeRun[]): ModesView {
  const standard = modeSideOf(runs.filter((r) => r.mode === 'standard'));
  const decisionModel = modeSideOf(runs.filter((r) => r.mode === 'decision_model'));
  const deltas: ModeDelta[] = MODE_MEASURE_KEYS.map((measure) => {
    const better = MODE_MEASURES[measure];
    if (measure === 'successRate') {
      const v = verdictOf(better, decisionModel.successRate.value, standard.successRate.value, [decisionModel.successRate, standard.successRate]);
      return { measure, better, standard: standard.successRate.value === null ? null : round(standard.successRate.value, false), decisionModel: decisionModel.successRate.value === null ? null : round(decisionModel.successRate.value, false), ...v };
    }
    const s = standard.measures[measure];
    const d = decisionModel.measures[measure];
    return { measure, better, standard: s.median, decisionModel: d.median, ...verdictOf(better, d.median, s.median, [d, s]) };
  });
  return { standard, decisionModel, deltas };
}
