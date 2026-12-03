// A fake of `DocumentPort` (E57.31, #1325): it checks the pictures against the fake store and "writes" the document as a JSON summary into
// it, so a test can see what the tool handed the host. No writer, no zip: the host's writer has its own tests.
import { documentImages, documentTexts, type DocumentModel } from '../document';
import { FileToolError, type FileToolErrorCode } from '../errors';
import type { DocumentPort, FileView } from '../ports';
import type { FakeFileStore } from './fake-files';

/** What the fake treats as a secret: an API key or a long run of digits (the host reads the real sensitive patterns). */
const FAKE_SECRET = /sk-[A-Za-z0-9]{12,}|\d{12,}/;

export class FakeDocuments implements DocumentPort {
  calls: DocumentModel[] = [];
  /** Steps of this job that have a stored screenshot. */
  screenshots = new Set<number>();
  latencyMs = 0;
  private failures: FileToolErrorCode[] = [];

  constructor(private readonly store: FakeFileStore) {}

  failNext(code: FileToolErrorCode): this {
    this.failures.push(code);
    return this;
  }

  async create(req: { document: DocumentModel; signal?: AbortSignal }): Promise<FileView> {
    this.calls.push(req.document);
    if (this.latencyMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.latencyMs);
        req.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new FileToolError('ABORTED'));
        });
      });
    }
    const code = this.failures.shift();
    if (code) throw new FileToolError(code);
    if (documentTexts(req.document).some((t) => FAKE_SECRET.test(t))) throw new FileToolError('DOCUMENT_HAS_SECRET');
    for (const image of documentImages(req.document)) {
      if (image.step !== null) {
        if (!this.screenshots.has(image.step)) throw new FileToolError('SCREENSHOT_NOT_FOUND');
        continue;
      }
      const file = await this.store.info(image.file!);
      if (file.contentType !== 'image/png' && file.contentType !== 'image/jpeg') throw new FileToolError('IMAGE_NOT_SUPPORTED');
    }
    const name = /\.docx$/i.test(req.document.name) ? req.document.name : `${req.document.name}.docx`;
    return this.store.put({ name, content: JSON.stringify({ title: req.document.title, blocks: req.document.blocks.length }), source: 'generated', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  }
}
