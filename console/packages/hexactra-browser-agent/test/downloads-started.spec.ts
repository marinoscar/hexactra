// Downloads an action started (#1144, E57.12): the browser host announces them on the action's answer, and the HOST says what the model
// reads about them, through a hook. Without the hook (a host without agent files) an action's result is exactly what it was.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { NO_CHANGE_TEXT } from '../src/act';
import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = (run: Run, tool: unknown, args: unknown) => executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);
const NOTE = 'A download started: "statement.pdf". Use wait_for_download to get it.';

describe('downloads_started on an action', () => {
  it('without the hook nothing is added: the result and the step are as before', async () => {
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    run.browser.startsDownloads = [{ download_id: 7, name: 'statement.pdf', total_bytes: 100 }];
    expect(await call(run, click, { selector: '#download', reason: 'get it' })).toBe('ok');
    expect(run.store.rows().at(-1)).toMatchObject({ action: 'click', ok: true, summary: 'done' });
  });

  it('with the hook the host is told once and its line follows the result; the step does not change', async () => {
    const run = fakeBrowserRun();
    const told: unknown[] = [];
    run.ctx.ext.hooks.downloadsStarted = (started) => {
      told.push(started);
      return NOTE;
    };
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    run.browser.startsDownloads = [{ download_id: 7, name: 'statement.pdf', total_bytes: 100 }];
    expect(await call(run, click, { selector: '#download', reason: 'get it' })).toBe(`ok\n${NOTE}`);
    expect(told).toEqual([[{ download_id: 7, name: 'statement.pdf', total_bytes: 100 }]]);
    expect(run.store.rows().at(-1)).toMatchObject({ action: 'click', ok: true, summary: 'done' });
    // The next action started nothing: the hook is not called and nothing is added.
    expect(await call(run, click, { selector: '#other', reason: 'next' })).not.toContain('download');
    expect(told).toHaveLength(1);
  });

  it('a click that started a download is not reported as "nothing changed", although the page looks the same', async () => {
    const run = fakeBrowserRun();
    run.ctx.ext.hooks.downloadsStarted = () => NOTE;
    run.browser.digests = ['aaaa0001'];
    run.browser.startsDownloads = [{ download_id: 8, name: 'statement.pdf' }];
    const text = await call(run, click, { selector: '#download', reason: 'get it' });
    expect(text).toBe(`ok\n${NOTE}`);
    expect(text).not.toContain(NO_CHANGE_TEXT);
  });

  it('a failed action that still started a download says both', async () => {
    const run = fakeBrowserRun();
    run.ctx.ext.hooks.downloadsStarted = () => NOTE;
    run.browser.startsDownloads = [{ download_id: 9, name: 'statement.pdf' }];
    run.browser.failNext = { state: 'failed', error: 'the tab closed' };
    expect(await call(run, click, { selector: '#download', reason: 'get it' })).toBe(`Failed (failed): the tab closed\n${NOTE}`);
  });

  it('a hook that throws or says nothing adds nothing and never fails the action', async () => {
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001', 'bbbb0002', 'cccc0003', 'dddd0004'];
    run.ctx.ext.hooks.downloadsStarted = () => {
      throw new Error('boom');
    };
    run.browser.startsDownloads = [{ download_id: 1, name: 'a' }];
    expect(await call(run, click, { selector: '#a', reason: 'a' })).toBe('ok');
    run.ctx.ext.hooks.downloadsStarted = () => '';
    run.browser.startsDownloads = [{ download_id: 2, name: 'b' }];
    expect(await call(run, click, { selector: '#b', reason: 'b' })).toBe('ok');
  });
});
