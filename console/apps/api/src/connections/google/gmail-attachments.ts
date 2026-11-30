// A Gmail attachment behind the connection file port (E57.21, #1155): `mail_attachment_save` streams it into agent storage.
//
//   * `FileRef` is `{ id: attachmentId, parent: messageId }`. The details (name, type, the size Gmail declares) come from the message;
//     a size over the cap is refused before the content is asked for.
//   * Gmail has no media download for an attachment: `attachments.get` answers JSON whose `data` is the file in base64url. The JSON is
//     streamed and only that field is decoded as it arrives (`jsonBase64Field`): memory stays flat.
//   * Gmail takes at most 25 MB of attachments on a message, so 25 MB is this port's most unless `mailAttachmentBytes` says otherwise; `fileGetBytes`
//     (and the store's `files.maxFileMb`) can only lower it. The 10 MB `getAttachment` (a Buffer, for the older tools) is unchanged.
//   * Reading is `mail_read` (the hub gates it). There is no put: an attachment is sent with a message (`mail_send`).
import { CapabilityError, type CapabilityContext } from '../capabilities';
import { connectionFileName, exportNotAvailable, fileTooLarge, guardFileStream, type ConnectionFileContent, type ConnectionFileLimits, type ConnectionFilePort, type FileRef, type GetFileOptions, type PutFileResult } from '../files/connection-file-port';
import { jsonBase64Field } from '../files/json-base64-field';
import { GoogleMail } from './gmail';
import { GOOGLE } from './google.constants';
import type { GoogleHttp, TokenSource } from './google-http';

/** The largest attachment Gmail carries (25 MB on a message). */
export const GMAIL_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

export class GmailAttachments implements ConnectionFilePort {
  constructor(
    private readonly ctx: CapabilityContext,
    private readonly http: GoogleHttp,
    private readonly tokens: TokenSource,
  ) {}

  limits(): ConnectionFileLimits {
    return { maxGetBytes: Math.min(this.ctx.limits.mailAttachmentBytes ?? GMAIL_ATTACHMENT_MAX_BYTES, this.ctx.limits.fileGetBytes), maxPutBytes: 0, resumable: false };
  }

  async getFile(ref: FileRef, opts: GetFileOptions = {}): Promise<ConnectionFileContent> {
    // An attachment is what it is: nothing is exported.
    if (opts.exportAs !== undefined) throw exportNotAvailable();
    // Without its message an attachment cannot be found.
    if (!ref.parent) throw new CapabilityError('NOT_FOUND');
    const info = await new GoogleMail(this.ctx, this.http, this.tokens).attachmentInfo(ref.parent, ref.id);
    const max = this.limits().maxGetBytes;
    const size = info.size > 0 ? info.size : undefined;
    if (size !== undefined && size > max) throw fileTooLarge();
    const res = await this.http.stream(this.tokens, this.ctx, { service: 'gmail', op: 'attachments.get', url: `${GOOGLE.gmail}/messages/${encodeURIComponent(ref.parent)}/attachments/${encodeURIComponent(ref.id)}` });
    return { name: connectionFileName(info.filename), contentType: info.contentType, ...(size !== undefined ? { size } : {}), stream: guardFileStream(jsonBase64Field(res.stream, 'data'), { maxBytes: max, signal: this.ctx.signal }) };
  }

  async putFile(): Promise<PutFileResult> {
    throw new CapabilityError('NOT_SUPPORTED', { reason: 'OPERATION' });
  }
}
