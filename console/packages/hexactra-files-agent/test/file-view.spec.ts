// file_view alone, against the fake viewer (E58.18, #1247): through `executeTool`, then the next round's input as the host assembles it
// (`withViewedPages` and `withFilePageParts`). No renderer, no storage, no loop: the host's renderer has its own tests.
import { STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { FILE_ERROR_SENTENCES } from '../src/errors';
import { FAKE_PAGE_PNG, FakeFileViewer, fakeFilesRun, type FakeFilesRun } from '../src/testing';
import { FILE_PAGES_CLOSE, FILE_PAGES_OPEN, FILE_VIEW_SENTENCES, fileView } from '../src/tools/file-view';
import { FILE_READ_SENTENCES, fileRead } from '../src/tools/file-read';
import { VIEW_INPUT_SENTENCES, filePageParts, takeViewedPages, withFilePageParts, withViewedPages, type ViewedPage } from '../src/view';
import { call, spanAttrs } from './support';

const SECRET = 'sk-abcdefghijklmnop';
const ALL = { page_from: null, page_to: null };

/** A run with the fake viewer bound; `vision` is what the tier's model says about images (null: unknown, as most routings). */
function viewRun(opts: { vision?: boolean | null } = {}): FakeFilesRun & { viewer: FakeFileViewer } {
  const run = fakeFilesRun();
  const viewer = new FakeFileViewer(run.fileStore);
  run.files.viewer = viewer;
  if (opts.vision !== undefined) run.ctx.ports.policy.routing.hasVision = () => opts.vision ?? null;
  return Object.assign(run, { viewer });
}

const bill = (run: FakeFilesRun & { viewer: FakeFileViewer }, pages: (string | null)[]) => {
  const f = run.fileStore.put({ name: 'ATTBill_8452_Nov2026.pdf', originDomain: 'att.example.test' });
  run.viewer.set(f.handle, { pages });
  return f;
};

function parts(text: string): { payload: Record<string, unknown>; notes: string[] } {
  const lines = text.split('\n');
  expect(lines[0]).toBe(FILE_PAGES_OPEN);
  expect(lines[2]).toBe(FILE_PAGES_CLOSE);
  return { payload: JSON.parse(lines[1]!) as Record<string, unknown>, notes: lines.slice(3) };
}

const memoryOf = (run: FakeFilesRun) => (run.ctx.memory as { fileViews?: { pages: number; due: unknown } }).fileViews;

describe('file_view', () => {
  it('shows the pages in the next turn: the turn ends, the text layer comes now, and nothing of the pages is kept in a step or the memory', async () => {
    const run = viewRun();
    const f = bill(run, ['Total amount due: $142.37', 'Line 1: Wireless 31.85', 'Page 3']);
    const text = await call(run, fileView, { file: f.handle, ...ALL });
    const { payload, notes } = parts(text);
    expect(payload).toEqual({
      file: f.handle,
      name: 'ATTBill_8452_Nov2026.pdf',
      type: 'PDF',
      pages: '1 to 3 of 3',
      images: 3,
      text: [
        { page: 1, text: 'Total amount due: $142.37' },
        { page: 2, text: 'Line 1: Wireless 31.85' },
        { page: 3, text: 'Page 3' },
      ],
    });
    expect(notes).toEqual([FILE_VIEW_SENTENCES.shown(3)]);
    // The first five pages by default; the pictures only for a model that may take them.
    expect(run.viewer.calls).toEqual([{ file: f.id, range: { pageFrom: 1, pageTo: 5, images: true } }]);
    expect(run.ctx.state.stop).toBe('look');
    const [row] = run.store.rows();
    expect(row).toMatchObject({
      kind: 'action',
      action: 'file_view',
      ok: true,
      summary: '"ATTBill_8452_Nov2026.pdf" (PDF, pages 1 to 3 of 3): 3 images (207 B) for the next turn',
      args: { handle: f.handle, name: 'ATTBill_8452_Nov2026.pdf', page_from: null, page_to: null, kind: 'pdf', pages: { from: 1, to: 3, total: 3 }, images: 3, chars: 53 },
    });
    expect(row!.args).not.toHaveProperty('files');
    expect(row!.args).not.toHaveProperty('file');
    const stored = JSON.stringify(run.store.rows()) + JSON.stringify(run.ctx.memory);
    for (const s of ['142.37', 'Wireless', FAKE_PAGE_PNG]) expect(stored).not.toContain(s);
    expect(memoryOf(run)).toEqual({ pages: 3, due: { handle: f.handle, name: 'ATTBill_8452_Nov2026.pdf', from: 1, to: 3, total: 3 } });
    expect(spanAttrs(run)).toEqual([{ 'hexactra.files.outcome': 'ok', 'hexactra.files.count': 3, 'hexactra.files.size_bucket': 'empty' }]);
  });

  it('the next round carries the pages as image parts after the screenshots, each named, before the status; once', async () => {
    const run = viewRun();
    const f = bill(run, ['Total amount due: $142.37', null]);
    await call(run, fileView, { file: f.handle, ...ALL });
    const screen = { screen: 'page', dataUrl: 'data:image/jpeg;base64,AAAA' };
    const obs = await withViewedPages(run.ctx, { images: [screen], page: null, url: 'https://att.example.test/bills' });
    expect(obs.images).toHaveLength(3);
    expect(obs.images[0]).toBe(screen);
    const pages = obs.images.slice(1) as ViewedPage[];
    expect(pages.map((p) => [p.kind, p.handle, p.page, p.total])).toEqual([
      ['file_page', f.handle, 1, 2],
      ['file_page', f.handle, 2, 2],
    ]);
    // A browser round's message: the text, the screenshot, then the tail (what the screen shows and the status).
    const base = [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'Goal' }, { type: 'image', url: screen.dataUrl, detail: 'high' }, { type: 'text', text: 'Steps used: 2.' }] }];
    const input = withFilePageParts(base, 'Goal', 'Steps used: 2.', pages) as { content: { type: string; text?: string; url?: string }[] }[];
    expect(input[0]!.content.map((c) => c.type)).toEqual(['text', 'image', 'text', 'text', 'image', 'text', 'image', 'text', 'text']);
    expect(input[0]!.content[2]!.text).toBe(VIEW_INPUT_SENTENCES.intro(f.handle, 'ATTBill_8452_Nov2026.pdf', 1, 2, 2));
    expect(input[0]!.content[3]!.text).toBe('Page 1 of 2:');
    expect(input[0]!.content[4]!.url).toBe(`data:image/png;base64,${FAKE_PAGE_PNG}`);
    expect(input[0]!.content[7]!.text).toBe(VIEW_INPUT_SENTENCES.end);
    expect(input[0]!.content[8]!.text).toBe('Steps used: 2.');
    // A round without a browser: the text alone becomes a message with the pages.
    const plain = withFilePageParts('Goal\n\nSteps used: 2.', 'Goal', 'Steps used: 2.', pages) as { content: { type: string; text?: string }[] }[];
    expect(plain[0]!.content.map((c) => c.type)).toEqual(['text', 'text', 'text', 'image', 'text', 'image', 'text', 'text']);
    expect(plain[0]!.content[0]!.text).toBe('Goal');
    expect(plain[0]!.content.at(-1)!.text).toBe('Steps used: 2.');
    // Shown once: the round after has none, and no render was asked again.
    expect(await takeViewedPages(run.ctx)).toEqual([]);
    expect(run.viewer.calls).toHaveLength(1);
    expect(withFilePageParts('x', 'x', '', [])).toBe('x');
  });

  it('a job that took the run over renders the due pages again, without counting them again', async () => {
    const run = viewRun();
    const f = bill(run, ['a', 'b', 'c']);
    await call(run, fileView, { file: f.handle, page_from: 2, page_to: 3 });
    // The next job: a new files binding, the same (saved) memory.
    const next = viewRun();
    next.fileStore.files = run.fileStore.files;
    next.viewer.views = run.viewer.views;
    next.ctx.memory = JSON.parse(JSON.stringify(run.ctx.memory));
    const pages = await takeViewedPages(next.ctx);
    expect(pages.map((p) => p.page)).toEqual([2, 3]);
    expect(next.viewer.calls).toEqual([{ file: f.handle, range: { pageFrom: 2, pageTo: 3, images: true } }]);
    expect(memoryOf(next)).toEqual({ pages: 2, due: null });
  });

  it('a model that takes no images gets the text layer only, is told so, and the turn does not end', async () => {
    const run = viewRun({ vision: false });
    const f = bill(run, ['Total amount due: $142.37']);
    const text = await call(run, fileView, { file: f.handle, ...ALL });
    const { payload, notes } = parts(text);
    expect(payload).toMatchObject({ images: 0, text: [{ page: 1, text: 'Total amount due: $142.37' }] });
    expect(notes).toEqual([FILE_VIEW_SENTENCES.noVision]);
    expect(run.viewer.calls[0]!.range.images).toBe(false);
    expect(run.ctx.state.stop).toBeNull();
    expect(memoryOf(run)!.due).toBeNull();
    expect(run.store.rows()[0]).toMatchObject({ summary: '"ATTBill_8452_Nov2026.pdf" (PDF, page 1 of 1): text layer only' });
    // A scan to such a model: nothing to read, and it says so.
    const scan = bill(run, [null]);
    expect(await call(run, fileView, { file: scan.handle, ...ALL })).toBe(FILE_VIEW_SENTENCES.noTextNoVision);
    // Screenshots turned off for this run (a model that refused an image) count the same.
    const off = viewRun();
    off.ctx.memory.visionOff = true;
    const g = bill(off, ['x']);
    await call(off, fileView, { file: g.handle, ...ALL });
    expect(off.viewer.calls[0]!.range.images).toBe(false);
  });

  it('the vision turned off before the next round: the pages are dropped, and the log says why', async () => {
    const run = viewRun();
    const f = bill(run, ['x']);
    await call(run, fileView, { file: f.handle, ...ALL });
    run.ctx.memory.visionOff = true;
    expect(await takeViewedPages(run.ctx)).toEqual([]);
    expect(run.ctx.memory.log.at(-1)).toBe(VIEW_INPUT_SENTENCES.noVision(f.handle));
  });

  it('an image is one page; a scan has no text layer and the note says what the images hold', async () => {
    const run = viewRun();
    const img = run.fileStore.put({ name: 'receipt.jpg', contentType: 'image/jpeg', content: 'jpeg' });
    const { payload, notes } = parts(await call(run, fileView, { file: img.handle, ...ALL }));
    expect(payload).toEqual({ file: img.handle, name: 'receipt.jpg', type: 'image', pages: '1 to 1 of 1', images: 1 });
    expect(notes).toEqual([FILE_VIEW_SENTENCES.shown(1), FILE_VIEW_SENTENCES.noText]);
  });

  it('masks the sensitive patterns in the text layer and the name', async () => {
    const run = viewRun();
    const f = run.fileStore.put({ name: `keys ${SECRET}.pdf` });
    run.viewer.set(f.handle, { pages: [`API key ${SECRET}`] });
    const text = await call(run, fileView, { file: f.handle, ...ALL });
    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(run.store.rows())).not.toContain(SECRET);
    expect(JSON.stringify(run.ctx.memory)).not.toContain(SECRET);
  });

  it('caps: at most 10 pages a call, 20 a run (the port says), and then VIEW_LIMIT_REACHED', async () => {
    const run = viewRun();
    const f = bill(run, Array.from({ length: 40 }, (_, i) => `page ${i + 1}`));
    let r = parts(await call(run, fileView, { file: f.handle, page_from: 1, page_to: 40 }));
    expect(run.viewer.calls.at(-1)!.range).toEqual({ pageFrom: 1, pageTo: 10, images: true });
    expect(r.payload.pages).toBe('1 to 10 of 40');
    expect(r.notes).toEqual([FILE_VIEW_SENTENCES.shown(10), FILE_VIEW_SENTENCES.more(11, 40)]);
    run.viewer.viewLimits = { callPages: 10, runPages: 14 };
    r = parts(await call(run, fileView, { file: f.handle, page_from: 11, page_to: 20 }));
    expect(run.viewer.calls.at(-1)!.range).toEqual({ pageFrom: 11, pageTo: 14, images: true });
    expect(r.notes).toEqual([FILE_VIEW_SENTENCES.shown(4), FILE_VIEW_SENTENCES.capCut(4)]);
    expect(memoryOf(run)!.pages).toBe(14);
    const calls = run.viewer.calls.length;
    expect(await call(run, fileView, { file: f.handle, page_from: 15, page_to: null })).toBe(FILE_ERROR_SENTENCES.VIEW_LIMIT_REACHED);
    expect(run.viewer.calls).toHaveLength(calls);
    expect(run.store.rows().at(-1)).toMatchObject({ ok: false, summary: 'failed (VIEW_LIMIT_REACHED)' });
    // A port that answers more than was asked is cut to the range.
    const other = viewRun();
    const g = bill(other, ['1', '2', '3']);
    other.viewer.render = async () => ({ kind: 'pdf', total: 3, pages: [1, 2, 3].map((page) => ({ page, image: null, text: `p${page}` })) });
    const out = parts(await call(other, fileView, { file: g.handle, page_from: 2, page_to: 2 }));
    expect(out.payload.pages).toBe('2 to 2 of 3');
  });

  it('a page past the end is refused with the count; page_to before page_from is refused before anything is asked', async () => {
    const run = viewRun();
    const f = bill(run, ['a', 'b']);
    expect(await call(run, fileView, { file: f.handle, page_from: 5, page_to: null })).toBe(FILE_VIEW_SENTENCES.noSuchPage(2));
    expect(memoryOf(run)!.pages).toBe(0);
    expect(await call(run, fileView, { file: f.handle, page_from: 3, page_to: 2 })).toBe(FILE_VIEW_SENTENCES.pageOrder);
    expect(await call(run, fileView, { file: 'report.pdf', ...ALL })).toContain('That is not a file handle');
    expect(run.viewer.calls).toHaveLength(1);
  });

  it('answers a closed sentence for each failure; an unviewable type names it', async () => {
    const run = viewRun();
    const doc = run.fileStore.put({ name: 'notes.csv', contentType: 'text/csv', content: 'a,b' });
    expect(await call(run, fileView, { file: doc.handle, ...ALL })).toBe(`${FILE_ERROR_SENTENCES.NOT_VIEWABLE} This file is: CSV.`);
    const locked = bill(run, ['x']);
    run.viewer.set(locked.handle, { fail: 'PASSWORD_PROTECTED' });
    expect(await call(run, fileView, { file: locked.handle, ...ALL })).toBe(FILE_ERROR_SENTENCES.PASSWORD_PROTECTED);
    run.viewer.failNext('TOO_LARGE_TO_VIEW');
    expect(await call(run, fileView, { file: locked.handle, ...ALL })).toBe(FILE_ERROR_SENTENCES.TOO_LARGE_TO_VIEW);
    expect(run.store.rows().map((r) => r.summary)).toEqual(['failed (NOT_VIEWABLE)', 'failed (PASSWORD_PROTECTED)', 'failed (TOO_LARGE_TO_VIEW)']);
    expect(memoryOf(run)!.pages).toBe(0);
  });

  it("the owner's Stop comes first: nothing is rendered; a spent budget renders nothing either", async () => {
    const run = viewRun();
    const f = bill(run, ['x']);
    run.stop.stop();
    expect(await call(run, fileView, { file: f.handle, ...ALL })).toBe(STOPPED_TEXT);
    expect(run.viewer.calls).toEqual([]);
    const spent = viewRun();
    const g = bill(spent, ['x']);
    spent.ctx.budgetStop = () => 'Budget reached: the input tokens of this run are spent.';
    expect(await call(spent, fileView, { file: g.handle, ...ALL })).toBe('Budget reached: the input tokens of this run are spent.');
    expect(spent.viewer.calls).toEqual([]);
  });

  it('is offered only with a viewer; file_read points to it when a file has no text or cannot be parsed, and for an image', async () => {
    const without = fakeFilesRun();
    expect(fileView.available!(without.ctx)).toBe(false);
    const run = viewRun();
    expect(fileView.available!(run.ctx)).toBe(true);
    const scan = run.fileStore.put({ name: 'scan.pdf' });
    run.reader.set(scan.handle, { fail: 'NO_TEXT' });
    const read = await call(run, fileRead, { file: scan.handle, page_from: null, page_to: null, sheet: null, max_rows: null, offset: null });
    expect(read).toBe(`${FILE_ERROR_SENTENCES.NO_TEXT} ${FILE_READ_SENTENCES.viewInstead}`);
    const photo = run.fileStore.put({ name: 'photo.png', contentType: 'image/png' });
    run.reader.set(photo.handle, { fail: 'UNSUPPORTED_TYPE' });
    expect(await call(run, fileRead, { file: photo.handle, page_from: null, page_to: null, sheet: null, max_rows: null, offset: null })).toContain(FILE_READ_SENTENCES.viewInstead);
    // Without a viewer, file_read answers as before.
    without.fileStore.put({ name: 'scan.pdf' });
    const s2 = without.fileStore.files[0]!;
    without.reader.set(s2.handle, { fail: 'NO_TEXT' });
    expect(await call(without, fileRead, { file: s2.handle, page_from: null, page_to: null, sheet: null, max_rows: null, offset: null })).toBe(FILE_ERROR_SENTENCES.NO_TEXT);
  });

  it('filePageParts names each file once, in order', () => {
    const img = { mime: 'image/png' as const, base64: 'AA', width: 1, height: 1 };
    const p = (handle: string, page: number): ViewedPage => ({ kind: 'file_page', handle, name: 'n', fileKind: 'pdf', page, total: 9, image: img });
    const out = filePageParts([p('file_aaaaaaaaaa', 1), p('file_aaaaaaaaaa', 2), p('file_bbbbbbbbbb', 4)]);
    expect(out.filter((x) => x.type === 'text' && x.text.startsWith('The ')).map((x) => (x as { text: string }).text.slice(0, 40))).toEqual(['The pages 1 to 2 of 9 of file_aaaaaaaaaa', 'The page 4 of 9 of file_bbbbbbbbbb ("n")']);
  });
});
