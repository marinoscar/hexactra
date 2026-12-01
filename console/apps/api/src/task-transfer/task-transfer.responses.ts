import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/** `POST /api/tasks/import` (#1257). */
export const taskImportResponseSchema = z.object({
  taskId: z.uuid().describe('The new task.'),
  name: z.string().describe('Its name: the file\'s, or with " (imported)" when that name was taken.'),
  notes: z
    .array(z.object({ code: z.string(), message: z.string() }))
    .describe('What came in switched off or was left out: `schedules_off`, `deliveries_off`, `policy_missing`, `memory_missing`, `account_missing`, `delivery_skipped`, `webhook_secret`, `renamed`.'),
  deliveries: z
    .array(z.object({ id: z.uuid(), kind: z.string(), signingSecret: z.string().nullable().describe('`webhook` only: its new signing secret, shown this once.') }))
    .describe('The deliveries created, all switched off.'),
});
export class TaskImportResponseDto extends createZodDto(taskImportResponseSchema) {}
