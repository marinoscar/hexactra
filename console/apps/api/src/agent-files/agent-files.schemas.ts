// The shapes of the Files API (E57.4, #1137; docs/files.md): what a file looks like to its owner, the list page, the link and
// the usage line. Metadata only: never the bytes, never the storage key, never the user id.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { AGENT_FILE_ERROR_CODES } from './agent-files.errors';
import { AGENT_FILE_SOURCES } from './agent-files.metrics';
import type { AgentFileMeta } from './agent-files.service';

export const agentFileViewSchema = z.object({
  id: z.string().uuid(),
  handle: z.string().describe('What the agent calls the file: `file_` and ten hex digits. Every route takes the id or the handle.'),
  name: z.string().describe('The sanitised name. Text a web page may have chosen: show it as text, never as markup, and never build a path or a link from it.'),
  contentType: z.string().describe('The type found in the bytes, not the one a page or a name claimed.'),
  mismatch: z.boolean().describe("The type found in the bytes disagrees with the name's extension."),
  size: z.number().int().describe('Bytes.'),
  sha256: z.string().nullable().describe('The SHA-256 of the bytes, hex; null until the file is stored.'),
  source: z.enum(AGENT_FILE_SOURCES).describe('Where it came from: `download` (the agent downloaded it), `owner` (you added it), `account`, `mail`, `mcp`, `web`, `generated`.'),
  runId: z.string().uuid().nullable().describe('The run that stored it; null for a file you added, a chat file, or after the run was deleted.'),
  chatId: z.string().uuid().nullable(),
  originDomain: z.string().nullable().describe('The site it came from (the registrable domain only); null for a file you added.'),
  state: z.enum(['pending', 'ready', 'failed']).describe('`ready` is stored and usable. A list holds `ready` files only.'),
  failureCode: z.enum(AGENT_FILE_ERROR_CODES).nullable().describe('Why storing it failed; null otherwise.'),
  createdAt: z.string(),
  expiresAt: z.string().describe('When it is deleted. Fixed when the file is stored; nothing extends it.'),
});
export type AgentFileView = z.infer<typeof agentFileViewSchema>;

export function agentFileView(f: AgentFileMeta): AgentFileView {
  return {
    id: f.id,
    handle: f.handle,
    name: f.name,
    contentType: f.contentType,
    mismatch: f.mismatch,
    size: f.size,
    sha256: f.sha256,
    source: f.source,
    runId: f.runId,
    chatId: f.chatId,
    originDomain: f.originDomain,
    // A deleted file is never returned: the store answers FILE_NOT_FOUND for it.
    state: f.state as AgentFileView['state'],
    failureCode: f.failureCode,
    createdAt: f.createdAt.toISOString(),
    expiresAt: f.expiresAt.toISOString(),
  };
}

export const listFilesQuerySchema = z.object({
  runId: z.string().uuid().optional().describe('Only the files this run stored.'),
  source: z.enum(AGENT_FILE_SOURCES).optional().describe('Only files from this source.'),
  limit: z.coerce.number().int().min(1).max(200).optional().describe('Page size, 1 to 200. Default 50.'),
  cursor: z.string().uuid().optional().describe('`nextCursor` of the page before, with the same filters.'),
});

export const filePageSchema = z.object({
  items: z.array(agentFileViewSchema).describe('Stored files that have not expired, newest first.'),
  nextCursor: z.string().nullable().describe('Pass it back as `cursor` for the next page; null is the end.'),
});

export const fileLinkSchema = z.object({
  url: z.string().describe('A same-origin path to the bytes. It needs no token and names this one file; it stops working at `expiresAt`.'),
  expiresAt: z.string().describe('15 minutes from now, or when the file itself expires if that is sooner.'),
});

export const fileUsageSchema = z.object({
  enabled: z.boolean().describe('Whether agent files are switched on (`files.enabled`). Off: the counts are zero and every other route answers `409 FILES_OFF`.'),
  files: z.number().int().describe('Your stored files that have not expired.'),
  bytes: z.number().int().describe('Their bytes.'),
  quotaUsedBytes: z.number().int().describe('Bytes that count against your quota.'),
  quotaBytes: z.number().int().describe('The most you may hold at a time (`files.ownerQuotaMb`).'),
  maxFileBytes: z.number().int().describe('The largest one file may be (`files.maxFileMb`).'),
  keepHours: z.number().int().describe('A file is deleted this many hours after it is stored (`files.keepHours`).'),
});
export type FileUsageView = z.infer<typeof fileUsageSchema>;

export class AgentFileResponseDto extends createZodDto(agentFileViewSchema) {}
export class ListFilesQueryDto extends createZodDto(listFilesQuerySchema) {}
export class FilePageResponseDto extends createZodDto(filePageSchema) {}
export class FileLinkResponseDto extends createZodDto(fileLinkSchema) {}
export class FileUsageResponseDto extends createZodDto(fileUsageSchema) {}
