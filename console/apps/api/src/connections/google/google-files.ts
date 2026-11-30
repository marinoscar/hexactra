// Google Drive behind the connection file port (E57.19, #1153): a file's bytes as a stream.
//
//   * A binary file (a PDF, an image, an uploaded .docx) is read with `files.get?alt=media`.
//   * A native Google document has no bytes of its own: it is EXPORTED (`files.export`). A document, a spreadsheet, a presentation
//     and a drawing become a PDF unless another format is asked: `docx` for a document, `xlsx` or `csv` (the first sheet) for a
//     spreadsheet, `pptx` for a presentation. Google exports at most 10 MB; a larger one is TOO_LARGE (`EXPORT_LIMIT`).
//   * With the full `drive` permission (E58.4, #1211; `ctx.connection.driveScope === 'full'`) every file the account can open is
//     read and "not found" is NOT_FOUND. With the narrow `drive.file`: only a file the app created or the owner picked can be read. Any other file
//     answers "not found" at Google, which cannot be told from a file that does not exist: both are `NOT_SHARED_WITH_APP`, and
//     the owner picks the file in Connections to share it.
//   * `putFile` (E57.20, #1154): a stored file into Drive through a RESUMABLE upload session (`uploadType=resumable`), in parts of
//     8 MiB (Google wants multiples of 256 KiB). The session address is held here only (it is the upload's credential), never logged
//     or returned. A failed part asks the session how much it holds (`Content-Range: bytes */total`) and resumes; Stop or a failure
//     before the last part cancels the session (`DELETE`), so no half file is ever left (`resumableUpload`). With `drive.file`, a
//     folder must be one the app created or the owner picked.
import { CapabilityError, type CapabilityContext } from '../capabilities';
import {
  EXPORT_CONTENT_TYPE,
  FILE_REASON,
  connectionFileName,
  exportNotAvailable,
  fileTooLarge,
  guardFileStream,
  isFileExportFormat,
  notAFile,
  notSharedWithApp,
  type ConnectionFileContent,
  type ConnectionFileLimits,
  type ConnectionFilePort,
  type FileExportFormat,
  type FileRef,
  type GetFileOptions,
  type PutFileInput,
  type PutFileResult,
} from '../files/connection-file-port';
import { CANCEL_TIMEOUT_MS, resumableUpload, type PartAnswer, type UploadSession } from '../files/resumable-upload';
import { googleFileId } from './google-docs';
import { GOOGLE } from './google.constants';
import { GoogleHttp, type TokenSource } from './google-http';

const NATIVE = 'application/vnd.google-apps.';

/** One part of a resumable upload: 8 MiB, a multiple of the 256 KiB Google requires of every part but the last (docs/decisions/agent-files.md). */
export const GOOGLE_UPLOAD_PART_BYTES = 8 * 1024 * 1024;
const UPLOAD_FIELDS = 'id,name,webViewLink';
/** A part's deadline: 8 MiB over a slow line. */
const PART_TIMEOUT_MS = 120_000;
const FOLDER = `${NATIVE}folder`;

/** What each native kind exports as; the first is the default. */
export const GOOGLE_EXPORTS: Readonly<Record<string, readonly FileExportFormat[]>> = {
  [`${NATIVE}document`]: ['pdf', 'docx'],
  [`${NATIVE}spreadsheet`]: ['pdf', 'xlsx', 'csv'],
  [`${NATIVE}presentation`]: ['pdf', 'pptx'],
  [`${NATIVE}drawing`]: ['pdf'],
};

interface Meta {
  id?: string;
  name?: string;
  mimeType?: string;
  size?: string;
}

export class GoogleFiles implements ConnectionFilePort {
  constructor(
    private readonly ctx: CapabilityContext,
    private readonly http: GoogleHttp,
    private readonly tokens: TokenSource,
  ) {}

  limits(): ConnectionFileLimits {
    return { maxGetBytes: this.ctx.limits.fileGetBytes, maxPutBytes: this.ctx.limits.fileUploadBytes, resumable: true };
  }

  private async meta(id: string): Promise<Meta> {
    try {
      const res = await this.http.call<Meta>(this.tokens, this.ctx, { service: 'drive', op: 'files.get', method: 'GET', url: `${GOOGLE.drive}/files/${encodeURIComponent(id)}`, query: { supportsAllDrives: true, fields: 'id,name,mimeType,size' }, idempotent: true });
      if (!res.data) throw new CapabilityError('PROVIDER_ERROR', { status: res.status, reason: 'EMPTY' });
      return res.data;
    } catch (e) {
      // With `drive.file`, a file the owner did not share with the app is "not found" (or, by id through another API, "not authorized").
      // With the full `drive` permission (E58.4) "not found" means just that.
      if (e instanceof CapabilityError && this.ctx.connection.driveScope !== 'full' && (e.code === 'NOT_FOUND' || (e.code === 'PERMISSION_MISSING' && e.details.reason === 'NOT_PICKED'))) throw notSharedWithApp();
      throw e;
    }
  }

  async getFile(ref: FileRef, opts: GetFileOptions = {}): Promise<ConnectionFileContent> {
    const id = googleFileId(ref.id);
    const wanted = opts.exportAs;
    if (wanted !== undefined && !isFileExportFormat(wanted)) throw new CapabilityError('INVALID_INPUT', { issues: ['exportAs'] });
    const meta = await this.meta(id);
    const mimeType = meta.mimeType ?? 'application/octet-stream';
    if (mimeType === FOLDER) throw notAFile();
    const max = this.limits().maxGetBytes;
    const path = `${GOOGLE.drive}/files/${encodeURIComponent(id)}`;

    if (mimeType.startsWith(NATIVE)) {
      const formats = GOOGLE_EXPORTS[mimeType];
      const format = wanted ?? formats?.[0];
      if (!formats || !format || !formats.includes(format)) throw exportNotAvailable();
      const res = await this.http.stream(this.tokens, this.ctx, { service: 'drive', op: 'files.export', url: `${path}/export`, query: { mimeType: EXPORT_CONTENT_TYPE[format] } });
      return { name: connectionFileName(meta.name, format), contentType: EXPORT_CONTENT_TYPE[format], stream: guardFileStream(res.stream, { maxBytes: max, signal: this.ctx.signal }) };
    }

    // A file that already is what was asked for (a .docx asked as docx) is read as it is; anything else cannot be converted here.
    if (wanted !== undefined && mimeType !== EXPORT_CONTENT_TYPE[wanted]) throw exportNotAvailable();
    const declared = meta.size !== undefined ? Number(meta.size) : NaN;
    const size = Number.isSafeInteger(declared) && declared >= 0 ? declared : undefined;
    if (size !== undefined && size > max) throw fileTooLarge();
    const res = await this.http.stream(this.tokens, this.ctx, { service: 'drive', op: 'files.media', url: path, query: { alt: 'media', supportsAllDrives: true } });
    return { name: connectionFileName(meta.name), contentType: mimeType, ...(size !== undefined ? { size } : {}), stream: guardFileStream(res.stream, { maxBytes: max, signal: this.ctx.signal }) };
  }

  async putFile(input: PutFileInput): Promise<PutFileResult> {
    if (input.size > this.limits().maxPutBytes) {
      input.stream.destroy();
      throw fileTooLarge();
    }
    let started;
    try {
      started = await this.http.call<unknown>(this.tokens, this.ctx, {
        service: 'drive',
        op: 'files.upload_session',
        method: 'POST',
        url: `${GOOGLE.driveUpload}/files`,
        query: { uploadType: 'resumable', supportsAllDrives: true, fields: UPLOAD_FIELDS },
        json: { name: connectionFileName(input.name), mimeType: input.contentType, ...(input.folderId ? { parents: [googleFileId(input.folderId)] } : {}) },
        headers: { 'x-upload-content-type': input.contentType, 'x-upload-content-length': String(input.size) },
        // A second session for the same file is harmless: one that never takes a byte creates nothing.
        idempotent: true,
      });
    } catch (e) {
      input.stream.destroy();
      // A folder outside `drive.file` is "not found" at Google.
      if (e instanceof CapabilityError && e.code === 'NOT_FOUND' && input.folderId && this.ctx.connection.driveScope !== 'full') throw notSharedWithApp();
      throw e;
    }
    const sessionUrl = started.headers.location ?? '';
    if (!sessionUrl.startsWith(`${GOOGLE.driveUpload}/`)) {
      input.stream.destroy();
      throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE' });
    }
    const done = await resumableUpload<Meta & { webViewLink?: string }>({ stream: input.stream, size: input.size, partBytes: GOOGLE_UPLOAD_PART_BYTES, signal: this.ctx.signal, session: this.session(sessionUrl, input.contentType) });
    if (!done.id) throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE', outcomeUnknown: true });
    return { id: done.id, name: connectionFileName(done.name ?? input.name), ...(typeof done.webViewLink === 'string' && done.webViewLink.startsWith('https://') ? { webUrl: done.webViewLink } : {}) };
  }

  /** Google's resumable protocol on one session: a 308 is "go on" with the bytes held in `Range`; a 200 or 201 is the file. */
  private session(url: string, contentType: string): UploadSession<Meta & { webViewLink?: string }> {
    const answer = (res: { status: number; data: unknown; headers: Record<string, string> }): PartAnswer<Meta> => {
      if (res.status === 200 || res.status === 201) return { done: (res.data ?? {}) as Meta };
      const range = /^bytes=0-(\d+)$/.exec(res.headers.range ?? '');
      return { next: range ? Number(range[1]) + 1 : 0 };
    };
    return {
      send: async (part, from, total) => {
        const res = await this.http.call<unknown>(this.tokens, this.ctx, {
          service: 'drive',
          op: 'files.upload_part',
          method: 'PUT',
          url,
          bytes: { contentType, body: part },
          headers: { 'content-range': part.length === 0 ? `bytes */${total}` : `bytes ${from}-${from + part.length - 1}/${total}` },
          // Never sent again blindly: a failure asks the session first (`status`).
          idempotent: false,
          accept: [308],
          timeoutMs: PART_TIMEOUT_MS,
        }).catch((e: unknown) => {
          // The session is gone (it expired): the upload cannot be resumed.
          throw e instanceof CapabilityError && e.code === 'NOT_FOUND' ? new CapabilityError('PROVIDER_ERROR', { status: 0, reason: FILE_REASON.interrupted }) : e;
        });
        return answer(res);
      },
      status: async (total) => answer(await this.http.call<unknown>(this.tokens, this.ctx, { service: 'drive', op: 'files.upload_status', method: 'PUT', url, headers: { 'content-range': `bytes */${total}`, 'content-length': '0' }, idempotent: true, accept: [308] })),
      cancel: async () => {
        // Google answers 499 to a cancelled session. Its own deadline: the caller's signal may be what ended the upload.
        await this.http.call(this.tokens, { ...this.ctx, signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS) }, { service: 'drive', op: 'files.upload_cancel', method: 'DELETE', url, idempotent: true, accept: [499, 404] });
      },
    };
  }
}
