// A trusted click on a page that draws frames slowly (E59.14, #1323), in real headful Chrome. Never headless: run it under a display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/slow-page-click-real-chrome.test.ts
//
// Chrome answers a mouse move only once the page handled it, at its next frame. On owner run ec1b923e (AT&T's sign-in) every click took
// 6.8-8.8 s: the pointer path (E59.10) waited a frame for each of its 6-10 moves. The extension's own `click` (handleRequest in
// src/remote.ts) runs unchanged here; only its `chrome.*` calls are carried to a real Chrome over its DevTools protocol.
// Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { startChrome, stopChrome, TEARDOWN_MS, type RealChrome } from './real-chrome';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { POINTER_STEPS, resetCdp } from '../src/cdp';
import { handleRequest, type BridgeRequest } from '../src/remote';

const CHROME = process.env.HEXACTRA_REAL_CHROME;

/** A sign-in button on a page whose every frame takes FRAME_MS of script (an animation that keeps the page busy). */
const FRAME_MS = 400;
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; font: 14px sans-serif; } button { display: block; margin: 200px auto; width: 300px; height: 44px; }
</style></head><body><button id="signin">Sign in</button>
<script>
  window.__moves = 0; window.__clicks = [];
  addEventListener('mousemove', (e) => { if (e.isTrusted) window.__moves += 1; }, true);
  document.getElementById('signin').addEventListener('click', (e) => window.__clicks.push(e.isTrusted));
  window.__slow = true;
  const frame = () => { const t = performance.now(); while (window.__slow && performance.now() - t < ${FRAME_MS}) {} requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  window.__ready = true;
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

let chrome: RealChrome | null = null;
let tab: Cdp;

async function evaluate<T>(expression: string): Promise<T> {
  const r = await tab.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value as T;
}

describe.skipIf(!CHROME)('a trusted click on a page that draws frames slowly, in real headful Chrome (E59.14)', () => {
  beforeAll(async () => {
    // Headful: a real window on the display (AGENTS.md, "Never a headless browser").
    chrome = await startChrome(CHROME!, 'hexactra-slow-');
    const targets = (await (await fetch(`http://127.0.0.1:${chrome.port}/json`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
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

  afterAll(async () => {
    vi.unstubAllGlobals();
    tab?.close();
    await stopChrome(chrome);
  }, TEARDOWN_MS);

  it('clicks with the mouse after the pointer travelled, in a few frames, not one frame per move', async () => {
    await tab.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(PAGE).toString('base64')}` });
    for (let i = 0; i < 50 && !(await evaluate<boolean>('window.__ready === true').catch(() => false)); i += 1) await new Promise((r) => setTimeout(r, 100));
    // What one move costs on this page: a frame.
    let t = Date.now();
    await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5, button: 'none' });
    await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 6, y: 6, button: 'none' });
    const move = (Date.now() - t) / 2;
    expect(move).toBeGreaterThan(FRAME_MS / 2);
    t = Date.now();
    const r = (await handleRequest({ type: 'request', id: 'op-1', action: { type: 'click', selector: '#signin', tab_id: 1 }, deadline_ms: Date.now() + 30_000 })) as { ok: boolean; result: Record<string, unknown> };
    const took = Date.now() - t;
    await evaluate('window.__slow = false');
    process.stderr.write(`one move ${Math.round(move)} ms; the click ${took} ms\n`);
    expect(r.ok).toBe(true);
    expect(r.result).toMatchObject({ method: 'pointer' });
    expect(await evaluate<boolean[]>('window.__clicks')).toEqual([true]);
    expect(await evaluate<number>('window.__moves')).toBeGreaterThanOrEqual(2);
    // Before E59.14 the path alone cost one frame per move (6 to 10 of them), on top of the page reads and the press: at least
    // 6 + 4 frames (4.4 s here). Now one frame for the whole path: about 5 frames (2.0 s). One move measured alone can read under a
    // frame (sent mid-frame), so the bound is the page's own frame time.
    expect(took).toBeLessThan(FRAME_MS * (POINTER_STEPS[0] + 1));
  }, 60_000);
});
