// @vitest-environment jsdom
//
// `type` types with real, trusted input (E59.10, #1315): a trusted click on the field, a trusted select-all + Backspace for `clear`, one
// trusted key event per character with a person's pause between keys, the origin guard before every key, and a check in the page of
// what the field holds. The script setter only when the debugger cannot act or the keys did not land, and the result says so.
//
// The debugger mock acts like a browser: a mouse press focuses what is under the point, a key goes to the focused element (its text
// replaces the selection, within maxlength), Backspace deletes the selection, and the events it produces count as trusted (jsdom's
// `isTrusted` cannot be set, so a WeakSet stands for it), like the bot sensor that stalled the owner's AT&T sign-in.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { FIELD_DID_NOT_KEEP, FIELD_LOST_FOCUS, KEY_PAUSE_MS, handleRequest, type BridgeRequest } from '../src/remote';

const HERE = location.origin;
const PASSWORD = 'Tr0ub4dor&3';

type Tab = { id: number; windowId: number; url: string; title: string; active: boolean; status: string };
let tab: Tab;
let debuggerWorks: boolean;
/** Whether a key's text reaches the field (false: a window that does not take keys). */
let keysLand: boolean;
let calls: { method: string; params: Record<string, unknown>; at: number }[];
let onKey: (n: number) => void;
const trusted = new WeakSet<Event>();

function fire<E extends Event>(target: EventTarget, ev: E): boolean {
  trusted.add(ev);
  return target.dispatchEvent(ev);
}

function browserKey(params: Record<string, unknown>) {
  const target = (document.activeElement ?? document.body) as HTMLElement;
  const key = String(params.key ?? '');
  if (params.type === 'keyUp') {
    fire(target, new KeyboardEvent('keyup', { key, bubbles: true }));
    return;
  }
  const proceed = fire(target, new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  if (!proceed || !keysLand || !(target instanceof HTMLInputElement)) return;
  const start = target.selectionStart ?? target.value.length;
  const end = target.selectionEnd ?? target.value.length;
  if (key === 'Backspace') {
    target.value = start !== end ? target.value.slice(0, start) + target.value.slice(end) : target.value.slice(0, Math.max(0, start - 1)) + target.value.slice(end);
    fire(target, new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    return;
  }
  const text = params.text as string | undefined;
  if (!text || text === '\r') return;
  const next = target.value.slice(0, start) + text + target.value.slice(end);
  if (target.maxLength > 0 && next.length > target.maxLength) return;
  target.value = next;
  target.setSelectionRange?.(start + text.length, start + text.length);
  fire(target, new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
}

function makeChrome() {
  return {
    tabs: {
      get: vi.fn(async () => ({ ...tab })),
      query: vi.fn(async () => [{ ...tab }]),
      update: vi.fn(async () => tab),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: {
      executeScript: vi.fn(async ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) => [{ result: await func(...args) }]),
    },
    debugger: {
      attach: vi.fn(async () => {
        if (!debuggerWorks) throw new Error('Cannot attach to the target with an attached client');
      }),
      sendCommand: vi.fn(async (_t: unknown, method: string, params: Record<string, unknown> = {}) => {
        calls.push({ method, params, at: Date.now() });
        if (method === 'Input.dispatchKeyEvent') {
          if (params.type !== 'keyUp') onKey(calls.filter((c) => c.method === 'Input.dispatchKeyEvent' && c.params.type !== 'keyUp').length);
          browserKey(params);
        }
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
          const hit = document.elementFromPoint(Number(params.x), Number(params.y)) as HTMLElement | null;
          hit?.focus();
          if (hit) fire(hit, new MouseEvent('mousedown', { bubbles: true }));
        }
        return {};
      }),
      onDetach: { addListener: vi.fn() },
    },
  };
}

const req = (action: BridgeRequest['action']): BridgeRequest => ({ type: 'request', id: 'op-1', action, deadline_ms: Date.now() + 10_000 });
const keyDowns = () => calls.filter((c) => c.method === 'Input.dispatchKeyEvent' && c.params.type !== 'keyUp');
const typedChars = () => keyDowns().map((c) => c.params.text ?? c.params.key);
const field = (id: string) => document.getElementById(id) as HTMLInputElement;

/** An AT&T-like sign-in form whose sensor counts only trusted keystrokes, and ignores a value set by script. */
function signInForm() {
  document.body.innerHTML = `<form id="f">
    <input id="userID" name="userID" type="text" autocomplete="username">
    <input id="password" name="password" type="password" autocomplete="current-password">
    <input id="note" type="text">
  </form>`;
  const sensor = { keys: 0, untrusted: 0 };
  for (const el of Array.from(document.querySelectorAll('input'))) {
    el.addEventListener('keydown', (e) => (trusted.has(e) ? (sensor.keys += 1) : (sensor.untrusted += 1)));
    el.addEventListener('input', (e) => {
      if (!trusted.has(e)) sensor.untrusted += 1;
    });
  }
  // jsdom has no layout: each field gets a box, and the point in it hits it.
  const boxes = new Map<Element, DOMRect>();
  Array.from(document.querySelectorAll('input')).forEach((el, i) => boxes.set(el, new DOMRect(100, 100 + i * 50, 200, 30)));
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return boxes.get(this) ?? new DOMRect(0, 0, 0, 0);
  });
  document.elementFromPoint = (x: number, y: number) => {
    for (const [el, r] of boxes) if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return el;
    return document.body;
  };
  return sensor;
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetCdp();
  debuggerWorks = true;
  keysLand = true;
  calls = [];
  onKey = () => undefined;
  tab = { id: 1, windowId: 10, url: `${HERE}/signin`, title: 'Sign in', active: true, status: 'complete' };
  vi.stubGlobal('chrome', makeChrome());
  Element.prototype.scrollIntoView = () => undefined;
});

describe('type with trusted input (E59.10)', () => {
  it('clicks the field with the mouse, then sends one trusted key per character: the sensor sees keystrokes and no script input', async () => {
    const sensor = signInForm();
    const r = await handleRequest(req({ type: 'type', selector: '#userID', text: 'owner@example.com', clear: true, tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { method: 'keys', landed: true } });
    expect(field('userID').value).toBe('owner@example.com');
    const presses = calls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
    expect(presses).toHaveLength(1);
    expect(presses[0]!.params).toMatchObject({ x: 200, y: 115 });
    // The click comes before the first key.
    expect(calls.findIndex((c) => c.method === 'Input.dispatchMouseEvent')).toBeLessThan(calls.findIndex((c) => c.method === 'Input.dispatchKeyEvent'));
    expect(typedChars().join('')).toBe('owner@example.com');
    expect(sensor.keys).toBe('owner@example.com'.length);
    expect(sensor.untrusted).toBe(0);
  });

  it('types a sensitive password with keys, checks it by length in the page, and returns no value and no length', async () => {
    const sensor = signInForm();
    const r = await handleRequest(req({ type: 'type', selector: '#password', text: PASSWORD, clear: true, sensitive: true, expect_origin: HERE, tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { method: 'keys', landed: true } });
    expect(field('password').value).toBe(PASSWORD);
    expect(sensor.keys).toBe(PASSWORD.length);
    expect(sensor.untrusted).toBe(0);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(JSON.stringify(r)).not.toMatch(/\b11\b/);
  });

  it('pauses between keys like a person, within the fixed range', async () => {
    signInForm();
    await handleRequest(req({ type: 'type', selector: '#note', text: 'abcdef', tab_id: 1 }));
    const at = keyDowns().map((c) => c.at);
    expect(at).toHaveLength(6);
    for (let i = 1; i < at.length; i += 1) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(KEY_PAUSE_MS[0] - 5);
  });

  it('clear selects what the field holds and deletes it with a trusted Backspace before typing', async () => {
    const sensor = signInForm();
    field('userID').value = 'someone-old@example.com';
    const r = await handleRequest(req({ type: 'type', selector: '#userID', text: 'owner@example.com', clear: true, tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { method: 'keys', landed: true } });
    expect(field('userID').value).toBe('owner@example.com');
    expect(keyDowns()[0]!.params.key).toBe('Backspace');
    expect(sensor.untrusted).toBe(0);
  });

  it('without clear, appends at the end of what the field holds', async () => {
    signInForm();
    field('note').value = 'Hello';
    const r = await handleRequest(req({ type: 'type', selector: '#note', text: ' Sam', tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { method: 'keys' } });
    expect(field('note').value).toBe('Hello Sam');
  });

  it('checks the origin before every key: a tab that moves part-way stops the typing', async () => {
    signInForm();
    onKey = (n) => {
      if (n === 3) tab.url = 'https://evil.example.test/';
    };
    const r = await handleRequest(req({ type: 'type', selector: '#password', text: PASSWORD, clear: true, sensitive: true, expect_origin: HERE, tab_id: 1 }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^origin_mismatch: /);
    expect(r.error).not.toContain(PASSWORD);
    expect(typedChars()).toHaveLength(3);
  });

  it('a sensitive typing stops when the field loses the focus, so no key goes to another field', async () => {
    signInForm();
    onKey = (n) => {
      // After the second key, while the typing pauses: the page moves the focus to another field.
      if (n === 2) setTimeout(() => field('note').focus(), 0);
    };
    const r = await handleRequest(req({ type: 'type', selector: '#password', text: PASSWORD, clear: true, sensitive: true, expect_origin: HERE, tab_id: 1 }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe(FIELD_LOST_FOCUS);
    expect(field('note').value).toBe('');
    expect(typedChars()).toHaveLength(2);
  });

  it('without the debugger, types by script and says so', async () => {
    signInForm();
    debuggerWorks = false;
    const r = await handleRequest(req({ type: 'type', selector: '#note', text: 'hello', clear: true, tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { method: 'synthetic', why: 'no_debugger' } });
    expect(field('note').value).toBe('hello');
  });

  it('keys that did not reach the field are typed once by script, and the result says so', async () => {
    signInForm();
    keysLand = false;
    const r = await handleRequest(req({ type: 'type', selector: '#userID', text: 'owner@example.com', clear: true, tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { method: 'synthetic', why: 'keys_did_not_land', landed: true } });
    expect(field('userID').value).toBe('owner@example.com');
    // The keys were sent once; the script typed it once more, with nothing doubled.
    expect(typedChars().join('')).toBe('owner@example.com');
  });

  it('a field the page formats keeps its formatting: not retyped', async () => {
    signInForm();
    field('note').addEventListener('input', (e) => {
      const el = e.target as HTMLInputElement;
      el.value = el.value.toUpperCase();
    });
    const r = await handleRequest(req({ type: 'type', selector: '#note', text: 'abc', clear: true, tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { method: 'keys' } });
    expect(field('note').value).toBe('ABC');
    expect(typedChars()).toEqual(['a', 'b', 'c']);
  });

  it('a sign-in field the page turns into something else is cleared, nothing is submitted, and the secret is not typed twice', async () => {
    signInForm();
    let submitted = 0;
    (document.getElementById('f') as HTMLFormElement).requestSubmit = () => {
      submitted += 1;
    };
    field('password').addEventListener('input', (e) => {
      const el = e.target as HTMLInputElement;
      if (el.value.length >= 4) el.value = 'x';
    });
    const r = await handleRequest(req({ type: 'type', selector: '#password', text: PASSWORD, clear: true, submit: true, sensitive: true, expect_origin: HERE, tab_id: 1 }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe(FIELD_DID_NOT_KEEP);
    expect(field('password').value).toBe('');
    expect(submitted).toBe(0);
    expect(typedChars()).toHaveLength(PASSWORD.length);
  });

  it('a field the mouse cannot reach is focused by script and still typed with keys', async () => {
    document.body.innerHTML = '<input id="q" type="text">';
    const r = await handleRequest(req({ type: 'type', selector: '#q', text: 'shoes', clear: true, tab_id: 1 }));
    expect(r).toMatchObject({ ok: true, result: { method: 'keys' } });
    expect(field('q').value).toBe('shoes');
    expect(calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toEqual([]);
  });
});
