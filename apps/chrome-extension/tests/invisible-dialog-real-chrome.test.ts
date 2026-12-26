// An invisible or fading dialog over a button, in real, headful Chrome (E59.12, #1319). Never headless: run it under a display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/invisible-dialog-real-chrome.test.ts
//
// The owner's runs 7008dc34, e0648201 and 95f8e4f0: AT&T's remembered-device button `#savedUserUserButton0` was clicked by script because
// "ngb-modal-window.d-block.fixed is on top of it" (its "Heads up" dialog, open but invisible or still fading). The extension's own `click`
// (handleRequest in src/remote.ts) runs here unchanged; only its `chrome.*` calls are carried to a real Chrome over the DevTools protocol, so
// the hit test, the opacity, the transition and the trusted mouse events are the browser's own. Skipped without HEXACTRA_REAL_CHROME.
import { startChrome, stopChrome, TEARDOWN_MS, type RealChrome } from './real-chrome';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { handleRequest, type BridgeRequest } from '../src/remote';

const CHROME = process.env.HEXACTRA_REAL_CHROME;

/** An AT&T-like sign-in page: the saved-user button, and an `ngb-modal-window` over the whole page whose state each case sets. */
function page(modal: string, css = '', script = '') {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; height: 100%; font: 16px sans-serif; }
  main { padding: 120px 0; display: flex; justify-content: center; }
  #saved { width: 280px; height: 56px; }
  ngb-modal-window { position: fixed; inset: 0; display: block; z-index: 1050; }
  .modal-dialog { width: 360px; margin: 80px auto; background: #fff; border: 1px solid #888; padding: 16px; }
  ${css}
</style></head><body><main><button id="saved">Sam Example (saved user)</button></main>
${modal}
<script>
  window.__clicks = [];
  document.getElementById('saved').addEventListener('click', (e) => window.__clicks.push(['saved', e.isTrusted]));
  for (const b of document.querySelectorAll('ngb-modal-window button')) b.addEventListener('click', (e) => {
    window.__clicks.push([b.id, e.isTrusted]);
    if (b.dataset.shuts) document.querySelector('ngb-modal-window').remove();
  });
  ${script}
</script></body></html>`;
}

const HEADS_UP = (style: string) =>
  `<ngb-modal-window class="d-block fixed" role="dialog" aria-modal="true" aria-labelledby="ht" style="${style}"><div class="modal-dialog"><h2 id="ht">Heads up</h2><p>This feature reduces the need to sign in again on this device.</p><button id="cancel" data-shuts="1">Cancel</button> <button id="gotit" data-shuts="1">Got it</button></div></ngb-modal-window>`;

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
let page_: Cdp;

async function evaluate<T>(expression: string): Promise<T> {
  const r = await page_.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value as T;
}

async function load(html: string) {
  await page_.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(html).toString('base64')}` });
  for (let i = 0; i < 50; i += 1) {
    if ((await evaluate<string>('document.readyState')) === 'complete' && (await evaluate<boolean>('!!document.getElementById("saved")'))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the fixture did not load');
}

const req = (selector: string): BridgeRequest => ({ type: 'request', id: 'op-1', action: { type: 'click', selector, tab_id: 1 }, deadline_ms: Date.now() + 10_000 });

const covered = () => evaluate<boolean>('(() => { const r = document.getElementById("saved").getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!h && h.id !== "saved"; })()');

describe.skipIf(!CHROME)('an invisible or fading dialog over the target, in real headful Chrome (E59.12)', () => {
  beforeAll(async () => {
    // Headful: a real window on the display (AGENTS.md, "Never a headless browser").
    chrome = await startChrome(CHROME!, 'hexactra-invisible-dialog-');
    const port = chrome.port;
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
    page_ = await Cdp.open(targets.find((t) => t.type === 'page')!.webSocketDebuggerUrl);
    await page_.send('Page.enable');
    await page_.send('Runtime.enable');
    resetCdp();
    const tab = { id: 1, windowId: 1, url: 'https://signin.att.example/', title: 'Sign in', active: true, status: 'complete' };
    vi.stubGlobal('chrome', {
      tabs: { get: async () => tab, query: async () => [tab], update: async () => tab, onUpdated: { addListener: () => undefined, removeListener: () => undefined } },
      scripting: {
        executeScript: async ({ func, args }: { func: (...a: unknown[]) => unknown; args: unknown[] }) => [{ result: await evaluate(`(${func.toString()})(...${JSON.stringify(args ?? [])})`) }],
      },
      debugger: {
        attach: async () => undefined,
        sendCommand: async (_t: unknown, method: string, params?: Record<string, unknown>) => page_.send(method, params ?? {}),
        onDetach: { addListener: () => undefined },
      },
    });
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    page_?.close();
    await stopChrome(chrome);
  }, TEARDOWN_MS);

  it('a fading ngb-modal-window over the saved-user button: waits for it, then a real, trusted click; no script click', async () => {
    // Closing: opacity 1 -> 0 over 1 s, then gone, as Angular's modal fades out after a dismissal.
    await load(
      page(
        HEADS_UP('transition: opacity 1000ms linear'),
        '',
        `const m = document.querySelector('ngb-modal-window'); requestAnimationFrame(() => requestAnimationFrame(() => { m.style.opacity = '0'; m.addEventListener('transitionend', () => m.remove()); }));`,
      ),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(await covered()).toBe(true);
    const r = await handleRequest(req('#saved'));
    // A real click, never the script click. On a busy machine the fade can end during the first re-look, so `cleared` may be absent.
    expect(r).toMatchObject({ ok: true, result: { method: 'pointer' } });
    expect([undefined, 'waited']).toContain((r as { result: { cleared?: string } }).result.cleared);
    expect(await evaluate('window.__clicks')).toEqual([['saved', true]]);
  }, 30_000);

  it('an invisible (opacity 0) "Heads up" dialog that stays: "Got it" gets a real click, then the button; "Cancel" never; no script click', async () => {
    await load(page(HEADS_UP('opacity: 0')));
    expect(await covered()).toBe(true);
    const r = await handleRequest(req('#saved'));
    expect(r).toMatchObject({ ok: true, result: { method: 'pointer', cleared: 'dialog' } });
    expect(await evaluate('window.__clicks')).toEqual([
      ['gotit', true],
      ['saved', true],
    ]);
  }, 30_000);

  it('a visible dialog with a close control: closed with a real click, then the button with a real click', async () => {
    await load(page(`<ngb-modal-window role="dialog" aria-modal="true"><div class="modal-dialog"><h2>A new offer for you</h2><button id="x" aria-label="Close" data-shuts="1">\u00d7</button> <button id="accept" data-shuts="1">Accept offer</button></div></ngb-modal-window>`));
    const r = await handleRequest(req('#saved'));
    expect(r).toMatchObject({ ok: true, result: { method: 'pointer', cleared: 'dialog' } });
    expect(await evaluate('window.__clicks')).toEqual([
      ['x', true],
      ['saved', true],
    ]);
  }, 30_000);

  it('a visible dialog whose only controls commit or cancel ("Pay now", "Cancel"): neither is pressed; the script click, with the reason', async () => {
    await load(page(`<ngb-modal-window role="dialog" aria-modal="true"><div class="modal-dialog"><h2>Confirm payment</h2><p>Pay $42.00 now?</p><button id="pay" data-shuts="1">Pay now</button> <button id="cancel" data-shuts="1">Cancel</button> <button id="ok" data-shuts="1">OK</button></div></ngb-modal-window>`));
    const r = await handleRequest(req('#saved'));
    expect(r).toMatchObject({ ok: true, result: { method: 'synthetic', why: 'covered' } });
    expect(await evaluate('window.__clicks')).toEqual([['saved', false]]);
  }, 30_000);

  it('a ghost overlay with no control that stays: bounded wait, then the script click, which says the cover was invisible', async () => {
    await load(page('<div id="ghost" style="position: fixed; inset: 0; z-index: 9"></div>'));
    expect(await covered()).toBe(true);
    const t0 = Date.now();
    const r = await handleRequest(req('#saved'));
    expect(Date.now() - t0).toBeLessThan(4_000);
    expect(r).toMatchObject({ ok: true, result: { method: 'synthetic', why: 'covered', cover: 'invisible', top: 'div#ghost' } });
    expect(await evaluate('window.__clicks')).toEqual([['saved', false]]);
  }, 30_000);

  // E61.22 (#1642), owner run 7446f56b: a dialog closed by making it transparent and ignoring the mouse, still laid out over the page.
  const SHEET = `<style>
    #sheet { position: fixed; top: 50%; left: 50%; width: 300px; transform: translate(-50%, -50%) scale(.96); opacity: 0; pointer-events: none; background: #fff; transition: opacity 600ms linear; }
    #sheet.active { opacity: 1; pointer-events: auto; transition: none; }
    #drawer { position: fixed; left: 0; right: 0; bottom: 0; transform: translateY(100%); pointer-events: none; }
    .reveal { opacity: 0; pointer-events: none; }
    #box { position: absolute; opacity: 0; pointer-events: none; }
    #veil { position: absolute; opacity: 0; }
  </style>
  <p>Total due 1,500</p>
  <label><input id="box" type="checkbox"> Send me a receipt</label>
  <button id="veil">Upload a file</button>
  <p class="reveal">Fades in on scroll</p>
  <div id="sheet"><p>Switch the method?</p><p>1</p><button id="confirm">Yes, switch</button></div>
  <div id="drawer"><p>Pick an account</p><button id="drawer-cancel">Close the drawer</button></div>
  <script>for (const id of ['confirm', 'drawer-cancel']) document.getElementById(id).addEventListener('click', (e) => window.__clicks.push([id, e.isTrusted]));</script>`;
  // The page's own script, with the sheet after it, so `__clicks` exists.
  const sheetPage = () => page('').replace('</body>', `${SHEET}</body>`);
  const read = async (type: 'elements' | 'text') => (await handleRequest({ ...req(''), action: { type, tab_id: 1 } as BridgeRequest['action'] })) as { result: { elements: Array<{ selector: string }>; text: string } };

  it('a closed dialog and a drawer below the window: not in the elements or the text; styled controls and scroll-reveal text still are', async () => {
    await load(sheetPage());
    const before = await evaluate<string>('document.documentElement.outerHTML');
    expect((await read('elements')).result.elements.map((e) => e.selector)).toEqual(['#saved', '#box', '#veil']);
    const text = (await read('text')).result.text;
    for (const gone of ['Switch the method?', 'Yes, switch', 'Pick an account', 'Close the drawer']) expect(text).not.toContain(gone);
    for (const kept of ['Sam Example', 'Total due 1,500', 'Send me a receipt', 'Fades in on scroll']) expect(text).toContain(kept);
    // Reading changes nothing on the page.
    expect(await evaluate('document.documentElement.outerHTML')).toBe(before);
    await evaluate('document.getElementById("sheet").classList.add("active")');
    expect((await read('elements')).result.elements.map((e) => e.selector)).toContain('#confirm');
    expect((await read('text')).result.text).toContain('Switch the method?');
  }, 30_000);

  it('a click on a button of a closed dialog or drawer: refused with the reason, and no event reaches it', async () => {
    await load(sheetPage());
    for (const [selector, layer] of [['#confirm', 'div#sheet'], ['#drawer-cancel', 'div#drawer']]) {
      const r = (await handleRequest(req(selector!))) as { ok: boolean; error?: unknown };
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).toContain(`it is inside ${layer}, which is closed`);
    }
    expect(await evaluate('window.__clicks')).toEqual([]);
  }, 30_000);

  it('a click on a button of a dialog that is opening: waits for it, then a real click', async () => {
    await load(sheetPage());
    await evaluate('void setTimeout(() => document.getElementById("sheet").classList.add("active"), 700)');
    expect(await handleRequest(req('#confirm'))).toMatchObject({ ok: true, result: { method: 'pointer' } });
    expect(await evaluate('window.__clicks')).toEqual([['confirm', true]]);
  }, 30_000);
});
