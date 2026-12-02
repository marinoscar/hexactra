// AT&T's "Heads up" dialog over Sign in (E58.28, #1287), in real, headful Chrome. Never headless: run it under a display, e.g.
//
//   HEXACTRA_REAL_CHROME=/usr/bin/google-chrome xvfb-run -a npx vitest run tests/heads-up-real-chrome.test.ts
//
// The owner's run e4564a63: the agent ticked "Keep me signed in" with its own click, AT&T's Angular `ngb-modal-window.d-block.fixed`
// "Heads up" dialog opened over the form, nobody pressed "Got it", and the saved login submitted under it: Sign in spun for three minutes,
// three times. Here the console's own page scripts (the browser toolset's stay-script.ts, imported unchanged) and the extension's own
// `click` and `type` (handleRequest in src/remote.ts, the real, trusted mouse and keys over the DevTools protocol) replay that sequence
// on an AT&T-like page. Skipped without HEXACTRA_REAL_CHROME (CI runs it in the "Remote control e2e (real Chromium)" job).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resetCdp } from '../src/cdp';
import { handleRequest, type BridgeRequest } from '../src/remote';
import { COVER_SELECTOR, signInCoverScript, STAY_CONFIRM_SELECTOR, stayClickedScript, stayConfirmScript } from '../../../console/packages/hexactra-browser-agent/src/stay-script';

const CHROME = process.env.HEXACTRA_REAL_CHROME;

/**
 * An AT&T-like password page: a styled "Keep me signed in" box; ticking it opens an Angular-style `ngb-modal-window.d-block.fixed`
 * ("Heads up ... Cancel / Got it") over the whole page. Signing in while that dialog is open spins forever, as AT&T's did; with it
 * answered, the page says "Signed in". __EXTRA__ is another dialog a test adds.
 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { font-family: sans-serif; margin: 40px; }
  .keep input { position: absolute; opacity: 0; width: 1px; height: 1px; }
  .keep span { display: inline-block; padding: 8px; border: 1px solid #333; }
  .fixed { position: fixed; inset: 0; z-index: 1050; background: rgba(0,0,0,.5); }
  .d-block { display: block; }
  ngb-modal-window[hidden] { display: none; }
  .modal-dialog { background: #fff; width: 380px; margin: 120px auto; padding: 24px; }
  .spinner { width: 40px; height: 40px; border: 4px solid #09c; border-radius: 50%; }
</style></head><body>
<form id="f"><input id="userID" type="email" value="owner@example.com"><input id="password" type="password">
<label class="keep" for="keepMeIn"><input id="keepMeIn" type="checkbox"><span>Keep me signed in</span></label>
<button id="signin" type="submit">Sign in</button></form>
<div id="out"></div>
<ngb-modal-window id="heads" class="d-block fixed" role="dialog" aria-modal="true" aria-labelledby="ht" hidden><div class="modal-dialog"><h2 id="ht">Heads up</h2>
<p>This feature reduces the need to sign in again on this device. Don't use it on a shared device.</p>
<button id="cancel" type="button">Cancel</button> <button id="gotit" type="button">Got it</button></div></ngb-modal-window>
__EXTRA__
<script>
  window.__clicks = [];
  const keep = document.getElementById('keepMeIn');
  const heads = document.getElementById('heads');
  keep.addEventListener('change', () => { if (keep.checked) setTimeout(() => heads.hidden = false, 200); });
  document.getElementById('cancel').addEventListener('click', (e) => { window.__clicks.push(['cancel', e.isTrusted]); keep.checked = false; heads.hidden = true; });
  document.getElementById('gotit').addEventListener('click', (e) => { window.__clicks.push(['gotit', e.isTrusted]); heads.hidden = true; });
  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', (e) => { window.__clicks.push(['close', e.isTrusted]); b.closest('ngb-modal-window').hidden = true; });
  for (const b of document.querySelectorAll('[data-accept]')) b.addEventListener('click', (e) => window.__clicks.push(['accept', e.isTrusted]));
  document.getElementById('f').addEventListener('submit', (e) => {
    e.preventDefault();
    const open = [...document.querySelectorAll('ngb-modal-window')].some((m) => !m.hidden);
    document.getElementById('out').innerHTML = open ? '<div class="spinner"></div>' : 'Signed in';
  });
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
    if ((await evaluate<string>('document.readyState')) === 'complete' && (await evaluate<boolean>('!!document.getElementById("keepMeIn")'))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('the fixture did not load');
}

const click = (selector: string): BridgeRequest => ({ type: 'request', id: 'op-1', action: { type: 'click', selector, tab_id: 1 }, deadline_ms: Date.now() + 10_000 });
const typeSubmit = (selector: string, text: string): BridgeRequest => ({ type: 'request', id: 'op-2', action: { type: 'type', selector, text, clear: true, submit: true, tab_id: 1 }, deadline_ms: Date.now() + 10_000 });

/** The relaxed confirm script, asked again every 250 ms for two seconds, as `confirmStaySignedIn(ctx, { relaxed: true })` does. */
async function confirmFound(): Promise<boolean> {
  for (let i = 0; i <= 8; i += 1) {
    if ((await evaluate<{ found: boolean }>(stayConfirmScript(true))).found) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/** What the page says after the sign-in: "Signed in", or a spinner that never ends. */
const outcome = () => evaluate<string>('document.getElementById("out").querySelector(".spinner") ? "spinning" : document.getElementById("out").textContent');
const headsOpen = () => evaluate<boolean>('!document.getElementById("heads").hidden');

describe.skipIf(!CHROME)('the "Heads up" dialog over Sign in, in real headful Chrome (E58.28)', () => {
  beforeAll(async () => {
    if (!existsSync(CHROME!)) throw new Error(`HEXACTRA_REAL_CHROME=${CHROME} does not exist`);
    if (!process.env.DISPLAY) throw new Error('no display: run under xvfb-run -a (never headless)');
    profile = mkdtempSync(join(tmpdir(), 'hexactra-heads-up-'));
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
    const tab = { id: 1, windowId: 1, url: 'https://signin.att.example/login', title: 'Login Screen', active: true, status: 'complete' };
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
    // A profile Chrome is still flushing is left to the OS's temporary-file cleanup rather than failing the suite.
    try {
      if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      // Left behind under the temporary directory.
    }
  });

  it('the run as it went (no fix): the password submitted under the dialog spins', async () => {
    await load(PAGE.replace('__EXTRA__', ''));
    await handleRequest(click('#keepMeIn'));
    await new Promise((r) => setTimeout(r, 500));
    expect(await headsOpen()).toBe(true);
    await handleRequest(typeSubmit('#password', 'correct horse'));
    expect(await outcome()).toBe('spinning');
  }, 30_000);

  it("replay of e4564a63: the model's own click ticks the box, Got it is pressed (never Cancel), and the saved login signs in", async () => {
    await load(PAGE.replace('__EXTRA__', ''));
    // The model's `click` on #keepMeIn: a real, trusted click on its label.
    expect(await handleRequest(click('#keepMeIn'))).toMatchObject({ ok: true, result: { method: 'pointer' } });
    // `afterStayClick`: the clicked element is a ticked "keep me signed in" box, so its dialog is looked for and confirmed.
    expect(await evaluate(stayClickedScript('#keepMeIn'))).toEqual({ stay: true });
    expect(await confirmFound()).toBe(true);
    expect(await evaluate<string>(`document.querySelector('${STAY_CONFIRM_SELECTOR}').id`)).toBe('gotit');
    expect(await handleRequest(click(STAY_CONFIRM_SELECTOR))).toMatchObject({ ok: true, result: { method: 'pointer' } });
    expect(await headsOpen()).toBe(false);
    // `sign_in_with_saved_login`: nothing covers Sign in now, so the password is typed and submitted.
    expect(await evaluate(signInCoverScript('#password'))).toEqual({ covered: false });
    await handleRequest(typeSubmit('#password', 'correct horse'));
    expect(await outcome()).toBe('Signed in');
    expect(await evaluate<boolean>('document.getElementById("keepMeIn").checked')).toBe(true);
    expect(await evaluate('window.__clicks')).toEqual([['gotit', true]]);
  }, 30_000);

  it('a dialog our tick opened that nobody confirmed covers Sign in: it is confirmed before the submit, and the sign-in works', async () => {
    await load(PAGE.replace('__EXTRA__', ''));
    await handleRequest(click('#keepMeIn'));
    await new Promise((r) => setTimeout(r, 500));
    expect(await headsOpen()).toBe(true);
    expect(await evaluate(signInCoverScript('#password'))).toEqual({ covered: true, act: 'confirm', title: 'Heads up' });
    expect(await evaluate<string>(`document.querySelector('${COVER_SELECTOR}').id`)).toBe('gotit');
    await handleRequest(click(COVER_SELECTOR));
    expect(await evaluate(signInCoverScript('#password'))).toEqual({ covered: false });
    await handleRequest(typeSubmit('#password', 'correct horse'));
    expect(await outcome()).toBe('Signed in');
    expect(await evaluate('window.__clicks')).toEqual([['gotit', true]]);
  }, 30_000);

  it('another dialog over Sign in is closed with its own close control, never "Accept"', async () => {
    const promo = '<ngb-modal-window id="promo" class="d-block fixed" role="dialog" aria-labelledby="pt"><div class="modal-dialog"><h2 id="pt">A new offer for you</h2><button data-accept="1" type="button">Accept offer</button> <button data-close="1" type="button" aria-label="Close">\u00d7</button></div></ngb-modal-window>';
    await load(PAGE.replace('__EXTRA__', promo));
    expect(await evaluate(signInCoverScript('#password'))).toEqual({ covered: true, act: 'close', title: 'A new offer for you' });
    await handleRequest(click(COVER_SELECTOR));
    expect(await evaluate(signInCoverScript('#password'))).toEqual({ covered: false });
    await handleRequest(typeSubmit('#password', 'correct horse'));
    expect(await outcome()).toBe('Signed in');
    expect(await evaluate('window.__clicks')).toEqual([['close', true]]);
  }, 30_000);

  it('a dialog with no close control: covered, nothing to press, and its name for the model', async () => {
    const wall = '<ngb-modal-window id="wall" class="d-block fixed" role="dialog" aria-labelledby="wt"><div class="modal-dialog"><h2 id="wt">Verify your identity</h2><button data-accept="1" type="button">Open the app</button></div></ngb-modal-window>';
    await load(PAGE.replace('__EXTRA__', wall));
    expect(await evaluate(signInCoverScript('#password'))).toEqual({ covered: true, act: null, title: 'Verify your identity' });
    expect(await evaluate<number>(`document.querySelectorAll('${COVER_SELECTOR}').length`)).toBe(0);
  }, 30_000);
});
