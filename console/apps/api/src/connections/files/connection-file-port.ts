// The connection file port (E57.19, #1153): the ONE contract by which a connection, today's or a future one, moves a file's bytes
// to and from agent storage. A provider implements this interface, declares it in the capability matrix
// (`FILE_TRANSFER_MATRIX`, capability-matrix.ts) and passes the conformance kit (`test/support/connection-file-conformance.ts`).
// Nothing else changes for it: the hub (`CapabilityHub.files`), the agent tool (`file_get`) and the store binding are shared.
// The guide is docs/connections.md, "Adding file transfer to a connection".
//
// What an implementation guarantees:
//   * STREAMS, never Buffers. `getFile` answers as soon as the provider sent its headers, and `stream` yields the bytes as they
//     arrive. Memory stays flat whatever the file's size.
//   * The stream is GUARDED (`guardFileStream`): it fails with `TOO_LARGE` the moment it passes `limits().maxGetBytes`, with
//     `ABORTED` when the caller's signal fires, with `PROVIDER_ERROR` when the provider stops sending or goes silent; and
//     destroying it (a consumer that gave up) closes the provider's connection. A failed stream leaves nothing open.
//   * CLOSED CODES. Every failure, before or during the stream, is a `CapabilityError` whose code is in
//     `CONNECTION_FILE_CODES` (`connectionFileCode`). A provider's own message is never copied: it can carry a file's name.
//   * NO TOKEN anywhere but the request to the provider: not in a result, an error, a log, a span or a metric. A
//     pre-authenticated address a provider redirects to is followed here and never returned.
//   * The `name` is a file name and nothing else (`connectionFileName`): no path, no control character. It is the owner's data:
//     it goes into no log, span or metric.
//   * `getFile` is a READ (`docs_read` for a drive; the hub gates it). `putFile` is a WRITE (`docs_write`), implemented by #1154.
import { Transform, type Readable, type TransformCallback } from 'node:stream';

import { fileExtension, sanitiseFileName } from '../../agent-files/file-name';
import { CapabilityError, isCapabilityError, type CapabilityErrorCode } from '../capabilities';

/** Which file. `id` is the provider's own id (what its search returned); `parent` is what holds it when the provider needs one (a message, for an attachment: #1155). */
export interface FileRef {
  id: string;
  parent?: string;
}

/** The formats a provider's native document can be exported as. A provider supports the pairs that make sense for it. */
export const FILE_EXPORT_FORMATS = ['pdf', 'docx', 'xlsx', 'pptx', 'csv'] as const;
export type FileExportFormat = (typeof FILE_EXPORT_FORMATS)[number];
export const isFileExportFormat = (v: unknown): v is FileExportFormat => typeof v === 'string' && (FILE_EXPORT_FORMATS as readonly string[]).includes(v);

export const EXPORT_CONTENT_TYPE: Readonly<Record<FileExportFormat, string>> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
};

export interface GetFileOptions {
  /** One of {@link FILE_EXPORT_FORMATS}. Only for a provider's native document; left out, the provider's default (PDF at Google). */
  exportAs?: string;
}

/** A file's bytes on their way out of a provider. The consumer reads `stream` to its end, or destroys it. */
export interface ConnectionFileContent {
  /** A clean file name ({@link connectionFileName}). */
  name: string;
  contentType: string;
  /** The size the provider declared, when it did (an export has none). The stream is capped whether or not it is known. */
  size?: number;
  stream: Readable;
}

export interface PutFileInput {
  name: string;
  contentType: string;
  size: number;
  stream: Readable;
  folderId?: string;
}

export interface PutFileResult {
  id: string;
  name: string;
  webUrl?: string;
}

export interface ConnectionFileLimits {
  /** The most bytes `getFile` streams. */
  maxGetBytes: number;
  /** The most bytes `putFile` takes. 0: this provider does not take files yet. */
  maxPutBytes: number;
  /** Whether `putFile` survives a failed part (a resumable upload session). */
  resumable: boolean;
}

export interface ConnectionFilePort {
  getFile(ref: FileRef, opts?: GetFileOptions): Promise<ConnectionFileContent>;
  putFile(input: PutFileInput): Promise<PutFileResult>;
  limits(): ConnectionFileLimits;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Closed codes

/**
 * The reasons a file transfer adds to the capability codes. They travel as `CapabilityError.details.reason` (a stable code, never
 * a message), so the capability code list, and everything keyed by it, is unchanged.
 */
export const FILE_REASON = {
  /** NOT_FOUND: the provider's narrow permission does not show this file to the app (Google `drive.file`), or it does not exist. */
  notShared: 'NOT_SHARED_WITH_APP',
  /** INVALID_INPUT: a folder, or something else that has no bytes. */
  notAFile: 'NOT_A_FILE',
  /** NOT_SUPPORTED: this file cannot be exported as that format (or is not a document the provider exports). */
  exportFormat: 'EXPORT_FORMAT',
  /** TOO_LARGE: the provider refuses to export a document this large. */
  exportLimit: 'EXPORT_LIMIT',
  /** TOO_LARGE: more bytes than `maxGetBytes`. */
  fileBytes: 'FILE_BYTES',
  /** PROVIDER_ERROR: the provider stopped sending before the end. */
  interrupted: 'INTERRUPTED',
  /** PROVIDER_ERROR: the provider sent nothing for too long. */
  idle: 'IDLE',
} as const;

export const CONNECTION_FILE_CODES = [
  'NOT_SHARED_WITH_APP',
  'NOT_FOUND',
  'NOT_A_FILE',
  'EXPORT_NOT_AVAILABLE',
  'TOO_LARGE',
  'INTERRUPTED',
  'ABORTED',
  'CONNECTION_NEEDS_RECONNECT',
  'CONNECTION_PAUSED',
  'CONNECTION_NOT_FOUND',
  'CAPABILITY_OFF',
  'PERMISSION_MISSING',
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  'INVALID_INPUT',
  'NOT_SUPPORTED',
  'PROVIDER_ERROR',
] as const;
export type ConnectionFileCode = (typeof CONNECTION_FILE_CODES)[number];

const SAME: readonly CapabilityErrorCode[] = ['NOT_FOUND', 'TOO_LARGE', 'ABORTED', 'CONNECTION_NEEDS_RECONNECT', 'CONNECTION_PAUSED', 'CONNECTION_NOT_FOUND', 'CAPABILITY_OFF', 'PERMISSION_MISSING', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'INVALID_INPUT', 'NOT_SUPPORTED', 'PROVIDER_ERROR'];

/** The closed code of anything a file port threw or a file stream failed with. An error that is not a `CapabilityError` is `PROVIDER_ERROR`; its text is never read. */
export function connectionFileCode(e: unknown): ConnectionFileCode {
  if (!isCapabilityError(e)) return 'PROVIDER_ERROR';
  const reason = e.details.reason;
  if (reason === FILE_REASON.notShared) return 'NOT_SHARED_WITH_APP';
  if (reason === FILE_REASON.notAFile) return 'NOT_A_FILE';
  if (reason === FILE_REASON.exportFormat) return 'EXPORT_NOT_AVAILABLE';
  if (reason === FILE_REASON.interrupted || reason === FILE_REASON.idle) return 'INTERRUPTED';
  return SAME.includes(e.code) ? (e.code as ConnectionFileCode) : 'PROVIDER_ERROR';
}

export const notSharedWithApp = (): CapabilityError => new CapabilityError('NOT_FOUND', { reason: FILE_REASON.notShared, status: 404 });
export const notAFile = (): CapabilityError => new CapabilityError('INVALID_INPUT', { reason: FILE_REASON.notAFile, issues: ['id'] });
export const exportNotAvailable = (): CapabilityError => new CapabilityError('NOT_SUPPORTED', { reason: FILE_REASON.exportFormat });
export const fileTooLarge = (): CapabilityError => new CapabilityError('TOO_LARGE', { reason: FILE_REASON.fileBytes });

// ---------------------------------------------------------------------------------------------------------------------------
// Names

/**
 * A provider's file name as a file name: no path, no control or invisible character, a length the store takes. With `exportAs`
 * the name ends in that extension (`Budget` exported as PDF is `Budget.pdf`).
 */
export function connectionFileName(raw: unknown, exportAs?: FileExportFormat): string {
  const name = sanitiseFileName(typeof raw === 'string' ? raw : '');
  if (!exportAs || fileExtension(name) === exportAs) return name;
  return sanitiseFileName(`${name.slice(0, 200)}.${exportAs}`);
}

// ---------------------------------------------------------------------------------------------------------------------------
// The guarded stream

/** How long a provider may send nothing before the stream fails. */
export const FILE_IDLE_TIMEOUT_MS = 60_000;

export interface GuardOptions {
  maxBytes: number;
  /** The caller's signal (Stop): the stream fails with `ABORTED` and the source is destroyed. */
  signal?: AbortSignal;
  idleMs?: number;
  /** Called once when the stream is over, however it ended: the bytes that passed and the closed code (null: it ended well). Never content. */
  onDone?: (bytes: number, code: ConnectionFileCode | null) => void;
}

class FileGuard extends Transform {
  private bytes = 0;
  private timer: NodeJS.Timeout | null = null;
  private done = false;
  private readonly onAbort = () => this.destroy(new CapabilityError('ABORTED'));

  constructor(
    private readonly source: Readable,
    private readonly opts: GuardOptions,
  ) {
    super();
    // The provider's own error text never leaves: a broken source is a closed code.
    source.once('error', () => this.destroy(this.opts.signal?.aborted ? new CapabilityError('ABORTED') : new CapabilityError('PROVIDER_ERROR', { status: 0, reason: FILE_REASON.interrupted })));
    // A source that closed without ending (the connection dropped) is the same failure.
    source.once('close', () => {
      if (!source.readableEnded && !this.done) this.destroy(new CapabilityError('PROVIDER_ERROR', { status: 0, reason: FILE_REASON.interrupted }));
    });
    if (opts.signal?.aborted) queueMicrotask(this.onAbort);
    else opts.signal?.addEventListener('abort', this.onAbort, { once: true });
    this.arm();
    source.pipe(this);
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      // The clock counts the provider's silence, not a slow consumer: while this side's buffer is full, nothing was asked of the provider.
      if (this.readableLength >= this.readableHighWaterMark) return this.arm();
      this.destroy(new CapabilityError('PROVIDER_ERROR', { status: 0, reason: FILE_REASON.idle }));
    }, this.opts.idleMs ?? FILE_IDLE_TIMEOUT_MS);
    this.timer.unref?.();
  }

  private finish(code: ConnectionFileCode | null): void {
    if (this.done) return;
    this.done = true;
    if (this.timer) clearTimeout(this.timer);
    this.opts.signal?.removeEventListener('abort', this.onAbort);
    this.opts.onDone?.(this.bytes, code);
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.opts.maxBytes) return cb(fileTooLarge());
    this.arm();
    cb(null, chunk);
  }

  override _flush(cb: TransformCallback): void {
    this.finish(null);
    cb();
  }

  override _destroy(error: Error | null, cb: (error: Error | null) => void): void {
    const failure = error ? (isCapabilityError(error) ? error : new CapabilityError('PROVIDER_ERROR', { status: 0, reason: FILE_REASON.interrupted })) : null;
    // Destroyed with no error before the end: the consumer gave up.
    this.finish(failure ? connectionFileCode(failure) : this.done ? null : 'ABORTED');
    this.source.unpipe(this);
    // Closes the provider's connection: nothing keeps downloading for nobody.
    if (!this.source.destroyed) this.source.destroy();
    cb(failure);
  }
}

/**
 * The stream a file port returns: `source` behind the size cap, the caller's signal and the idle clock, failing only with a
 * closed-code `CapabilityError`, and closing `source` when it ends, fails or is destroyed.
 */
export function guardFileStream(source: Readable, opts: GuardOptions): Readable {
  return new FileGuard(source, opts);
}
