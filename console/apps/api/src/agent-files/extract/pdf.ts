// The text layer of a PDF (E57.18, #1152), page by page, with pdf.js (through `unpdf`, which ships it without a native part).
//
// pdf.js is used as a parser only: nothing is rendered; a document's JavaScript actions, its embedded files and its forms are never
// touched (pdf.js runs a document's scripts only in a sandbox a viewer sets up, and none is set up here); `isEvalSupported: false`
// keeps a font program from being compiled to code; no font, character map or other resource is fetched. A scanned PDF has no text
// layer: `NO_TEXT` (no OCR here). A PDF that asks for a password: `PASSWORD_PROTECTED` (an empty user password is no password: pdf.js
// opens such a file itself). A file the first pass cannot open gets a second, more lenient one (same safety options) before `PARSE_FAILED`;
// a parser that cannot be loaded is `PARSER_UNAVAILABLE` (E58.12, #1234).
import { createRequire } from 'node:module';

import { ExtractError, failureName, PARSE_LIMITS, type ExtractRange, type ExtractResult } from './types';
import type { TextWindow } from './window';

interface PdfPage {
  getTextContent(): Promise<{ items: { str?: string; hasEOL?: boolean }[] }>;
  cleanup(): void;
}
interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<PdfPage>;
  destroy(): Promise<void>;
}

const headerAt = (bytes: Uint8Array): number => Buffer.from(bytes.subarray(0, 1024)).toString('latin1').indexOf('%PDF-');

type GetDocumentProxy = (data: Uint8Array, options: Record<string, unknown>) => Promise<PdfDocument>;

/** The parser. `unpdf` is ESM-only and the API is CommonJS: Node's own `require` loads it (require of an ES module, Node 22.12+; the
 *  image runs 24). One that cannot be loaded is `PARSER_UNAVAILABLE`, ours and not the file's (E58.12, #1234: the image once deleted it). */
export function loadPdfParser(): GetDocumentProxy {
  try {
    const mod = createRequire(__filename)('unpdf') as { getDocumentProxy?: unknown };
    if (typeof mod.getDocumentProxy !== 'function') throw Object.assign(new Error('no getDocumentProxy'), { code: 'PARSER_SHAPE' });
    return mod.getDocumentProxy as GetDocumentProxy;
  } catch (e) {
    throw new ExtractError('PARSER_UNAVAILABLE', failureName(e));
  }
}

// Both passes keep every safety option: no eval, no system or embedded font faces, no XFA, nothing fetched.
const SAFE = { isEvalSupported: false, useSystemFonts: false, disableFontFace: true, enableXfa: false, stopAtErrors: false, verbosity: 0 };
// The second pass, for a file the first could not open: from its `%PDF-` header on (bytes before it dropped), the whole file read at
// once, and nothing a viewer would want that a damaged file can trip.
const LENIENT = { ...SAFE, disableRange: true, disableStream: true, disableAutoFetch: true, isOffscreenCanvasSupported: false, isImageDecoderSupported: false };

async function open(getDocumentProxy: GetDocumentProxy, bytes: Uint8Array): Promise<PdfDocument> {
  // pdf.js may take the buffer it is given over: the second pass gets a copy made before the first.
  const spare = bytes.slice(Math.max(0, headerAt(bytes)));
  try {
    return await getDocumentProxy(bytes, SAFE);
  } catch (e) {
    if ((e as { name?: unknown } | null)?.name === 'PasswordException') throw new ExtractError('PASSWORD_PROTECTED');
  }
  try {
    return await getDocumentProxy(spare, LENIENT);
  } catch (e) {
    throw new ExtractError((e as { name?: unknown } | null)?.name === 'PasswordException' ? 'PASSWORD_PROTECTED' : 'PARSE_FAILED');
  }
}

export async function extractPdf(bytes: Uint8Array, range: ExtractRange, window: TextWindow): Promise<NonNullable<ExtractResult['pages']>> {
  if (headerAt(bytes) < 0) throw new ExtractError('PARSE_FAILED');
  const getDocumentProxy = loadPdfParser();
  let doc: PdfDocument | null = null;
  try {
    doc = await open(getDocumentProxy, bytes);
    const total = doc.numPages;
    if (!(total >= 1)) throw new ExtractError('PARSE_FAILED');
    const from = Math.min(Math.max(1, range.pageFrom ?? 1), total);
    const last = Math.min(Math.max(from, range.pageTo ?? total), total, from + PARSE_LIMITS.pdfPagesPerCall - 1);
    let to = from;
    let anyText = false;
    let anyPage = false;
    for (let n = from; n <= last && !window.full; n++) {
      let text: string;
      try {
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        text = content.items.map((it) => (it.str ?? '') + (it.hasEOL ? '\n' : '')).join('');
        page.cleanup();
        anyPage = true;
      } catch {
        // One damaged page does not hide the others.
        text = '';
      }
      to = n;
      if (/\S/.test(text)) anyText = true;
      window.push(`[Page ${n}]\n${text.replace(/\s+$/, '')}\n\n`);
    }
    if (!anyPage) throw new ExtractError('PARSE_FAILED');
    if (!anyText) throw new ExtractError('NO_TEXT');
    return { from, to, total };
  } finally {
    try {
      await doc?.destroy();
    } catch {
      // nothing to free
    }
  }
}
