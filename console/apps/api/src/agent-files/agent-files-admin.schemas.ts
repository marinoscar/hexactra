// The administrator's view of agent files (E57.3, #1136): the `files` system settings and what is stored right now. Counts and
// bytes over the whole deployment: never a file, a name or an owner.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { filesSettingsSchema } from './agent-files.settings';

export const filesAdminUsageSchema = z.object({
  files: z.number().int().describe('Files stored right now, over every owner: ready and not past their expiry.'),
  bytes: z.number().int().describe('Their bytes.'),
  owners: z.number().int().describe('Owners who hold at least one file.'),
});

export const filesAdminSettingsSchema = filesSettingsSchema.extend({
  usage: filesAdminUsageSchema,
});
export type FilesAdminSettings = z.infer<typeof filesAdminSettingsSchema>;

export const putFilesAdminSettingsSchema = filesSettingsSchema.partial().strict();

export class FilesAdminSettingsResponseDto extends createZodDto(filesAdminSettingsSchema) {}
export class PutFilesAdminSettingsDto extends createZodDto(putFilesAdminSettingsSchema) {}
