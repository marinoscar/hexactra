// "Keep me signed in" and the dialog it opens (E58.22, #1264), in real, headful Chrome. Never headless: run it under a display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/stay-modal-real-chrome.test.ts
//
// AT&T opens a "Heads up" dialog (Cancel / Got it) after "Keep me signed in" is ticked. The console's own page scripts (the browser toolset's
// stay-script.ts, imported here unchanged) find the box and then the dialog's confirming button; the extension's own `click`
// (handleRequest in src/remote.ts) clicks each with the real, trusted mouse, carried to a real Chrome over its DevTools protocol as in
// banner-real-chrome.test.ts. Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { handleRequest, type BridgeRequest } from '../src/remote';
import { STAY_CONFIRM_SELECTOR, STAY_SELECTOR, stayConfirmScript, stayScript } from '../../../console/packages/hexactra-browser-agent/src/stay-script';

const CHROME = process.env.HEXACTRA_REAL_CHROME;

/** An AT&T-like sign-in: a styled "Keep me signed in" box; ticking it opens "Heads up" (Cancel / Got it) a moment later. */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { font-family: sans-serif; margin: 40px; }
  .keep input { position: absolute; opacity: 0; width: 1px; height: 1px; }
  .keep span { display: inline-block; padding: 8px; border: 1px solid #333; }
  .modal { position: fixed; inset: 0; background: rgba(0,0,0,.5); display: none; align-items: center; justify-content: center; }
  .modal.open { display: flex; }
  .card { background: #fff; padding: 24px; width: 360px; }
</style></head><body>
<form><input id="password" type="password"><label class="keep" for="keep"><input id="keep" type="checkbox"><span>Keep me signed in</span></label><button id="signin" type="submit">Sign in</button></form>
<div class="modal" id="heads"><div class="card" role="dialog" aria-modal="true" aria-labelledby="h"><h2 id="h">Heads up</h2><p>Only check this box on a device you trust.</p><button id="cancel">Cancel</button> <button id="gotit">Got it</button></div></div>
__EXTRA__
<script>
  window.__clicks = [];
  const keep = document.getElementById('keep');
  keep.addEventListener('click', (e) => { window.__clicks.push(['keep', e.isTrusted]); if (keep.checked) setTimeout(() => document.getElementById('heads').classList.add('open'), 300); });
  document.getElementById('cancel').addEventListener('click', (e) => { window.__clicks.push(['cancel', e.isTrusted]); keep.checked = false; document.getElementById('heads').classList.remove('open'); });
  document.getElementById('gotit').addEventListener('click', (e) => { window.__clicks.push(['gotit', e.isTrusted]); document.getElementById('heads').classList.remove('open'); });
  for (const b of document.querySelectorAll('[data-other]')) b.addEventListener('click', (e) => window.__clicks.push(['other', e.isTrusted]));
</script></body></html>`;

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
let page: Cdp;

async function evaluate<T>(expression: string): Promise<T> {
  const r = await page.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value as T;
}

async function load(html: string) {
  await page.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(html).toString('base64')}` });
  for (let i = 0; i < 50; i += 1) {
    if ((await evaluate<string>('document.readyState')) === 'complete' && (await evaluate<boolean>('!!document.getElementById("keep")'))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the fixture did not load');
}

const req = (selector: string): BridgeRequest => ({ type: 'request', id: 'op-1', action: { type: 'click', selector, tab_id: 1 }, deadline_ms: Date.now() + 10_000 });

/** The confirm script, asked again every 250 ms for two seconds, as `confirmStaySignedIn` does. */
async function confirmFound(): Promise<boolean> {
  for (let i = 0; i <= 8; i += 1) {
    if ((await evaluate<{ found: boolean }>(stayConfirmScript())).found) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

describe.skipIf(!CHROME)('"keep me signed in" and its "Heads up" dialog, in real headful Chrome (E58.22)', () => {
  beforeAll(async () => {
    if (!existsSync(CHROME!)) throw new Error(`HEXACTRA_REAL_CHROME=${CHROME} does not exist`);
    if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
    profile = mkdtempSync(join(tmpdir(), 'hexactra-stay-modal-'));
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
    page = await Cdp.open(targets.find((t) => t.type === 'page')!.webSocketDebuggerUrl);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    resetCdp();
    // The extension's chrome.* calls, carried to the real browser.
    const tab = { id: 1, windowId: 1, url: 'https://www.att.example/signin', title: 'Sign in', active: true, status: 'complete' };
    vi.stubGlobal('chrome', {
      tabs: { get: async () => tab, query: async () => [tab], update: async () => tab, onUpdated: { addListener: () => undefined, removeListener: () => undefined } },
      scripting: {
        executeScript: async ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) => [{ result: await evaluate(`(${func.toString()})(...${JSON.stringify(args ?? [])})`) }],
      },
      debugger: {
        attach: async () => undefined,
        sendCommand: async (_t: unknown, method: string, params?: Record<string, unknown>) => page.send(method, params ?? {}),
        onDetach: { addListener: () => undefined },
      },
    });
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    page?.close();
    // Chrome writes its profile until it has exited: wait for it, then remove the profile.
    const exited = chrome && chrome.exitCode === null ? new Promise((r) => chrome!.once('exit', r)) : Promise.resolve();
    chrome?.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('ticks the box with a real click, then confirms the dialog it opened with "Got it", never "Cancel"', async () => {
    await load(PAGE.replace('__EXTRA__', ''));
    expect((await evaluate<{ found: boolean }>(stayScript())).found).toBe(true);
    expect(await handleRequest(req(STAY_SELECTOR))).toMatchObject({ ok: true, result: { method: 'pointer' } });
    expect(await evaluate<boolean>('document.getElementById("keep").checked')).toBe(true);
    expect(await confirmFound()).toBe(true);
    expect(await evaluate<string>(`document.querySelector('${STAY_CONFIRM_SELECTOR}').id`)).toBe('gotit');
    expect(await handleRequest(req(STAY_CONFIRM_SELECTOR))).toMatchObject({ ok: true, result: { method: 'pointer' } });
    expect(await evaluate('window.__clicks')).toEqual([
      ['keep', true],
      ['gotit', true],
    ]);
    // Still ticked, and the dialog is closed.
    expect(await evaluate<boolean>('document.getElementById("keep").checked')).toBe(true);
    expect(await evaluate<boolean>('document.getElementById("heads").classList.contains("open")')).toBe(false);
  }, 30_000);

  it('a dialog that was already open before the tick is not confirmed', async () => {
    const other = '<div role="dialog" id="cookies" style="position:fixed;top:0;left:0;background:#eee;padding:8px"><p>Cookies</p><button data-other="1">OK</button></div>';
    await load(PAGE.replace('__EXTRA__', other).replace("setTimeout(() => document.getElementById('heads').classList.add('open'), 300)", 'void 0'));
    expect((await evaluate<{ found: boolean }>(stayScript())).found).toBe(true);
    await handleRequest(req(STAY_SELECTOR));
    expect(await confirmFound()).toBe(false);
    expect(await evaluate('window.__clicks')).toEqual([['keep', true]]);
  }, 30_000);
});
