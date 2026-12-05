// A click never unticks a checkbox the run itself ticked (E59.19, #1383). Owner run 85f8ad67 (AT&T): "Remember this device" was clicked
// before the text code and again after it; the second click unticked it, and the site kept asking for a code.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';
import { ALREADY_TICKED_SUMMARY, boxStateScript } from '../src/tick-once';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = async (run: Run, args: unknown) => {
  const out = await executeTool(run.ctx, click as never, args, new GatePipeline(run.gates as never) as never);
  run.ctx.state.stop = null;
  return out;
};
const clicks = (run: Run) => run.browser.actions.filter((a) => a.type === 'click');

function boxRun(checked: boolean | null): Run {
  const run = fakeBrowserRun();
  run.browser.url = 'https://signin.example.test/code';
  (run.ctx.ext as { busySleep?: (ms: number) => Promise<void> }).busySleep = async () => undefined;
  run.browser.boxChecked = checked;
  // What observe_elements reported for the selector.
  run.ctx.ext.state.labels.set('#rememberMyDevice', { label: 'Remember this device', role: null, tag: 'input', inputType: 'checkbox' });
  return run;
}

describe('a box the run ticked is never clicked again while ticked (E59.19)', () => {
  it('the first click ticks it and says so; the second is not sent and the step says why', async () => {
    const run = boxRun(false);
    expect(await call(run, { selector: '#rememberMyDevice', reason: 'remember this device' })).toMatch(/the box is now ticked/);
    expect(run.ctx.memory.ticked).toEqual(['#rememberMyDevice']);
    const out = await call(run, { selector: '#rememberMyDevice', reason: 'remember this device' });
    expect(out).toMatch(/^Not clicked: this box is already ticked/);
    expect(clicks(run)).toHaveLength(1);
    expect(run.browser.boxChecked).toBe(true);
    expect(run.store.rows().map((r) => r.summary)).toContain(ALREADY_TICKED_SUMMARY);
  });

  it('a box the page unticked since is clicked again', async () => {
    const run = boxRun(false);
    await call(run, { selector: '#rememberMyDevice', reason: 'tick' });
    run.browser.boxChecked = false;
    expect(await call(run, { selector: '#rememberMyDevice', reason: 'tick' })).toMatch(/the box is now ticked/);
    expect(clicks(run)).toHaveLength(2);
  });

  it('a box ticked before the run touched it is clicked as asked (never refused)', async () => {
    const run = boxRun(true);
    expect(await call(run, { selector: '#rememberMyDevice', reason: 'untick the offers' })).toMatch(/the box is now not ticked/);
    expect(clicks(run)).toHaveLength(1);
    expect(run.ctx.memory.ticked ?? []).toEqual([]);
  });

  it('an ordinary click asks the page nothing more', async () => {
    const run = boxRun(null);
    expect(await call(run, { selector: '#signin', reason: 'sign in' })).toBe('ok');
    expect(run.browser.boxReads).toBe(0);
  });

  it('the page script finds the box through its label', () => {
    expect(boxStateScript('#x').startsWith('/* hexactra:box-state */')).toBe(true);
    expect(boxStateScript('#x')).toContain('el.control');
  });
});
