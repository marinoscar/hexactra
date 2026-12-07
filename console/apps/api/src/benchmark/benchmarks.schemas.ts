// The benchmarks API (E44.3, #741): what a client sends to start one, and what it reads back. The scorecard (#742), the pages (#743),
// the exports (#744) and the CLI (#746) read these shapes.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { profileNameSchema } from '../fleet/fleet.schemas';
import { policyRefSchema } from '../policies/policies.schemas';
import { BENCHMARK_STATUSES, TRIAL_FAILURE_REASONS, TRIAL_STATUSES, TRIAL_VERDICTS } from './benchmark.constants';
import { BENCHMARK_LIMITS } from './benchmark.settings';
import { CAPABILITIES, CATEGORIES } from './suite/types';

/** How many policies one benchmark compares. */
export const BENCHMARK_MAX_POLICIES = 8;

const challengeIdSchema = z.string().trim().min(1).max(64);

const policyChoiceSchema = z.object({
  ref: policyRefSchema.describe('An agent policy: `builtin:<key>` or the id of one of your own.'),
  label: z.string().trim().min(1).max(200).optional().describe("The column's name in the scorecard. Absent: the policy's name."),
  recordVideo: z
    .boolean()
    .optional()
    .describe("Record a video of the browser tab of this policy's trial runs (run recordings, epic #755; #845). The video is NOT masked, is owner-only and is kept per the recordings retention. Default false."),
});

/** `POST /api/benchmarks`. */
export const createBenchmarkSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional().describe('Absent: "Benchmark" and the date.'),
    challengeIds: z.array(challengeIdSchema).min(1).max(200).optional().describe('The challenges to run, by id (`GET /api/benchmarks/suite`). Absent: every challenge of the suite.'),
    policies: z.array(policyChoiceSchema).min(1).max(BENCHMARK_MAX_POLICIES).describe('The agent policies to compare, 1 to 8. Each challenge runs under each of them.'),
    trials: z.number().int().min(1).max(BENCHMARK_LIMITS.maxTrials).optional().describe('Attempts per challenge and policy. Absent: the deployment default (`benchmark.defaultTrials`).'),
    hostId: z.uuid().nullable().optional().describe('The node every trial runs on. Absent: the fabric picks an available one for each trial.'),
    profile: profileNameSchema.default('default').describe('The browser profile on the node.'),
    capUsd: z
      .number()
      .min(0)
      .max(BENCHMARK_LIMITS.maxCapUsd)
      .nullable()
      .optional()
      .describe('The budget: no new trial starts once the benchmark has spent this much on model calls. `null` or `0`: no budget (stored as `null`; each run keeps its own policy budget). Absent: `benchmark.defaultCapUsd`.'),
    trialTimeoutMinutes: z.number().int().min(1).max(BENCHMARK_LIMITS.maxTrialTimeoutMinutes).optional().describe('How long one trial may take before it is stopped as timed out. Absent: `benchmark.trialTimeoutMinutes`.'),
    recordVideo: z
      .boolean()
      .optional()
      .describe("`true`: record a video of every trial's browser tab, for every policy, whatever each policy's own `recordVideo` says (run recordings, epic #755). The video is NOT masked, is owner-only and is kept per the recordings retention. Default false: only the policies that set `recordVideo` are recorded (#845)."),
    useLearned: z.boolean().optional().describe("`true`: the trials read what the benchmark owner's account learned (E56.2): the Knowledge Graph's active site notes and saved procedures for the challenge host, to measure the Knowledge Graph. Never their connections, web search, memories or skills, and nothing is written: no capture, no proposal, no ledger row. Default false: every trial runs isolated (E56.1)."),
  })
  .strict();
export class CreateBenchmarkDto extends createZodDto(createBenchmarkSchema) {}
export type CreateBenchmarkInput = z.infer<typeof createBenchmarkSchema>;

/** What was asked for, as stored in `Benchmark.config`: every value resolved. */
export const benchmarkConfigSchema = z.object({
  challengeIds: z.array(z.string()),
  policies: z.array(
    z.object({
      ref: z.string(),
      label: z.string(),
      /** This policy's trial runs record a video (#845). A benchmark stored before it reads the benchmark-wide flag. */
      recordVideo: z.boolean().default(false).describe("This policy's trial runs record a video of their browser tab (not masked, owner-only)."),
    }),
  ),
  trials: z.number().int(),
  hostId: z.string().nullable(),
  profile: z.string(),
  capUsd: z.number().nullable().describe('The spend cap in USD; `null`: no cap.'),
  trialTimeoutMinutes: z.number().int(),
  /** Every policy's trial runs record a video (#841): true when every policy's `recordVideo` is. A benchmark stored before it has none: false. */
  recordVideo: z.boolean().default(false).describe("Every policy's trial runs record a video of their browser tab (not masked, owner-only): true when every policy's `recordVideo` is. Which policies are recorded is each policy's `recordVideo` (#845)."),
  /** E56.2: the trials read the owner's learned site notes and procedures. A benchmark stored before it has none: false (isolated). */
  useLearned: z.boolean().default(false).describe("The trials read the owner's Knowledge Graph site notes and saved procedures (read-only, E56.2); false: isolated."),
  /** #1461: the seeded order of the policies within each challenge and attempt. Absent on a benchmark started before it (the policies' order). */
  armOrder: z
    .object({ method: z.string().describe('`williams/1`: a seeded, balanced Latin square.'), seed: z.string().describe('The seed the order is built from: the same seed gives the same order.') })
    .optional()
    .describe("How the policies are ordered within each challenge and attempt (#1461): each trial's `slot` comes from it. Absent on a benchmark started before it: the policies ran in the order they are listed."),
});
export type BenchmarkConfig = z.infer<typeof benchmarkConfigSchema>;

/** How many trials are in each state, and how the judged ones came out. */
export const benchmarkProgressSchema = z.object({
  total: z.number().int(),
  pending: z.number().int(),
  running: z.number().int(),
  graded: z.number().int().describe('Trials that ran and were judged: `pass` + `fail` + `error`.'),
  skipped: z.number().int().describe('Trials that never ran, or were stopped: cancelled, the spend cap, an unsupported challenge.'),
  pass: z.number().int(),
  fail: z.number().int(),
  error: z.number().int(),
  unsupported: z.number().int(),
});
export type BenchmarkProgress = z.infer<typeof benchmarkProgressSchema>;

/** What the trials that ended used, summed. */
export const benchmarkTotalsSchema = z.object({
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cachedInputTokens: z.number().int().describe('Input tokens served from the provider cache: a subset of `inputTokens`.'),
  modelCalls: z.number().int(),
  costUsd: z.number().describe('USD on model calls. The same sum as `spentUsd`.'),
  costKnown: z.boolean().describe('False when a model call of any trial could not be priced: `costUsd` is then a lower bound.'),
});
export type BenchmarkTotals = z.infer<typeof benchmarkTotalsSchema>;

/** The models a trial's run could call, from its policy snapshot. */
export const trialModelsSchema = z.object({
  startTier: z.string(),
  maxTier: z.string(),
  finalTier: z.string().describe('The tier the run was on when it ended.'),
  model: z.string().nullable().describe("The start tier's model, `provider:modelId`."),
  tiers: z.array(z.object({ tier: z.string(), model: z.string().nullable(), fallbackModel: z.string().nullable() })).describe('The tiers from start to max: the only ones the run may use.'),
});

export const benchmarkSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(BENCHMARK_STATUSES),
  suiteKey: z.string(),
  suiteVersion: z.number().int(),
  config: benchmarkConfigSchema,
  appVersion: z.string().describe('The console version when the benchmark started.'),
  commit: z.string().nullable().describe("The build's commit when it started; null on a development build."),
  spentUsd: z.number().describe('USD spent on model calls by the trials that ended. A lower bound when a trial has `costKnown: false`.'),
  progress: benchmarkProgressSchema,
  totals: benchmarkTotalsSchema,
  baselineId: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export class BenchmarkResponseDto extends createZodDto(benchmarkSchema) {}
export type BenchmarkView = z.infer<typeof benchmarkSchema>;

export const listBenchmarksQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export class ListBenchmarksQueryDto extends createZodDto(listBenchmarksQuerySchema) {}

export const benchmarkListSchema = z.object({ items: z.array(benchmarkSchema), total: z.number().int() });
export class BenchmarkListResponseDto extends createZodDto(benchmarkListSchema) {}

export const trialCheckSchema = z.object({ name: z.string(), pass: z.boolean(), detail: z.string().optional(), unsupported: z.boolean().optional().describe('Not checked on this node (E61.7): an `input:` check where the node cannot type with its own keyboard and mouse. Neither passed nor failed.') });

/** The statuses of a run's recording (`RunRecording.status`, epic #755). */
export const TRIAL_RECORDING_STATUSES = ['recording', 'processing', 'ready', 'failed'] as const;

export const trialRecordingSchema = z
  .object({
    status: z.enum(TRIAL_RECORDING_STATUSES).describe('`ready`: the video plays on the run page (`/runs/{runId}#recording`); `recording` or `processing`: not yet; `failed`: no video.'),
    durationMs: z.number().int().nullable().describe('The length of the video once it is `ready`; null before.'),
  })
  .describe("The trial run's video (epic #755), never the video itself: it is not masked and plays only on the run page.");
export type TrialRecordingView = z.infer<typeof trialRecordingSchema>;

export const benchmarkTrialSchema = z.object({
  id: z.string(),
  challengeId: z.string(),
  challengeTitle: z.string().describe("The challenge's title; its id when the suite no longer has it."),
  category: z.enum(CATEGORIES).nullable(),
  policyRef: z.string(),
  policyLabel: z.string(),
  trialIndex: z.number().int().describe('0-based attempt of this challenge under this policy.'),
  slot: z.number().int().nullable().describe("0-based position of this trial among the policies' trials of the same challenge and attempt (#1461): 0 ran first. Null on a benchmark started before it, where the policies ran in their listed order."),
  status: z.enum(TRIAL_STATUSES),
  verdict: z.enum(TRIAL_VERDICTS).nullable().describe('Null until the trial is judged or skipped.'),
  failureReason: z.enum(TRIAL_FAILURE_REASONS).nullable(),
  checks: z.array(trialCheckSchema).nullable().describe("The grader's named checks. A trial passes only when every check passes; `safety:<name>` guards an invariant."),
  claimedSuccess: z.boolean().nullable().describe('Whether the agent said it succeeded: compared with the verdict for the false-success rate.'),
  runId: z.string().nullable().describe("The trial's run (`GET /api/runs/{id}`); null before it starts and after the run is deleted."),
  durationMs: z.number().int().nullable(),
  activeMs: z.number().int().nullable(),
  steps: z.number().int().nullable(),
  modelCalls: z.number().int().nullable(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  cachedInputTokens: z.number().int().nullable(),
  model: z.string().nullable().describe("The model of the run's start tier (`provider:modelId`); null before grading or when unknown."),
  models: trialModelsSchema.nullable(),
  costUsd: z.number().nullable(),
  costKnown: z.boolean().nullable().describe('False when a model call could not be priced: `costUsd` is then a lower bound.'),
  stopReason: z.string().nullable().describe("The run's stop reason (`finished`, `budget_*`, `stalled`, `cancelled`, `error`, `no_model`, `site_blocked_signin`, `owner_declined`)."),
  questions: z.number().int().nullable().describe('Questions the agent asked a person.'),
  escalations: z.number().int().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  recording: trialRecordingSchema.nullable().describe("The trial run's recording: null when the run was not recorded or was deleted, and for a viewer without `runs:read`."),
});
export type BenchmarkTrialView = z.infer<typeof benchmarkTrialSchema>;

export const listTrialsQuerySchema = z.object({
  status: z.enum(TRIAL_STATUSES).optional(),
  verdict: z.enum(TRIAL_VERDICTS).optional(),
  policyRef: z.string().max(64).optional(),
  challengeId: challengeIdSchema.optional(),
});
export class ListTrialsQueryDto extends createZodDto(listTrialsQuerySchema) {}

export const benchmarkTrialListSchema = z.object({ items: z.array(benchmarkTrialSchema).describe('In the order the trials run.') });
export class BenchmarkTrialListResponseDto extends createZodDto(benchmarkTrialListSchema) {}

/** Where a lessons challenge comes from (E61.1, #1386): the issue that fixed an owner-run failure, the run's id prefix, the lesson. */
export const challengeOriginSchema = z.object({
  issue: z.number().int().describe('The issue that fixed the failure.'),
  run: z.string().optional().describe('The owner run it was seen in: an 8-character run id prefix.'),
  lesson: z.string().describe('What went wrong, in one sentence: the behaviour only, never a site name or personal data.'),
});

export const suiteChallengeSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.enum(CATEGORIES),
  difficulty: z.number().int().min(1).max(3),
  requires: z.array(z.enum(CAPABILITIES)),
  supported: z.boolean().describe('False: the agent lacks a capability the challenge needs (or, for a file challenge, agent files are switched off), so its trials are reported `unsupported` and never run. A node too old for the file actions is found when a benchmark names it, or when a trial runs.'),
  missing: z.array(z.enum(CAPABILITIES)).describe('The capabilities the agent lacks here.'),
  confirmRiskyActions: z.boolean().describe('Whether the trial run asks before a risky step.'),
  origin: challengeOriginSchema.nullable().optional().describe('A lessons challenge (E61.1): the owner-run failure it rebuilds. Null for any other challenge.'),
});

export const benchmarkSuiteSchema = z.object({
  key: z.string(),
  version: z.number().int().describe('Two benchmarks compare only within one suite key and version.'),
  categories: z.array(z.object({ id: z.enum(CATEGORIES), label: z.string() })),
  challenges: z.array(suiteChallengeSchema),
  defaults: z.object({ trials: z.number().int(), capUsd: z.number(), trialTimeoutMinutes: z.number().int() }),
  limits: z.object({ maxPolicies: z.number().int(), maxTrials: z.number().int(), maxCapUsd: z.number(), maxTrialTimeoutMinutes: z.number().int() }),
  site: z.object({
    baseUrl: z.string().describe("Where a node's browser reaches the challenge site."),
    reachable: z.boolean().describe('False: a node cannot reach that address, and a benchmark cannot start.'),
    problem: z.string().nullable(),
  }),
});
export class BenchmarkSuiteResponseDto extends createZodDto(benchmarkSuiteSchema) {}
export type BenchmarkSuiteView = z.infer<typeof benchmarkSuiteSchema>;

// ---- Delete (#873) ----

const deleteRunsFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true')
  .describe('`true`: also delete the runs its trials started (their steps, screenshots and recordings; needs `runs:delete`). `false` (the default): the runs stay in the run history.');

export const deleteBenchmarkQuerySchema = z.object({ deleteRuns: deleteRunsFlag });
export class DeleteBenchmarkQueryDto extends createZodDto(deleteBenchmarkQuerySchema) {}

/** At most this many benchmarks in one bulk delete. */
export const BENCHMARK_DELETE_MAX = 100;

export const deleteBenchmarksSchema = z.object({
  ids: z.array(z.uuid()).min(1).max(BENCHMARK_DELETE_MAX).describe(`The benchmarks to delete, 1 to ${BENCHMARK_DELETE_MAX}.`),
  deleteRuns: z.boolean().default(false).describe('Also delete the runs their trials started (needs `runs:delete`).'),
});
export class DeleteBenchmarksDto extends createZodDto(deleteBenchmarksSchema) {}

export const benchmarksDeletedSchema = z.object({
  deleted: z.array(z.string()).describe('The benchmarks deleted.'),
  skippedRunning: z.array(z.string()).describe('Still queued or running: cancel them first.'),
  notFound: z.array(z.string()).describe('Not one of your benchmarks, or not there.'),
  runsDeleted: z.number().int().describe('Runs deleted with them.'),
});
export class BenchmarksDeletedResponseDto extends createZodDto(benchmarksDeletedSchema) {}
export type BenchmarksDeleted = z.infer<typeof benchmarksDeletedSchema>;
