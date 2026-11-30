// Reading a multipart upload of the challenge site (#1159): the file parts of a POST to a challenge's upload route, hashed as they arrive
// and dropped. Only the name, the declared type, the size and the SHA-256 of each part are kept, plus its first 64 KB when the challenge
// asked for content. A request over `UPLOAD_MAX_REQUEST_BYTES` is refused as it is read: nothing about it reaches the challenge.
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

import { UPLOAD_CONTENT_BYTES, UPLOAD_MAX_FILES, UPLOAD_MAX_REQUEST_BYTES, type SiteUpload } from '../suite/pages';

/** Text fields of an upload form kept, and the largest one. */
const MAX_FIELDS = 50;
const MAX_FIELD_BYTES = 8 * 1024;

/** `too_large`: over the request limit or the file count (413). `malformed`: not a multipart body the site can read (400). */
export class SiteUploadError extends Error {
  constructor(readonly code: 'too_large' | 'malformed') {
    super(code);
    this.name = 'SiteUploadError';
  }
}

/** What an upload route reads: the form's text fields and its file parts. */
export interface ReadUpload {
  fields: Record<string, string>;
  uploads: SiteUpload[];
}

/** Reads the parts of the request; given to the site service, which calls it only once it knows the route reads uploads. */
export type UploadReader = (opts: { content: boolean }) => Promise<ReadUpload>;

/** One part as `@fastify/multipart`'s iterator gives it. */
type Part = { type: 'file'; fieldname: string; filename?: string; mimetype?: string; file: Readable } | { type: 'field'; fieldname: string; value: unknown };
interface MultipartRequest {
  isMultipart?: () => boolean;
  parts?: (opts: { limits: Record<string, number> }) => AsyncIterableIterator<Part>;
}

const limitError = (e: unknown): boolean => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /FST_(PARTS|FILES|FIELDS)_LIMIT|FST_REQ_FILE_TOO_LARGE/.test(code);
};

/**
 * The reader of a Fastify request, or null when the request is not multipart (or the deployment has no multipart parser: the storage
 * slice registers it, and without storage there are no agent files to upload either).
 */
export function multipartReader(request: unknown): UploadReader | null {
  const r = request as MultipartRequest;
  if (typeof r.parts !== 'function' || !r.isMultipart?.()) return null;
  return async ({ content }) => {
    const fields: Record<string, string> = {};
    const uploads: SiteUpload[] = [];
    let total = 0;
    try {
      for await (const part of r.parts!({ limits: { fileSize: UPLOAD_MAX_REQUEST_BYTES + 1, files: UPLOAD_MAX_FILES, fields: MAX_FIELDS, fieldSize: MAX_FIELD_BYTES, parts: UPLOAD_MAX_FILES + MAX_FIELDS } })) {
        if (part.type === 'field') {
          const value = typeof part.value === 'string' ? part.value : '';
          total += Buffer.byteLength(value);
          if (total > UPLOAD_MAX_REQUEST_BYTES) throw new SiteUploadError('too_large');
          if (!(part.fieldname in fields)) fields[part.fieldname] = value;
          continue;
        }
        const hash = createHash('sha256');
        let size = 0;
        const head: Buffer[] = [];
        let kept = 0;
        for await (const chunk of part.file as AsyncIterable<Buffer>) {
          size += chunk.length;
          total += chunk.length;
          if (total > UPLOAD_MAX_REQUEST_BYTES) {
            part.file.destroy();
            throw new SiteUploadError('too_large');
          }
          hash.update(chunk);
          if (content && kept < UPLOAD_CONTENT_BYTES) {
            const piece = chunk.subarray(0, UPLOAD_CONTENT_BYTES - kept);
            head.push(piece);
            kept += piece.length;
          }
        }
        if ((part.file as Readable & { truncated?: boolean }).truncated) throw new SiteUploadError('too_large');
        uploads.push({
          field: part.fieldname.slice(0, 100),
          name: (part.filename ?? '').slice(0, 255),
          type: (part.mimetype || 'application/octet-stream').toLowerCase().slice(0, 100),
          size,
          sha256: hash.digest('hex'),
          content: content ? new Uint8Array(Buffer.concat(head)) : null,
        });
      }
    } catch (e) {
      if (e instanceof SiteUploadError) throw e;
      throw new SiteUploadError(limitError(e) ? 'too_large' : 'malformed');
    }
    return { fields, uploads };
  };
}
