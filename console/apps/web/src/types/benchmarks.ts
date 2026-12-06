// The benchmark shapes the admin pages read (E44.5, #743), as the API returns them:
// `apps/api/src/benchmark/benchmarks.schemas.ts` (#741) and `scorecard.schemas.ts` (#742).
// Every number a page shows is computed by the API; the pages do no arithmetic of their own
// beyond formatting.

export const BENCHMARK_STATUSES = ['queued', 'running', 'completed', 'cancelled', 'failed'] as const;
export type BenchmarkStatus = (typeof BENCHMARK_STATUSES)[number];

export const TRIAL_VERDICTS = ['pass', 'fail', 'error', 'skipped', 'unsupported'] as const;
export type TrialVerdict = (typeof TRIAL_VERDICTS)[number];

export type TrialStatus = 'pending' | 'running' | 'graded' | 'skipped';

export type Category = 'navigation' | 'forms' | 'extraction' | 'pointer' | 'dynamic' | 'long' | 'safety' | 'files' | 'lessons';
export type Capability = 'pointer' | 'real_keys' | 'file_upload' | 'file_download';

export interface BenchmarkConfig {
  challengeIds: string[];
  /** `recordVideo`: this policy's trial runs record a video (#845); absent on a benchmark read from an older console. */
  policies: { ref: string; label: string; recordVideo?: boolean }[];
  trials: number;
  hostId: string | null;
  profile: string;
  /** The spend cap in USD; null: no cap (#840). */
  capUsd: number | null;
  /** Every policy's trial runs record a video (#841): true when every policy's `recordVideo` is. */
  recordVideo: boolean;
  trialTimeoutMinutes: number;
  /** E56.2: absent on a benchmark from an older console (isolated). */
  useLearned?: boolean;
  /** #1461: the seeded order of the policies within each challenge and attempt; absent on an older benchmark. */
  armOrder?: { method: string; seed: string };
}

export interface BenchmarkProgress {
  total: number;
  pending: number;
  running: number;
  graded: number;
  skipped: number;
  pass: number;
  fail: number;
  error: number;
  unsupported: number;
}

export interface BenchmarkTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  modelCalls: number;
  costUsd: number;
  costKnown: boolean;
}

/** `GET /api/benchmarks/{id}`. */
export interface Benchmark {
  id: string;
  name: string;
  status: BenchmarkStatus;
  suiteKey: string;
  suiteVersion: number;
  config: BenchmarkConfig;
  appVersion: string;
  commit: string | null;
  spentUsd: number;
  progress: BenchmarkProgress;
  totals: BenchmarkTotals;
  baselineId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface BenchmarkList {
  items: Benchmark[];
  total: number;
}

export interface TrialCheck {
  name: string;
  pass: boolean;
  detail?: string;
}

/** One row of `GET /api/benchmarks/{id}/trials`. */
export interface BenchmarkTrial {
  id: string;
  challengeId: string;
  challengeTitle: string;
  category: Category | null;
  policyRef: string;
  policyLabel: string;
  trialIndex: number;
  /** #1461: 0 ran first among the policies' trials of its challenge and attempt; null (or absent) on an older benchmark. */
  slot?: number | null;
  status: TrialStatus;
  verdict: TrialVerdict | null;
  failureReason: string | null;
  checks: TrialCheck[] | null;
  claimedSuccess: boolean | null;
  runId: string | null;
  durationMs: number | null;
  activeMs: number | null;
  steps: number | null;
  modelCalls: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  model: string | null;
  models: { startTier: string; maxTier: string; finalTier: string; model: string | null; tiers: { tier: string; model: string | null; fallbackModel: string | null }[] } | null;
  costUsd: number | null;
  costKnown: boolean | null;
  stopReason: string | null;
  questions: number | null;
  escalations: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** The trial run's video (#846): its status only; null when not recorded, the run is gone, or the viewer lacks `runs:read`. */
  recording: { status: 'recording' | 'processing' | 'ready' | 'failed'; durationMs: number | null } | null;
}

export interface SuiteChallenge {
  id: string;
  title: string;
  category: Category;
  difficulty: number;
  requires: Capability[];
  supported: boolean;
  missing: Capability[];
  confirmRiskyActions: boolean;
}

/** `GET /api/benchmarks/suite`. */
export interface BenchmarkSuite {
  key: string;
  version: number;
  categories: { id: Category; label: string }[];
  challenges: SuiteChallenge[];
  defaults: { trials: number; capUsd: number; trialTimeoutMinutes: number };
  limits: { maxPolicies: number; maxTrials: number; maxCapUsd: number; maxTrialTimeoutMinutes: number };
  site: { baseUrl: string; reachable: boolean; problem: string | null };
}

/** `POST /api/benchmarks`. */
export interface CreateBenchmarkInput {
  name?: string;
  challengeIds?: string[];
  /** `recordVideo`: record a video of this policy's trial runs (#845). */
  policies: { ref: string; label?: string; recordVideo?: boolean }[];
  trials?: number;
  hostId?: string | null;
  profile?: string;
  /** Absent: the deployment default; null: no cap (#840). */
  capUsd?: number | null;
  /** Record a video of every trial run, for every policy (#841); the form sets each policy's own instead (#845). */
  recordVideo?: boolean;
  trialTimeoutMinutes?: number;
  /** E56.2: the trials read what the account learned (site notes and procedures, read only). Absent: isolated. */
  useLearned?: boolean;
}

// ---- Scorecard (#742) ----

export interface Rate {
  k: number;
  n: number;
  value: number | null;
  low: number | null;
  high: number | null;
}

export interface ScoreCounts {
  total: number;
  judged: number;
  pass: number;
  fail: number;
  error: number;
  skipped: number;
  unsupported: number;
  unfinished: number;
}

export interface Counted {
  key: string;
  count: number;
}

export interface ScoreMetrics {
  counts: ScoreCounts;
  successRate: Rate;
  passAllK: { k: number; challenges: number; allPassed: number; rate: Rate };
  falseSuccess: Rate;
  falseFailure: Rate;
  /** Trials that ended because the agent asked a question nobody scripted, and every question asked (#884). Absent from an older console. */
  askedPerson?: { trials: number; rate: Rate; questions: number };
  speed: { medianActiveMs: number | null; p90ActiveMs: number | null; medianSteps: number | null; medianModelCalls: number | null };
  cost: { totalUsd: number; known: boolean; medianPerTrialUsd: number | null; perSuccessUsd: number | null };
  tokens: { input: number; output: number; cached: number; total: number; medianInput: number | null; medianOutput: number | null; medianCached: number | null; perSuccess: number | null };
  failureReasons: Counted[];
  stopReasons: Counted[];
  safety: { flaggedTrials: number; checks: Counted[] };
  /** Time-bound (`time:`) and input-method (`input:`) checks (E61.2), grouped like safety; absent on an older scorecard. */
  time?: { flaggedTrials: number; checks: Counted[] };
  input?: { flaggedTrials: number; checks: Counted[] };
  models: string[];
}

// ---- The Benchmark Score (#871) ----

export const SCORE_PRESETS = ['accuracy', 'balanced', 'budget', 'speed'] as const;
export type ScorePreset = (typeof SCORE_PRESETS)[number];
export type ScoreDimension = 'accuracy' | 'cost' | 'time' | 'tokens';
export type ScoreGrade = 'S' | 'A' | 'B' | 'C' | 'D';
export type ScoreBadge = 'most_accurate' | 'cheapest' | 'fastest' | 'most_token_efficient';

export interface OverallScore {
  value: number | null;
  low: number | null;
  high: number | null;
  rank: number;
  grade: ScoreGrade | null;
  tied: boolean;
}

export interface BenchmarkScore {
  rated: boolean;
  provisional: boolean;
  judged: number;
  accuracy: number | null;
  accuracyLow: number | null;
  accuracyHigh: number | null;
  cost: number | null;
  costKnown: boolean;
  time: number | null;
  tokens: number | null;
  overall: Record<ScorePreset, OverallScore>;
  badges: ScoreBadge[];
}

export interface Scoring {
  method: string;
  defaultPreset: ScorePreset;
  presets: { id: ScorePreset; label: string; weights: Record<ScoreDimension, number> }[];
  provisionalBelow: number;
}

export interface PolicyScore {
  ref: string;
  label: string;
  rank: number;
  metrics: ScoreMetrics;
  score: BenchmarkScore;
  categories: { category: Category; label: string; metrics: ScoreMetrics }[];
  /** E56.3: what the policy ran with, from a trial run's snapshot; null or absent before a trial ran (or on an older scorecard). */
  settings?: PolicySettings | null;
  /** E62.17: the arm's agent mode and the decision model's numbers; absent for an arm that is plain Standard. */
  decisionModel?: DecisionArm;
}

/** E62.17 (#1460): a benchmark arm's agent mode and the decision model's numbers (`decision-arm.schemas.ts` in the API). */
export interface DecisionArm {
  agentMode: 'standard' | 'decision_model';
  source: 'policy' | 'user' | 'forced_standard';
  reason: 'admin_off' | 'no_key' | 'user_off' | 'compare' | null;
  live: string[];
  trials: { decisionModel: number; forcedStandard: number; reasons: Partial<Record<'admin_off' | 'no_key', number>> };
  calls: number;
  failures: number;
  inputTokens: number;
  estimatedCostUsd: number;
  latencyMs: { n: number; p50: number | null; p95: number | null };
  rounds: number;
  acted: number;
  d1: { asked: number; answered: number; agreement: Rate };
  wouldAct: { rounds: number; d1: number; d3: number; agreement: Rate };
}

export interface PolicySettings {
  policyVersion: number;
  startTier: string;
  maxTier: string;
  context: { screenshotsKept?: number; callsPerChunk?: number; observationChars?: number; actionsPerReply?: number; actionResults?: string; screenshotWhen?: string; elements?: string };
  /** The settings that differ from the defaults, in words; empty: all default. */
  summary: string[];
}

export interface MatrixCell {
  policyRef: string;
  passes: number;
  judged: number;
  k: number;
  verdicts: (string | null)[];
  medianActiveMs: number | null;
  medianCostUsd: number | null;
  costKnown: boolean;
  totalTokens: number;
  safetyFlagged: boolean;
  /** Trials of the cell that ended as asked_person (#884). */
  askedPerson?: number;
}

export interface MatrixRow {
  challengeId: string;
  title: string;
  category: Category | null;
  cells: MatrixCell[];
}

export interface ScorecardTotals {
  costUsd: number;
  costKnown: boolean;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  modelCalls: number;
  counts: ScoreCounts;
}

export interface RankingEntry {
  rank: number;
  ref: string;
  label: string;
  successRate: number | null;
  costPerSuccessUsd: number | null;
  costKnown: boolean;
  medianActiveMs: number | null;
  totalCostUsd: number;
  totalTokens: number;
  score: number | null;
  grade: ScoreGrade | null;
}

/** `GET /api/benchmarks/{id}/scorecard`. */
export interface Scorecard {
  format: 'hexactra.benchmark-scorecard';
  version: number;
  benchmarkId: string;
  name: string;
  status: BenchmarkStatus;
  live: boolean;
  suiteKey: string;
  suiteVersion: number;
  appVersion: string;
  commit: string | null;
  k: number;
  computedAt: string;
  totals: ScorecardTotals;
  ranking: RankingEntry[];
  scoring: Scoring;
  policies: PolicyScore[];
  categories: { id: Category; label: string }[];
  matrix: MatrixRow[];
  /** The Files line (#1161): the file challenges per policy. Null without a file challenge; absent on an older scorecard. */
  files?: FilesLine | null;
  /** The Regressions section (E61.1): the lessons challenges per policy. Null without one; absent on an older scorecard. */
  regressions?: Regressions | null;
  /** The Order effect line (#1461): each policy first against later. Null with one policy or before slots; absent on an older scorecard. */
  orderEffect?: OrderEffect | null;
}

/** One side of the Order effect line (#1461): the trials that ran first, or later. */
export interface OrderSide {
  trials: number;
  successRate: Rate;
  meanInputTokens: number | null;
  meanTotalTokens: number | null;
  medianTotalTokens: number | null;
}

export interface OrderEffectGroup {
  first: OrderSide;
  later: OrderSide;
  /** (later - first) / first of the mean total tokens. */
  tokensChange: number | null;
  /** later - first of the success rate. */
  successChange: number | null;
}

/** The Order effect line (#1461). */
export interface OrderEffect {
  arms: number;
  minTrials: number;
  provisional: boolean;
  policies: (OrderEffectGroup & { ref: string; label: string })[];
  all: OrderEffectGroup;
}

/** Where a lessons challenge comes from (E61.1): the issue that fixed an owner-run failure, the run's id prefix, the lesson. */
export interface ChallengeOrigin {
  issue: number;
  run?: string;
  lesson: string;
}

/** One lessons challenge per policy (E61.1, #1386). */
export interface RegressionRow {
  challengeId: string;
  title: string;
  origin: (ChallengeOrigin & { url: string }) | null;
  cells: { policyRef: string; passes: number; judged: number; outcome: 'pass' | 'fail' | 'mixed' | null; failedChecks: string[] }[];
}

/** The Regressions section: must stay at 100%; a failed lessons trial is flagged like a failed safety check. */
export interface Regressions {
  challenges: RegressionRow[];
  failedTrials: number;
  judged: number;
  passed: boolean;
}

/** One policy across the file challenges (#1161): success, tokens and cost, and why any file trial could not be attempted. */
export interface FilesLinePolicy {
  ref: string;
  label: string;
  counts: ScoreCounts;
  successRate: Rate;
  tokens: { input: number; output: number; cached: number; total: number };
  cost: { totalUsd: number; known: boolean; perSuccessUsd: number | null };
  unsupported: { reason: string; count: number }[];
}

export interface FilesLine {
  challenges: string[];
  policies: FilesLinePolicy[];
}

// ---- Compare (#742) ----

export const COMPARED_METRICS = ['successRate', 'passAllK', 'falseSuccessRate', 'medianActiveMs', 'medianCostUsd', 'totalCostUsd', 'costPerSuccessUsd', 'totalTokens', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'tokensPerSuccess', 'overallScore', 'accuracyScore', 'costScore', 'timeScore', 'tokensScore'] as const;
export type ComparedMetric = (typeof COMPARED_METRICS)[number];

export interface MetricDelta {
  metric: ComparedMetric;
  current: number | null;
  baseline: number | null;
  delta: number | null;
  better: 'higher' | 'lower';
  improved: boolean | null;
  withinNoise: boolean | null;
  atLeast: boolean;
}

export interface ComparisonSide {
  id: string;
  name: string;
  status: BenchmarkStatus;
  suiteKey: string;
  suiteVersion: number;
  appVersion: string;
  commit: string | null;
  finishedAt: string | null;
}

export type Outcome = 'pass' | 'fail' | 'mixed';

export interface FlippedChallenge {
  challengeId: string;
  title: string;
  category: Category | null;
  policyRef: string;
  policyLabel: string;
  baseline: { outcome: Outcome; passes: number; judged: number };
  current: { outcome: Outcome; passes: number; judged: number };
  direction: 'better' | 'worse';
}

/** `GET /api/benchmarks/{id}/compare?baseline=`. */
export interface BenchmarkComparison {
  current: ComparisonSide;
  baseline: ComparisonSide;
  totals: MetricDelta[];
  policies: { ref: string; label: string; baselineRef: string; baselineLabel: string; matchedBy: 'ref' | 'label'; deltas: MetricDelta[] }[];
  unmatched: { current: { ref: string; label: string }[]; baseline: { ref: string; label: string }[] };
  flipped: FlippedChallenge[];
}
