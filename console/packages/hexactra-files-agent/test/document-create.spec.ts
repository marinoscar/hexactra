// document_create alone, against the fake document port (E57.31, #1325): through `executeTool` with Stop and Pause, what the port is
// handed, what the step keeps (never the text) and each refusal. The host's writer has its own tests.
import { STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { DOCUMENT_LIMITS, documentSchema, type DocumentModel } from '../src/document';
import { FILE_ERROR_SENTENCES } from '../src/errors';
import { filesFamily } from '../src/families';
import { FILE_SENTENCES } from '../src/results';
import { FakeDocuments, fakeFilesRun, type FakeFilesRun } from '../src/testing';
import { filesTools } from '../src/tools';
import { DOCUMENT_CREATED, documentCreate } from '../src/tools/document-create';
import { call, spanAttrs, tick } from './support';

function docRun(): FakeFilesRun & { documents: FakeDocuments } {
  const run = fakeFilesRun();
  const documents = new FakeDocuments(run.fileStore);
  run.files.documents = documents;
  return Object.assign(run, { documents });
}

const run1 = (text: string, more: Partial<{ bold: boolean; italic: boolean; link: string }> = {}) => ({ text, bold: more.bold ?? null, italic: more.italic ?? null, link: more.link ?? null });

function profile(photo: string | null): DocumentModel {
  return {
    name: 'Jane Doe executive profile',
    title: 'Jane Doe',
    subtitle: 'Chief Operating Officer, Example Corp',
    title_image: photo ? { file: photo, step: null, alt: 'Portrait of Jane Doe' } : null,
    header: 'Executive profile',
    footer: 'Prepared from public sources',
    page_numbers: null,
    blocks: [
      { type: 'heading', level: 1, text: 'Summary' },
      { type: 'paragraph', text: [run1('Jane Doe', { bold: true }), run1(' leads operations at '), run1('Example Corp', { italic: true }), run1('. Profile: '), run1('LinkedIn', { link: 'https://www.linkedin.com/in/jane-doe/' })] },
      { type: 'bullets', numbered: null, items: ['20 years in operations', [run1('MBA, ', { bold: true }), run1('Example University')]] },
      { type: 'heading', level: 2, text: 'Experience' },
      { type: 'table', header: ['Company', 'Title', 'Dates'], rows: [['Example Corp', 'COO', '2020 – present'], ['Other Inc', 'VP Operations', '2014 – 2020']] },
      { type: 'page_break' },
      { type: 'heading', level: 1, text: 'Evidence' },
      { type: 'image', file: null, step: 4, alt: 'The profile page as captured', width: 80 },
      { type: 'caption', text: 'Captured 2026-12-03 10:15 UTC from https://www.linkedin.com/in/jane-doe/' },
      { type: 'divider' },
    ],
  };
}

const rowOf = (run: FakeFilesRun) => run.store.rows()[0]!;

describe('document_create', () => {
  it('is a files tool, offered only when the host binds the document port, and is not commit-class or gated', () => {
    expect(documentCreate.family).toBe('files');
    expect(documentCreate.commits).toBeFalsy();
    expect(documentCreate.gated).toBeUndefined();
    expect(filesTools.map((t) => t.name)).toContain('document_create');
    expect(documentCreate.available!(fakeFilesRun().ctx)).toBe(false);
    expect(documentCreate.available!(docRun().ctx)).toBe(true);
    expect(filesFamily.sections!.join('\n')).toContain('document_create');
  });

  it('writes the document through the port and answers the stored file; the step keeps the file and counts, never the text', async () => {
    const run = docRun();
    const photo = run.fileStore.put({ name: 'jane.jpg', contentType: 'image/jpeg', content: 'jpeg', originDomain: 'licdn.com' });
    run.documents.screenshots.add(4);
    const doc = profile(photo.handle.toUpperCase());
    const text = await call(run, documentCreate, doc);
    const lines = text.split('\n');
    expect(lines[0]).toBe(DOCUMENT_CREATED);
    const stored = run.fileStore.files[0]!;
    expect(stored.name).toBe('Jane Doe executive profile.docx');
    expect(stored.source).toBe('generated');
    expect(text).toContain(`${stored.handle} "Jane Doe executive profile.docx" — Word document`);
    // The handle is normalised before the host sees it.
    expect(run.documents.calls[0]!.title_image!.file).toBe(photo.handle);
    expect(run.documents.calls[0]!.blocks).toEqual(doc.blocks);
    const row = rowOf(run);
    expect(row).toMatchObject({ action: 'document_create', ok: true, summary: `created the Word document "Jane Doe executive profile.docx" (${stored.size} B)` });
    expect(row.args).toEqual({ files: [{ handle: stored.handle, id: stored.id, name: 'Jane Doe executive profile.docx', size: stored.size }], blocks: 10, headings: 3, tables: 1, images: 2, links: 1, characters: expect.any(Number) });
    expect(JSON.stringify(row)).not.toContain('leads operations');
    expect(spanAttrs(run)).toEqual([{ 'hexactra.files.outcome': 'ok', 'hexactra.files.count': 1, 'hexactra.files.size_bucket': 'lt_1mb' }]);
  });

  it('refuses a picture that names both or neither of file and step, and a link that is not http, https or mailto, before the host is asked', async () => {
    for (const bad of [
      { ...profile(null), blocks: [{ type: 'image' as const, file: null, step: null, alt: 'x', width: null }] },
      { ...profile(null), title_image: { file: 'file_0123456789', step: 3, alt: 'x' } },
      { ...profile(null), blocks: [{ type: 'paragraph' as const, text: [run1('click', { link: 'javascript:alert(1)' })] }] },
    ]) {
      const run = docRun();
      expect(await call(run, documentCreate, bad)).toBe(FILE_ERROR_SENTENCES.DOCUMENT_INVALID);
      expect(run.documents.calls).toEqual([]);
      expect(rowOf(run)).toMatchObject({ ok: false });
      expect(rowOf(run).summary).toMatch(/^refused: bad (image|link)$/);
    }
  });

  it('refuses a picture file that is not a handle', async () => {
    const run = docRun();
    const doc = { ...profile(null), blocks: [{ type: 'image' as const, file: '/etc/passwd', step: null, alt: 'x', width: null }] };
    expect(await call(run, documentCreate, doc)).toBe(FILE_SENTENCES.badHandle);
    expect(run.documents.calls).toEqual([]);
  });

  it('refuses over-limit documents: the schema caps each field, the tool the totals', async () => {
    expect(documentSchema.safeParse({ ...profile(null), blocks: [] }).success).toBe(false);
    expect(documentSchema.safeParse({ ...profile(null), blocks: [{ type: 'heading', level: 4, text: 'x' }] }).success).toBe(false);
    expect(documentSchema.safeParse({ ...profile(null), blocks: [{ type: 'table', header: null, rows: [Array(11).fill('x')] }] }).success).toBe(false);
    const big = 'x'.repeat(DOCUMENT_LIMITS.textChars);
    const run = docRun();
    const doc = { ...profile(null), blocks: Array.from({ length: 25 }, () => ({ type: 'paragraph' as const, text: big })) };
    expect(await call(run, documentCreate, doc)).toBe(FILE_ERROR_SENTENCES.DOCUMENT_INVALID);
    expect(rowOf(run).summary).toBe('refused: too long');
  });

  it("answers the host's closed codes: a secret, a picture that is not an image, a missing screenshot", async () => {
    const secret = docRun();
    const withKey = { ...profile(null), blocks: [{ type: 'paragraph' as const, text: 'key sk-abcdefghijklmnop' }] };
    expect(await call(secret, documentCreate, withKey)).toBe(FILE_ERROR_SENTENCES.DOCUMENT_HAS_SECRET);
    expect(secret.fileStore.files).toEqual([]);
    expect(JSON.stringify(secret.store.rows())).not.toContain('abcdefghijklmnop');
    expect(rowOf(secret).summary).toBe('failed (DOCUMENT_HAS_SECRET)');

    const pdf = docRun();
    const f = pdf.fileStore.put({ name: 'cv.pdf' });
    expect(await call(pdf, documentCreate, { ...profile(f.handle), blocks: [{ type: 'divider' as const }] })).toBe(FILE_ERROR_SENTENCES.IMAGE_NOT_SUPPORTED);

    const shot = docRun();
    expect(await call(shot, documentCreate, profile(null))).toBe(FILE_ERROR_SENTENCES.SCREENSHOT_NOT_FOUND);
    expect(spanAttrs(shot)).toEqual([{ 'hexactra.files.outcome': 'screenshot_not_found' }]);
  });

  it('Stop or Pause before the call writes nothing; Stop while it writes is recorded as stopped', async () => {
    const before = docRun();
    before.documents.screenshots.add(4);
    before.stop.requested = true;
    expect(await call(before, documentCreate, profile(null))).toBe(STOPPED_TEXT);
    expect(before.documents.calls).toEqual([]);

    const paused = docRun();
    paused.stop.pauseRequested = true;
    expect(await call(paused, documentCreate, profile(null))).not.toContain(DOCUMENT_CREATED);
    expect(paused.documents.calls).toEqual([]);

    const during = docRun();
    during.documents.screenshots.add(4);
    during.documents.latencyMs = 10_000;
    const pending = call(during, documentCreate, profile(null));
    await tick();
    during.stop.stop();
    expect(await pending).toBe(STOPPED_TEXT);
    expect(during.ctx.state.stop).toBe('cancel');
    expect(rowOf(during)).toMatchObject({ ok: false, summary: 'Stopped by the owner while this was running.' });
    expect(during.fileStore.files).toEqual([]);
  });
});
