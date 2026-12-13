// A loading sign that never changes is not loading (#1361). The owner's run 2cac271d: after a click on a menu, a progress bar stayed on a
// page that had finished, and the run waited the whole three minutes before it signed out. A page whose address, DOM, elements and network
// requests all stay the same for 15 s is treated as loaded; a sign-in is never treated as loaded (on a host a saved login was typed on, it is
// treated as stuck after 45 s instead, E54.8, #1480).
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { BUSY_RETRY_TEXT, BUSY_WAIT_MS, BUSY_WAIT_SIGNIN_MS, STATIC_SIGNIN_MS, registerSignInRetry } from '../src/busy';
import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = (run: Run, tool: unknown, args: unknown) => executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);

function busyRun(why: string, sig: () => string | null, url = 'https://www.social.example/feed') {
  let now = 1_000_000;
  const run = fakeBrowserRun({ ports: { clock: { now: () => now } } } as never);
  run.browser.url = url;
  (run.ctx.ext as { busySleep?: (ms: number) => Promise<void> }).busySleep = async (ms) => {
    now += ms;
  };
  run.browser.busy = () => why;
  run.browser.busySig = sig;
  return { run, at: () => now };
}

describe('a loading sign that does not change (#1361)', () => {
  it('a progress bar on a page that never changes: treated as loaded after 15 s, not 3 minutes', async () => {
    const { run, at } = busyRun('progress', () => 'https://www.social.example/feed|5120|900|64');
    const t0 = at();
    const out = await call(run, click, { selector: '#me', reason: 'open the menu' });
    expect(out).toBe('ok (The page showed a loading sign for 16 s but nothing on it changed: look at it now.)');
    expect(at() - t0).toBe(16_000);
    expect(run.ctx.memory.stuckOnPage).toBeFalsy();
    expect((run.ctx.memory as { busy?: unknown }).busy).toBeUndefined();
    expect(run.store.rows().map((r) => r.summary)).toContain('Waited 16 s: the page showed a loading sign (progress) but did not change for 15 s, so it was treated as loaded.');
  });

  it('a page that keeps changing keeps the whole wait', async () => {
    let n = 0;
    const { run, at } = busyRun('spinner', () => `https://www.social.example/feed|${(n += 1)}|900|64`);
    const t0 = at();
    expect(await call(run, click, { selector: '#go', reason: 'go' })).toBe(`ok ${BUSY_RETRY_TEXT}`);
    expect(at() - t0).toBe(BUSY_WAIT_MS);
  });

  it('a document still loading keeps the whole wait, even unchanged', async () => {
    const { run, at } = busyRun('loading', () => 'same');
    const t0 = at();
    await call(run, click, { selector: '#go', reason: 'go' });
    expect(at() - t0).toBe(BUSY_WAIT_MS);
  });

  it('a page that cannot give its signature keeps the whole wait', async () => {
    const { run, at } = busyRun('spinner', () => null);
    const t0 = at();
    await call(run, click, { selector: '#go', reason: 'go' });
    expect(at() - t0).toBe(BUSY_WAIT_MS);
  });

  it('a sign-in page (a password field shows) keeps the whole wait', async () => {
    const { run, at } = busyRun('spinner', () => 'same', 'https://www.att.example/signin');
    run.browser.busyPassword = true;
    const t0 = at();
    expect(await call(run, click, { selector: '#signin', reason: 'sign in' })).toBe(`ok ${BUSY_RETRY_TEXT}`);
    expect(at() - t0).toBe(BUSY_WAIT_MS);
  });

  it('a host a saved login was typed on is never treated as loaded: an unchanged page is stuck after 45 s, then the harness retries (E54.8)', async () => {
    const { run, at } = busyRun('spinner', () => 'same', 'https://www.att.example/signin');
    registerSignInRetry(run.ctx as never, 'www.att.example', async () => ({ submitted: false, text: '' }));
    const t0 = at();
    await call(run, click, { selector: '#signin', reason: 'sign in' });
    expect(at() - t0).toBe(STATIC_SIGNIN_MS + 1_000);
    expect(at() - t0).toBeLessThan(BUSY_WAIT_SIGNIN_MS);
    const summaries = run.store.rows().map((r) => r.summary);
    expect(summaries.some((t) => /treated as loaded/.test(String(t)))).toBe(false);
    expect(summaries).toContain('The sign-in page showed a loading sign (spinner) and did not change for 45 s: treated as stuck after 46 s (0 changes seen).');
    expect(run.ctx.state.finished?.stopReason).toBe('site_blocked_signin');
  });
});
