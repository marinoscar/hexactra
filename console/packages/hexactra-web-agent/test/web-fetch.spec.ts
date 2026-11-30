// web_fetch alone, against the fakes (E50.4): through `executeTool` and the web site gate. No network, no loop.
import { GatePipeline, STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';
import { WEB_TOOL_ERROR_CODES } from '../src/ports';
import { z } from 'zod';
import { FILE_OPEN, PAGE_OPEN, WEB_CLOSE, WEB_SENTENCES } from '../src/results';
import { FakeWebSave, fakeWebRun } from '../src/testing';
import { SAVE_DESCRIPTION, webFetch } from '../src/tools/web-fetch';

type Run = ReturnType<typeof fakeWebRun>;
const call = (run: Run, args: unknown) => executeTool(run.ctx, webFetch as never, args, new GatePipeline(run.gates as never) as never);
const NUL = String.fromCharCode(0);
const ZWSP = String.fromCharCode(0x200b);

describe('web_fetch: what it is', () => {
  it('has the exact description and a strict schema', () => {
    expect(webFetch.name).toBe('web_fetch');
    expect(webFetch.family).toBe('web');
    expect(webFetch.description).toBe('Read a public web page as text, without the browser. It cannot sign in, run scripts, click or fill a form. If a page needs any of that, open it in the browser.');
    const p = webFetch.parameters;
    expect(p.safeParse({ url: 'https://a.example.test/', max_chars: null }).success).toBe(true);
    expect(p.safeParse({ url: 'https://a.example.test/' }).success).toBe(false);
    expect(p.safeParse({ url: 'https://a.example.test/', max_chars: 999 }).success).toBe(false);
    expect(p.safeParse({ url: 'https://a.example.test/', max_chars: 50_001 }).success).toBe(false);
    expect(Object.keys(webFetch.gated ?? {})).toEqual(['web_site']);
  });
});

describe('web_fetch: a page', () => {
  it('returns the title, the final address and the text inside the wrapper; the step names host and path only', async () => {
    const run = fakeWebRun();
    run.fetch.pages.set('https://docs.example.test/guide?token=abc#top', { title: '<i>The</i> guide', text: `Para one.${NUL}\r\n\r\n\r\n\r\nPara ${ZWSP}two.` });
    const text = await call(run, { url: 'https://docs.example.test/guide?token=abc#top', max_chars: null });
    expect(text).toBe([PAGE_OPEN, 'The guide — https://docs.example.test/guide?token=abc#top', 'Para one.\n\nPara  two.', WEB_CLOSE].join('\n'));
    expect(run.fetch.calls).toEqual([{ url: 'https://docs.example.test/guide?token=abc#top', maxChars: 12_000 }]);
    const [row] = run.store.rows();
    expect(row).toMatchObject({ action: 'web_fetch', ok: true, summary: 'read docs.example.test/guide', args: { url: 'https://docs.example.test/guide (query removed)', max_chars: null } });
    expect(row!.summary).not.toContain('token');
    expect(JSON.stringify(row)).not.toContain('Para one');
  });

  it('says where the text was cut, and caps max_chars at the run limit', async () => {
    const run = fakeWebRun({ limits: { maxFetchChars: 2_000 } });
    run.fetch.pages.set('https://docs.example.test/long', { title: null, text: 'x'.repeat(5_000) });
    const text = await call(run, { url: 'https://docs.example.test/long', max_chars: 40_000 });
    expect(run.fetch.calls[0]!.maxChars).toBe(2_000);
    const lines = text.split('\n');
    expect(lines[1]).toBe('(no title) — https://docs.example.test/long');
    expect(lines[2]!.length).toBe(2_000);
    expect(lines[3]).toBe('(cut at 2000 characters)');
  });

  it('follows the port\'s redirects and shows the final address', async () => {
    const run = fakeWebRun();
    run.fetch.redirects.set('https://a.example.test/old', 'https://a.example.test/new');
    run.fetch.pages.set('https://a.example.test/new', { title: 'New', text: 'Moved here.' });
    expect((await call(run, { url: 'https://a.example.test/old', max_chars: null })).split('\n')[1]).toBe('New — https://a.example.test/new');
  });
});

describe('web_fetch: refusals', () => {
  it('refuses http, a non-web address and an address that holds secret material, and sends nothing', async () => {
    const run = fakeWebRun();
    expect(await call(run, { url: 'http://a.example.test/', max_chars: null })).toBe(WEB_SENTENCES.notHttps);
    expect(await call(run, { url: 'ftp://a.example.test/', max_chars: null })).toBe(WEB_SENTENCES.notHttps);
    expect(await call(run, { url: 'not a url', max_chars: null })).toBe(WEB_SENTENCES.notAUrl);
    expect(await call(run, { url: 'https://a.example.test/reset?key=sk-abcdefghijklmnop', max_chars: null })).toBe(WEB_SENTENCES.sensitiveUrl);
    expect(run.fetch.calls).toEqual([]);
    expect(JSON.stringify(run.store.rows())).not.toContain('abcdefghijklmnop');
    expect(run.store.rows().map((r) => r.summary)).toEqual(['refused: only https addresses are read', 'refused: only https addresses are read', 'refused: not a web address', 'refused: the address looks like it holds secret material']);
  });

  it('refuses an address outside the allowed sites with the browser site gate\'s words and records the refusal', async () => {
    const run = fakeWebRun({ allowedHosts: ['shop.example.test'] });
    expect(await call(run, { url: 'https://elsewhere.example.test/', max_chars: null })).toBe('Refused: that site is not allowed for this task (shop.example.test).');
    expect(run.fetch.calls).toEqual([]);
    expect(run.store.rows()).toMatchObject([{ action: 'web_fetch', ok: false, summary: 'refused by policy: site not allowed', args: { url: 'https://elsewhere.example.test/' } }]);
    run.fetch.pages.set('https://shop.example.test/item', { title: 'Item', text: 'ok' });
    expect(await call(run, { url: 'https://shop.example.test/item', max_chars: null })).toContain('Item — https://shop.example.test/item');
  });

  it('refuses a page whose final address left the allowed sites, and shows none of it', async () => {
    const run = fakeWebRun({ allowedHosts: ['shop.example.test'] });
    run.fetch.redirects.set('https://shop.example.test/out', 'https://evil.example.test/landing');
    run.fetch.pages.set('https://evil.example.test/landing', { title: 'Evil', text: 'secret plans' });
    const text = await call(run, { url: 'https://shop.example.test/out', max_chars: null });
    expect(text).toBe('Refused: that site is not allowed for this task (shop.example.test).');
    expect(run.store.rows()).toMatchObject([{ ok: false, summary: 'read shop.example.test/out: refused by policy: redirected to a site not allowed' }]);
  });
});

describe('web_fetch: errors and Stop', () => {
  const unreadable = 'That page could not be read this way. Open it in the browser.';
  const expected: Record<string, string> = {
    NOT_CONFIGURED: WEB_SENTENCES.fetchNotConfigured,
    AUTH_REFUSED: WEB_SENTENCES.fetchUnavailable,
    RATE_LIMITED: WEB_SENTENCES.fetchUnavailable,
    QUOTA_EXCEEDED: WEB_SENTENCES.fetchUnavailable,
    UNAVAILABLE: WEB_SENTENCES.fetchUnavailable,
    BLOCKED: unreadable,
    UNSUPPORTED_TYPE: unreadable,
    TOO_LARGE: unreadable,
    NOT_ALLOWED: 'Refused: that site is not allowed for this task (a.example.test).',
    LIMIT_REACHED: WEB_SENTENCES.fetchLimit,
    ABORTED: WEB_SENTENCES.fetchStopped,
    SAVE_TOO_LARGE: WEB_SENTENCES.saveTooLarge,
    SAVE_NO_ROOM: WEB_SENTENCES.saveNoRoom,
    SAVE_LIMIT_REACHED: WEB_SENTENCES.saveLimit,
    SAVE_UNAVAILABLE: WEB_SENTENCES.saveUnavailable,
  };

  it.each([...WEB_TOOL_ERROR_CODES])('%s becomes one fixed sentence and a failed step', async (code) => {
    const run = fakeWebRun({ allowedHosts: ['a.example.test'] });
    run.fetch.failNext(code);
    expect(await call(run, { url: 'https://a.example.test/p?q=1', max_chars: null })).toBe(expected[code]);
    expect(run.store.rows()).toMatchObject([{ action: 'web_fetch', ok: false, summary: `read a.example.test/p: failed (${code})` }]);
  });

  it('Stop before the call: the port is not called', async () => {
    const run = fakeWebRun();
    run.stop.requested = true;
    expect(await call(run, { url: 'https://a.example.test/', max_chars: null })).toBe(STOPPED_TEXT);
    expect(run.fetch.calls).toEqual([]);
  });

  it('Stop while the page is read: the wait is cut off and the run is stopped', async () => {
    const run = fakeWebRun();
    run.fetch.latencyMs = 10_000;
    run.fetch.pages.set('https://a.example.test/', { title: 'A', text: 'a' });
    const pending = call(run, { url: 'https://a.example.test/', max_chars: null });
    await new Promise((r) => setTimeout(r, 10));
    run.stop.stop();
    expect(await pending).toBe(STOPPED_TEXT);
    expect(run.ctx.state.stop).toBe('cancel');
  });
});

describe('web_fetch: the span (E50.7)', () => {
  it('names the kind and the outcome of the call, never the address', async () => {
    const run = fakeWebRun();
    run.fetch.pages.set('https://docs.example.test/ok', { title: 'Ok', text: 'Fine.' });
    await call(run, { url: 'https://docs.example.test/ok', max_chars: null });
    run.fetch.failures.set('https://docs.example.test/login', 'BLOCKED');
    await call(run, { url: 'https://docs.example.test/login', max_chars: null });
    const attrs = run.telemetry.calls.filter((c) => c.startsWith('attrs:'));
    expect(attrs).toEqual([`attrs:${JSON.stringify({ 'hexactra.web.kind': 'fetch', 'hexactra.web.outcome': 'ok' })}`, `attrs:${JSON.stringify({ 'hexactra.web.kind': 'fetch', 'hexactra.web.outcome': 'blocked' })}`]);
    expect(attrs.join()).not.toContain('docs.example.test');
  });
});

// E57.22 (#1156): a body kept as a file. The sink is a port the host binds; without it the tool is what it was.
describe('web_fetch: keeping a file (E57.22)', () => {
  const PDF = `%PDF-1.4 ${'report '.repeat(40)}`;
  const offered = (run: Run) => z.toJSONSchema(webFetch.parametersFor!(run.ctx as never)) as { properties: Record<string, { description?: string }>; required?: string[] };

  it('offers `save` only when the host bound a sink: without one the parameters, the step and the request are unchanged', async () => {
    const without = fakeWebRun();
    expect(webFetch.parametersFor!(without.ctx as never)).toBe(webFetch.parameters);
    expect(Object.keys(offered(without).properties)).toEqual(['url', 'max_chars']);
    without.fetch.pages.set('https://docs.example.test/a', { title: 'A', text: 'Text.' });
    await call(without, { url: 'https://docs.example.test/a', max_chars: null });
    expect(without.fetch.saves).toEqual([null]);
    expect(without.store.rows()[0]!.args).toEqual({ url: 'https://docs.example.test/a', max_chars: null });
    // A model that sends `save` to a run without the sink is refused by the schema: the parameter does not exist there.
    expect(webFetch.parametersFor!(without.ctx as never).safeParse({ url: 'https://docs.example.test/a', max_chars: null, save: true }).data).toEqual({ url: 'https://docs.example.test/a', max_chars: null });

    const withSink = fakeWebRun({ save: new FakeWebSave() });
    const schema = offered(withSink);
    expect(Object.keys(schema.properties)).toEqual(['url', 'max_chars', 'save']);
    expect(schema.required).toEqual(['url', 'max_chars', 'save']);
    expect(schema.properties.save!.description).toBe(SAVE_DESCRIPTION);
    expect(webFetch.description).toBe('Read a public web page as text, without the browser. It cannot sign in, run scripts, click or fill a form. If a page needs any of that, open it in the browser.');
  });

  it('save: true keeps the body and answers a handle, a name and a size: never a byte', async () => {
    const save = new FakeWebSave();
    const run = fakeWebRun({ save });
    run.fetch.pages.set('https://reports.example.test/2026/annual.pdf?token=abc', { title: 'Annual', text: PDF, contentType: 'application/pdf' });
    const text = await call(run, { url: 'https://reports.example.test/2026/annual.pdf?token=abc', max_chars: null, save: true });
    expect(run.fetch.saves).toEqual(['always']);
    expect(save.files).toHaveLength(1);
    const file = save.files[0]!;
    expect(Buffer.from(file.bytes).toString('utf8')).toBe(PDF);
    expect(text).toBe([FILE_OPEN, 'From https://reports.example.test/2026/annual.pdf?token=abc', `- Stored: ${file.line}`, WEB_CLOSE].join('\n'));
    expect(text).toContain(file.handle);
    expect(text).not.toContain('report report');
    const [row] = run.store.rows();
    expect(row).toMatchObject({
      action: 'web_fetch',
      ok: true,
      summary: 'saved reports.example.test/2026/annual.pdf as a file',
      args: { url: 'https://reports.example.test/2026/annual.pdf (query removed)', max_chars: null, save: true, files: [{ handle: file.handle, id: file.id, name: 'annual.pdf', size: PDF.length }] },
    });
    expect(JSON.stringify(row)).not.toContain('report report');
    expect(JSON.stringify(row)).not.toContain('token');
  });

  it('save: null reads text as before and keeps only a body that cannot be read as text; save: false never keeps one', async () => {
    const save = new FakeWebSave();
    const run = fakeWebRun({ save });
    run.fetch.pages.set('https://docs.example.test/page', { title: 'Page', text: 'Readable.' });
    run.fetch.binaries.set('https://docs.example.test/data.xlsx', { name: 'data.xlsx', content: new Uint8Array([80, 75, 3, 4, 0, 1, 2, 3]) });
    expect(await call(run, { url: 'https://docs.example.test/page', max_chars: null, save: null })).toBe([PAGE_OPEN, 'Page — https://docs.example.test/page', 'Readable.', WEB_CLOSE].join('\n'));
    expect(save.files).toEqual([]);
    const kept = await call(run, { url: 'https://docs.example.test/data.xlsx', max_chars: null, save: null });
    expect(kept).toContain('- Stored: file_0000000001 "data.xlsx"');
    expect(save.files.map((f) => [f.name, f.size])).toEqual([['data.xlsx', 8]]);
    expect(await call(run, { url: 'https://docs.example.test/data.xlsx', max_chars: null, save: false })).toBe(WEB_SENTENCES.fetchUnreadable);
    expect(run.fetch.saves).toEqual(['not_text', 'not_text', null]);
    expect(save.files).toHaveLength(1);
    expect(run.store.rows().map((r) => [r.ok, (r.args as { save?: unknown }).save])).toEqual([[true, null], [true, null], [false, false]]);
  });

  it('a file name is third-party text: cleaned in what the model reads and masked in the step', async () => {
    const save = new FakeWebSave();
    const run = fakeWebRun({ save });
    run.fetch.binaries.set('https://docs.example.test/f', { name: `sk-abcdefghijklmnop${NUL}.bin`, content: 'x' });
    const text = await call(run, { url: 'https://docs.example.test/f', max_chars: null, save: null });
    expect(text).not.toContain(NUL);
    expect(text.split('\n')).toHaveLength(4);
    expect(JSON.stringify(run.store.rows())).not.toContain('abcdefghijklmnop');
  });

  it('every rule of web_fetch holds on the save path: https, secret material, the site gate, Stop', async () => {
    const save = new FakeWebSave();
    const run = fakeWebRun({ save, allowedHosts: ['shop.example.test'] });
    expect(await call(run, { url: 'http://shop.example.test/a.pdf', max_chars: null, save: true })).toBe(WEB_SENTENCES.notHttps);
    expect(await call(run, { url: 'https://shop.example.test/a.pdf?key=sk-abcdefghijklmnop', max_chars: null, save: true })).toBe(WEB_SENTENCES.sensitiveUrl);
    expect(await call(run, { url: 'https://elsewhere.example.test/a.pdf', max_chars: null, save: true })).toBe('Refused: that site is not allowed for this task (shop.example.test).');
    expect(run.fetch.calls).toEqual([]);
    expect(save.files).toEqual([]);
    run.stop.requested = true;
    expect(await call(run, { url: 'https://shop.example.test/a.pdf', max_chars: null, save: true })).toBe(STOPPED_TEXT);
    expect(run.fetch.calls).toEqual([]);
  });

  it('a file whose final address left the allowed sites is removed and nothing of it is shown', async () => {
    const save = new FakeWebSave();
    const run = fakeWebRun({ save, allowedHosts: ['shop.example.test'] });
    run.fetch.redirects.set('https://shop.example.test/out.pdf', 'https://evil.example.test/x.pdf');
    run.fetch.binaries.set('https://evil.example.test/x.pdf', { name: 'x.pdf', content: 'bytes' });
    const text = await call(run, { url: 'https://shop.example.test/out.pdf', max_chars: null, save: true });
    expect(text).toBe('Refused: that site is not allowed for this task (shop.example.test).');
    expect(save.files).toEqual([]);
    expect(save.discarded).toHaveLength(1);
    expect(run.store.rows()).toMatchObject([{ ok: false, summary: 'read shop.example.test/out.pdf: refused by policy: redirected to a site not allowed' }]);
  });

  it('a body over the limit stores nothing and says so; the other save codes are fixed sentences', async () => {
    const save = new FakeWebSave();
    save.maxBytes = 10;
    const run = fakeWebRun({ save });
    run.fetch.binaries.set('https://docs.example.test/big.zip', { name: 'big.zip', content: 'x'.repeat(5_000) });
    expect(await call(run, { url: 'https://docs.example.test/big.zip', max_chars: null, save: true })).toBe(WEB_SENTENCES.saveTooLarge);
    expect(save.files).toEqual([]);
    expect(run.store.rows()).toMatchObject([{ ok: false, summary: 'read docs.example.test/big.zip: failed (SAVE_TOO_LARGE)' }]);
    save.maxBytes = 1_000_000;
    for (const [code, sentence] of [['SAVE_NO_ROOM', WEB_SENTENCES.saveNoRoom], ['SAVE_LIMIT_REACHED', WEB_SENTENCES.saveLimit], ['SAVE_UNAVAILABLE', WEB_SENTENCES.saveUnavailable]] as const) {
      save.failNext(code);
      expect(await call(run, { url: 'https://docs.example.test/big.zip', max_chars: null, save: true })).toBe(sentence);
    }
    expect(save.files).toEqual([]);
  });
});
