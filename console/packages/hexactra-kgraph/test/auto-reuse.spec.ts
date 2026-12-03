// E59.8 (#1299): a learned procedure switches its task to reuse by itself only when the last two successful runs matched it with no
// handoff and it has no send, payment, recipient, upload or account write step. Otherwise it is suggested to the owner, or nothing yet.
import { sameSteps } from '../src/compile';
import { autoReuseDecision, reuseBlockers } from '../src/repair';
import { aVersion, call, lit, param, secret, TOOLS } from '../src/testing';
import type { Tool } from '../src/schema';

const ALL: Tool[] = [...TOOLS, { name: 'upload_file', family: 'files', commits: true }, { name: 'pay_with_saved_card', family: 'browser', commits: false }, { name: 'drive_create', family: 'accounts', commits: true }, { name: 'publish', family: 'browser', commits: true }];
const keepAlive = () =>
  aVersion(
    [call('n', 'navigate', { url: lit('https://example.com/account') }), call('u', 'type', { selector: lit('#user'), text: lit('me') }), call('p', 'type_secret', { selector: lit('#pw'), secret: secret('login1') }, { commitClass: true }), call('c', 'click', { selector: lit('#go') }, { element: 'e1' })],
    { elements: [{ id: 'e1', screen: 'sc1', role: 'button', label: 'Sign in', selectors: [] }], screens: [{ id: 'sc1', site: 's1', label: 'login', pathPattern: '/login' }], secretRefs: [{ id: 'login1', kind: 'login', label: 'Marriott' }] },
  );
const risky = (e: { label?: string }) => (/pay|send/i.test(e.label ?? '') ? (/pay/i.test(e.label ?? '') ? 'purchase' : 'send') : null);

describe('reuseBlockers', () => {
  it('a keep-alive that navigates, signs in with a saved login and clicks an ordinary button is safe', () => {
    expect(reuseBlockers({ version: keepAlive(), tools: ALL, commitTarget: risky })).toEqual([]);
  });
  it('a send, an account write, an upload, a payment, a recipient and a committing control each block it', () => {
    const v = aVersion(
      [
        call('m', 'mail_send', { to: lit('a@example.com') }),
        call('d', 'drive_create', { name: lit('x') }),
        call('f', 'upload_file', { selector: lit('#file') }),
        call('k', 'pay_with_saved_card', { ref: lit('card1') }),
        call('b', 'click', { selector: lit('#pay') }, { element: 'e2' }),
        call('s', 'publish', {}),
      ],
      { elements: [{ id: 'e2', screen: 'sc1', role: 'button', label: 'Pay now', selectors: [] }], screens: [{ id: 'sc1', site: 's1', label: 'home', pathPattern: '/' }], accounts: [] },
    );
    const reasons = reuseBlockers({ version: v, tools: ALL, commitTarget: risky }).map((b) => `${b.reason}:${b.step ?? ''}`);
    expect(reasons).toEqual(expect.arrayContaining(['account_write:m', 'recipient:m', 'account_write:d', 'upload:f', 'payment:k', 'payment:b', 'commit_step:s']));
  });
  it('a recipient from a task parameter is the owner’s own input, not a recipient the procedure fixed', () => {
    const v = aVersion([call('l', 'mail_search', { to: param('who') })], { parameters: [{ id: 'who', name: 'who', type: 'string', sensitive: false, required: true }] });
    expect(reuseBlockers({ version: v, tools: ALL })).toEqual([]);
  });
  it('a saved card is a payment', () => {
    const v = aVersion([call('n', 'navigate', { url: lit('https://example.com') })], { secretRefs: [{ id: 'c1', kind: 'card', label: 'Visa' }] });
    expect(reuseBlockers({ version: v, tools: ALL }).map((b) => b.reason)).toEqual(['payment']);
  });
});

describe('autoReuseDecision', () => {
  const clean = { matches: true, handoffs: 0 };
  it('switches after two matching clean runs when nothing blocks it', () => {
    expect(autoReuseDecision([clean, clean], [])).toEqual({ kind: 'switch' });
  });
  it('suggests instead when a step sends or pays', () => {
    expect(autoReuseDecision([clean, clean], [{ reason: 'payment', step: 'k' }])).toEqual({ kind: 'suggest', blockers: [{ reason: 'payment', step: 'k' }] });
  });
  it('waits after one run, a run that did not match, or a run with a handoff', () => {
    expect(autoReuseDecision([clean], [])).toEqual({ kind: 'wait' });
    expect(autoReuseDecision([clean, { matches: false, handoffs: 0 }], [])).toEqual({ kind: 'wait' });
    expect(autoReuseDecision([{ matches: true, handoffs: 1 }, clean], [])).toEqual({ kind: 'wait' });
  });
});

describe('sameSteps', () => {
  it('is true for the same actions and false when one differs', () => {
    expect(sameSteps(keepAlive(), keepAlive())).toBe(true);
    const other = aVersion([call('n', 'navigate', { url: lit('https://example.com/other') })]);
    expect(sameSteps(keepAlive(), other)).toBe(false);
  });
});

describe('sameSteps across stored versions', () => {
  it('ignores the key order of arguments and the model’s reason', () => {
    const a = aVersion([call('n', 'navigate', { url: lit('https://example.com/a'), reason: lit('open it') })]);
    const b = aVersion([call('n', 'navigate', { reason: lit('go there'), url: lit('https://example.com/a') })]);
    expect(sameSteps(a, b)).toBe(true);
  });
});
