// AT&T's "Heads up" dialog over Sign in (E58.28, #1287). The owner's run e4564a63: the model ticked "Keep me signed in" with its own click,
// nobody pressed "Got it", sign_in_with_saved_login typed the password and submitted under the dialog, Sign in spun for 180 s, the
// harness retry repeated the same thing, and the owner got a credentials card although the saved login was right.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { signInRetry, SUBMIT_SELECTOR } from '../src/sign-in-retry';
import { noteSignInBlocked, SIGN_IN_BLOCKED_SUMMARY, signInBlockedText } from '../src/sign-in-typing';
import { clearSignInCover, COVER_SELECTOR, coveredText, signInCoverScript, STAY_CONFIRM_SELECTOR, STAY_DIALOG, stayClickedScript, stayConfirmScript } from '../src/stay-signed-in';
import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';
import { requestHuman } from '../src/tools/request-human';
import { typeText } from '../src/tools/type';
import type { BrowserContext } from '../src/context';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = async (run: Run, tool: unknown, args: unknown) => {
  const out = await executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);
  run.ctx.state.stop = null;
  return out;
};
const card = { kind: 'login', prompt: 'AT&T is still showing its sign-in page', input: 'credentials', choices: null, options: null, constraints: null, confirm_label: null, deny_label: null, risk: null, remember_label: null, topic: null };
const sent = (run: Run) => run.browser.actions.filter((a) => a.type !== 'tabs');

function attRun(): Run {
  const run = fakeBrowserRun();
  run.browser.url = 'https://signin.att.example/login';
  (run.ctx.ext as { busySleep?: (ms: number) => Promise<void> }).busySleep = async () => undefined;
  return run;
}

describe('a tick by any path gets the dialog confirmed (E58.28)', () => {
  it("the model's own click on #keepMeIn: the box is ticked now, the \"Heads up\" dialog gets a real click on Got it", async () => {
    const run = attRun();
    run.browser.stayClicked = true;
    run.browser.stayConfirm = [false, true];
    const out = await call(run, click, { selector: '#keepMeIn', reason: 'keep me signed in' });
    expect(out).toMatch(/^ok The box opened a "keep me signed in" dialog, and the run confirmed it/);
    expect(sent(run)).toEqual([
      { type: 'click', selector: '#keepMeIn' },
      { type: 'click', selector: STAY_CONFIRM_SELECTOR },
    ]);
    expect(run.browser.stayClickedReads).toBe(1);
  });

  it('the script click of the run (covered by ngb-modal-window) is looked at too, whatever the selector says', async () => {
    const run = attRun();
    run.browser.results.set('click', { method: 'synthetic', why: 'covered', top: 'ngb-modal-window.d-block.fixed', disabled: false });
    run.browser.stayClicked = true;
    run.browser.stayConfirm = [true];
    const out = await call(run, click, { selector: '#cb-17', reason: 'tick the box' });
    expect(out).toMatch(/the run confirmed it/);
    expect(sent(run).map((a) => a.selector)).toEqual(['#cb-17', STAY_CONFIRM_SELECTOR]);
  });

  it('a box that is not a stay box, or not ticked now: nothing more is clicked', async () => {
    const run = attRun();
    expect(await call(run, click, { selector: '#keepMeIn', reason: 'untick' })).toBe('ok');
    expect(sent(run)).toEqual([{ type: 'click', selector: '#keepMeIn' }]);
  });

  it('an ordinary click asks the page nothing more (no read, the trace as before)', async () => {
    const run = attRun();
    expect(await call(run, click, { selector: '#signin', reason: 'sign in' })).toBe('ok');
    expect(run.browser.stayClickedReads).toBe(0);
  });

  it('only a dialog about staying signed in is confirmed after a click nobody marked dialogs for', () => {
    expect(STAY_DIALOG.test('Heads up This feature reduces the need to sign in again on this device. Cancel Got it')).toBe(true);
    expect(STAY_DIALOG.test('We use cookies. OK')).toBe(false);
    expect(stayConfirmScript(true)).toMatch(/const relaxed = true;/);
    expect(stayConfirmScript()).toMatch(/const relaxed = false;/);
    expect(stayClickedScript('#keepMeIn').startsWith('/* hexactra:stay-clicked */')).toBe(true);
  });
});

describe('never submit a sign-in under a dialog (E58.28)', () => {
  it('type_text with submit: the dialog over Sign in is confirmed first, then the field is typed and submitted', async () => {
    const run = attRun();
    run.browser.cover = [{ covered: true, act: 'confirm', title: 'Heads up' }, { covered: false }];
    expect(await call(run, typeText, { selector: '#userID', text: 'owner@example.com', submit: true })).toBe('ok');
    expect(sent(run)).toEqual([
      { type: 'click', selector: COVER_SELECTOR },
      { type: 'type', selector: '#userID', text: 'owner@example.com', clear: true, submit: true },
    ]);
  });

  it('a dialog that cannot be cleared: nothing is typed, the model is told which dialog', async () => {
    const run = attRun();
    run.browser.cover = [{ covered: true, act: null, title: 'Heads up' }];
    expect(await call(run, typeText, { selector: '#password', text: 'x', submit: true })).toBe(coveredText('Heads up'));
    expect(coveredText('Heads up')).toMatch(/^A dialog covers Sign in: Heads up\. Nothing was typed or submitted\./);
    expect(sent(run)).toEqual([]);
  });

  it('a close control that does not close it: three tries, then the model is told', async () => {
    const run = attRun();
    run.browser.cover = [{ covered: true, act: 'close', title: 'Offers' }];
    expect(await clearSignInCover(run.ctx as BrowserContext, '#password')).toEqual({ ok: false, title: 'Offers' });
    expect(sent(run)).toHaveLength(3);
  });

  it('typing that does not submit, or a field that is not a sign-in, asks nothing', async () => {
    const run = attRun();
    await call(run, typeText, { selector: '#password', text: 'x', submit: false });
    await call(run, typeText, { selector: '#search', text: 'bill', submit: true });
    expect(run.browser.coverReads).toBe(0);
  });

  it('the cover script reads only a dialog name out, and never presses Accept or Open', () => {
    const s = signInCoverScript('#password');
    expect(s.startsWith('/* hexactra:sign-in-cover */')).toBe(true);
    expect(s).toMatch(/slice\(0, 80\)/);
    expect(s).toMatch(/const commits = \/accept\|allow\|agree\|open/);
  });
});

describe('the harness retry does not repeat the same failure, and no needless card (E58.28)', () => {
  function retryRun(cover: Array<{ covered: boolean; act?: 'confirm' | 'close' | null; title?: string }>) {
    const run = attRun();
    run.browser.cover = cover;
    const act = run.browser.act.bind(run.browser);
    run.browser.act = async (action: Record<string, unknown>, ...rest: unknown[]) => {
      if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:field-empty */')) return { id: 'op', state: 'succeeded', result: { type: 'object', value: { empty: true } } };
      if (action.type === 'evaluate' && String(action.script).startsWith('/* hexactra:submit-control */')) return { id: 'op', state: 'succeeded', result: { type: 'object', value: { found: true } } };
      return (act as (...a: unknown[]) => Promise<never>)(action, ...rest);
    };
    return run;
  }

  it('the dialog over Sign in after the reload is confirmed before the retry clicks Sign in', async () => {
    const run = retryRun([{ covered: true, act: 'confirm', title: 'Heads up' }, { covered: false }]);
    const done = await signInRetry(run.ctx as BrowserContext, { passwordSelector: '#password', retype: async () => null })();
    expect(done.submitted).toBe(true);
    expect(sent(run).map((a) => a.selector ?? a.type)).toEqual(['navigate', COVER_SELECTOR, SUBMIT_SELECTOR]);
  });

  it('a dialog that cannot be cleared: no submit under it; the model is told and the run remembers why', async () => {
    const run = retryRun([{ covered: true, act: null, title: 'Heads up' }]);
    const done = await signInRetry(run.ctx as BrowserContext, { passwordSelector: '#password', retype: async () => null })();
    expect(done).toEqual({ submitted: true, how: 'covered', text: coveredText('Heads up') });
    expect(sent(run).map((a) => a.selector ?? a.type)).toEqual(['navigate']);
    expect(run.ctx.memory.signInBlocked).toMatchObject({ why: 'dialog', title: 'Heads up' });
  });

  it('a saved login typed and checked, blocked by a dialog or a spinner: the credentials card is refused once, with the real reason', async () => {
    const run = attRun();
    noteSignInBlocked(run.ctx as BrowserContext, 'loading');
    const out = await call(run, requestHuman, card);
    expect(out).toBe(signInBlockedText({ why: 'loading' }));
    expect(out).toMatch(/Do not ask the owner for them/);
    expect(run.questions.opened).toEqual([]);
    expect(run.store.rows().map((r) => r.summary)).toContain(SIGN_IN_BLOCKED_SUMMARY);
    // Once a run: the next card is the owner's.
    expect(await call(run, requestHuman, card)).toBe('Waiting for the person.');
    expect(run.questions.opened).toHaveLength(1);
  });

  it('nothing blocked: the card is asked as before', async () => {
    const run = attRun();
    expect(await call(run, requestHuman, card)).toBe('Waiting for the person.');
  });
});
