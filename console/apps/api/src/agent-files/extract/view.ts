// Rendering a stored file's pages to pictures (E58.18, #1247): what runs inside the render thread (`view-main.ts`), after its lockdown.
//
//   * A PDF is rendered by PDFium compiled to WebAssembly (`@hyzyla/pdfium`, MIT; PDFium itself BSD-3/Apache-2.0): a pure WASM module in
//     this thread, with its standard fonts built in. No native binary, no browser, no canvas, no system font, nothing fetched: the module is
//     given its own `.wasm` bytes from disk, and a document's JavaScript, form actions and links are never run (PDFium runs a document's
//     scripts only with a form environment and a JavaScript engine, and neither is set up here). An empty user password is no password
//     (PDFium opens such a file itself); any other is `PASSWORD_PROTECTED`. The page's text layer comes from PDFium too.
//   * A PNG, JPEG, GIF or WebP image is passed on as it is when it is small enough; a larger PNG or JPEG, and every GIF (its first frame), is
//     decoded in pure JavaScript (`pngjs`, `jpeg-js`, `omggif`), scaled down and encoded as a JPEG. A WebP larger than the limits is refused
//     (no pure decoder is used for it).
// Every picture is at most `maxEdge` pixels on its long edge and `maxBytes` bytes; a decoder is asked for a size it checked first.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { errorName, ViewError, type ViewImage, type ViewPage, type ViewRequest, type ViewResult } from './view-types';

const req = createRequire(__filename);

/** The most pixels an image may have to be decoded (a larger one is refused before a byte is decoded). */
export const MAX_DECODE_PIXELS = 40_000_000;
/** How much a PDF page may be scaled up (a tiny page) or down (a huge one) to reach `maxEdge`. */
const SCALE = { min: 0.02, max: 4 } as const;
const JPEG_QUALITY = [80, 60, 45] as const;

interface Pdfium {
  loadDocument(bytes: Uint8Array, password?: string): Promise<PdfDoc>;
  destroy(): void;
}
interface PdfDoc {
  getPageCount(): number;
  getPage(i: number): PdfPage;
  destroy(): void;
}
interface PdfPage {
  getOriginalSize(): { originalWidth: number; originalHeight: number };
  getText(): string;
  render(o: { scale: number; render: 'bitmap'; renderFormFields?: boolean }): Promise<{ width: number; height: number; data: Uint8Array }>;
  close(): void;
}
interface Rgba {
  width: number;
  height: number;
  data: Uint8Array;
}

type JpegJs = {
  encode(img: { data: Uint8Array; width: number; height: number }, quality: number): { data: Uint8Array };
  decode(b: Uint8Array, o: Record<string, unknown>): { width: number; height: number; data: Uint8Array };
};

function loadPdfium(): Promise<Pdfium> {
  try {
    const entry = req.resolve('@hyzyla/pdfium');
    const { PDFiumLibrary } = req('@hyzyla/pdfium') as { PDFiumLibrary: { init(o: { wasmBinary: Uint8Array }): Promise<Pdfium> } };
    // Its own bytes, from disk: the module never looks for them on the network.
    return PDFiumLibrary.init({ wasmBinary: readFileSync(join(dirname(entry), 'pdfium.wasm')) });
  } catch (e) {
    throw new ViewError('RENDERER_UNAVAILABLE', errorName(e));
  }
}

const jpegJs = (): JpegJs => req('jpeg-js') as JpegJs;

/** A page's text layer: lines kept, runs of blank space folded, at most `max` characters; null when there is none. */
function cleanText(raw: string, max: number): string | null {
  const t = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t ? t.slice(0, max) : null;
}

/** An RGBA picture as a JPEG within `maxBytes` (white under transparency), lowering the quality and then the size until it fits. */
export function encodeJpeg(img: Rgba, maxBytes: number): ViewImage {
  const { encode } = jpegJs();
  // JPEG has no alpha: what is transparent is shown on white, as a viewer shows it.
  const data = new Uint8Array(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    const a = img.data[i + 3]! / 255;
    data[i] = Math.round(img.data[i]! * a + 255 * (1 - a));
    data[i + 1] = Math.round(img.data[i + 1]! * a + 255 * (1 - a));
    data[i + 2] = Math.round(img.data[i + 2]! * a + 255 * (1 - a));
    data[i + 3] = 255;
  }
  let current: Rgba = { width: img.width, height: img.height, data };
  for (;;) {
    for (const q of JPEG_QUALITY) {
      const out = Buffer.from(encode(current, q).data);
      if (out.length <= maxBytes) return { mime: 'image/jpeg', base64: out.toString('base64'), width: current.width, height: current.height };
    }
    if (current.width < 64 || current.height < 64) throw new ViewError('TOO_LARGE_TO_VIEW');
    current = shrink(current, Math.round(Math.max(current.width, current.height) * 0.75));
  }
}

/** Scales a picture down so its long edge is `maxEdge` (box filter: each pixel the mean of the pixels it covers). Never up. */
export function shrink(img: Rgba, maxEdge: number): Rgba {
  const long = Math.max(img.width, img.height);
  if (long <= maxEdge) return img;
  const f = maxEdge / long;
  const w = Math.max(1, Math.round(img.width * f));
  const h = Math.max(1, Math.round(img.height * f));
  const out = new Uint8Array(w * h * 4);
  const sx = img.width / w;
  const sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor((x + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * img.width + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) {
          r += img.data[i]!;
          g += img.data[i + 1]!;
          b += img.data[i + 2]!;
          a += img.data[i + 3]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * w + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = a / n;
    }
  }
  return { width: w, height: h, data: out };
}

async function renderPdf(bytes: Uint8Array, r: ViewRequest): Promise<ViewResult> {
  if (Buffer.from(bytes.subarray(0, 1024)).toString('latin1').indexOf('%PDF-') < 0) throw new ViewError('VIEW_FAILED');
  const lib = await loadPdfium();
  let doc: PdfDoc | null = null;
  try {
    try {
      doc = await lib.loadDocument(bytes);
    } catch (e) {
      throw new ViewError(/password/i.test(e instanceof Error ? e.message : '') ? 'PASSWORD_PROTECTED' : 'VIEW_FAILED');
    }
    const total = doc.getPageCount();
    if (!(total >= 1)) throw new ViewError('VIEW_FAILED');
    const pages: ViewPage[] = [];
    for (let n = Math.max(1, r.pageFrom); n <= Math.min(r.pageTo, total); n++) {
      const page = doc.getPage(n - 1);
      try {
        let text: string | null = null;
        try {
          text = cleanText(page.getText(), r.pageChars);
        } catch {
          text = null;
        }
        let image: ViewImage | null = null;
        if (r.images) {
          const { originalWidth, originalHeight } = page.getOriginalSize();
          const long = Math.max(originalWidth, originalHeight);
          if (!(long > 0)) throw new ViewError('VIEW_FAILED');
          const scale = Math.min(SCALE.max, Math.max(SCALE.min, r.maxEdge / long));
          const bitmap = await page.render({ scale, render: 'bitmap', renderFormFields: false });
          image = encodeJpeg(shrink(bitmap, r.maxEdge), r.maxBytes);
        }
        pages.push({ page: n, image, text });
      } finally {
        page.close();
      }
    }
    return { kind: 'pdf', total, pages };
  } finally {
    doc?.destroy();
    lib.destroy();
  }
}

/** The pixel size an image's header declares, read without decoding it; null when the header is not one of its type. */
export function imageSize(kind: ViewRequest['kind'], b: Uint8Array): { width: number; height: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const at = (i: number, n: number) => i + n <= b.length;
  if (kind === 'png') return at(0, 24) && v.getUint32(12) === 0x49484452 ? { width: v.getUint32(16), height: v.getUint32(20) } : null;
  if (kind === 'gif') return at(0, 10) && Buffer.from(b.subarray(0, 3)).toString('latin1') === 'GIF' ? { width: v.getUint16(6, true), height: v.getUint16(8, true) } : null;
  if (kind === 'webp') {
    if (!at(0, 30) || Buffer.from(b.subarray(8, 12)).toString('latin1') !== 'WEBP') return null;
    const chunk = Buffer.from(b.subarray(12, 16)).toString('latin1');
    if (chunk === 'VP8X') return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    if (chunk === 'VP8L') {
      const bits = v.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8 ') return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
    return null;
  }
  // JPEG: the first start-of-frame marker.
  if (!at(0, 4) || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (at(i, 9)) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    const len = v.getUint16(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: v.getUint16(i + 7), height: v.getUint16(i + 5) };
    i += 2 + len;
  }
  return null;
}

function decode(kind: 'png' | 'jpeg' | 'gif', bytes: Uint8Array): Rgba {
  try {
    if (kind === 'jpeg') {
      const out = jpegJs().decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_DECODE_PIXELS / 1_000_000, maxMemoryUsageInMB: 512 });
      return { width: out.width, height: out.height, data: out.data };
    }
    if (kind === 'png') {
      const { PNG } = req('pngjs') as { PNG: { sync: { read(b: Buffer): { width: number; height: number; data: Buffer } } } };
      const out = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      return { width: out.width, height: out.height, data: new Uint8Array(out.data.buffer, out.data.byteOffset, out.data.byteLength) };
    }
    const { GifReader } = req('omggif') as { GifReader: new (b: Uint8Array) => { width: number; height: number; numFrames(): number; decodeAndBlitFrameRGBA(i: number, px: Uint8Array): void } };
    const gif = new GifReader(bytes);
    if (gif.numFrames() < 1) throw new ViewError('VIEW_FAILED');
    const data = new Uint8Array(gif.width * gif.height * 4);
    gif.decodeAndBlitFrameRGBA(0, data);
    return { width: gif.width, height: gif.height, data };
  } catch (e) {
    if (e instanceof ViewError) throw e;
    throw new ViewError('VIEW_FAILED');
  }
}

function renderImage(bytes: Uint8Array, r: ViewRequest): ViewResult {
  const size = imageSize(r.kind, bytes);
  if (!size || !(size.width >= 1) || !(size.height >= 1)) throw new ViewError('VIEW_FAILED');
  if (size.width * size.height > MAX_DECODE_PIXELS) throw new ViewError('TOO_LARGE_TO_VIEW');
  if (r.pageFrom > 1) return { kind: 'image', total: 1, pages: [] };
  if (!r.images) return { kind: 'image', total: 1, pages: [{ page: 1, image: null, text: null }] };
  const fits = Math.max(size.width, size.height) <= r.maxEdge && bytes.length <= r.maxBytes;
  let image: ViewImage;
  if (fits && r.kind !== 'gif') {
    // As it is: every vision model the policies use takes PNG, JPEG and WebP.
    image = { mime: r.kind === 'png' ? 'image/png' : r.kind === 'jpeg' ? 'image/jpeg' : 'image/webp', base64: Buffer.from(bytes).toString('base64'), width: size.width, height: size.height };
  } else if (r.kind === 'webp') {
    throw new ViewError('TOO_LARGE_TO_VIEW');
  } else {
    // A GIF is always its first frame (an animation is not taken by every model); a large PNG or JPEG is scaled down.
    image = encodeJpeg(shrink(decode(r.kind as 'png' | 'jpeg' | 'gif', bytes), r.maxEdge), r.maxBytes);
  }
  return { kind: 'image', total: 1, pages: [{ page: 1, image, text: null }] };
}

export async function renderView(bytes: Uint8Array, r: ViewRequest): Promise<ViewResult> {
  return r.kind === 'pdf' ? renderPdf(bytes, r) : renderImage(bytes, r);
}
