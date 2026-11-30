// A slow sign-in waits instead of stalling, and hands over instead of failing (E58.9, #1223). The owner's run 90315963: the Sign in button
// spun for 90+ seconds while the agent re-read the page twenty times, stalled twice, escalated, and finished as failed.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { BUSY_RETRY_TEXT, BUSY_WAIT_MS, busyHandoffPrompt, busyScript } from '../src/busy';
import { STAY_SIGNED_IN, stayScript, tickStaySignedIn } from '../src/stay-signed-in';
import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';
import type { BrowserContext } from '../src/context';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = (run: Run, tool: unknown, args: unknown) => executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);

/** A run on a clock the busy wait's sleep moves forward: no real waiting. */
function signInRun(spinnerMs: number | 'forever') {
  let now = 1_000_000;
  const run = fakeBrowserRun({ ports: { clock: { now: () => now } } } as never);
  run.browser.url = 'https://www.att.example/signin';
  (run.ctx.ext as { busySleep?: (ms: number) => Promise<void> }).busySleep = async (ms) => {
    now += ms;
  };
  let started: number | null = null;
  run.browser.busy = () => {
    if (started === null) started = now;
    return spinnerMs === 'forever' || now - started < spinnerMs ? 'spinner' : null;
  };
  return { run, at: () => now, reset: () => (started = null) };
}

describe('a busy page after a submit (E58.9)', () => {
  it('a spinner that resolves at 40 s: one wait, no re-reading, no stall and no escalation', async () => {
    const { run } = signInRun(40_000);
    const out = await call(run, click, { selector: '#signin', reason: 'sign in' });
    expect(out).toBe('ok (The page was loading for 40 s and has finished: look at it now.)');
    // Checks every 2 s, outside `act`: no step, no budget, no stall feed. The click is the one action sent.
    expect(run.browser.busyReads).toBe(21);
    expect(run.browser.actions.filter((a) => a.type !== 'tabs')).toEqual([{ type: 'click', selector: '#signin' }]);
    expect(run.ctx.state.stepCount).toBe(1);
    expect(run.ctx.state.stall).toBeNull();
    expect(run.ctx.state.stop).toBeNull();
    expect(run.ctx.memory.stuckOnPage).toBeFalsy();
    expect((run.ctx.memory as { busy?: unknown }).busy).toBeUndefined();
    expect(run.store.rows().map((r) => r.summary)).toContain('Waited 40 s for the page to finish loading.');
    expect(run.questions.opened).toEqual([]);
  });

  it('a page that is not busy adds nothing and asks once', async () => {
    const run = fakeBrowserRun();
    expect(await call(run, click, { selector: '#go', reason: 'go' })).toBe('ok');
    expect(run.browser.busyReads).toBe(1);
  });

  it('a spinner forever: 3 minutes, one retry, then the takeover handoff that says what was tried', async () => {
    const { run, at } = signInRun('forever');
    const t0 = at();
    const first = await call(run, click, { selector: '#signin', reason: 'sign in' });
    expect(first).toBe(`ok ${BUSY_RETRY_TEXT}`);
    expect(at() - t0).toBe(BUSY_WAIT_MS);
    expect(run.questions.opened).toEqual([]);
    expect(run.ctx.memory.stuckOnPage).toBe(true);
    // The retry: a real click again (after a reload and typing, which the model does); the wait starts over, then the owner is asked.
    const second = await call(run, click, { selector: '#signin', reason: 'sign in again' });
    expect(at() - t0).toBe(2 * BUSY_WAIT_MS);
    expect(second).toMatch(/the owner was asked to take over/);
    expect(run.questions.opened).toEqual([{ kind: 'other', input: 'takeover', prompt: busyHandoffPrompt('www.att.example'), source: 'stall' }]);
    expect(busyHandoffPrompt('att.example')).toMatch(/waited 3 minutes, then reloaded it and tried again with real typing and a real click/);
    expect(run.ctx.state.stop).toBe('pause');
    expect(run.ctx.state.stall).toBeNull();
  });

  it('Stop during the wait ends it at once', async () => {
    const { run } = signInRun('forever');
    run.control.requested = true;
    // Stop first: nothing is sent at all.
    expect(await call(run, click, { selector: '#signin', reason: 'sign in' })).not.toMatch(/loading/);
    expect(run.browser.actions).toEqual([]);
  });

  it('the busy script names only a reason, and reads no page text out', () => {
    const s = busyScript();
    expect(s.startsWith('/* hexactra:page-busy */')).toBe(true);
    expect(s).not.toMatch(/innerText|textContent|value/);
  });
});

describe('stay signed in (E58.9)', () => {
  it('ticks the page\'s box with a real click, as a step', async () => {
    const run = fakeBrowserRun();
    run.browser.stayBox = true;
    expect(await tickStaySignedIn(run.ctx as BrowserContext)).toBe(true);
    expect(run.browser.actions).toEqual([{ type: 'click', selector: '[data-hexactra-stay="1"]' }]);
    expect(run.ctx.state.stepCount).toBe(1);
  });

  it('does nothing on a page without one', async () => {
    const run = fakeBrowserRun();
    expect(await tickStaySignedIn(run.ctx as BrowserContext)).toBe(false);
    expect(run.browser.actions).toEqual([]);
  });

  it('knows the usual words, and the script only ticks an unticked box', () => {
    for (const w of ['Keep me signed in', 'Stay signed in', 'Remember me', 'Remember this device', 'Trust this device', "Don't ask again on this computer", 'keep me logged in']) expect(STAY_SIGNED_IN.test(w)).toBe(true);
    for (const w of ['Sign in', 'I agree to the terms', 'Send me offers']) expect(STAY_SIGNED_IN.test(w)).toBe(false);
    expect(stayScript()).toMatch(/if \(ticked \|\| box\.disabled\) continue;/);
  });
});
