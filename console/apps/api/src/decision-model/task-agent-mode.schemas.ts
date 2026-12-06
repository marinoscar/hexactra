// The REST shapes of a task's agent mode (E62.8, #1403): `GET|PUT /api/tasks/{id}/decision-model`, and the `agentMode` a run start may
// send. Codes only: never a goal, a page or a value.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { taskInputsField } from '../tasks/task-params.schemas';
import { AGENT_MODES, TASK_AGENT_MODES } from './resolve-agent-mode';

/** The optional `agentMode` of `POST /api/runs` and `POST /api/tasks/{id}/runs`: this run only, over the task's and your default. */
export const agentModeField = z
  .enum(AGENT_MODES)
  .describe(
    "This run's agent mode (experimental, E62), over the task's and your default: `standard` (today's agent), `decision_model` or `compare`. Refused with `400 AGENT_MODE_UNAVAILABLE` while your administrator's switch or your own is off (or the backend has no key). Absent: the task's setting, then your default.",
  );

const effectiveSchema = z.object({
  mode: z.enum(AGENT_MODES).describe('The mode the next run of this task takes (without a run override).'),
  source: z.enum(['task', 'user', 'forced_standard']).describe('Where it comes from: the task, your default (`user`), or Standard forced by a switch or a missing key.'),
  reason: z.enum(['admin_off', 'no_key', 'user_off', 'default']).optional().describe('Why: `default` when it is your default way of running; `no_key` when the backend has no key.'),
});

export const taskAgentModeSchema = z.object({
  taskId: z.uuid(),
  agentMode: z.enum(TASK_AGENT_MODES).describe('The task\'s setting: `default` (Use my default, the initial value), `decision_model` (On), `standard` (Off) or `compare` (Compare with today\'s agent).'),
  safeToRunTwice: z.boolean().describe('The owner says this task can run twice back to back (a paired comparison needs it). Off by default.'),
  effective: effectiveSchema.describe("What the task's next run takes, after the switches and your default."),
});
export type TaskAgentModeView = z.infer<typeof taskAgentModeSchema>;

export const putTaskAgentModeSchema = z
  .object({
    agentMode: z.enum(TASK_AGENT_MODES).optional().describe('`default`, `decision_model`, `standard` or `compare`.'),
    safeToRunTwice: z.boolean().optional().describe('This task can run twice back to back.'),
  })
  .strict();

export class TaskAgentModeResponseDto extends createZodDto(taskAgentModeSchema) {}
export class PutTaskAgentModeDto extends createZodDto(putTaskAgentModeSchema) {}

// Comparisons (E62.12, #1407): `POST /api/tasks/{id}/decision-model/compare`, `GET /api/tasks/{id}/decision-model/comparisons`,
// `GET /api/decision-model/comparisons/{id}` and `POST /api/decision-model/comparisons/{id}/stop`. Ids and codes only.
const comparisonRunSchema = z.object({
  runId: z.uuid().nullable().describe("The run's id (a paired comparison's two ids are fixed when it is created); null for the second run of an alternate pair that has not started."),
  mode: z.enum(['standard', 'decision_model']).describe('The mode this arm runs.'),
  status: z.string().nullable().describe("The run's status; null while it does not exist yet (the second run of a pair is queued until the first ends)."),
});

export const comparisonSchema = z.object({
  id: z.uuid(),
  taskId: z.uuid(),
  kind: z.enum(['alternate', 'paired']).describe('`alternate`: two consecutive runs of a task in Compare mode. `paired`: Compare now, two runs back to back.'),
  order: z.enum(['standard_first', 'decision_model_first']).describe('Which mode ran first; a paired comparison takes the other order from the last one.'),
  status: z
    .string()
    .describe('alternate: `open` or `done`. paired: `first_running` (the second is queued), `second_running`, `done`, `stopped` or `failed`.'),
  stopReason: z.string().nullable().describe('Why a paired comparison ended early: `owner_stopped`, `unknown_outcome`, `task_deleted` or `start_failed`.'),
  first: comparisonRunSchema,
  second: comparisonRunSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const compareNowSchema = z
  .object({ inputs: taskInputsField.optional().describe('Values for both runs (the second run gets the values the first one ran with).') })
  .strict();

export class ComparisonResponseDto extends createZodDto(comparisonSchema) {}
export class ComparisonListResponseDto extends createZodDto(z.object({ items: z.array(comparisonSchema) })) {}
export class CompareNowDto extends createZodDto(compareNowSchema) {}
