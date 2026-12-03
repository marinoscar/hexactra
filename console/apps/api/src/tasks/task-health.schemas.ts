// Health checks (E59.2, #1293): the API's shapes.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { HEALTH_PROBLEMS } from './task-health';

export const taskHealthItemSchema = z.object({
  taskId: z.string().uuid(),
  taskName: z.string(),
  on: z.boolean().describe('Whether the task\'s runs are health checks: your switch, else the default rule (on for a task whose name or goal says keep-alive, keep alive or session active).'),
  source: z.enum(['owner', 'default']).describe('`owner`: you set the switch. `default`: it follows the rule.'),
  site: z.string().nullable().describe('The site the task keeps signed in (a registrable domain such as marriott.com), from its goal or allowed sites; null when unknown.'),
  status: z.enum(['ok', 'failed']).nullable().describe("The last check's verdict; null before the first checked run."),
  problem: z.enum(HEALTH_PROBLEMS).nullable().describe('What broke: `asked` (the site asked for a sign-in or a code), `stalled`, `failed`, `slow` (over 3× the usual time) or `connection` (a connected account\'s problem).'),
  reason: z.string().nullable().describe('What broke, in plain words.'),
  fix: z.string().nullable().describe('The one thing to do.'),
  lastRunId: z.string().uuid().nullable(),
  checkedAt: z.string().datetime().nullable(),
  signedInAt: z.string().datetime().nullable().describe('When a run of the task last succeeded: the site was signed in as of then.'),
});
export const taskHealthSiteSchema = z.object({
  site: z.string(),
  signedInAt: z.string().datetime().nullable().describe('The latest successful check of any task for the site.'),
  status: z.enum(['ok', 'failed']).nullable().describe("The verdict of the site's most recent check."),
});
export const taskHealthListSchema = z.object({
  items: z.array(taskHealthItemSchema).describe('Every task of yours, with whether its runs are health checks and the last verdict.'),
  sites: z.array(taskHealthSiteSchema).describe('Per site of the tasks with the check on: signed in as of when.'),
});
export const putTaskHealthSchema = z.object({ enabled: z.boolean().nullable().describe('`true` or `false` sets the switch; `null` goes back to the default rule.') }).strict();

export class TaskHealthItemResponseDto extends createZodDto(taskHealthItemSchema) {}
export class TaskHealthListResponseDto extends createZodDto(taskHealthListSchema) {}
export class PutTaskHealthDto extends createZodDto(putTaskHealthSchema) {}
export type TaskHealthItem = z.infer<typeof taskHealthItemSchema>;
export type TaskHealthList = z.infer<typeof taskHealthListSchema>;
