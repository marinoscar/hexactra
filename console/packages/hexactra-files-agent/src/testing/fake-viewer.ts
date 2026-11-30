// A fake of `FileViewPort` (E58.18, #1247) over the fake store: a file is a PDF of `pages` pages or one image, each page a tiny fixed
// picture and the text a test set. It keeps every call and renders nothing: the host's renderer has its own tests.
import { FileToolError, type FileToolErrorCode } from '../errors';
import { DEFAULT_FILE_VIEW_LIMITS, type FileViewKind, type FileViewLimits, type FileViewPort, type FileViewRange, type FileViewResult } from '../ports';
import type { FakeFileStore } from './fake-files';

/** A 1x1 white PNG: what every fake page looks like. */
export const FAKE_PAGE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC';

/** What the fake answers for one file: its pages' text (null: a scan), or a code. */
export type FakeFileView = { kind?: FileViewKind; pages: (string | null)[] } | { fail: FileToolErrorCode };

export class FakeFileViewer implements FileViewPort {
  views = new Map<string, FakeFileView>();
  calls: { file: string; range: FileViewRange }[] = [];
  viewLimits: FileViewLimits = { ...DEFAULT_FILE_VIEW_LIMITS };
  private failures: FileToolErrorCode[] = [];

  constructor(readonly store: FakeFileStore) {}

  /** What a file shows. `file` is a handle or an id. */
  set(file: string, view: FakeFileView): this {
    this.views.set(file, view);
    return this;
  }

  /** The next render throws this code. */
  failNext(code: FileToolErrorCode): this {
    this.failures.push(code);
    return this;
  }

  async limits(): Promise<FileViewLimits> {
    return this.viewLimits;
  }

  async render(file: string, range: FileViewRange, opts: { signal: AbortSignal }): Promise<FileViewResult> {
    this.calls.push({ file, range });
    if (opts.signal.aborted) throw new FileToolError('ABORTED');
    const code = this.failures.shift();
    if (code) throw new FileToolError(code);
    const f = this.store.files.find((x) => x.id === file || x.handle === file);
    if (!f) throw new FileToolError('FILE_NOT_FOUND');
    const v = this.views.get(f.handle) ?? this.views.get(f.id);
    if (v && 'fail' in v) throw new FileToolError(v.fail);
    const isImage = f.contentType.startsWith('image/');
    if (!v && !isImage && f.contentType !== 'application/pdf') throw new FileToolError('NOT_VIEWABLE');
    const texts = v ? v.pages : isImage ? [null] : [f.bytes.toString('utf8') || null];
    const total = texts.length;
    const pages = [];
    for (let n = range.pageFrom; n <= Math.min(range.pageTo, total); n += 1) {
      pages.push({ page: n, image: range.images ? { mime: 'image/png' as const, base64: FAKE_PAGE_PNG, width: 1, height: 1 } : null, text: texts[n - 1] ?? null });
    }
    return { kind: v?.kind ?? (isImage ? 'image' : 'pdf'), total, pages };
  }
}
