// What the Files page says about a file, in plain words (E57.5, #1138). Pure functions: no call, no markup.
import type { RunStep } from '../types/runs';
import { formatBytes } from '../ui';
import type { AgentFile, AgentFileUsage, FileErrorCode } from './api';

/** The source chip's words. A source this page does not know is shown as "Stored by the agent". */
export const SOURCE_LABEL: Record<string, string> = {
  download: 'Downloaded',
  owner: 'Added by you',
  account: 'From an account',
  mail: 'From mail',
  mcp: 'From a tool',
  web: 'From the web',
  generated: 'Made by the agent',
  benchmark: 'From a benchmark',
};

/** The sources the filter offers: the six a person meets. */
export const FILTER_SOURCES = ['download', 'owner', 'account', 'mail', 'mcp', 'web'] as const;

export const sourceLabel = (source: string): string => SOURCE_LABEL[source] ?? 'Stored by the agent';

const TYPE_LABEL: Record<string, string> = {
  'application/pdf': 'PDF',
  'text/plain': 'Text',
  'text/csv': 'CSV',
  'text/html': 'HTML',
  'application/json': 'JSON',
  'application/zip': 'ZIP',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
  'application/msword': 'Word',
  'application/vnd.ms-excel': 'Excel',
  'image/png': 'PNG image',
  'image/jpeg': 'JPEG image',
  'image/gif': 'GIF image',
  'image/webp': 'WebP image',
  'image/svg+xml': 'SVG image',
  'application/octet-stream': 'Unknown type',
};

/** A content type as a person reads it: "PDF", "Excel", else the type itself. */
export const typeLabel = (contentType: string): string => TYPE_LABEL[contentType.toLowerCase().split(';')[0]!.trim()] ?? contentType;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Milliseconds until the file is deleted; 0 or less once it has expired (an unreadable date counts as expired). */
export function msLeft(expiresAt: string, now: number): number {
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) ? at - now : 0;
}

export const isExpired = (file: Pick<AgentFile, 'expiresAt'>, now: number): boolean => msLeft(file.expiresAt, now) <= 0;

/** "deleted in 5 h 12 min", "deleted in 12 min", "deleted in 3 d 4 h", "deleted in less than a minute". */
export function timeLeft(expiresAt: string, now: number): string {
  const ms = msLeft(expiresAt, now);
  if (ms <= 0) return 'deleted';
  if (ms < MINUTE) return 'deleted in less than a minute';
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  const minutes = Math.floor((ms % HOUR) / MINUTE);
  if (days > 0) return hours > 0 ? `deleted in ${days} d ${hours} h` : `deleted in ${days} d`;
  if (hours > 0) return minutes > 0 ? `deleted in ${hours} h ${minutes} min` : `deleted in ${hours} h`;
  return `deleted in ${minutes} min`;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "12 files, 310 MB of 5 GB. Files are deleted 24 hours after they are stored." The hours are the administrator's setting. */
export function usageLine(usage: Pick<AgentFileUsage, 'files' | 'bytes' | 'quotaBytes' | 'keepHours'>): string {
  return `${count(usage.files, 'file', 'files')}, ${formatBytes(usage.bytes)} of ${formatBytes(usage.quotaBytes)}. ${keepLine(usage.keepHours)}`;
}

export const keepLine = (keepHours: number): string => `Files are deleted ${count(keepHours, 'hour', 'hours')} after they are stored.`;

/** What the page says when files are off. */
export const FILES_OFF_TEXT = 'Files are switched off by the administrator.';

/**
 * A failed file call in plain words. The words come from the code alone: a server's or a page's text is never shown.
 *
 * @param maxFileBytes - the largest file, when known, for FILE_TOO_LARGE.
 */
export function fileErrorMessage(code: FileErrorCode | string | null | undefined, maxFileBytes?: number | null): string {
  switch (code) {
    case 'FILE_TOO_LARGE':
      return maxFileBytes ? `This file is too large. The largest file the agent can hold is ${formatBytes(maxFileBytes)}.` : 'This file is too large for the agent to hold.';
    case 'QUOTA_EXCEEDED':
      return 'Your file storage is full. Delete a file, or wait until one is deleted, then try again.';
    case 'FILES_OFF':
      return FILES_OFF_TEXT;
    case 'STORAGE_UNAVAILABLE':
      return 'File storage is not available right now. Try again in a moment.';
    case 'FILE_NOT_FOUND':
    case 'FILE_EXPIRED':
      return 'This file is no longer stored.';
    case 'FILE_LINK_INVALID':
      return 'The download link could not be made. Try again.';
    case 'FILE_UPLOAD_INVALID':
      return 'That could not be read as a file. Choose a file and try again.';
    case 'UPLOAD_CANCELLED':
      return 'Upload cancelled.';
    case 'FILE_UPLOAD_FAILED':
      return 'The upload did not finish. Try again.';
    default:
      return 'That did not work. Try again.';
  }
}

/** The code of whatever a file call rejected with: a `FileApiError`'s, or the API error's `code`. */
export function fileErrorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

/** The file is gone on the server (deleted, expired): its row leaves the list. */
export const isGone = (error: unknown): boolean => ['FILE_NOT_FOUND', 'FILE_EXPIRED'].includes(fileErrorCode(error) ?? '');

// ---- A run's files, from its steps ----

/** A file a run's step names: what the step recorded, masked by the server. Never a link. */
export interface StepFile {
  /** The file's id or handle, when the step recorded one. */
  ref: string | null;
  name: string;
  size: number | null;
}

function stepFile(value: unknown): StepFile | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.name !== 'string' || v.name.trim() === '') return null;
  const ref = typeof v.handle === 'string' && v.handle ? v.handle : typeof v.id === 'string' && v.id ? v.id : null;
  return { ref, name: v.name, size: typeof v.size === 'number' && Number.isFinite(v.size) && v.size >= 0 ? v.size : null };
}

/**
 * The files a run's steps name: a step whose `args` hold `files: [{ handle?, id?, name, size }]` or one `file: { … }` (what the
 * agent's file tools record, #1146: name and size, never bytes). Each file once, in the order the run met them.
 */
export function stepFiles(steps: readonly Pick<RunStep, 'args'>[] | null | undefined): StepFile[] {
  const out: StepFile[] = [];
  const seen = new Set<string>();
  for (const step of steps ?? []) {
    const args = step.args;
    if (!args || typeof args !== 'object') continue;
    const listed = Array.isArray(args.files) ? args.files : [];
    for (const raw of [...listed, args.file]) {
      const file = stepFile(raw);
      if (!file) continue;
      const key = file.ref ?? `${file.name}\u0000${file.size ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(file);
    }
  }
  return out;
}

/** The step files that are no longer stored: none of the run's stored files has that id, handle, or name and size. */
export function deletedStepFiles(steps: readonly Pick<RunStep, 'args'>[] | null | undefined, stored: readonly AgentFile[]): StepFile[] {
  const refs = new Set(stored.flatMap((f) => [f.id, f.handle]));
  const named = new Set(stored.map((f) => `${f.name}\u0000${f.size}`));
  return stepFiles(steps).filter((f) => (f.ref ? !refs.has(f.ref) : !named.has(`${f.name}\u0000${f.size ?? ''}`)));
}
