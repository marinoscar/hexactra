// The REST shapes of a policy's agent mode (E62.16, #1452): `GET|PUT /api/agent-policies/{id}/decision-model`. The user's own setting
// for a policy (a built-in or one of theirs); never part of the policy's spec, version or export. Codes only.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { AGENT_MODES, POLICY_AGENT_MODES } from './resolve-agent-mode';

/** What a run takes, without a run override, after the switches and the user's default. */
export const effectiveAgentModeSchema = z.object({
  mode: z.enum(AGENT_MODES).describe('The mode a run takes (without a run override).'),
  source: z.enum(['policy', 'user', 'forced_standard']).describe('Where it comes from: the policy\'s setting, your default (`user`), or Standard forced by a switch or a missing key.'),
  reason: z.enum(['admin_off', 'no_key', 'user_off', 'default']).optional().describe('Why: `default` when it is your default way of running; `no_key` when the backend has no key.'),
});

export const policyAgentModeSchema = z.object({
  policyId: z.string().describe('The policy: `builtin:<key>` or the id of one of your own.'),
  policyName: z.string().describe("The policy's name."),
  agentMode: z
    .enum(POLICY_AGENT_MODES)
    .describe("Your setting for this policy: `default` (Use my default, the initial value), `decision_model` (On), `standard` (Off) or `compare` (Compare with today's agent)."),
  effective: effectiveAgentModeSchema.describe('What a run under this policy takes, after the switches and your default.'),
});
export type PolicyAgentModeView = z.infer<typeof policyAgentModeSchema>;

export const putPolicyAgentModeSchema = z
  .object({ agentMode: z.enum(POLICY_AGENT_MODES).describe('`default`, `decision_model`, `standard` or `compare`.') })
  .strict();

export class PolicyAgentModeResponseDto extends createZodDto(policyAgentModeSchema) {}
export class PutPolicyAgentModeDto extends createZodDto(putPolicyAgentModeSchema) {}
