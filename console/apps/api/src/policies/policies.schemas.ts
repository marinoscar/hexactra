import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { TIERS, agentPolicySpecSchema } from './agent-policy.schema';
import { resolvedTiersSchema } from './model-tiers.schema';
import { parsePolicyRef } from './builtin-policies';
import { POLICY_SOURCES } from './policy-snapshot';

/** A policy reference: an own policy's UUID or `builtin:<key>`. */
export const policyRefSchema = z
  .string()
  .trim()
  .max(64)
  .refine((v) => parsePolicyRef(v) !== null, { message: 'A policy id: a UUID or builtin:<economy|balanced|thorough|unlimited>' })
  .describe("An agent policy's id: a UUID for the user's own policy, or `builtin:<key>` for a built-in one.");

const name = z.string().trim().min(1).max(100).describe('Unique among the user\'s policies.');
const description = z.string().trim().max(500).nullable().describe('What the policy is for.');

export const createPolicySchema = z.object({
  name,
  description: description.optional(),
  spec: agentPolicySpecSchema,
});
export class CreatePolicyDto extends createZodDto(createPolicySchema) {}

export const updatePolicySchema = z
  .object({ name: name.optional(), description: description.optional(), spec: agentPolicySpecSchema.optional() })
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });
export class UpdatePolicyDto extends createZodDto(updatePolicySchema) {}

export const duplicatePolicySchema = z.object({ name });
export class DuplicatePolicyDto extends createZodDto(duplicatePolicySchema) {}

export const deletePolicyQuerySchema = z.object({
  reassignTo: policyRefSchema.optional().describe('Move the tasks and schedules that use the policy to this one before deleting it.'),
});
export class DeletePolicyQueryDto extends createZodDto(deletePolicyQuerySchema) {}

export const setDefaultPolicySchema = z.object({
  policyId: policyRefSchema.nullable().describe('The new default policy; `null` goes back to `builtin:balanced`.'),
});
export class SetDefaultPolicyDto extends createZodDto(setDefaultPolicySchema) {}

/** `PUT /api/agent-policies/:id/enabled` (#1453). */
export const setPolicyEnabledSchema = z.object({
  enabled: z.boolean().describe('false hides the policy from the pickers (chat, task form, New run, schedule editor); true offers it again.'),
});
export class SetPolicyEnabledDto extends createZodDto(setPolicyEnabledSchema) {}

/** `GET /api/agent-policies?enabled=true` (#1453). */
export const listPoliciesQuerySchema = z.object({
  enabled: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional()
    .describe('`true` lists only the policies that are on (what the pickers offer); `false` only those that are off. Omit for all.'),
});
export class ListPoliciesQueryDto extends createZodDto(listPoliciesQuerySchema) {}

// ---- Responses (OpenAPI) ----

const iso = z.string().describe('ISO 8601 timestamp');

export const agentPolicyResponseSchema = z.object({
  id: z.string().describe('A UUID, or `builtin:<key>` for a built-in policy.'),
  name: z.string(),
  description: z.string().nullable(),
  version: z.number().int().describe('The `If-Match` value for the next edit. Built-ins carry a constant.'),
  builtin: z.boolean().describe('Built-in policies are code: read-only, never deleted, only duplicated.'),
  spec: agentPolicySpecSchema,
  isDefault: z.boolean().describe("True for the user's default policy."),
  usage: z.object({ tasks: z.number().int(), schedules: z.number().int() }).describe('How many of the user\'s tasks and schedules reference the policy.'),
  hasNoHardStop: z.boolean().describe('True when every budget limit is unlimited: the run only ends by finishing, a stop or a stall.'),
  enabled: z.boolean().describe('Offered in the pickers (chat, task form, New run, schedule editor). A policy that is off still runs when a task, schedule, chat or request names it. Your default is always on.'),
  createdAt: iso.nullable(),
  updatedAt: iso.nullable(),
});
export class AgentPolicyResponseDto extends createZodDto(agentPolicyResponseSchema) {}

export const defaultPolicyResponseSchema = z.object({
  policyId: z.string().describe('The default policy: its id, or `builtin:balanced` when none was chosen.'),
  explicit: z.boolean().describe('False when the user never chose one.'),
});
export class DefaultPolicyResponseDto extends createZodDto(defaultPolicyResponseSchema) {}

export const policySummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    version: z.number().int(),
    source: z.enum(POLICY_SOURCES).describe('Why this policy applied: the run request, the schedule, the task, the user default or the system default.'),
    builtin: z.boolean(),
  })
  .describe('The agent policy a run runs under; null until the run has started.');

export const effectiveTiersQuerySchema = z.object({
  policyId: policyRefSchema.optional().describe("Resolve the tiers for this policy's pins instead of the user's default policy."),
});
export class EffectiveTiersQueryDto extends createZodDto(effectiveTiersQuerySchema) {}

export const effectiveTiersResponseSchema = z.object({
  policy: z.object({ id: z.string(), name: z.string(), startTier: z.enum(TIERS), maxTier: z.enum(TIERS) }).describe('The policy whose pins were applied: the default one unless `policyId` was given.'),
  tiers: resolvedTiersSchema.describe('Per tier: the model and where it came from (pin, user, deployment, fill-down or the platform default), effort, output cap, fallback and capability flags.'),
});
export class EffectiveTiersResponseDto extends createZodDto(effectiveTiersResponseSchema) {}

/** `GET /api/agent-policies/model-speed` (E58.27). */
export const modelSpeedResponseSchema = z
  .object({
    thresholdMs: z.number().int().describe('Above this average per call a model is called slow (8000)'),
    days: z.number().int().describe('How many days of runs were read (30)'),
    models: z
      .array(
        z.object({
          model: z.string().describe('The model, as provider:model'),
          calls: z.number().int().describe('Measured calls'),
          runs: z.number().int().describe('Runs that used it'),
          avgMs: z.number().int().describe('Average milliseconds per call'),
          slow: z.boolean().describe('Averaged more than thresholdMs per call'),
          finished: z.number().int().describe('E59.6: of those runs, how many finished (succeeded or failed)'),
          succeeded: z.number().int().describe('E59.6: of those runs, how many succeeded'),
          successRate: z.number().nullable().describe('E59.6: succeeded / finished (0 to 1, two places); null when none finished'),
        }),
      )
      .describe('Per model, slowest first; empty when no recent run measured its calls'),
    capable: z
      .object({
        model: z.string().describe('The model, as provider:model'),
        source: z.enum(['deployment', 'user']).describe("Found in the deployment's model tiers, or in your own"),
      })
      .nullable()
      .describe("E59.6: a model that can drive a browser (tool calls, images, not slow): the deployment's Frontier, Standard or Fast model, then your own. The task form offers it for a policy whose every tier cannot; a run on such a policy moves to it after two stalls unless provider fallback is off. Null when none is."),
  })
  .describe("How fast each model answered in your recent runs: the policy editor warns when a tier's model is slow");
export class ModelSpeedResponseDto extends createZodDto(modelSpeedResponseSchema) {}
