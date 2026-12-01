import type { PlatformApiClient } from '@marinoscar/platform-web/core';

import type { ExportedFile } from '../policies/api';

/** The file a task export writes (#1257): `format` names it, `formatVersion` says which console can read it. */
export const TASK_FILE_FORMAT = 'hexactra.task';

export interface TaskImportNote {
  /** `schedules_off`, `deliveries_off`, `policy_missing`, `memory_missing`, `account_missing`, `delivery_skipped`, `webhook_secret`, `renamed`. */
  code: string;
  message: string;
}

export interface TaskImportResult {
  taskId: string;
  name: string;
  notes: TaskImportNote[];
  deliveries: { id: string; kind: string; signingSecret: string | null }[];
}

/** The task as a `hexactra.task` JSON file, named after it. */
export async function exportTask(api: PlatformApiClient, taskId: string, taskName: string): Promise<ExportedFile> {
  if (!api.getBlob) throw new Error('This client cannot download files');
  const res = await api.getBlob(`/tasks/${encodeURIComponent(taskId)}/export`);
  const disposition = res.headers.get('content-disposition') ?? '';
  const filename = /filename="?([^";]+)"?/i.exec(disposition)?.[1] ?? `${taskName.replace(/[^\p{L}\p{N} _-]+/gu, ' ').trim() || 'task'}.hexactra-task.json`;
  return { blob: res.blob, filename };
}

/** Always a new task; nothing is created when the file is refused. */
export function importTask(api: PlatformApiClient, file: unknown): Promise<TaskImportResult> {
  return api.post<TaskImportResult>('/tasks/import', file);
}

/** The picked file's JSON, when it looks like a task file; `null` otherwise (the server checks the rest). */
export function readTaskFile(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && (parsed as { format?: unknown }).format === TASK_FILE_FORMAT) return parsed;
  } catch {
    // not JSON
  }
  return null;
}
