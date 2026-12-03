// A document model to the bytes of its `.docx` (E57.31, #1325): the one path `document_create` (into agent storage) and
// `docs_create_formatted` (into a connected account) share. In order: the Secret Material check, each picture resolved (a PNG or JPEG file
// of the owner in agent storage, or a masked trace screenshot of a step of this run) and its size read from its header, then the writer.
// Every failure is a `FileToolError` with a closed code; nothing of a file, the store or the document is in it.
import type { Readable } from 'node:stream';

import { documentImages, FileToolError, isFileToolError, type DocumentModel } from '@marinoscar/hexactra-files-agent';

import { documentSecret } from './document-secrets';
import { writeDocx, type DocxImage } from './docx-writer';
import { imageSize } from './image-size';

const MB = 1024 * 1024;
export const DOCUMENT_BYTE_LIMITS = { image: 10 * MB, document: 50 * MB } as const;

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg']);

/** Where the pictures come from. `file` throws a `FileToolError` with a store code for a file it cannot give. */
export interface PictureSources {
  file(ref: string): Promise<{ contentType: string; size: number; stream: Readable }>;
  /** The masked trace screenshot of a step of THIS run; null when that step has none. Absent: no step can be named. */
  screenshot?(step: number): Promise<{ bytes: Buffer; contentType: string } | null>;
}

async function readCapped(stream: Readable, max: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new FileToolError('ABORTED');
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buf.length;
      if (size > max) throw new FileToolError('IMAGE_TOO_LARGE');
      chunks.push(buf);
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks);
}

function picture(bytes: Buffer, contentType: string): DocxImage {
  if (!IMAGE_TYPES.has(contentType.toLowerCase().split(';')[0]!.trim())) throw new FileToolError('IMAGE_NOT_SUPPORTED');
  const size = imageSize(bytes);
  if (!size) throw new FileToolError('IMAGE_NOT_SUPPORTED');
  return { bytes, kind: size.kind, width: size.width, height: size.height };
}

/** The `.docx` of a validated model, or a `FileToolError`. */
export async function renderDocument(doc: DocumentModel, sources: PictureSources, opts: { signal?: AbortSignal; now?: Date } = {}): Promise<Buffer> {
  if (documentSecret(doc)) throw new FileToolError('DOCUMENT_HAS_SECRET');
  const images: DocxImage[] = [];
  let total = 0;
  for (const ref of documentImages(doc)) {
    if (opts.signal?.aborted) throw new FileToolError('ABORTED');
    let img: DocxImage;
    if (ref.step !== null) {
      const shot = sources.screenshot ? await sources.screenshot(ref.step) : null;
      if (!shot) throw new FileToolError('SCREENSHOT_NOT_FOUND');
      if (shot.bytes.length > DOCUMENT_BYTE_LIMITS.image) throw new FileToolError('IMAGE_TOO_LARGE');
      img = picture(shot.bytes, shot.contentType);
    } else {
      let opened;
      try {
        opened = await sources.file(ref.file!);
      } catch (e) {
        throw isFileToolError(e) ? e : new FileToolError('STORAGE_UNAVAILABLE');
      }
      // The store's sniffed type decides, before a byte is read; the header is checked again after.
      if (!IMAGE_TYPES.has(opened.contentType)) {
        opened.stream.destroy();
        throw new FileToolError('IMAGE_NOT_SUPPORTED');
      }
      if (opened.size > DOCUMENT_BYTE_LIMITS.image) {
        opened.stream.destroy();
        throw new FileToolError('IMAGE_TOO_LARGE');
      }
      img = picture(await readCapped(opened.stream, DOCUMENT_BYTE_LIMITS.image, opts.signal), opened.contentType);
    }
    total += img.bytes.length;
    if (total > DOCUMENT_BYTE_LIMITS.document) throw new FileToolError('DOCUMENT_TOO_LARGE');
    images.push(img);
  }
  const bytes = writeDocx(doc, images, opts.now ? { now: opts.now } : {});
  if (bytes.length > DOCUMENT_BYTE_LIMITS.document) throw new FileToolError('DOCUMENT_TOO_LARGE');
  return bytes;
}

/** The file name of a document: the model's name, cleaned to one line, with `.docx` once at the end. */
export function documentFileName(name: string): string {
  const base = name.replace(/[\u0000-\u001f\u007f/\\]/g, ' ').replace(/\s+/g, ' ').trim().replace(/\.docx$/i, '').slice(0, 120) || 'Document';
  return `${base}.docx`;
}
