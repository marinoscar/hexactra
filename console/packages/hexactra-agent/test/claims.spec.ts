// Human-facing text must match the steps (E59.11, #1317). Run 780bf6ed asked the owner to take over with "The agent waited 3 minutes, then
// reloaded it and tried again with real typing and a real click"; its steps show no reload and no retyping.
import { claimedActions, claimRefusalText, declinedEnd, stepEvidence, unbackedClaims, type StepFact } from '../src';

/** The steps of run 780bf6ed (the owner's export), as the store keeps them: action names and redacted arguments only. */
const RUN_780BF6ED: StepFact[] = [
  { kind: 'browser', action: 'fresh_start', ok: true, phase: 'done', summary: 'Started with a fresh browser (restarted it and closed 1 old tab); browser extension 0.2.0.240' },
  { kind: 'action', action: 'navigate', args: { url: 'https://www.att.com/acctmgmt/billing/mybillingcenter' }, ok: true, phase: 'done' },
  { kind: 'action', action: 'saved_logins', args: {}, ok: true, phase: 'done' },
  { kind: 'action', action: 'elements', args: { max_elements: 80 }, ok: true, phase: 'done' },
  { kind: 'note', action: 'saved_login_phase', ok: true, phase: 'done' },
  { kind: 'action', action: 'sign_in_with_saved_login', args: { ref: 'login-1', submit: false, password_selector: null, username_selector: '#userID' }, ok: true, phase: 'done' },
  { kind: 'action', action: 'click', args: { selector: '#continueFromUserLogin' }, ok: true, phase: 'done' },
  { kind: 'note', action: 'extension', ok: true, phase: 'done' },
  { kind: 'action', action: 'elements', args: { max_elements: 80 }, ok: true, phase: 'done' },
  { kind: 'observe', action: 'look', args: { screen: 'page' }, ok: true, phase: 'done' },
  { kind: 'action', action: 'click', args: { selector: '[data-hexactra-stay="1"]' }, ok: true, phase: 'done' },
  { kind: 'action', action: 'click', args: { selector: '[data-hexactra-stay-ok="1"]' }, ok: true, phase: 'done' },
  { kind: 'note', action: 'saved_login_phase', ok: true, phase: 'done' },
  { kind: 'action', action: 'sign_in_with_saved_login', args: { ref: 'login-1', submit: false, password_selector: '#password', username_selector: null }, ok: true, phase: 'done' },
  { kind: 'action', action: 'click', args: { selector: '#keepMeIn' }, ok: true, phase: 'done' },
  { kind: 'action', action: 'click', args: { selector: '#signin' }, ok: true, phase: 'done' },
  { kind: 'note', action: 'busy_wait', ok: false, phase: 'done' },
  { kind: 'observe', action: 'look', args: { screen: 'page' }, ok: true, phase: 'done' },
  { kind: 'action', action: 'click_at', args: { x: 958, y: 460 }, ok: true, phase: 'done' },
  { kind: 'note', action: 'busy_wait', ok: false, phase: 'done' },
];
const PROMPT_780BF6ED =
  'The signin.att.com page is stuck loading. The agent waited 3 minutes, then reloaded it and tried again with real typing and a real click, and it is still loading. Take over the browser to get past it, then press Done: the agent carries on from there.';

describe('a human-facing text is checked against the steps (E59.11)', () => {
  it("run 780bf6ed's takeover text claims a reload and a retry its steps do not show: refused", () => {
    expect(claimedActions(PROMPT_780BF6ED)).toEqual(['reload', 'retry']);
    expect(unbackedClaims(PROMPT_780BF6ED, RUN_780BF6ED)).toEqual(['reload', 'retry']);
    expect(claimRefusalText(['reload', 'retry'])).toMatch(/^Not asked: your question says the run reloaded the page and tried again, but the run's steps show no such action/);
  });

  it('the same text is fine once the steps show the reload and the retyping', () => {
    const retried: StepFact[] = [
      ...RUN_780BF6ED,
      { kind: 'browser', action: 'browser_restart', ok: true, phase: 'done' },
      { kind: 'action', action: 'navigate', args: { url: 'https://signin.att.com/' }, ok: true, phase: 'done' },
      { kind: 'action', action: 'sign_in_with_saved_login', args: { ref: 'login-1', password_selector: '#password', username_selector: null, submit: false, retry: true }, ok: true, phase: 'done' },
      { kind: 'action', action: 'click', args: { selector: '[data-hexactra-submit="1"]' }, ok: true, phase: 'done' },
    ];
    expect(unbackedClaims(PROMPT_780BF6ED, retried)).toEqual([]);
    expect(unbackedClaims('I restarted the browser and typed the password again.', retried)).toEqual([]);
  });

  it('each claim needs its own step: a second navigate is a reload, the same field typed twice a retype, the same target clicked twice a re-click', () => {
    const nav: StepFact = { kind: 'action', action: 'navigate', args: { url: 'https://a.example/' }, ok: true, phase: 'done' };
    expect(stepEvidence([nav]).has('reload')).toBe(false);
    expect(stepEvidence([nav, nav]).has('reload')).toBe(true);
    const type: StepFact = { kind: 'action', action: 'type', args: { selector: '#code' }, ok: true, phase: 'done' };
    expect(stepEvidence([type]).has('retype')).toBe(false);
    expect([...stepEvidence([type, type])].sort()).toEqual(['retry', 'retype']);
    const click: StepFact = { kind: 'action', action: 'click', args: { selector: '#go' }, ok: true, phase: 'done' };
    expect(stepEvidence([click, { ...click, args: { selector: '#other' } }]).has('reclick')).toBe(false);
    expect(stepEvidence([click, click]).has('reclick')).toBe(true);
    // A failed or unfinished step shows nothing.
    expect(stepEvidence([nav, { ...nav, ok: false }]).has('reload')).toBe(false);
    expect(stepEvidence([nav, { ...nav, phase: 'intent' }]).has('reload')).toBe(false);
    // The fresh start before the run is a restart only when it restarted, and never a second try.
    expect(stepEvidence([{ kind: 'browser', action: 'fresh_start', ok: true, summary: 'Kept the browser as it was: another session is using the same profile' }]).has('restart')).toBe(false);
    expect([...stepEvidence([RUN_780BF6ED[0]!])]).toEqual(['restart']);
  });

  it('only past claims count; a plan, a question or a negation claims nothing', () => {
    expect(claimedActions('Should I reload the page and try again?')).toEqual([]);
    expect(claimedActions('I will retry once the page loads.')).toEqual([]);
    expect(claimedActions('I did not reload the page, and I have not retried.')).toEqual([]);
    expect(claimedActions('Please enter the code sent to your phone.')).toEqual([]);
    expect(claimedActions('I re-typed the username, clicked Sign in again and refreshed.')).toEqual(['reload', 'retype', 'reclick']);
    expect(claimedActions('The run restarted the browser.')).toEqual(['restart']);
    expect(claimedActions('It retried twice.')).toEqual(['retry']);
  });

  it('a question with no claim is never refused', () => {
    expect(unbackedClaims('A CAPTCHA puzzle is on signin.att.com. Solve it, then press Done.', [])).toEqual([]);
  });
});

describe('a declined question ends the run (E59.11)', () => {
  it('a takeover or a question the owner declined ends it as failed, owner_declined', () => {
    expect(declinedEnd({ completed: false, outcome: 'cancelled', input: 'takeover' })).toEqual({ error: 'The owner declined to take over the browser, so the run ended here.', stopReason: 'owner_declined' });
    expect(declinedEnd({ completed: false, outcome: 'cancelled', input: 'text' })?.stopReason).toBe('owner_declined');
  });

  it('an answer, a denied or declined confirmation, an expired question and a declined connection call go on as before', () => {
    expect(declinedEnd({ completed: true, outcome: 'completed', input: 'takeover' })).toBeNull();
    expect(declinedEnd({ completed: true, outcome: 'completed', input: 'confirm' })).toBeNull();
    expect(declinedEnd({ completed: false, outcome: null, input: 'takeover' })).toBeNull();
    expect(declinedEnd({ completed: false, outcome: 'cancelled', input: 'confirm', connectionCall: true })).toBeNull();
    // A confirmation declined is its "no": the step is not done, and the run says so, as before.
    expect(declinedEnd({ completed: false, outcome: 'cancelled', input: 'confirm', kind: 'confirmation' })).toBeNull();
    expect(declinedEnd({ completed: false, outcome: 'cancelled', input: 'none', kind: 'confirmation' })).toBeNull();
  });
});
