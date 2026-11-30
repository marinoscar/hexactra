// Ordinary att.com-like controls clicked with real, trusted input (E58.14, #1236), in real headful Chrome. Never headless: run it under a
// display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/hit-test-real-chrome.test.ts
//
// As in banner-real-chrome.test.ts, the extension's own `click` (handleRequest in src/remote.ts) runs unchanged; only its `chrome.*` calls
// are carried to a real Chrome over its DevTools protocol, so the hit test, the layout and the trusted mouse events are the browser's own.
// Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { handleRequest, type BridgeRequest } from '../src/remote';

const CHROME = process.env.HEXACTRA_REAL_CHROME;

const page = (style: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; font: 14px sans-serif; }
  .card { width: 380px; margin: 40px auto; padding: 24px; border: 1px solid #ddd; border-radius: 8px; }
  .pill { display: block; width: 100%; height: 44px; border: 0; border-radius: 22px; background: #0057b8; color: #fff; font-weight: 700; }
  .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  ${style}
</style></head><body>${body}
<script>
  window.__clicks = [];
  for (const el of document.querySelectorAll('[data-watch]')) el.addEventListener('click', (e) => window.__clicks.push([el.id || el.getAttribute('data-watch'), e.isTrusted]));
  window.__ready = true;
</script></body></html>`;

/** The structures att.com's sign-in page can have (the live page could not be loaded from CI), each with the control to click. */
const FIXTURES: Array<{ name: string; html: string; selector: string; watch: string; checks?: string }> = [
  {
    name: 'a checkbox visually hidden (clipped to 1px), styled through its <label for>',
    html: page(
      '.cb { position: relative; margin: 16px 0; } .cb label { display: flex; gap: 8px; align-items: center; cursor: pointer; } .box { width: 18px; height: 18px; border: 2px solid #333; border-radius: 3px; }',
      '<div class="card"><div class="cb"><input type="checkbox" id="keepMeIn" class="sr-only" data-watch="keepMeIn"><label for="keepMeIn"><span class="box"></span>Keep me signed in</label></div></div>',
    ),
    selector: '#keepMeIn',
    watch: 'keepMeIn',
    checks: 'document.getElementById("keepMeIn").checked',
  },
  {
    name: 'a checkbox with no size (opacity 0, 0 x 0), styled through its <label for>',
    html: page(
      '.cb label { display: flex; gap: 8px; align-items: center; } .cb input { opacity: 0; width: 0; height: 0; margin: 0; position: absolute; } .box { width: 18px; height: 18px; border: 2px solid #333; }',
      '<div class="card"><div class="cb"><input type="checkbox" id="keepMeIn" data-watch="keepMeIn"><label for="keepMeIn"><span class="box"></span>Keep me signed in</label></div></div>',
    ),
    selector: '#keepMeIn',
    watch: 'keepMeIn',
    checks: 'document.getElementById("keepMeIn").checked',
  },
  {
    name: 'a checkbox moved off screen (left: -9999px), styled through its <label for>',
    html: page(
      '.cb label { display: flex; gap: 8px; align-items: center; } .cb input { position: absolute; left: -9999px; } .box { width: 18px; height: 18px; border: 2px solid #333; }',
      '<div class="card"><div class="cb"><input type="checkbox" id="keepMeIn" data-watch="keepMeIn"><label for="keepMeIn"><span class="box"></span>Keep me signed in</label></div></div>',
    ),
    selector: '#keepMeIn',
    watch: 'keepMeIn',
    checks: 'document.getElementById("keepMeIn").checked',
  },
  {
    name: 'a custom element with display: contents that holds the real button',
    html: page('att-button { display: contents; }', '<div class="card"><att-button id="continueFromUserLogin" data-watch="continueFromUserLogin"><button class="pill">Continue</button></att-button></div>'),
    selector: '#continueFromUserLogin',
    watch: 'continueFromUserLogin',
  },
  {
    name: 'a pill button whose inner <span> and ::before are what the mouse hits',
    html: page('.pill { position: relative; } .pill::before { content: ""; position: absolute; inset: 0; border-radius: 22px; }', '<div class="card"><button id="signin" class="pill" data-watch="signin"><span>Sign in</span></button></div>'),
    selector: '#signin',
    watch: 'signin',
  },
  {
    name: 'a button under CSS zoom',
    html: page('body { zoom: 0.8; }', '<div class="card"><button id="signin" class="pill" data-watch="signin">Sign in</button></div>'),
    selector: '#signin',
    watch: 'signin',
  },
  {
    name: 'a button on a page with an app banner in an iframe at the bottom',
    html: page(
      '#branch-banner-iframe { position: fixed; left: 0; bottom: 0; width: 100%; height: 76px; border: 0; z-index: 99999; box-shadow: 0 -2px 6px rgba(0,0,0,.2); } body { margin-bottom: 76px; }',
      '<div class="card"><button id="continueFromUserLogin" class="pill" data-watch="continueFromUserLogin">Continue</button></div><iframe id="branch-banner-iframe" srcdoc="<body style=&quot;margin:0;display:flex;align-items:center;justify-content:space-between;height:76px;padding:0 12px&quot;><span>&times; AT&amp;T app</span><a href=#>Open</a></body>"></iframe>',
    ),
    selector: '#continueFromUserLogin',
    watch: 'continueFromUserLogin',
  },
  {
    name: 'a button whose card is still sliding in (a transform transition)',
    html: page(
      '.card { transition: transform 1.2s linear; } .card.in { transform: translateY(-160px); } body { padding-top: 200px; }',
      '<div class="card" id="card"><button id="signin" class="pill" data-watch="signin">Sign in</button></div><script>requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById("card").classList.add("in")));</script>',
    ),
    selector: '#signin',
    watch: 'signin',
  },
];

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

const req = (selector: string): BridgeRequest => ({ type: 'request', id: 'op-1', action: { type: 'click', selector, tab_id: 1 }, deadline_ms: Date.now() + 10_000 });

describe.skipIf(!CHROME)('ordinary controls get a real, trusted click, in real headful Chrome (E58.14)', () => {
  beforeAll(async () => {
    if (!existsSync(CHROME!)) throw new Error(`HEXACTRA_REAL_CHROME=${CHROME} does not exist`);
    if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
    profile = mkdtempSync(join(tmpdir(), 'hexactra-hit-'));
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
    const t = { id: 1, windowId: 1, url: 'https://signin.att.example/', title: 'Sign in', active: true, status: 'complete' };
    vi.stubGlobal('chrome', {
      runtime: { getManifest: () => ({ version: '0.2.0' }), getURL: (p: string) => `chrome-extension://test/${p}` },
      tabs: { get: async () => t, query: async () => [t], update: async () => t, onUpdated: { addListener: () => undefined, removeListener: () => undefined } },
      scripting: {
        executeScript: async ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) => [{ result: await evaluate(`(${func.toString()})(...${JSON.stringify(args ?? [])})`) }],
      },
      debugger: {
        attach: async () => undefined,
        sendCommand: async (_t: unknown, method: string, params?: Record<string, unknown>) => tab.send(method, params ?? {}),
        onDetach: { addListener: () => undefined },
      },
    });
  }, 30_000);

  afterAll(() => {
    vi.unstubAllGlobals();
    tab?.close();
    chrome?.kill('SIGTERM');
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  it('a control really covered by a dialog is clicked by script, and the result says what covered it and which extension ran', async () => {
    await load(
      page(
        '.veil { position: fixed; inset: 0; background: rgba(0,0,0,.4); } .dialog { position: fixed; left: 0; right: 0; top: 0; bottom: 0; margin: auto; width: 300px; height: 200px; background: #fff; }',
        '<div class="card"><button id="signin" class="pill" data-watch="signin">Sign in</button></div><div class="veil" id="veil"></div><div class="dialog" role="dialog">Heads up</div>',
      ),
    );
    const r = (await handleRequest(req('#signin'))) as { ok: boolean; result: Record<string, unknown> };
    expect(r.result).toMatchObject({ method: 'synthetic', why: 'covered', top: 'div#veil.veil', ext: '0.2.0' });
    expect(await evaluate('window.__clicks')).toEqual([['signin', false]]);
  }, 30_000);

  it('a selector that matches several elements says how many', async () => {
    await load(page('.skip { position: absolute; left: -9999px; }', '<a class="skip" href="#main">Skip to content</a><div class="card" id="main"><a href="#bills" data-watch="bills">Billing history</a></div>'));
    const r = (await handleRequest(req('a'))) as { ok: boolean; result: Record<string, unknown> };
    expect(r.result).toMatchObject({ method: 'synthetic', why: 'offscreen', matches: 2 });
  }, 30_000);

  for (const f of FIXTURES) {
    it(`${f.name}: clicked with the mouse, trusted`, async () => {
      await load(f.html);
      const r = (await handleRequest(req(f.selector))) as { ok: boolean; result: Record<string, unknown> };
      expect(r.ok).toBe(true);
      expect(r.result).toMatchObject({ method: 'pointer' });
      const clicks = await evaluate<Array<[string, boolean]>>('window.__clicks');
      expect(clicks.filter(([id]) => id === f.watch)).toEqual([[f.watch, true]]);
      if (f.checks) expect(await evaluate<boolean>(f.checks)).toBe(true);
    }, 30_000);
  }
});
