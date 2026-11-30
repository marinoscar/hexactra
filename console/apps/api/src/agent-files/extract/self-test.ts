// The PDF reader's self-test (E58.12, #1234): a tiny PDF built here, read in the real extraction thread with the real limits, exactly as
// `file_read` reads a stored file. The image once deleted the PDF parser (`unpdf`) while every test passed against the full install, so
// every PDF an owner gave was `PARSE_FAILED`; this test runs where the product runs: the admin Doctor (`files.pdf_reader`), once at start
// (a failure is logged), and the CLI `node dist/agent-files/extract/self-test.cli.js` the stack smoke runs inside the built image.
//
// It also keeps the count of `PARSER_UNAVAILABLE` answers since start, which the Doctor shows: ours, never the file's.
import { runExtraction } from './worker-host';
import { DEFAULT_EXTRACT_LIMITS, isExtractError, type ExtractCode } from './types';

export const SELF_TEST_TEXT = 'Hexactra PDF self-test: 1,204.50 USD';

/** A one-page PDF with a text layer, its cross-reference offsets computed. */
export function selfTestPdf(text = SELF_TEST_TEXT): Uint8Array {
  const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, (c) => `\\${c}`)}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

export type PdfReadOutcome = { ok: true; pages: number; chars: number; ms: number } | { ok: false; code: ExtractCode | 'WRONG_TEXT'; failure?: string; ms: number };

/** Reads one PDF in the extraction thread. `expect`: text the result must hold. Never throws. */
export async function readPdfOnce(bytes: Uint8Array, expect?: string): Promise<PdfReadOutcome> {
  const started = Date.now();
  const range = { pageFrom: null, pageTo: null, sheet: null, maxRows: null, offset: 0, maxChars: 200_000 };
  try {
    const r = await runExtraction(new Uint8Array(bytes), { kind: 'pdf', range, truncated: false }, DEFAULT_EXTRACT_LIMITS, new AbortController().signal);
    if (expect !== undefined && !r.text.includes(expect)) return { ok: false, code: 'WRONG_TEXT', ms: Date.now() - started };
    return { ok: true, pages: r.pages?.total ?? 0, chars: r.text.length, ms: Date.now() - started };
  } catch (e) {
    if (isExtractError(e)) return { ok: false, code: e.code, ...(e.failure ? { failure: e.failure } : {}), ms: Date.now() - started };
    return { ok: false, code: 'PARSER_UNAVAILABLE', ms: Date.now() - started };
  }
}

/** The self-test: the embedded PDF must read back its text. */
export const pdfSelfTest = (): Promise<PdfReadOutcome> => readPdfOnce(selfTestPdf(), SELF_TEST_TEXT);

const unavailable = { count: 0, last: null as string | null };

/** Counts one `PARSER_UNAVAILABLE` answer (the error's name only). */
export function noteParserUnavailable(failure: string | undefined): void {
  unavailable.count += 1;
  unavailable.last = failure ?? 'unknown';
}

/** `PARSER_UNAVAILABLE` answers since start, and the last one's error name. */
export const parserUnavailableSinceStart = (): { count: number; last: string | null } => ({ ...unavailable });
