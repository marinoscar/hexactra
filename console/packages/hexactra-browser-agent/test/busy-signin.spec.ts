// A slow sign-in waits instead of stalling, and hands over instead of failing (E58.9, #1223). The owner's run 90315963: the Sign in button
// spun for 90+ seconds while the agent re-read the page twenty times, stalled twice, escalated, and finished as failed.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { BUSY_RETRY_TEXT, BUSY_WAIT_MS, busyHandoffPrompt, busyScript, waitWhileBusy } from '../src/busy';
import { fieldEmptyScript, signInRetry, submitControlScript, SUBMIT_SELECTOR } from '../src/sign-in-retry';
import { STAY_CONFIRM, STAY_NEVER, STAY_SIGNED_IN, stayConfirmScript, stayScript, tickStaySignedIn } from '../src/stay-signed-in';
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

describe('the harness retries a stuck sign-in itself (E58.22, #1264)', () => {
  /** A sign-in whose first submit spins forever and whose second works (`works`), or that spins forever both times. */
  function stuckSignIn(works: boolean) {
    const h = signInRun('forever');
    const { run } = h;
    let submits = 0;
    let spinning = false;
    run.browser.busy = () => (spinning ? 'spinner' : null);
    const typed: string[] = [];
    const retry = signInRetry(run.ctx as BrowserContext, {
      passwordSelector: '#password',
      retype: async () => {
        typed.push('password');
        return null;
      },
    });
    // The page: the first submit (the tool's own) spins; the reload clears it; the retry's click spins again unless `works`.
    const act = run.browser.act.bind(run.browser);
    run.browser.act = async (action: Record<string, unknown>, ...rest: unknown[]) => {
      if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:field-empty */')) return { id: 'op', state: 'succeeded', result: { type: 'object', value: { empty: true } } };
      if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:submit-control */')) return { id: 'op', state: 'succeeded', result: { type: 'object', value: { found: true } } };
      if (action.type === 'navigate') spinning = false;
      if (action.type === 'click' && action.selector === SUBMIT_SELECTOR) {
        submits += 1;
        spinning = !works;
      }
      return (act as (...a: unknown[]) => Promise<never>)(action, ...rest);
    };
    return { ...h, retry, typed, submits: () => submits, spin: () => (spinning = true) };
  }

  it('spins forever on the first submit and works on the second: reload, retype, real click; one failure note; no question', async () => {
    const s = stuckSignIn(true);
    s.spin();
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    expect(out).toMatch(/the run reloaded it and signed in again itself/);
    expect(out).toMatch(/clicked the sign-in button/);
    expect(s.typed).toEqual(['password']);
    expect(s.submits()).toBe(1);
    expect(s.run.browser.actions.filter((a) => a.type !== 'tabs')).toEqual([
      { type: 'navigate', url: 'https://www.att.example/signin' },
      { type: 'click', selector: SUBMIT_SELECTOR },
    ]);
    const notes = s.run.store.rows().filter((r) => r.action === 'busy_wait');
    expect(notes.map((r) => [r.summary, r.ok])).toEqual([['The page is still loading after 180 s (spinner).', false]]);
    expect(s.run.questions.opened).toEqual([]);
    expect(s.run.ctx.state.stop).toBeNull();
  });

  it('spins forever both times: one note per wait (two), then the takeover', async () => {
    const s = stuckSignIn(false);
    s.spin();
    const t0 = s.at();
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    expect(s.at() - t0).toBe(2 * BUSY_WAIT_MS);
    expect(out).toMatch(/the owner was asked to take over/);
    expect(s.run.store.rows().filter((r) => r.action === 'busy_wait' && r.ok === false)).toHaveLength(2);
    expect(s.run.questions.opened).toEqual([{ kind: 'other', input: 'takeover', prompt: busyHandoffPrompt('www.att.example'), source: 'stall' }]);
    expect(s.run.ctx.state.stop).toBe('pause');
  });

  it('a retype that is refused asks the owner at once', async () => {
    const s = stuckSignIn(true);
    s.spin();
    const retry = signInRetry(s.run.ctx as BrowserContext, { passwordSelector: '#password', retype: async () => 'refused: the password was already typed 3 times in this run' });
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry });
    expect(out).toMatch(/the owner was asked to take over/);
    expect(s.submits()).toBe(0);
  });

  it('a second wait never starts beside a running one (one note per wait, not three)', async () => {
    const { run } = signInRun(40_000);
    const [a, b] = await Promise.all([waitWhileBusy(run.ctx as BrowserContext), waitWhileBusy(run.ctx as BrowserContext)]);
    expect([a, b].filter((t) => t !== '')).toHaveLength(1);
    expect(run.store.rows().filter((r) => r.action === 'busy_wait')).toHaveLength(1);
  });

  it('the page scripts read no value out: the field check compares a length, the submit finder marks a control', () => {
    expect(fieldEmptyScript('#password')).toMatch(/el\.value\.length === 0/);
    expect(fieldEmptyScript('#password')).not.toMatch(/return \{ empty: el\.value \}/);
    expect(submitControlScript('#password').startsWith('/* hexactra:submit-control */')).toBe(true);
  });
});

describe('the "keep me signed in" confirmation dialog (E58.22)', () => {
  it('after the tick, a "Got it" in the dialog that opened gets a real click', async () => {
    const run = fakeBrowserRun();
    run.browser.stayBox = true;
    run.browser.stayConfirm = [false, true];
    (run.ctx.ext as { busySleep?: (ms: number) => Promise<void> }).busySleep = async () => undefined;
    expect(await tickStaySignedIn(run.ctx as BrowserContext)).toBe(true);
    expect(run.browser.actions).toEqual([
      { type: 'click', selector: '[data-hexactra-stay="1"]' },
      { type: 'click', selector: '[data-hexactra-stay-ok="1"]' },
    ]);
  });

  it('no dialog: nothing more is clicked', async () => {
    const run = fakeBrowserRun();
    run.browser.stayBox = true;
    (run.ctx.ext as { busySleep?: (ms: number) => Promise<void> }).busySleep = async () => undefined;
    expect(await tickStaySignedIn(run.ctx as BrowserContext)).toBe(true);
    expect(run.browser.actions).toEqual([{ type: 'click', selector: '[data-hexactra-stay="1"]' }]);
  });

  it('confirms with "Got it", "OK", "Continue"; never "Cancel"', () => {
    for (const w of ['Got it', 'OK', 'Okay', 'Continue', 'Got it!', 'I understand']) expect(STAY_CONFIRM.test(w) && !STAY_NEVER.test(w)).toBe(true);
    for (const w of ['Cancel', 'Close', 'No', 'No thanks', 'Back']) expect(STAY_CONFIRM.test(w) && !STAY_NEVER.test(w)).toBe(false);
    expect(stayConfirmScript().startsWith('/* hexactra:stay-confirm */')).toBe(true);
  });
});
