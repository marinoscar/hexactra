// What changed, with each action's result (E54.2, #1083). Off by default: the page check's script and every text are as before. With the
// policy's `actionResults: 'delta'`, a click or key press that changed the page says where the page is now, from the same check (no extra
// call), and the round can name the open tabs.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';

import { changeNote, digestScript, placeNote, tabsLine } from '../src/page';
import { fakeBrowserRun } from '../src/testing';
import { click } from '../src/tools/click';
import { typeText } from '../src/tools/type';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = (run: Run, tool: unknown, args: unknown) => executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);

describe('off (the default)', () => {
  it('sends the page check exactly as before and adds nothing to a click', async () => {
    expect(digestScript()).toBe(digestScript(false));
    expect(digestScript()).not.toContain('location.href.slice');
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    expect(await call(run, click, { selector: '#go', reason: 'go' })).toBe('ok');
  });
});

describe('delta', () => {
  const delta = () => fakeBrowserRun({ policy: { actionResults: 'delta' } });

  it('says where the page is after a click that changed it, from the same check', async () => {
    const run = delta();
    run.browser.url = 'https://shop.example.test/results';
    run.browser.snapshot.title = 'Results';
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    expect(await call(run, click, { selector: '#go', reason: 'go' })).toBe('ok Now at https://shop.example.test/results — "Results".');
    // One check before and one after: no extra read for the place.
    expect(run.browser.digestReads).toBe(2);
  });

  it('names an open dialog', async () => {
    const run = delta();
    run.browser.dialogs = 1;
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    expect(await call(run, click, { selector: '#go', reason: 'go' })).toMatch(/; a dialog is open\.$/);
  });

  it('adds nothing when the page did not change, or could not be asked after', async () => {
    const same = delta();
    same.browser.digests = ['aaaa0001'];
    expect(await call(same, click, { selector: '#go', reason: 'go' })).toMatch(/^ok, but nothing changed on the page/);
    const gone = delta();
    gone.browser.digests = ['aaaa0001', null];
    expect(await call(gone, click, { selector: '#go', reason: 'go' })).toBe('ok');
  });

  it('quotes a long title short and the address as the browser reports it', () => {
    expect(placeNote({ url: 'https://a.example.test/x', title: 'T'.repeat(200), dialogs: 0 })).toBe(` Now at https://a.example.test/x — "${'T'.repeat(120)}…".`);
    expect(placeNote({ url: 'https://a.example.test/x', title: '', dialogs: 2 })).toBe(' Now at https://a.example.test/x; a dialog is open.');
  });
});

describe('the tabs line', () => {
  it('names the open tabs and the active one, and says nothing for a single tab', async () => {
    const run = fakeBrowserRun({ policy: { actionResults: 'delta' } });
    expect(await tabsLine(run.ctx)).toBeNull();
    run.browser.results.set('tabs', { tabs: [{ id: 1, active: false, url: 'https://a.example.test/', title: 'A' }, { id: 2, active: true, url: 'https://b.example.test/pay', title: 'Pay' }] });
    expect(await tabsLine(run.ctx)).toBe('Tabs: 2 open; active: "Pay" at https://b.example.test/pay. switch_tab changes it; you do not need tabs to find out.');
  });
});

describe('plans of actions (E58.27): the compact page delta', () => {
  const planned = () => fakeBrowserRun({ policy: { planActions: true } });

  it('says the address is new, the title, and what the page announced, from the same two checks', async () => {
    const run = planned();
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    run.browser.places = [{ url: 'https://shop.example.test/sign-in', title: 'Sign in' }, { url: 'https://shop.example.test/account', title: 'Account', alert: 'Welcome back' }];
    expect(await call(run, click, { selector: '#go', reason: 'go' })).toBe('ok The page changed to a new address: now at https://shop.example.test/account — "Account"; the page says: "Welcome back".');
    expect(run.browser.digestReads).toBe(2);
  });

  it('names a dialog that opened and one that closed, and an error the page shows', async () => {
    const opened = planned();
    opened.browser.digests = ['aaaa0001', 'bbbb0002'];
    opened.browser.places = [{ dialogs: 0 }, { dialogs: 1, dialogName: 'Verify it is you' }];
    expect(await call(opened, click, { selector: '#go', reason: 'go' })).toBe('ok The page changed: now at https://shop.example.test/checkout — "Page"; a dialog opened: "Verify it is you".');
    const closed = planned();
    closed.browser.digests = ['aaaa0001', 'bbbb0002'];
    closed.browser.places = [{ dialogs: 1 }, { dialogs: 0, alert: 'The password is incorrect' }];
    expect(await call(closed, click, { selector: '#go', reason: 'go' })).toBe('ok The page changed: now at https://shop.example.test/checkout — "Page"; the dialog closed; the page says: "The password is incorrect".');
  });

  it('does not repeat an announcement that was already there', () => {
    const before = { url: 'https://a.example.test/', title: 'A', dialogs: 0, alert: 'Cookies' };
    expect(changeNote(before, { ...before, title: 'B' })).toBe(' The page changed: now at https://a.example.test/ — "B".');
    expect(changeNote(null, { url: 'https://a.example.test/', title: '', dialogs: 1 })).toBe(' The page changed: now at https://a.example.test/; a dialog opened.');
  });

  it('asks the page for the dialog and the announcement only with plans on', () => {
    expect(digestScript(true)).not.toContain(', n: (() =>');
    expect(digestScript(true, true)).toContain(', n: (() =>');
    expect(digestScript(true, true)).toContain('[role=alert], [aria-live=assertive]');
  });

  it('checks typing that submits like a click, so it says how the page changed; typing alone is unchanged', async () => {
    const run = planned();
    run.browser.digests = ['aaaa0001', 'bbbb0002'];
    run.browser.places = [{ url: 'https://shop.example.test/s' }, { url: 'https://shop.example.test/results', title: 'Results' }];
    expect(await call(run, typeText, { selector: '#q', text: 'socks', submit: true })).toBe('ok The page changed to a new address: now at https://shop.example.test/results — "Results".');
    const plain = planned();
    expect(await call(plain, typeText, { selector: '#q', text: 'socks', submit: false })).toBe('ok');
    expect(plain.browser.digestReads).toBe(0);
    const off = fakeBrowserRun();
    off.browser.digests = ['aaaa0001', 'bbbb0002'];
    expect(await call(off, typeText, { selector: '#q', text: 'socks', submit: true })).toBe('ok');
    expect(off.browser.digestReads).toBe(0);
  });
});
