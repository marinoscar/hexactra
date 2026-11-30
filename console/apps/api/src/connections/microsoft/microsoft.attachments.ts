// An Outlook attachment behind the connection file port (E57.21, #1155): `mail_attachment_save` streams it into agent storage.
//
//   * `FileRef` is `{ id: attachmentId, parent: messageId }`. The details come from `/attachments/{id}`; only a file attachment has
//     bytes (an attached message or a link is NOT_SUPPORTED). A declared size over the cap is refused before the content is asked for.
//   * The bytes are `/attachments/{id}/$value`, streamed: Graph serves attachments of up to 150 MB this way, so 150 MB is this port's
//     most; `fileGetBytes` (and the store's `files.maxFileMb`) can only lower it. The 10 MB `getAttachment` is unchanged.
//   * Reading is `mail_read` (the hub gates it). There is no put: an attachment is sent with a message (`mail_send`).
import { CapabilityError, type CapabilityContext } from '../capabilities';
import { connectionFileName, exportNotAvailable, fileTooLarge, guardFileStream, type ConnectionFileContent, type ConnectionFileLimits, type ConnectionFilePort, type FileRef, type GetFileOptions, type PutFileResult } from '../files/connection-file-port';
import type { GraphClient } from './graph-client';
import { seg } from './microsoft.support';

/** The largest attachment Graph serves through `$value` (a large attachment of an Outlook message). */
export const GRAPH_ATTACHMENT_MAX_BYTES = 150 * 1024 * 1024;

type G = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export class MicrosoftAttachments implements ConnectionFilePort {
  constructor(
    private readonly g: GraphClient,
    private readonly ctx: CapabilityContext,
  ) {}

  limits(): ConnectionFileLimits {
    return { maxGetBytes: Math.min(this.ctx.limits.mailAttachmentBytes ?? GRAPH_ATTACHMENT_MAX_BYTES, this.ctx.limits.fileGetBytes), maxPutBytes: 0, resumable: false };
  }

  async getFile(ref: FileRef, opts: GetFileOptions = {}): Promise<ConnectionFileContent> {
    if (opts.exportAs !== undefined) throw exportNotAvailable();
    if (!ref.parent) throw new CapabilityError('NOT_FOUND');
    const path = `/me/messages/${seg(ref.parent)}/attachments/${seg(ref.id)}`;
    const meta = ((await this.g.json<G>(this.ctx, { op: 'mail.attachment_info', method: 'GET', path, query: { $select: 'id,name,contentType,size' }, capability: 'mail_read' })) ?? {}) as G;
    if (meta['@odata.type'] !== '#microsoft.graph.fileAttachment') throw new CapabilityError('NOT_SUPPORTED', { reason: 'ATTACHMENT_KIND' });
    const max = this.limits().maxGetBytes;
    const size = typeof meta.size === 'number' && Number.isSafeInteger(meta.size) && meta.size >= 0 ? meta.size : undefined;
    if (size !== undefined && size > max) throw fileTooLarge();
    const r = await this.g.request(this.ctx, { op: 'mail.attachment', method: 'GET', path: `${path}/$value`, accept: 'stream', capability: 'mail_read' });
    if (!r.stream) throw new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE' });
    return { name: connectionFileName(meta.name), contentType: str(meta.contentType) || 'application/octet-stream', ...(size !== undefined ? { size } : {}), stream: guardFileStream(r.stream, { maxBytes: max, signal: this.ctx.signal }) };
  }

  async putFile(): Promise<PutFileResult> {
    throw new CapabilityError('NOT_SUPPORTED', { reason: 'OPERATION' });
  }
}
