// save_page_pdf alone, against the fakes (E57.14, #1148): through `executeTool`. No browser, no loop.
import { STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { FILE_ERROR_SENTENCES, type FileToolErrorCode } from '../src/errors';
import { DOWNLOADS_OPEN, FILES_CLOSE } from '../src/results';
import { fakeFilesRun } from '../src/testing';
import { savePagePdf } from '../src/tools/save-page-pdf';
import { call, spanAttrs, tick } from './support';
import { saveRun } from './save-support';

describe('save_page_pdf', () => {
  it('stores the page as a PDF: a generated file of this job, named after the page, from the page\'s site', async () => {
    const run = saveRun();
    run.pageSave.page = { title: 'Invoice 4411', host: 'shop.example.test', content: '%PDF-1.7 invoice 4411' };
    const text = await call(run, savePagePdf, { landscape: null, background: null });
    const [f] = run.fileStore.files;
    expect(f).toMatchObject({ name: 'Invoice 4411.pdf', source: 'generated', runId: 'run-1', originDomain: 'shop.example.test' });
    expect(text.split('\n')).toEqual([DOWNLOADS_OPEN, `- Stored: ${f!.handle} "Invoice 4411.pdf" — PDF, 21 B, deleted in 24 h, from shop.example.test`, FILES_CLOSE]);
    // Portrait with backgrounds unless asked otherwise.
    expect(run.pageSave.calls).toEqual([{ method: 'printPdf', arg: { landscape: false, background: true } }]);
    const [row] = run.store.rows();
    expect(row).toMatchObject({ action: 'save_page_pdf', ok: true, summary: 'stored 1 file (21 B): "Invoice 4411.pdf"', args: { landscape: false, background: true, files: [{ handle: f!.handle, id: f!.id, name: 'Invoice 4411.pdf', size: 21 }] } });
    // The PDF's bytes are nowhere the model, a step or a span reads.
    expect(text).not.toContain('%PDF');
    expect(JSON.stringify(run.store.rows())).not.toContain('%PDF');
    expect(JSON.stringify(spanAttrs(run))).not.toContain('%PDF');
    expect(spanAttrs(run).at(-1)).toMatchObject({ 'hexactra.files.outcome': 'stored', 'hexactra.files.count': 1 });
  });

  it('passes landscape and background as asked', async () => {
    const run = saveRun();
    await call(run, savePagePdf, { landscape: true, background: false });
    expect(run.pageSave.calls[0]).toEqual({ method: 'printPdf', arg: { landscape: true, background: false } });
    expect(run.store.rows()[0]).toMatchObject({ args: { landscape: true, background: false } });
  });

  it('waits only for its own PDF, not for the other downloads of the job', async () => {
    const run = saveRun();
    run.downloads.start({ name: 'other.zip', content: 'other' });
    const text = await call(run, savePagePdf, { landscape: null, background: null });
    expect(text).toContain('"Page.pdf"');
    expect(text).not.toContain('other.zip');
    expect(run.downloads.downloads.map((d) => d.name)).toEqual(['other.zip']);
    expect(run.fileStore.files.map((f) => [f.name, f.source])).toEqual([['Page.pdf', 'generated']]);
  });

  it('masks a sensitive value in the page\'s title in the step, as any file name', async () => {
    const run = saveRun();
    run.pageSave.page = { title: 'Key sk-abcdefghijklmnop', host: null, content: 'x' };
    await call(run, savePagePdf, { landscape: null, background: null });
    expect(JSON.stringify(run.store.rows())).not.toContain('abcdefghijklmnop');
    expect(run.store.rows()[0]!.summary).toBe('stored 1 file (1 B): "Key [masked].pdf"');
  });

  const CODES: FileToolErrorCode[] = ['PDF_FAILED', 'SAVE_BUSY', 'NODE_OUTDATED', 'DOWNLOADS_UNAVAILABLE', 'NO_BROWSER', 'UNAVAILABLE'];
  it.each(CODES)('%s becomes its one fixed sentence and a failed step, and nothing is stored', async (code) => {
    const run = saveRun();
    run.pageSave.failNext('printPdf', code);
    expect(await call(run, savePagePdf, { landscape: null, background: null })).toBe(FILE_ERROR_SENTENCES[code]);
    const summary = code === 'NODE_OUTDATED' ? 'node_outdated: the machine that runs the browser needs an update (hexactra agent update)' : `failed (${code})`;
    expect(run.store.rows()).toMatchObject([{ action: 'save_page_pdf', ok: false, summary }]);
    expect(spanAttrs(run)).toEqual([{ 'hexactra.files.outcome': code.toLowerCase() }]);
    expect(run.fileStore.files).toEqual([]);
  });

  it('a page that cannot be printed is PDF_FAILED', async () => {
    const run = saveRun();
    run.pageSave.page = null;
    expect(await call(run, savePagePdf, { landscape: null, background: null })).toBe(FILE_ERROR_SENTENCES.PDF_FAILED);
  });

  it('Stop before the call prints nothing; Stop while it prints is recorded as stopped', async () => {
    const before = saveRun();
    before.stop.requested = true;
    expect(await call(before, savePagePdf, { landscape: null, background: null })).toBe(STOPPED_TEXT);
    expect(before.pageSave.calls).toEqual([]);

    const during = saveRun();
    during.pageSave.latencyMs = 10_000;
    const pending = call(during, savePagePdf, { landscape: null, background: null });
    await tick();
    during.stop.stop();
    expect(await pending).toBe(STOPPED_TEXT);
    expect(during.ctx.state.stop).toBe('cancel');
    expect(during.store.rows()).toMatchObject([{ ok: false, summary: 'Stopped by the owner while this was running.' }]);
    expect(during.fileStore.files).toEqual([]);
  });

  it('says in its description that nothing is hidden in the PDF and where it is kept', () => {
    expect(savePagePdf.description).toContain('Nothing in the PDF is hidden');
    expect(savePagePdf.description).toContain('kept only in agent storage');
    expect(savePagePdf.description).toContain('not a screenshot and not the report');
  });

  it('is offered only with the page-save port and a browser; it is not commit-class and has no gate', () => {
    expect(savePagePdf.available!(saveRun().ctx)).toBe(true);
    expect(savePagePdf.available!(fakeFilesRun().ctx)).toBe(false);
    const noBrowser = saveRun();
    noBrowser.ctx.ext.files!.downloads = null;
    expect(savePagePdf.available!(noBrowser.ctx)).toBe(false);
    expect(savePagePdf.commits).toBeUndefined();
    expect(savePagePdf.gated).toBeUndefined();
    expect(savePagePdf.parameters.safeParse({ landscape: null, background: null }).success).toBe(true);
    expect(savePagePdf.parameters.safeParse({}).success).toBe(false);
    expect(savePagePdf.parameters.safeParse({ landscape: 'yes', background: null }).success).toBe(false);
  });
});
