// OneDrive behind the connection file port (E57.19, #1153): a file's bytes as a stream, through Microsoft Graph.
//
//   * `/me/drive/items/{id}/content` answers a redirect to a pre-authenticated address. It is followed here, over https only and
//     WITHOUT the bearer token, and it is never returned, logged or put in a span.
//   * Files in OneDrive are what they are (a .docx is a real .docx): nothing is exported to another format. `exportAs` is accepted
//     only when the file already has that extension.
//   * `Files.Read` reaches the whole drive, so there is nothing to pick: a file that is not there is NOT_FOUND.
//   * `putFile` (a stored file into OneDrive through an upload session) is #1154.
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
  type PutFileResult,
} from '../files/connection-file-port';
import { fileExtension } from '../../agent-files/file-name';
import type { GraphClient } from './graph-client';
import { seg } from './microsoft.support';

type G = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export class MicrosoftFiles implements ConnectionFilePort {
  constructor(
    private readonly g: GraphClient,
    private readonly ctx: CapabilityContext,
  ) {}

  limits(): ConnectionFileLimits {
    return { maxGetBytes: this.ctx.limits.fileGetBytes, maxPutBytes: 0, resumable: false };
  }

  async getFile(ref: FileRef, opts: GetFileOptions = {}): Promise<ConnectionFileContent> {
    const wanted = opts.exportAs;
    if (wanted !== undefined && !isFileExportFormat(wanted)) throw new CapabilityError('INVALID_INPUT', { issues: ['exportAs'] });
    const path = `/me/drive/items/${seg(ref.id)}`;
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

  async putFile(): Promise<PutFileResult> {
    throw new CapabilityError('NOT_SUPPORTED', { reason: 'OPERATION' });
  }
}
