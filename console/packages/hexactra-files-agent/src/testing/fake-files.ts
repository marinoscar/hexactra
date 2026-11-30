// Fakes of the file ports and a files context over the harness fakes (E57.12, #1146): what the file tools' unit tests, a host's tests and
// the scenario kit run on. They keep everything in memory, keep every call, and never touch a disk, a browser or a network.
//
// EXTENSION POINT: a new port brings its own fake in `testing/fake-<port>.ts` and one optional field in `FakeFilesRunOptions` (its slot).
import { createHash } from 'node:crypto';

import type { ControlPort } from '@marinoscar/hexactra-agent';
import { fakePolicy, fakeRun, type FakeRun, type FakeRunOptions } from '@marinoscar/hexactra-agent/testing';
import { DEFAULT_FILES_LIMITS, type FilesContext, type FilesExt, type FilesHostExt, type FilesLimits, type FileSites } from '../context';
import { FileToolError, type FileToolErrorCode } from '../errors';
import { filesGates } from '../gates';
import { FakeFileReader } from './fake-reader';
import type { DownloadInterruptReason, DownloadPort, DownloadState, DownloadView, FileListQuery, FileSource, FileStorePort, FileUsage, FileView, UploadPort } from '../ports';

/** The clock of the fakes: a fixed instant, so "deleted in 24 h" is the same in every test. */
export const FAKE_NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const DAY_MS = 24 * 60 * 60_000;

const hex = (n: number): string => createHash('sha256').update(`fake-file-${n}`).digest('hex');

export interface FakeFile extends FileView {
  sha256: string;
  /** The bytes, kept only so a test can check a hash. No tool ever reads them. */
  bytes: Buffer;
}

/** Agent storage in memory, for one owner. */
export class FakeFileStore implements FileStorePort {
  files: FakeFile[] = [];
  /** Every call, oldest first. */
  calls: { method: 'list' | 'info' | 'remove' | 'usage' | 'put'; arg?: unknown }[] = [];
  now = FAKE_NOW;
  keepMs = DAY_MS;
  maxFileBytes = 500 * 1024 * 1024;
  quotaBytes = 5 * 1024 * 1024 * 1024;
  private failures: FileToolErrorCode[] = [];
  private seq = 0;

  /** The next call throws this code. */
  failNext(code: FileToolErrorCode): this {
    this.failures.push(code);
    return this;
  }

  private check(): void {
    const code = this.failures.shift();
    if (code) throw new FileToolError(code);
  }

  /** Stores a file as a host would after a download (a test seeds files with it; `FakeDownloads.pull` uses it). */
  put(input: { name: string; content?: string | Buffer; size?: number; source?: FileSource; runId?: string | null; originDomain?: string | null; contentType?: string; mismatch?: boolean; expiresInMs?: number }): FakeFile {
    this.seq += 1;
    const bytes = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content ?? '');
    const size = input.size ?? bytes.length;
    if (size > this.maxFileBytes) throw new FileToolError('FILE_TOO_LARGE');
    if (this.files.reduce((sum, f) => sum + f.size, 0) + size > this.quotaBytes) throw new FileToolError('QUOTA_EXCEEDED');
    const id = hex(this.seq);
    const uuid = `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-a${id.slice(17, 20)}-${id.slice(20, 32)}`;
    const file: FakeFile = {
      id: uuid,
      handle: `file_${id.slice(0, 10)}`,
      name: input.name,
      contentType: input.contentType ?? (input.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : input.name.toLowerCase().endsWith('.csv') ? 'text/csv' : 'application/octet-stream'),
      mismatch: input.mismatch ?? false,
      size,
      source: input.source ?? 'download',
      runId: input.runId === undefined ? 'run-1' : input.runId,
      originDomain: input.originDomain ?? null,
      createdAt: new Date(this.now),
      expiresAt: new Date(this.now + (input.expiresInMs ?? this.keepMs)),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes,
    };
    this.files.unshift(file);
    this.calls.push({ method: 'put', arg: input.name });
    return file;
  }

  private live(): FakeFile[] {
    return this.files.filter((f) => f.expiresAt.getTime() > this.now);
  }

  private find(ref: string): FakeFile {
    const f = this.files.find((x) => x.handle === ref || x.id === ref);
    if (!f) throw new FileToolError('FILE_NOT_FOUND');
    if (f.expiresAt.getTime() <= this.now) throw new FileToolError('FILE_EXPIRED');
    return f;
  }

  async list(query: FileListQuery): Promise<FileView[]> {
    this.calls.push({ method: 'list', arg: query });
    this.check();
    return this.live()
      .filter((f) => (!query.source || f.source === query.source) && (!query.runId || f.runId === query.runId))
      .slice(0, query.limit);
  }

  async info(file: string): Promise<FileView> {
    this.calls.push({ method: 'info', arg: file });
    this.check();
    return this.find(file);
  }

  async remove(file: string): Promise<FileView> {
    this.calls.push({ method: 'remove', arg: file });
    this.check();
    const f = this.find(file);
    this.files = this.files.filter((x) => x !== f);
    return f;
  }

  /** The bytes' SHA-256 (E58.13): a test can set `digests` to false to model a store that does not know it. */
  digests = true;

  async contentDigest(file: string): Promise<string | null> {
    if (!this.digests) return null;
    const f = this.files.find((x) => x.handle === file || x.id === file);
    return f ? f.sha256 : null;
  }

  async usage(): Promise<FileUsage> {
    this.calls.push({ method: 'usage' });
    this.check();
    const live = this.live();
    const bytes = live.reduce((sum, f) => sum + f.size, 0);
    return { files: live.length, bytes, quotaUsedBytes: bytes, quotaBytes: this.quotaBytes, maxFileBytes: this.maxFileBytes };
  }
}

/** One download of the fake browser. */
export interface FakeDownload {
  id: number;
  name: string;
  content: Buffer;
  state: DownloadState;
  reason: DownloadInterruptReason | null;
  bytesReceived: number;
  /** Null: the browser does not know the size yet. */
  totalBytes: number | null;
  originDomain: string | null;
  /** The download becomes `complete` at this poll (1 = the first). Absent: its state changes only when the test changes it. */
  completeAtPoll?: number;
  /** Bytes added at every poll while it is in progress. */
  bytesPerPoll?: number;
  /** What the stored file's source is. Absent: `download`. A file the job made itself (the page as a PDF, #1148) is `generated`. */
  source?: FileSource;
}

/** What `download_url` answers for an address. */
export type FakeUrl = { name: string; content?: string | Buffer; originDomain?: string | null; completeAtPoll?: number; state?: DownloadState; reason?: DownloadInterruptReason } | { fail: FileToolErrorCode };

/**
 * The run's downloads in memory: what the browser reports, the pull into the fake store, and the calls made. A test adds a download as a
 * click would start one (`start`), or lists what an address answers (`urls`).
 */
export class FakeDownloads implements DownloadPort {
  downloads: FakeDownload[] = [];
  urls = new Map<string, FakeUrl>();
  calls: { method: 'poll' | 'pull' | 'startUrl' | 'cancel' | 'release'; arg?: unknown }[] = [];
  /** How long each poll and pull takes, in ms: a Stop test sets it. */
  latencyMs = 0;
  /** Called before each poll answers, with its number: a test moves a download along here. */
  onPoll: ((n: number) => void) | null = null;
  private polls = 0;
  private nextId = 1;
  private pullFailures: FileToolErrorCode[] = [];
  private pollFailures: FileToolErrorCode[] = [];
  /** Downloads the browser gave to nobody that may have been this job's (E57.23): a test raises it with `unmatch()`. */
  private unmatchedCount = 0;
  private unmatchedSeen = 0;

  constructor(readonly store: FakeFileStore) {}

  /** A download as a click starts one. `content` is what the file will hold. */
  start(input: { name: string; content?: string | Buffer; state?: DownloadState; reason?: DownloadInterruptReason; originDomain?: string | null; completeAtPoll?: number; bytesPerPoll?: number; totalBytes?: number | null; bytesReceived?: number; source?: FileSource }): FakeDownload {
    const content = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content ?? '');
    const state = input.state ?? (input.completeAtPoll || input.bytesPerPoll ? 'in_progress' : 'complete');
    const d: FakeDownload = {
      id: this.nextId++,
      name: input.name,
      content,
      state,
      reason: input.reason ?? null,
      bytesReceived: input.bytesReceived ?? (state === 'complete' ? content.length : 0),
      totalBytes: input.totalBytes === undefined ? content.length : input.totalBytes,
      originDomain: input.originDomain ?? null,
      ...(input.completeAtPoll !== undefined ? { completeAtPoll: input.completeAtPoll } : {}),
      ...(input.bytesPerPoll !== undefined ? { bytesPerPoll: input.bytesPerPoll } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
    };
    this.downloads.push(d);
    return d;
  }

  /** The next pull throws this code. */
  failPull(code: FileToolErrorCode): this {
    this.pullFailures.push(code);
    return this;
  }

  /** A download the browser could not give to this job with certainty: the next poll reports it. */
  unmatch(n = 1): this {
    this.unmatchedCount += n;
    return this;
  }

  /** As the host: the count as of the last poll. */
  unmatched(): number {
    return this.unmatchedSeen;
  }

  /** The next poll throws this code. */
  failPoll(code: FileToolErrorCode): this {
    this.pollFailures.push(code);
    return this;
  }

  private wait(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new FileToolError('ABORTED'));
    if (this.latencyMs <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(t);
        reject(new FileToolError('ABORTED'));
      };
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, this.latencyMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private view(d: FakeDownload): DownloadView {
    return { downloadId: d.id, state: d.state, reason: d.state === 'interrupted' ? (d.reason ?? 'other') : null, name: d.name, bytesReceived: d.bytesReceived, totalBytes: d.totalBytes, originDomain: d.originDomain };
  }

  async poll(req: { signal: AbortSignal }): Promise<DownloadView[]> {
    this.polls += 1;
    this.calls.push({ method: 'poll' });
    await this.wait(req.signal);
    const fail = this.pollFailures.shift();
    if (fail) throw new FileToolError(fail);
    this.onPoll?.(this.polls);
    this.unmatchedSeen = this.unmatchedCount;
    for (const d of this.downloads) {
      if (d.state !== 'in_progress') continue;
      if (d.bytesPerPoll) d.bytesReceived = Math.min(d.totalBytes ?? Infinity, d.bytesReceived + d.bytesPerPoll);
      if (d.completeAtPoll !== undefined && this.polls >= d.completeAtPoll) {
        d.state = 'complete';
        d.bytesReceived = d.content.length;
        d.totalBytes = d.content.length;
      }
    }
    return this.downloads.map((d) => this.view(d));
  }

  /** The time each pull was given, oldest first. */
  pullTimeouts: number[] = [];

  async pull(req: { download: DownloadView; signal: AbortSignal; timeoutMs: number }): Promise<FileView> {
    this.calls.push({ method: 'pull', arg: req.download.downloadId });
    this.pullTimeouts.push(req.timeoutMs);
    await this.wait(req.signal);
    const fail = this.pullFailures.shift();
    if (fail) throw new FileToolError(fail);
    const d = this.downloads.find((x) => x.id === req.download.downloadId);
    if (!d) throw new FileToolError('DOWNLOAD_NOT_FOUND');
    if (d.state !== 'complete') throw new FileToolError('DOWNLOAD_NOT_COMPLETE');
    const file = this.store.put({ name: d.name, content: d.content, originDomain: d.originDomain, ...(d.source ? { source: d.source } : {}) });
    this.downloads = this.downloads.filter((x) => x !== d);
    return file;
  }

  async startUrl(req: { url: string; signal: AbortSignal }): Promise<{ downloadId: number }> {
    this.calls.push({ method: 'startUrl', arg: req.url });
    await this.wait(req.signal);
    const answer = this.urls.get(req.url);
    if (!answer) throw new FileToolError('DOWNLOAD_FAILED');
    if ('fail' in answer) throw new FileToolError(answer.fail);
    let host: string | null = null;
    try {
      host = new URL(req.url).hostname;
    } catch {
      host = null;
    }
    const d = this.start({ ...answer, originDomain: answer.originDomain === undefined ? host : answer.originDomain });
    return { downloadId: d.id };
  }

  async cancel(req: { downloadId: number }): Promise<void> {
    this.calls.push({ method: 'cancel', arg: req.downloadId });
    const d = this.downloads.find((x) => x.id === req.downloadId);
    if (d && d.state === 'in_progress') d.state = 'cancelled';
  }

  async release(req: { downloadId: number }): Promise<void> {
    this.calls.push({ method: 'release', arg: req.downloadId });
    this.downloads = this.downloads.filter((x) => x.id !== req.downloadId);
  }
}

/** A Stop and a Pause the test can press while a call is in flight: `abortSignal` fires when `stop()` is called. */
export class PressableControl implements ControlPort {
  requested = false;
  pauseRequested = false;
  private readonly abort = new AbortController();
  private readonly halt = new AbortController();
  get abortSignal() {
    return this.abort.signal;
  }
  get haltSignal() {
    return this.halt.signal;
  }
  stop(): void {
    this.requested = true;
    this.abort.abort();
    this.halt.abort();
  }
  pause(): void {
    this.pauseRequested = true;
    this.halt.abort();
  }
  async readFlags() {
    return { cancelRequested: this.requested, pauseRequested: this.pauseRequested };
  }
}

/** A host or a subdomain of it, as the console's allowed-sites rule matches. */
export function fakeFileSites(hosts: readonly string[]): FileSites {
  const allowed = (raw: string): boolean => {
    let host: string;
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      return false;
    }
    return hosts.some((h) => {
      const bare = h.replace(/^\*\./, '').toLowerCase();
      return host === bare || host.endsWith(`.${bare}`);
    });
  };
  return { allowed, hosts: () => hosts };
}

/** A stand-in for the host's sensitive patterns: token-like strings (`sk-…`, `ghp_…`) and runs of 13 to 19 digits are masked. */
export const FAKE_FILES_MASK = (text: string): string => text.replace(/\b(?:sk-|ghp_)[A-Za-z0-9_-]{8,}/g, '[masked]').replace(/\b\d(?:[ -]?\d){12,18}\b/g, '[masked]');

/** The limits of a fake run: a wait polls every 5 ms and gives up on "nothing is downloading" after 20 ms. */
export const FAKE_FILES_LIMITS: FilesLimits = { ...DEFAULT_FILES_LIMITS, pollMs: 5, nothingGraceMs: 20 };

export interface FakeFilesRunOptions extends FakeRunOptions<FilesHostExt> {
  store?: FakeFileStore;
  /** Null: a run that never opens a browser (the download tools are not offered). */
  downloads?: FakeDownloads | null;
  /** A fake of the upload port. Absent or null: `upload_file` is not offered. */
  upload?: UploadPort | null;

  /** Null: `file_read` is not offered. Absent: a fake reader over the fake store. */
  reader?: FakeFileReader | null;

  /** The run's allowed sites. Absent or null: no list. */
  allowedHosts?: readonly string[] | null;
  limits?: Partial<FilesLimits>;
  /** The sensitive-pattern mask. Default: `FAKE_FILES_MASK`. */
  mask?: (text: string) => string;
  /** Other fields of `ext.files` (a later port's fake), merged last. */
  files?: Partial<FilesExt>;
}

export type FakeFilesRun = FakeRun<FilesHostExt> & { ctx: FilesContext; files: FilesExt; fileStore: FakeFileStore; downloads: FakeDownloads; reader: FakeFileReader; stop: PressableControl; gates: typeof filesGates };

/** A files context over the harness fakes: a fake store and fake downloads, the site list, a pressable Stop and the files gates ready. */
export function fakeFilesRun(options: FakeFilesRunOptions = {}): FakeFilesRun {
  const fileStore = options.store ?? new FakeFileStore();
  const downloads = options.downloads === undefined ? new FakeDownloads(fileStore) : options.downloads;
  const files: FilesExt = {
    store: fileStore,
    downloads,
    reader: options.reader === undefined ? new FakeFileReader(fileStore) : options.reader,
    sites: options.allowedHosts ? fakeFileSites(options.allowedHosts) : null,
    limits: { ...FAKE_FILES_LIMITS, ...options.limits },
    ...(options.upload ? { upload: options.upload } : {}),
    ...options.files,
  };
  const stop = new PressableControl();
  const policy = { ...fakePolicy(options.policy), mask: options.mask ?? FAKE_FILES_MASK };
  const run = fakeRun<FilesHostExt>({ ...options, ext: { ...options.ext, files }, ports: { control: stop, policy, clock: { now: () => fileStore.now }, ...options.ports } });
  // The job started now, on the fakes' clock: it has its whole time (`hopAfterMs`) left.
  run.ctx.startedAt = fileStore.now;
  return { ...run, ctx: run.ctx as FilesContext, files, fileStore, downloads: downloads ?? new FakeDownloads(fileStore), reader: (files.reader as FakeFileReader | null | undefined) ?? new FakeFileReader(fileStore), stop, gates: filesGates };
}
