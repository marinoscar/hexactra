// `UploadPort` over the agent file store and the run's browser session on the fabric (E57.16, #1150; decision records
// docs/decisions/agent-files.md §7 and console/docs/decisions/agent-files.md §3). The order of a stored file onto a page:
//
//   get (store)                       every file first: the owner's (a trial's own), ready, not expired; else nothing is opened at all
//   POST /v1/sessions/{id}/transfers  one `down` transfer per file, with its size and sha256 (#1141)
//   PUT  /v1/transfers/{id}/parts/{n} the bytes from the store, in the transfer's parts (8 MiB), one part in memory at a time
//   POST /v1/transfers/{id}/complete  the fabric hashes what it got and refuses a difference
//   upload_file                       the action names the transfers: no byte and no path in a control message (#1149)
//   DELETE /v1/transfers/{id}         always, once the action settled: the node copied the bytes when it staged them
//
// Bytes pass through this process as a stream and never rest in a log, a span or a step. A file's hash goes to the fabric and nowhere
// else. The page side (what the gates read, and the approval's bookkeeping) is the browser toolset's own functions over the call's context.
import { Readable } from 'node:stream';

import { allowedByRule, spend, type RiskDecision } from '@marinoscar/hexactra-browser-agent/gates';
import type { BrowserContext } from '@marinoscar/hexactra-browser-agent/context';
import { currentUrl, describeTarget } from '@marinoscar/hexactra-browser-agent/page';
import { markCenter } from '@marinoscar/hexactra-browser-agent/vision';
import { FileToolError, isFileToolError, type FileSource, type FilesContext, type FileToolErrorCode, type FileView, type StagedUpload, type UploadOutcome, type UploadPagePort, type UploadPoint, type UploadPort } from '@marinoscar/hexactra-files-agent';

import { isAgentFileError } from '../../../agent-files/agent-files.errors';
import type { AgentFileMeta, FileOwner } from '../../../agent-files/agent-files.service';
import { FabricError, type FabricClient } from '../../../fabric/fabric.client';
import type { FabricOperation } from '../../fabric-session';
import { uploadErrorCode, uploadOutcome, uploadRequestErrorCode, uploadTimeoutMs } from './fabric-uploads';
import { fileView, storeErrorCode, type FileStore } from './store-port';
import { SessionTransfers } from './transfers';

/** How long one transfer route (create, a part, complete, delete) may take. */
export const UPLOAD_CALL_TIMEOUT_MS = 120_000;
/** The part size when the fabric names none (it always does): #1141. */
export const UPLOAD_PART_BYTES = 8 * 1024 * 1024;
/** The most files of one upload, and the most bytes of one file (the fabric's own limits, #1149). */
export const UPLOAD_MAX_FILES = 10;
export const UPLOAD_MAX_FILE_BYTES = 500 * 1024 * 1024;

/** The run's browser session, as the upload port needs it: the host's `FabricBrowser`. */
export interface UploadSession {
  /** False while the run has no browser yet: there is no page to upload to. */
  hasSession(): boolean;
  /** The session's id (the transfers are the session's). */
  id(): Promise<string>;
  /** One action; a failure is the fabric's own error. */
  actFabric(action: Record<string, unknown>, timeoutMs: number, opts: { signal?: AbortSignal; waitForTakeover?: boolean }): Promise<FabricOperation>;
}

export interface FabricUploadsOptions {
  session: UploadSession;
  fabric: Pick<FabricClient, 'raw'>;
  files: FileStore;
  owner: FileOwner;
  /** The run a file this port stores belongs to, and the chat that started it. */
  runId: string;
  chatId: string | null;
  log: { warn(message: string): void };
}

/** One staged file: the transfer the node fetches, and what the action says about it. Never leaves this file but inside the action. */
interface StagedTransfer {
  transferId: string;
  name: string;
  size: number;
  sha256: string;
}

const aborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

/** The code of anything a staging step threw. The error's text is never read. */
function stageErrorCode(e: unknown, signal?: AbortSignal): FileToolErrorCode {
  if (isFileToolError(e)) return e.code;
  if (aborted(signal) || (e instanceof FabricError && e.kind === 'aborted')) return 'ABORTED';
  if (isAgentFileError(e)) return storeErrorCode(e);
  return 'UPLOAD_TRANSFER_FAILED';
}

const browserCtx = (ctx: FilesContext): BrowserContext => ctx as unknown as BrowserContext;

/**
 * What the gates of an upload read, with the browser toolset's own functions: the same address, the same description of the target and
 * the same approval bookkeeping as a click. The context of a run with the upload port is the host's, which has the browser's `ext`.
 */
export const browserUploadPage: UploadPagePort = {
  open: (ctx) => browserCtx(ctx).ext.browser.hasSession?.() !== false,
  url: (ctx) => currentUrl(browserCtx(ctx)),
  resolve: (ctx, target) => {
    const state = browserCtx(ctx).ext.state;
    if ('selector' in target) return { point: { selector: target.selector }, box: null, known: state.labels.get(target.selector) ?? null };
    if ('mark' in target) {
      const mark = state.marks.get(target.mark);
      if (!mark) return null;
      const { x, y } = markCenter(mark);
      return { point: { x, y }, box: { x: mark.x, y: mark.y, w: mark.w, h: mark.h }, known: { label: mark.text ?? null, role: mark.role ?? null, tag: mark.tag ?? null } };
    }
    return { point: { x: target.x, y: target.y }, box: { x: target.x, y: target.y }, known: null };
  },
  confirms: (ctx) => browserCtx(ctx).ext.confirmRisky(),
  describe: (ctx, point) => describeTarget(browserCtx(ctx), point),
  settled: async (ctx, decision, seqBefore, tool) => {
    const { target, rule } = ((decision as RiskDecision | undefined) ?? { target: null, rule: null }) as RiskDecision;
    if (rule) await allowedByRule(browserCtx(ctx), rule, seqBefore, tool);
    else spend(browserCtx(ctx), target);
  },
};

export class FabricUploads implements UploadPort {
  readonly page = browserUploadPage;
  private readonly transfers: SessionTransfers;

  constructor(private readonly o: FabricUploadsOptions) {
    this.transfers = new SessionTransfers(o.fabric, o.owner.userId);
  }

  async stage(req: { files: readonly string[]; signal?: AbortSignal }): Promise<StagedUpload> {
    const { files, owner, session } = this.o;
    if (req.files.length < 1 || req.files.length > UPLOAD_MAX_FILES) throw new FileToolError('UPLOAD_REFUSED');
    // 1. Every file, before anything is opened or sent: the store reaches only this owner's files (a trial's own), and refuses an expired one.
    const metas: (AgentFileMeta & { sha256: string })[] = [];
    for (const ref of req.files) {
      let meta: AgentFileMeta;
      try {
        meta = await files.get(owner, ref);
      } catch (e) {
        throw new FileToolError(isFileToolError(e) ? e.code : aborted(req.signal) ? 'ABORTED' : storeErrorCode(e));
      }
      // A file still being written, or one whose write failed, is not a file the agent has.
      if (meta.state !== 'ready' || !meta.sha256 || !/^[0-9a-f]{64}$/.test(meta.sha256)) throw new FileToolError('FILE_NOT_FOUND');
      if (meta.size > UPLOAD_MAX_FILE_BYTES) throw new FileToolError('FILE_TOO_LARGE');
      metas.push(meta as AgentFileMeta & { sha256: string });
    }
    // The page reads the names: one upload cannot hold two files with one name (the same file twice is that too).
    if (new Set(metas.map((m) => m.name)).size !== metas.length) throw new FileToolError('UPLOAD_SAME_NAME');
    if (!session.hasSession()) throw new FileToolError('UPLOAD_NO_PAGE');

    // 2. One transfer per file. What was opened is deleted when a later file fails.
    const staged: StagedTransfer[] = [];
    try {
      const sessionId = await session.id();
      for (const meta of metas) {
        if (aborted(req.signal)) throw new FileToolError('ABORTED');
        await this.send(sessionId, meta, staged, req.signal);
      }
    } catch (e) {
      await this.drop(staged);
      throw new FileToolError(stageErrorCode(e, req.signal));
    }
    return { files: metas.map(fileView), token: staged };
  }

  /** One file into a new `down` transfer. The transfer is in `staged` from the moment it exists, so a failure half way still deletes it. */
  private async send(sessionId: string, meta: AgentFileMeta & { sha256: string }, staged: StagedTransfer[], signal?: AbortSignal): Promise<void> {
    const opts = { timeoutMs: UPLOAD_CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) };
    const created = (await (await this.transfers.create(sessionId, { direction: 'down', size: meta.size, sha256: meta.sha256 }, opts)).json()) as { transfer_id?: unknown; part_size?: unknown };
    if (typeof created.transfer_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(created.transfer_id)) throw new FileToolError('UPLOAD_TRANSFER_FAILED');
    const transferId = created.transfer_id;
    staged.push({ transferId, name: meta.name, size: meta.size, sha256: meta.sha256 });
    const partSize = typeof created.part_size === 'number' && Number.isInteger(created.part_size) && created.part_size > 0 ? created.part_size : UPLOAD_PART_BYTES;

    const { stream } = await this.o.files.open(this.o.owner, meta.id);
    try {
      let part = 0;
      let held: Buffer[] = [];
      let have = 0;
      const put = async () => {
        const bytes = held.length === 1 ? held[0]! : Buffer.concat(held, have);
        held = [];
        have = 0;
        await this.transfers.call('PUT', `/v1/transfers/${transferId}/parts/${part++}`, { ...opts, bytes });
      };
      for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array | string>) {
        if (aborted(signal)) throw new FileToolError('ABORTED');
        let rest = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        while (have + rest.length >= partSize) {
          const take = partSize - have;
          held.push(rest.subarray(0, take));
          have += take;
          rest = rest.subarray(take);
          await put();
        }
        if (rest.length > 0) {
          held.push(rest);
          have += rest.length;
        }
      }
      if (have > 0) await put();
    } finally {
      stream.destroy();
    }
    // The fabric hashes what it got: a difference from the store's hash aborts the transfer (422).
    await this.transfers.call('POST', `/v1/transfers/${transferId}/complete`, { ...opts, body: { sha256: meta.sha256 } });
  }

  async act(req: { staged: StagedUpload; target: UploadPoint; signal?: AbortSignal; timeoutMs: number }): Promise<UploadOutcome> {
    const staged = req.staged.token as StagedTransfer[];
    const action = { type: 'upload_file', target: req.target, files: staged.map((t) => ({ transfer_id: t.transferId, name: t.name, size: t.size, sha256: t.sha256 })) };
    const timeoutMs = uploadTimeoutMs(staged.reduce((sum, t) => sum + t.size, 0), req.timeoutMs);
    let op: FabricOperation;
    try {
      // Like any action of the run, it waits for a person who took the browser over.
      op = await this.o.session.actFabric(action, timeoutMs, { ...(req.signal ? { signal: req.signal } : {}), waitForTakeover: true });
    } catch (e) {
      if (aborted(req.signal)) throw new FileToolError('ABORTED');
      throw new FileToolError(uploadRequestErrorCode(e));
    }
    if (op.state !== 'succeeded') throw new FileToolError(op.state === 'failed' ? uploadErrorCode(op.error) : 'UPLOAD_UNKNOWN');
    const outcome = uploadOutcome(op.result);
    // It succeeded, but what it says cannot be read: nothing is claimed about the page.
    if (!outcome) throw new FileToolError('UPLOAD_UNKNOWN');
    return outcome;
  }

  async release(staged: StagedUpload): Promise<void> {
    await this.drop((staged.token as StagedTransfer[] | undefined) ?? []);
  }

  /** Deletes the transfers. Never throws: one that stays expires by itself (60 minutes) and counts against the fabric's budget until then. */
  private async drop(staged: readonly StagedTransfer[]): Promise<void> {
    let left = 0;
    for (const t of staged) {
      try {
        await this.transfers.call('DELETE', `/v1/transfers/${t.transferId}`, { timeoutMs: 20_000 });
      } catch {
        left += 1;
      }
    }
    if (left > 0) this.o.log.warn(`run ${this.o.runId}: ${left} fabric transfer${left === 1 ? '' : 's'} of an upload could not be deleted: ${left === 1 ? 'it expires' : 'they expire'} by itself`);
  }

  /**
   * Stores bytes a host tool already holds (a mail attachment) as a file of this run, so it can be uploaded like any stored file. Host
   * only: the files toolset has no tool that takes bytes. Throws a `FileToolError` with the store's code.
   */
  async keep(input: { source: FileSource; name: string; bytes: Buffer }): Promise<FileView> {
    const { files, owner } = this.o;
    try {
      const pending = await files.create(owner, { source: input.source, name: input.name, runId: this.o.runId, chatId: this.o.chatId, expectedSize: input.bytes.length });
      return fileView(await files.write(owner, pending.id, Readable.from([input.bytes])));
    } catch (e) {
      throw new FileToolError(isFileToolError(e) ? e.code : storeErrorCode(e));
    }
  }
}

/** Whether a run's upload port is the host's own (it can keep bytes a host tool holds). A scenario's fake is not. */
export const isFabricUploads = (port: UploadPort | null | undefined): port is FabricUploads => port instanceof FabricUploads;
