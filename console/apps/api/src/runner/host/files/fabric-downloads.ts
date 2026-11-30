// The fabric's download wire format (E57.10 #1144, E57.11 #1145; docs/remote-control-api.md "Downloads") read into the files toolset's
// types: a download view, the code of a failure, and the transfer a pull leaves. Pure: no call is made here.
import type { DownloadInterruptReason, DownloadState, DownloadView, FileToolErrorCode } from '@marinoscar/hexactra-files-agent';
import { DOWNLOAD_INTERRUPT_REASONS, DOWNLOAD_STATES } from '@marinoscar/hexactra-files-agent';

/** The fabric's codes, as the text before the first ':' of an operation's error, and what the tools call them. */
const FABRIC_CODES: Readonly<Record<string, FileToolErrorCode>> = {
  DOWNLOAD_NOT_FOUND: 'DOWNLOAD_NOT_FOUND',
  DOWNLOAD_NOT_COMPLETE: 'DOWNLOAD_NOT_COMPLETE',
  PATH_REFUSED: 'PATH_REFUSED',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  FILE_CHANGED: 'FILE_CHANGED',
  TRANSFER_FAILED: 'TRANSFER_FAILED',
  NODE_DISK_FULL: 'NODE_DISK_FULL',
  DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
  DOWNLOADS_UNAVAILABLE: 'DOWNLOADS_UNAVAILABLE',
  // The extension was asked without a session: nothing a model can act on.
  DOWNLOAD_SESSION_REQUIRED: 'DOWNLOADS_UNAVAILABLE',
  // The browser refused the address under the session's allowed sites.
  navigation_blocked: 'NOT_ALLOWED',
};

/**
 * The code of a failed download action, from the fabric's error text. Only the text before the first ':' is read, against the closed list;
 * nothing of the text is ever shown. An old node (`unsupported: ...`, or an agent or extension that does not know the action) is
 * `NODE_OUTDATED` (the pattern of `recording.ts`). Anything else is `fallback`.
 */
export function downloadErrorCode(text: string | null | undefined, fallback: FileToolErrorCode = 'UNAVAILABLE'): FileToolErrorCode {
  const t = String(text ?? '');
  if (/^\s*unsupported\b/i.test(t) || /unsupported action|unknown variant/i.test(t)) return 'NODE_OUTDATED';
  const head = /^\s*([A-Za-z_]+)\s*:/.exec(t)?.[1];
  return (head && FABRIC_CODES[head]) || fallback;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/** One `DownloadView` of `downloads_poll`; null when it is not one. The node path the fabric reports (`path`) is dropped here. */
export function downloadView(raw: unknown): DownloadView | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = r.download_id;
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) return null;
  if (!(DOWNLOAD_STATES as readonly string[]).includes(String(r.state))) return null;
  const state = r.state as DownloadState;
  const reason = state === 'interrupted' && (DOWNLOAD_INTERRUPT_REASONS as readonly string[]).includes(String(r.reason)) ? (r.reason as DownloadInterruptReason) : null;
  return {
    downloadId: id,
    state,
    reason: state === 'interrupted' ? (reason ?? 'other') : null,
    name: typeof r.name === 'string' ? r.name.slice(0, 300) : '',
    bytesReceived: count(r.bytes_received),
    totalBytes: typeof r.total_bytes === 'number' && Number.isFinite(r.total_bytes) && r.total_bytes >= 0 ? Math.floor(r.total_bytes) : null,
    originDomain: typeof r.origin_domain === 'string' && r.origin_domain ? r.origin_domain.slice(0, 253) : null,
  };
}

/**
 * `unmatched` of a `downloads_poll` result (E57.23, #1157): downloads the browser gave to nobody that may have been this session's. A count;
 * 0 from an extension that does not send it.
 */
export function unmatchedOf(result: Record<string, unknown> | undefined): number {
  return count(result?.unmatched);
}

/** The downloads of a `downloads_poll` result. */
export function downloadViews(result: Record<string, unknown> | undefined): DownloadView[] {
  const list = Array.isArray(result?.downloads) ? result.downloads : [];
  return list.flatMap((d) => downloadView(d) ?? []);
}

/** What `download_pull` answers: a complete transfer of the session, with the size and hash the node computed. Null when malformed. */
export interface PulledTransfer {
  transferId: string;
  size: number;
  sha256: string;
  name: string;
  originDomain: string | null;
}

export function pulledTransfer(result: Record<string, unknown> | undefined): PulledTransfer | null {
  const r = result ?? {};
  if (typeof r.transfer_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(r.transfer_id)) return null;
  if (typeof r.size !== 'number' || !Number.isInteger(r.size) || r.size < 0) return null;
  if (typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256)) return null;
  return { transferId: r.transfer_id, size: r.size, sha256: r.sha256, name: typeof r.name === 'string' ? r.name.slice(0, 300) : '', originDomain: typeof r.origin_domain === 'string' && r.origin_domain ? r.origin_domain.slice(0, 253) : null };
}

/** How long a pull's action may take for a file of this size: a minute, plus the time at 512 KiB a second; at most `maxMs`. */
export function pullTimeoutMs(size: number, maxMs: number): number {
  const bySize = 60_000 + Math.ceil(Math.max(0, size) / (512 * 1024)) * 1_000;
  return Math.max(1_000, Math.min(bySize, maxMs));
}
