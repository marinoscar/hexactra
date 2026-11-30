// download_url alone, against the fakes (E57.12): through `executeTool` and the files site gate. No browser, no loop.
import { createHash } from 'node:crypto';

import { STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { FILE_ERROR_SENTENCES, FILE_ERROR_TABLES, type FileToolErrorCode } from '../src/errors';
import { DOWNLOADS_OPEN, FILE_SENTENCES, FILES_CLOSE } from '../src/results';
import { fakeFilesRun } from '../src/testing';
import { downloadUrl } from '../src/tools/download-url';
import { call, spanAttrs, tick } from './support';

const URL_PDF = 'https://bank.example.test/statements/march.pdf?token=sk-abcdefghijklmnop';

describe('download_url', () => {
  it('starts the download, waits for it and stores it; the step keeps the address without its query', async () => {
    const run = fakeFilesRun();
    run.downloads.urls.set(URL_PDF, { name: 'march.pdf', content: '%PDF march', completeAtPoll: 2 });
    const text = await call(run, downloadUrl, { url: URL_PDF });
    const [f] = run.fileStore.files;
    expect(f!.sha256).toBe(createHash('sha256').update('%PDF march').digest('hex'));
    expect(text.split('\n')).toEqual([DOWNLOADS_OPEN, `- Stored: ${f!.handle} "march.pdf" — PDF, 10 B, deleted in 24 h, from bank.example.test`, FILES_CLOSE]);
    expect(run.downloads.calls[0]).toEqual({ method: 'startUrl', arg: URL_PDF });
    const [row] = run.store.rows();
    expect(row).toMatchObject({ action: 'download_url', ok: true, summary: 'stored 1 file (10 B): "march.pdf"', args: { files: [{ handle: f!.handle, id: f!.id, name: 'march.pdf', size: 10 }] } });
    expect(JSON.stringify(run.store.rows())).not.toContain('abcdefghijklmnop');
    expect(JSON.stringify(run.store.rows())).not.toContain('token=');
    expect(spanAttrs(run).at(-1)).toMatchObject({ 'hexactra.files.outcome': 'stored' });
  });

  it('waits only for the file it started, not for the other downloads of the job', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'other.zip', content: 'other' });
    run.downloads.urls.set('https://a.example.test/pic.png', { name: 'pic.png', content: 'png' });
    const text = await call(run, downloadUrl, { url: 'https://a.example.test/pic.png' });
    expect(text).toContain('"pic.png"');
    expect(text).not.toContain('other.zip');
    expect(run.downloads.downloads.map((d) => d.name)).toEqual(['other.zip']);
  });

  it('says to wait again when the file is still coming after the default wait', async () => {
    const run = fakeFilesRun({ limits: { waitDefaultSeconds: 0.03 } });
    run.downloads.urls.set('https://a.example.test/big.iso', { name: 'big.iso', state: 'in_progress' });
    const lines = (await call(run, downloadUrl, { url: 'https://a.example.test/big.iso' })).split('\n');
    expect(lines[1]).toMatch(/^- Still downloading: "big\.iso"/);
    expect(lines.at(-1)).toBe(FILE_SENTENCES.waitAgain);
  });

  it('refuses what is not an http or https address, and asks the browser nothing', async () => {
    const run = fakeFilesRun();
    expect(await call(run, downloadUrl, { url: 'not a url' })).toBe(FILE_SENTENCES.notAUrl);
    expect(await call(run, downloadUrl, { url: 'file:///etc/passwd' })).toBe(FILE_SENTENCES.notHttp);
    expect(await call(run, downloadUrl, { url: 'data:text/plain,hello' })).toBe(FILE_SENTENCES.notHttp);
    expect(await call(run, downloadUrl, { url: 'javascript:alert(1)' })).toBe(FILE_SENTENCES.notHttp);
    expect(run.downloads.calls).toEqual([]);
    expect(run.store.rows().map((r) => [r.ok, r.summary])).toEqual([
      [false, 'refused: not a web address'],
      [false, 'refused: only http and https addresses are downloaded'],
      [false, 'refused: only http and https addresses are downloaded'],
      [false, 'refused: only http and https addresses are downloaded'],
    ]);
  });

  it('a site outside the allowed sites is refused by the gate, in the browser site gate\'s words, and recorded', async () => {
    const run = fakeFilesRun({ allowedHosts: ['bank.example.test'] });
    run.downloads.urls.set('https://elsewhere.example.test/f.pdf', { name: 'f.pdf', content: 'x' });
    expect(await call(run, downloadUrl, { url: 'https://elsewhere.example.test/f.pdf' })).toBe('Refused: that site is not allowed for this task (bank.example.test).');
    expect(run.downloads.calls).toEqual([]);
    expect(run.fileStore.files).toEqual([]);
    expect(run.store.rows()).toMatchObject([{ action: 'download_url', ok: false, summary: 'refused by policy: site not allowed', args: { url: 'https://elsewhere.example.test/f.pdf' } }]);
    run.downloads.urls.set('https://bank.example.test/f.pdf', { name: 'f.pdf', content: 'x' });
    expect(await call(run, downloadUrl, { url: 'https://bank.example.test/f.pdf' })).toContain('- Stored: ');
  });

  it('a download the browser itself refused under the allowed sites reads the same way', async () => {
    const run = fakeFilesRun({ allowedHosts: ['bank.example.test'] });
    run.downloads.urls.set('https://bank.example.test/redirects-out', { fail: 'NOT_ALLOWED' });
    expect(await call(run, downloadUrl, { url: 'https://bank.example.test/redirects-out' })).toBe('Refused: that site is not allowed for this task (bank.example.test).');
    expect(run.store.rows()).toMatchObject([{ ok: false, summary: 'refused by policy: site not allowed' }]);
  });

  const START_CODES = [...Object.keys(FILE_ERROR_TABLES.download), ...Object.keys(FILE_ERROR_TABLES.general)].filter((c) => c !== 'NOT_ALLOWED') as FileToolErrorCode[];
  it.each(START_CODES)('%s when starting becomes its one fixed sentence and a failed step', async (code) => {
    const run = fakeFilesRun();
    run.downloads.urls.set('https://a.example.test/f', { fail: code });
    expect(await call(run, downloadUrl, { url: 'https://a.example.test/f' })).toBe(FILE_ERROR_SENTENCES[code]);
    const summary = code === 'NODE_OUTDATED' ? 'node_outdated: the machine that runs the browser needs an update (hexactra agent update)' : `failed (${code})`;
    expect(run.store.rows()).toMatchObject([{ action: 'download_url', ok: false, summary }]);
    expect(spanAttrs(run)).toEqual([{ 'hexactra.files.outcome': code.toLowerCase() }]);
  });

  it('an address the browser cannot download is DOWNLOAD_FAILED', async () => {
    const run = fakeFilesRun();
    expect(await call(run, downloadUrl, { url: 'https://a.example.test/missing' })).toBe(FILE_ERROR_SENTENCES.DOWNLOAD_FAILED);
  });

  it('Stop before the call starts nothing; Stop while it starts is recorded as stopped', async () => {
    const before = fakeFilesRun();
    before.stop.requested = true;
    expect(await call(before, downloadUrl, { url: 'https://a.example.test/f' })).toBe(STOPPED_TEXT);
    expect(before.downloads.calls).toEqual([]);

    const during = fakeFilesRun();
    during.downloads.urls.set('https://a.example.test/f', { name: 'f', content: 'x' });
    during.downloads.latencyMs = 10_000;
    const pending = call(during, downloadUrl, { url: 'https://a.example.test/f' });
    await tick();
    during.stop.stop();
    expect(await pending).toBe(STOPPED_TEXT);
    expect(during.ctx.state.stop).toBe('cancel');
    expect(during.store.rows()).toMatchObject([{ ok: false, summary: 'Stopped by the owner while this was running.' }]);
  });

  it('is not offered to a run without a browser', () => {
    const run = fakeFilesRun({ downloads: null });
    expect(downloadUrl.available!(run.ctx)).toBe(false);
  });
});
