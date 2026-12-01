// A sign-in that failed because of our typing is typed again, not asked again (E58.25, #1272). The owner's Marriott run 3355d2c2: the
// `type` into `#\:r9\:-email` crashed, the agent improvised with click_at, key and type_keys, the site said "incorrect" and the owner
// got three more sign-in cards. And `wait_for` waited 15 s for a Sign in button the page had already left.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { SIGN_IN_RETYPE_SUMMARY, SIGN_IN_RETYPE_TEXT } from '../src/sign-in-typing';
import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';
import { GONE_WAIT_MS, goneText, waitFor } from '../src/tools/observe';
import { requestHuman } from '../src/tools/request-human';
import { typeKeys, typeText } from '../src/tools/type';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = async (run: Run, tool: unknown, args: unknown) => {
  const out = await executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);
  run.ctx.state.stop = null;
  return out;
};
const card = { kind: 'login', prompt: 'Sign in to Marriott', input: 'credentials', choices: null, options: null, constraints: null, confirm_label: null, deny_label: null, risk: null, remember_label: null, topic: null };
const EMAIL = '#\\:r9\\:-email';

describe('a sign-in typed without the check is typed again before the owner is asked again (E58.25)', () => {
  it('the owner\'s run: a failed type, then type_keys, then "incorrect": the next card is refused once with a retype instruction', async () => {
    const run = fakeBrowserRun();
    expect(await call(run, requestHuman, card)).toBe('Waiting for the person.');
    run.browser.failNext = { state: 'failed', error: 'the page script failed before it changed anything (the selector may not be valid CSS, or the page changed while it ran): nothing was typed or clicked' };
    await call(run, typeText, { selector: EMAIL, text: 'owner@example.com', submit: false });
    await call(run, typeKeys, { text: 'owner@example.com' });
    expect(run.ctx.memory.signInTyping).toMatchObject({ unchecked: true });
    // The site said "incorrect": no new card, a retype instruction and a trace note.
    expect(await call(run, requestHuman, { ...card, prompt: 'Marriott says incorrect' })).toBe(SIGN_IN_RETYPE_TEXT);
    expect(run.questions.opened).toHaveLength(1);
    expect(run.store.rows().map((r) => r.summary)).toContain(SIGN_IN_RETYPE_SUMMARY);
    // Once a run: a checked typing that is still rejected is the owner's to fix.
    expect(await call(run, requestHuman, { ...card, prompt: 'Marriott says incorrect again' })).toBe('Waiting for the person.');
    expect(run.questions.opened).toHaveLength(2);
  });

  it('a password-only card on a login is held the same way', async () => {
    const run = fakeBrowserRun();
    await call(run, requestHuman, card);
    await call(run, typeKeys, { text: 'owner@example.com' });
    expect(await call(run, requestHuman, { ...card, input: 'secret', prompt: 'The password, please' })).toBe(SIGN_IN_RETYPE_TEXT);
  });

  it('a sign-in typed with the check that the site rejects asks the owner (what was typed was what was given)', async () => {
    const run = fakeBrowserRun();
    await call(run, requestHuman, card);
    run.browser.results.set('type', { landed: true });
    expect(await call(run, typeText, { selector: EMAIL, text: 'owner@example.com', submit: false })).toBe('ok');
    expect(run.ctx.memory.signInTyping).toMatchObject({ unchecked: false });
    expect(await call(run, requestHuman, { ...card, prompt: 'Marriott says incorrect' })).toBe('Waiting for the person.');
    expect(run.questions.opened).toHaveLength(2);
  });

  it('a failed typing put right by a checked typing into the same field asks the owner', async () => {
    const run = fakeBrowserRun();
    await call(run, requestHuman, card);
    run.browser.failNext = { state: 'failed', error: 'no element matches; nothing was typed' };
    await call(run, typeText, { selector: EMAIL, text: 'owner@example.com', submit: false });
    run.browser.results.set('type', { landed: true, retyped: true });
    expect(await call(run, typeText, { selector: EMAIL, text: 'owner@example.com', submit: false })).toMatch(/typed again with real keys/);
    expect(run.ctx.memory.signInTyping).toMatchObject({ unchecked: false });
    expect(await call(run, requestHuman, { ...card, prompt: 'Marriott says incorrect' })).toBe('Waiting for the person.');
  });

  it('typing before any sign-in card changes nothing: the first card is asked, and the memory has no sign-in field', async () => {
    const run = fakeBrowserRun();
    await call(run, typeKeys, { text: 'hello' });
    expect(run.ctx.memory.signInTyping).toBeUndefined();
    expect(await call(run, requestHuman, card)).toBe('Waiting for the person.');
  });
});

describe('wait_for a control the run already clicked returns early when it is gone (E58.25)', () => {
  it('the Sign in button clicked before: a 2 s wait, then "gone" instead of 15 s', async () => {
    const run = fakeBrowserRun();
    await call(run, click, { selector: 'button[data-testid="sign-in-btn-submit"]', reason: 'sign in' });
    run.browser.failNext = { state: 'failed', error: 'timed out waiting for button[data-testid="sign-in-btn-submit"]' };
    const out = await call(run, waitFor, { selector: 'button[data-testid="sign-in-btn-submit"]' });
    expect(out).toBe(goneText('button[data-testid="sign-in-btn-submit"]'));
    expect(run.browser.actions.filter((a) => a.type === 'wait_for')).toEqual([{ type: 'wait_for', selector: 'button[data-testid="sign-in-btn-submit"]', timeout_ms: GONE_WAIT_MS }]);
  });

  it('a selector never clicked waits the full 15 s as before', async () => {
    const run = fakeBrowserRun();
    await call(run, waitFor, { selector: '#results' });
    expect(run.browser.actions.filter((a) => a.type === 'wait_for')).toEqual([{ type: 'wait_for', selector: '#results', timeout_ms: 15_000 }]);
  });
});
