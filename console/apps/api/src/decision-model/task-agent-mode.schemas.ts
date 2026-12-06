// The REST shapes of a task's agent mode (E62.8, #1403): `GET|PUT /api/tasks/{id}/decision-model`, and the `agentMode` a run start may
// send. Codes only: never a goal, a page or a value.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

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
