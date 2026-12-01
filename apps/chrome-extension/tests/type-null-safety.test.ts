// @vitest-environment jsdom
//
// A page function that threw comes back from Chrome as a null result (E58.25, #1272): `type` read `prep.group` of it and crashed with
// "Cannot read properties of null (reading 'group')", so nothing was typed and the owner was asked for the sign-in again and again.
// Through the real path (handleRequest -> executeScript) with the page functions run in jsdom; the real-Chrome proof is
// type-real-chrome.test.ts.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { PAGE_SCRIPT_FAILED, handleRequest, pageFieldHolds, pageSelector, type BridgeRequest } from '../src/remote';

type Tab = { id: number; windowId: number; url: string; title: string; active: boolean; status: string };
let tab: Tab;
/** Page functions whose answer is replaced with null, as Chrome reports one that threw. */
let nulled: string[] = [];

function makeChrome() {
  return {
    tabs: {
      get: vi.fn(async () => ({ ...tab })),
      query: vi.fn(async () => [{ ...tab }]),
      update: vi.fn(async () => tab),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: {
      executeScript: vi.fn(async ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) => {
        if (nulled.includes(func.name)) return [{ result: null }];
        try {
          return [{ result: await func(...args) }];
        } catch {
          return [{ result: null }];
        }
      }),
    },
    debugger: { attach: vi.fn(async () => { throw new Error('no debugger'); }), sendCommand: vi.fn(), onDetach: { addListener: vi.fn() } },
  };
}

const req = (action: BridgeRequest['action'], ms = 5_000): BridgeRequest => ({ type: 'request', id: 'op-1', action, deadline_ms: Date.now() + ms });
const FORM = '<form><input id=":r9:-email" name="email" autocomplete="username"><input id=":r9:-password" type="password"><input id="note"></form>';

describe('null page answers never crash an action (E58.25)', () => {
  beforeEach(() => {
    resetCdp();
    nulled = [];
    tab = { id: 1, windowId: 10, url: `${location.origin}/sign-in`, title: 'Sign in', active: true, status: 'complete' };
    vi.stubGlobal('chrome', makeChrome());
    Element.prototype.scrollIntoView = () => undefined;
    document.body.innerHTML = FORM;
  });

  it('a null code-box answer is "not a group": the field is typed as any other', async () => {
    nulled = ['pageCodeBoxes'];
    const r = await handleRequest(req({ type: 'type', selector: '#\\:r9\\:-email', text: 'owner@example.com', clear: true, tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { landed: true } });
    expect((document.getElementById(':r9:-email') as HTMLInputElement).value).toBe('owner@example.com');
  });

  it('a selector escaped twice is typed through its once-escaped form', async () => {
    const r = await handleRequest(req({ type: 'type', selector: '#\\\\:r9\\\\:-email', text: 'owner@example.com', clear: true, tab_id: 1 }));
    expect(r.ok).toBe(true);
    expect((document.getElementById(':r9:-email') as HTMLInputElement).value).toBe('owner@example.com');
  });

  it('a type whose page script threw is a plain error that says nothing was typed', async () => {
    nulled = ['pageType'];
    const r = await handleRequest(req({ type: 'type', selector: '#note', text: 'hello', clear: true, tab_id: 1 }));
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toContain(PAGE_SCRIPT_FAILED);
    expect(JSON.stringify(r)).not.toContain('reading');
  });

  it('a submit whose form script threw is an error, not a crash', async () => {
    nulled = ['pageSubmitForm'];
    const r = await handleRequest(req({ type: 'type', selector: '#note', text: 'hello', clear: true, submit: true, tab_id: 1 }));
    expect(JSON.stringify(r)).not.toContain('reading');
  });

  it('wait_for keeps polling through null answers and times out plainly', async () => {
    nulled = ['pageExists'];
    const r = await handleRequest(req({ type: 'wait_for', selector: '#later', timeout_ms: 600, tab_id: 1 }));
    expect(JSON.stringify(r)).toContain('timed out waiting for #later');
  });
});

describe('the page-side checks return flags only (E58.25)', () => {
  beforeEach(() => {
    document.body.innerHTML = FORM;
  });

  it('pageSelector repairs a doubled escape, keeps a good selector and refuses invalid CSS', () => {
    expect(pageSelector('#\\\\:r9\\\\:-email')).toEqual({ selector: '#\\:r9\\:-email' });
    expect(pageSelector('#\\:r9\\:-email')).toEqual({ selector: '#\\:r9\\:-email' });
    expect(pageSelector('#\\\\:zz\\\\:[')).toMatchObject({ __error: expect.stringContaining('not a valid CSS selector') });
  });

  it('pageFieldHolds compares a username by value and a password by length, and returns only the flag', () => {
    (document.getElementById(':r9:-email') as HTMLInputElement).value = 'Owner@Example.com';
    (document.getElementById(':r9:-password') as HTMLInputElement).value = 'abcdef';
    expect(pageFieldHolds('#\\:r9\\:-email', 'owner@example.com')).toEqual({ holds: true });
    expect(pageFieldHolds('#\\:r9\\:-email', 'other@example.com')).toEqual({ holds: false });
    expect(pageFieldHolds('#\\:r9\\:-password', 'zyxwvu')).toEqual({ holds: true });
    expect(pageFieldHolds('#\\:r9\\:-password', 'zyxwv')).toEqual({ holds: false });
    expect(pageFieldHolds('#missing', 'x')).toEqual({ holds: null });
  });
});
