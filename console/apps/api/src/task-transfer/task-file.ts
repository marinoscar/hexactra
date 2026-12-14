import { z } from 'zod';

import { IDENTITY_DEFAULT_FIELDS, MAX_PARAMETERS, MAX_VALUE_LENGTH } from '@app/shared/task-params';

import { DELIVERY_KINDS, DELIVERY_WHEN } from '../deliveries/deliveries.constants';
import { taskOutputsField } from '../tasks/task-outputs.schemas';
import { taskInputsField } from '../tasks/task-params.schemas';
import { domainSchema, NEEDS_BROWSER, PLANNING, UNATTENDED_PAYMENTS } from '../tasks/tasks.schemas';
import { profileNameSchema } from '../fleet/fleet.schemas';

/** The file's kind and the version this build writes and the newest it reads (#1257). */
export const TASK_FILE_FORMAT = 'hexactra.task';
export const TASK_FILE_FORMAT_VERSION = 1;

/** An account of the owner, named the way a person recognises it on any console: never an id. */
export const fileConnectionSchema = z.object({ provider: z.string().min(1).max(40), label: z.string().min(1).max(60) }).strict();
export type FileConnection = z.infer<typeof fileConnectionSchema>;

/** A policy: a built-in by its ref, or one of the owner's by name. */
export const filePolicySchema = z.union([
  z.object({ builtin: z.string().regex(/^builtin:[a-z0-9_-]{1,40}$/) }).strict(),
  z.object({ name: z.string().trim().min(1).max(100) }).strict(),
]);
export type FilePolicy = z.infer<typeof filePolicySchema>;

/** A parameter's saved value in a file: a fixed value, a memory by its label, or a field of the saved identity details. */
const fileDefaultSchema = z.union([
  z.object({ value: z.string().trim().min(1).max(MAX_VALUE_LENGTH) }).strict(),
  z.object({ memory: z.object({ label: z.string().trim().min(1).max(120), attribute: z.string().trim().min(1).max(100) }).strict() }).strict(),
  z.object({ identity: z.object({ field: z.enum(IDENTITY_DEFAULT_FIELDS as [string, ...string[]]) }).strict() }).strict(),
]);

const fileParameterSchema = z
  .object({
    key: z.string().trim().min(1).max(60),
    label: z.string().trim().min(1).max(80).optional(),
    type: z.enum(['text', 'number', 'money', 'date', 'choice', 'phone', 'email', 'file', 'call_number']).default('text'),
    required: z.boolean().default(true),
    options: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    help: z.string().trim().max(200).optional(),
    default: fileDefaultSchema.optional(),
    constraints: z.record(z.string(), z.unknown()).optional(),
    sensitive: z.boolean().optional(),
  })
  .strict();

const fileScheduleSchema = z
  .object({
    cron: z.string().trim().min(1).max(100),
    timezone: z.string().trim().min(1).max(64),
    concurrency: z.enum(['skip', 'queue']).default('skip'),
    policy: filePolicySchema.nullable().default(null),
    inputs: taskInputsField.nullable().default(null),
  })
  .strict();

const fileDeliverySchema = z
  .object({
    kind: z.enum(DELIVERY_KINDS),
    when: z.enum(DELIVERY_WHEN).default('always'),
    /** The delivery's settings, with every account named by `{ connection: { provider, label } }` instead of its id. */
    config: z.record(z.string(), z.unknown()),
  })
  .strict();

export const taskFileSchema = z
  .object({
    format: z.literal(TASK_FILE_FORMAT),
    formatVersion: z.number().int().min(1),
    exportedAt: z.string().max(40).optional(),
    task: z
      .object({
        name: z.string().trim().min(1).max(200),
        goal: z.string().trim().min(1).max(4000),
        profile: profileNameSchema.default('default'),
        hostFallback: z.boolean().default(true),
        allowedDomains: z.array(domainSchema).max(50).default([]),
        confirmRiskyActions: z.boolean().default(false),
        useSavedCards: z.boolean().default(false),
        unattendedPayments: z.enum(UNATTENDED_PAYMENTS).default('ask'),
        needsBrowser: z.enum(NEEDS_BROWSER).default('auto'),
        planning: z.enum(PLANNING).default('auto'),
        recordVideo: z.boolean().default(false),
        // Phone calls (E64.16): written only when set, so a file of a task without them reads on a console from before them. The phone
        // instructions are never in a file: guidance like a skill's text, they stay on the console they were written on.
        recordCalls: z.boolean().default(false),
        allowedNumbers: z.array(z.string().max(40)).max(20).default([]),
        policy: filePolicySchema.nullable().default(null),
        parameters: z.array(fileParameterSchema).max(MAX_PARAMETERS).default([]),
        outputs: taskOutputsField.default([]),
        schedules: z.array(fileScheduleSchema).max(10).default([]),
        deliveries: z.array(fileDeliverySchema).max(10).default([]),
      })
      .strict(),
  })
  .strict();
export type TaskFile = z.infer<typeof taskFileSchema>;
export type TaskFileTask = TaskFile['task'];
/** A file as this build writes it: the call fields (E64.16) only when set. */
export type WrittenTaskFile = Omit<TaskFile, 'task'> & { task: Omit<TaskFileTask, 'recordCalls' | 'allowedNumbers'> & Partial<Pick<TaskFileTask, 'recordCalls' | 'allowedNumbers'>> };

/** The name an imported task gets when its name is taken: " (imported)", then " (imported 2)" and up, within 200 characters. */
export function importedName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let n = 1; n < 1000; n += 1) {
    const suffix = n === 1 ? ' (imported)' : ` (imported ${n})`;
    const candidate = `${name.slice(0, 200 - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${name.slice(0, 180)} (imported ${Date.now()})`;
}
