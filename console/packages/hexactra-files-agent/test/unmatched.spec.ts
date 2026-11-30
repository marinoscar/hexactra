// A download the browser could not give to this job with certainty (E57.23, #1157): two jobs on one browser had the same page or address
// open at that moment, so the file went to nobody and was not kept. The model is told at once, in fixed words, so it asks again with
// download_url instead of waiting; nothing is stored, and nothing but a count is in the step.
import { DOWNLOADS_OPEN, FILE_SENTENCES } from '../src/results';
import { fakeFilesRun } from '../src/testing';
import { downloadUrl } from '../src/tools/download-url';
import { waitForDownload } from '../src/tools/wait-for-download';
import { call, spanAttrs } from './support';

const wait = (run: ReturnType<typeof fakeFilesRun>, timeout_seconds: number | null = null) => call(run, waitForDownload, { timeout_seconds });

describe('wait_for_download: a download that could not be matched to this job', () => {
  it('says so at once in the fixed sentence, stores nothing, and records only a count', async () => {
    const run = fakeFilesRun();
    run.downloads.unmatch();
    const t = Date.now();
    const text = await wait(run, 60);
    expect(text).toBe(FILE_SENTENCES.unmatched);
    expect(text.startsWith('A download finished but could not be matched to this job')).toBe(true);
    expect(text).toContain('download_url');
    // It did not wait for the grace period or the timeout.
    expect(Date.now() - t).toBeLessThan(1_000);
    expect(run.downloads.calls.filter((c) => c.method === 'poll')).toHaveLength(1);
    expect(run.fileStore.files).toHaveLength(0);
    expect(run.store.rows()).toMatchObject([{ kind: 'action', action: 'wait_for_download', ok: true, summary: 'a download could not be matched to this job (not kept)', args: { timeout_seconds: 60, unmatched: 1 } }]);
    expect(spanAttrs(run)).toEqual([{ 'hexactra.files.outcome': 'unmatched', 'hexactra.files.count': 0 }]);
    // Told once: the next wait has nothing new to say.
    expect(await wait(run)).toBe(FILE_SENTENCES.noDownload);
    run.downloads.unmatch(2);
    expect(await wait(run)).toBe(FILE_SENTENCES.unmatched);
    expect(run.store.rows().at(-1)).toMatchObject({ summary: '2 downloads could not be matched to this job (not kept)', args: { unmatched: 2 } });
  });

  it('adds the sentence after this job\'s own files, and waits on for its own download still running', async () => {
    const run = fakeFilesRun();
    run.downloads.unmatch();
    run.downloads.start({ name: 'mine.csv', content: 'a,b\n', completeAtPoll: 3 });
    const lines = (await wait(run, 10)).split('\n');
    expect(lines[0]).toBe(DOWNLOADS_OPEN);
    expect(lines[1]).toMatch(/^- Stored: file_[0-9a-f]{10} "mine\.csv"/);
    expect(lines.at(-1)).toBe(FILE_SENTENCES.unmatched);
    expect(run.fileStore.files.map((f) => f.name)).toEqual(['mine.csv']);
    expect(run.store.rows()[0]).toMatchObject({ ok: true, summary: 'stored 1 file (4 B): "mine.csv"; 1 could not be matched to this job', args: { unmatched: 1 } });
  });

  it('is not said by download_url: the browser started that download for this job and always matches it', async () => {
    const run = fakeFilesRun();
    run.downloads.unmatch();
    run.downloads.urls.set('https://shop.example.test/files/invoice.pdf', { name: 'invoice.pdf', content: '%PDF-1.7' });
    const text = await call(run, downloadUrl, { url: 'https://shop.example.test/files/invoice.pdf' });
    expect(text).not.toContain(FILE_SENTENCES.unmatched);
    expect(text).toContain('"invoice.pdf"');
  });

  it('a host that cannot tell (no `unmatched` on the port) behaves as before', async () => {
    const run = fakeFilesRun();
    run.downloads.unmatch();
    (run.downloads as { unmatched?: unknown }).unmatched = undefined;
    expect(await wait(run)).toBe(FILE_SENTENCES.noDownload);
  });
});
