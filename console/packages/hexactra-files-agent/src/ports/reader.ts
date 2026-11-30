// The text of a stored file (E57.18, #1152): what `file_read` asks the host for. The host extracts the text in a bounded parser (a size,
// a time and a memory limit, in a thread of its own); the file is never opened by a program that could run it, and this package never
// sees a byte of it.
//
// What a correct implementation guarantees:
//   * the type is decided from the stored file's sniffed content type, never from its name;
//   * nothing in the file is executed, rendered or fetched: no script, no macro, no external entity, no remote reference;
//   * `text` is at most `range.maxChars` characters, starting `range.offset` characters into the text of the selected part;
//   * every failure is a `FileToolError` with a closed code; no text of the file, of a parser or of the storage reaches the caller.

/** What a file was read as. */
export const FILE_TEXT_KINDS = ['text', 'csv', 'json', 'xml', 'markdown', 'html', 'pdf', 'word', 'excel'] as const;
export type FileTextKind = (typeof FILE_TEXT_KINDS)[number];

/** The part of a file a call reads. */
export interface FileTextRange {
  /** PDF: the first and last page read, from 1. Null: from the first, to the last. */
  pageFrom: number | null;
  pageTo: number | null;
  /** A workbook's sheet, by its name or its number from 1. Null: the first sheet. */
  sheet: string | null;
  /** A workbook's rows: at most this many are read. Null: the host's default. */
  maxRows: number | null;
  /** Characters of the selected part's text to skip (a continuation). */
  offset: number;
  /** The most characters to return. */
  maxChars: number;
}

export interface FileText {
  kind: FileTextKind;
  /** The text of the part asked for, from `offset`, at most `maxChars` characters. Unmasked: the tool masks it. */
  text: string;
  /** There is text after `text` (in the selected part). */
  more: boolean;
  /** The offset that continues after `text`. */
  nextOffset: number;
  /** PDF: the pages the text covers and how many the file has. Null for other kinds. */
  pages: { from: number; to: number; total: number } | null;
  /**
   * A workbook: the sheet read, every sheet's name (at most 50), and whether the sheet has rows after the last one read. `name` null:
   * the workbook has no sheet of the name or number asked for (`text` is empty, `names` lists the sheets there are).
   */
  sheet: { name: string | null; names: string[]; moreRows: boolean } | null;
  /** The file is longer than the host reads: the text stops where the host stopped. */
  truncated: boolean;
}

/** How much text a run may take from files, in characters. */
export interface FileReadLimits {
  /** In one call. */
  callChars: number;
  /** Over the whole run. */
  runChars: number;
}

export interface FileTextPort {
  /** The limits in force. */
  limits(): Promise<FileReadLimits>;
  /** `file` is a handle or the store's id. Ended by `signal` (the owner's Stop). */
  extract(file: string, range: FileTextRange, opts: { signal: AbortSignal }): Promise<FileText>;
}

/** The defaults a host uses when it has no limit of its own. */
export const DEFAULT_FILE_READ_LIMITS: FileReadLimits = { callChars: 50_000, runChars: 200_000 };
