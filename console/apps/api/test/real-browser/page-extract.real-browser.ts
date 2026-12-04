// page_extract's script in real, headful Chrome, evaluated exactly as the extension evaluates it (#1348): CDP Runtime.evaluate with
// replMode, returnByValue, awaitPromise and userGesture (apps/chrome-extension/src/cdp.ts, `evaluate`). The unit tests run the script in
// jsdom with plain eval; this proves the value comes back through the extension's own call (run 2ac5c6ea got `{}` before the fix).
// Never headless (AGENTS.md, "Never a headless browser"): Chrome opens a window on the display. In CI and containers: under `xvfb-run -a`.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractScript, type ExtractValue } from '@marinoscar/hexactra-browser-agent';

const CHROME = process.env.HEXACTRA_REAL_CHROME || '/usr/bin/google-chrome';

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

const PAGE = `<!doctype html><title>Bills</title><main>
  <section id="bills"><h2>Billing history</h2><p>Nov 23, 2026 — Total $275.29</p><p>Nov 23, 2026 — Total $275.29</p>
    <p id="more" hidden>Payment due Dec 15, 2026</p><button onclick="document.getElementById('more').toggleAttribute('hidden')">See more</button></section>
  <section id="usage"><h2>Usage</h2><p>12 GB</p></section>
  <button aria-haspopup="menu" onclick="document.title='menu opened'">More</button>
</main>`;

/** The extension's evaluate, parameter for parameter. */
async function evaluate(expression: string): Promise<unknown> {
  const r = await page.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
    replMode: true,
    allowUnsafeEvalBlockedByCSP: true,
  });
  if (r.exceptionDetails) throw new Error(`script threw: ${r.exceptionDetails.text ?? ''}`);
  return r.result?.value;
}

beforeAll(async () => {
  profile = mkdtempSync(join(tmpdir(), 'hexactra-page-extract-'));
  // Headful: a real window on the display. No headless flag of any kind.
  chrome = spawn(CHROME, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,1000', 'about:blank'], { stdio: 'ignore' });
  let port = '';
  for (let i = 0; i < 150 && !port; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]!.trim();
    } catch {
      port = '';
    }
  }
  if (!port) throw new Error('Chrome did not open its DevTools port');
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  page = await Cdp.open(targets.find((t) => t.type === 'page')!.webSocketDebuggerUrl);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  const { frameTree } = await page.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
  await page.send('Page.setDocumentContent', { frameId: frameTree.frame.id, html: PAGE });
});

afterAll(() => {
  page?.close();
  chrome?.kill('SIGKILL');
  if (profile) rmSync(profile, { recursive: true, force: true });
});

describe('page_extract in real Chrome, through the extension\'s evaluate (#1348)', () => {
  it('returns the extraction, not a pending Promise: expanded once, sections, duplicate lines dropped, menus left alone', async () => {
    const v = (await evaluate(extractScript({ selector: null, expand: true, load_more: true, links: false }))) as ExtractValue;
    expect(v).toMatchObject({ ok: true, scope: 'main', expanded: 1 });
    expect(v.captured).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(v.sections).toEqual([
      { heading: 'Billing history', level: 2, selector: '#bills' },
      { heading: 'Usage', level: 2, selector: '#usage' },
    ]);
    expect(v.text).toContain('Payment due Dec 15, 2026');
    expect(v.text!.match(/Total \$275\.29/g)).toHaveLength(1);
    expect(await evaluate('document.title')).toBe('Bills');
  });

  it('reads one section, and says when the selector matches nothing', async () => {
    const one = (await evaluate(extractScript({ selector: '#usage', expand: false, load_more: false, links: false }))) as ExtractValue;
    expect(one).toMatchObject({ ok: true, scope: '#usage' });
    expect(one.text).toBe('Usage\n\n12 GB');
    expect(await evaluate(extractScript({ selector: '#nope', expand: false, load_more: false, links: false }))).toEqual({ ok: false, error: 'no element matches the selector' });
  });
});
