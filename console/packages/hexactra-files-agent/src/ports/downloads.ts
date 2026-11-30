// The run's downloads as a port (E57.12, #1146). The host binds it to the run's browser session on the fabric (`downloads_poll`,
// `download_url`, `download_cancel`, `download_release` of #1144 and `download_pull` of #1145) and to agent storage. This package never
// sees a node path, a transfer or a byte.
import type { FileView } from './store';

export const DOWNLOAD_STATES = ['in_progress', 'awaiting_save_dialog', 'complete', 'interrupted', 'blocked_dangerous', 'too_large', 'cancelled'] as const;
export type DownloadState = (typeof DOWNLOAD_STATES)[number];

export const DOWNLOAD_INTERRUPT_REASONS = ['network', 'server', 'disk', 'user', 'blocked', 'other'] as const;
export type DownloadInterruptReason = (typeof DOWNLOAD_INTERRUPT_REASONS)[number];

/** One download of the run's session, as the browser reports it now. Only downloads the fabric is certain this session started are listed. */
export interface DownloadView {
  downloadId: number;
  state: DownloadState;
  /** Only with `interrupted`. */
  reason: DownloadInterruptReason | null;
  /** Sanitised on the node; '' until the browser named the file. Text a page controls. */
  name: string;
  bytesReceived: number;
  totalBytes: number | null;
  /** A host name, never an address. */
  originDomain: string | null;
}

/**
 * Guarantees:
 *  - `poll` lists the session's downloads that were neither stored nor released, and opens no browser: a job without one answers `[]`.
 *  - `pull` brings ONE `complete` download into agent storage and answers the stored file. After it the node no longer has the file.
 *    On a failure the file is still on the node, except `PATH_REFUSED`, `FILE_CHANGED` and `DOWNLOAD_NOT_FOUND`.
 *  - `startUrl` asks the browser to download an address with the owner's cookies. The browser enforces the run's allowed sites too
 *    (`NOT_ALLOWED`).
 *  - `cancel` stops a running download; `release` makes the browser forget one (its file on the node is removed). Both are best effort
 *    and never throw.
 *  - Every failure is a `FileToolError`; an old node is `NODE_OUTDATED`. With `signal` aborted (the owner's Stop) a call ends at once.
 */
export interface DownloadPort {
  poll(req: { signal: AbortSignal }): Promise<DownloadView[]>;
  /** `timeoutMs`: how long the copy may take at most (what is left of the wait and of this job). The host may allow less, never more. */
  pull(req: { download: DownloadView; signal: AbortSignal; timeoutMs: number }): Promise<FileView>;
  startUrl(req: { url: string; signal: AbortSignal }): Promise<{ downloadId: number }>;
  cancel(req: { downloadId: number }): Promise<void>;
  release(req: { downloadId: number }): Promise<void>;
  /**
   * Optional (E57.23, #1157): how many downloads the browser gave to nobody that may have been this job's (it had a page or address open
   * that the evidence pointed at, among others), counted from the session's start, as of the last `poll`. Never a name. A host that cannot
   * tell leaves it out, and the tools behave as before.
   */
  unmatched?(): number;
}
