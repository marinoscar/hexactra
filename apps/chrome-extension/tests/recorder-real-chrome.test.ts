// Run recordings keep a steady timeline, in real, headful Chrome (#1289). Never headless: run it under a display, e.g.
//
//   pnpm build && HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/recorder-real-chrome.test.ts
//
// The extension's own recorder (src/recorder.ts) runs here unchanged, and so does its encoder (dist/offscreen-recorder.js, loaded in a real
// page of this Chrome, with WebCodecs). Only the `chrome.*` calls are carried to the real browser over its DevTools protocol:
// `chrome.debugger.*` becomes one DevTools session per tab (the extension's), `chrome.runtime.sendMessage` to the offscreen document becomes a
// call into the encoder page, and the tab events the recorder listens to (`tabs.onActivated`, `webNavigation.onCommitted`) are raised from
// what the browser reports. The test drives the pages through a second session of its own, so the extension's session enables nothing.
//
// The scenario is the one the owner's recordings skipped on: a CSS spinner, a cross-site navigation, a page that does not move, a new tab in
// front, a JavaScript dialog, and the `Page.enable`/`Page.disable` an upload makes on the extension's session. The video's timeline (the
// timestamps of the encoded frames, which are the WebM's) must have no gap over 1.5 s.
// Also (#1359): a run watched live from its start (the live view holds the screencast first) is recorded, and the view keeps its frames.
// Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { createServer, type Server } from 'node:http';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startChrome, stopChrome, TEARDOWN_MS, type RealChrome } from './real-chrome';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { liveFrame, resetLiveView } from '../src/live-view';
import { recordPull, recordStart, recordStop, resetRecorder } from '../src/recorder';
import { FRAME_HEADER_BYTES, RECORDING_MAGIC } from '../src/recording-format';

const CHROME = process.env.HEXACTRA_REAL_CHROME;
const DIST = join(__dirname, '..', 'dist');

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
  /** Why the connection is gone, once it is: every command then fails at once with it (#1313). */
  private gone: string | null = null;
  constructor(private ws: WebSocket) {
    ws.addEventListener('close', () => {
      this.gone = `the browser closed its DevTools connection (${browserState()})`;
      for (const w of this.waiting.values()) w.fail(new Error(this.gone));
      this.waiting.clear();
    });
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
  /** Every DevTools command has a deadline (#1308): a command Chrome never answers fails naming itself, rather than holding the test to its timeout. */
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, ms = 20_000): Promise<T> {
    if (this.gone) return Promise.reject(new Error(`${method}: ${this.gone}`));
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise<T>((ok, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        fail(new Error(`${method}: no answer in ${ms} ms`));
      }, ms);
      this.waiting.set(id, { ok: (v) => (clearTimeout(timer), ok(v as T)), fail: (e) => (clearTimeout(timer), fail(e)) });
    });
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

let chrome: RealChrome | null = null;
let server: Server;
let origin = '';
let crossOrigin = '';
let b: Browser;
const tabs = new Map<number, Tab>();
let nextTab = 1;
let encoderSession = '';
const listeners = { event: [] as ((s: { tabId?: number }, m: string, p: unknown) => void)[], detach: [] as ((s: { tabId?: number }, r: string) => void)[], activated: [] as ((i: { tabId: number; windowId: number }) => void)[], committed: [] as ((d: { tabId: number; frameId: number }) => void)[], removed: [] as ((id: number) => void)[], replaced: [] as ((a: number, r: number) => void)[] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Whether the browser process still runs, or how it ended (a crash is a signal, e.g. SIGTRAP). */
function browserState(): string {
  const p = chrome?.proc;
  if (!p) return 'not started';
  if (p.signalCode) return `exited on ${p.signalCode}`;
  if (p.exitCode !== null) return `exited with code ${p.exitCode}`;
  return 'running';
}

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

async function evaluate<T>(tab: Tab, expression: string, userGesture = false, ms?: number): Promise<T> {
  const r = await b.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture }, tab.ctl, ms);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value as T;
}

/** Loads `url` in the tab: done when the page's load event fired, or when the document reports itself complete. Bounded; a failure says what was seen. */
async function navigate(tab: Tab, url: string) {
  const seen: string[] = [];
  let loaded = false;
  const watch = (m: Msg) => {
    if (!m.method) return;
    if (m.sessionId === tab.ext && m.method !== 'Page.screencastFrame') seen.push(`ext:${m.method}`);
    if (m.sessionId !== tab.ctl) return;
    if (m.method === 'Page.loadEventFired') loaded = true;
    if (/^Page\.(frameNavigated|loadEventFired|javascriptDialog\w+|frameStoppedLoading)$|^Inspector\./.test(m.method)) seen.push(m.method.slice(m.method.indexOf('.') + 1));
  };
  b.listeners.push(watch);
  try {
    const nav = await b.send<{ errorText?: string }>('Page.navigate', { url }, tab.ctl);
    if (nav.errorText) throw new Error(`${url}: ${nav.errorText}`);
    let last = '';
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await sleep(100);
      if (loaded) return;
      try {
        if ((last = await evaluate<string>(tab, 'document.readyState', false, 2_000)) === 'complete') return;
      } catch (e) {
        last = (e as Error).message; // between documents
      }
    }
    throw new Error(`${url} did not load (last poll: ${last}; events: ${seen.join(', ') || 'none'}; ${await stuck(tab)})`);
  } finally {
    b.listeners.splice(b.listeners.indexOf(watch), 1);
  }
}

/** What is known when a page does not load (#1313): whether the browser still runs, and which of its pages still answer. Never throws. */
async function stuck(tab: Tab): Promise<string> {
  const ask = async (what: string, p: Promise<unknown>) => {
    try {
      return `${what}=${JSON.stringify(await p)}`;
    } catch (e) {
      return `${what}!${(e as Error).message}`;
    }
  };
  const value = (session: string) => b.send<{ result: { value?: unknown } }>('Runtime.evaluate', { expression: 'location.href + " " + document.readyState', returnByValue: true }, session, 2_000).then((r) => r.result.value);
  const out = [
    `browser: ${browserState()}`,
    await ask('ext', value(tab.ext)),
    ...(await Promise.all([...tabs.values()].filter((t) => t !== tab).map((t) => ask(`tab${t.id}`, value(t.ctl))))),
    await ask('encoder', value(encoderSession)),
    await ask('targets', b.send<{ targetInfos: { type: string; url: string; attached: boolean }[] }>('Target.getTargets', {}, undefined, 2_000).then((r) => r.targetInfos.filter((t) => t.type === 'page').map((t) => t.url))),
  ];
  return out.join('; ');
}

/** The encoder page's handler, called the way chrome.runtime.sendMessage would. */
async function toEncoder(msg: Record<string, unknown>): Promise<unknown> {
  const r = await within(`the encoder's ${String(msg.cmd)}`, b.send<{ result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
    'Runtime.evaluate',
    { expression: `typeof window.__handle !== 'function' ? Promise.reject(new Error('no encoder at ' + location.href + ' ' + document.readyState + ' ' + performance.now())) : new Promise((ok) => window.__handle(${JSON.stringify(msg)}, {}, ok))`, returnByValue: true, awaitPromise: true },
    encoderSession,
  ));
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.text} ${JSON.stringify(r.exceptionDetails.exception?.description ?? '')}`);
  return r.result.value;
}

/** The timestamps (ms) of the encoded frames in an HXR1 stream: the video's timeline. */
function frameTimes(stream: Buffer): number[] {
  expect(stream.subarray(0, 4).toString('ascii')).toBe(RECORDING_MAGIC);
  let at = 9 + stream.readUInt8(8);
  const out: number[] = [];
  while (at + FRAME_HEADER_BYTES <= stream.length) {
    out.push(stream.readUInt32BE(at + 2));
    at += FRAME_HEADER_BYTES + stream.readUInt32BE(at + 6);
  }
  return out;
}

describe.skipIf(!CHROME)('a run recording keeps a steady timeline, in real headful Chrome (#1289)', () => {
  beforeAll(async () => {
    if (!existsSync(CHROME!)) throw new Error(`HEXACTRA_REAL_CHROME=${CHROME} does not exist`);
    if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
    if (!existsSync(join(DIST, 'offscreen-recorder.js'))) throw new Error('build the extension first (pnpm build): the encoder is dist/offscreen-recorder.js');
    server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0];
      if (path.startsWith('/dist/')) {
        const file = join(DIST, path.slice(6));
        if (!existsSync(file)) return void res.writeHead(404).end();
        return void res.writeHead(200, { 'content-type': file.endsWith('.json') ? 'application/json' : 'text/javascript' }).end(readFileSync(file));
      }
      const body =
        path === '/encoder'
          ? `<!doctype html><html data-hexactra="offscreen-recorder"><head><script>window.chrome = { runtime: { onMessage: { addListener: (f) => { window.__handle = (m, s, r) => f({ target: 'hexactra-recorder-offscreen', ...m }, s, r); } } } };</script><script type="module" src="/dist/offscreen-recorder.js"></script></head><body></body></html>`
          : path === '/still'
            ? STILL
            : SPINNER;
      res.writeHead(200, { 'content-type': 'text/html' }).end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    origin = `http://127.0.0.1:${port}`;
    crossOrigin = `http://localhost:${port}`;

    // Headful: a real window on the display (AGENTS.md, "Never a headless browser").
    chrome = await startChrome(CHROME!, 'hexactra-recorder-', process.env.HEXACTRA_RECORDING_WINDOW ?? '1100,800');
    b = await Browser.open(chrome.browserWs);

    // The encoder: the extension's offscreen page, in a window of its own.
    const { targetId: encTarget } = await b.send<{ targetId: string }>('Target.createTarget', { url: `${origin}/encoder`, newWindow: true });
    ({ sessionId: encoderSession } = await b.send<{ sessionId: string }>('Target.attachToTarget', { targetId: encTarget, flatten: true }));
    for (let i = 0; i < 50; i += 1) {
      const r = await b.send<{ result: { value?: boolean } }>('Runtime.evaluate', { expression: 'typeof window.__handle === "function"', returnByValue: true }, encoderSession);
      if (r.result.value) break;
      await sleep(100);
    }
    // The recorded tab: a window of its own too, created by the test (the window Chrome starts with is left alone).
    const { targetId: recorded } = await b.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', newWindow: true });
    await adopt(recorded);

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
    const tabInfo = (id: number) => ({ id, windowId: 1, active: true, status: 'complete', url: origin });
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
      tabs: {
        get: async (id: number) => tabInfo(id),
        query: async () => [tabInfo([...tabs.keys()].at(-1)!)],
        onRemoved: { addListener: (l: (typeof listeners.removed)[number]) => listeners.removed.push(l) },
        onActivated: { addListener: (l: (typeof listeners.activated)[number]) => listeners.activated.push(l) },
        onReplaced: { addListener: (l: (typeof listeners.replaced)[number]) => listeners.replaced.push(l) },
      },
      webNavigation: { onCommitted: { addListener: (l: (typeof listeners.committed)[number]) => listeners.committed.push(l) } },
      runtime: { sendMessage: async (msg: Record<string, unknown>) => toEncoder(msg) },
      offscreen: { hasDocument: async () => true, createDocument: async () => undefined },
    });
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    b?.close();
    server?.close();
    await stopChrome(chrome);
  }, TEARDOWN_MS);

  it('a spinner, a navigation, a still page, a new tab, a dialog and an upload: no gap over 1.5 s, about 15 fps while the page moves, at the real tab size', async () => {
    const first = tabs.get(1)!;
    await navigate(first, `${origin}/`);
    const { recording_id } = await within('record_start', recordStart(first.id));
    const marks: [string, number][] = [];
    const t0 = Date.now();
    const mark = (name: string) => {
      marks.push([name, Date.now() - t0]);
      process.stdout.write(`recording step: ${name}\n`);
    };
    const parts: Buffer[] = [];
    const pull = async () => parts.push(Buffer.from(((await within('record_pull', recordPull(recording_id))) as { data: string }).data, 'base64'));

    mark('spinner');
    await sleep(3_000);
    mark('cross-site navigation to a still page');
    await navigate(first, `${crossOrigin}/still`);
    await sleep(4_000);
    await pull();
    mark('back to the spinner (a link click)');
    await evaluate(first, 'location.href = ' + JSON.stringify(`${origin}/`));
    await sleep(3_000);

    mark('a new tab in front');
    const created = new Promise<string>((ok) => {
      const l = (m: Msg) => {
        // Discovery also reports every target that exists already (the encoder's page among them): only the page the tab opened counts.
        const info = (m.params as { targetInfo?: { type: string; targetId: string; openerId?: string } } | undefined)?.targetInfo;
        if (m.method === 'Target.targetCreated' && info?.type === 'page' && info.openerId === first.targetId) ok(info.targetId);
      };
      b.listeners.push(l);
    });
    await b.send('Target.setDiscoverTargets', { discover: true });
    await evaluate(first, `window.open(${JSON.stringify(`${crossOrigin}/still`)}, '_blank'); true`, true);
    const second = await adopt(await within('the new tab', created));
    for (const l of listeners.activated) l({ tabId: second.id, windowId: 1 });
    await sleep(4_000);
    await pull();

    mark('a dialog');
    const opened = new Promise<void>((ok) => b.listeners.push((m) => m.method === 'Page.javascriptDialogOpening' && m.sessionId === second.ctl && ok()));
    void evaluate(second, 'setTimeout(() => alert("hello"), 0); true').catch(() => undefined);
    await within('the dialog opening', opened);
    await sleep(3_000);
    const closed = new Promise<void>((ok) => b.listeners.push((m) => m.method === 'Page.javascriptDialogClosed' && m.sessionId === second.ctl && ok()));
    await within('closing the dialog', b.send('Page.handleJavaScriptDialog', { accept: true }, second.ctl));
    await within('the dialog closed', closed);

    mark('an upload: Page.enable then Page.disable on the extension session, then a spinner');
    await within('Page.enable', b.send('Page.enable', {}, second.ext));
    await within('Page.disable', b.send('Page.disable', {}, second.ext));
    await navigate(second, `${origin}/`);
    await sleep(4_000);
    mark('end');

    const last = (await within('record_stop', recordStop(recording_id), 30_000)) as { data: string; frames: number; dropped: number; bytes_total: number; duration_ms: number; frames_repeated?: number; longest_gap_ms?: number };
    parts.push(Buffer.from(last.data, 'base64'));
    const stream = Buffer.concat(parts);
    if (process.env.HEXACTRA_RECORDING_OUT) writeFileSync(process.env.HEXACTRA_RECORDING_OUT, stream);
    const times = frameTimes(stream);
    const size = `${stream.readUInt16BE(4)}x${stream.readUInt16BE(6)} ${stream.subarray(9, 9 + stream.readUInt8(8)).toString('ascii')}`;
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    const longest = Math.max(...gaps);
    const at = times[gaps.indexOf(longest)];
    const mbPerMin = stream.length / 1e6 / (times.at(-1)! / 60_000);
    const fps = (from: number, to: number) => times.filter((t) => t >= from && t < to).length / ((to - from) / 1000);
    const spinner = marks[0]![1];
    process.stdout.write('recording ' +
      JSON.stringify({ size, frames: times.length, durationMs: times.at(-1), longestGapMs: longest, longestGapAtMs: at, over1s: gaps.filter((g) => g > 1000).length, mbPerMin: +mbPerMin.toFixed(2), spinnerFps: +fps(spinner + 500, spinner + 2_500).toFixed(1), marks, stats: { ...last, data: undefined } }) + '\n',
    );
    expect(longest).toBeLessThanOrEqual(1_500);
    expect(fps(spinner + 500, spinner + 2_500)).toBeGreaterThanOrEqual(10);
    expect(fps(spinner + 500, spinner + 2_500)).toBeLessThanOrEqual(16);
    // The tab's real size: no downscaling below the viewport (#1289).
    const viewport = await evaluate<number>(second, 'innerWidth * devicePixelRatio');
    expect(stream.readUInt16BE(4)).toBeGreaterThanOrEqual(Math.floor(viewport / 2) * 2);
    expect(mbPerMin).toBeLessThan(8);
    expect(last.longest_gap_ms).toBeLessThanOrEqual(1_500);
  }, 90_000);

  // #1359: the owner watched the run live from the start, so the live view's screencast ran on the tab before the recorder started.
  // The recording must start, its video must have frames with no gap over 1.5 s, and the live view must keep getting frames.
  it('a run watched live from the start is recorded too, and the live view keeps its frames (#1359)', async () => {
    resetRecorder();
    resetLiveView();
    const tab = [...tabs.values()].at(-1)!;
    await navigate(tab, `${origin}/`);
    // The run page asks for frames before the recorder starts.
    let liveSeq = 0;
    for (let i = 0; i < 4; i += 1) liveSeq = ((await within('live_frame', liveFrame(tab.id, { after: liveSeq, waitMs: 800 }))) as { seq: number }).seq;
    const started = await within('record_start while watched', recordStart(tab.id));
    const parts: Buffer[] = [];
    let watching = true;
    const seen: number[] = [];
    const watcher = (async () => {
      while (watching) {
        const f = (await liveFrame(tab.id, { after: liveSeq, waitMs: 800 }).catch(() => null)) as { seq: number } | null;
        if (f && f.seq > liveSeq) {
          liveSeq = f.seq;
          seen.push(Date.now());
        }
      }
    })();
    await sleep(3_000);
    parts.push(Buffer.from(((await within('record_pull', recordPull(started.recording_id))) as { data: string }).data, 'base64'));
    await navigate(tab, `${crossOrigin}/still`);
    await sleep(3_000);
    // The page is closed: the live view stops asking, and the recording goes on.
    watching = false;
    await watcher;
    const liveFrames = seen.length;
    await navigate(tab, `${origin}/`);
    await sleep(3_000);
    const last = (await within('record_stop', recordStop(started.recording_id), 30_000)) as { data: string; frames: number };
    parts.push(Buffer.from(last.data, 'base64'));
    const times = frameTimes(Buffer.concat(parts));
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    process.stdout.write('watched recording ' + JSON.stringify({ frames: times.length, durationMs: times.at(-1), longestGapMs: Math.max(...gaps), liveFrames }) + '\n');
    expect(times.length).toBeGreaterThan(30);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(1_500);
    expect(liveFrames).toBeGreaterThan(5);
  }, 90_000);
});
