// The types of the file text extractor (E57.18, #1152): what the API process asks its extraction thread for, and what comes back.
// Imported by both sides; it holds no code that touches a file.

/** What a stored file is read as, decided from its sniffed content type (`kinds.ts`), never from its name. */
export type SourceKind = 'text' | 'csv' | 'json' | 'xml' | 'markdown' | 'html' | 'pdf' | 'docx' | 'xlsx' | 'legacy_office' | 'unknown';

/** What the result says the file was read as (the files toolset's `FileTextKind`). */
export type ResultKind = 'text' | 'csv' | 'json' | 'xml' | 'markdown' | 'html' | 'pdf' | 'word' | 'excel';

export interface ExtractRange {
  pageFrom: number | null;
  pageTo: number | null;
  sheet: string | null;
  maxRows: number | null;
  offset: number;
  maxChars: number;
}

export interface ExtractRequest {
  kind: SourceKind;
  range: ExtractRange;
  /** Only the head of the file was given (a text file longer than the input limit). */
  truncated: boolean;
}

export interface ExtractResult {
  kind: ResultKind;
  text: string;
  more: boolean;
  nextOffset: number;
  pages: { from: number; to: number; total: number } | null;
  /** `name` null: the workbook has no sheet of the name or number asked for (`text` is empty; `names` lists what it has). */
  sheet: { name: string | null; names: string[]; moreRows: boolean } | null;
  truncated: boolean;
}

/** The closed codes an extraction ends on. `ABORTED` is the owner's Stop. `PARSER_UNAVAILABLE` is ours, never the file's (E58.12, #1234): the
 *  thread could not load its parser, or it ended before it answered. It is logged (the error's name only) and counted, never shown as
 *  `PARSE_FAILED`. */
export const EXTRACT_CODES = ['NO_TEXT', 'UNSUPPORTED_TYPE', 'TOO_LARGE_TO_READ', 'PASSWORD_PROTECTED', 'PARSE_FAILED', 'PARSER_UNAVAILABLE', 'ABORTED'] as const;
export type ExtractCode = (typeof EXTRACT_CODES)[number];

/** What an extractor throws. The message is the code: no text of a file or of a parser travels with it. */
export class ExtractError extends Error {
  readonly code: ExtractCode;
  /** With `PARSER_UNAVAILABLE`: the internal error's name (`failureName`), for the log. Never a message. */
  readonly failure?: string;
  constructor(code: ExtractCode, failure?: string) {
    super(code);
    this.name = 'ExtractError';
    this.code = code;
    if (failure) this.failure = failure;
  }
}

export const isExtractError = (e: unknown): e is ExtractError =>
  e instanceof ExtractError || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'ExtractError' && (EXTRACT_CODES as readonly unknown[]).includes((e as { code?: unknown }).code));

/** What the extraction thread did, for the tests: never text. */
export interface ExtractDebug {
  /** Network, process and thread calls the parsers attempted (all refused). */
  blockedCalls: number;
  /** The archive entries that were inflated, in order. */
  entriesRead: string[];
  /** With `PARSER_UNAVAILABLE`: the name of what went wrong (an error's `code` or `name`, such as `MODULE_NOT_FOUND`), never its message. */
  failure?: string;
}

/** The name of an internal error, safe to log: its `code` or its `name`, letters, digits and `_` only. Never its message. */
export function failureName(e: unknown): string {
  const o = (typeof e === 'object' && e !== null ? e : {}) as { code?: unknown; name?: unknown };
  const pick = typeof o.code === 'string' && o.code ? o.code : typeof o.name === 'string' && o.name ? o.name : 'unknown';
  return pick.replace(/[^A-Za-z0-9_]/g, '').slice(0, 64) || 'unknown';
}

export type WorkerAnswer = { ok: true; result: ExtractResult; debug: ExtractDebug } | { ok: false; code: ExtractCode; debug: ExtractDebug };

/** The bounds of one extraction. */
export interface ExtractLimits {
  /** The most bytes of a file that are read. A longer text file is read up to here; a longer document is refused. */
  maxInputBytes: number;
  /** The thread is ended after this long. */
  timeoutMs: number;
  /** The thread is ended when its JavaScript heap passes this, in MB. */
  heapMb: number;
  /** The thread is ended when its heap and its buffers (the file itself, and what a parser inflates) together pass this, in MB. */
  memoryMb: number;
}

export const DEFAULT_EXTRACT_LIMITS: ExtractLimits = { maxInputBytes: 50 * 1024 * 1024, timeoutMs: 20_000, heapMb: 384, memoryMb: 768 };

/** The limits inside the thread: fixed, not settings. */
export const PARSE_LIMITS = {
  /** A workbook's rows read when the caller names no number. */
  defaultRows: 1_000,
  /** The cells one read of a sheet collects before it stops and says the sheet has more. */
  maxCells: 500_000,
  /** A sheet's name, and how many are listed. */
  sheetNameChars: 255,
  sheetNames: 50,
  /** A workbook's sheets and styles looked at. */
  maxSheets: 5_000,
  maxStyles: 100_000,
  /** One cell's text, and the text one read of a sheet collects before it stops and says the sheet has more. */
  cellChars: 32_767,
  maxCollectedChars: 20_000_000,
  /** A paragraph or a line longer than this is given out in pieces, so no single one is held whole. */
  lineChars: 65_536,
  /** The pages of a PDF one call reads. */
  pdfPagesPerCall: 500,
  /** Archive guards (`zip.ts`). */
  zipMaxEntries: 10_000,
  zipMaxDeclaredBytes: 1024 * 1024 * 1024,
  zipMaxInflatedBytes: 512 * 1024 * 1024,
  zipRatioMax: 500,
  zipRatioFromBytes: 10 * 1024 * 1024,
} as const;
