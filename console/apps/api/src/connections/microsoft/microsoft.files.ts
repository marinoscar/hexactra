// OneDrive behind the connection file port (E57.19, #1153): a file's bytes as a stream, through Microsoft Graph.
//
//   * `/me/drive/items/{id}/content` answers a redirect to a pre-authenticated address. It is followed here, over https only and
//     WITHOUT the bearer token, and it is never returned, logged or put in a span.
//   * Files in OneDrive are what they are (a .docx is a real .docx): nothing is exported to another format. `exportAs` is accepted
//     only when the file already has that extension.
//   * `Files.Read` reaches the whole drive, so there is nothing to pick: a file that is not there is NOT_FOUND.
//   * `putFile` (E57.20, #1154): a stored file into OneDrive through a Graph upload session (`createUploadSession`), in parts of
//     10 MiB (multiples of 320 KiB). The session's `uploadUrl` is pre-authenticated: it is called WITHOUT the bearer token and never
//     logged or returned. A failed part asks the session for its `nextExpectedRanges` and resumes; Stop or a failure before the last
//     part cancels the session (`DELETE`), so no half file is left (`resumableUpload`). A name that is taken keeps both (rename).
import { CapabilityError, type CapabilityContext } from '../capabilities';
import {
  connectionFileName,
  exportNotAvailable,
  fileTooLarge,
  guardFileStream,
  isFileExportFormat,
  notAFile,
  type ConnectionFileContent,
  type ConnectionFileLimits,
  type ConnectionFilePort,
  type FileRef,
  type GetFileOptions,
  type PutFileInput,
  type PutFileResult,
  FILE_REASON,
} from '../files/connection-file-port';
import { CANCEL_TIMEOUT_MS, resumableUpload, type PartAnswer, type UploadSession } from '../files/resumable-upload';
import { FILE_UPLOAD_PART_BYTES } from './microsoft.constants';
import { fileExtension } from '../../agent-files/file-name';
import type { GraphClient } from './graph-client';
import { driveItemRef } from './microsoft.documents';
import { driveName, seg } from './microsoft.support';

type G = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export class MicrosoftFiles implements ConnectionFilePort {
  constructor(
    private readonly g: GraphClient,
    private readonly ctx: CapabilityContext,
  ) {}

  limits(): ConnectionFileLimits {
    return { maxGetBytes: this.ctx.limits.fileGetBytes, maxPutBytes: this.ctx.limits.fileUploadBytes, resumable: true };
  }

  async getFile(ref: FileRef, opts: GetFileOptions = {}): Promise<ConnectionFileContent> {
    const wanted = opts.exportAs;
    if (wanted !== undefined && !isFileExportFormat(wanted)) throw new CapabilityError('INVALID_INPUT', { issues: ['exportAs'] });
    const path = `/me/drive/items/${seg(await driveItemRef(this.g, this.ctx, ref.id))}`;
    const item = ((await this.g.json<G>(this.ctx, { op: 'files.get', method: 'GET', path, query: { $select: 'id,name,size,file,folder' }, capability: 'docs_read' })) ?? {}) as G;
    if (item.folder || !item.file) throw notAFile();
    const name = connectionFileName(item.name);
    if (wanted !== undefined && fileExtension(name) !== wanted) throw exportNotAvailable();
    const max = this.limits().maxGetBytes;
    const size = typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : undefined;
    if (size !== undefined && size > max) throw fileTooLarge();

    let r = await this.g.request(this.ctx, { op: 'files.content', method: 'GET', path: `${path}/content`, accept: 'stream', okStatuses: [302], capability: 'docs_read' });
    if (r.status === 302) {
      const location = r.headers.get('location') ?? '';
      // The pre-authenticated address is followed without the bearer token and only over https.
      if (!location.startsWith('https://')) throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE' });
      r = await this.g.request(this.ctx, { op: 'files.download', method: 'GET', path: '', absoluteUrl: location, accept: 'stream' });
    }
    if (!r.stream) throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE' });
    const contentType = str((item.file as G).mimeType) || 'application/octet-stream';
    return { name, contentType, ...(size !== undefined ? { size } : {}), stream: guardFileStream(r.stream, { maxBytes: max, signal: this.ctx.signal }) };
  }

  async putFile(input: PutFileInput): Promise<PutFileResult> {
    if (input.size > this.limits().maxPutBytes) {
      input.stream.destroy();
      throw fileTooLarge();
    }
    const parent = input.folderId ? `/me/drive/items/${seg(await driveItemRef(this.g, this.ctx, input.folderId))}` : '/me/drive/root';
    const target = `${parent}:/${seg(driveName(connectionFileName(input.name)))}:`;
    if (input.size === 0) {
      // An upload session takes no empty file: an empty one is a simple upload.
      input.stream.destroy();
      const item = ((await this.g.json<G>(this.ctx, { op: 'files.upload', method: 'PUT', path: `${target}/content`, query: { '@microsoft.graph.conflictBehavior': 'rename' }, body: Buffer.alloc(0), contentType: input.contentType, repeatable: false, capability: 'docs_write' })) ?? {}) as G;
      return { id: str(item.id), name: connectionFileName(str(item.name) || input.name), ...(str(item.webUrl).startsWith('https://') ? { webUrl: str(item.webUrl) } : {}) };
    }
    let uploadUrl = '';
    try {
      // A second session for the same file is harmless: one that never takes a byte creates nothing.
      const s = ((await this.g.json<G>(this.ctx, { op: 'files.upload_session', method: 'POST', path: `${target}/createUploadSession`, json: { item: { '@microsoft.graph.conflictBehavior': 'rename' } }, repeatable: true, capability: 'docs_write' })) ?? {}) as G;
      uploadUrl = str(s.uploadUrl);
    } catch (e) {
      input.stream.destroy();
      throw e;
    }
    if (!uploadUrl.startsWith('https://')) {
      input.stream.destroy();
      throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE' });
    }
    const item = await resumableUpload<G>({ stream: input.stream, size: input.size, partBytes: FILE_UPLOAD_PART_BYTES, signal: this.ctx.signal, session: this.session(uploadUrl) });
    if (!str(item.id)) throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE', outcomeUnknown: true });
    const webUrl = str(item.webUrl);
    return { id: str(item.id), name: connectionFileName(str(item.name) || input.name), ...(webUrl.startsWith('https://') ? { webUrl } : {}) };
  }

  /** Graph's upload session: a 202 is "go on" with `nextExpectedRanges`; a 200 or 201 is the drive item. */
  private session(uploadUrl: string): UploadSession<G> {
    const answer = (status: number, json: unknown): PartAnswer<G> => {
      const body = (json ?? {}) as G;
      if ((status === 200 || status === 201) && str(body.id)) return { done: body };
      const ranges = Array.isArray(body.nextExpectedRanges) ? body.nextExpectedRanges : [];
      const next = /^(\d+)-/.exec(str(ranges[0]));
      return { next: next ? Number(next[1]) : 0 };
    };
    const gone = (e: unknown): never => {
      // The session expired or was refused: the upload cannot be resumed.
      throw e instanceof CapabilityError && (e.code === 'NOT_FOUND' || e.code === 'CONFLICT') ? new CapabilityError('PROVIDER_ERROR', { status: 0, reason: FILE_REASON.interrupted }) : e;
    };
    return {
      send: async (part, from, total) => {
        // Never sent again blindly: a failure asks the session first (`status`). A part already taken (416) is a question too.
        const r = await this.g.request(this.ctx, { op: 'files.upload_part', method: 'PUT', path: '', absoluteUrl: uploadUrl, body: part, headers: { 'content-range': `bytes ${from}-${from + part.length - 1}/${total}` }, accept: 'json', repeatable: false, okStatuses: [416] }).catch(gone);
        if (r.status === 416) return this.status(uploadUrl).then((x) => answer(x.status, x.json));
        return answer(r.status, r.json);
      },
      status: async () => {
        const r = await this.status(uploadUrl).catch(gone);
        return answer(r.status, r.json);
      },
      cancel: async () => {
        // Its own deadline: the caller's signal may be what ended the upload.
        await this.g.request({ ...this.ctx, signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS) }, { op: 'files.upload_cancel', method: 'DELETE', path: '', absoluteUrl: uploadUrl, accept: 'none', okStatuses: [404] });
      },
    };
  }

  private status(uploadUrl: string) {
    return this.g.request(this.ctx, { op: 'files.upload_status', method: 'GET', path: '', absoluteUrl: uploadUrl, accept: 'json' });
  }
}
