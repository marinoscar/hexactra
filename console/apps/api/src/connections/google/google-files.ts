// Google Drive behind the connection file port (E57.19, #1153): a file's bytes as a stream.
//
//   * A binary file (a PDF, an image, an uploaded .docx) is read with `files.get?alt=media`.
//   * A native Google document has no bytes of its own: it is EXPORTED (`files.export`). A document, a spreadsheet, a presentation
//     and a drawing become a PDF unless another format is asked: `docx` for a document, `xlsx` or `csv` (the first sheet) for a
//     spreadsheet, `pptx` for a presentation. Google exports at most 10 MB; a larger one is TOO_LARGE (`EXPORT_LIMIT`).
//   * The permission stays the narrow `drive.file`: only a file the app created or the owner picked can be read. Any other file
//     answers "not found" at Google, which cannot be told from a file that does not exist: both are `NOT_SHARED_WITH_APP`, and
//     the owner picks the file in Connections to share it.
//   * `putFile` (a stored file into Drive, resumable) is #1154.
import { CapabilityError, type CapabilityContext } from '../capabilities';
import {
  EXPORT_CONTENT_TYPE,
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
  type PutFileResult,
} from '../files/connection-file-port';
import { googleFileId } from './google-docs';
import { GOOGLE } from './google.constants';
import { GoogleHttp, type TokenSource } from './google-http';

const NATIVE = 'application/vnd.google-apps.';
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
    return { maxGetBytes: this.ctx.limits.fileGetBytes, maxPutBytes: 0, resumable: false };
  }

  private async meta(id: string): Promise<Meta> {
    try {
      const res = await this.http.call<Meta>(this.tokens, this.ctx, { service: 'drive', op: 'files.get', method: 'GET', url: `${GOOGLE.drive}/files/${encodeURIComponent(id)}`, query: { supportsAllDrives: true, fields: 'id,name,mimeType,size' }, idempotent: true });
      if (!res.data) throw new CapabilityError('PROVIDER_ERROR', { status: res.status, reason: 'EMPTY' });
      return res.data;
    } catch (e) {
      // With `drive.file`, a file the owner did not share with the app is "not found" (or, by id through another API, "not authorized").
      if (e instanceof CapabilityError && (e.code === 'NOT_FOUND' || (e.code === 'PERMISSION_MISSING' && e.details.reason === 'NOT_PICKED'))) throw notSharedWithApp();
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

  async putFile(): Promise<PutFileResult> {
    throw new CapabilityError('NOT_SUPPORTED', { reason: 'OPERATION' });
  }
}
