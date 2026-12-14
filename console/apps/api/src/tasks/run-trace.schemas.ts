// The run trace file (#542): its zod schema, which is the OpenAPI response of
// `GET /runs/{id}/export`, the JSON Schema shipped in packages/sdk
// (run-trace.schema.json, checked by test/run-trace-export.spec.ts) and the
// MCP tool `run_export`'s output. One shape for the JSON file here and the
// PDF report of #543, both built by `RunTraceService.build`.
import { runTimingSchema } from './run-timing.schemas';
import { SENSITIVE_PATTERN_IDS } from '@app/shared/sensitive-patterns';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { runClientSchema, runOriginSchema } from '../connected-apps/connected-apps.schemas';
import { runBudgetSchema, runOutputResponseSchema, runStepResponseSchema } from '../openapi/console.responses';
import { TIERS } from '../policies/agent-policy.schema';
import { agentPolicySpecSchema } from '../policies/agent-policy.schema';
import { POLICY_SOURCES } from '../policies/policy-snapshot';
import { runFindingSchema } from '../openapi/run-insights.responses';
import { RUN_STOP_REASONS } from '../runner/budget';
import { CALL_OUTCOMES, CALL_SPEAKERS, CALL_STATUSES } from '../voice/calls/calls.types';

/** The `type` of every run trace file. */
export const RUN_TRACE_TYPE = 'hexactra.run-trace';
/**
 * The file format this build writes. A change that older readers cannot follow bumps it. 2 (E53.3, #1071, #1047): `findings`, the
 * run's findings as `GET /runs/{id}/diagnostics` answers them. A version 1 file (no `findings`) still reads: the schema accepts both.
 */
export const RUN_TRACE_FORMAT_VERSION = 2;
/** Every version a reader of this build accepts. */
export const RUN_TRACE_FORMAT_VERSIONS = [1, 2] as const;
/** The largest file the route sends; above it, 413 `EXPORT_TOO_LARGE` (use `screenshots=none`). */
export const RUN_EXPORT_MAX_BYTES = 50 * 1024 * 1024;
/** How many exports one user may ask for in a minute. */
export const RUN_EXPORT_RATE_LIMIT = 10;
/** The most chat messages a file carries (the newest of the run's conversation). */
export const RUN_TRACE_MAX_CHAT = 1_000;
/** The most call transcript turns a file carries per call (the first ones); `turnsOmitted` counts the rest (E64.17). */
export const RUN_TRACE_MAX_CALL_TURNS = 2_000;

export const RUN_EXPORT_FORMATS = ['json', 'pdf'] as const;
export type RunExportFormat = (typeof RUN_EXPORT_FORMATS)[number];
export const RUN_EXPORT_SCREENSHOTS = ['embed', 'none'] as const;
export type RunExportScreenshots = (typeof RUN_EXPORT_SCREENSHOTS)[number];
/** The paper of the PDF report (#543). */
export const RUN_EXPORT_PAPERS = ['a4', 'letter'] as const;

export const runExportQuerySchema = z.object({
  format: z.enum(RUN_EXPORT_FORMATS).default('json').describe('`json` (the default): the run trace file. `pdf`: the run report (#543), rendered from the same masked trace.'),
  screenshots: z
    .enum(RUN_EXPORT_SCREENSHOTS)
    .default('embed')
    .describe('`embed` (the default) puts each masked trace picture in the file (`steps[].screenshot.data` as base64, or in the report after its step); `none` leaves the images out (a much smaller file).'),
  paper: z.enum(RUN_EXPORT_PAPERS).default('a4').describe('The PDF report\'s paper: `a4` (the default) or `letter`. Ignored for `json`.'),
});
export class RunExportQueryDto extends createZodDto(runExportQuerySchema) {}

const iso = z.string().describe('ISO 8601 timestamp');
const runStatus = z.enum(['queued', 'running', 'waiting_human', 'paused', 'succeeded', 'failed', 'cancelled']);

const screenshotSchema = z
  .object({
    moment: z.enum(['question', 'before_confirmed', 'after_confirmed', 'failure', 'final', 'saved']).nullable().describe('The key moment the picture records'),
    masked: z.number().int().nullable().describe('How many regions the extension masked in the picture'),
    note: z.enum(['unavailable', 'masked_failed', 'no_storage', 'capped']).nullable().describe('Why a key moment has no picture; null when it has one'),
    contentType: z.string().nullable().describe('`image/jpeg` or `image/png`; null without a picture'),
    bytes: z.number().int().nullable().describe('Size of the stored image; null with `screenshots=none` or when it could not be read'),
    data: z.string().optional().describe('The masked image, base64. Only with `screenshots=embed`.'),
  })
  .describe('The masked trace picture of a step (#541); null for a step that records no key moment');

export const runTraceStepSchema = z.object({
  seq: z.number().int(),
  at: iso,
  kind: z.string().describe('action | handoff | finish | error | note | routing | guidance | end (see `GET /runs/{id}`)'),
  action: z.string().nullable(),
  args: z.record(z.string(), z.unknown()).nullable().describe('The stored, redacted arguments, masked again'),
  ok: z.boolean(),
  summary: z.string().describe('Masked'),
  reasoning: z.string().nullable().describe("The model's own words, masked"),
  durationMs: z.number().int().nullable(),
  notified: z
    .object({
      at: iso,
      channels: z.object({
        browser: z.enum(['sent', 'throttled', 'failed', 'off']),
        push: z.enum(['sent', 'throttled', 'failed', 'off']).describe('Web Push and the Android app'),
        email: z.enum(['sent', 'throttled', 'failed', 'off']),
      }),
    })
    .optional()
    .describe("What the owner's notification of this request did (E58.26), on a `handoff` step: per channel `sent`, `throttled`, `failed` or `off` (not attempted: switched off, or no device or address). Absent on other steps and before the dispatch settled."),
  question: runStepResponseSchema.shape.question,
  screenshot: screenshotSchema.nullable(),
});

export const runTraceSchema = z
  .object({
    type: z.literal(RUN_TRACE_TYPE),
    formatVersion: z.union([z.literal(1), z.literal(2)]).describe('Version of this file format: 2 since findings were added (a version 1 file has no `findings`)'),
    exportedAt: iso,
    partial: z.boolean().describe('True for a run that was live (queued, running, waiting for its person) when it was exported'),
    console: z.object({ version: z.string().describe('The console version that wrote the file') }),
    masking: z.object({
      applied: z.literal(true).describe('Always true: there is no unmasked export'),
      patternsVersion: z.number().int().describe('Version of the sensitive-text pattern table (docs/runs.md, "What is masked")'),
      hits: z.partialRecord(z.enum(SENSITIVE_PATTERN_IDS as [string, ...string[]]), z.number().int()).describe('How many matches of each pattern the export masked; patterns with none are left out'),
    }),
    run: z.object({
      id: z.uuid(),
      goal: z.string(),
      status: runStatus,
      stopReason: z.enum(RUN_STOP_REASONS).nullable(),
      result: z.string().nullable(),
      error: z.string().nullable(),
      trigger: z.enum(['manual', 'schedule', 'api', 'mcp', 'external', 'chat', 'email', 'benchmark']),
      origin: runOriginSchema,
      client: runClientSchema.nullable(),
      taskId: z.uuid().nullable(),
      taskName: z.string().nullable(),
      conversationId: z.uuid().nullable(),
      profile: z.string(),
      traceIds: z.array(z.string()).describe("The OpenTelemetry trace ids of the run's jobs (32 hex characters each), oldest first, the newest 100: one trace per job. Empty with the telemetry slice off. Find them in the deployment's trace collector."),
      host: z.object({ id: z.uuid(), name: z.string().nullable() }).nullable().describe('The machine the run used; `name` null when the fabric could not be asked'),
      createdAt: iso,
      startedAt: iso.nullable(),
      finishedAt: iso.nullable(),
      confirmedActions: z.array(z.object({ seq: z.number().int(), prompt: z.string(), action: z.string(), at: iso })).describe('Steps the owner confirmed that the run carried out (#540)'),
      usage: z
        .object({
          stepCount: z.number().int(),
          modelCalls: z.number().int(),
          inputTokens: z.number().int(),
          outputTokens: z.number().int(),
          cachedInputTokens: z.number().int(),
          costUsd: z.number().describe('A lower bound while costKnown is false'),
          costKnown: z.boolean(),
          activeMs: z.number().int().describe('Time spent working, waits for a person excluded'),
          modelMs: z.number().int().optional().describe('E54.0: time spent waiting for the model, measured per call; absent for a run from before it was measured'),
          modelsServed: z.array(z.string()).optional().describe('E54.0: the models that served the calls, as provider:model'),
          markCoverage: z
            .object({
              shots: z.number().int().optional(),
              marks: z.number().int().optional(),
              unnamed: z.number().int().optional(),
              capped: z.number().int().optional(),
              deep: z.number().int().optional(),
              crossFrames: z.number().int().optional(),
              namedByChrome: z.number().int().optional(),
            })
            .optional()
            .describe('E55.5: what the numbered marks covered over the page screenshots, counts only: screenshots with marks, marks, marks with no name, screenshots at the mark cap, marks in web components or frames, cross-origin frames, marks named by Chrome. Absent for a run from before they were counted'),
          web: z
            .object({
              searches: z.number().int(),
              reads: z.number().int().describe('Pages read with web_fetch'),
              estimatedSearchCostUsd: z.number().nullable().describe("An ESTIMATE (searches times the provider's cost per call); not part of costUsd, which is the AI cost"),
            })
            .optional()
            .describe('What the run did on the web (E50.7); absent when it made no web call'),
        })
        .describe('What the run used'),
    }),
    outputs: z
      .array(runOutputResponseSchema)
      .nullable()
      .optional()
      .describe("What the run returned (E39.5): the task's outputs as they were when the run started, with their values, masked (a sensitive output is `[hidden]`). Null for a run without outputs; absent from files written before outputs existed."),
    outputsComplete: z.boolean().nullable().optional().describe('Whether every output was returned and valid; null when the run has no outputs or has not finished'),
    policy: z
      .object({ id: z.string(), name: z.string(), version: z.number().int(), builtin: z.boolean(), source: z.enum(POLICY_SOURCES).nullable(), spec: agentPolicySpecSchema })
      .nullable()
      .describe('The agent policy the run ran under, as snapshotted at its start; null before its first step'),
    budget: runBudgetSchema.nullable(),
    models: z
      .array(z.object({ tier: z.enum(TIERS), model: z.string().nullable(), calls: z.number().int().nullable().describe('Model calls on this tier; null when the run used several tiers (calls are counted per run)') }))
      .describe('The tiers the run used, in order, with their models'),
    timing: runTimingSchema.optional().describe("Where the run's time went (E58.27); absent in a file written before it"),
    steps: z.array(runTraceStepSchema),
    findings: z
      .array(runFindingSchema)
      .optional()
      .describe("Version 2: the run's findings (E52.6), computed from its steps with no model and masked, as `GET /runs/{id}/diagnostics` answers them; absent in a version 1 file"),
    calls: z
      .array(
        z.object({
          id: z.string(),
          stepSeq: z.number().int().describe('The run step that placed the call'),
          toMasked: z.string().describe('The number called, only its last 4 digits'),
          language: z.string(),
          status: z.enum(CALL_STATUSES),
          outcome: z.enum(CALL_OUTCOMES).nullable().describe('Null until the call ended. `unknown`: the call may or may not have gone through'),
          startedAt: iso,
          answeredAt: iso.nullable(),
          endedAt: iso.nullable(),
          talkSeconds: z.number().int(),
          holdSeconds: z.number().int(),
          costUsd: z.number().describe("Also counted in the run's cost; a lower bound while costKnown is false"),
          costKnown: z.boolean(),
          summary: z.string().nullable(),
          reported: z.record(z.string(), z.string()),
          joinedByOwner: z.boolean().describe('The owner joined the call; nothing the people said after that point is in the transcript'),
          recorded: z.boolean().describe('The owner switched recording on for the call. The audio is never in this file'),
          turns: z
            .array(z.object({ seq: z.number().int(), speaker: z.enum(CALL_SPEAKERS), text: z.string(), at: iso }))
            .describe('The call transcript, in order, masked before it was stored (and again here)'),
          turnsOmitted: z.number().int().describe(`Turns left out after the first ${RUN_TRACE_MAX_CALL_TURNS}`),
        }),
      )
      .optional()
      .describe('The phone calls the run placed (E64.17), oldest first, with their masked call transcripts; never audio or a link to it, never the full number. Absent for a run without a call'),
    chat: z
      .array(z.object({ seq: z.number().int(), role: z.enum(['user', 'assistant', 'system']), kind: z.string(), text: z.string(), at: iso }))
      .describe("The messages of the run's conversation (a chat run); empty for any other run"),
  })
  .describe('A run trace file: everything about a run that is safe to share, masked. Never the transcript, a token, a withheld answer or an AI app\'s grant or limits.');
export class RunTraceDto extends createZodDto(runTraceSchema) {}

/** The file as a type: what `RunTraceService.build` returns and the PDF report reads. */
export type RunTrace = z.infer<typeof runTraceSchema>;
export type RunTraceStep = z.infer<typeof runTraceStepSchema>;
export type RunTraceScreenshot = z.infer<typeof screenshotSchema>;
