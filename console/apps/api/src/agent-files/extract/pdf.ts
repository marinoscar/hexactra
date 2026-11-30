// The text layer of a PDF (E57.18, #1152), page by page, with pdf.js (through `unpdf`, which ships it without a native part).
//
// pdf.js is used as a parser only: nothing is rendered; a document's JavaScript actions, its embedded files and its forms are never
// touched (pdf.js runs a document's scripts only in a sandbox a viewer sets up, and none is set up here); `isEvalSupported: false`
// keeps a font program from being compiled to code; no font, character map or other resource is fetched. A scanned PDF has no text
// layer: `NO_TEXT` (no OCR here). A PDF that asks for a password: `PASSWORD_PROTECTED`.
import { createRequire } from 'node:module';

import { ExtractError, PARSE_LIMITS, type ExtractRange, type ExtractResult } from './types';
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

const startsLikePdf = (bytes: Uint8Array): boolean => Buffer.from(bytes.subarray(0, 1024)).toString('latin1').includes('%PDF-');

export async function extractPdf(bytes: Uint8Array, range: ExtractRange, window: TextWindow): Promise<NonNullable<ExtractResult['pages']>> {
  if (!startsLikePdf(bytes)) throw new ExtractError('PARSE_FAILED');
  // unpdf is ESM-only and the API is CommonJS: Node's own `require` loads it (require of an ES module, Node 22.12+; the image runs 24).
  const { getDocumentProxy } = createRequire(__filename)('unpdf') as { getDocumentProxy(data: Uint8Array, options: Record<string, unknown>): Promise<PdfDocument> };
  let doc: PdfDocument | null = null;
  try {
    try {
      doc = await getDocumentProxy(bytes, { isEvalSupported: false, useSystemFonts: false, disableFontFace: true, enableXfa: false, stopAtErrors: false, verbosity: 0 });
    } catch (e) {
      const name = (e as { name?: unknown } | null)?.name;
      throw new ExtractError(name === 'PasswordException' ? 'PASSWORD_PROTECTED' : 'PARSE_FAILED');
    }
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
