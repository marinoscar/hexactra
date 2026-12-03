// The live view (#1300) in real, headful Chrome: frames a second while a page moves, one a second while it stands still, and the time
// from a change on the page to its frame. Never headless: run it under a display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/live-view-real-chrome.test.ts
//
// The extension's own src/live-view.ts runs unchanged; only `chrome.debugger.*` is carried to the real browser over its DevTools protocol
// (the same shim as recorder-real-chrome.test.ts). It is asked the way the console asks: again as soon as a frame came, at most 10 a second.
// Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { resetRecorder } from '../src/recorder';
import { liveFrame, liveOnTab, resetLiveView } from '../src/live-view';

const CHROME = process.env.HEXACTRA_REAL_CHROME;

const SPINNER = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; font: 20px sans-serif; }
  .s { width: 120px; height: 120px; margin: 60px; border: 16px solid #ddd; border-top-color: #36c; border-radius: 50%; animation: r 0.8s linear infinite; }
  @keyframes r { to { transform: rotate(360deg); } }
</style></head><body><div class="s"></div><a id="go" href="/still">still</a></body></html>`;
const STILL = `<!doctype html><html><head><meta charset="utf-8"></head><body style="font: 32px sans-serif; background: #fec"><h1>A page that does not move</h1></body></html>`;

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message: string } };

class Browser {
  private id = 0;
  private waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  readonly listeners: ((m: Msg) => void)[] = [];
  constructor(private ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data)) as Msg;
      if (m.id !== undefined) {
        const w = this.waiting.get(m.id);
        if (!w) return;
        this.waiting.delete(m.id);
        if (m.error) w.fail(new Error(m.error.message));
        else w.ok(m.result);
        return;
      }
      for (const l of this.listeners) l(m);
    });
  }
  static async open(url: string): Promise<Browser> {
    const ws = new WebSocket(url);
    await new Promise<void>((ok, fail) => {
      ws.addEventListener('open', () => ok());
      ws.addEventListener('error', () => fail(new Error('cannot reach Chrome')));
    });
    return new Browser(ws);
  }
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((ok, fail) => this.waiting.set(id, { ok: ok as (v: unknown) => void, fail }));
  }
  close() {
    this.ws.close();
  }
}

interface Tab {
  id: number;
  targetId: string;
  /** The extension's session (chrome.debugger). */
  ext: string;
  /** The test's own session (drives the page, sees navigations and dialogs). */
  ctl: string;
}

let chrome: ChildProcess | null = null;
let profile = '';
let server: Server;
let origin = '';
let b: Browser;
const tabs = new Map<number, Tab>();
let nextTab = 1;
const listeners = { event: [] as ((s: { tabId?: number }, m: string, p: unknown) => void)[], detach: [] as ((s: { tabId?: number }, r: string) => void)[], activated: [] as ((i: { tabId: number; windowId: number }) => void)[], committed: [] as ((d: { tabId: number; frameId: number }) => void)[], removed: [] as ((id: number) => void)[], replaced: [] as ((a: number, r: number) => void)[] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `p`, or a failure that names the step that did not answer (a hang shows where it is, not only the test's timeout). */
function within<T>(what: string, p: Promise<T>, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error(`${what}: no answer in ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
}

async function adopt(targetId: string): Promise<Tab> {
  const { sessionId: ext } = await b.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  const { sessionId: ctl } = await b.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  await b.send('Page.enable', {}, ctl);
  await b.send('Runtime.enable', {}, ctl);
  const tab = { id: nextTab++, targetId, ext, ctl };
  tabs.set(tab.id, tab);
  return tab;
}

const byExt = (sessionId?: string) => [...tabs.values()].find((t) => t.ext === sessionId);
const byCtl = (sessionId?: string) => [...tabs.values()].find((t) => t.ctl === sessionId);

async function evaluate<T>(tab: Tab, expression: string, userGesture = false): Promise<T> {
  const r = await b.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture }, tab.ctl);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value as T;
}

async function navigate(tab: Tab, url: string) {
  await b.send('Page.navigate', { url }, tab.ctl);
  for (let i = 0; i < 100; i += 1) {
    await sleep(100);
    try {
      if ((await evaluate<string>(tab, 'document.readyState')) === 'complete') return;
    } catch {
      // between documents
    }
  }
  throw new Error(`${url} did not load`);
}


type Answer = { seq: number; data?: string; captured_at?: number; width?: number; height?: number; unchanged?: boolean };

describe.skipIf(!CHROME)('the live view streams the tab, in real headful Chrome (#1300)', () => {
  beforeAll(async () => {
    if (!existsSync(CHROME!)) throw new Error(`HEXACTRA_REAL_CHROME=${CHROME} does not exist`);
    if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
    server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      res.writeHead(200, { 'content-type': 'text/html' }).end(path === '/still' ? STILL : SPINNER);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    profile = mkdtempSync(join(tmpdir(), 'hexactra-live-'));
    // Headful: a real window on the display (AGENTS.md, "Never a headless browser").
    chrome = spawn(CHROME!, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
    let devtools = '';
    for (let i = 0; i < 100 && !devtools; i += 1) {
      await sleep(100);
      try {
        const [p, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
        if (p && path) devtools = `ws://127.0.0.1:${p.trim()}${path.trim()}`;
      } catch {
        devtools = '';
      }
    }
    if (!devtools) throw new Error('Chrome did not open its DevTools port');
    b = await Browser.open(devtools);
    const { targetId } = await b.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', newWindow: true });
    await adopt(targetId);
    b.listeners.push((m) => {
      const ext = byExt(m.sessionId);
      if (ext && m.method) for (const l of listeners.event) l({ tabId: ext.id }, m.method, m.params);
      const ctl = byCtl(m.sessionId);
      if (ctl && m.method === 'Page.frameNavigated' && !(m.params as { frame: { parentId?: string } }).frame.parentId) {
        for (const l of listeners.committed) l({ tabId: ctl.id, frameId: 0 });
      }
    });
    resetCdp();
    resetRecorder();
    resetLiveView();
    vi.stubGlobal('chrome', {
      debugger: {
        attach: async () => undefined,
        detach: async () => undefined,
        sendCommand: async (t: { tabId: number }, method: string, params?: Record<string, unknown>) => {
          const tab = tabs.get(t.tabId);
          if (!tab) throw new Error('No tab with given id');
          return b.send(method, params ?? {}, tab.ext);
        },
        onEvent: { addListener: (l: (typeof listeners.event)[number]) => listeners.event.push(l) },
        onDetach: { addListener: (l: (typeof listeners.detach)[number]) => listeners.detach.push(l) },
      },
      tabs: { get: async (id: number) => ({ id, windowId: 1 }), onRemoved: { addListener: (l: (typeof listeners.removed)[number]) => listeners.removed.push(l) } },
      webNavigation: { onCommitted: { addListener: (l: (typeof listeners.committed)[number]) => listeners.committed.push(l) } },
    });
  }, 60_000);

  afterAll(async () => {
    resetLiveView();
    vi.unstubAllGlobals();
    b?.close();
    const exited = chrome && chrome.exitCode === null ? new Promise((r) => chrome!.once('exit', r)) : Promise.resolve();
    chrome?.kill('SIGTERM');
    await Promise.race([exited, sleep(5_000)]);
    server?.close();
    try {
      if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Chrome may still be writing its profile; the temp directory is left
    }
  });

  /** Ask as the console does for `ms`: the next frame after the last, at most 10 a second. */
  async function watchFor(tab: Tab, ms: number, after = 0) {
    const got: { at: number; captured: number; data: string; width: number }[] = [];
    let seq = after;
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const started = Date.now();
      const r = (await within('live_frame', liveFrame(tab.id, { after: seq, waitMs: 800 }))) as Answer;
      if (r.data && r.seq > seq) {
        seq = r.seq;
        got.push({ at: Date.now(), captured: r.captured_at ?? Date.now(), data: r.data, width: r.width ?? 0 });
        const left = 100 - (Date.now() - started);
        if (left > 0) await sleep(left);
      }
    }
    return { got, seq };
  }

  it('about 10 fps on a moving page, a frame a second on a still one, and a change shown in well under a second', async () => {
    const tab = tabs.get(1)!;
    await navigate(tab, `${origin}/`);
    await watchFor(tab, 600);
    const moving = await watchFor(tab, 3_000);
    const fps = moving.got.length / 3;
    const latencies = moving.got.map((f) => f.at - f.captured).sort((x, y) => x - y);
    const median = latencies[Math.floor(latencies.length / 2)] ?? -1;

    await navigate(tab, `${origin}/still`);
    await watchFor(tab, 1_000);
    const still = await watchFor(tab, 3_000);
    const stillFps = still.got.length / 3;

    // A change on the still page: from the moment the page is told, to the first frame that shows it.
    const changes: number[] = [];
    let seq = still.seq;
    for (let i = 0; i < 5; i += 1) {
      const before = ((await liveFrame(tab.id, { after: 0 })) as Answer).data;
      const t0 = Date.now();
      await evaluate(tab, `document.body.style.background = '${['#cfe', '#fce', '#ecf', '#efc', '#cef'][i]}'; true`);
      for (;;) {
        const r = (await within('live_frame', liveFrame(tab.id, { after: seq, waitMs: 800 }))) as Answer;
        if (r.seq > seq) seq = r.seq;
        if (r.data && r.data !== before) break;
        if (Date.now() - t0 > 5_000) throw new Error('the change never showed');
      }
      changes.push(Date.now() - t0);
    }
    changes.sort((x, y) => x - y);
    const width = moving.got.at(-1)?.width ?? 0;
    const kbPerSec = Math.round(moving.got.reduce((n, f) => n + (f.data.length * 3) / 4, 0) / 3 / 1024);
    process.stdout.write('live view ' + JSON.stringify({ movingFps: +fps.toFixed(1), stillFps: +stillFps.toFixed(1), captureToAnswerMedianMs: median, changeToFrameMs: changes, width, movingKBps: kbPerSec }) + '\n');
    expect(fps).toBeGreaterThanOrEqual(5);
    expect(fps).toBeLessThanOrEqual(11);
    expect(stillFps).toBeGreaterThanOrEqual(0.9);
    expect(changes[Math.floor(changes.length / 2)]).toBeLessThan(1_000);

    // Nobody asks: the screencast stops.
    await sleep(1_800);
    expect(liveOnTab(tab.id)).toBe(false);
  }, 60_000);
});
