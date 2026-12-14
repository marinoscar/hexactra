import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { connectionSelectionsField } from '../connections/agent-connections';
import { profileNameSchema } from '../fleet/fleet.schemas';
import { policyRefSchema } from '../policies/policies.schemas';
import { TASK_DEFAULTS } from './task-defaults';
import { taskSchedulesField } from './task-list.schemas';
import { taskOutputsField } from './task-outputs.schemas';
import { taskParametersField } from './task-params.schemas';
import { MAX_ALLOWED_NUMBERS, PHONE_INSTRUCTIONS_MAX } from './task-phone';

/** A site an agent may visit: a hostname, or `*.` and a hostname. */
export const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/, 'A hostname such as example.test or *.example.test');

/** `Task.unattendedPayments`: what an unattended run that used a saved login does at a payment step (E37.3). */
export const UNATTENDED_PAYMENTS = ['ask', 'allow'] as const;
export type UnattendedPayments = (typeof UNATTENDED_PAYMENTS)[number];

/** `Task.needsBrowser` (E39.7): whether the task's runs open a browser. */
export const NEEDS_BROWSER = ['auto', 'always', 'never'] as const;
export type NeedsBrowser = (typeof NEEDS_BROWSER)[number];

/** `Task.planning` (E60.2): whether the task's runs plan. `auto` lets the agent decide; `always` asks for a plan first. */
export const PLANNING = ['auto', 'always'] as const;
export type Planning = (typeof PLANNING)[number];

/** `Task.connectionsMode` (#967), deprecated by E50.17: accepted and ignored; every run gets what the owner switched on. */
export const CONNECTIONS_MODE = ['all', 'listed'] as const;
export type ConnectionsMode = (typeof CONNECTIONS_MODE)[number];

const taskFields = {
  name: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(4000),
  profile: profileNameSchema,
  hostId: z.uuid().nullable(),
  hostFallback: z.boolean(),
  allowedDomains: z.array(domainSchema).max(50),
  // Deprecated by agent policies (#401): still accepted for one release. They map to a
  // derived personal policy named "Task: <name>" and the response carries a `Deprecation` header.
  maxSteps: z.number().int().min(1).max(1000).meta({ deprecated: true }).describe('Deprecated, removed in the release after the one that introduced agent policies: use an agent policy (`policyId`). Maps to the policy\'s `budget.maxActions`.'),
  maxMinutes: z.number().int().min(1).max(480).meta({ deprecated: true }).describe('Deprecated, removed in the release after the one that introduced agent policies: use an agent policy (`policyId`). Maps to the policy\'s `budget.maxActiveMinutes`.'),
  confirmRiskyActions: z.boolean(),
  model: z.string().trim().min(1).max(200).nullable().meta({ deprecated: true }).describe('Deprecated, removed in the release after the one that introduced agent policies: use an agent policy (`policyId`). Maps to the policy\'s `models.pins.standard`.'),
  policyId: policyRefSchema.nullable().describe("The task's agent policy: an own policy's UUID or `builtin:<key>`. `null` follows the user's default policy."),
  parameters: taskParametersField,
  outputs: taskOutputsField,
  useSavedLogins: z
    .boolean()
    .meta({ deprecated: true })
    .describe(
      "Deprecated (E58.10, #1227): accepted and ignored; always `true` in a response. Saved logins are always on: a run signs in from the owner's saved logins whenever the deployment's secrets switch is on and the owner's provider is ready (Vault connected, or the built-in store).",
    ),
  useSavedIdentity: z
    .boolean()
    .meta({ deprecated: true })
    .describe(
      "Deprecated (E58.10, #1227): accepted and ignored; always `true` in a response. Saved identity details are always on with saved logins when the provider holds them; the model never reads a value.",
    ),
  useSavedCards: z
    .boolean()
    .describe(
      "Let the agent pay with a saved card (E37.7) under the owner's per-merchant approval and amount limit: it names the card and the fields, the fabric types them, so the model never reads a number, an expiry or a code. The owner approves each merchant and amount (and may remember it with a required limit); an unattended run types a card only with `unattendedPayments: allow` and a matching remembered approval. Off by default (a per-task opt-in), and it works only with saved logins available and a provider that has a merchant grant for the card.",
    ),
  unattendedPayments: z
    .enum(UNATTENDED_PAYMENTS)
    .describe(
      "What an unattended run (a schedule, the API or an AI app) does at a payment step after it signed in with a saved login: `ask` (the default) keeps the confirmation on for that run even when `confirmRiskyActions` is off; `allow` leaves the task's own setting. The owner's saved approvals still apply.",
    ),
  needsBrowser: z
    .enum(NEEDS_BROWSER)
    .describe(
      "Whether the task's runs open a browser (E39.7). `auto` (the default): a run that has connections opens the browser when its first browser tool is called, so a job that needs only mail, a calendar or documents never allocates a node; a run with no connection opens it at the start, as before. `always`: open it at the start. `never`: no browser tool is offered and none is opened.",
    ),
  planning: z
    .enum(PLANNING)
    .describe(
      "Whether the task's runs keep a plan (E60.2): a checklist the agent writes, re-reads every round and the owner sees live on the run page. `auto` (the default): the agent makes one when the work has several steps. `always`: the run sets its plan before it acts; best for long research or multi-part tasks. An agent policy can switch planning off.",
    ),
  connectionsMode: z
    .enum(CONNECTIONS_MODE)
    .meta({ deprecated: true })
    .describe(
      'Deprecated (E50.17): accepted and ignored for one release. Every run may use everything the owner switched on in Accounts and tools; a task cannot limit it.',
    ),
  connections: connectionSelectionsField,
  recordVideo: z
    .boolean()
    .describe(
      "Record a video of each run's browser tab (epic #755). Off by default. The video is NOT masked (a card number or an address on the page is visible), is played only by the owner on the run page, is never exported or delivered, and is deleted after the admin's retention period (30 days by default).",
    ),
  // Phone calls (E64.16, #1519): per-task opt-ins, accepted and stored whether or not the owner's phone is switched on.
  recordCalls: z
    .boolean()
    .describe("Record the audio of this task's phone calls (E64.16). Off by default; the call announces the recording. A run copies it when it is created (a run start's `recordCalls` overrides it for that run)."),
  phoneInstructions: z
    .string()
    .max(PHONE_INSTRUCTIONS_MAX)
    .nullable()
    .describe(
      "Instructions for this task's phone calls (E64.16): tone, how to introduce yourself, what to say about the AI. At most 2000 characters; empty or null uses the owner's default. Guidance, like a skill: it widens nothing, never holds Secret Material (a 400 `PHONE_INSTRUCTIONS_SECRET`), and never appears in a step, the trace, a log, a run export or a task file.",
    ),
  allowedNumbers: z
    .array(z.string().max(40))
    .max(MAX_ALLOWED_NUMBERS)
    .describe(
      "The only numbers this task's calls may dial (E64.16), at most 20. United States numbers, written any usual way and stored in E.164 (`+15550100199`); an emergency, service or premium-rate number or a number of another country is a 400 `INVALID_PHONE_NUMBER`. Empty (the default): any number the owner gave.",
    ),
};

export const createTaskSchema = z.object({
  ...taskFields,
  profile: taskFields.profile.default('default'),
  hostId: taskFields.hostId.optional(),
  hostFallback: taskFields.hostFallback.default(true),
  allowedDomains: taskFields.allowedDomains.default([]),
  // A human emulator with the owner's full authority (#366): room to work,
  // and no confirmation before purchases unless the task opts in.
  maxSteps: taskFields.maxSteps.default(TASK_DEFAULTS.maxSteps),
  maxMinutes: taskFields.maxMinutes.default(TASK_DEFAULTS.maxMinutes),
  confirmRiskyActions: taskFields.confirmRiskyActions.default(false),
  model: taskFields.model.optional(),
  policyId: taskFields.policyId.optional(),
  parameters: taskFields.parameters.optional(),
  outputs: taskFields.outputs.optional(),
  // Deprecated (E58.10): accepted and ignored.
  useSavedLogins: taskFields.useSavedLogins.optional(),
  useSavedIdentity: taskFields.useSavedIdentity.optional(),
  useSavedCards: taskFields.useSavedCards.optional(),
  unattendedPayments: taskFields.unattendedPayments.default('ask'),
  needsBrowser: taskFields.needsBrowser.default('auto'),
  planning: taskFields.planning.default('auto'),
  connectionsMode: taskFields.connectionsMode.optional(),
  connections: taskFields.connections.optional(),
  recordVideo: taskFields.recordVideo.default(false),
  recordCalls: taskFields.recordCalls.default(false),
  phoneInstructions: taskFields.phoneInstructions.optional(),
  allowedNumbers: taskFields.allowedNumbers.default([]),
  schedules: taskSchedulesField.optional(),
});
export class CreateTaskDto extends createZodDto(createTaskSchema) {}

// Built from the fields without their defaults: zod 4 applies `.default()`
// inside `.partial()`, which would reset every field a PATCH leaves out.
export const updateTaskSchema = z.object(taskFields).partial().refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });
export class UpdateTaskDto extends createZodDto(updateTaskSchema) {}

// The runs list, its shared filter (`runFilterSchema`) and the counts query live in runs.schemas.ts (#420).
export { ListRunsDto, RunCountsQueryDto, listRunsSchema, runCountsQuerySchema, runFilterSchema, type RunFilter } from './runs.schemas';
