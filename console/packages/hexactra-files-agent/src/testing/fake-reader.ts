// A fake of `FileTextPort` (E57.18, #1152) over the fake store: a file's text is its bytes read as UTF-8, or what the test set for it.
// It keeps every call, and reads no real file format: the host's extractor has its own tests.
import { FileToolError, type FileToolErrorCode } from '../errors';
import { DEFAULT_FILE_READ_LIMITS, type FileReadLimits, type FileText, type FileTextKind, type FileTextPort, type FileTextRange } from '../ports';
import type { FakeFileStore } from './fake-files';

/** What the fake answers for one file: its text by page (a PDF), by sheet (a workbook) or as one text; or a code. */
export type FakeFileText = { kind?: FileTextKind; text?: string; pages?: string[]; sheets?: Record<string, string[]>; truncated?: boolean } | { fail: FileToolErrorCode };

const KINDS: Readonly<Record<string, FileTextKind>> = {
  'text/plain': 'text',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/markdown': 'markdown',
  'text/html': 'html',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'word',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'excel',
};

export class FakeFileReader implements FileTextPort {
  /** Handle or id to what the fake answers. A file not listed is read as UTF-8 text when its type is one `file_read` reads. */
  texts = new Map<string, FakeFileText>();
  calls: { file: string; range: FileTextRange }[] = [];
  readLimits: FileReadLimits = { ...DEFAULT_FILE_READ_LIMITS };
  /** How long each read takes, in ms: a Stop test sets it. */
  latencyMs = 0;
  private failures: FileToolErrorCode[] = [];

  constructor(readonly store: FakeFileStore) {}

  /** What a file's text is. `file` is a handle or an id. */
  set(file: string, text: FakeFileText): this {
    this.texts.set(file, text);
    return this;
  }

  /** The next read throws this code. */
  failNext(code: FileToolErrorCode): this {
    this.failures.push(code);
    return this;
  }

  async limits(): Promise<FileReadLimits> {
    return this.readLimits;
  }

  private wait(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new FileToolError('ABORTED'));
    if (this.latencyMs <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(t);
        reject(new FileToolError('ABORTED'));
      };
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, this.latencyMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async extract(file: string, range: FileTextRange, opts: { signal: AbortSignal }): Promise<FileText> {
    this.calls.push({ file, range: { ...range } });
    await this.wait(opts.signal);
    const fail = this.failures.shift();
    if (fail) throw new FileToolError(fail);
    const stored = this.store.files.find((f) => f.id === file || f.handle === file);
    if (!stored) throw new FileToolError('FILE_NOT_FOUND');
    if (stored.expiresAt.getTime() <= this.store.now) throw new FileToolError('FILE_EXPIRED');
    const set = this.texts.get(stored.handle) ?? this.texts.get(stored.id);
    if (set && 'fail' in set) throw new FileToolError(set.fail);
    const kind = set?.kind ?? KINDS[stored.contentType];
    if (!kind) throw new FileToolError('UNSUPPORTED_TYPE');

    let whole: string;
    let pages: FileText['pages'] = null;
    let sheet: FileText['sheet'] = null;
    if (set?.pages) {
      const total = set.pages.length;
      const from = Math.min(range.pageFrom ?? 1, total);
      const to = Math.max(from, Math.min(range.pageTo ?? total, total));
      whole = set.pages.slice(from - 1, to).join('\n\n');
      pages = { from, to, total };
    } else if (set?.sheets) {
      const names = Object.keys(set.sheets);
      const wanted = range.sheet === null ? names[0] : (names.find((n) => n === range.sheet) ?? names[Number(range.sheet) - 1]);
      if (wanted === undefined) return { kind, text: '', more: false, nextOffset: range.offset, pages: null, sheet: { name: null, names, moreRows: false }, truncated: false };
      const rows = set.sheets[wanted]!;
      const max = range.maxRows ?? 1_000;
      whole = rows.slice(0, max).join('\n');
      sheet = { name: wanted, names, moreRows: rows.length > max };
    } else {
      whole = set?.text ?? stored.bytes.toString('utf8');
    }
    if (whole.trim() === '' && !sheet) throw new FileToolError('NO_TEXT');
    const text = whole.slice(range.offset, range.offset + range.maxChars);
    return { kind, text, more: range.offset + text.length < whole.length, nextOffset: range.offset + text.length, pages, sheet, truncated: set?.truncated ?? false };
  }
}
