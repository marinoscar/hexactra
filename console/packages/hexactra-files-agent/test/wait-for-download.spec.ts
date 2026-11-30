// wait_for_download alone, against the fake browser downloads and the fake store (E57.12): through `executeTool`. No node, no loop.
import { createHash } from 'node:crypto';

import { PAUSED_TEXT, STOPPED_TEXT } from '@marinoscar/hexactra-agent';
import { FILE_ERROR_SENTENCES, FILE_ERROR_TABLES, type FileToolErrorCode } from '../src/errors';
import { DOWNLOAD_INTERRUPT_REASONS } from '../src/ports';
import { DOWNLOADS_OPEN, downloadOutcomeText, duplicateText, FILE_SENTENCES, FILES_CLOSE } from '../src/results';
import { fakeFilesRun } from '../src/testing';
import { waitForDownload } from '../src/tools/wait-for-download';
import { call, spanAttrs, tick } from './support';

const wait = (run: ReturnType<typeof fakeFilesRun>, timeout_seconds: number | null = null) => call(run, waitForDownload, { timeout_seconds });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('wait_for_download: a file arrives', () => {
  it('stores a finished download and returns its handle; the file in storage has the right sha256', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'statement.pdf', content: '%PDF-1.7 march', originDomain: 'bank.example.test' });
    const text = await wait(run);
    const [f] = run.fileStore.files;
    expect(f!.sha256).toBe(sha('%PDF-1.7 march'));
    expect(text.split('\n')).toEqual([DOWNLOADS_OPEN, `- Stored: ${f!.handle} "statement.pdf" — PDF, 14 B, deleted in 24 h, from bank.example.test`, FILES_CLOSE]);
    expect(run.store.rows()).toMatchObject([
      { kind: 'action', action: 'wait_for_download', ok: true, summary: 'stored 1 file (14 B): "statement.pdf"', args: { timeout_seconds: null, files: [{ handle: f!.handle, id: f!.id, name: 'statement.pdf', size: 14 }] } },
    ]);
    expect(spanAttrs(run)).toEqual([{ 'hexactra.files.outcome': 'stored', 'hexactra.files.count': 1, 'hexactra.files.size_bucket': 'lt_1mb' }]);
    // The node let go of it: a second wait finds nothing.
    expect(await wait(run)).toBe(FILE_SENTENCES.noDownload);
  });

  it('waits for a download still running, then stores it', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'big.zip', content: 'z'.repeat(4096), completeAtPoll: 4, bytesPerPoll: 1024 });
    const text = await wait(run, 5);
    expect(text).toContain('- Stored: ');
    expect(run.downloads.calls.filter((c) => c.method === 'poll').length).toBe(4);
    expect(run.fileStore.files[0]!.sha256).toBe(sha('z'.repeat(4096)));
  });

  it('stores every file of one click', async () => {
    const run = fakeFilesRun();
    for (const n of [1, 2, 3]) run.downloads.start({ name: `part-${n}.csv`, content: `n,${n}\n` });
    const text = await wait(run);
    expect(text.split('\n').filter((l) => l.startsWith('- Stored: '))).toHaveLength(3);
    expect(run.store.rows()[0]).toMatchObject({ summary: 'stored 3 files (12 B): "part-1.csv", "part-2.csv", "part-3.csv"' });
    expect((run.store.rows()[0]!.args as { files: unknown[] }).files).toHaveLength(3);
  });

  it('returns what finished at once and names what is still running', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'done.pdf', content: 'x' });
    run.downloads.start({ name: 'slow.iso', state: 'in_progress', bytesReceived: 12 * 1024 ** 2, totalBytes: 80 * 1024 ** 2 });
    const lines = (await wait(run)).split('\n');
    expect(lines[2]).toBe('- Still downloading: "slow.iso" — 12 MB of 80 MB (15%)');
    expect(lines.at(-1)).toBe(FILE_SENTENCES.waitAgain);
    expect(run.store.rows()[0]).toMatchObject({ ok: true, summary: 'stored 1 file (1 B): "done.pdf"; 1 still downloading' });
  });

  it('a name with secret material is masked in the step and the summary; no step holds bytes', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'export sk-abcdefghijklmnop.csv', content: 'BYTES-OF-THE-FILE-NEVER-IN-A-STEP' });
    await wait(run);
    const rows = JSON.stringify(run.store.rows());
    expect(rows).not.toContain('abcdefghijklmnop');
    expect(rows).not.toContain('BYTES-OF-THE-FILE');
    expect(rows).toContain('export [masked].csv');
    expect(JSON.stringify(run.ctx.memory)).not.toContain('BYTES-OF-THE-FILE');
    expect(run.telemetry.calls.join()).not.toContain('export');
  });
});

describe('wait_for_download: the same file twice (E58.13, #1235)', () => {
  it('says when a new download has the bytes of a file this run already stored, naming it and its step; the model never sees a hash', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'ATTBill_8452_Nov2026.pdf', content: '%PDF-1.7 the November bill' });
    const first = await wait(run);
    expect(first).not.toContain('same file');
    const firstStep = run.ctx.state.seq;
    const [a] = run.fileStore.files;
    // The second accordion was opened, but the click went to the first bill's button again: the same bytes arrive.
    run.downloads.start({ name: 'ATTBill_8452_Nov2026.pdf', content: '%PDF-1.7 the November bill' });
    const second = await wait(run);
    const [b] = run.fileStore.files;
    expect(b!.handle).not.toBe(a!.handle);
    expect(second.split('\n').at(-1)).toBe(duplicateText(b!.handle, a!.handle, firstStep));
    expect(second).toContain(`${b!.handle} is the same file as ${a!.handle} (downloaded at step ${firstStep}): you probably opened the same item again.`);
    expect(second).not.toContain(a!.sha256);
    expect(second).not.toContain(a!.sha256.slice(0, 32));
    const row = run.store.rows().at(-1)!;
    expect(row.summary).toBe('stored 1 file (26 B): "ATTBill_8452_Nov2026.pdf"; 1 the same as a file already downloaded in this run');
    expect(row.args).toMatchObject({ duplicates: [b!.handle] });
    expect(JSON.stringify(run.store.rows())).not.toContain(a!.sha256.slice(0, 32));
    // A different bill is not a duplicate.
    run.downloads.start({ name: 'ATTBill_8452_Oct2026.pdf', content: '%PDF-1.7 the October bill' });
    expect(await wait(run)).not.toContain('same file');
  });

  it('two identical files in one wait: the second is named as the same as the first', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'a.pdf', content: 'same' });
    run.downloads.start({ name: 'b.pdf', content: 'same' });
    const text = await wait(run);
    expect(text).toContain('is the same file as file_');
    expect(text).toContain('(downloaded in this same wait)');
  });

  it('a file without a known hash is never called a duplicate', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'a.pdf', content: 'same' });
    await wait(run);
    const real = run.fileStore.put.bind(run.fileStore);
    run.fileStore.put = (input) => Object.assign(real(input), { sha256: undefined as unknown as string });
    run.downloads.start({ name: 'a.pdf', content: 'same' });
    expect(await wait(run)).not.toContain('same file');
  });
});

describe('wait_for_download: time', () => {
  it('reports progress when the time is up: an ok step, and new bytes are new content for the stall detector', async () => {
    const run = fakeFilesRun({ limits: { waitMaxSeconds: 0.03 } });
    run.downloads.start({ name: 'slow.iso', state: 'in_progress', totalBytes: 1_000_000, bytesPerPoll: 1000 });
    const first = await wait(run, 1);
    expect(first.split('\n')[1]).toMatch(/^- Still downloading: "slow\.iso" — .* of 977 KB \(\d+%\)$/);
    await wait(run, 1);
    expect(run.store.rows().map((r) => [r.ok, r.summary])).toEqual([
      [true, '1 still downloading'],
      [true, '1 still downloading'],
    ]);
    // Progress between the two waits: the detector saw two different results, so the run is not going in circles.
    expect(run.ctx.stall.seen).toHaveLength(2);
    expect(run.ctx.stall.sinceProgress).toBe(0);
    expect(spanAttrs(run).at(-1)).toEqual({ 'hexactra.files.outcome': 'running', 'hexactra.files.count': 0 });
  });

  it('a download that makes no progress is the same result twice: no progress for the detector', async () => {
    const run = fakeFilesRun({ limits: { waitMaxSeconds: 0.02 } });
    run.downloads.start({ name: 'stuck.iso', state: 'in_progress', totalBytes: 1_000_000, bytesReceived: 5 });
    await wait(run, 1);
    await wait(run, 1);
    expect(run.ctx.stall.seen).toHaveLength(1);
    expect(run.ctx.stall.sinceProgress).toBe(1);
  });

  it('uses 60 s by default and at most 600', async () => {
    const run = fakeFilesRun({ limits: { waitDefaultSeconds: 0.02, waitMaxSeconds: 0.04 } });
    run.downloads.start({ name: 'slow.iso', state: 'in_progress' });
    const t0 = Date.now();
    await wait(run);
    const byDefault = Date.now() - t0;
    const t1 = Date.now();
    await wait(run, 600);
    const capped = Date.now() - t1;
    expect(byDefault).toBeGreaterThanOrEqual(18);
    expect(byDefault).toBeLessThan(1_000);
    expect(capped).toBeGreaterThanOrEqual(38);
    expect(capped).toBeLessThan(1_000);
    expect(waitForDownload.description).toContain('60 when null, at most 600');
  });

  it('with nothing downloading it says so after a short grace, not after the whole wait', async () => {
    const run = fakeFilesRun();
    const t0 = Date.now();
    expect(await wait(run, 600)).toBe(FILE_SENTENCES.noDownload);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(run.store.rows()).toMatchObject([{ ok: true, summary: 'no download of this job is running' }]);
    expect(run.fileStore.files).toEqual([]);
  });

  it('a download that appears during the grace is waited for', async () => {
    const run = fakeFilesRun();
    run.downloads.onPoll = (n) => {
      if (n === 2) run.downloads.start({ name: 'late.pdf', content: 'late' });
    };
    expect(await wait(run, 5)).toContain('"late.pdf"');
  });
});

describe('wait_for_download: the job\'s own time', () => {
  it('a wait never outlives the job: near its end it returns what is still running', async () => {
    const run = fakeFilesRun({ limits: { pollMs: 5 } });
    run.ctx.hopAfterMs = 20;
    run.downloads.start({ name: 'slow.iso', state: 'in_progress' });
    const t0 = Date.now();
    expect(await wait(run, 600)).toContain('- Still downloading: "slow.iso"');
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('a copy is given what is left of the job, and never less than 30 s', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'a.pdf', content: 'a' });
    await wait(run);
    run.ctx.hopAfterMs = 1;
    run.downloads.start({ name: 'b.pdf', content: 'b' });
    await wait(run);
    expect(run.downloads.pullTimeouts).toEqual([10 * 60_000, 30_000]);
  });
});

describe('wait_for_download: what ends without a file', () => {
  const cases = [
    ...DOWNLOAD_INTERRUPT_REASONS.map((reason) => ({ state: 'interrupted' as const, reason })),
    { state: 'blocked_dangerous' as const, reason: null },
    { state: 'too_large' as const, reason: null },
    { state: 'cancelled' as const, reason: null },
  ];
  it.each(cases)('$state $reason is reported once with its fixed words, and let go', async ({ state, reason }) => {
    const run = fakeFilesRun();
    const d = run.downloads.start({ name: 'thing.crx', state, ...(reason ? { reason } : {}) });
    const text = await wait(run);
    expect(text.split('\n')).toEqual([DOWNLOADS_OPEN, `- Not stored: "thing.crx" — ${downloadOutcomeText({ state, reason })}.`, FILES_CLOSE]);
    expect(run.store.rows()).toMatchObject([{ ok: false, summary: `1 did not finish (${state})`, args: { not_stored: [{ name: 'thing.crx', outcome: reason ? `${state}:${reason}` : state }] } }]);
    expect(run.downloads.calls).toContainEqual({ method: 'release', arg: d.id });
    expect(run.fileStore.files).toEqual([]);
    expect(await wait(run)).toBe(FILE_SENTENCES.noDownload);
  });

  it('a download behind the Save window is reported at once with the sentence that points to save_dialog_accept', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'report.pdf', state: 'awaiting_save_dialog' });
    const lines = (await wait(run, 600)).split('\n');
    expect(lines[1]).toBe(`- Waiting: "report.pdf" — behind the browser's Save window`);
    expect(lines.at(-1)).toBe(FILE_SENTENCES.saveDialog);
    expect(FILE_SENTENCES.saveDialog).toContain('save_dialog_accept');
    expect(spanAttrs(run)).toEqual([{ 'hexactra.files.outcome': 'awaiting_save_dialog', 'hexactra.files.count': 0 }]);
  });

  const PULL_CODES = [...Object.keys(FILE_ERROR_TABLES.download), ...Object.keys(FILE_ERROR_TABLES.store), ...Object.keys(FILE_ERROR_TABLES.general)] as FileToolErrorCode[];
  it.each(PULL_CODES)('a pull that fails with %s reads as its one fixed sentence', async (code) => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'a.pdf', content: 'a' });
    run.downloads.failPull(code).failPull(code);
    const text = await wait(run);
    expect(text.split('\n')[1]).toBe(`- Not stored: "a.pdf" — ${FILE_ERROR_SENTENCES[code]}`);
    expect(run.store.rows()[0]).toMatchObject({ ok: false, args: { not_stored: [{ name: 'a.pdf', outcome: code }] } });
    expect(run.store.rows()[0]!.summary).toContain(`1 not stored (${code})`);
    expect(spanAttrs(run)[0]).toMatchObject({ 'hexactra.files.outcome': code.toLowerCase() });
  });

  it('TRANSFER_FAILED is tried once more by itself, and no other code is', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'a.pdf', content: 'a' });
    run.downloads.failPull('TRANSFER_FAILED');
    expect(await wait(run)).toContain('- Stored: ');
    expect(run.downloads.calls.filter((c) => c.method === 'pull')).toHaveLength(2);

    const once = fakeFilesRun();
    once.downloads.start({ name: 'b.pdf', content: 'b' });
    once.downloads.failPull('FILE_CHANGED');
    await wait(once);
    expect(once.downloads.calls.filter((c) => c.method === 'pull')).toHaveLength(1);
  });

  it('a full storage leaves the file on the node, so a wait after file_delete can store it; a file that cannot be stored is let go', async () => {
    const run = fakeFilesRun();
    const d = run.downloads.start({ name: 'a.pdf', content: 'a' });
    run.downloads.failPull('QUOTA_EXCEEDED');
    await wait(run);
    expect(run.downloads.calls.some((c) => c.method === 'release')).toBe(false);
    expect(await wait(run)).toContain('- Stored: ');

    const gone = fakeFilesRun();
    const g = gone.downloads.start({ name: 'huge.bin', content: 'a' });
    gone.downloads.failPull('FILE_TOO_LARGE');
    await wait(gone);
    expect(gone.downloads.calls).toContainEqual({ method: 'release', arg: g.id });
    expect(d.id).toBe(g.id);
  });

  it('an old node is a node_outdated step and the sentence with the command', async () => {
    const run = fakeFilesRun();
    run.downloads.failPoll('NODE_OUTDATED');
    expect(await wait(run)).toBe(FILE_ERROR_SENTENCES.NODE_OUTDATED);
    expect(run.store.rows()).toMatchObject([{ action: 'wait_for_download', ok: false, summary: 'node_outdated: the machine that runs the browser needs an update (hexactra agent update)' }]);
    expect(spanAttrs(run)).toEqual([{ 'hexactra.files.outcome': 'node_outdated' }]);
  });

  it('a poll that fails with any other code is a failed step with the code', async () => {
    const run = fakeFilesRun();
    run.downloads.failPoll('DOWNLOADS_UNAVAILABLE');
    expect(await wait(run)).toBe(FILE_ERROR_SENTENCES.DOWNLOADS_UNAVAILABLE);
    expect(run.store.rows()).toMatchObject([{ ok: false, summary: 'failed (DOWNLOADS_UNAVAILABLE)' }]);
  });
});

describe('wait_for_download: Stop and Pause', () => {
  it('Stop before the call: the browser is not asked', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'a.pdf', content: 'a' });
    run.stop.requested = true;
    expect(await wait(run)).toBe(STOPPED_TEXT);
    expect(run.downloads.calls).toEqual([]);
    expect(run.store.rows()).toEqual([]);
  });

  it('Stop during the wait: it returns within one poll interval and stores nothing more', async () => {
    const run = fakeFilesRun({ limits: { pollMs: 10_000 } });
    run.downloads.start({ name: 'slow.iso', state: 'in_progress' });
    const pending = wait(run, 600);
    await tick();
    const t0 = Date.now();
    run.stop.stop();
    expect(await pending).toBe(STOPPED_TEXT);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(run.ctx.state.stop).toBe('cancel');
    expect(run.downloads.calls.filter((c) => c.method === 'pull')).toEqual([]);
  });

  it('Stop while a file is copied: the copy is cut off and the run is stopped', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'a.pdf', content: 'a' });
    run.downloads.latencyMs = 30;
    const pending = wait(run, 600);
    await tick(45);
    run.stop.stop();
    expect(await pending).toBe(STOPPED_TEXT);
    expect(run.fileStore.files).toEqual([]);
  });

  it('Pause during the wait: it returns within one poll interval, and the run pauses', async () => {
    const run = fakeFilesRun({ limits: { pollMs: 20 } });
    run.downloads.start({ name: 'slow.iso', state: 'in_progress' });
    const pending = wait(run, 600);
    await tick();
    const t0 = Date.now();
    run.stop.pauseRequested = true;
    expect(await pending).toBe(PAUSED_TEXT);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(run.ctx.state.stop).toBe('owner_pause');
    expect(run.store.rows()).toEqual([]);
  });

  it('Pause while files are copied: the copy under way finishes, the rest stay on the node, and the run pauses', async () => {
    const run = fakeFilesRun();
    run.downloads.start({ name: 'a.pdf', content: 'a' });
    run.downloads.start({ name: 'b.pdf', content: 'b' });
    run.downloads.latencyMs = 20;
    const pending = wait(run, 600);
    await tick(30);
    run.stop.pauseRequested = true;
    const text = await pending;
    expect(text).toContain('"a.pdf"');
    expect(text).not.toContain('"b.pdf"');
    expect(run.ctx.state.stop).toBe('owner_pause');
    expect(run.fileStore.files.map((f) => f.name)).toEqual(['a.pdf']);
    expect(run.downloads.downloads.map((d) => d.name)).toEqual(['b.pdf']);
    expect(run.store.rows()).toMatchObject([{ ok: true, summary: 'stored 1 file (1 B): "a.pdf"' }]);
  });

  it('another job took the run during the wait: nothing more is asked of the browser', async () => {
    const run = fakeFilesRun({ limits: { pollMs: 10 } });
    run.downloads.start({ name: 'slow.iso', state: 'in_progress' });
    const pending = wait(run, 600);
    await tick();
    run.store.lost = true;
    const text = await pending;
    expect(text).toContain('another');
    const polls = run.downloads.calls.length;
    await tick(40);
    expect(run.downloads.calls.length).toBe(polls);
  });
});
