// The REST shapes of the comparison view (E62.13, #1408): `GET /api/decision-model/comparisons/{id}/report` and
// `GET /api/tasks/{id}/decision-model/modes`. Ids, codes, counts, sums and masked step summaries only: never a goal, a page, an output's
// value, the model's reasoning or a secret.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { comparisonSchema } from './task-agent-mode.schemas';

const deciders = z.object({
  llm: z.number().int().describe("Steps the LLM (today's agent) decided."),
  decision_model: z.number().int().describe('Steps the decision model decided (an acting `dm_decisions` row names the step).'),
  procedure: z.number().int().describe('Steps a Knowledge Graph procedure replay ran.'),
});

const usage = z.object({
  calls: z.number().int(),
  failures: z.number().int(),
  inputTokens: z.number().int(),
  estimatedCostUsd: z.number().describe("An ESTIMATE from the backend's published input price (`dm_run_usage`), never a bill."),
  estimate: z.literal(true).describe('Always true: the decision-model cost is an estimate.'),
});

const timelineStep = z.object({
  seq: z.number().int(),
  kind: z.string(),
  action: z.string().nullable(),
  ok: z.boolean(),
  phase: z.string(),
  at: z.string(),
  durationMs: z.number().int().nullable(),
  decider: z.enum(['llm', 'decision_model', 'procedure']).nullable().describe('Who decided the step; null for a note, a routing step or the end, which decide nothing.'),
  summary: z.string().describe('The step summary, masked like the run trace and clipped.'),
});

const side = z.object({
  arm: z.enum(['first', 'second']),
  mode: z.enum(['standard', 'decision_model']).describe('The mode this arm ran (or will run).'),
  runId: z.uuid().nullable(),
  exists: z.boolean().describe('False while the run does not exist yet (the second run of a pair, queued) or after it was deleted.'),
  status: z.string().nullable(),
  stopReason: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  workingMs: z.number().int().describe('`runs.active_ms`.'),
  modelMs: z.number().int().describe('`runs.model_ms`.'),
  wallMs: z.number().int().nullable(),
  modelCalls: z.number().int(),
  inputTokens: z.number().int(),
  cachedInputTokens: z.number().int(),
  outputTokens: z.number().int(),
  totalTokens: z.number().int(),
  costUsd: z.number().describe("The LLM's cost (`runs.cost_usd`)."),
  costKnown: z.boolean(),
  decisionModel: usage,
  steps: z.number().int().describe('`runs.step_count`.'),
  deciders,
  handBacks: z.array(z.object({ reason: z.string(), count: z.number().int() })).describe('Rounds the decision model was asked and handed to the LLM, by closed reason code.'),
  stalls: z.number().int(),
  escalations: z.number().int().describe('`runs.escalations`.'),
  questions: z.number().int().describe('Questions asked of the owner (`questions`).'),
  takeovers: z.number().int().describe('Of those, the ones that asked the owner to take over the browser.'),
  findings: z.array(z.object({ code: z.string(), severity: z.enum(['info', 'warn']), title: z.string() })).describe('What happened (E52.6), from the step rows.'),
  timeline: z.array(timelineStep),
  timelineTruncated: z.boolean(),
});

export const comparisonReportSchema = z.object({
  comparison: comparisonSchema,
  outputs: z.object({
    declared: z.boolean(),
    equal: z.boolean().nullable().describe('Whether both runs stored the same outputs; null while either has not.'),
    keys: z.array(z.object({ key: z.string(), label: z.string(), equal: z.boolean().nullable() })).describe('Per output, equal or different. Values are never returned.'),
  }),
  first: side,
  second: side,
});
export type ComparisonReport = z.infer<typeof comparisonReportSchema>;
export type ComparisonReportSide = z.infer<typeof side>;

const rate = z.object({ k: z.number().int(), n: z.number().int(), value: z.number().nullable(), low: z.number().nullable(), high: z.number().nullable() });
const spread = z.object({ n: z.number().int(), median: z.number().nullable(), low: z.number().nullable().describe('25th percentile; null with fewer than 2 runs.'), high: z.number().nullable().describe('75th percentile; null with fewer than 2 runs.') });
const modeSide = z.object({
  runs: z.number().int(),
  succeeded: z.number().int(),
  successRate: rate.describe('With its Wilson 95% interval.'),
  costKnown: z.boolean(),
  measures: z.object({
    workingMs: spread,
    modelMs: spread,
    modelCalls: spread,
    totalTokens: spread,
    costUsd: spread,
    decisionModelCostUsd: spread.describe('An estimate.'),
    steps: spread,
    stalls: spread,
    escalations: spread,
    questions: spread,
    takeovers: spread,
  }),
  deciders,
});

export const taskModesSchema = z.object({
  taskId: z.uuid(),
  last: z.number().int().describe('How many of the newest finished runs were read.'),
  standard: modeSide,
  decisionModel: modeSide,
  deltas: z.array(
    z.object({
      measure: z.string(),
      better: z.enum(['higher', 'lower']),
      standard: z.number().nullable(),
      decisionModel: z.number().nullable(),
      delta: z.number().nullable().describe('Decision model − Standard.'),
      verdict: z.enum(['better', 'worse', 'same', 'within_noise']).nullable().describe("The benchmark's rule: within noise when the two intervals overlap (or a side has fewer than 2 runs); null when a side has none."),
    }),
  ),
});
export type TaskModes = z.infer<typeof taskModesSchema>;

export const taskModesQuerySchema = z.object({
  last: z.coerce.number().int().min(2).max(200).default(50).describe("How many of the task's newest finished runs to read (2 to 200)"),
});

export class ComparisonReportResponseDto extends createZodDto(comparisonReportSchema) {}
export class TaskModesResponseDto extends createZodDto(taskModesSchema) {}
export class TaskModesQueryDto extends createZodDto(taskModesQuerySchema) {}
