// Typing into sign-in fields with React-style ids (`:r9:-email`, E58.25, #1272), in real headful Chrome. Never headless: run it under a
// display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/type-real-chrome.test.ts
//
// As in hit-test-real-chrome.test.ts, the extension's own `type` (handleRequest in src/remote.ts) runs unchanged; only its `chrome.*` calls
// are carried to a real Chrome over its DevTools protocol. A page function that throws comes back as a null result, as Chrome's
// `scripting.executeScript` reports it (the cause of "Cannot read properties of null (reading 'group')" in the owner's run).
// Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { FIELD_DID_NOT_KEEP, PAGE_SCRIPT_FAILED, handleRequest, type BridgeRequest } from '../src/remote';

const CHROME = process.env.HEXACTRA_REAL_CHROME;

/** A Marriott-like sign-in form: React's `useId` ids (`:r9:`), a controlled email field and a password field. */
const page = (script = '') => `<!doctype html><html><head><meta charset="utf-8"></head><body>
<form id="f" onsubmit="event.preventDefault(); window.__submitted = (window.__submitted || 0) + 1;">
  <label for=":r9:-email">Email or member number</label><input id=":r9:-email" name="email" type="text" autocomplete="username">
  <label for=":r9:-password">Password</label><input id=":r9:-password" name="password" type="password" autocomplete="current-password">
  <label for=":r9:-note">Note</label><input id=":r9:-note" name="note" type="text">
  <button type="submit" data-testid="sign-in-btn-submit">Sign in</button>
</form>
<script>${script}; window.__ready = true;</script></body></html>`;

class Cdp {
  private id = 0;
  private waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  constructor(private ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
      const w = m.id !== undefined ? this.waiting.get(m.id) : undefined;
      if (!w) return;
      this.waiting.delete(m.id!);
      if (m.error) w.fail(new Error(m.error.message));
      else w.ok(m.result);
    });
  }
  static async open(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((ok, fail) => {
      ws.addEventListener('open', () => ok());
      ws.addEventListener('error', () => fail(new Error('cannot reach Chrome')));
    });
    return new Cdp(ws);
  }
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, fail) => this.waiting.set(id, { ok: ok as (v: unknown) => void, fail }));
  }
  close() {
    this.ws.close();
  }
}

let chrome: ChildProcess | null = null;
let profile = '';
let tab: Cdp;

async function evaluate<T>(expression: string): Promise<T> {
  const r = await tab.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value as T;
}

async function load(html: string) {
  await tab.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(html).toString('base64')}` });
  for (let i = 0; i < 50; i += 1) {
    if ((await evaluate<string>('document.readyState')) === 'complete' && (await evaluate<boolean>('window.__ready === true'))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the fixture did not load');
}


const typeReq = (selector: string, text: string, submit = false): BridgeRequest => ({
  type: 'request',
  id: 'op-1',
  action: { type: 'type', selector, text, clear: true, submit, tab_id: 1 },
  deadline_ms: Date.now() + 10_000,
});

const value = (id: string) => evaluate<string>(`document.getElementById(${JSON.stringify(id)}).value`);

describe.skipIf(!CHROME)('typing into sign-in fields with React-style ids, in real headful Chrome (E58.25)', () => {
  beforeAll(async () => {
    if (!existsSync(CHROME!)) throw new Error(`HEXACTRA_REAL_CHROME=${CHROME} does not exist`);
    if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
    profile = mkdtempSync(join(tmpdir(), 'hexactra-type-'));
    // Headful: a real window on the display (AGENTS.md, "Never a headless browser").
    chrome = spawn(CHROME!, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1000,700', 'about:blank'], { stdio: 'ignore' });
    let port = '';
    for (let i = 0; i < 100 && !port; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]!.trim();
      } catch {
        port = '';
      }
    }
    if (!port) throw new Error('Chrome did not open its DevTools port');
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
    tab = await Cdp.open(targets.find((t) => t.type === 'page')!.webSocketDebuggerUrl);
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    resetCdp();
    const t = { id: 1, windowId: 1, url: 'https://www.marriott.example/sign-in', title: 'Sign in', active: true, status: 'complete' };
    vi.stubGlobal('chrome', {
      runtime: { getManifest: () => ({ version: '0.2.0' }), getURL: (p: string) => `chrome-extension://test/${p}` },
      tabs: { get: async () => t, query: async () => [t], update: async () => t, onUpdated: { addListener: () => undefined, removeListener: () => undefined } },
      scripting: {
        // Chrome reports a page function that threw as a null result, not as an error: so does this bridge.
        executeScript: async ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) => {
          try {
            return [{ result: await evaluate(`(${func.toString()})(...${JSON.stringify(args ?? [])})`) }];
          } catch {
            return [{ result: null }];
          }
        },
      },
      debugger: {
        attach: async () => undefined,
        sendCommand: async (_t: unknown, method: string, params?: Record<string, unknown>) => tab.send(method, params ?? {}),
        onDetach: { addListener: () => undefined },
      },
    });
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    tab?.close();
    const exited = chrome && chrome.exitCode === null ? new Promise((r) => chrome!.once('exit', r)) : Promise.resolve();
    chrome?.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('types into #\\:r9\\:-email (once-escaped), checks the username landed, and returns only a flag', async () => {
    await load(page());
    const r = (await handleRequest(typeReq('#\\:r9\\:-email', 'owner@example.com'))) as { ok: boolean; result: Record<string, unknown> };
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ landed: true });
    expect(await value(':r9:-email')).toBe('owner@example.com');
  }, 30_000);

  it('a selector escaped twice (the owner\'s run) is repaired in the page and typed, with no null .group crash', async () => {
    await load(page());
    const r = (await handleRequest(typeReq('#\\\\:r9\\\\:-email', 'owner@example.com'))) as { ok: boolean; result: Record<string, unknown>; error?: { message?: string } };
    expect(JSON.stringify(r)).not.toContain('group');
    expect(r.ok).toBe(true);
    expect(await value(':r9:-email')).toBe('owner@example.com');
  }, 30_000);

  it('a selector that is not valid CSS fails with a plain error that says nothing was typed, never a null crash', async () => {
    await load(page());
    const r = (await handleRequest(typeReq('#:r9:-email', 'owner@example.com'))) as { ok: boolean; error?: { message?: string } };
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("reading 'group'");
    expect(JSON.stringify(r)).toContain(PAGE_SCRIPT_FAILED);
    expect(await value(':r9:-email')).toBe('');
  }, 30_000);

  it('a password field is checked by length in the page: the result carries no length and no value', async () => {
    await load(page());
    const r = (await handleRequest(typeReq('#\\:r9\\:-password', 's3cret-Pa55'))) as { ok: boolean; result: Record<string, unknown> };
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ landed: true });
    expect(JSON.stringify(r)).not.toMatch(/11|s3cret/);
    expect(await value(':r9:-password')).toBe('s3cret-Pa55');
  }, 30_000);

  it('a field that throws away a script-set value is cleared and typed again with real keys, then holds the username', async () => {
    // Like a controlled field whose state ignores the setter: an untrusted input event leaves junk in it.
    await load(page(`document.getElementById(':r9:-email').addEventListener('input', (e) => { if (!e.isTrusted && e.target.value) setTimeout(() => { e.target.value = 'junk'; }, 20); })`));
    const r = (await handleRequest(typeReq('#\\:r9\\:-email', 'owner@example.com'))) as { ok: boolean; result: Record<string, unknown> };
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ landed: true, retyped: true });
    expect(await value(':r9:-email')).toBe('owner@example.com');
  }, 30_000);

  it('a field that never keeps the username is cleared and nothing is submitted', async () => {
    await load(page(`setInterval(() => { const e = document.getElementById(':r9:-email'); if (e.value) e.value = 'someone-else'; }, 10)`));
    const r = (await handleRequest(typeReq('#\\:r9\\:-email', 'owner@example.com', true))) as { ok: boolean; error?: { message?: string } };
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain(FIELD_DID_NOT_KEEP);
    expect(await evaluate('window.__submitted || 0')).toBe(0);
  }, 30_000);

  it('an ordinary field is typed as before, with no check and no new result fields', async () => {
    await load(page());
    const r = (await handleRequest(typeReq('#\\:r9\\:-note', 'hello there'))) as { ok: boolean; result: Record<string, unknown> };
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({});
    expect(await value(':r9:-note')).toBe('hello there');
  }, 30_000);

  it('types and submits the form once the username is checked', async () => {
    await load(page());
    const r = (await handleRequest(typeReq('#\\:r9\\:-email', 'owner@example.com', true))) as { ok: boolean; result: Record<string, unknown> };
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ landed: true, submitted: 'form' });
    expect(await evaluate('window.__submitted')).toBe(1);
  }, 30_000);
});
