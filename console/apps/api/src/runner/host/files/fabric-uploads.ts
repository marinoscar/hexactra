// The fabric's upload wire format (E57.15, #1149; docs/remote-control-api.md "Uploading files") read into the files toolset's types: the
// code of a failed `upload_file`, and what a successful one answers. Pure: no call is made here.
import { UPLOAD_MECHANISMS, type FileToolErrorCode, type UploadMechanism, type UploadOutcome } from '@marinoscar/hexactra-files-agent';

import { FabricError } from '../../../fabric/fabric.client';

/** The fabric's codes, as the text before the first ':' of an operation's error, and what the tools call them. Each put nothing on the page. */
const FABRIC_CODES: Readonly<Record<string, FileToolErrorCode>> = {
  NO_FILE_FIELD: 'NO_FILE_FIELD',
  FIELD_SINGLE: 'FIELD_SINGLE',
  FIELD_DISABLED: 'FIELD_DISABLED',
  FILES_NOT_SET: 'FILES_NOT_SET',
  FILE_ACCESS_OFF: 'FILE_ACCESS_OFF',
  CHOOSER_NOT_FOUND: 'CHOOSER_NOT_FOUND',
  FILE_CORRUPT: 'FILE_CORRUPT',
  // A code is in one table of the toolset only: for a download these two names mean the file is still on the machine.
  TRANSFER_FAILED: 'UPLOAD_TRANSFER_FAILED',
  NODE_DISK_FULL: 'UPLOAD_NO_ROOM',
};

/**
 * The code of an `upload_file` operation that did not succeed. Only the text before the first ':' is read, against the closed list; nothing
 * of the text is ever shown. An old node (`unsupported: ...`) is `NODE_OUTDATED`. Anything the fabric did not name (no answer before the
 * deadline, a browser that went away, an operation cancelled or timed out) is `UPLOAD_UNKNOWN`: the files may or may not be on the page.
 */
export function uploadErrorCode(text: string | null | undefined): FileToolErrorCode {
  const t = String(text ?? '');
  if (/^\s*unsupported\b/i.test(t) || /unsupported action|unknown variant/i.test(t)) return 'NODE_OUTDATED';
  const head = /^\s*([A-Za-z_]+)\s*:/.exec(t)?.[1];
  return (head && FABRIC_CODES[head]) || 'UPLOAD_UNKNOWN';
}

/**
 * The code of a request the fabric refused or that never got an answer. A refusal (4xx: an invalid action, a pending handoff, an ended
 * session) sent nothing to the browser. A request that broke, or a server error, may have: the outcome is not known.
 */
export function uploadRequestErrorCode(e: unknown): FileToolErrorCode {
  if (!(e instanceof FabricError)) return 'UPLOAD_UNKNOWN';
  if (e.kind === 'aborted') return 'ABORTED';
  if (e.kind === 'not_configured' || e.kind === 'unauthorized') return 'UPLOAD_REFUSED';
  // An old control plane does not know the action at all.
  if (/unknown variant|unsupported/i.test(`${e.code ?? ''} ${e.message}`)) return 'NODE_OUTDATED';
  if (e.status === 409) return 'UPLOAD_BUSY';
  if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) return 'UPLOAD_REFUSED';
  return 'UPLOAD_UNKNOWN';
}

/** What a successful `upload_file` answers. Null when malformed: then nothing may be claimed about the page. */
export function uploadOutcome(result: Record<string, unknown> | undefined): UploadOutcome | null {
  const r = result ?? {};
  if (typeof r.set !== 'number' || !Number.isInteger(r.set) || r.set < 0) return null;
  if (!(UPLOAD_MECHANISMS as readonly string[]).includes(String(r.mechanism))) return null;
  return {
    set: r.set,
    mechanism: r.mechanism as UploadMechanism,
    fieldAccepts: typeof r.field_accepts === 'string' && r.field_accepts.trim() ? r.field_accepts.slice(0, 500) : null,
    // Only an explicit `false` says the page could not be read back.
    verified: r.verified !== false,
  };
}

/** How long the browser may take for files of this size: a minute, plus the time at 512 KiB a second (the node fetches them first); at most `maxMs`. */
export function uploadTimeoutMs(totalBytes: number, maxMs: number): number {
  const need = 60_000 + Math.ceil(Math.max(0, totalBytes) / (512 * 1024)) * 1_000;
  return Math.max(1_000, Math.min(need, maxMs));
}
