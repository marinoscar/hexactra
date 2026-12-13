// Site sign-in routines (E59.1, #1292): learned only from a clean run's recorded steps, replayed through ports with no model, and a mismatch
// names the step and why. The fixtures are the owner's two sites (att.com, marriott.com), modelled on their run exports.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  checkSignInRoutine,
  clickRole,
  learnSignInRoutine,
  NEVER_SUBMITS,
  readSignInRoutine,
  replayLine,
  replaySignInRoutine,
  selectorCandidates,
  type RecordedStep,
  type RoutineAction,
  type RoutinePorts,
  type SignInRoutine,
} from '../src/sign-in';

interface Fixture {
  site: string;
  login: string;
  steps: RecordedStep[];
}
const fixture = (name: string): Fixture => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'sign-in', name), 'utf8')) as Fixture;
const learned = (f: Fixture) => {
  const r = learnSignInRoutine(f);
  if (!r.ok) throw new Error(r.reason);
  return r.routine;
};
const step = (seq: number, kind: string, action: string | null, args: Record<string, unknown> | null = null, ok = true, summary: string | null = null): RecordedStep => ({ seq, kind, action, args, ok, summary });

describe('learning a sign-in routine from a clean run', () => {
  it('AT&T: the user ID page, then the password page (the stay box and its "Heads up" dialog are the saved-login tool\'s own)', () => {
    const r = learned(fixture('att.steps.json'));
    expect(r).toEqual({
      format: 1,
      site: 'att.com',
      login: 'AT&T',
      code: 'none',
      waitMs: 13_000,
      steps: [
        { kind: 'username', selectors: ['#userID', ...selectorCandidates('', 'username')], submit: true },
        { kind: 'password', selectors: ['#password', 'input[type="password"]'], submit: true },
      ],
    });
    // The run's own clicks after the sign-in (the billing link) are not part of it.
    expect(JSON.stringify(r)).not.toContain('link-');
  });

  it('Marriott: both fields with React ids, Sign in, the email method, send the code, the emailed code, skip, verify', () => {
    const r = learned(fixture('marriott.steps.json'));
    expect(r.code).toBe('email');
    expect(r.login).toBe('www.marriott.com');
    expect(r.steps.map((s) => [s.kind, s.role ?? null, s.selectors[0]])).toEqual([
      ['login', null, '#\\:r9\\:-email'],
      ['click', 'submit', 'button[data-testid="sign-in-btn-submit"]'],
      ['click', 'code_method', '#email'],
      ['click', 'send_code', 'button[data-testid="send-code-btn"]'],
      ['email_code', null, '#\\:rc\\:'],
      ['click', 'skip', '#skip-verification'],
      ['click', 'verify', 'button[data-testid="verify-button"]'],
    ]);
    // A React id changes between page loads: the stable part is kept as a candidate.
    expect(r.steps[0]!.selectors[1]).toBe('input[id$="-email"]');
    expect(r.steps[0]!.passwordSelectors!.slice(0, 2)).toEqual(['#\\:r9\\:-password', 'input[id$="-password"]']);
    expect(r.steps[4]!.selectors).toContain('input[autocomplete="one-time-code"]');
    expect(checkSignInRoutine(r)).toEqual([]);
  });

  it('holds no value: only selectors, a label and the busy waits', () => {
    for (const f of [fixture('att.steps.json'), fixture('marriott.steps.json')]) {
      const text = JSON.stringify(learned(f));
      expect(text).not.toMatch(/login-1|example\.test|o•••|Waited|2026-/);
    }
  });

  it.each([
    ['a question to a person during the sign-in', (s: RecordedStep[]) => [...s.slice(0, 6), step(6.5, 'handoff', null, { kind: 'login', input: 'credentials' }), ...s.slice(6)], 'the run asked a person during the sign-in'],
    ['a question to a person before it', (s: RecordedStep[]) => [step(0.5, 'handoff', null, { kind: 'login' }), ...s], 'the run asked a person before it signed in'],
    ['a click by position', (s: RecordedStep[]) => [...s.slice(0, 6), step(6.5, 'action', 'click_at', { x: 785, y: 439 }), ...s.slice(6)], 'click_at during the sign-in'],
    ['typed text', (s: RecordedStep[]) => [...s.slice(0, 6), step(6.5, 'action', 'type', { selector: '#x', text_length: 4 }), ...s.slice(6)], 'type during the sign-in'],
    ['a failed step', (s: RecordedStep[]) => s.map((x) => (x.seq === 9 ? { ...x, ok: false } : x)), 'sign_in_with_saved_login did not work during the sign-in'],
    ['a sign-in that kept loading', (s: RecordedStep[]) => s.map((x) => (x.seq === 10 ? { ...x, ok: false, summary: 'The page is still loading after 180 s (spinner).' } : x)), 'the sign-in kept loading'],
    ['the password typed twice', (s: RecordedStep[]) => [...s.slice(0, 9), step(9.5, 'action', 'sign_in_with_saved_login', { ref: 'login-1', submit: true, password_selector: '#password', username_selector: null }), ...s.slice(9)], 'the password was typed more than once'],
    ['the harness retry', (s: RecordedStep[]) => [...s.slice(0, 9), step(9.5, 'action', 'sign_in_with_saved_login', { ref: 'login-1', submit: false, password_selector: '#password', username_selector: null, retry: true }), ...s.slice(9)], 'the sign-in had to be retried'],
    ['a click on something that is not a sign-in control', (s: RecordedStep[]) => [...s.slice(0, 6), step(6.5, 'action', 'click', { selector: '#payNow' }), ...s.slice(6)], 'a click during the sign-in that is not a sign-in control'],
    ['no saved-login typing at all', (s: RecordedStep[]) => s.filter((x) => x.action !== 'sign_in_with_saved_login'), 'the run did not sign in with a saved login'],
  ])('is not learned from a run with %s', (_what, change, reason) => {
    const f = fixture('att.steps.json');
    expect(learnSignInRoutine({ ...f, steps: change(f.steps) })).toEqual({ ok: false, reason });
  });

  // E61.18 (#1485): owner run f8c06da9. The teaching run typed the saved login without submitting, then pressed Sign in by position, so the
  // routine was "type and never submit": every replay missed ("still on the sign-in page"), retired after three, and was learned again.
  it('is not learned when the password is typed without a submit and the run then submitted by an action it cannot repeat', () => {
    const steps = [
      step(1, 'action', 'saved_logins', {}),
      step(2, 'action', 'sign_in_with_saved_login', { ref: 'login-1', submit: false, username_selector: '#\\:r9\\:-email', password_selector: '#\\:r9\\:-password' }),
      step(3, 'action', 'click_at', { x: 1551, y: 738 }),
      step(4, 'action', 'text', { selector: 'body' }),
      step(5, 'action', 'click', { selector: '#payNow' }),
    ];
    expect(learnSignInRoutine({ site: 'marriott.com', login: 'www.marriott.com', steps })).toEqual({ ok: false, reason: NEVER_SUBMITS });
  });

  // E61.19 (#1486): the same run, as recorded. The position click right after the unsubmitted typing was answered by a page load, then the
  // code method, the send button and the emailed code followed: the click is learned as the typing's own submit (Enter), never as a position.
  it('learns a position click that submitted the typed login as the login\'s own submit', () => {
    const steps = [
      step(1, 'plan', 'plan'),
      step(2, 'action', 'saved_logins', {}),
      step(3, 'action', 'sign_in_with_saved_login', { submit: false, username_selector: '#\\:r9\\:-email', password_selector: '#\\:r9\\:-password' }),
      step(4, 'note', 'sign_in_routine', {}, false),
      step(5, 'plan', 'plan'),
      step(6, 'action', 'click_at', { x: 1551, y: 738 }),
      step(7, 'note', 'busy_wait', {}, true, 'Waited 2 s for the page to finish loading.'),
      step(8, 'action', 'text', { selector: 'body' }),
      step(9, 'action', 'click', { selector: '#email' }),
      step(10, 'action', 'click', { selector: 'button[data-testid="send-code-btn"]' }),
      step(11, 'note', 'busy_wait', {}, true, 'Waited 2 s for the page to finish loading.'),
      step(12, 'action', 'type_email_code', { submit: true, selector: 'input' }),
      step(13, 'action', 'click_at', { x: 1685, y: 575 }),
      step(14, 'action', 'click', { selector: 'button[data-testid="verify-button"]' }),
    ];
    const r = learned({ site: 'marriott.com', login: 'www.marriott.com', steps });
    expect(r.steps.map((s) => [s.kind, s.kind === 'click' ? s.role : s.submit])).toEqual([
      ['login', true],
      ['click', 'code_method'],
      ['click', 'send_code'],
      ['email_code', true],
    ]);
    expect(r.code).toBe('email');
    expect(checkSignInRoutine(r)).toEqual([]);
    // No coordinate reaches the routine.
    expect(JSON.stringify(r)).not.toMatch(/1551|738|click_at|"x"|"y"/);
  });

  it('learns a position click straight into an emailed code as the submit; a click by mark counts the same', () => {
    const steps = [
      step(1, 'action', 'sign_in_with_saved_login', { submit: false, username_selector: '#user', password_selector: '#pass' }),
      step(2, 'action', 'click_mark', { mark: 7 }),
      step(3, 'action', 'type_email_code', { submit: true, selector: '#otp' }),
    ];
    const r = learned({ site: 'example.com', login: 'Example', steps });
    expect(r.steps[0]).toMatchObject({ kind: 'login', submit: true });
    expect(r.steps).toHaveLength(2);
  });

  it.each([
    ['no page load and no code after it', [step(3, 'action', 'text', { selector: 'body' }), step(4, 'action', 'click', { selector: '#payNow' })]],
    ['a page load that did not finish', [step(3, 'note', 'busy_wait', {}, false, 'Waited 180 s for the page to finish loading.')]],
    ['a code step that failed', [step(3, 'action', 'type_email_code', { selector: '#otp' }, false)]],
    ['a click that did not work', []],
  ])('does not learn a position click as the submit with %s', (name, after) => {
    const ok = name !== 'a click that did not work';
    const steps = [
      step(1, 'action', 'sign_in_with_saved_login', { submit: false, username_selector: '#user', password_selector: '#pass' }),
      step(2, 'action', 'click_at', { x: 10, y: 20 }, ok),
      ...(ok ? after : [step(3, 'note', 'busy_wait', {}, true, 'Waited 2 s for the page to finish loading.')]),
    ];
    expect(learnSignInRoutine({ site: 'example.com', login: 'Example', steps }).ok).toBe(false);
  });

  it('does not learn a position click as the submit when another action came between the typing and it', () => {
    const steps = [
      step(1, 'action', 'sign_in_with_saved_login', { submit: false, username_selector: '#user', password_selector: '#pass' }),
      step(2, 'action', 'click', { selector: '#continue' }),
      step(3, 'action', 'click_at', { x: 10, y: 20 }),
      step(4, 'note', 'busy_wait', {}, true, 'Waited 2 s for the page to finish loading.'),
    ];
    const r = learned({ site: 'example.com', login: 'Example', steps });
    expect(r.steps).toEqual([expect.objectContaining({ kind: 'login', submit: false }), expect.objectContaining({ kind: 'click', role: 'continue' })]);
  });

  it('a password typed without a submit is fine when a sign-in click or a code follows it; only a stay box after it is not', () => {
    const base: SignInRoutine = learned(fixture('marriott.steps.json'));
    expect(checkSignInRoutine(base)).toEqual([]);
    const typeOnly = { ...base, code: 'none' as const, steps: [base.steps[0]!] };
    expect(checkSignInRoutine(typeOnly)).toContain(NEVER_SUBMITS);
    const stayOnly = { ...typeOnly, steps: [base.steps[0]!, { kind: 'click' as const, selectors: ['#remember-me'], role: 'stay' as const }] };
    expect(checkSignInRoutine(stayOnly)).toContain(NEVER_SUBMITS);
    const withCode = { ...base, steps: [base.steps[0]!, base.steps[4]!] };
    expect(checkSignInRoutine(withCode)).not.toContain(NEVER_SUBMITS);
    // A stored routine of that shape is not offered for replay.
    expect(readSignInRoutine(typeOnly)).toBeNull();
  });

  it('a question after the sign-in ended (the run asked about a payment) does not undo it', () => {
    const f = fixture('att.steps.json');
    const r = learnSignInRoutine({ ...f, steps: [...f.steps.slice(0, 11), step(11.5, 'handoff', null, { kind: 'confirm' }), ...f.steps.slice(11)] });
    expect(r.ok).toBe(true);
  });
});

describe('the words of a control', () => {
  it.each([
    ['button[data-testid="sign-in-btn-submit"]', 'submit'],
    ['#continue', 'continue'],
    ['button[data-testid="send-code-btn"]', 'send_code'],
    ['#skip-verification', 'skip'],
    ['button[data-testid="verify-button"]', 'verify'],
    ['#keepMeIn', 'stay'],
    ['#gotit', 'dialog'],
    ['#email', 'code_method'],
    ['#payNow', null],
    ['button.btnPay', null],
    ['#sign-out', null],
    ['#send-message', null],
    ['#delete-account', null],
    ['#link-\\:ro\\:', null],
    ['[aria-label="dropdown activity-filter"]', null],
  ])('%s → %s', (sel, role) => {
    expect(clickRole(sel)).toBe(role);
  });

  it('a stored routine whose click reads as a payment is refused', () => {
    const r = learned(fixture('att.steps.json'));
    const bad: SignInRoutine = { ...r, steps: [...r.steps, { kind: 'click', selectors: ['#pay-bill'], role: 'submit' }] };
    expect(checkSignInRoutine(bad)).toContain('step 3 clicks something that is not a sign-in control');
    expect(readSignInRoutine(bad)).toBeNull();
  });

  it('a stored routine with secret-looking text is refused', () => {
    const r = learned(fixture('att.steps.json'));
    expect(checkSignInRoutine({ ...r, login: '4242 4242 4242 4242' })).toContain('the routine holds a value that looks like secret material');
    expect(checkSignInRoutine({ ...r, steps: [{ kind: 'type', selectors: ['#x'] }] })).toEqual(['the routine is not well formed']);
  });
});

/** A page as the ports see it: which selectors are on screen now, what each action does to it, and what failed. */
function page(start: string[], on: Record<string, (p: Set<string>) => void>, fail: Record<string, string> = {}) {
  const shown = new Set(start);
  const acts: RoutineAction[] = [];
  const ports: RoutinePorts = {
    find: async (sels) => sels.find((s) => shown.has(s)) ?? null,
    gone: async (sels) => !sels.some((s) => shown.has(s)),
    act: async (a) => {
      acts.push(a);
      const key = a.kind === 'login' ? `login:${a.username ?? ''}:${a.password ?? ''}` : `${a.kind}:${a.selector}`;
      if (fail[key]) return { ok: false, text: fail[key] };
      on[key]?.(shown);
      return { ok: true };
    },
  };
  return { shown, acts, ports };
}
const swap = (from: string[], to: string[]) => (p: Set<string>) => {
  for (const s of from) p.delete(s);
  for (const s of to) p.add(s);
};

describe('replaying a routine', () => {
  const att = () => learned(fixture('att.steps.json'));
  const marriott = () => learned(fixture('marriott.steps.json'));

  it('AT&T: types the user ID, then the password, and the sign-in field goes', async () => {
    const p = page(['#userID'], { 'login:#userID:': swap(['#userID'], ['#password']), 'login::#password': swap(['#password'], ['#bill']) });
    const r = await replaySignInRoutine(att(), p.ports);
    expect(r).toEqual({ kind: 'signed_in', steps: 2 });
    expect(p.acts).toEqual([
      { kind: 'login', username: '#userID', password: null, submit: true },
      { kind: 'login', username: null, password: '#password', submit: true },
    ]);
    expect(replayLine('att.com', r)).toBe('Signed in with the routine for att.com (no model calls)');
  });

  it('AT&T remembered the user ID: the password page is already there, and the username step is passed over', async () => {
    const p = page(['#password'], { 'login::#password': swap(['#password'], []) });
    expect(await replaySignInRoutine(att(), p.ports)).toEqual({ kind: 'signed_in', steps: 2 });
    expect(p.acts).toHaveLength(1);
  });

  it('Marriott: new React ids on this load are found by their stable part; the emailed code; the optional skip is passed over when absent', async () => {
    const p = page(['input[id$="-email"]', 'input[id$="-password"]', 'button[data-testid="sign-in-btn-submit"]'], {
      'click:button[data-testid="sign-in-btn-submit"]': swap(['input[id$="-email"]', 'input[id$="-password"]', 'button[data-testid="sign-in-btn-submit"]'], ['#email', 'button[data-testid="send-code-btn"]']),
      'click:button[data-testid="send-code-btn"]': swap(['#email', 'button[data-testid="send-code-btn"]'], ['input[autocomplete="one-time-code"]', 'button[data-testid="verify-button"]']),
      'click:button[data-testid="verify-button"]': swap(['input[autocomplete="one-time-code"]', 'button[data-testid="verify-button"]'], ['#activity']),
    });
    const r = await replaySignInRoutine(marriott(), p.ports);
    expect(r).toEqual({ kind: 'signed_in', steps: 7 });
    expect(p.acts).toEqual([
      { kind: 'login', username: 'input[id$="-email"]', password: 'input[id$="-password"]', submit: false },
      { kind: 'click', selector: 'button[data-testid="sign-in-btn-submit"]', role: 'submit' },
      { kind: 'click', selector: '#email', role: 'code_method' },
      { kind: 'click', selector: 'button[data-testid="send-code-btn"]', role: 'send_code' },
      { kind: 'email_code', selector: 'input[autocomplete="one-time-code"]', submit: false },
      { kind: 'click', selector: 'button[data-testid="verify-button"]', role: 'verify' },
    ]);
  });

  it('Marriott on a trusted device: no code asked, signed in once the sign-in form is gone', async () => {
    const p = page(['#\\:r9\\:-email', '#\\:r9\\:-password', 'button[data-testid="sign-in-btn-submit"]'], {
      'click:button[data-testid="sign-in-btn-submit"]': swap(['#\\:r9\\:-email', '#\\:r9\\:-password', 'button[data-testid="sign-in-btn-submit"]'], ['#activity']),
    });
    expect(await replaySignInRoutine(marriott(), p.ports)).toEqual({ kind: 'signed_in', steps: 2 });
  });

  it('a step whose element is not there hands over with the step and the reason', async () => {
    const p = page(['#userID'], { 'login:#userID:': swap(['#userID'], ['#captcha']) });
    const r = await replaySignInRoutine(att(), p.ports);
    expect(r).toEqual({ kind: 'mismatch', step: 2, reason: 'the password field (#password) is not on the page' });
    expect(replayLine('att.com', r)).toBe('Routine did not match at step 2: the password field (#password) is not on the page');
  });

  it('a sign-in that is still there after the last step is a mismatch, not a success', async () => {
    const p = page(['#userID'], { 'login:#userID:': swap(['#userID'], ['#password']) });
    expect(await replaySignInRoutine(att(), p.ports)).toEqual({ kind: 'mismatch', step: 2, reason: 'still on the sign-in page after the last step' });
  });

  it("a tool that did not work: the tool's first line is the reason", async () => {
    const p = page(['#userID'], { 'login:#userID:': swap(['#userID'], ['#password']) }, { 'login::#password': 'A dialog covers Sign in: Security check. Nothing was typed or submitted.\nmore' });
    expect(await replaySignInRoutine(att(), p.ports)).toEqual({ kind: 'mismatch', step: 2, reason: 'the password field (#password): A dialog covers Sign in: Security check. Nothing was typed or submitted.' });
  });

  it('Stop, Pause or a question ends the replay where it is', async () => {
    const p = page(['#userID'], {});
    p.ports.act = async () => ({ ok: true, ended: true });
    expect(await replaySignInRoutine(att(), p.ports)).toEqual({ kind: 'ended', step: 1 });
  });
});
