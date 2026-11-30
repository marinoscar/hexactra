// E57.2 (#1135): the `files` namespace of the SYSTEM settings document (Admin, `system_settings:write`): whether the agent may
// hold files at all, how long one lives, how large one may be and how much one owner may hold (docs/files.md). Registered
// before `SettingsModule.forRoot()` composes the request bodies (the import in src/platform/platform.ts).
import { registerSystemSettingsNamespaces, type SystemSettingsNamespace } from '@marinoscar/platform-api/settings';
import { z } from 'zod';

/** The most hours a file may be kept (30 days). */
export const FILES_MAX_KEEP_HOURS = 720;
/** The largest one file may ever be, in MB (owner decision 3, epic #1133). */
export const FILES_MAX_FILE_MB = 500;
/** The most one owner may be allowed to hold, in MB (1 TB). */
export const FILES_MAX_OWNER_QUOTA_MB = 1_048_576;
/** The bounds of the reading settings (E57.18, #1152). */
export const FILES_MAX_READ_CHARS = 5_000_000;
export const FILES_MAX_READ_CALL_CHARS = 500_000;
/** The most file pages one run may see with file_view (E58.18, #1247). */
export const FILES_MAX_VIEW_PAGES_PER_RUN = 500;
/** The largest file an added tool may ever be given, in MB (E57.21): it travels base64 inside one JSON request. */
export const FILES_MAX_MCP_ARGUMENT_MB = 25;
const MB = 1024 * 1024;

export const filesSettingsSchema = z.object({
  enabled: z.boolean().describe('Whether the agent may hold files. Off: no file tool is offered and the file store answers FILES_OFF. Default on.'),
  keepHours: z
    .number()
    .int()
    .min(1)
    .max(FILES_MAX_KEEP_HOURS)
    .describe('A stored file is deleted this many hours after it was stored. Nothing extends it. 1 to 720. Default 24.'),
  maxFileMb: z.number().int().min(1).max(FILES_MAX_FILE_MB).describe('The largest one file may be, in MB. A longer file is refused while it is written. 1 to 500. Default 500.'),
  ownerQuotaMb: z
    .number()
    .int()
    .min(1)
    .max(FILES_MAX_OWNER_QUOTA_MB)
    .describe('The most one owner may hold at a time, in MB, over all their files. Default 5120 (5 GB).'),
  webFetchSaveMb: z
    .number()
    .int()
    .min(1)
    .max(FILES_MAX_FILE_MB)
    .describe(
      'The largest file `web_fetch` may keep from the public web, in MB (E57.22). A longer response is aborted and nothing is stored. One run may keep five times this in total. `maxFileMb` still applies. 1 to 500. Default 100.',
    ),
  fileReadChars: z
    .number()
    .int()
    .min(1_000)
    .max(FILES_MAX_READ_CHARS)
    .describe('The most characters of text one run may read from files with file_read, over all its calls. 1,000 to 5,000,000. Default 200000.'),
  fileReadCallChars: z
    .number()
    .int()
    .min(1_000)
    .max(FILES_MAX_READ_CALL_CHARS)
    .describe('The most characters one file_read call returns; the agent continues with an offset. 1,000 to 500,000. Default 50000.'),
  fileReadMaxMb: z
    .number()
    .int()
    .min(1)
    .max(FILES_MAX_FILE_MB)
    .describe('The largest file file_read parses, in MB. A longer text file is read up to here; a longer PDF, Word or Excel file is refused (TOO_LARGE_TO_READ). 1 to 500. Default 50.'),
  mcpFileArgumentMb: z
    .number()
    .int()
    .min(1)
    .max(FILES_MAX_MCP_ARGUMENT_MB)
    .describe(
      "The largest stored file a tool of an added MCP server may be given as an argument, in MB (E57.21). The file's content travels base64 in the call; a larger file is refused before the owner is asked. 1 to 25. Default 5.",
    ),
  viewPagesPerRun: z
    .number()
    .int()
    .min(1)
    .max(FILES_MAX_VIEW_PAGES_PER_RUN)
    .describe(
      'The most pages of PDFs and images one run may see with file_view (E58.18), over all its calls. Each page goes to the model as an image and counts toward the run\'s token and cost budgets. At most 10 a call. 1 to 500. Default 20.',
    ),
});
export type FilesSettings = z.infer<typeof filesSettingsSchema>;
export const filesSettingsPatchSchema = filesSettingsSchema.partial();

export const FILES_SETTINGS_DEFAULTS: FilesSettings = { enabled: true, keepHours: 24, maxFileMb: 500, ownerQuotaMb: 5120, webFetchSaveMb: 100, fileReadChars: 200_000, fileReadCallChars: 50_000, fileReadMaxMb: 50, mcpFileArgumentMb: 5, viewPagesPerRun: 20 };
/** One run may keep this many times `webFetchSaveMb` from the web, over all its `web_fetch` saves (E57.22). */
export const WEB_FETCH_SAVE_RUN_FACTOR = 5;

export const FILES_SYSTEM_SETTINGS = {
  key: 'files',
  description: 'Agent files: whether the agent may hold files, how long one is kept, the largest file, how much one owner may hold, how much text a run may read from files and how many file pages it may see.',
  storedSchema: filesSettingsSchema,
  patchSchema: filesSettingsPatchSchema,
  putSchema: filesSettingsSchema,
  wirePatchSchema: filesSettingsPatchSchema,
  responseSchema: filesSettingsSchema,
  defaults: FILES_SETTINGS_DEFAULTS,
  requiredOnPut: false,
  merge: (current, patch) => ({ ...FILES_SETTINGS_DEFAULTS, ...current, ...patch }),
} satisfies SystemSettingsNamespace<'files', FilesSettings, Partial<FilesSettings>>;

registerSystemSettingsNamespaces([FILES_SYSTEM_SETTINGS as unknown as SystemSettingsNamespace]);

declare module '@marinoscar/platform-api/settings' {
  interface SystemSettingsNamespaces {
    files: FilesSettings;
  }
}

/** A stored value, salvaged: a missing or malformed field takes its default. */
export function readFilesSettings(raw: unknown): FilesSettings {
  const r = (raw !== null && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof FilesSettings, unknown>>;
  const pick = <K extends keyof FilesSettings>(k: K): FilesSettings[K] => {
    if (!(k in r)) return FILES_SETTINGS_DEFAULTS[k];
    const parsed = filesSettingsSchema.shape[k].safeParse(r[k]);
    return (parsed.success ? parsed.data : FILES_SETTINGS_DEFAULTS[k]) as FilesSettings[K];
  };
  return {
    enabled: pick('enabled'),
    keepHours: pick('keepHours'),
    maxFileMb: pick('maxFileMb'),
    ownerQuotaMb: pick('ownerQuotaMb'),
    webFetchSaveMb: pick('webFetchSaveMb'),
    fileReadChars: pick('fileReadChars'),
    fileReadCallChars: pick('fileReadCallChars'),
    fileReadMaxMb: pick('fileReadMaxMb'),
    mcpFileArgumentMb: pick('mcpFileArgumentMb'),
    viewPagesPerRun: pick('viewPagesPerRun'),
  };
}

/** The settings as the store uses them: bytes and milliseconds. */
export interface FilesLimits {
  enabled: boolean;
  keepMs: number;
  maxFileBytes: number;
  ownerQuotaBytes: number;
}

export function filesLimits(s: FilesSettings): FilesLimits {
  return { enabled: s.enabled, keepMs: s.keepHours * 3_600_000, maxFileBytes: s.maxFileMb * MB, ownerQuotaBytes: s.ownerQuotaMb * MB };
}

/** When a file created at `createdAt` expires under `keepHours`. Fixed at creation; nothing extends it. */
export function fileExpiresAt(createdAt: Date, keepHours: number): Date {
  return new Date(createdAt.getTime() + keepHours * 3_600_000);
}
