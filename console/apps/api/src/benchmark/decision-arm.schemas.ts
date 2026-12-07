// A benchmark arm's decision-model numbers (E62.17, #1460): the scorecard's per-policy `decisionModel` block, present only for an arm whose
// policy asked for the decision model when the benchmark was created (`agentModes` in the stored config). A benchmark whose arms are all
// Standard has no block anywhere, so its scorecard and report read exactly as before. Counts and timings of server rows only (`dm_runs`,
// `dm_decisions`, `dm_run_usage`, `dm_round_states`, `run_steps`): never a model's words, a state, a page or an answer's text.
import { z } from 'zod';

import { BENCHMARK_ARM_MODE_REASONS, BENCHMARK_ARM_MODE_SOURCES } from '../decision-model/benchmark-arm-mode';

/** A share with its Wilson 95% interval, as the scorecard's `rateSchema` (kept here: `scorecard.schemas.ts` imports this file). */
const rateSchema = z.object({ k: z.number().int(), n: z.number().int(), value: z.number().nullable(), low: z.number().nullable(), high: z.number().nullable() });

export const decisionArmSchema = z
  .object({
    agentMode: z.enum(['standard', 'decision_model']).describe('The mode the arm was set to run when the benchmark was created: `decision_model`, or `standard` with `reason`.'),
    source: z.enum(BENCHMARK_ARM_MODE_SOURCES).describe("Where it came from: the policy's setting, your default, or a switch that forced Standard."),
    reason: z.enum(BENCHMARK_ARM_MODE_REASONS).nullable().describe('Why an arm whose policy asked for the decision model runs Standard: `admin_off`, `no_key`, `user_off` (when the benchmark was created) or `compare` (a benchmark arm runs one mode).'),
    live: z.array(z.string()).describe('The decision points that acted in its trials (from a trial run\'s policy snapshot); empty: every point in shadow (asked and recorded, the LLM decides).'),
    trials: z
      .object({
        decisionModel: z.number().int().describe('Trials whose run ran the decision model.'),
        forcedStandard: z.number().int().describe('Trials that ran Standard because the administrator\'s switch was off or the backend had no key when they started.'),
        reasons: z.partialRecord(z.enum(['admin_off', 'no_key']), z.number().int()).describe('`forcedStandard` by reason.'),
      })
      .describe("The arm's trials that started a run, by the mode they ran."),
    calls: z.number().int().describe('Calls to the decision backend (one per round the gate asked).'),
    failures: z.number().int().describe('Calls that failed (the round went to the LLM).'),
    inputTokens: z.number().int(),
    estimatedCostUsd: z.number().describe("An ESTIMATE from the backend's published input price, never a bill; not in the arm's model cost."),
    latencyMs: z.object({ n: z.number().int(), p50: z.number().nullable(), p95: z.number().nullable() }).describe('Latency of a round\'s call (nearest rank).'),
    rounds: z.number().int().describe('Rounds the gate asked the decision model.'),
    acted: z.number().int().describe('Steps the decision model took (a live point); 0 in shadow.'),
    d1: z
      .object({
        asked: z.number().int().describe('Rounds D1 (the next routine action) was asked.'),
        answered: z.number().int().describe('D1 gave a mark, scroll or wait (not "none", not unanswered).'),
        agreement: rateSchema.describe("D1's pick against the LLM's own step in that round, where the LLM's step can be read as a mark, scroll or wait (the masked round record gives the marks): `k` agreed of `n` comparable."),
      })
      .describe('D1 against the LLM.'),
    wouldAct: z
      .object({
        rounds: z.number().int().describe('Rounds where every rule passed and only shadow (or provisional thresholds) kept the decision model from acting.'),
        d1: z.number().int().describe('Of them, a D1 routine step (a click, a scroll or a wait).'),
        d3: z.number().int().describe('Of them, a D3 page-type route (a wait, a banner\'s close control, the learned sign-in).'),
        agreement: rateSchema.describe("Of the D1 ones, how many picked what the LLM then did (comparable rounds only): what acting live would have kept."),
      })
      .describe('What the decision model would have decided (phase 2 of the white paper, §10).'),
  })
  .describe("E62.17: the arm's agent mode and the decision model's numbers. Absent for an arm that is plain Standard.");
export type DecisionArm = z.infer<typeof decisionArmSchema>;
