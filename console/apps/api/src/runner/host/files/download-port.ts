// `DownloadPort` over the run's browser session on the fabric and the agent file store (E57.12, #1146; decision record
// docs/decisions/agent-files.md §2). The order of a download into storage:
//
//   downloads_poll            which downloads this session has, and how far each is (#1144; the extension, no bytes)
//   create (store)            a pending row with the announced size: no room, or too large, is refused BEFORE anything leaves the node
//   download_pull             the node streams the file into a fabric transfer and lets go of it (#1145; no bytes in the answer)
//   GET /v1/transfers/{id}/content  streamed into the store, which measures size and sha256 on the way
//   size and sha256           compared with what the node computed; a file that differs is deleted and never offered
//   DELETE /v1/transfers/{id} always, so the transfer stops counting against the fabric's budget
//
// Bytes pass through this process as a stream and never rest in memory, a log, a span or a step. A node path is never read: the path the
// extension reports is dropped when the poll is parsed, and the pull is asked by Chrome's download id only.
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import { FileToolError, isFileToolError, type DownloadPort, type DownloadView, type FileToolErrorCode, type FileView } from '@marinoscar/hexactra-files-agent';

import { isAgentFileError } from '../../../agent-files/agent-files.errors';
import type { FileOwner } from '../../../agent-files/agent-files.service';
import { FabricError, type FabricClient } from '../../../fabric/fabric.client';
import type { FabricOperation } from '../../fabric-session';
import { downloadErrorCode, downloadViews, pulledTransfer, pullTimeoutMs, type PulledTransfer } from './fabric-downloads';
import { fileView, storeErrorCode, type FileStore } from './store-port';

/** How long one extension call (poll, start, cancel, release) may take. */
export const DOWNLOAD_CALL_TIMEOUT_MS = 20_000;
/** The most one pull may take, whatever the caller allows: well inside a job (30 minutes). */
export const PULL_MAX_MS = 10 * 60_000;

/** The run's browser session, as the download port needs it: the host's `FabricBrowser`, or the bare session at the run's end. */
export interface DownloadSession {
  /** False while the run has no browser yet: then nothing can be downloading, and a poll must not open one. */
  hasSession(): boolean;
  act(action: Record<string, unknown>, timeoutMs: number, opts: { signal?: AbortSignal; waitForTakeover?: boolean }): Promise<FabricOperation>;
}

export interface FabricDownloadsOptions {
  session: DownloadSession;
  fabric: Pick<FabricClient, 'raw'>;
  files: FileStore;
  owner: FileOwner;
  /** The run the files belong to, and the chat that started it. */
  runId: string;
  chatId: string | null;
  log: { warn(message: string): void };
}

const aborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

/** What a file is stored as: where it came from, its name, the run and chat it belongs to, and the size room is asked for. */
interface KeepInput {
  source: 'download' | 'generated';
  name: string;
  runId: string;
  chatId: string | null;
  origin: string | null;
  expectedSize: number;
}

export class FabricDownloads implements DownloadPort {
  /** Whether the session's transfers are reached with the owner's id (a session opened for an owner) or without (#1141). Learned at the first call. */
  private withOwner: boolean | null = null;

  constructor(private readonly o: FabricDownloadsOptions) {}

  /** One extension or agent action; every failure is a code. `fallback` is the code of a failure the fabric did not name. */
  private async call(action: Record<string, unknown>, timeoutMs: number, opts: { signal?: AbortSignal; waitForTakeover?: boolean; fallback?: FileToolErrorCode }): Promise<Record<string, unknown>> {
    let op: FabricOperation;
    try {
      op = await this.o.session.act(action, timeoutMs, { ...(opts.signal ? { signal: opts.signal } : {}), waitForTakeover: opts.waitForTakeover ?? false });
    } catch (e) {
      if (aborted(opts.signal)) throw new FileToolError('ABORTED');
      // The fabric refused the request itself (an unknown action on an old control plane), or could not be reached.
      throw new FileToolError(downloadErrorCode(e instanceof Error ? `${(e as { code?: string }).code ?? ''} ${e.message}` : '', opts.fallback ?? 'UNAVAILABLE'));
    }
    if (op.state !== 'succeeded') throw new FileToolError(downloadErrorCode(op.error, opts.fallback ?? 'UNAVAILABLE'));
    return op.result ?? {};
  }

  async poll(req: { signal?: AbortSignal }): Promise<DownloadView[]> {
    if (!this.o.session.hasSession()) return [];
    return downloadViews(await this.call({ type: 'downloads_poll' }, DOWNLOAD_CALL_TIMEOUT_MS, { ...(req.signal ? { signal: req.signal } : {}) }));
  }

  async startUrl(req: { url: string; signal?: AbortSignal }): Promise<{ downloadId: number }> {
    // Like any action of the run, it opens the run's browser when there is none yet and waits for a person who took it over.
    const r = await this.call({ type: 'download_url', url: req.url }, DOWNLOAD_CALL_TIMEOUT_MS, { ...(req.signal ? { signal: req.signal } : {}), waitForTakeover: true, fallback: 'DOWNLOAD_FAILED' });
    if (typeof r.download_id !== 'number' || !Number.isInteger(r.download_id)) throw new FileToolError('DOWNLOAD_FAILED');
    return { downloadId: r.download_id };
  }

  async cancel(req: { downloadId: number }): Promise<void> {
    if (!this.o.session.hasSession()) return;
    await this.call({ type: 'download_cancel', download_id: req.downloadId }, DOWNLOAD_CALL_TIMEOUT_MS, {}).catch(() => undefined);
  }

  async release(req: { downloadId: number }): Promise<void> {
    if (!this.o.session.hasSession()) return;
    await this.call({ type: 'download_release', download_id: req.downloadId }, DOWNLOAD_CALL_TIMEOUT_MS, {}).catch(() => undefined);
  }

  /** The downloads the run made itself (the page as a PDF, #1148): stored as `generated`, not as `download`. */
  private readonly generated = new Set<number>();

  /** A download of the session that is a file the run made (`print_pdf`), not one a site sent. */
  markGenerated(downloadId: number): void {
    this.generated.add(downloadId);
  }

  async pull(req: { download: DownloadView; signal?: AbortSignal; timeoutMs: number }): Promise<FileView> {
    const { files, owner } = this.o;
    const view = req.download;
    const budget = Math.min(req.timeoutMs, PULL_MAX_MS);
    const deadline = Date.now() + budget;
    const expectedSize = view.totalBytes ?? view.bytesReceived;
    const source: 'generated' | 'download' = this.generated.has(view.downloadId) ? 'generated' : 'download';
    const input: KeepInput = { source, name: view.name || 'download', runId: this.o.runId, chatId: this.o.chatId, origin: view.originDomain, expectedSize };

    // 1. Room first: a refusal here leaves the file on the node, where a later wait finds it again.
    const pending = await this.store(() => files.create(owner, input));

    // 2. The node moves the file into a transfer. A failure leaves the file on the node and no bytes anywhere here.
    let pulled: PulledTransfer | null;
    try {
      pulled = pulledTransfer(await this.call({ type: 'download_pull', download_id: view.downloadId }, pullTimeoutMs(expectedSize, budget), { ...(req.signal ? { signal: req.signal } : {}), fallback: 'TRANSFER_FAILED' }));
    } catch (e) {
      await this.discard(pending.id);
      throw e;
    }
    if (!pulled) {
      await this.discard(pending.id);
      throw new FileToolError('TRANSFER_FAILED');
    }
    this.generated.delete(view.downloadId);
    return this.keep(pulled, input, pending, deadline, req.signal);
  }

  /**
   * A complete transfer that some other action of the session left (a file a page saved through its Save window, `save_pull`, #1148),
   * brought into the store exactly as a pulled download is: streamed, measured, compared with what the node computed, and the transfer
   * deleted. The node no longer has the file, so room is asked for with the size the node reported.
   */
  async keepPulled(pulled: PulledTransfer, file: { source: 'download' | 'generated'; name: string; origin: string | null }, deadline: number, signal?: AbortSignal): Promise<FileView> {
    const input: KeepInput = { ...file, runId: this.o.runId, chatId: this.o.chatId, expectedSize: pulled.size };
    let pending: { id: string };
    try {
      pending = await this.store(() => this.o.files.create(this.o.owner, input));
    } catch (e) {
      await this.dropTransfer(pulled.transferId);
      throw e;
    }
    return this.keep(pulled, input, pending, deadline, signal);
  }

  /** Steps 3 to 5 of a download into storage: the transfer into the pending row, the check, and the transfer's deletion. */
  private async keep(pulled: PulledTransfer, input: KeepInput, first: { id: string }, deadline: number, signal?: AbortSignal): Promise<FileView> {
    const { files, owner } = this.o;
    let pending = first;
    const req = { signal };
    // 3 and 4. The transfer into the store, then the check. The node no longer has the file, so a read that broke off is read once more
    // from the transfer (it is complete and stays until it is deleted below).
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const body = await this.content(pulled.transferId, Math.max(5_000, deadline - Date.now()), req.signal);
          const meta = await files.write(owner, pending.id, body);
          if (meta.size !== pulled.size || meta.sha256 !== pulled.sha256) {
            await this.discard(meta.id);
            throw new FileToolError('FILE_CHANGED');
          }
          return fileView(meta);
        } catch (e) {
          if (aborted(req.signal)) throw new FileToolError('ABORTED');
          // The store's own refusal (no room after all, storage down) and a failed check are final.
          if (isAgentFileError(e) || isFileToolError(e)) throw isFileToolError(e) ? e : new FileToolError(storeErrorCode(e));
          if (attempt >= 1 || Date.now() >= deadline) throw new FileToolError('TRANSFER_FAILED');
          // The first row is `failed` now: a new one for the second read.
          pending = await this.store(() => files.create(owner, input));
        }
      }
    } finally {
      // 5. Always: the transfer counts against the fabric's budget until it is deleted.
      await this.dropTransfer(pulled.transferId);
    }
  }

  private async store<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw new FileToolError(storeErrorCode(e));
    }
  }

  /** Removes a row that will never hold a file. Best effort: the retention job clears what is left. */
  private async discard(id: string): Promise<void> {
    await this.o.files.remove(this.o.owner, id).catch(() => undefined);
  }

  /**
   * One transfer route, with the owner the session was opened for. A session opened without an owner (a run without saved logins) is
   * reached without `owner_id`; the fabric answers 404 for the wrong one, so the other form is tried once and remembered.
   */
  private async transfer(method: 'GET' | 'DELETE', path: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<Response> {
    const attempt = (withOwner: boolean) => this.o.fabric.raw(method, path, { ...(withOwner ? { query: { owner_id: this.o.owner.userId } } : {}), timeoutMs: opts.timeoutMs, retries: 0, ...(opts.signal ? { signal: opts.signal } : {}) });
    const first = this.withOwner ?? true;
    try {
      const res = await attempt(first);
      this.withOwner = first;
      return res;
    } catch (e) {
      if (this.withOwner !== null || !(e instanceof FabricError) || e.status !== 404) throw e;
      const res = await attempt(!first);
      this.withOwner = !first;
      return res;
    }
  }

  private async content(transferId: string, timeoutMs: number, signal?: AbortSignal): Promise<Readable> {
    const res = await this.transfer('GET', `/v1/transfers/${transferId}/content`, { timeoutMs, ...(signal ? { signal } : {}) });
    if (!res.body) return Readable.from([]);
    return Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>);
  }

  private async dropTransfer(transferId: string): Promise<void> {
    try {
      await this.transfer('DELETE', `/v1/transfers/${transferId}`, { timeoutMs: DOWNLOAD_CALL_TIMEOUT_MS });
    } catch (e) {
      // It expires by itself (60 minutes); until then it counts against the fabric's budget, so say so.
      this.o.log.warn(`run ${this.o.runId}: a fabric transfer could not be deleted (${e instanceof FabricError ? (e.code ?? e.kind) : 'error'}): it expires by itself`);
    }
  }
}
