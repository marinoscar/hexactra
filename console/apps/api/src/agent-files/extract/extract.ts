// One extraction (E57.18, #1152): bytes and a kind in, text out. It runs inside the extraction thread (`worker-main.ts`), never in the
// API's own thread; the unit tests of the formats that need no thread call it directly.
import { extractDocx } from './docx';
import { extractHtmlText } from './html';
import { resultKindOf } from './kinds';
import { extractPdf } from './pdf';
import { extractPlainText, looksLikeLegacyText } from './text';
import { ExtractError, type ExtractDebug, type ExtractRequest, type ExtractResult } from './types';
import { TextWindow } from './window';
import { extractXlsx } from './xlsx';
import { openZip, type ZipArchive } from './zip';

const CFB = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
/** The stream an encrypted Office document keeps its content in, as its directory names it (UTF-16). */
const ENCRYPTED_PACKAGE = Buffer.from('EncryptedPackage', 'utf16le');

/** An old binary Office file or an encrypted modern one: told apart, never read. */
function legacyOffice(bytes: Uint8Array): never {
  const isCfb = CFB.every((b, i) => bytes[i] === b);
  if (isCfb && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes(ENCRYPTED_PACKAGE)) throw new ExtractError('PASSWORD_PROTECTED');
  throw new ExtractError('UNSUPPORTED_TYPE');
}

export async function extractText(bytes: Uint8Array, request: ExtractRequest, debug: ExtractDebug = { blockedCalls: 0, entriesRead: [] }): Promise<ExtractResult> {
  const { range } = request;
  const window = new TextWindow(Math.max(0, range.offset), Math.max(1, range.maxChars));
  let pages: ExtractResult['pages'] = null;
  let sheet: ExtractResult['sheet'] = null;
  let zip: ZipArchive | null = null;
  let kind = request.kind;
  try {
    switch (kind) {
      case 'unknown':
        if (!looksLikeLegacyText(bytes)) throw new ExtractError('UNSUPPORTED_TYPE');
        extractPlainText(bytes, window);
        break;
      case 'text':
      case 'csv':
      case 'json':
      case 'xml':
      case 'markdown':
        extractPlainText(bytes, window);
        break;
      case 'html':
        extractHtmlText(bytes, window);
        break;
      case 'pdf':
        pages = await extractPdf(bytes, range, window);
        break;
      case 'docx':
        // A `.docx` that is not an archive at all is an encrypted one (or an old `.doc` with a new name).
        if (bytes[0] === CFB[0] && bytes[1] === CFB[1]) legacyOffice(bytes);
        zip = openZip(bytes);
        await extractDocx(zip, window);
        break;
      case 'xlsx':
        if (bytes[0] === CFB[0] && bytes[1] === CFB[1]) legacyOffice(bytes);
        zip = openZip(bytes);
        sheet = await extractXlsx(zip, range, window);
        break;
      case 'legacy_office':
        legacyOffice(bytes);
        break;
      default:
        kind satisfies never;
        throw new ExtractError('UNSUPPORTED_TYPE');
    }
  } finally {
    if (zip) debug.entriesRead.push(...zip.read);
  }
  const cut = window.finish();
  // A sheet that does not exist, or one with no cells, is an answer of its own; anything else with no text at all is `NO_TEXT`.
  if (!window.anyText && !sheet) throw new ExtractError('NO_TEXT');
  return { kind: resultKindOf(kind), text: cut.text, more: cut.more, nextOffset: cut.nextOffset, pages, sheet, truncated: request.truncated && !cut.more };
}
