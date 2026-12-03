// The host's binding of `file_view` (E58.18, #1247), without a database: the viewer port over a store in memory and the REAL renderer (its
// thread, PDFium in WebAssembly, the image decoders) on real files: a 3-page bill encrypted with an empty user password and written with CID
// fonts, a scan with no text layer, images. Then the tool through `executeTool` and the next round's input as the host assembles it: the
// pages are image parts of the next model input, and nothing of them is kept in a step or the run's memory.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { GatePipeline, NO_OBSERVATION } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';
import { FILE_ERROR_SENTENCES, fileView, isFileToolError, withViewedPages, type FileViewRange, type ViewedPage } from '@marinoscar/hexactra-files-agent';
import { fakeFilesRun, type FakeFilesRun } from '@marinoscar/hexactra-files-agent/testing';
import * as jpeg from 'jpeg-js';

import { AgentFileError } from '../src/agent-files/agent-files.errors';
import type { AgentFileMeta, FileOwner } from '../src/agent-files/agent-files.service';
import { FILES_SETTINGS_DEFAULTS, filesSettingsSchema, readFilesSettings, type FilesSettings } from '../src/agent-files/agent-files.settings';
import { viewFile } from '../src/agent-files/extract/file-view';
import { encodeJpeg, imageSize, shrink } from '../src/agent-files/extract/view';
import type { ViewDebug } from '../src/agent-files/extract/view-types';
import { SNIFF_BYTES, sniffFileType } from '../src/agent-files/file-type';
import { bindFiles } from '../src/runner/host/files-port';
import { viewerPort, viewLimits } from '../src/runner/host/files/viewer-port';
import { assembleRunInput } from '../src/runner/host/round-input';
import { maskSensitive } from '../src/tasks/mask';

jest.setTimeout(90_000);

interface PngImage {
  width: number;
  height: number;
  data: Buffer;
}
// pngjs has no types of its own: the little the tests use.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PNG } = require('pngjs') as { PNG: { new (o: { width: number; height: number }): PngImage; sync: { write(p: PngImage, o?: { filterType?: number }): Buffer } } };

const OWNER: FileOwner = { userId: 'user-1' };
const fixture = (name: string): Buffer => readFileSync(join(__dirname, 'fixtures', 'file-read', name));
const ALL: FileViewRange = { pageFrom: 1, pageTo: 10, images: true };
const signal = () => new AbortController().signal;

function memoryStore(settings: Partial<FilesSettings> = {}) {
  const files = new Map<string, { owner: FileOwner; name: string; bytes: Buffer }>();
  return {
    put(ref: string, name: string, bytes: Buffer, owner: FileOwner = OWNER) {
      files.set(ref, { owner, name, bytes });
    },
    store: {
      settings: async () => ({ ...FILES_SETTINGS_DEFAULTS, ...settings }),
      open: async (owner: FileOwner, ref: string) => {
        const file = files.get(ref);
        if (!file || file.owner.userId !== owner.userId || (file.owner.trialId ?? null) !== (owner.trialId ?? null)) throw new AgentFileError('FILE_NOT_FOUND');
        const sniffed = sniffFileType(file.bytes.subarray(0, SNIFF_BYTES), file.name);
        return { meta: { contentType: sniffed.contentType, size: file.bytes.length } as AgentFileMeta, stream: Readable.from([file.bytes]) };
      },
    },
  };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'none';
  } catch (e) {
    expect(isFileToolError(e)).toBe(true);
    return (e as { code: string }).code;
  }
}

/** The share of dark pixels of a JPEG: a rendered page with text has some; a blank render has none. */
function darkShare(base64: string): number {
  const img = jpeg.decode(Buffer.from(base64, 'base64'), { useTArray: true });
  let dark = 0;
  for (let i = 0; i < img.data.length; i += 4) if (img.data[i]! + img.data[i + 1]! + img.data[i + 2]! < 200) dark += 1;
  return dark / (img.width * img.height);
}

describe('the renderer, in its own thread', () => {
  it('renders a real bill: encrypted with an empty user password, CID fonts, three pages, each a readable JPEG with its text layer', async () => {
    const s = memoryStore();
    s.put('bill', 'ATTBill_8452_Nov2026.pdf', fixture('view-bill.pdf'));
    let debug: ViewDebug | null = null;
    const out = await viewFile({
      open: async () => {
        const { meta, stream } = await s.store.open(OWNER, 'bill');
        return { contentType: meta.contentType, size: meta.size, stream };
      },
      range: ALL,
      maxInputBytes: 50 * 1024 * 1024,
      signal: signal(),
      onDebug: (d) => (debug = d),
    });
    expect(out.kind).toBe('pdf');
    expect(out.total).toBe(3);
    expect(out.pages.map((p) => p.page)).toEqual([1, 2, 3]);
    for (const p of out.pages) {
      expect(p.image!.mime).toBe('image/jpeg');
      // US Letter at the readable size: the long edge is 1600 pixels.
      expect(Math.max(p.image!.width, p.image!.height)).toBe(1600);
      expect(p.image!.height).toBeGreaterThan(p.image!.width);
      expect(Buffer.from(p.image!.base64, 'base64').length).toBeLessThanOrEqual(4 * 1024 * 1024);
      expect(darkShare(p.image!.base64)).toBeGreaterThan(0.005);
    }
    expect(out.pages[0]!.text).toContain('Total amount due: $142.37');
    expect(out.pages[0]!.text).toContain('Due date: Dec 21, 2026');
    expect(out.pages[2]!.text).toContain('Page 3 of 3');
    // The thread refused nothing: PDFium was given its own bytes and asked for nothing outside the thread.
    expect(debug).toEqual({ blockedCalls: 0 });
  });

  it('renders the pages asked for; past the end there are none; without images only the text layer', async () => {
    const s = memoryStore();
    s.put('bill', 'bill.pdf', fixture('view-bill.pdf'));
    const port = viewerPort(s.store, OWNER);
    const two = await port.render('bill', { pageFrom: 2, pageTo: 3, images: true }, { signal: signal() });
    expect(two.pages.map((p) => p.page)).toEqual([2, 3]);
    expect((await port.render('bill', { pageFrom: 7, pageTo: 9, images: true }, { signal: signal() })).pages).toEqual([]);
    const text = await port.render('bill', { pageFrom: 1, pageTo: 1, images: false }, { signal: signal() });
    expect(text.pages).toEqual([{ page: 1, image: null, text: expect.stringContaining('Total amount due: $142.37') }]);
  });

  it('a scan has pictures and no text layer', async () => {
    const s = memoryStore();
    s.put('scan', 'water.pdf', fixture('view-scanned-bill.pdf'));
    const out = await viewerPort(s.store, OWNER).render('scan', ALL, { signal: signal() });
    expect(out.total).toBe(2);
    expect(out.pages.map((p) => [p.page, p.text])).toEqual([
      [1, null],
      [2, null],
    ]);
    expect(darkShare(out.pages[0]!.image!.base64)).toBeGreaterThan(0.005);
  });

  it('images: a small PNG or JPEG goes as it is; a large one is scaled down to a JPEG; a GIF is its first frame', async () => {
    const s = memoryStore();
    s.put('png', 'receipt.png', fixture('receipt.png'));
    s.put('jpg', 'receipt.jpg', fixture('receipt.jpg'));
    const big = new PNG({ width: 3200, height: 1800 });
    big.data.fill(255);
    for (let x = 0; x < 3200; x++) for (let y = 800; y < 1000; y++) big.data.fill(0, (y * 3200 + x) * 4, (y * 3200 + x) * 4 + 3);
    // One filter for every row (#1313): pngjs's default tries all five per row in JavaScript, which inside Jest's sandbox took ~30 s for
    // these 5.8 million pixels and ran the test past its timeout on a busy CI runner. The renderer decodes any filter alike.
    s.put('big', 'panorama.png', PNG.sync.write(big, { filterType: 0 }));
    const port = viewerPort(s.store, OWNER);
    const png = await port.render('png', ALL, { signal: signal() });
    expect(png).toEqual({ kind: 'image', total: 1, pages: [{ page: 1, text: null, image: { mime: 'image/png', base64: fixture('receipt.png').toString('base64'), width: 600, height: 400 } }] });
    const jpg = await port.render('jpg', ALL, { signal: signal() });
    expect(jpg.pages[0]!.image).toMatchObject({ mime: 'image/jpeg', width: 600, height: 400 });
    const scaled = await port.render('big', ALL, { signal: signal() });
    expect(scaled.pages[0]!.image).toMatchObject({ mime: 'image/jpeg', width: 1600, height: 900 });
    // The dark band is still there, in the middle, after scaling.
    const img = jpeg.decode(Buffer.from(scaled.pages[0]!.image!.base64, 'base64'), { useTArray: true });
    expect(img.data[(450 * 1600 + 800) * 4]!).toBeLessThan(40);
    expect(img.data[(100 * 1600 + 800) * 4]!).toBeGreaterThan(215);
    // A GIF (two frames): the first one, as a JPEG.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { GifWriter } = require('omggif') as { GifWriter: new (b: Buffer, w: number, h: number, o: object) => { addFrame(x: number, y: number, w: number, h: number, px: number[], o: object): void; end(): number } };
    const buf = Buffer.alloc(4096);
    const gw = new GifWriter(buf, 4, 4, { palette: [0x000000, 0xffffff], loop: 0 });
    gw.addFrame(0, 0, 4, 4, new Array(16).fill(0), {});
    gw.addFrame(0, 0, 4, 4, new Array(16).fill(1), {});
    s.put('gif', 'anim.gif', buf.subarray(0, gw.end()));
    const gif = await port.render('gif', ALL, { signal: signal() });
    expect(gif.pages[0]!.image).toMatchObject({ mime: 'image/jpeg', width: 4, height: 4 });
    expect(jpeg.decode(Buffer.from(gif.pages[0]!.image!.base64, 'base64'), { useTArray: true }).data[0]!).toBeLessThan(40);
    // An image has one page; a model with no vision gets no picture.
    expect((await port.render('png', { pageFrom: 2, pageTo: 2, images: true }, { signal: signal() })).pages).toEqual([]);
    expect((await port.render('png', { pageFrom: 1, pageTo: 1, images: false }, { signal: signal() })).pages).toEqual([{ page: 1, image: null, text: null }]);
  });

  it('every failure is a closed code', async () => {
    const s = memoryStore({ fileReadMaxMb: 1 });
    s.put('csv', 'a.csv', Buffer.from('a,b\n1,2\n'));
    s.put('locked', 'locked.pdf', fixture('encrypted.pdf'));
    s.put('broken', 'broken.pdf', Buffer.from('%PDF-1.7\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF'));
    s.put('huge', 'huge.pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(1024 * 1024 + 10, 32)]));
    s.put('bomb', 'bomb.png', (() => {
      const p = PNG.sync.write(new PNG({ width: 2, height: 2 }));
      // The header says 20,000 x 20,000 pixels: refused before a byte is decoded.
      p.writeUInt32BE(20_000, 16);
      p.writeUInt32BE(20_000, 20);
      return p;
    })());
    s.put('other', 'x.pdf', fixture('view-bill.pdf'), { userId: 'user-2' });
    const port = viewerPort(s.store, OWNER);
    expect(await codeOf(port.render('csv', ALL, { signal: signal() }))).toBe('NOT_VIEWABLE');
    expect(await codeOf(port.render('locked', ALL, { signal: signal() }))).toBe('PASSWORD_PROTECTED');
    expect(await codeOf(port.render('broken', ALL, { signal: signal() }))).toBe('VIEW_FAILED');
    expect(await codeOf(port.render('huge', ALL, { signal: signal() }))).toBe('TOO_LARGE_TO_VIEW');
    expect(await codeOf(port.render('bomb', ALL, { signal: signal() }))).toBe('TOO_LARGE_TO_VIEW');
    expect(await codeOf(port.render('other', ALL, { signal: signal() }))).toBe('FILE_NOT_FOUND');
    const stopped = new AbortController();
    stopped.abort();
    expect(await codeOf(port.render('locked', ALL, { signal: stopped.signal }))).toBe('ABORTED');
    for (const code of ['NOT_VIEWABLE', 'TOO_LARGE_TO_VIEW', 'VIEW_FAILED', 'VIEW_LIMIT_REACHED'] as const) expect(FILE_ERROR_SENTENCES[code]).toBeTruthy();
  });

  it('the image helpers: header sizes, scaling never up, a JPEG within the byte limit', () => {
    expect(imageSize('png', fixture('receipt.png'))).toEqual({ width: 600, height: 400 });
    expect(imageSize('jpeg', fixture('receipt.jpg'))).toEqual({ width: 600, height: 400 });
    expect(imageSize('jpeg', Buffer.from('not a jpeg'))).toBeNull();
    const vp8x = Buffer.alloc(30);
    vp8x.write('RIFF', 0, 'latin1');
    vp8x.write('WEBPVP8X', 8, 'latin1');
    vp8x.writeUIntLE(1999, 24, 3);
    vp8x.writeUIntLE(999, 27, 3);
    expect(imageSize('webp', vp8x)).toEqual({ width: 2000, height: 1000 });
    const small = { width: 10, height: 5, data: new Uint8Array(200).fill(255) };
    expect(shrink(small, 1600)).toBe(small);
    const noisy = { width: 800, height: 800, data: new Uint8Array(800 * 800 * 4).map(() => Math.floor(Math.random() * 256)) };
    const out = encodeJpeg(noisy, 60_000);
    expect(Buffer.from(out.base64, 'base64').length).toBeLessThanOrEqual(60_000);
  });
});

describe('the view settings and the binding', () => {
  it('files.viewPagesPerRun: default 20, 1 to 500; the limits come from it, 10 a call', async () => {
    expect(FILES_SETTINGS_DEFAULTS.viewPagesPerRun).toBe(20);
    const ok = (v: Record<string, unknown>) => filesSettingsSchema.partial().safeParse(v).success;
    expect([ok({ viewPagesPerRun: 1 }), ok({ viewPagesPerRun: 500 }), ok({ viewPagesPerRun: 0 }), ok({ viewPagesPerRun: 501 }), ok({ viewPagesPerRun: 2.5 })]).toEqual([true, true, false, false, false]);
    expect(readFilesSettings({ viewPagesPerRun: 'all' }).viewPagesPerRun).toBe(20);
    expect(await viewLimits(memoryStore().store)).toEqual({ callPages: 10, runPages: 20 });
    expect(await viewLimits(memoryStore({ viewPagesPerRun: 3 }).store)).toEqual({ callPages: 10, runPages: 3 });
  });

  it('is bound with the store: file_view is offered whenever the file tools are, also without a browser', () => {
    const s = memoryStore();
    const bound = bindFiles({ agentFiles: s.store as never, fabric: {} as never, log: { warn: jest.fn() } as never }, { userId: 'user-1', runId: 'run-1', chatId: null, owner: OWNER, sites: null, files: { on: true }, browser: null })!;
    expect(bound.viewer).toBeDefined();
  });
});

describe('file_view over the real renderer, as a run calls it, to the next model input', () => {
  function hostRun(settings: Partial<FilesSettings> = {}): FakeFilesRun {
    const run = fakeFilesRun({ mask: (text) => maskSensitive(text).text });
    run.files.viewer = viewerPort(
      {
        settings: async () => ({ ...FILES_SETTINGS_DEFAULTS, ...settings }),
        open: async (_owner, ref) => {
          const f = run.fileStore.files.find((x) => x.id === ref || x.handle === ref);
          if (!f) throw new AgentFileError('FILE_NOT_FOUND');
          return { meta: { contentType: sniffFileType(f.bytes.subarray(0, SNIFF_BYTES), f.name).contentType, size: f.bytes.length } as AgentFileMeta, stream: Readable.from([f.bytes]) };
        },
      },
      OWNER,
    );
    return run;
  }
  const call = (run: FakeFilesRun, args: Record<string, unknown>): Promise<string> => executeTool(run.ctx, fileView as never, { page_from: null, page_to: null, ...args }, new GatePipeline(run.gates as never) as never);

  it('the bill: the tool ends the turn, and the next round input carries its three pages as images, after the text, before the status', async () => {
    const run = hostRun();
    const f = run.fileStore.put({ name: 'ATTBill_8452_Nov2026.pdf', content: fixture('view-bill.pdf'), contentType: 'application/pdf' });
    const text = await call(run, { file: f.handle });
    expect(text).toContain('Total amount due: $142.37');
    expect(text).toContain('The 3 pages are attached to your next turn as images');
    expect(run.ctx.state.stop).toBe('look');
    const observation = await withViewedPages(run.ctx, NO_OBSERVATION);
    expect(observation.images).toHaveLength(3);
    const input = assembleRunInput('Goal: what is due on my bill?', observation, 'Steps used: 1.') as { type: string; role: string; content: { type: string; text?: string; url?: string; detail?: string }[] }[];
    expect(input).toHaveLength(1);
    expect(input[0]).toMatchObject({ type: 'message', role: 'user' });
    const content = input[0]!.content;
    expect(content[0]).toEqual({ type: 'text', text: 'Goal: what is due on my bill?' });
    const images = content.filter((c) => c.type === 'image');
    expect(images).toHaveLength(3);
    for (const img of images) {
      expect(img.url!.startsWith('data:image/jpeg;base64,')).toBe(true);
      expect(img.detail).toBe('high');
    }
    expect(content.at(-1)).toEqual({ type: 'text', text: 'Steps used: 1.' });
    // Nothing of the pages is kept: not in a step, not in the memory, not in a span.
    const kept = JSON.stringify([run.store.rows(), run.ctx.memory, run.telemetry.calls]);
    for (const s of ['142.37', images[0]!.url!.slice(30, 90)]) expect(kept).not.toContain(s);
    expect(run.store.rows()[0]).toMatchObject({ action: 'file_view', ok: true, args: { handle: f.handle, kind: 'pdf', pages: { from: 1, to: 3, total: 3 }, images: 3 } });
    // Without pages due, the round is exactly the browser toolset's.
    expect(assembleRunInput('Goal', NO_OBSERVATION, 'Steps used: 1.')).toBe('Goal\n\nSteps used: 1.');
  });

  it('the per-run cap from the settings holds across calls', async () => {
    const run = hostRun({ viewPagesPerRun: 4 });
    const f = run.fileStore.put({ name: 'bill.pdf', content: fixture('view-bill.pdf'), contentType: 'application/pdf' });
    await call(run, { file: f.handle });
    await withViewedPages(run.ctx, NO_OBSERVATION);
    const second = await call(run, { file: f.handle, page_from: 1, page_to: 3 });
    expect(second).toContain('Only 1 page was shown');
    expect(await call(run, { file: f.handle, page_from: 2 })).toBe(FILE_ERROR_SENTENCES.VIEW_LIMIT_REACHED);
    expect((run.ctx.memory as { fileViews?: { pages: number } }).fileViews!.pages).toBe(4);
  });

  it('a model that takes no images reads the text layer of the bill, and no picture is made', async () => {
    const run = hostRun();
    run.ctx.ports.policy.routing.hasVision = () => false;
    const f = run.fileStore.put({ name: 'bill.pdf', content: fixture('view-bill.pdf'), contentType: 'application/pdf' });
    const text = await call(run, { file: f.handle, page_to: 1 });
    expect(text).toContain('Total amount due: $142.37');
    expect(text).toContain('This model does not take images');
    expect((await withViewedPages(run.ctx, NO_OBSERVATION)).images).toEqual([]);
  });

  it('pages are typed apart from screenshots', () => {
    const page: ViewedPage = { kind: 'file_page', handle: 'file_0123456789', name: 'n', fileKind: 'image', page: 1, total: 1, image: { mime: 'image/png', base64: 'AA', width: 1, height: 1 } };
    const screen = { screen: 'page', dataUrl: 'data:image/jpeg;base64,BB', width: 1, height: 1, url: 'https://x.test/', title: 'X', marks: [] };
    const input = assembleRunInput('Goal', { images: [screen, page], page: null, url: 'https://x.test/' }, 'Steps used: 1.') as { content: { type: string; url?: string }[] }[];
    expect(input[0]!.content.filter((c) => c.type === 'image').map((c) => c.url)).toEqual(['data:image/jpeg;base64,BB', 'data:image/png;base64,AA']);
  });
});
