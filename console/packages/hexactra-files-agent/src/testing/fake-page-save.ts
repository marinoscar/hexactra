// A fake of `PageSavePort` (E57.14, #1148): a page that can be printed, and at most one Save window on screen. In memory, like the other
// fakes: no display, no browser.
import { FileToolError, type FileToolErrorCode } from '../errors';
import type { FileView, PageSavePort, SaveDialogAnswer, SavedFileRef } from '../ports';
import type { FakeDownloads, FakeFileStore } from './fake-files';

/** The Save window on the fake screen. */
export type FakeSaveWindow =
  /** A download of the job waits behind it (`awaiting_save_dialog`); accepting it lets the download finish. */
  | { kind: 'download'; downloadId: number }
  /** A page's own window. `writtenAfterPulls`: how many `pullSaved` calls answer `SAVE_NOT_WRITTEN` first (0: written at once). */
  | { kind: 'file'; name: string; content?: string | Buffer; writtenAfterPulls?: number };

interface Saved extends SavedFileRef {
  content: Buffer;
  notWritten: number;
}

export class FakePageSave implements PageSavePort {
  /** What `printPdf` prints: the page's title, its site and the PDF's bytes. Null: the page cannot be printed. */
  page: { title: string; host: string | null; content: string | Buffer } | null = { title: 'Page', host: 'shop.example.test', content: '%PDF-1.4 fake' };
  /** The Save window on screen, if any. */
  window: FakeSaveWindow | null = null;
  calls: { method: 'printPdf' | 'acceptDialog' | 'pullSaved'; arg?: unknown }[] = [];
  /** How long each call takes, in ms: a Stop test sets it. */
  latencyMs = 0;
  /** Everything "typed" on the fake desktop: stays empty unless a window was answered. */
  typed: string[] = [];
  private saved: Saved[] = [];
  private failures: { method: string; code: FileToolErrorCode }[] = [];
  private seq = 0;

  constructor(
    readonly store: FakeFileStore,
    readonly downloads: FakeDownloads,
  ) {}

  /** The next call of `method` throws this code. */
  failNext(method: 'printPdf' | 'acceptDialog' | 'pullSaved', code: FileToolErrorCode): this {
    this.failures.push({ method, code });
    return this;
  }

  private async begin(method: 'printPdf' | 'acceptDialog' | 'pullSaved', signal: AbortSignal, arg?: unknown): Promise<void> {
    this.calls.push({ method, ...(arg === undefined ? {} : { arg }) });
    if (signal.aborted) throw new FileToolError('ABORTED');
    if (this.latencyMs > 0) {
      await new Promise<void>((resolve, reject) => {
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
    const at = this.failures.findIndex((f) => f.method === method);
    if (at >= 0) throw new FileToolError(this.failures.splice(at, 1)[0]!.code);
  }

  async printPdf(req: { landscape: boolean; background: boolean; signal: AbortSignal }): Promise<{ downloadId: number }> {
    await this.begin('printPdf', req.signal, { landscape: req.landscape, background: req.background });
    if (!this.page) throw new FileToolError('PDF_FAILED');
    const d = this.downloads.start({ name: `${this.page.title}.pdf`, content: this.page.content, originDomain: this.page.host, source: 'generated' });
    return { downloadId: d.id };
  }

  async acceptDialog(req: { signal: AbortSignal }): Promise<SaveDialogAnswer> {
    await this.begin('acceptDialog', req.signal);
    const w = this.window;
    if (!w) throw new FileToolError('NO_SAVE_DIALOG');
    this.window = null;
    if (w.kind === 'download') {
      this.typed.push('Return');
      const d = this.downloads.downloads.find((x) => x.id === w.downloadId);
      if (d) {
        d.state = 'complete';
        d.bytesReceived = d.content.length;
        d.totalBytes = d.content.length;
      }
      return { kind: 'download' };
    }
    this.seq += 1;
    const save: Saved = { saveId: `00000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`, name: w.name, content: Buffer.isBuffer(w.content) ? w.content : Buffer.from(w.content ?? ''), notWritten: w.writtenAfterPulls ?? 0 };
    this.typed.push(`<the job's own directory>/${save.name}`, 'Return');
    this.saved.push(save);
    return { kind: 'file', save: { saveId: save.saveId, name: save.name } };
  }

  pending(): readonly SavedFileRef[] {
    return this.saved.map((s) => ({ saveId: s.saveId, name: s.name }));
  }

  async pullSaved(req: { save: SavedFileRef; signal: AbortSignal; timeoutMs: number }): Promise<FileView> {
    const s = this.saved.find((x) => x.saveId === req.save.saveId);
    try {
      await this.begin('pullSaved', req.signal, req.save.saveId);
    } catch (e) {
      const code = e instanceof FileToolError ? e.code : 'UNAVAILABLE';
      if (code !== 'SAVE_NOT_WRITTEN' && code !== 'TRANSFER_FAILED' && code !== 'ABORTED') this.saved = this.saved.filter((x) => x !== s);
      throw e;
    }
    if (!s) throw new FileToolError('SAVE_NOT_FOUND');
    if (s.notWritten > 0) {
      s.notWritten -= 1;
      throw new FileToolError('SAVE_NOT_WRITTEN');
    }
    this.saved = this.saved.filter((x) => x !== s);
    return this.store.put({ name: s.name, content: s.content });
  }
}
