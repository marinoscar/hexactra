// A banner over a sign-in button, in real, headful Chrome (E58.9, #1223). Never headless: run it under a display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/banner-real-chrome.test.ts
//
// The extension's own `click` (handleRequest in src/remote.ts) runs here unchanged. Only the `chrome.*` calls it makes are carried to a real
// Chrome over its DevTools protocol: `chrome.scripting.executeScript` becomes `Runtime.evaluate` of the same page function, and
// `chrome.debugger.sendCommand` the same command. So the hit test, the banner's layout and the trusted mouse events are the browser's own.
// Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { handleRequest, type BridgeRequest } from '../src/remote';

const CHROME = process.env.HEXACTRA_REAL_CHROME;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; height: 100%; }
  main { height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; }
  #signin { width: 240px; height: 44px; margin-bottom: 30px; }
  .bar { position: fixed; left: 0; right: 0; bottom: 0; height: 120px; background: #222; color: #fff; display: flex; align-items: center; justify-content: space-between; padding: 0 16px; }
</style></head><body><main><button id="signin">Sign in</button></main>
<div class="bar" id="bar"><span>AT&amp;T app</span><a id="open" href="#open">Open</a><button id="x" aria-label="Close">&times;</button></div>
<script>
  window.__clicks = [];
  document.getElementById('signin').addEventListener('click', (e) => window.__clicks.push(['signin', e.isTrusted]));
  document.getElementById('open').addEventListener('click', (e) => { e.preventDefault(); window.__clicks.push(['open', e.isTrusted]); });
  document.getElementById('x').addEventListener('click', (e) => { window.__clicks.push(['close', e.isTrusted]); document.getElementById('bar').remove(); });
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
    if ((await evaluate<string>('document.readyState')) === 'complete' && (await evaluate<boolean>('!!document.getElementById("signin")'))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the fixture did not load');
}

const req = (selector: string): BridgeRequest => ({ type: 'request', id: 'op-1', action: { type: 'click', selector, tab_id: 1 }, deadline_ms: Date.now() + 10_000 });

describe.skipIf(!CHROME)('a banner over the target, in real headful Chrome (E58.9)', () => {
  beforeAll(async () => {
    if (!existsSync(CHROME!)) throw new Error(`HEXACTRA_REAL_CHROME=${CHROME} does not exist`);
    if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
    profile = mkdtempSync(join(tmpdir(), 'hexactra-banner-'));
    // Headful: a real window on the display. Never --headless (AGENTS.md, "Never a headless browser").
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

  afterAll(() => {
    vi.unstubAllGlobals();
    page?.close();
    chrome?.kill('SIGTERM');
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  it('closes the app banner with its close control, then signs in with a real, trusted click; "Open" is never pressed', async () => {
    await load(PAGE);
    // The banner really covers the button in this browser.
    expect(await evaluate<string>('(() => { const r = document.getElementById("signin").getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).closest("#bar") ? "covered" : "clear"; })()')).toBe('covered');
    const r = await handleRequest(req('#signin'));
    expect(r).toMatchObject({ ok: true, result: { method: 'pointer', cleared: 'closed' } });
    expect(await evaluate('window.__clicks')).toEqual([
      ['close', true],
      ['signin', true],
    ]);
  }, 30_000);

  it('a banner with no close control: the script click is the last resort, and the result says the element was covered', async () => {
    await load(PAGE.replace('<button id="x" aria-label="Close">&times;</button>', ''));
    const r = await handleRequest(req('#signin'));
    expect(r).toMatchObject({ ok: true, result: { method: 'synthetic', why: 'covered' } });
    expect(await evaluate('window.__clicks')).toEqual([['signin', false]]);
  }, 30_000);
});
