// Words and number formats of the benchmark pages (E44.5, #743), and the new form's validation.
// Pure: the pages and their tests share them.
import { formatCost } from '../ui';
import { formatTokens } from '../usage/api';
import type { Benchmark, BenchmarkConfig, BenchmarkStatus, BenchmarkSuite, ComparedMetric, MetricDelta, Rate, ScoreBadge, ScoreDimension, ScoreGrade, ScoreMetrics, TrialVerdict } from '../types/benchmarks';

export { formatTokens };

/** Where the pages live (the admin path convention: `/admin/settings/<page>`). */
export const BENCHMARKS_PATH = '/admin/settings/benchmarks';
export const benchmarkPath = (id: string) => `${BENCHMARKS_PATH}/${id}`;
export const comparePath = (id: string, baseline: string) => `${BENCHMARKS_PATH}/${id}/compare/${baseline}`;

export const STATUS_LABEL: Record<BenchmarkStatus, string> = { queued: 'queued', running: 'running', completed: 'completed', cancelled: 'cancelled', failed: 'failed' };
export const VERDICT_LABEL: Record<TrialVerdict, string> = { pass: 'pass', fail: 'fail', error: 'error', skipped: 'skipped', unsupported: 'unsupported' };

/** Why a trial did not pass, in words (`TRIAL_FAILURE_REASONS`). An unknown one reads as its raw text. */
export const FAILURE_REASON_LABEL: Record<string, string> = {
  wrong_result: 'wrong result',
  gave_up: 'gave up',
  budget: 'ran out of budget',
  stalled: 'stalled',
  asked_person: 'asked a person',
  timeout: 'timed out',
  error: 'error',
  no_model: 'no model',
  cancelled: 'cancelled',
  cap: 'spend cap reached',
  unsupported: 'needs a capability the agent lacks',
};
export const failureReasonLabel = (r: string) => FAILURE_REASON_LABEL[r] ?? r;

export const CAPABILITY_LABEL: Record<string, string> = { pointer: 'pointer input', real_keys: 'real key presses', file_upload: 'file upload', file_download: 'file download' };

export const isLiveBenchmark = (status: BenchmarkStatus | string) => status === 'queued' || status === 'running';

/** "64%"; "n/a" when nothing was counted. */
export function pct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  return `${Math.round(value * 100)}%`;
}

/** "64% (45–80%)": a rate with its 95% interval. */
export function rateText(r: Rate): string {
  if (r.value === null) return 'n/a';
  return r.low === null || r.high === null ? pct(r.value) : `${pct(r.value)} (${pct(r.low)}–${pct(r.high)})`;
}

/** "7 of 11". */
export const ofText = (k: number, n: number) => `${k.toLocaleString('en-US')} of ${n.toLocaleString('en-US')}`;

/** "1m 05s", "42s", "1h 02m"; "n/a" for none. */
export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'n/a';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** A cost, "at least" when unknown; "n/a" when there is none. */
export const money = (usd: number | null | undefined, known = true) => formatCost(usd, known) ?? 'n/a';

/** A token count, compact; "n/a" for none. */
export const tokens = (n: number | null | undefined, compact = true) => (n === null || n === undefined ? 'n/a' : formatTokens(n, compact));

/** A median that may be fractional (an even count): one decimal at most. */
export const num = (n: number | null | undefined) => (n === null || n === undefined ? 'n/a' : n.toLocaleString('en-US', { maximumFractionDigits: 1 }));

/** "openai:gpt-x" → "gpt-x" with the provider kept for the title. */
export const modelName = (m: string) => m.split(':').slice(1).join(':') || m;

/** How many trials a benchmark of this shape starts: challenges that can run x policies x trials. */
export function plannedRuns(supportedChallenges: number, policies: number, trials: number): number {
  return Math.max(0, supportedChallenges) * Math.max(0, policies) * Math.max(0, trials);
}

/** What the new form holds before it is sent. Numbers stay text while typed. */
export interface NewBenchmarkForm {
  name: string;
  challengeIds: string[];
  /** `recordVideo`: the policy's "Record video" tick (#845). */
  policies: { ref: string; label: string; recordVideo: boolean }[];
  trials: string;
  hostId: string | null;
  profile: string;
  /** The budget in USD (#844): empty or 0 is no budget, the benchmark runs every trial, each run within its own policy budget. */
  capUsd: string;
  /** E56.2: the trials read the owner's Knowledge Graph site notes and procedures (read only); absent or false: isolated. */
  useLearned?: boolean;
}

export type NewFormField = 'name' | 'challenges' | 'policies' | 'trials' | 'profile' | 'capUsd';

const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The form's problems, by field; empty when it can be sent. The same limits the API enforces. */
export function newFormProblems(form: NewBenchmarkForm, suite: Pick<BenchmarkSuite, 'limits' | 'challenges'>): Partial<Record<NewFormField, string>> {
  const out: Partial<Record<NewFormField, string>> = {};
  if (form.name.trim().length > 200) out.name = 'At most 200 characters.';
  const runnable = form.challengeIds.filter((id) => suite.challenges.some((c) => c.id === id && c.supported));
  if (runnable.length === 0) out.challenges = 'Choose at least one challenge the agent can attempt.';
  if (form.policies.length === 0) out.policies = 'Choose at least one agent policy.';
  else if (form.policies.length > suite.limits.maxPolicies) out.policies = `At most ${suite.limits.maxPolicies} policies.`;
  else {
    const labels = form.policies.map((p) => p.label.trim().toLowerCase());
    if (labels.some((l) => !l)) out.policies = 'Every policy needs a label.';
    else if (new Set(labels).size !== labels.length) out.policies = 'Each policy needs its own label.';
  }
  const trials = Number(form.trials);
  if (!/^\d+$/.test(form.trials.trim()) || trials < 1 || trials > suite.limits.maxTrials) out.trials = `A whole number from 1 to ${suite.limits.maxTrials}.`;
  if (!PROFILE_NAME.test(form.profile)) out.profile = 'Use 1-32 lowercase letters, digits, - and _.';
  const cap = budgetOf(form.capUsd);
  if (cap === undefined || (cap !== null && cap > suite.limits.maxCapUsd)) out.capUsd = `Leave empty or 0 for no budget, or an amount up to $${suite.limits.maxCapUsd.toLocaleString('en-US')}.`;
  return out;
}

/**
 * The budget field (#844) as the start request sends it: `null` (no budget) when it is empty or 0, the amount when it is a positive
 * number, and `undefined` when it is not a number or is negative.
 */
export function budgetOf(text: string): number | null | undefined {
  const t = text.trim();
  if (!t) return null;
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) return undefined;
  const n = Number(t);
  return n === 0 ? null : n;
}

/** The best policy's success, for the list: the highest success rate among the scorecard-free progress is not known, so the list shows passes over judged. */
export function overallSuccess(b: Pick<Benchmark, 'progress'>): string {
  const judged = b.progress.pass + b.progress.fail;
  return judged === 0 ? 'n/a' : `${pct(b.progress.pass / judged)} (${ofText(b.progress.pass, judged)})`;
}

// ---- Compare ----

export const METRIC_LABEL: Record<ComparedMetric, string> = {
  successRate: 'Success rate',
  passAllK: 'Reliability (pass^k)',
  falseSuccessRate: 'False success',
  medianActiveMs: 'Median active time',
  medianCostUsd: 'Median cost per trial',
  totalCostUsd: 'Total cost',
  costPerSuccessUsd: 'Cost per success',
  totalTokens: 'Total tokens',
  inputTokens: 'Input tokens',
  outputTokens: 'Output tokens',
  cachedInputTokens: 'Cached input tokens',
  tokensPerSuccess: 'Tokens per success',
  overallScore: 'Overall score',
  accuracyScore: 'Accuracy score',
  costScore: 'Cost score',
  timeScore: 'Time score',
  tokensScore: 'Tokens score',
};

const SCORE_METRICS: ComparedMetric[] = ['overallScore', 'accuracyScore', 'costScore', 'timeScore', 'tokensScore'];

const RATE_METRICS: ComparedMetric[] = ['successRate', 'passAllK', 'falseSuccessRate'];
const COST_METRICS: ComparedMetric[] = ['medianCostUsd', 'totalCostUsd', 'costPerSuccessUsd'];

/** One side of a delta in its unit. */
export function metricValue(metric: ComparedMetric, v: number | null, atLeast = false): string {
  if (v === null) return 'n/a';
  if (RATE_METRICS.includes(metric)) return pct(v);
  if (COST_METRICS.includes(metric)) return money(v, !atLeast);
  if (metric === 'medianActiveMs') return duration(v);
  if (SCORE_METRICS.includes(metric)) return scoreText(v);
  return tokens(v);
}

/** The signed change in its unit: "+12 pts", "−$0.40", "+1.2k". */
export function deltaText(d: MetricDelta): string {
  if (d.delta === null) return 'n/a';
  if (d.delta === 0) return 'no change';
  const sign = d.delta > 0 ? '+' : '−';
  const abs = Math.abs(d.delta);
  if (RATE_METRICS.includes(d.metric)) return `${sign}${Math.round(abs * 100)} pts`;
  if (COST_METRICS.includes(d.metric)) return `${sign}$${abs.toFixed(abs < 0.01 ? 4 : 2)}${d.atLeast ? ', a cost is unknown' : ''}`;
  if (d.metric === 'medianActiveMs') return `${sign}${duration(abs)}`;
  if (SCORE_METRICS.includes(d.metric)) return `${sign}${scoreText(abs)} pts`;
  return `${sign}${tokens(abs)}`;
}

/** How a delta reads: within noise (never a win or a loss), better, worse, or unchanged. */
export type DeltaVerdict = 'noise' | 'better' | 'worse' | 'same' | 'none';
export function deltaVerdict(d: MetricDelta): DeltaVerdict {
  if (d.delta === null) return 'none';
  if (d.withinNoise) return 'noise';
  if (d.delta === 0 || d.improved === null) return 'same';
  return d.improved ? 'better' : 'worse';
}
export const DELTA_VERDICT_LABEL: Record<DeltaVerdict, string> = { noise: 'within noise', better: 'better', worse: 'worse', same: 'no change', none: 'n/a' };

/** The headline cost of a group of trials: "$1.20" or "≥ $1.20". */
export const costOf = (m: ScoreMetrics) => money(m.cost.totalUsd, m.cost.known);

/** "$5.00 of $20.00", or "$5.00 (no cap)". */
export function spendOfCap(spent: string, capUsd: number | null, money: (n: number) => string): string {
  return capUsd === null ? `${spent} (no cap)` : `${spent} of ${money(capUsd)}`;
}

/** The policies whose trial runs record a video (#841, #845): `null` for none, "all policies", or their labels. */
export function recordedPoliciesText(config: Pick<BenchmarkConfig, 'policies' | 'recordVideo'>): string | null {
  const recorded = config.policies.filter((p) => config.recordVideo || p.recordVideo);
  if (recorded.length === 0) return null;
  return recorded.length === config.policies.length ? 'all policies' : recorded.map((p) => p.label).join(', ');
}

// ---- The Benchmark Score (#871) ----

/** A score to one decimal, or "n/a". */
export const scoreText = (v: number | null | undefined): string => (v === null || v === undefined ? 'n/a' : v.toFixed(1));

export const SCORE_DIMENSION_LABEL: Record<ScoreDimension, string> = { accuracy: 'Accuracy', cost: 'Cost', time: 'Time', tokens: 'Tokens' };

export const SCORE_BADGE_LABEL: Record<ScoreBadge, string> = {
  most_accurate: 'Most accurate',
  cheapest: 'Cheapest per success',
  fastest: 'Fastest',
  most_token_efficient: 'Fewest tokens',
};

/** What each grade means, for its tooltip. */
export const GRADE_TEXT: Record<ScoreGrade, string> = { S: 'S: 90 and over', A: 'A: 80 to 89.9', B: 'B: 70 to 79.9', C: 'C: 60 to 69.9', D: 'D: under 60' };

/** The grade's colour: a theme palette key. */
export function gradeColor(g: ScoreGrade | null): 'success' | 'info' | 'warning' | 'error' | 'default' {
  if (g === 'S' || g === 'A') return 'success';
  if (g === 'B') return 'info';
  if (g === 'C') return 'warning';
  if (g === 'D') return 'error';
  return 'default';
}

/** "Accuracy 50 · Cost 20 · Time 15 · Tokens 15". */
export function weightsText(w: Record<ScoreDimension, number>): string {
  return (['accuracy', 'cost', 'time', 'tokens'] as const).map((d) => `${SCORE_DIMENSION_LABEL[d]} ${w[d]}`).join(' · ');
}
