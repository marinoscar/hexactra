// A slow sign-in waits instead of stalling (E58.9, #1223). The owner's run 90315963: the Sign in button spun for 90+ seconds while the agent
// re-read the page twenty times, stalled twice, escalated, and finished as failed. A page that never stops loading is retried once and then
// ends the run with the evidence (E59.11, #1317): the owner never takes over.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { BUSY_RETRY_TEXT, BUSY_WAIT_MS, BUSY_WAIT_SIGNIN_MS, STATIC_SIGNIN_MS, busyScript, registerSignInRetry, waitWhileBusy } from '../src/busy';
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

  it('a spinner forever on a page the harness cannot sign in to: 3 minutes, the model\'s one retry, then a failed run with the facts (E59.11)', async () => {
    const { run, at } = signInRun('forever');
    const t0 = at();
    const first = await call(run, click, { selector: '#signin', reason: 'sign in' });
    expect(first).toBe(`ok ${BUSY_RETRY_TEXT}`);
    expect(at() - t0).toBe(BUSY_WAIT_MS);
    expect(run.questions.opened).toEqual([]);
    expect(run.ctx.memory.stuckOnPage).toBe(true);
    // The model's retry: a real click again; the wait starts over, then the run ends as failed. Nobody is asked to take over.
    const second = await call(run, click, { selector: '#signin', reason: 'sign in again' });
    expect(at() - t0).toBe(2 * BUSY_WAIT_MS);
    const evidence = 'The page at www.att.example kept loading: 180 s after one action, then 180 s after a later action. The page\'s title now: "Page". It was not handed over to the owner.';
    expect(second).toBe(`ok ${evidence} The run ends here as failed.`);
    expect(run.questions.opened).toEqual([]);
    expect(run.ctx.state.stop).toBe('finish');
    expect(run.ctx.state.finished).toEqual({ success: false, result: evidence, stopReason: 'stalled', error: 'The page kept loading after the wait and a retry.' });
    expect(run.store.rows().filter((r) => r.action === 'page_kept_loading').map((r) => [r.summary, r.ok])).toEqual([[evidence, false]]);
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
    expect(s).not.toMatch(/innerText|textContent|\.value\b/);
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
    // The host's restart (E59.11): the browser comes back on a blank tab.
    const restarts: number[] = [];
    run.ctx.ext.hooks.restartBrowser = async () => {
      restarts.push(h.at());
      return { restarted: true, summary: 'Restarted the browser (the profile and its sign-ins are kept)' };
    };
    return { ...h, retry, typed, restarts, submits: () => submits, spin: () => (spinning = true) };
  }

  it('spins forever on the first submit and works on the second: a fresh browser, the page again, retype, real click; no question', async () => {
    const s = stuckSignIn(true);
    s.spin();
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    expect(out).toMatch(/^ The page was still loading after 90 s, so the run restarted the browser and opened the sign-in page again\. It typed the saved login again and clicked the sign-in button/);
    expect(s.restarts).toHaveLength(1);
    expect(s.typed).toEqual(['password']);
    expect(s.submits()).toBe(1);
    // The address that kept loading, read before the restart, is opened again.
    expect(s.run.browser.actions.filter((a) => a.type !== 'tabs')).toEqual([
      { type: 'navigate', url: 'https://www.att.example/signin' },
      { type: 'click', selector: SUBMIT_SELECTOR },
    ]);
    const notes = s.run.store.rows().filter((r) => r.action === 'busy_wait' || r.action === 'browser_restart');
    expect(notes.map((r) => [r.action, r.summary, r.ok])).toEqual([
      ['busy_wait', 'The page is still loading after 90 s (spinner; 0 changes seen).', false],
      ['browser_restart', 'Restarted the browser (the profile and its sign-ins are kept)', true],
    ]);
    expect(s.run.questions.opened).toEqual([]);
    expect(s.run.ctx.state.stop).toBeNull();
    expect(s.run.ctx.state.finished).toBeNull();
  });

  it('spins forever both times: one note per wait, then the run ends failed with site_blocked_signin and the evidence; no takeover', async () => {
    const s = stuckSignIn(false);
    s.spin();
    const t0 = s.at();
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    expect(s.at() - t0).toBe(2 * BUSY_WAIT_SIGNIN_MS);
    const evidence =
      'The sign-in at www.att.example did not complete: after Sign in was submitted, the page kept loading for 90 s. The run restarted the browser (same profile), opened the sign-in page again, typed the saved login again and submitted it again. After the next submit the page kept loading for 90 s. The page\'s title now: "Page". The site did not let this browser sign in; it was not asked to take over.';
    expect(out).toMatch(/The run ends here as failed\./);
    expect(s.run.store.rows().filter((r) => r.action === 'busy_wait' && r.ok === false)).toHaveLength(2);
    expect(s.run.store.rows().filter((r) => r.action === 'sign_in_blocked_site').map((r) => [r.summary, r.ok])).toEqual([[evidence, false]]);
    expect(s.run.questions.opened).toEqual([]);
    expect(s.run.ctx.state.stop).toBe('finish');
    expect(s.run.ctx.state.finished).toEqual({ success: false, result: evidence, stopReason: 'site_blocked_signin', error: 'The site www.att.example did not complete the sign-in (it kept loading after a retry).' });
    expect(s.run.ctx.memory.signInBlocked).toMatchObject({ why: 'loading' });
    expect(s.restarts).toHaveLength(1);
  });

  it('a retype that is refused ends the run at once with what was tried; no takeover', async () => {
    const s = stuckSignIn(true);
    s.spin();
    const retry = signInRetry(s.run.ctx as BrowserContext, { passwordSelector: '#password', retype: async () => 'refused: the password was already typed 3 times in this run' });
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry });
    expect(out).toMatch(/opened the sign-in page again but could not type the saved login again/);
    expect(s.submits()).toBe(0);
    expect(s.run.questions.opened).toEqual([]);
    expect(s.run.ctx.state.finished?.stopReason).toBe('site_blocked_signin');
  });

  it('no restart offered by the host: the retry runs in the browser as it is, and says so', async () => {
    const s = stuckSignIn(true);
    delete s.run.ctx.ext.hooks.restartBrowser;
    s.spin();
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    expect(out).toMatch(/^ The page was still loading after 90 s, so the run opened the sign-in page again\./);
    expect(s.run.store.rows().filter((r) => r.action === 'browser_restart')).toEqual([]);
  });

  it("run 780bf6ed's shape: the password typed without submit, the model clicks Sign in, it spins: the harness retries, then site_blocked_signin", async () => {
    const s = stuckSignIn(false);
    // What sign_in_with_saved_login does after typing the password with submit false (E59.11): the retry is the harness's for this site.
    registerSignInRetry(s.run.ctx as BrowserContext, 'www.att.example', s.retry);
    const act = s.run.browser.act.bind(s.run.browser);
    s.run.browser.act = async (action: Record<string, unknown>, ...rest: unknown[]) => {
      if (action.type === 'click' && action.selector === '#signin') s.spin();
      return (act as (...a: unknown[]) => Promise<never>)(action, ...rest);
    };
    await call(s.run, click, { selector: '#keepMeIn', reason: 'tick Keep me signed in' });
    const out = await call(s.run, click, { selector: '#signin', reason: 'submit the sign-in' });
    expect(out).toMatch(/The sign-in at www\.att\.example did not complete/);
    expect(s.run.questions.opened).toEqual([]);
    expect(s.run.ctx.state.finished?.stopReason).toBe('site_blocked_signin');
    expect(s.run.store.rows().map((r) => r.action)).toEqual(['click', 'click', 'busy_wait', 'browser_restart', 'navigate', 'click', 'busy_wait', 'sign_in_blocked_site']);
    expect(s.typed).toEqual(['password']);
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

  // E54.8 (#1480): the owner's runs 3b7b6edb, ec1b923e, f6ac3ddc and c6b48216. A sign-in that finished did so within 78 s; one whose spinner
  // never changed waited 180 s, twice, before site_blocked_signin. An unchanged page on such a sign-in is stuck after 45 s; any is cut at 90 s.
  it('an unchanged spinner both times: stuck after 45 s each, then site_blocked_signin, in about 1.5 minutes instead of 6 (E54.8)', async () => {
    const s = stuckSignIn(false);
    s.run.browser.busySig = () => 'https://www.att.example/signin|12|300|40';
    s.spin();
    const t0 = s.at();
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    expect(s.at() - t0).toBe(2 * (STATIC_SIGNIN_MS + 1_000));
    expect(out).toMatch(/The run ends here as failed\./);
    const waits = s.run.store.rows().filter((r) => r.action === 'busy_wait');
    expect(waits.map((r) => [r.summary, r.ok])).toEqual([
      ['The sign-in page showed a loading sign (spinner) and did not change for 45 s: treated as stuck after 46 s (0 changes seen).', false],
      ['The sign-in page showed a loading sign (spinner) and did not change for 45 s: treated as stuck after 46 s (0 changes seen).', false],
    ]);
    expect(s.restarts).toHaveLength(1);
    expect(s.submits()).toBe(1);
    expect(s.run.questions.opened).toEqual([]);
    expect(s.run.ctx.state.finished?.stopReason).toBe('site_blocked_signin');
    expect(s.run.ctx.state.finished?.result).toMatch(/the page kept loading for 46 s\. .* After the next submit the page kept loading for 46 s\./);
  });

  it('an unchanged spinner the first time, then the retry works: the retry runs after 46 s, not 3 minutes (E54.8)', async () => {
    const s = stuckSignIn(true);
    s.run.browser.busySig = () => 'same';
    s.spin();
    const t0 = s.at();
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    expect(out).toMatch(/^ The page was still loading after 46 s, so the run restarted the browser and opened the sign-in page again\./);
    expect(s.restarts).toEqual([t0 + STATIC_SIGNIN_MS + 1_000]);
    expect(s.run.ctx.state.finished).toBeNull();
  });

  it('a sign-in page that keeps changing waits up to 90 s, then the harness retries (E54.8)', async () => {
    const s = stuckSignIn(true);
    let n = 0;
    s.run.browser.busySig = () => `sig|${(n += 1)}`;
    s.spin();
    const t0 = s.at();
    const out = await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    expect(s.restarts).toEqual([t0 + BUSY_WAIT_SIGNIN_MS]);
    expect(out).toMatch(/^ The page was still loading after 90 s, so the run restarted/);
    expect(s.run.store.rows().find((r) => r.action === 'busy_wait')?.summary).toBe('The page is still loading after 90 s (spinner; 45 changes seen).');
  });

  it('a sign-in that finishes at 78 s while its page changes: loaded, no retry (the slowest real finish, run 3b7b6edb)', async () => {
    const { run, at } = signInRun(78_000);
    let n = 0;
    run.browser.busySig = () => `sig|${(n += 1)}`;
    let retried = 0;
    registerSignInRetry(run.ctx as BrowserContext, 'www.att.example', async () => {
      retried += 1;
      return { submitted: true, text: '' };
    });
    const t0 = at();
    const out = await call(run, click, { selector: '#signin', reason: 'sign in' });
    expect(out).toBe('ok (The page was loading for 78 s and has finished: look at it now.)');
    expect(at() - t0).toBe(78_000);
    expect(retried).toBe(0);
    expect(run.ctx.state.finished).toBeNull();
  });

  it('a sign-in that finishes in under 45 s on an unchanged page: loaded, as before (E54.8)', async () => {
    const { run } = signInRun(40_000);
    run.browser.busySig = () => 'same';
    registerSignInRetry(run.ctx as BrowserContext, 'www.att.example', async () => ({ submitted: true, text: '' }));
    const out = await call(run, click, { selector: '#signin', reason: 'sign in' });
    expect(out).toBe('ok (The page was loading for 40 s and has finished: look at it now.)');
    expect(run.ctx.state.finished).toBeNull();
  });

  it('the wait notes hold only the harness words and counts: no address, no page text (E54.8)', async () => {
    const s = stuckSignIn(false);
    s.run.browser.busySig = () => 'https://www.att.example/signin?user=someone|12|300|40';
    s.spin();
    await waitWhileBusy(s.run.ctx as BrowserContext, { retry: s.retry });
    for (const r of s.run.store.rows().filter((x) => x.action === 'busy_wait')) {
      expect(String(r.summary)).not.toMatch(/att\.example|signin\?|someone|https?:/);
    }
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
